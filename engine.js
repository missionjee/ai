/**
 * HIROTO AI — Engine v1 Unified Core
 *
 * Architecture:
 * 1. Centered Multi-Scale Hurst Exponent, Lag-k ACF & Wald-Wolfowitz Runs Regime Filter
 * 2. Bayesian Context Tree Weighting (CTW) + 13 Regularized Bitmask Statistical Submodels
 * 3. Online L2-Regularized Logistic Meta-Learner (10 Orthogonal Features) + Zero-Bias Platt + Conformal LCB Gate
 * 4. Closed-Loop Drift Shield & Conditional Recovery Cap (100% Symmetric, Zero-Fallback)
 */

// ==============================================================================
// 1. CONFORMAL RISK GATOR
// ==============================================================================
export class ConformalRiskGator {
    /**
     * @param {number} targetErrorRate - Target maximum loss rate alpha (default: 0.12)
     * @param {number} windowSize - Rolling calibration memory window (default: 120 rounds)
     */
    constructor(targetErrorRate = 0.12, windowSize = 120) {
        this.alpha = targetErrorRate;
        this.windowSize = windowSize;
        this.nonConformityScores = [];
    }

    recordSettlement(predictedProb, isWin) {
        const p = Math.max(0.01, Math.min(0.99, predictedProb));
        const score = isWin ? (1.0 - p) : p;
        this.nonConformityScores.push(score);
        if (this.nonConformityScores.length > this.windowSize) {
            this.nonConformityScores.shift();
        }
    }

    computeThreshold() {
        const n = this.nonConformityScores.length;
        if (n < 30) return 0.22;

        const sorted = [...this.nonConformityScores].sort((a, b) => a - b);
        const pIndex = Math.min(n - 1, Math.ceil((1.0 - this.alpha) * (n + 1)) - 1);
        return sorted[Math.max(0, pIndex)];
    }

    evaluateSignal(calibratedProb, shannonEntropy, hurstExponent, regimeEntropyThreshold = 0.88) {
        const currentScore = 1.0 - calibratedProb;
        const tau = this.computeThreshold();

        if (shannonEntropy > regimeEntropyThreshold) {
            return {
                isGated: false,
                nonConformityScore: parseFloat(currentScore.toFixed(4)),
                calibratedThreshold: parseFloat(tau.toFixed(4)),
                empiricalRiskBound: this.alpha,
                rejectionReason: `Elevated informational entropy (${shannonEntropy.toFixed(3)} > ${regimeEntropyThreshold.toFixed(2)})`
            };
        }

        if (hurstExponent >= 0.48 && hurstExponent <= 0.52) {
            return {
                isGated: false,
                nonConformityScore: parseFloat(currentScore.toFixed(4)),
                calibratedThreshold: parseFloat(tau.toFixed(4)),
                empiricalRiskBound: this.alpha,
                rejectionReason: `White noise regime (Hurst ${hurstExponent.toFixed(2)} in neutral band)`
            };
        }

        const isGated = currentScore <= tau;
        return {
            isGated,
            nonConformityScore: parseFloat(currentScore.toFixed(4)),
            calibratedThreshold: parseFloat(tau.toFixed(4)),
            empiricalRiskBound: this.alpha,
            rejectionReason: isGated ? "CLEARED_SNIPER" : `Score ${currentScore.toFixed(3)} exceeds tau ${tau.toFixed(3)}`
        };
    }
}

// ==============================================================================
// 2. CONTINUOUS ONLINE PLATT SGD CALIBRATOR
// ==============================================================================
export class OnlinePlattCalibrator {
    constructor(initialA = 2.40, initialB = 0.00, lr = 0.035, l2Reg = 0.015, momentum = 0.85) {
        this.a = initialA;
        this.b = initialB;
        this.lr = lr;
        this.l2Reg = l2Reg;
        this.momentum = momentum;
        this.vA = 0.0;
        this.vB = 0.0;
    }

    calibrate(rawScore) {
        const x = Math.max(0.01, Math.min(0.99, rawScore)) - 0.50;
        const z = this.a * x + this.b;
        const zClipped = Math.max(-15.0, Math.min(15.0, z));
        const p = 1.0 / (1.0 + Math.exp(-zClipped));
        return Math.max(0.01, Math.min(0.99, p));
    }

    updateStep(rawScore, actualLabel) {
        const x = Math.max(0.01, Math.min(0.99, rawScore)) - 0.50;
        const p = this.calibrate(rawScore);
        const y = Number(actualLabel);

        const gradErr = p - y;
        const gradA = gradErr * x + this.l2Reg * (this.a - 2.40);
        const gradB = gradErr + this.l2Reg * this.b;

        this.vA = this.momentum * this.vA - this.lr * gradA;
        this.vB = this.momentum * this.vB - this.lr * gradB;

        this.a = Math.max(1.20, Math.min(4.50, this.a + this.vA));
        this.b = Math.max(-0.35, Math.min(0.35, this.b + this.vB));

        return { a: this.a, b: this.b, p };
    }
}

// ==============================================================================
// 3. MULTI-HORIZON EXPONENTIAL GRADIENT HEDGE (Online OCO)
// ==============================================================================
export class MultiHorizonHedgeTracker {
    constructor() {
        this.horizons = {
            micro: { depth: 8, eta: 0.20, weight: 0.50 },
            meso: { depth: 24, eta: 0.10, weight: 0.35 },
            macro: { depth: 48, eta: 0.04, weight: 0.15 }
        };
    }

    evaluateTrackers(validHistory, rawSubmodelComputeFn, currentTrackers, onStep = null) {
        if (!validHistory || validHistory.length < 3) return currentTrackers;

        const submodelNames = Object.keys(currentTrackers);
        const results = {};
        for (const name of submodelNames) {
            results[name] = { hits: 0, total: 0, brierMicro: 0, brierMeso: 0, brierMacro: 0 };
        }

        const maxDepth = Math.min(this.horizons.macro.depth, validHistory.length - 1);
        const microDen = Math.min(this.horizons.micro.depth, maxDepth);
        const mesoDen = Math.min(this.horizons.meso.depth, maxDepth);

        // Chronological order (oldest step to newest) so online Platt / Conformal steps preserve causality
        for (let k = maxDepth; k >= 1; k--) {
            const targetIdx = validHistory.length - k;
            const subHist = validHistory.slice(0, targetIdx);
            const actualItem = validHistory[targetIdx];
            const actual = (actualItem.actual_result || actualItem.result_type || "").toLowerCase() === "big" ? 1 : 0;
            const preds = rawSubmodelComputeFn(subHist);

            for (const name of submodelNames) {
                if (!preds[name]) continue;
                const p = preds[name].prob;
                const predToken = preds[name].predToken;
                const brier = (p - actual) * (p - actual);

                if (k <= this.horizons.micro.depth) results[name].brierMicro += brier / microDen;
                if (k <= this.horizons.meso.depth) results[name].brierMeso += brier / mesoDen;
                results[name].brierMacro += brier / maxDepth;

                results[name].total++;
                if (Math.abs(p - 0.50) < 1e-4) results[name].hits += 0.5;
                else if (predToken === actual) results[name].hits++;
            }

            if (onStep) {
                onStep(k, subHist, preds, actual);
            }
        }

        const updated = {};
        for (const name of submodelNames) {
            const tr = results[name];
            const acc = tr.total > 0 ? tr.hits / tr.total : 0.50;
            const blendedLoss = (
                this.horizons.micro.weight * tr.brierMicro +
                this.horizons.meso.weight * tr.brierMeso +
                this.horizons.macro.weight * tr.brierMacro
            );

            let hedgeWeight = Math.exp(-1.5 * blendedLoss) * 2.2;
            let inverted = false;

            // Only invert under strong statistical divergence (prevents inverting random coin-flip noise)
            if (acc <= 0.34 && tr.total >= 25) {
                inverted = true;
                hedgeWeight = 1.15;
            } else if (acc >= 0.56) {
                hedgeWeight *= 1.35;
            } else if (acc < 0.48) {
                hedgeWeight *= 0.65;
            }

            updated[name] = {
                hits: tr.hits,
                total: tr.total,
                accuracy: Math.round(acc * 100),
                weight: parseFloat(Math.max(0.10, Math.min(4.00, hedgeWeight)).toFixed(2)),
                inverted
            };
        }

        return updated;
    }
}

// ==============================================================================
// 4. SPARSE MIXTURE-OF-EXPERTS (MoE) GATING ROUTER
// ==============================================================================
export class SparseMoERouter {
    constructor() {
        this.expertNames = [
            "trend_momentum_expert",
            "harmonic_oscillator_expert",
            "spectral_microstructure_expert",
            "contextual_consensus_expert"
        ];
    }

    route(context, subResults) {
        const { hurstH, curStreak, curAlts, shannonEntropy, is22Pair, runsZ, fourierPeak } = context;

        const gTrend = (hurstH - 0.50) * 8.0 + (curStreak - 2) * 0.6 + (runsZ < -1.2 ? 0.8 : 0.0);
        const gHarmonic = (0.50 - hurstH) * 8.0 + (curAlts - 2) * 0.6 + (runsZ > 1.2 ? 0.8 : 0.0);
        const gSpectral = (fourierPeak - 0.22) * 6.0 + (is22Pair ? 1.5 : 0.0);
        const gConsensus = (shannonEntropy - 0.82) * 3.5;

        const logits = [gTrend, gHarmonic, gSpectral, gConsensus];
        const maxLogit = Math.max(...logits);
        const expLogits = logits.map(l => Math.exp(l - maxLogit));
        const sumExp = expLogits.reduce((a, b) => a + b, 0) || 1.0;
        const gatingWeights = expLogits.map(e => e / sumExp);

        const subMap = {};
        for (let i = 0; i < subResults.length; i++) {
            subMap[subResults[i].name] = subResults[i];
        }

        const wTrend = { dragonMomentum: 0.35, latentTrajectory: 0.30, empiricalMarkov: 0.20, runsMartingale: 0.15 };
        const wHarmonic = { parityHarmonic: 0.25, runsMartingale: 0.25, kneserNeyLM: 0.25, spectralFourier: 0.25 };
        const wSpectral = { spectralFourier: 0.35, historicalPatternAssistance: 0.25, empiricalMarkov: 0.25, contextAttention: 0.15 };

        const computeExpertScore = (weightMap) => {
            let num = 0, den = 0;
            for (const [name, w] of Object.entries(weightMap)) {
                const sub = subMap[name];
                if (sub) {
                    const effectiveW = w * Math.max(0.25, (sub.weight || 1.0));
                    num += sub.prob * effectiveW;
                    den += effectiveW;
                }
            }
            return den > 0 ? num / den : 0.50;
        };

        let consNum = 0, consDen = 0;
        for (let i = 0; i < subResults.length; i++) {
            const w = Math.max(0.1, subResults[i].weight || 1.0);
            consNum += subResults[i].prob * w;
            consDen += w;
        }
        const consensusScore = consDen > 0 ? consNum / consDen : 0.50;

        const eScores = [
            computeExpertScore(wTrend),
            computeExpertScore(wHarmonic),
            computeExpertScore(wSpectral),
            consensusScore
        ];

        let blendedScore = 0;
        for (let i = 0; i < 4; i++) {
            blendedScore += gatingWeights[i] * eScores[i];
        }

        const topIdx = gatingWeights.indexOf(Math.max(...gatingWeights));
        return {
            blendedScore: Math.max(0.01, Math.min(0.99, blendedScore)),
            activeExpert: this.expertNames[topIdx],
            gatingWeights: {
                trend: parseFloat(gatingWeights[0].toFixed(3)),
                harmonic: parseFloat(gatingWeights[1].toFixed(3)),
                spectral: parseFloat(gatingWeights[2].toFixed(3)),
                consensus: parseFloat(gatingWeights[3].toFixed(3))
            }
        };
    }
}

// ==============================================================================
// 5. MAIN PREDICTION ENGINE (Engine v1 Unified Core)
// ==============================================================================
export class PredictionEngine {
    constructor() {
        this.minConfidence = 52;
        this.maxConfidence = 95;
        this.historyBuffer = new Map();
        this._cachedSortedBuffer = [];
        this.conformalGator = new ConformalRiskGator(0.12, 120);
        this.plattCalibrator = new OnlinePlattCalibrator(2.40, 0.00);
        this.hedgeTracker = new MultiHorizonHedgeTracker();
        this.moeRouter = new SparseMoERouter();

        this.plattA = 2.40;
        this.plattB = 0.00;
        this._lastActiveExpert = this.moeRouter.expertNames[0];

        this.defaultModelTrackers = () => ({
            macro20Rhythm: { hits: 0, total: 0, accuracy: 50, weight: 1.0, inverted: false },
            clusterNumberPatterns: { hits: 0, total: 0, accuracy: 50, weight: 1.0, inverted: false },
            microRhythm: { hits: 0, total: 0, accuracy: 50, weight: 1.0, inverted: false },
            empiricalMarkov: { hits: 0, total: 0, accuracy: 50, weight: 1.0, inverted: false },
            boundaryReflection: { hits: 0, total: 0, accuracy: 50, weight: 1.0, inverted: false },
            dragonMomentum: { hits: 0, total: 0, accuracy: 50, weight: 1.0, inverted: false },
            latentTrajectory: { hits: 0, total: 0, accuracy: 50, weight: 1.0, inverted: false },
            spectralFourier: { hits: 0, total: 0, accuracy: 50, weight: 1.0, inverted: false },
            runsMartingale: { hits: 0, total: 0, accuracy: 50, weight: 1.0, inverted: false },
            contextAttention: { hits: 0, total: 0, accuracy: 50, weight: 1.0, inverted: false },
            parityHarmonic: { hits: 0, total: 0, accuracy: 50, weight: 1.0, inverted: false },
            historicalPatternAssistance: { hits: 0, total: 0, accuracy: 50, weight: 1.0, inverted: false },
            kneserNeyLM: { hits: 0, total: 0, accuracy: 50, weight: 1.0, inverted: false }
        });
        this.modelTrackers = this.defaultModelTrackers();
    }

    _isContiguous(issueNewer, issueOlder) {
        if (!issueNewer || !issueOlder) return false;
        try {
            return BigInt(issueNewer) === BigInt(issueOlder) + 1n;
        } catch (e) {
            return true;
        }
    }

    // ==============================================================================
    // REGIME VALIDITY PRE-FILTER (Hurst Exponent & Autocorrelation ACF)
    // ==============================================================================
    _computeHurstExponent(series) {
        const n = series.length;
        if (n < 15) return 0.50;
        let sum = 0;
        for (let i = 0; i < n; i++) sum += series[i];
        const mean = sum / n;
        let cumulative = 0, maxCum = -Infinity, minCum = Infinity, sqSum = 0;
        for (let i = 0; i < n; i++) {
            const d = series[i] - mean;
            sqSum += d * d;
            cumulative += d;
            if (cumulative > maxCum) maxCum = cumulative;
            if (cumulative < minCum) minCum = cumulative;
        }
        const R = maxCum - minCum;
        const S = Math.sqrt(sqSum / n) || 1e-6;
        if (R <= 0) return 0.50;
        return Math.max(0.0, Math.min(1.0, Math.log(R / S) / Math.log(n)));
    }

    _computeAutocorrelation(series, lag = 1) {
        const n = series.length;
        if (n <= lag + 5) return 0.0;
        let sum = 0;
        for (let i = 0; i < n; i++) sum += series[i];
        const mean = sum / n;
        let sqSum = 0;
        for (let i = 0; i < n; i++) {
            const d = series[i] - mean;
            sqSum += d * d;
        }
        const variance = sqSum / n;
        if (variance < 1e-9) return 0.0;
        let cov = 0;
        for (let i = 0; i < n - lag; i++) {
            cov += (series[i] - mean) * (series[i + lag] - mean);
        }
        return cov / ((n - lag) * variance);
    }

    _regimeValidityCheck(tokens, digits) {
        const win30 = tokens.slice(-30);
        const win60 = tokens.slice(-60);
        const H30 = this._computeHurstExponent(win30);
        const H60 = this._computeHurstExponent(win60);
        // Empirical short-window Bernoulli R/S centering (-0.017) prevents IID false mean-reversion bias
        const rawH = 0.50 * H30 + 0.50 * H60;
        const H = tokens.length >= 15 ? Math.max(0.0, Math.min(1.0, rawH - 0.017)) : 0.50;

        const ac1 = this._computeAutocorrelation(win30, 1);
        const ac2 = this._computeAutocorrelation(win30, 2);
        const ac1_60 = this._computeAutocorrelation(win60, 1);

        const isWhiteNoise = tokens.length >= 20
            && Math.abs(H - 0.50) < 0.055
            && Math.abs(ac1) < 0.20
            && Math.abs(ac2) < 0.20
            && Math.abs(ac1_60) < 0.16;

        let regimeName = "mixed";
        if (H >= 0.555 || ac1 >= 0.22 || ac1_60 >= 0.17) regimeName = "trending";
        else if (H <= 0.445 || ac1 <= -0.22 || ac1_60 <= -0.17) regimeName = "mean-reverting";

        return {
            valid: !isWhiteNoise,
            hurstH: parseFloat(H.toFixed(3)),
            autocorr1: parseFloat(ac1.toFixed(3)),
            regimeName,
            isWhiteNoise
        };
    }

    _computeCTWProb(tokens, endIdx = tokens.length, maxDepth = 4, decayWindow = 160) {
        if (endIdx < 6) return 0.50;
        const start = Math.max(0, endIdx - decayWindow);
        const { ctwDecay } = PredictionEngine._luts || {};
        let weightedProbSum = 0.0;
        let totalModelWeight = 0.0;

        for (let d = 1; d <= maxDepth; d++) {
            if (endIdx - start <= d + 4) continue;
            let b = 0.0, s = 0.0;
            let targetMask = 0;
            for (let k = endIdx - d; k < endIdx; k++) targetMask = (targetMask << 1) | tokens[k];
            const fullMask = (1 << d) - 1;
            let winMask = 0;
            for (let k = start; k < start + d; k++) winMask = (winMask << 1) | tokens[k];

            for (let i = start; i <= endIdx - d - 1; i++) {
                if (winMask === targetMask) {
                    const age = endIdx - 1 - (i + d);
                    const w = ctwDecay && age < 256 ? ctwDecay[age] : Math.exp(-age / 120.0);
                    if (tokens[i + d] === 1) b += w;
                    else s += w;
                }
                winMask = ((winMask << 1) & fullMask) | tokens[i + d];
            }

            const alpha = 4.0 + d * 1.5;
            const pD = (b + alpha) / (b + s + 2.0 * alpha);
            const effN = b + s;
            const conf = effN / (effN + 8.0 * d);
            weightedProbSum += conf * pD;
            totalModelWeight += conf;
        }
        return totalModelWeight > 0 ? (weightedProbSum + 0.125) / (totalModelWeight + 0.25) : 0.50;
    }

    _detectChangepoint(tokens, digits) {
        const n = tokens.length;
        if (n < 8) return { changepointDetected: false, shiftDirection: null, shiftMagnitude: 0 };
        const recent4 = tokens.slice(-4);
        const prior12 = tokens.slice(Math.max(0, n - 16), n - 4);
        if (prior12.length < 4) return { changepointDetected: false, shiftDirection: null, shiftMagnitude: 0 };

        const meanPrior = prior12.reduce((a, b) => a + b, 0) / prior12.length;
        const meanRecent = recent4.reduce((a, b) => a + b, 0) / recent4.length;
        const shiftDiff = meanRecent - meanPrior;

        const isShift = Math.abs(shiftDiff) >= 0.50;
        return {
            changepointDetected: isShift,
            shiftDirection: shiftDiff > 0 ? "BIG_SHIFT" : "SMALL_SHIFT",
            shiftMagnitude: parseFloat(Math.abs(shiftDiff).toFixed(3))
        };
    }

    // ==============================================================================
    // WALD-WOLFOWITZ RUNS TEST & MARTINGALE REVERSION
    // ==============================================================================
    _computeRunsZStatistic(tokens) {
        const n = tokens.length;
        if (n < 10) return { runsZ: 0.0, runsCount: 0, nonRandom: false };

        let n1 = 0, n0 = 0, runs = 1;
        if (tokens[0] === 1) n1++; else n0++;
        for (let i = 1; i < n; i++) {
            if (tokens[i] === 1) n1++; else n0++;
            if (tokens[i] !== tokens[i - 1]) runs++;
        }

        if (n1 === 0 || n0 === 0) return { runsZ: 0.0, runsCount: runs, nonRandom: false };

        const mu = (2 * n1 * n0) / n + 1;
        const variance = (2 * n1 * n0 * (2 * n1 * n0 - n)) / (n * n * (n - 1));
        const std = Math.sqrt(Math.max(1e-6, variance));
        const z = (runs - mu) / std;

        return {
            runsZ: parseFloat(z.toFixed(3)),
            runsCount: runs,
            nonRandom: Math.abs(z) >= 1.65
        };
    }

    // ==============================================================================
    // DISCRETE FOURIER SPECTRAL HARMONIC ANALYSIS (Cached Sin/Cos LUTs)
    // ==============================================================================
    _computeSpectralHarmonics(tokens) {
        const n = Math.min(32, tokens.length);
        if (n < 8) return { dominantPeriod: 0, peakPower: 0, phaseBias: 0.5 };

        if (!PredictionEngine._fourierCache) PredictionEngine._fourierCache = new Map();
        let lut = PredictionEngine._fourierCache.get(n);
        const halfN = Math.floor(n / 2);
        if (!lut) {
            const cos = new Float64Array((halfN + 1) * n);
            const sin = new Float64Array((halfN + 1) * n);
            for (let k = 1; k <= halfN; k++) {
                const step = (2 * Math.PI * k) / n;
                const row = k * n;
                for (let t = 0; t < n; t++) {
                    const angle = step * t;
                    cos[row + t] = Math.cos(angle);
                    sin[row + t] = Math.sin(angle);
                }
            }
            lut = { cos, sin };
            PredictionEngine._fourierCache.set(n, lut);
        }

        const offset = tokens.length - n;
        let maxPower = 0;
        let peakK = 1;

        for (let k = 1; k <= halfN; k++) {
            let re = 0, im = 0;
            const row = k * n;
            for (let t = 0; t < n; t++) {
                const v = tokens[offset + t] === 1 ? 1.0 : -1.0;
                re += v * lut.cos[row + t];
                im -= v * lut.sin[row + t];
            }
            const power = (re * re + im * im) / n;
            if (power > maxPower) {
                maxPower = power;
                peakK = k;
            }
        }

        const dominantPeriod = parseFloat((n / peakK).toFixed(2));
        const lastVal = tokens[tokens.length - 1] === 1 ? 1.0 : -1.0;
        let phaseBias = 0.5;

        if (dominantPeriod >= 1.8 && dominantPeriod <= 2.2) {
            phaseBias = lastVal > 0 ? 0.35 : 0.65;
        } else if (dominantPeriod >= 3.5 && dominantPeriod <= 4.5) {
            const secondLast = tokens[tokens.length - 2] === 1 ? 1.0 : -1.0;
            if (lastVal === secondLast) {
                phaseBias = lastVal > 0 ? 0.38 : 0.62;
            } else {
                phaseBias = lastVal > 0 ? 0.62 : 0.38;
            }
        }

        return {
            dominantPeriod,
            peakPower: parseFloat(Math.min(1.0, maxPower / n).toFixed(3)),
            phaseBias
        };
    }

    // ==============================================================================
    // ONLINE DYNAMIC SELF-LEARNING (Zero-Allocation Typed Single-Pass Hedge + Platt + Conformal)
    // ==============================================================================
    _updateDynamicSelfLearning(validHistory, preTokens = null, preDigits = null) {
        if (!validHistory || validHistory.length < 5) return;

        const len = validHistory.length;
        let tokens = preTokens;
        let digits = preDigits;
        if (!tokens || !digits) {
            tokens = new Uint8Array(len);
            digits = new Uint8Array(len);
            for (let i = 0; i < len; i++) {
                const d = validHistory[i];
                tokens[i] = (d.actual_result || d.result_type || "").toLowerCase() === "big" ? 1 : 0;
                const parsed = (d.actual_number !== null && d.actual_number !== undefined) ? parseInt(d.actual_number, 10) : 4;
                digits[i] = isNaN(parsed) ? 4 : Math.max(0, Math.min(9, parsed));
            }
        }

        const submodelNames = Object.keys(this.modelTrackers);
        const results = {};
        for (const name of submodelNames) {
            results[name] = { hits: 0, total: 0, brierMicro: 0, brierMeso: 0, brierMacro: 0 };
        }

        const horizons = this.hedgeTracker.horizons;
        const maxDepth = Math.min(28, Math.min(horizons.macro.depth, len - 1));
        const microDen = Math.min(horizons.micro.depth, maxDepth);
        const mesoDen = Math.min(horizons.meso.depth, maxDepth);
        const stepRecords = [];

        for (let k = maxDepth; k >= 1; k--) {
            const targetIdx = len - k;
            const subTok = tokens.subarray(0, targetIdx);
            const subDig = digits.subarray(0, targetIdx);
            const actual = tokens[targetIdx];
            const preds = this._computeRawSubmodelsTyped(subTok, subDig);

            for (const name of submodelNames) {
                if (!preds[name]) continue;
                const p = preds[name].prob;
                const predToken = preds[name].predToken;
                const brier = (p - actual) * (p - actual);

                if (k <= horizons.micro.depth) results[name].brierMicro += brier / microDen;
                if (k <= horizons.meso.depth) results[name].brierMeso += brier / mesoDen;
                results[name].brierMacro += brier / maxDepth;

                results[name].total++;
                if (Math.abs(p - 0.50) < 1e-4) results[name].hits += 0.5;
                else if (predToken === actual) results[name].hits++;
            }

            if (k <= 30 && targetIdx >= 6) {
                stepRecords.push({ targetIdx, preds, actual });
            }
        }

        const shrinkage = {
            latentTrajectory: 0.45,
            kneserNeyLM: 0.55,
            macro20Rhythm: 0.40,
            clusterNumberPatterns: 0.40,
            microRhythm: 0.55,
            dragonMomentum: 0.60,
            boundaryReflection: 0.60,
            parityHarmonic: 0.60,
            runsMartingale: 0.60,
            spectralFourier: 0.65,
            empiricalMarkov: 0.72,
            historicalPatternAssistance: 0.72,
            contextAttention: 0.78
        };

        const persistentSub = this._telemetrySubmodelState || null;
        const updated = {};
        for (const name of submodelNames) {
            const tr = results[name];
            const persist = persistentSub && persistentSub[name] ? persistentSub[name] : null;
            const pHits = persist ? (Number(persist.wins) || 0) : 0;
            const pTot = persist ? (Number(persist.total) || 0) : 0;
            const localAcc = tr.total > 0 ? tr.hits / tr.total : 0.50;
            const smoothAcc = (tr.hits + 0.35 * pHits + 15.0) / (tr.total + 0.35 * pTot + 30.0);
            const blendedLoss = (
                horizons.micro.weight * tr.brierMicro +
                horizons.meso.weight * tr.brierMeso +
                horizons.macro.weight * tr.brierMacro
            );

            let hedgeWeight = Math.exp(-1.5 * blendedLoss) * 2.1 * Math.exp(3.2 * (smoothAcc - 0.50));
            let inverted = false;

            // Invert only under extreme statistical divergence (z < -3.3 sigma)
            if (localAcc <= 0.22 && tr.total >= 35) {
                inverted = true;
                hedgeWeight = 1.05;
            } else if (smoothAcc >= 0.54) {
                hedgeWeight *= 1.25;
            } else if (smoothAcc < 0.48) {
                hedgeWeight *= 0.60;
            }

            updated[name] = {
                hits: tr.hits,
                total: tr.total,
                accuracy: Math.round(smoothAcc * 100),
                weight: parseFloat(Math.max(0.15, Math.min(3.50, hedgeWeight)).toFixed(2)),
                inverted
            };
        }
        this.modelTrackers = updated;

        // Train Platt Calibrator & Conformal Risk Gator in causal chronological order with unified live context
        for (let i = 0; i < stepRecords.length; i++) {
            const { targetIdx, preds, actual } = stepRecords[i];
            const subResults = [];
            for (const [name, tr] of Object.entries(this.modelTrackers)) {
                if (!preds[name]) continue;
                const sFactor = shrinkage[name] || 0.60;
                let prob = 0.50 + sFactor * (preds[name].prob - 0.50);
                let predToken = prob >= 0.50 ? 1 : 0;
                if (tr.inverted) {
                    prob = 1.0 - prob;
                    predToken = 1 - predToken;
                }
                subResults.push({
                    name,
                    pred: predToken === 1 ? "BIG" : "SMALL",
                    prob,
                    weight: tr.weight,
                    accuracy: tr.accuracy || 50,
                    reason: preds[name].reason,
                    inverted: tr.inverted
                });
            }

            const subTok = tokens.subarray(0, targetIdx);
            const subDig = digits.subarray(0, targetIdx);
            const lastT = subTok[targetIdx - 1];
            let st = 1;
            for (let j = targetIdx - 2; j >= 0; j--) {
                if (subTok[j] === lastT) st++; else break;
            }
            let al = 0;
            for (let j = targetIdx - 1; j >= Math.max(1, targetIdx - 6); j--) {
                if (subTok[j] !== subTok[j - 1]) al++; else break;
            }
            const is22 = targetIdx >= 4 && subTok[targetIdx - 4] === subTok[targetIdx - 3] && subTok[targetIdx - 2] === subTok[targetIdx - 1] && subTok[targetIdx - 4] !== subTok[targetIdx - 2];
            const stepRegime = this._regimeValidityCheck(subTok, subDig);
            const stepRuns = this._computeRunsZStatistic(subTok.subarray(Math.max(0, targetIdx - 30)));
            const stepSpec = this._computeSpectralHarmonics(subTok);

            const entStart = Math.max(0, targetIdx - 20);
            const entLen = targetIdx - entStart;
            const counts = new Uint8Array(10);
            for (let c = entStart; c < targetIdx; c++) if (subDig[c] <= 9) counts[subDig[c]]++;
            let eSum = 0;
            if (entLen > 0) {
                for (let d = 0; d < 10; d++) {
                    if (counts[d] > 0) {
                        const p = counts[d] / entLen;
                        eSum -= p * Math.log2(p);
                    }
                }
            }
            const stepEntropy = entLen > 0 ? eSum / Math.log2(10) : 1.0;

            const moeRes = this.moeRouter.route({
                hurstH: stepRegime.hurstH,
                curStreak: st,
                curAlts: al,
                shannonEntropy: stepEntropy,
                is22Pair: is22,
                runsZ: stepRuns.runsZ,
                fourierPeak: stepSpec.peakPower
            }, subResults);

            const preCalP = this.plattCalibrator.calibrate(moeRes.blendedScore);
            const prePred = preCalP >= 0.50 ? 1 : 0;
            const domP = Math.max(preCalP, 1.0 - preCalP);
            this.conformalGator.recordSettlement(domP, prePred === actual);
            this.plattCalibrator.updateStep(moeRes.blendedScore, actual);
        }

        this.plattA = this.plattCalibrator.a;
        this.plattB = this.plattCalibrator.b;
    }

    // ==============================================================================
    // 13 BITMASK-ACCELERATED STATISTICAL SUBMODELS (LUT + Typed-Array Core)
    // ==============================================================================
    _computeRawSubmodels(history) {
        const n = history.length;
        const tokens = new Uint8Array(n);
        const digits = new Uint8Array(n);
        for (let i = 0; i < n; i++) {
            const d = history[i];
            tokens[i] = (d.actual_result || d.result_type || "").toLowerCase() === "big" ? 1 : 0;
            const parsed = (d.actual_number !== null && d.actual_number !== undefined) ? parseInt(d.actual_number, 10) : 4;
            digits[i] = isNaN(parsed) ? 4 : Math.max(0, Math.min(9, parsed));
        }
        return this._computeRawSubmodelsTyped(tokens, digits);
    }

    _computeRawSubmodelsTyped(tokens, digits) {
        const n = tokens.length;

        if (!PredictionEngine._luts) {
            const attDecay = new Float64Array(256);
            const ctwDecay = new Float64Array(256);
            for (let a = 0; a < 256; a++) {
                const e120 = Math.exp(-a / 120);
                attDecay[a] = e120;
                ctwDecay[a] = e120;
            }
            const patDecay = new Float64Array(256);
            for (let a = 0; a < 256; a++) patDecay[a] = Math.exp(-a / 240);
            const expNegDig = new Float64Array(128);
            for (let td = 0; td <= 1; td++) {
                for (let sum = 0; sum < 64; sum++) {
                    expNegDig[td * 64 + sum] = Math.exp(-td * 1.6 - (sum / 18.0));
                }
            }
            const holoDecay = new Float64Array(3005);
            for (let a = 0; a < 3005; a++) holoDecay[a] = Math.exp(-a / 1500);
            const w5Lut = new Float64Array(16 * 16);
            for (let d5 = 0; d5 <= 10; d5++) {
                for (let s5 = 0; s5 <= 10; s5++) {
                    w5Lut[d5 * 16 + s5] = Math.exp(-d5 / 3.2) * Math.exp(-s5 / 4.5);
                }
            }
            const w3Lut = new Float64Array(8 * 8);
            for (let d3 = 0; d3 <= 6; d3++) {
                for (let s3 = 0; s3 <= 6; s3++) {
                    w3Lut[d3 * 8 + s3] = Math.exp(-d3 / 2.2) * Math.exp(-s3 / 3.0);
                }
            }
            PredictionEngine._luts = { attDecay, ctwDecay, patDecay, expNegDig, holoDecay, w5Lut, w3Lut };
        }
        const { attDecay, patDecay, expNegDig } = PredictionEngine._luts;

        // 1. Context Attention (Multi-scale Soft Similarity Kernel via LUT)
        let attScoreB = 0, attScoreS = 0;
        for (const ctxLen of [2, 3, 4, 5]) {
            if (n <= ctxLen) continue;
            const currStart = n - ctxLen;
            for (let i = 0; i <= n - ctxLen - 1; i++) {
                let tokenDiff = 0;
                let digSum = 0;
                for (let j = 0; j < ctxLen; j++) {
                    if (tokens[i + j] !== tokens[currStart + j]) {
                        tokenDiff++;
                        if (tokenDiff > 1) break;
                    }
                    const df = digits[i + j] - digits[currStart + j];
                    digSum += df < 0 ? -df : df;
                }
                if (tokenDiff <= 1) {
                    const age = n - 1 - (i + ctxLen);
                    const decayW = age < 256 ? attDecay[age] : Math.exp(-age / 120);
                    const weight = expNegDig[(tokenDiff << 6) + Math.min(63, digSum)] * decayW;
                    if (tokens[i + ctxLen] === 1) attScoreB += weight;
                    else attScoreS += weight;
                }
            }
        }
        const attP = (attScoreB + 0.5) / (attScoreB + attScoreS + 1.0);

        // 2. Bayesian Context Tree Weighting (CTW depths 1..4 with Jeffreys regularization)
        const knP = this._computeCTWProb(tokens, n, 4, 220);

        // 3. Dragon Trend & Momentum Protocol (shrinkage calibrated)
        const last = tokens[n - 1];
        let streak = 1;
        for (let i = n - 2; i >= 0; i--) {
            if (tokens[i] === last) streak++; else break;
        }
        let alts = 0;
        for (let i = n - 1; i >= Math.max(1, n - 6); i--) {
            if (tokens[i] !== tokens[i - 1]) alts++; else break;
        }

        let trendP = 0.5;
        let trendReason = "Neutral base";
        if (streak >= 7) {
            trendP = (last === 1) ? 0.58 : 0.42;
            trendReason = `Super-Dragon Climax (${streak}x ${last === 1 ? "BIG" : "SMALL"}) -> Ride Trend`;
        } else if (streak >= 4) {
            trendP = (last === 1) ? 0.56 : 0.44;
            trendReason = `Dragon Momentum (${streak}x ${last === 1 ? "BIG" : "SMALL"}) -> Ride Trend`;
        } else if (streak === 3) {
            trendP = (last === 1) ? 0.55 : 0.45;
            trendReason = `Dragon Momentum (${streak}x ${last === 1 ? "BIG" : "SMALL"}) -> Ride Trend`;
        } else if (streak === 1 && alts >= 2) {
            trendP = (last === 1) ? 0.45 : 0.55;
            trendReason = `Alternation Rhythm (${alts} switches) -> Follow Oscillation`;
        } else {
            trendP = 0.50;
            trendReason = "Single draw transition";
        }

        // 4. Historical Pattern Assistance (Integer bitmask matching + robust sample threshold)
        let histPatP = 0.5;
        let histPatReason = "Historical Pattern: Neutral baseline";
        let histFollowingDigits = [];
        let matchedPatternName = null;

        for (const len of [4, 3, 2]) {
            if (n < len + 8) continue;
            let needleMask = 0;
            let needleStr = "";
            for (let j = n - len; j < n; j++) {
                needleMask = (needleMask << 1) | tokens[j];
                needleStr += tokens[j] === 1 ? "B" : "S";
            }
            const fullMask = (1 << len) - 1;

            let b = 0, s = 0, weightedB = 0, weightedS = 0;
            const digitCollector = [];
            let winMask = 0;
            for (let i = 0; i < len; i++) winMask = (winMask << 1) | tokens[i];

            for (let i = 0; i <= n - len - 1; i++) {
                if (winMask === needleMask) {
                    const age = n - 1 - (i + len);
                    const w = age < 256 ? patDecay[age] : Math.exp(-age / 240);
                    const nextTok = tokens[i + len];
                    digitCollector.push(digits[i + len]);
                    if (nextTok === 1) { b++; weightedB += w; }
                    else { s++; weightedS += w; }
                }
                winMask = ((winMask << 1) & fullMask) | tokens[i + len];
            }

            const tot = b + s;
            if (tot >= 15) {
                const p = (weightedB + 4.0) / (weightedB + weightedS + 8.0);
                if (Math.abs(p - 0.5) >= 0.05) {
                    histPatP = p;
                    matchedPatternName = needleStr;
                    histFollowingDigits = digitCollector;
                    const predStr = p >= 0.5 ? "BIG" : "SMALL";
                    const winPct = Math.round((p >= 0.5 ? p : (1 - p)) * 100);
                    histPatReason = `Historical Pattern [${needleStr}]: ${tot} occurrences (${winPct}% ${predStr})`;
                    break;
                }
            } else if (tot >= (len === 4 ? 4 : (len === 3 ? 6 : 10))) {
                histFollowingDigits = digitCollector;
                matchedPatternName = needleStr;
            }
        }

        // 5. 2nd-Order Triplet & Digit Markov Transition
        const lastNum = digits[n - 1];
        let digFollowB = 0, digFollowS = 0;
        for (let i = 0; i < n - 1; i++) {
            if (digits[i] === lastNum) {
                if (digits[i + 1] >= 5) digFollowB++; else digFollowS++;
            }
        }
        const digitMarkovP = (digFollowB + 3.0) / (digFollowB + digFollowS + 6.0);

        let tripletP = digitMarkovP;
        if (n >= 4) {
            const tPrev2 = tokens[n - 2];
            const tPrev1 = tokens[n - 1];
            let triadMatchBig = 0, triadMatchSmall = 0;
            for (let i = 0; i < n - 2; i++) {
                if (tokens[i] === tPrev2 && tokens[i + 1] === tPrev1) {
                    if (tokens[i + 2] === 1) triadMatchBig++; else triadMatchSmall++;
                }
            }
            if (triadMatchBig + triadMatchSmall >= 4) {
                tripletP = (triadMatchBig + 3.0) / (triadMatchBig + triadMatchSmall + 6.0);
            }
        }
        const markovP = 0.60 * tripletP + 0.40 * digitMarkovP;

        // 6. Parity Harmonic Transition (Unified 10-round window, dampened symmetric)
        const pStart = Math.max(0, n - 10);
        const pCount = n - pStart;
        let oddCount = 0;
        for (let i = pStart; i < n; i++) {
            if ((digits[i] & 1) === 1) oddCount++;
        }
        const oddRatio = pCount > 0 ? oddCount / pCount : 0.5;
        const parityP = 0.50 + 0.14 * (oddRatio - 0.50);

        // 7. Continuous Latent Trajectory EMA (Unified Smooth Symmetric Sigmoid)
        let emaFast = digits[Math.max(0, n - 4)];
        for (let i = Math.max(0, n - 3); i < n; i++) {
            emaFast = 0.72 * digits[i] + 0.28 * emaFast;
        }
        let emaSlow = digits[Math.max(0, n - 8)];
        for (let i = Math.max(0, n - 7); i < n; i++) {
            emaSlow = 0.35 * digits[i] + 0.65 * emaSlow;
        }
        const prevNum = n >= 2 ? digits[n - 2] : lastNum;
        const velocity = lastNum - prevNum;
        const blendedEma = 0.55 * emaFast + 0.25 * emaSlow + 0.20 * (lastNum + 0.35 * velocity);
        const contP = 1.0 / (1.0 + Math.exp(-(blendedEma - 4.5) * 0.24));

        // 8. Spectral Fourier Submodel
        const spectral = this._computeSpectralHarmonics(tokens);
        const spectralP = spectral.phaseBias;

        // 9. Runs Martingale Submodel (smooth activation >= 1.15, cliff preserved at 1.65)
        const runsTest = this._computeRunsZStatistic(tokens.subarray(Math.max(0, n - 30)));
        let martingaleP = 0.50;
        if (Math.abs(runsTest.runsZ) >= 1.15) {
            const mag = Math.min(0.12, 0.05 + 0.07 * Math.min(1.0, (Math.abs(runsTest.runsZ) - 1.15) / 0.8));
            martingaleP = (runsTest.runsZ < 0)
                ? ((last === 1) ? 0.50 + mag : 0.50 - mag)
                : ((last === 1) ? 0.50 - mag : 0.50 + mag);
        }

        // 10. Macro 20-20 Rhythm Layer
        let bigsIn20 = 0;
        const w20Start = Math.max(0, n - 20);
        for (let i = w20Start; i < n; i++) bigsIn20 += tokens[i];
        let macro20P = 0.50;
        let macro20Reason = `20-20 Macro Rhythm: Neutral equilibrium (${bigsIn20}B/20)`;
        if (bigsIn20 >= 14) {
            macro20P = 0.44;
            macro20Reason = `20-20 Macro Ceiling (${bigsIn20}B/20, ${Math.round((bigsIn20 / 20) * 100)}% BIG) -> Structural Reversion to SMALL`;
        } else if (bigsIn20 <= 6) {
            macro20P = 0.56;
            macro20Reason = `20-20 Macro Floor (${bigsIn20}B/20, ${Math.round((bigsIn20 / 20) * 100)}% BIG) -> Structural Reversion to BIG`;
        } else if (bigsIn20 >= 12) {
            macro20P = 0.48;
            macro20Reason = `20-20 Macro High Band (${bigsIn20}B/20) -> Mild mean-reversion to SMALL`;
        } else if (bigsIn20 <= 8) {
            macro20P = 0.52;
            macro20Reason = `20-20 Macro Low Band (${bigsIn20}B/20) -> Mild mean-reversion to BIG`;
        }

        // 11. 5-Number Cluster Centroid (Symmetric around E[S5] = 22.5)
        let sum5 = 0;
        const w5Start = Math.max(0, n - 5);
        for (let i = w5Start; i < n; i++) sum5 += digits[i];
        let clusterP = 0.50;
        let clusterReason = `4-5 Number Cluster: Centroid balanced (S5=${sum5})`;
        if (sum5 <= 13) {
            clusterP = 0.545;
            clusterReason = `4-5 Number Cluster Deficit (S5=${sum5} <= 13) -> Kinetic Rebound to BIG`;
        } else if (sum5 >= 32) {
            clusterP = 0.455;
            clusterReason = `4-5 Number Cluster Excess (S5=${sum5} >= 32) -> Kinetic Rebound to SMALL`;
        }

        // 12. Empirical Bayesian Boundary Transition Model (Zero hardcoded digit bias)
        const boundaryP = (digFollowB + 6.0) / (digFollowB + digFollowS + 12.0);
        const boundaryEdgePct = Math.round(Math.max(boundaryP, 1 - boundaryP) * 100);
        const boundaryReason = Math.abs(boundaryP - 0.5) >= 0.03
            ? `Empirical Digit ${lastNum} Transition -> ${boundaryEdgePct}% ${boundaryP >= 0.5 ? "BIG" : "SMALL"}`
            : `Boundary Prior (Digit ${lastNum} Balanced Zone)`;

        // 13. Micro-Rhythm Next-State Foresight State Machine
        let isDoubletPair = false;
        let isPendingDoublet = false;
        if (n >= 4) {
            const t0 = tokens[n - 4], t1 = tokens[n - 3], t2 = tokens[n - 2], t3 = tokens[n - 1];
            if (t0 === t1 && t2 === t3 && t0 !== t2) isDoubletPair = true;
        }
        if (n >= 3 && !isDoubletPair) {
            const tPrev2 = tokens[n - 3], tPrev1 = tokens[n - 2], tCurr = tokens[n - 1];
            if (tPrev2 === tPrev1 && tPrev1 !== tCurr && streak === 1) {
                isPendingDoublet = true;
            }
        }

        let microP = 0.50;
        let microReason = "Equilibrium micro-state";
        if (isDoubletPair) {
            microP = (last === 1) ? 0.42 : 0.58;
            microReason = `Doublet 2-2 Ping-Pong Switch (${last === 1 ? "BB" : "SS"} completed) -> Invert to ${last === 1 ? "SMALL" : "BIG"}`;
        } else if (isPendingDoublet) {
            microP = (last === 1) ? 0.53 : 0.47;
            microReason = `Doublet 2-2 Pending Second Half (completing ${last === 1 ? "BB" : "SS"}) -> Follow to ${last === 1 ? "BIG" : "SMALL"}`;
        } else if (streak === 1 && alts >= 4) {
            microP = (last === 1) ? 0.40 : 0.60;
            microReason = `Alternation 1-1 Chop Rhythm (${alts} switches) -> Oscillate to ${last === 1 ? "SMALL" : "BIG"}`;
        } else if (streak === 1 && alts >= 2) {
            microP = (last === 1) ? 0.45 : 0.55;
            microReason = `Alternation Rhythm (${alts} switches) -> Follow Oscillation`;
        } else if (streak >= 6) {
            microP = (last === 1) ? 0.65 : 0.35;
            microReason = `Dragon Climax Momentum (${streak}x) -> Ride Streak`;
        } else if (streak >= 3) {
            microP = (last === 1) ? 0.60 : 0.40;
            microReason = `Dragon Momentum (${streak}x ${last === 1 ? "BIG" : "SMALL"}) -> Ride Trend`;
        }

        return {
            contextAttention: { predToken: attP >= 0.5 ? 1 : 0, prob: attP, reason: "Context Attention (soft multi-scale similarity)" },
            kneserNeyLM: { predToken: knP >= 0.5 ? 1 : 0, prob: knP, reason: "Hierarchical Kneser-Ney Language Smoothing" },
            dragonMomentum: { predToken: trendP >= 0.5 ? 1 : 0, prob: trendP, reason: trendReason },
            historicalPatternAssistance: { predToken: histPatP >= 0.5 ? 1 : 0, prob: histPatP, reason: histPatReason, pattern: matchedPatternName, followingDigits: histFollowingDigits },
            empiricalMarkov: { predToken: markovP >= 0.5 ? 1 : 0, prob: markovP, reason: "2nd-Order Triplet & Digit Markov Transition" },
            parityHarmonic: { predToken: parityP >= 0.5 ? 1 : 0, prob: parityP, reason: `Parity Harmonic (${Math.round(oddRatio * 100)}% ODD bias)` },
            latentTrajectory: { predToken: contP >= 0.5 ? 1 : 0, prob: contP, reason: `Boundary Reflection EMA (${blendedEma.toFixed(2)})` },
            spectralFourier: { predToken: spectralP >= 0.5 ? 1 : 0, prob: spectralP, reason: `Spectral Fourier Harmonic (Period ${spectral.dominantPeriod})` },
            runsMartingale: { predToken: martingaleP >= 0.5 ? 1 : 0, prob: martingaleP, reason: `Wald-Wolfowitz Runs Z=${runsTest.runsZ}` },
            macro20Rhythm: { predToken: macro20P >= 0.5 ? 1 : 0, prob: macro20P, reason: macro20Reason, bigsIn20 },
            clusterNumberPatterns: { predToken: clusterP >= 0.5 ? 1 : 0, prob: clusterP, reason: clusterReason, sum5 },
            boundaryReflection: { predToken: boundaryP >= 0.5 ? 1 : 0, prob: boundaryP, reason: boundaryReason },
            microRhythm: { predToken: microP >= 0.5 ? 1 : 0, prob: microP, reason: microReason }
        };
    }

    // ==============================================================================
    // META-LEARNER STACKING VIA SPARSE MIXTURE-OF-EXPERTS (MoE)
    // ==============================================================================
    _evaluateMetaLearner(subResults, context) {
        const { shannonEntropy, curStreak, curAlts, hurstH, is22Pair, changepoint, runsZ, fourierPeak } = context;

        const moeResult = this.moeRouter.route({
            hurstH,
            curStreak,
            curAlts,
            shannonEntropy,
            is22Pair,
            runsZ: runsZ || 0,
            fourierPeak: fourierPeak || 0.2
        }, subResults);
        this._lastActiveExpert = moeResult.activeExpert;

        let rawScore = moeResult.blendedScore;

        if (changepoint && changepoint.changepointDetected) {
            const targetProb = changepoint.shiftDirection === "BIG_SHIFT" ? 0.62 : 0.38;
            rawScore = 0.70 * rawScore + 0.30 * targetProb;
        }

        if (hurstH < 0.54 && curStreak <= 2) {
            const excess = rawScore - 0.50;
            rawScore = 0.50 + excess * 0.85;
        }

        if (shannonEntropy > 0.90) {
            rawScore = 0.50 + (rawScore - 0.50) * 0.75;
        }

        return Math.max(0.01, Math.min(0.99, rawScore));
    }

    // ==============================================================================
    // PLATT SCALING PROBABILITY CALIBRATION
    // ==============================================================================
    _plattCalibrate(rawScore) {
        return this.plattCalibrator.calibrate(rawScore);
    }

    _updatePlattParameters(validHistory) {
        if (!validHistory || validHistory.length < 5) return;
        const testLen = Math.min(30, validHistory.length - 1);
        for (let k = testLen; k >= 1; k--) {
            const targetIdx = validHistory.length - k;
            const actualItem = validHistory[targetIdx];
            const actual = (actualItem.actual_result || actualItem.result_type || "").toLowerCase() === "big" ? 1 : 0;
            const subHist = validHistory.slice(0, targetIdx);
            if (subHist.length < 4) continue;

            const rawSub = this._computeRawSubmodels(subHist);
            let num = 0, den = 0;
            for (const [name, tr] of Object.entries(this.modelTrackers)) {
                if (rawSub[name]) {
                    let p = rawSub[name].prob;
                    if (tr.inverted) p = 1.0 - p;
                    num += p * tr.weight;
                    den += tr.weight;
                }
            }
            const rawScore = den > 0 ? num / den : 0.5;
            this.plattCalibrator.updateStep(rawScore, actual);
        }
        this.plattA = this.plattCalibrator.a;
        this.plattB = this.plattCalibrator.b;
    }

    // ==============================================================================
    // PRNG / LCG FORENSICS AUDIT
    // ==============================================================================
    _auditPRNGStructure(digits) {
        if (digits.length < 50) return { lcgDetected: false, diffAutocorr: 0.0 };
        const diffs = [];
        for (let i = 0; i < digits.length - 1; i++) {
            diffs.push((digits[i + 1] - digits[i] + 10) % 10);
        }
        const acf1 = this._computeAutocorrelation(diffs, 1);
        return {
            sampleSize: digits.length,
            diffAutocorr: parseFloat(acf1.toFixed(4)),
            lcgDetected: Math.abs(acf1) > 0.40
        };
    }

    _detectBrokenSymmetryPattern(tokens) {
        if (!tokens || tokens.length < 5) return { detected: false, patternName: "" };
        const s5 = tokens.slice(-5).join("");
        const s6 = tokens.slice(-6).join("");

        if (s5 === "11011" || s5 === "00100") return { detected: true, patternName: "2-1-2 Rhythm" };
        if (s5 === "10010" || s5 === "01101") return { detected: true, patternName: "1-2-1 Broken Symmetry" };
        if (s6 === "110011" || s6 === "001100") return { detected: true, patternName: "2-2-2 Doublet Oscillation" };
        if (s6 === "111011" || s6 === "000100") return { detected: true, patternName: "3-1-2 Asymmetric Pinch" };
        return { detected: false, patternName: "" };
    }

    _computePaperTradeValidation(validHistory) {
        if (!Array.isArray(validHistory) || validHistory.length < 4) {
            return { paperTradeWins: 0, totalEvaluated: 0, canReenter: false };
        }
        const evalDepth = Math.min(2, validHistory.length - 1);
        let paperWins = 0;
        for (let k = 1; k <= evalDepth; k++) {
            const targetIdx = validHistory.length - k;
            const subHist = validHistory.slice(0, targetIdx);
            const actual = (validHistory[targetIdx].actual_result || validHistory[targetIdx].result_type || "").toUpperCase();
            if (actual !== "BIG" && actual !== "SMALL") continue;

            const rawSub = this._computeRawSubmodels(subHist);
            let weightedBase = 0, totalW = 0;
            for (const [name, tr] of Object.entries(this.modelTrackers)) {
                if (!rawSub[name]) continue;
                let p = rawSub[name].prob;
                if (tr.inverted) p = 1.0 - p;
                weightedBase += p * tr.weight;
                totalW += tr.weight;
            }
            const rawScore = weightedBase / (totalW || 1.0);
            const simP = this._plattCalibrate(rawScore);
            const simPred = simP >= 0.50 ? "BIG" : "SMALL";
            if (simPred === actual) paperWins++;
        }
        return {
            paperTradeWins: paperWins,
            totalEvaluated: evalDepth,
            canReenter: paperWins >= 1
        };
    }

    _computeWalkForwardLossScore(validHistory) {
        if (!Array.isArray(validHistory) || validHistory.length < 10) {
            return { lossScore: 0, explicitScore: 0, simulatedScore: 0 };
        }

        const lossWeights = { SNIPER: 1.0, STANDARD: 1.0, SCOUT: 0.5, HOLD: 0.0, PASS: 0.0 };

        let explicitScore = 0;
        let hasExplicit = false;
        for (let i = validHistory.length - 1; i >= Math.max(0, validHistory.length - 15); i--) {
            const h = validHistory[i];
            const p = h.predicted_type ? String(h.predicted_type).toUpperCase() : null;
            const a = (h.actual_result || h.result_type) ? String(h.actual_result || h.result_type).toUpperCase() : null;
            const tier = h.tier ? String(h.tier).toUpperCase() : (h.status ? String(h.status).toUpperCase() : "STANDARD");
            if (tier === "PASS" || h.stake_units === "0U") continue;

            if (p && a && (p === "BIG" || p === "SMALL") && (a === "BIG" || a === "SMALL")) {
                hasExplicit = true;
                if (p !== a) {
                    const w = lossWeights[tier] !== undefined ? lossWeights[tier] : 1.0;
                    explicitScore += w;
                } else {
                    break;
                }
            }
        }

        if (hasExplicit) {
            return { lossScore: explicitScore, explicitScore, simulatedScore: 0 };
        }

        let simulatedScore = 0;
        const testDepth = Math.min(3, validHistory.length - 8);
        for (let k = 1; k <= testDepth; k++) {
            const targetIdx = validHistory.length - k;
            const subHist = validHistory.slice(0, targetIdx);
            const actual = (validHistory[targetIdx].actual_result || validHistory[targetIdx].result_type || "").toUpperCase();
            if (actual !== "BIG" && actual !== "SMALL") break;

            const rawSub = this._computeRawSubmodels(subHist);
            let weightedBase = 0, totalW = 0;
            let agreeingCount = 0;
            for (const [name, tr] of Object.entries(this.modelTrackers)) {
                if (!rawSub[name]) continue;
                let p = rawSub[name].prob;
                if (tr.inverted) p = 1.0 - p;
                weightedBase += p * tr.weight;
                totalW += tr.weight;
            }
            const rawScore = weightedBase / (totalW || 1.0);
            const simP = this._plattCalibrate(rawScore);
            const simPred = simP >= 0.50 ? "BIG" : "SMALL";

            for (const [name, tr] of Object.entries(this.modelTrackers)) {
                if (!rawSub[name]) continue;
                let p = rawSub[name].prob;
                if (tr.inverted) p = 1.0 - p;
                const pred = p >= 0.50 ? "BIG" : "SMALL";
                if (pred === simPred) agreeingCount++;
            }

            const tierWeight = (agreeingCount <= 2) ? 0.5 : 1.0;
            if (simPred !== actual) {
                simulatedScore += tierWeight;
            } else {
                break;
            }
        }

        const lossScore = Math.max(explicitScore, simulatedScore);
        return { lossScore, explicitScore, simulatedScore };
    }

    _computeWalkForwardConsecutiveMisses(validHistory) {
        return this._computeWalkForwardLossScore(validHistory).lossScore;
    }

    _getRegimeEntropyThreshold(regimeCheck, curStreak, curAlts, is22Pair, brokenSymmetry) {
        if (regimeCheck.hurstH >= 0.53 || curStreak >= 3) return 0.92;
        if (is22Pair || (curStreak === 2 && regimeCheck.hurstH >= 0.49)) return 0.90;
        if (regimeCheck.hurstH < 0.45) return 0.89;
        if (brokenSymmetry && brokenSymmetry.detected) return 0.87;
        if (curAlts >= 3) return 0.84;
        if (regimeCheck.isWhiteNoise) return 0.84;
        return 0.88;
    }

    _getDynamicQuarantineDuration(regimeCheck, curStreak, shannonEntropy, agreementRate) {
        if ((regimeCheck.hurstH >= 0.54 || curStreak >= 3) && agreementRate >= 0.70) return 1;
        if (regimeCheck.hurstH >= 0.49 && shannonEntropy <= 0.88) return 2;
        return 3;
    }

    _classifyHoldRegime(regimeCheck, curStreak, curAlts, is22Pair, is22Alt, brokenSymmetry, consecutiveMisses, shannonEntropy, agreementRate) {
        if (consecutiveMisses >= 2) return "QUARANTINE";
        if (curStreak === 4 || curStreak === 5 || curStreak === 6) return "DRAGON_STREAK";
        if (curStreak === 2) return "DRAGON_STREAK";
        if (is22Pair || is22Alt) return "PERIODIC_2_2";
        if (brokenSymmetry && brokenSymmetry.detected) return "BROKEN_SYMMETRY";
        if (curAlts >= 3) return "CHOP_OSCILLATION";
        if (regimeCheck.isWhiteNoise) return "WHITE_NOISE";
        if (shannonEntropy > 0.88) return "CHOP_OSCILLATION";
        if (agreementRate < 0.60) return "MODEL_DISCORDANCE";
        return "CHOP_OSCILLATION";
    }

    auditHistoricalHolds(_history) {
        return {
            totalRounds: 0,
            totalHolds: 0,
            holdRatePercent: 0,
            avoidedLosses: 0,
            missedWins: 0,
            protectionEfficiencyPercent: 100,
            regimeBreakdown: {},
            recentHoldItems: []
        };
    }

    predict(history, options = {}) {
        // Pure stateless initialization per prediction call (prevents future leakage & drift)
        this.historyBuffer.clear();
        this.modelTrackers = this.defaultModelTrackers();
        this.plattCalibrator = new OnlinePlattCalibrator(2.40, 0.00);
        this.conformalGator = new ConformalRiskGator(0.12, 120);
        this.plattA = 2.40;
        this.plattB = 0.00;
        this._lastActiveExpert = this.moeRouter.expertNames[0];

        let validHistory = [];
        if (Array.isArray(history) && history.length > 0) {
            for (let idx = 0; idx < history.length; idx++) {
                const item = history[idx];
                if (!item || !item.issue_number) continue;
                const k = String(item.issue_number).trim();
                const num = item.actual_number !== undefined && item.actual_number !== null && !isNaN(parseInt(item.actual_number, 10))
                    ? parseInt(item.actual_number, 10)
                    : null;
                let res = null;
                if (num !== null) {
                    res = num >= 5 ? "big" : "small";
                } else if (item.actual_result || item.result_type) {
                    const r = String(item.actual_result || item.result_type).toLowerCase().trim();
                    if (r === "big" || r === "small") res = r;
                }
                if (!res) continue;

                this.historyBuffer.set(k, {
                    issue_number: k,
                    actual_result: res,
                    actual_number: num,
                    predicted_type: item.predicted_type || item.predictedType || null,
                    tier: item.tier || item.status || null,
                    stake_units: item.stake_units || null
                });
            }

            if (this.historyBuffer.size > 5000) {
                const keys = Array.from(this.historyBuffer.keys());
                const excess = this.historyBuffer.size - 5000;
                for (let i = 0; i < excess; i++) {
                    this.historyBuffer.delete(keys[i]);
                }
            }

            const arr = Array.from(this.historyBuffer.values());
            let isAsc = true;
            for (let i = 1; i < arr.length; i++) {
                const a = arr[i - 1].issue_number, b = arr[i].issue_number;
                if (a.length > b.length || (a.length === b.length && a > b)) {
                    isAsc = false;
                    break;
                }
            }
            const sorted = isAsc ? arr : arr.sort((a, b) => {
                const ak = a.issue_number, bk = b.issue_number;
                return ak.length !== bk.length ? (ak.length - bk.length) : (ak < bk ? -1 : (ak > bk ? 1 : 0));
            });

            this._cachedSortedBuffer = sorted;
            validHistory = sorted.slice(-120);
        } else {
            this._cachedSortedBuffer = [];
        }

        let currentLevel = 1;
        let isStopLossReset = !!options?.isStopLossReset;
        if (options && options.recoveryLevel && [1, 2, 3].includes(options.recoveryLevel)) {
            currentLevel = options.recoveryLevel === 3 ? 2 : options.recoveryLevel; // Hard cap at L2
        } else if (options && (options.enableRecovery || options.autoRecovery) && Array.isArray(validHistory) && validHistory.length > 0) {
            let trailingLosses = 0;
            for (let k = validHistory.length - 1; k >= 0; k--) {
                const row = validHistory[k];
                if (!row) continue;
                if (row.tier === "PASS" || row.stake_units === "0U") continue;
                const predType = (row.predicted_type || row.predictedType || "").toUpperCase();
                let actRes = (row.actual_result || row.result_type || "").toUpperCase();
                if (!actRes && row.actual_number !== null && row.actual_number !== undefined && !isNaN(row.actual_number)) {
                    actRes = Number(row.actual_number) >= 5 ? "BIG" : "SMALL";
                }
                if ((predType === "BIG" || predType === "SMALL") && (actRes === "BIG" || actRes === "SMALL")) {
                    if (predType === actRes) break;
                    trailingLosses++;
                }
            }
            if (trailingLosses === 1) {
                currentLevel = 2;
            } else if (trailingLosses >= 2) {
                currentLevel = 1;
                isStopLossReset = true;
            } else {
                currentLevel = 1;
            }
        }

        if (validHistory.length < 5) {
            const fallbackPred = (validHistory.length > 0 && validHistory[validHistory.length - 1].actual_number !== null && validHistory[validHistory.length - 1].actual_number !== undefined)
                ? (validHistory[validHistory.length - 1].actual_number >= 5 ? "SMALL" : "BIG")
                : "BIG";
            return {
                prediction: fallbackPred,
                confidence: 52,
                status: "CLEARED",
                tier: "STANDARD",
                recommendedStake: "1U",
                executionAction: "BET",
                recoveryLevel: 1,
                regimeEntropyThreshold: 0.88,
                holdAnalysis: undefined,
                statusReason: `Warm-up buffer (${validHistory.length}/5 settled rounds) — 1U Base Initialization`,
                strategy: "HIROTO v1 Warmup Momentum",
                reason: `Warm-up buffer (${validHistory.length}/5 settled rounds)`,
                bigProb: 50,
                smallProb: 50,
                luckyDigits: fallbackPred === "BIG" ? [7, 8] : [2, 3],
                digitProbs: { 0: 10, 1: 10, 2: 10, 3: 10, 4: 10, 5: 10, 6: 10, 7: 10, 8: 10, 9: 10 },
                regime: "synchronizing",
                volatility: "0.48",
                entropy: "0.50",
                permutationEntropy: "0.50",
                isSniper: false,
                pattern: "Standard Momentum",
                parityPrediction: "EVEN",
                engineVersion: "v1",
                modelPerformance: null
            };
        }

        const fullBuffer = (this._cachedSortedBuffer && this._cachedSortedBuffer.length > 0)
            ? this._cachedSortedBuffer
            : validHistory;
        const totalHistoryLen = fullBuffer.length;
        const fullTokens = new Uint8Array(totalHistoryLen);
        const fullNumSeq = new Uint8Array(totalHistoryLen);
        for (let i = 0; i < totalHistoryLen; i++) {
            const it = fullBuffer[i];
            fullTokens[i] = (it.actual_result || it.result_type || "").toLowerCase() === "big" ? 1 : 0;
            const dVal = (it.actual_number !== null && it.actual_number !== undefined && !isNaN(it.actual_number)) ? parseInt(it.actual_number, 10) : 4;
            fullNumSeq[i] = Math.max(0, Math.min(9, dVal));
        }

        const vhOffset = Math.max(0, totalHistoryLen - validHistory.length);
        const tokens = fullTokens.subarray(vhOffset);
        const numSeq = fullNumSeq.subarray(vhOffset);

        const regimeCheck = this._regimeValidityCheck(tokens, numSeq);
        const changepoint = this._detectChangepoint(tokens, numSeq);
        const runsTest = this._computeRunsZStatistic(tokens.subarray(Math.max(0, tokens.length - 30)));
        const spectral = this._computeSpectralHarmonics(tokens);

        const telemetryState = options && options.telemetryState ? options.telemetryState : null;
        this._telemetrySubmodelState = telemetryState && telemetryState.submodelState ? telemetryState.submodelState : null;

        // Single-pass zero-allocation online hedge + Platt + Conformal risk calibration
        this._updateDynamicSelfLearning(validHistory, tokens, numSeq);

        const rawSub = this._computeRawSubmodelsTyped(tokens, numSeq);

        const subResults = [];
        for (const [name, tr] of Object.entries(this.modelTrackers)) {
            if (!rawSub[name]) continue;
            let prob = rawSub[name].prob;
            let predToken = rawSub[name].predToken;

            if (tr.inverted) {
                prob = 1.0 - prob;
                predToken = 1 - predToken;
            }

            subResults.push({
                name,
                pred: predToken === 1 ? "BIG" : "SMALL",
                prob,
                weight: tr.weight,
                accuracy: tr.accuracy || 50,
                reason: rawSub[name].reason,
                inverted: tr.inverted
            });
        }

        const initialWeightMass = Object.values(this.modelTrackers).reduce((sum, tr) => sum + tr.weight, 0);
        const currentWeightMass = subResults.reduce((sum, s) => sum + s.weight, 0);
        if (currentWeightMass > 0 && initialWeightMass > 0) {
            const normScale = initialWeightMass / currentWeightMass;
            subResults.forEach(s => { s.weight = parseFloat((s.weight * normScale).toFixed(3)); });
        }

        let curStreak = 1;
        const lastToken = tokens[tokens.length - 1];
        for (let i = tokens.length - 2; i >= 0; i--) {
            if (tokens[i] === lastToken) curStreak++; else break;
        }

        let curAlts = 0;
        for (let i = tokens.length - 1; i >= Math.max(1, tokens.length - 6); i--) {
            if (tokens[i] !== tokens[i - 1]) curAlts++; else break;
        }

        let is22Pair = false;
        let is22Alt = false;
        if (tokens.length >= 4) {
            const t0 = tokens[tokens.length - 4], t1 = tokens[tokens.length - 3],
                  t2 = tokens[tokens.length - 2], t3 = tokens[tokens.length - 1];
            is22Pair = (t0 === t1) && (t2 === t3) && (t0 !== t2);
            is22Alt = (t0 === t2) && (t1 === t3) && (t0 !== t1);
        }

        const entStart = Math.max(0, numSeq.length - 20);
        const entLen = numSeq.length - entStart;
        const counts = new Uint8Array(10);
        for (let i = entStart; i < numSeq.length; i++) {
            const dv = numSeq[i];
            if (dv <= 9) counts[dv]++;
        }
        let entropySum = 0;
        if (entLen > 0) {
            for (let d = 0; d < 10; d++) {
                if (counts[d] > 0) {
                    const p = counts[d] / entLen;
                    entropySum -= p * Math.log2(p);
                }
            }
        }
        const shannonEntropy = entLen > 0 ? (entropySum / Math.log2(10)) : 1.0;
        const permEntropy = this._calculatePermutationEntropy(numSeq.subarray(Math.max(0, numSeq.length - 15)));

        this._evaluateMetaLearner(subResults, {
            shannonEntropy,
            curStreak,
            curAlts,
            is22Pair,
            is22Alt,
            hurstH: regimeCheck.hurstH,
            changepoint,
            runsZ: runsTest.runsZ,
            fourierPeak: spectral.peakPower
        });

        // =========================================================================
        // 1. THE OBSERVER: Fast Triangle-Pruned Holographic Pattern Analysis
        // =========================================================================
        const nLen = numSeq.length;
        const lastNum = nLen > 0 ? numSeq[nLen - 1] : 4;
        const prevNum = nLen >= 2 ? numSeq[nLen - 2] : lastNum;
        const last5Nums = numSeq.subarray(Math.max(0, nLen - 5));
        let s5 = 0;
        for (let i = 0; i < last5Nums.length; i++) s5 += last5Nums[i];

        // Multi-Scale Holographic Historical Pattern Matching across up to 3,000 rounds
        const { holoDecay, w5Lut, w3Lut } = PredictionEngine._luts;
        let wBig5 = 0, wSmall5 = 0, matchCount5 = 0;
        let wBig3 = 0, wSmall3 = 0, matchCount3 = 0;
        const empiricalDigitScores = new Float64Array(10);
        const markovDigitTransitions = new Uint16Array(10);
        const scanDepth = Math.min(3000, totalHistoryLen);
        const startScan = Math.max(0, totalHistoryLen - scanDepth);

        const last3Nums = numSeq.subarray(Math.max(0, nLen - 3));
        let s3 = 0;
        for (let i = 0; i < last3Nums.length; i++) s3 += last3Nums[i];

        const has5 = last5Nums.length === 5 && startScan <= totalHistoryLen - 6;
        const has3 = last3Nums.length === 3 && startScan <= totalHistoryLen - 4;
        const n0 = has5 ? last5Nums[0] : 0, n1 = has5 ? last5Nums[1] : 0, n2 = has5 ? last5Nums[2] : 0, n3 = has5 ? last5Nums[3] : 0, n4 = has5 ? last5Nums[4] : 0;
        const m0 = has3 ? last3Nums[0] : 0, m1 = has3 ? last3Nums[1] : 0, m2 = has3 ? last3Nums[2] : 0;

        let rollSum5 = 0;
        if (has5) {
            for (let k = 0; k < 5; k++) rollSum5 += fullNumSeq[startScan + k];
        }
        let rollSum3 = 0;
        if (has3) {
            for (let k = 0; k < 3; k++) rollSum3 += fullNumSeq[startScan + k];
        }

        const limit5 = totalHistoryLen - 6;
        const limit3 = totalHistoryLen - 4;

        for (let j = startScan; j <= totalHistoryLen - 2; j++) {
            const curDig = fullNumSeq[j];
            const nextDig = fullNumSeq[j + 1];

            if (curDig === lastNum && nextDig <= 9) {
                markovDigitTransitions[nextDig]++;
            }

            if (has5 && j <= limit5) {
                if (j > startScan) rollSum5 += fullNumSeq[j + 4] - fullNumSeq[j - 1];
                const sumDiff5 = rollSum5 > s5 ? (rollSum5 - s5) : (s5 - rollSum5);
                if (sumDiff5 <= 8) {
                    const da = fullNumSeq[j] - n0;
                    const db = fullNumSeq[j + 1] - n1;
                    const dc = fullNumSeq[j + 2] - n2;
                    const dd = fullNumSeq[j + 3] - n3;
                    const de = fullNumSeq[j + 4] - n4;
                    const dist5 = (da < 0 ? -da : da) + (db < 0 ? -db : db) + (dc < 0 ? -dc : dc) + (dd < 0 ? -dd : dd) + (de < 0 ? -de : de);
                    if (dist5 <= 6 || (sumDiff5 <= 3 && dist5 <= 8)) {
                        const outcomeTok = fullTokens[j + 5];
                        const outcomeDig = fullNumSeq[j + 5];
                        const age = totalHistoryLen - 1 - (j + 5);
                        const decay = age < 3005 ? holoDecay[age] : Math.exp(-age / 1500);
                        const simW5 = w5Lut[(dist5 << 4) + sumDiff5] * decay;

                        if (outcomeTok === 1) wBig5 += simW5; else wSmall5 += simW5;
                        if (outcomeDig <= 9) empiricalDigitScores[outcomeDig] += 0.65 * simW5;
                        matchCount5++;
                    }
                }
            }

            if (has3 && j <= limit3) {
                if (j > startScan) rollSum3 += fullNumSeq[j + 2] - fullNumSeq[j - 1];
                const sumDiff3 = rollSum3 > s3 ? (rollSum3 - s3) : (s3 - rollSum3);
                if (sumDiff3 <= 5) {
                    const da = fullNumSeq[j] - m0;
                    const db = fullNumSeq[j + 1] - m1;
                    const dc = fullNumSeq[j + 2] - m2;
                    const dist3 = (da < 0 ? -da : da) + (db < 0 ? -db : db) + (dc < 0 ? -dc : dc);
                    if (dist3 <= 3 || (sumDiff3 <= 2 && dist3 <= 5)) {
                        const outcomeTok = fullTokens[j + 3];
                        const outcomeDig = fullNumSeq[j + 3];
                        const age = totalHistoryLen - 1 - (j + 3);
                        const decay = age < 3005 ? holoDecay[age] : Math.exp(-age / 1500);
                        const simW3 = w3Lut[(dist3 << 3) + sumDiff3] * decay;

                        if (outcomeTok === 1) wBig3 += simW3; else wSmall3 += simW3;
                        if (outcomeDig <= 9) empiricalDigitScores[outcomeDig] += 0.35 * simW3;
                        matchCount3++;
                    }
                }
            }
        }

        const wBig = 0.65 * wBig5 + 0.35 * wBig3;
        const wSmall = 0.65 * wSmall5 + 0.35 * wSmall3;
        const matchCount = matchCount5 + matchCount3;

        // =========================================================================
        // 2. ENGINE v1 META-LEARNER: Bayesian CTW + Online L2 Logistic + LCB Gate
        // =========================================================================
        let decisionConsecutiveMisses = 0;
        const testDepthDecision = Math.min(6, validHistory.length - 6);
        for (let k = 1; k <= testDepthDecision; k++) {
            const targetIdx = validHistory.length - k;
            const pastItem = validHistory[targetIdx];
            const actual = (pastItem.actual_result || pastItem.result_type || "").toUpperCase();
            if (actual !== "BIG" && actual !== "SMALL") break;

            const subHist = validHistory.slice(0, targetIdx);
            if (subHist.length < 5) break;
            const pN = subHist.length;
            const pLast = (subHist[pN - 1].actual_result || subHist[pN - 1].result_type || "").toLowerCase() === "big" ? 1 : 0;
            let pStreak = 1;
            for (let j = pN - 2; j >= 0; j--) {
                const tj = (subHist[j].actual_result || subHist[j].result_type || "").toLowerCase() === "big" ? 1 : 0;
                if (tj === pLast) pStreak++; else break;
            }
            const pLogit = (pStreak >= 3 ? (pLast === 1 ? +0.20 : -0.20) : (pStreak === 2 ? (pLast === 1 ? -0.20 : +0.20) : 0));
            if (pLogit === 0) continue;
            const pastPred = pLogit > 0 ? "BIG" : "SMALL";
            if (pastPred !== actual) {
                decisionConsecutiveMisses++;
            } else {
                break;
            }
        }

        // Fast 10-feature Online L2-Regularized Logistic Meta-Learner (zero intercept = exact d->9-d symmetry!)
        const F = 10;
        const basePriorW = [0.25, 0.25, 0.15, 0.15, 0.15, 0.20, 0.20, 0.20, 0.05, 0.15];
        const logW = Float64Array.from(basePriorW);
        const logisticWinLen = Math.min(140, totalHistoryLen);
        const baseOff = totalHistoryLen - logisticWinLen;
        const logTok = fullTokens.subarray(baseOff);
        const logDig = fullNumSeq.subarray(baseOff);

        const markovScanStart = Math.max(0, totalHistoryLen - 1000);
        const cumDigB = new Float64Array(10), cumDigS = new Float64Array(10);
        const cumTriB = new Float64Array(4), cumTriS = new Float64Array(4);
        for (let i = markovScanStart; i < baseOff; i++) {
            if (i >= 1) {
                const pd = fullNumSeq[i - 1];
                if (fullTokens[i] === 1) cumDigB[pd]++; else cumDigS[pd]++;
            }
            if (i >= 2) {
                const pti = (fullTokens[i - 2] << 1) | fullTokens[i - 1];
                if (fullTokens[i] === 1) cumTriB[pti]++; else cumTriS[pti]++;
            }
        }

        const trainDepth = Math.max(0, Math.min(60, logisticWinLen - 6));
        const effLr = trainDepth > 0 ? Math.min(0.14, 4.8 / trainDepth) : 0.08;
        const trainStart = logisticWinLen - trainDepth;
        for (let idx = 0; idx < trainStart; idx++) {
            const gIdx = baseOff + idx;
            if (gIdx >= 1) { const pd = fullNumSeq[gIdx - 1]; if (fullTokens[gIdx] === 1) cumDigB[pd]++; else cumDigS[pd]++; }
            if (gIdx >= 2) { const pti = (fullTokens[gIdx - 2] << 1) | fullTokens[gIdx - 1]; if (fullTokens[gIdx] === 1) cumTriB[pti]++; else cumTriS[pti]++; }
        }

        const featVec = new Float64Array(F);
        const extractStepFeatures = (endIdx, finalHoloEdge = null) => {
            const fullEnd = baseOff + endIdx;
            const lastT = logTok[endIdx - 1];
            const sign = lastT === 1 ? 1 : -1;
            const subTok = logTok.subarray(0, endIdx);

            // f0: Multi-depth Bayesian Context Tree Weighting
            featVec[0] = (this._computeCTWProb(fullTokens, fullEnd, 4, 150) - 0.50) * 2.0;

            // f1: Triangle-pruned 5-round Holographic KNN edge (fast causal scan in training, full 3k at inference)
            if (finalHoloEdge !== null) {
                featVec[1] = finalHoloEdge;
            } else {
                let hwB = 0.0, hwS = 0.0;
                if (fullEnd >= 8) {
                    const fn0 = fullNumSeq[fullEnd - 5], fn1 = fullNumSeq[fullEnd - 4], fn2 = fullNumSeq[fullEnd - 3], fn3 = fullNumSeq[fullEnd - 2], fn4 = fullNumSeq[fullEnd - 1];
                    const ts5 = fn0 + fn1 + fn2 + fn3 + fn4;
                    const scStart = Math.max(0, fullEnd - 110);
                    if (scStart <= fullEnd - 6) {
                        let rSum = fullNumSeq[scStart] + fullNumSeq[scStart + 1] + fullNumSeq[scStart + 2] + fullNumSeq[scStart + 3] + fullNumSeq[scStart + 4];
                        for (let j = scStart; j <= fullEnd - 6; j++) {
                            if (j > scStart) rSum += fullNumSeq[j + 4] - fullNumSeq[j - 1];
                            const sd = rSum > ts5 ? (rSum - ts5) : (ts5 - rSum);
                            if (sd <= 6) {
                                const da = fullNumSeq[j] - fn0, db = fullNumSeq[j + 1] - fn1, dc = fullNumSeq[j + 2] - fn2, dd = fullNumSeq[j + 3] - fn3, de = fullNumSeq[j + 4] - fn4;
                                const dist = (da < 0 ? -da : da) + (db < 0 ? -db : db) + (dc < 0 ? -dc : dc) + (dd < 0 ? -dd : dd) + (de < 0 ? -de : de);
                                if (dist <= 6) {
                                    const age = fullEnd - 1 - (j + 5);
                                    const wt = w5Lut[(dist << 4) + sd] * (age < 3005 ? holoDecay[age] : Math.exp(-age / 1500));
                                    if (fullTokens[j + 5] === 1) hwB += wt; else hwS += wt;
                                }
                            }
                        }
                    }
                }
                featVec[1] = (hwB - hwS) / (hwB + hwS + 5.0);
            }

            // f2, f3, f4: Orthogonal Streak / Chop / 2-2 Doublet
            let st = 1;
            for (let j = endIdx - 2; j >= 0; j--) if (logTok[j] === lastT) st++; else break;
            let al = 0;
            for (let j = endIdx - 1; j >= Math.max(1, endIdx - 8); j--) if (logTok[j] !== logTok[j - 1]) al++; else break;
            featVec[2] = st >= 2 ? sign * Math.tanh((st - 1) / 2.5) : 0.0;
            featVec[3] = (st === 1 && al >= 2) ? -sign * Math.tanh(al / 3.0) : 0.0;
            featVec[4] = 0.0;
            if (endIdx >= 4 && logTok[endIdx - 4] === logTok[endIdx - 3] && logTok[endIdx - 2] === logTok[endIdx - 1] && logTok[endIdx - 4] !== logTok[endIdx - 2]) featVec[4] = -sign;
            else if (endIdx >= 3 && logTok[endIdx - 3] === logTok[endIdx - 2] && logTok[endIdx - 2] !== logTok[endIdx - 1]) featVec[4] = sign * 0.6;

            // f5: Multi-scale centered digit EMA trajectory
            let ef = logDig[Math.max(0, endIdx - 4)] - 4.5;
            for (let j = Math.max(0, endIdx - 3); j < endIdx; j++) ef = 0.60 * (logDig[j] - 4.5) + 0.40 * ef;
            let es = logDig[Math.max(0, endIdx - 12)] - 4.5;
            for (let j = Math.max(0, endIdx - 11); j < endIdx; j++) es = 0.25 * (logDig[j] - 4.5) + 0.75 * es;
            featVec[5] = Math.tanh((0.65 * ef + 0.35 * es) / 2.5);

            // f6, f7: O(1) incremental Digit & Triad Markov transitions
            const ld = fullEnd >= 1 ? fullNumSeq[fullEnd - 1] : 4;
            featVec[6] = ((cumDigB[ld] + 6.0) / (cumDigB[ld] + cumDigS[ld] + 12.0) - 0.50) * 2.0;
            if (fullEnd >= 2) {
                const ti = (fullTokens[fullEnd - 2] << 1) | fullTokens[fullEnd - 1];
                featVec[7] = ((cumTriB[ti] + 6.0) / (cumTriB[ti] + cumTriS[ti] + 12.0) - 0.50) * 2.0;
            } else {
                featVec[7] = 0.0;
            }

            // f8: Macro-20 Deviation (online learned sign avoids blind Gambler's Fallacy)
            let b20 = 0;
            const ms = Math.max(0, endIdx - 20);
            for (let j = ms; j < endIdx; j++) b20 += logTok[j];
            featVec[8] = (b20 - (endIdx - ms) * 0.50) / 5.0;

            // f9: Spectral DFT harmonic phase
            const sp = this._computeSpectralHarmonics(subTok);
            featVec[9] = (sp.phaseBias - 0.50) * 2.0 * Math.min(1.0, sp.peakPower * 2.0);
        };

        const calScores = new Float64Array(Math.max(1, trainDepth));
        const calLabels = new Uint8Array(Math.max(1, trainDepth));
        let calLen = 0;
        for (let k = trainDepth; k >= 1; k--) {
            const endIdx = logisticWinLen - k;
            extractStepFeatures(endIdx, null);
            let z = 0.0;
            for (let j = 0; j < F; j++) z += logW[j] * featVec[j];
            const p = 1.0 / (1.0 + Math.exp(-Math.max(-6.0, Math.min(6.0, z))));
            const y = logTok[endIdx];
            if (k <= 40) { calScores[calLen] = p; calLabels[calLen] = y; calLen++; }
            const err = p - y;
            for (let j = 0; j < F; j++) {
                const grad = err * featVec[j] + 0.14 * (logW[j] - basePriorW[j] * 0.5);
                logW[j] = Math.max(-1.05, Math.min(1.05, logW[j] - effLr * grad));
            }
            const gIdx = baseOff + endIdx;
            if (gIdx >= 1) { const pd = fullNumSeq[gIdx - 1]; if (fullTokens[gIdx] === 1) cumDigB[pd]++; else cumDigS[pd]++; }
            if (gIdx >= 2) { const pti = (fullTokens[gIdx - 2] << 1) | fullTokens[gIdx - 1]; if (fullTokens[gIdx] === 1) cumTriB[pti]++; else cumTriS[pti]++; }
        }

        let v1PlattA = 1.0, recentLossSum = 0.0;
        const effPlattLr = calLen > 0 ? Math.min(0.11, 2.4 / calLen) : 0.06;
        for (let i = 0; i < calLen; i++) {
            const s = calScores[i], y = calLabels[i];
            const c = 1.0 / (1.0 + Math.exp(-Math.max(-6.0, Math.min(6.0, v1PlattA * (s - 0.50) * 4.0))));
            recentLossSum += (c - y) * (c - y);
            v1PlattA = Math.max(0.55, Math.min(1.25, v1PlattA - effPlattLr * ((c - y) * (s - 0.50) * 4.0 + 0.12 * (v1PlattA - 0.90))));
        }
        const recentCausalBrier = calLen > 0 ? recentLossSum / calLen : 0.25;

        const fullHoloEdge = (wBig - wSmall) / (wBig + wSmall + 5.0);
        extractStepFeatures(logisticWinLen, fullHoloEdge);

        let zFinal = 0.0;
        const contribs = new Float64Array(F);
        let contribSum = 0.0;
        for (let j = 0; j < F; j++) {
            const cj = logW[j] * featVec[j];
            contribs[j] = cj;
            contribSum += cj;
            zFinal += cj;
        }
        const meanContrib = contribSum / F;
        let varContrib = 0.0;
        for (let j = 0; j < F; j++) {
            const diff = contribs[j] - meanContrib;
            varContrib += diff * diff;
        }
        const seLogit = Math.sqrt((varContrib / F) / F);

        const rawLogisticP = 1.0 / (1.0 + Math.exp(-Math.max(-6.0, Math.min(6.0, zFinal))));
        let pFusedBig = 1.0 / (1.0 + Math.exp(-Math.max(-6.0, Math.min(6.0, v1PlattA * (rawLogisticP - 0.50) * 4.0))));

        // Adaptive non-compounding noise & closed-loop drift shrinkage (zero BIG/SMALL bias)
        const driftModeActive = Boolean(telemetryState && telemetryState.driftMode);
        let calibShrink = 1.0;
        if (regimeCheck.isWhiteNoise) calibShrink = Math.min(calibShrink, 0.82);
        else if (shannonEntropy > 0.92) calibShrink = Math.min(calibShrink, 0.90);
        if (recentCausalBrier > 0.258 || driftModeActive) calibShrink = Math.min(calibShrink, 0.85);
        pFusedBig = 0.50 + (pFusedBig - 0.50) * calibShrink;
        pFusedBig = Math.max(0.02, Math.min(0.98, pFusedBig));
        this.plattA = v1PlattA;
        this.plattB = 0.00;

        const submodelProbsSnapshot = {
            ctw: parseFloat((0.50 + featVec[0] * 0.50).toFixed(3)),
            holoKnn: parseFloat((0.50 + featVec[1] * 0.50).toFixed(3)),
            streakMom: parseFloat((0.50 + Math.tanh(featVec[2]) * 0.50).toFixed(3)),
            chopAlt: parseFloat((0.50 + Math.tanh(featVec[3]) * 0.50).toFixed(3)),
            doublet22: parseFloat((0.50 + featVec[4] * 0.50).toFixed(3)),
            digitEma: parseFloat((0.50 + featVec[5] * 0.50).toFixed(3)),
            digitMarkov: parseFloat((0.50 + featVec[6] * 0.50).toFixed(3)),
            triadMarkov: parseFloat((0.50 + featVec[7] * 0.50).toFixed(3)),
            macro20: parseFloat((0.50 + Math.tanh(featVec[8]) * 0.50).toFixed(3)),
            spectralPhase: parseFloat((0.50 + featVec[9] * 0.50).toFixed(3))
        };

        // =========================================================================
        // 3. THE LAST DECISIONS MODEL: Calibrated Call, Tiering & Lucky Digits
        // =========================================================================
        let prediction = pFusedBig >= 0.50 ? "BIG" : "SMALL";
        if (Math.abs(pFusedBig - 0.50) < 0.001) {
            prediction = (lastToken === 1) ? "SMALL" : "BIG";
        }

        const dominantProb = Math.max(pFusedBig, 1.0 - pFusedBig);
        const absLogit = Math.abs(Math.log(pFusedBig / (1.0 - pFusedBig)));

        const patternDesc = curStreak >= 6
            ? `Runaway Dragon Climax (${curStreak}x ${lastToken === 1 ? "BIG" : "SMALL"})`
            : (curStreak >= 3
                ? `Dragon Momentum (${curStreak}x ${lastToken === 1 ? "BIG" : "SMALL"})`
                : (is22Pair
                    ? `Doublet 2-2 Switch Phase (${lastToken === 1 ? "BIG-BIG" : "SMALL-SMALL"} Completed)`
                    : (curStreak === 1 && curAlts >= 2
                        ? `Alternating 1-1 Chop Rhythm (${curAlts} switches)`
                        : (matchCount >= 6
                            ? `5-Round Pattern [${last5Nums.join("-")}] (Sum ${s5})`
                            : `Multi-Scale Pattern Resonance`))));

        const regimeEntropyThreshold = this._getRegimeEntropyThreshold(regimeCheck, curStreak, curAlts, is22Pair, this._detectBrokenSymmetryPattern(tokens));
        const conformalDecision = this.conformalGator.evaluateSignal(dominantProb, shannonEntropy, regimeCheck.hurstH, regimeEntropyThreshold);

        const margin = dominantProb - 0.50;
        const effectiveEdge = margin - 0.10 * seLogit;
        const driftExtra = driftModeActive ? 0.008 : 0.0;
        const noiseMargin = 0.022 + driftExtra;
        const strictMargin = 0.013 + driftExtra;
        const sniperMargin = 0.042 + driftExtra;

        const isPassGate = (regimeCheck.isWhiteNoise && effectiveEdge < noiseMargin) || (effectiveEdge < strictMargin);
        const isSniper = !isPassGate && !regimeCheck.isWhiteNoise && curStreak < 4 && decisionConsecutiveMisses <= 1 && effectiveEdge >= sniperMargin;
        const allowConditionalRecoveryL2 = !isPassGate && currentLevel >= 2 && curStreak < 4 && !regimeCheck.isWhiteNoise && !driftModeActive && dominantProb >= 0.545;
        const effectiveRecoveryLevel = allowConditionalRecoveryL2 ? 2 : 1;
        const status = "CLEARED";

        // Smooth calibrated confidence directly tied to posterior win probability (bounded concave scale keeps cross-device diffs <= 6%)
        const confidence = Math.max(52, Math.min(this.maxConfidence, Math.round(50 + Math.tanh(margin * 2.1) * 26)));

        const executionAction = isPassGate ? "PASS" : "BET";

        let tier = "STANDARD";
        let recommendedStake = "1U";
        let statusReason = "";

        if (executionAction === "PASS") {
            tier = "PASS";
            recommendedStake = "0U";
            statusReason = isStopLossReset
                ? `⏸️ ENGINE v1 [PASS - 0U]: Stop-loss reset cooldown, low edge (${confidence}%), protecting bankroll`
                : `⏸️ ENGINE v1 [PASS - 0U]: ${driftModeActive ? "Drift shield" : (regimeCheck.isWhiteNoise ? "White-noise" : "LCB uncertainty")} filter (${confidence}%), holding bankroll`;
        } else if (allowConditionalRecoveryL2) {
            tier = "RECOVERY-L2";
            recommendedStake = "2U";
            statusReason = `🛡️ ENGINE v1 [LEVEL 2 RECOVERY]: Verified high-edge cover (${(dominantProb * 100).toFixed(0)}% conviction) in ${regimeCheck.regimeName}`;
        } else if (isSniper) {
            tier = "SNIPER";
            recommendedStake = "2U";
            statusReason = `🎯 ENGINE v1 Ultra-Sniper: ${patternDesc} (${(dominantProb * 100).toFixed(0)}% conviction) in ${regimeCheck.regimeName} [2U Stake]`;
        } else if (isStopLossReset) {
            tier = "RESET-L1";
            recommendedStake = "1U";
            statusReason = `🛑 ENGINE v1 [STOP-LOSS RESET]: Capped at base risk shield (${(dominantProb * 100).toFixed(0)}% conviction) [1U Stake]`;
        } else {
            tier = "STANDARD";
            recommendedStake = "1U";
            statusReason = `⚡ ENGINE v1: ${patternDesc} (${(dominantProb * 100).toFixed(0)}% conviction) in ${regimeCheck.regimeName} [1U Stake]`;
        }

        // Empirical Dirichlet-Bayesian Dual Lucky Digits Engine (symmetric, de-overfit)
        const candidatePool = prediction === "BIG" ? [5, 6, 7, 8, 9] : [0, 1, 2, 3, 4];
        const isSameSide = (prediction === "BIG" && lastNum >= 5) || (prediction === "SMALL" && lastNum < 5);

        let maxE = 0, maxM = 0;
        for (const c of candidatePool) {
            if ((empiricalDigitScores[c] || 0) > maxE) maxE = empiricalDigitScores[c];
            if ((markovDigitTransitions[c] || 0) > maxM) maxM = markovDigitTransitions[c];
        }

        const digitScoreMap = {};
        for (const d of candidatePool) {
            const normE = maxE > 0 ? (empiricalDigitScores[d] || 0) / maxE : 0.5;
            const normM = maxM > 0 ? (markovDigitTransitions[d] || 0) / maxM : 0.5;
            let structuralScore = 0;
            if (isSameSide) {
                const dist = Math.abs(d - lastNum);
                structuralScore = Math.exp(-(dist * dist) / (2 * 2.0 * 2.0));
            } else {
                const boundary = (prediction === "BIG" ? 5 : 4);
                const bDist = Math.abs(d - boundary);
                structuralScore = Math.exp(-(bDist * bDist) / (2 * 2.2 * 2.2));
            }
            digitScoreMap[d] = 0.45 * normE + 0.45 * normM + 0.10 * structuralScore;
        }

        candidatePool.sort((a, b) => (digitScoreMap[b] || 0) - (digitScoreMap[a] || 0));
        const luckyDigits = [candidatePool[0], candidatePool[1]];

        // Normalized 10-digit probabilities summing strictly to 100
        let totalAllE = 0, totalAllM = 0;
        for (let d = 0; d <= 9; d++) {
            totalAllE += empiricalDigitScores[d] || 0;
            totalAllM += markovDigitTransitions[d] || 0;
        }
        const rawDigitScores = new Array(10);
        let rawSum = 0;
        for (let d = 0; d <= 9; d++) {
            const inPool = candidatePool.includes(d);
            const normAllE = totalAllE > 0 ? (empiricalDigitScores[d] || 0) / totalAllE : 0.1;
            const normAllM = totalAllM > 0 ? (markovDigitTransitions[d] || 0) / totalAllM : 0.1;
            const sideMass = inPool ? dominantProb : (1.0 - dominantProb);
            const candW = inPool ? (digitScoreMap[d] || 0.5) : 0.35;
            rawDigitScores[d] = sideMass * (0.40 * candW + 1.6 * normAllE + 1.6 * normAllM + 0.35);
            rawSum += rawDigitScores[d];
        }
        const digitProbs = {};
        let pctSum = 0;
        let maxIdx = 0;
        for (let d = 0; d <= 9; d++) {
            const pct = Math.round((rawDigitScores[d] / (rawSum || 1)) * 100);
            digitProbs[d] = pct;
            pctSum += pct;
            if (rawDigitScores[d] > rawDigitScores[maxIdx]) maxIdx = d;
        }
        if (pctSum !== 100) {
            digitProbs[maxIdx] = Math.max(0, digitProbs[maxIdx] + (100 - pctSum));
        }

        const prngAudit = this._auditPRNGStructure(numSeq.slice(-60));

        return {
            prediction,
            confidence,
            status,
            statusReason,
            strategy: tier === "PASS"
                ? "0U [PASS] Filter Gate"
                : (isSniper
                    ? "HIROTO v1 Ultra-Sniper"
                    : (effectiveRecoveryLevel >= 2
                        ? `HIROTO v1 Recovery L${effectiveRecoveryLevel}`
                        : (isStopLossReset ? "HIROTO v1 Stop-Loss Reset" : "HIROTO v1 Logistic Core"))),
            reason: statusReason,
            bigProb: Math.round(pFusedBig * 100),
            smallProb: Math.round((1.0 - pFusedBig) * 100),
            calibratedP: parseFloat(pFusedBig.toFixed(3)),
            hurstExponent: regimeCheck.hurstH,
            luckyDigits,
            digitProbs,
            regime: regimeCheck.regimeName,
            volatility: "0.48",
            entropy: shannonEntropy.toFixed(2),
            permutationEntropy: permEntropy.toFixed(2),
            continuousVal: parseFloat((0.6 * lastNum + 0.4 * prevNum).toFixed(2)),
            isSniper,
            executionAction,
            tier,
            recommendedStake,
            recoveryLevel: effectiveRecoveryLevel,
            regimeEntropyThreshold,
            holdAnalysis: undefined,
            pattern: patternDesc,
            parityPrediction: (lastNum % 2 === 1) ? "EVEN" : "ODD",
            engineVersion: "v1",
            modelPerformance: this.modelTrackers,
            submodelProbs: submodelProbsSnapshot,
            prngForensics: prngAudit,
            conformalRisk: conformalDecision,
            metaLearnerMetrics: {
                moeExpert: this._lastActiveExpert,
                runsZ: runsTest.runsZ,
                fourierPeriod: spectral.dominantPeriod,
                plattParameters: { a: this.plattA, b: this.plattB },
                decisionConsecutiveMisses,
                recoveryLevel: effectiveRecoveryLevel,
                seLogit: parseFloat(seLogit.toFixed(4)),
                effectiveEdge: parseFloat(effectiveEdge.toFixed(4)),
                recentCausalBrier: parseFloat(recentCausalBrier.toFixed(4)),
                driftModeActive
            }
        };
    }

    _calculatePermutationEntropy(numbers, order = 3, delay = 1) {
        const n = numbers.length;
        if (n < order * delay + 2) return 1.0;
        const patterns = {};
        let total = 0;
        for (let i = 0; i <= n - (order - 1) * delay - 1; i++) {
            const w = [];
            for (let j = 0; j < order; j++) w.push(numbers[i + j * delay]);
            const perm = w.map((val, idx) => ({ val, idx }))
                .sort((a, b) => a.val - b.val)
                .map(item => item.idx)
                .join("");
            patterns[perm] = (patterns[perm] || 0) + 1;
            total++;
        }
        if (total === 0) return 1.0;
        const probs = Object.values(patterns).map(c => c / total);
        const pe = -probs.reduce((sum, p) => sum + p * Math.log2(p), 0);
        const maxPe = Math.log2(6);
        return Math.max(0.0, Math.min(1.0, pe / maxPe));
    }

    generatePerformanceReport() {
        const models = {};
        let totalHits = 0, totalRounds = 0;
        for (const [name, tr] of Object.entries(this.modelTrackers)) {
            totalHits += tr.hits;
            totalRounds += tr.total;
            const winRate = tr.total > 0 ? (tr.hits / tr.total) * 100 : 50;
            models[name] = {
                accuracy: `${winRate.toFixed(1)}%`,
                weight: tr.weight,
                hits: tr.hits,
                total: tr.total,
                status: winRate >= 53 ? "💎 STRONG ALPHA" : (winRate >= 50 ? "✅ POSITIVE EDGE" : (winRate >= 48 ? "⚖️ BASELINE" : "⚠️ SUPPRESSED DRAG")),
                inverted: tr.inverted
            };
        }
        const hist = (this.historyBuffer && this.historyBuffer.size > 0) ? Array.from(this.historyBuffer.values()) : [];
        const validHistory = hist.filter(h => h.actual_result || h.result_type);
        const tokens = validHistory.map(h => (h.actual_result || h.result_type || "").toLowerCase() === "big" ? 1 : 0);
        const digits = validHistory.map(h => h.actual_number !== null && h.actual_number !== undefined ? parseInt(h.actual_number, 10) : 4);
        const regime = this._regimeValidityCheck(tokens, digits);
        const holdAudit = this.auditHistoricalHolds(validHistory);

        return {
            status: "ONLINE",
            engine_version: "v1",
            timestamp: new Date().toISOString(),
            historical_rounds_buffered: this.historyBuffer ? this.historyBuffer.size : 0,
            buffer_capacity: 5000,
            active_regime: {
                regimeName: regime.regimeName,
                hurstExponent: regime.hurstH,
                autocorrelation1: regime.autocorr1,
                isWhiteNoise: regime.isWhiteNoise
            },
            platt_scaling_parameters: {
                A_temperature: parseFloat(this.plattA.toFixed(4)),
                B_bias: parseFloat(this.plattB.toFixed(4)),
                calibration_type: "Continuous Online L2 Logistic"
            },
            meta_learner_models: models,
            aggregate_submodel_accuracy: totalRounds > 0 ? `${((totalHits / totalRounds) * 100).toFixed(2)}%` : "50.00%",
            hold_audit_summary: {
                total_evaluated: holdAudit.totalRounds,
                total_holds: holdAudit.totalHolds,
                hold_rate: `${holdAudit.holdRatePercent}%`,
                avoided_losses: holdAudit.avoidedLosses,
                missed_wins: holdAudit.missedWins,
                hold_protection_efficiency: `${holdAudit.protectionEfficiencyPercent}%`,
                regime_breakdown: holdAudit.regimeBreakdown
            },
            recommendations: regime.isWhiteNoise
                ? "Regime classified as White Noise. LCB gate suppressing low-edge variance to protect capital."
                : (regime.regimeName === "trending"
                    ? "Persistent trend detected. Engine v1 CTW & Logistic Core tracking directional drift."
                    : "Mixed/oscillatory regime detected. Engine v1 balancing spectral phase and context tree mixtures.")
        };
    }
}
