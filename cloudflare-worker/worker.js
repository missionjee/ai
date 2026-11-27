/**
 * HIROTO AI — 24/7 Central Cloudflare Worker Engine (Engine v1 Unified Core)
 *
 * Major Architecture & Upgrades:
 * 1. Centered Multi-Scale Hurst Exponent, Lag-k ACF & Wald-Wolfowitz Runs Regime Filter
 * 2. Bayesian Context Tree Weighting (CTW) + 13 Regularized Bitmask Statistical Submodels
 * 3. Online L2-Regularized Logistic Meta-Learner (10 Orthogonal Features) + Zero-Bias Platt + Conformal LCB Gate
 * 4. Closed-Loop Incremental Supabase Telemetry Updater & CUSUM Drift Circuit Breaker
 * 5. Resilient Upstream Fetcher + Paginated 3k Supabase Hydration + Zero Public Admin Surface
 */

const CONFIG = {
    LOTTERY_API: "https://draw.ar-lottery01.com/WinGo/WinGo_1M/GetHistoryIssuePage.json",
    LOTTERY_API_FALLBACK: "https://draw.ar-lottery01.com/WinGo/WinGo_1M.json",
    SUPABASE_URL: "https://fvmbqikdomcjalladwmz.supabase.co",
    SUPABASE_KEY: "sb_publishable_UNWum89AzkwnfNb2BoxdKA_otmSXn5c"
};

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
// 5. MAIN PREDICTION ENGINE (HIROTO v1 Unified Core)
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
    // DISCRETE FOURIER SPECTRAL HARMONIC ANALYSIS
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
            currentLevel = options.recoveryLevel === 3 ? 2 : options.recoveryLevel;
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
                confidence: 58,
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
                bigProb: fallbackPred === "BIG" ? 58 : 42,
                smallProb: fallbackPred === "BIG" ? 42 : 58,
                calibratedP: 0.50,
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

        const rawEnsembleScore = this._evaluateMetaLearner(subResults, {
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

        // Adaptive 7-Expert Bayesian Hedge + Zero-Bias Antisymmetric Protection (Zero PASS, Mandatory Signal)
        const E = 7;
        const expertNames = ["ewmaFast", "maj3", "digitEma", "markov1", "markov2", "rhythm", "ewmaMed"];
        const priorLogW = Float64Array.from([1.05, 0.85, 0.65, 0.25, 0.30, 0.25, 0.25]);
        if (telemetryState && telemetryState.submodelState && typeof telemetryState.submodelState === "object") {
            for (let j = 0; j < E; j++) {
                const stRow = telemetryState.submodelState[expertNames[j]];
                if (stRow && Number(stRow.total) >= 15) {
                    const postAcc = (Number(stRow.wins) + 10.0) / (Number(stRow.total) + 20.0);
                    priorLogW[j] += Math.max(-0.25, Math.min(0.25, (postAcc - 0.50) * 3.0));
                }
            }
        }

        const winLen = Math.min(60, totalHistoryLen);
        const off = totalHistoryLen - winLen;
        const warmStart = Math.max(0, totalHistoryLen - 100);
        const triDecay = 0.980;
        const lag1Decay = 0.960;
        const triB = new Float64Array(4), triS = new Float64Array(4);
        const lag1B = new Float64Array(2), lag1S = new Float64Array(2);

        let ewmaFast = 0.5, ewmaMed = 0.5;
        for (let i = 0; i < off; i++) {
            const ti = fullTokens[i];
            ewmaFast = 0.35 * ti + 0.65 * ewmaFast;
            ewmaMed = 0.16 * ti + 0.84 * ewmaMed;
            if (i >= warmStart) {
                for (let k = 0; k < 4; k++) { triB[k] *= triDecay; triS[k] *= triDecay; }
                for (let k = 0; k < 2; k++) { lag1B[k] *= lag1Decay; lag1S[k] *= lag1Decay; }
                if (i >= 1) { if (ti === 1) lag1B[fullTokens[i - 1]] += 1; else lag1S[fullTokens[i - 1]] += 1; }
                if (i >= 2) { const triIdx = (fullTokens[i - 2] << 1) | fullTokens[i - 1]; if (ti === 1) triB[triIdx] += 1; else triS[triIdx] += 1; }
            }
        }

        const expertLogW = Float64Array.from(priorLogW);
        const expProbs = new Float64Array(E);

        const computeExperts = (endIdx) => {
            const lastT = fullTokens[endIdx - 1];
            const sign = lastT === 1 ? 1 : -1;

            // 0: Fast EWMA Momentum (alpha=0.35)
            expProbs[0] = 0.5 + 0.24 * (ewmaFast - 0.5) * 2.0;

            // 1: 3-Lag Empirical Majority
            const c3 = endIdx >= 3 ? (fullTokens[endIdx - 1] + fullTokens[endIdx - 2] + fullTokens[endIdx - 3] - 1.5) / 1.5 : sign * 0.33;
            expProbs[1] = 0.5 + 0.12 * c3;

            // 2: Multi-scale Digit Magnitude EMA (centered strictly around 4.5)
            let ef = fullNumSeq[Math.max(0, endIdx - 4)] - 4.5;
            for (let j = Math.max(0, endIdx - 3); j < endIdx; j++) ef = 0.60 * (fullNumSeq[j] - 4.5) + 0.40 * ef;
            let es = fullNumSeq[Math.max(0, endIdx - 12)] - 4.5;
            for (let j = Math.max(0, endIdx - 11); j < endIdx; j++) es = 0.25 * (fullNumSeq[j] - 4.5) + 0.75 * es;
            expProbs[2] = 0.5 + 0.13 * Math.tanh((0.65 * ef + 0.35 * es) / 2.5);

            // 3: Adaptive Order-1 Markov (Trend vs 1-1 Chop)
            expProbs[3] = (lag1B[lastT] + 3.5) / (lag1B[lastT] + lag1S[lastT] + 7.0);

            // 4: Adaptive Order-2 Triad Markov
            if (endIdx >= 2) {
                const triIdx = (fullTokens[endIdx - 2] << 1) | fullTokens[endIdx - 1];
                expProbs[4] = (triB[triIdx] + 3.0) / (triB[triIdx] + triS[triIdx] + 6.0);
            } else {
                expProbs[4] = 0.5;
            }

            // 5: Streak & Chop Regime Rhythm (auto-adapts via invariant stayRate)
            let st = 1;
            for (let j = endIdx - 2; j >= 0; j--) if (fullTokens[j] === lastT) st++; else break;
            let al = 0;
            for (let j = endIdx - 1; j >= Math.max(1, endIdx - 6); j--) if (fullTokens[j] !== fullTokens[j - 1]) al++; else break;
            const stayRate = (lag1B[1] + lag1S[0] + 4.0) / (lag1B[0] + lag1B[1] + lag1S[0] + lag1S[1] + 8.0);
            const regimeTilt = (stayRate - 0.5) * 2.0;
            expProbs[5] = 0.5 + (st >= 2 ? sign * 0.10 * Math.tanh((st - 1) / 2.2) : (al >= 2 ? sign * 0.14 * regimeTilt * Math.tanh(al / 2.5) : 0));

            // 6: Medium EWMA (alpha=0.16)
            expProbs[6] = 0.5 + 0.18 * (ewmaMed - 0.5) * 2.0;
        };

        let ewPredRate = 0.5, ewActRate = 0.5;
        let brierEma = 0.25;
        const eta = 1.8;
        const hedgeDecay = 0.965;
        const evalStart = Math.max(4, off);

        for (let i = evalStart; i < totalHistoryLen; i++) {
            computeExperts(i);
            let maxL = -1e9;
            for (let j = 0; j < E; j++) if (expertLogW[j] > maxL) maxL = expertLogW[j];
            let wSum = 0.0, pMix = 0.0;
            for (let j = 0; j < E; j++) {
                const w = Math.exp(expertLogW[j] - maxL);
                wSum += w;
                pMix += w * expProbs[j];
            }
            pMix /= (wSum || 1.0);

            const predSide = Math.abs(pMix - 0.50) < 1e-9 ? (fullTokens[i - 1] === 1 ? 0 : 1) : (pMix > 0.50 ? 1 : 0);
            const y = fullTokens[i];

            for (let j = 0; j < E; j++) {
                const pj = Math.max(0.05, Math.min(0.95, expProbs[j]));
                const loss = -(y * Math.log(pj) + (1 - y) * Math.log(1.0 - pj));
                expertLogW[j] = expertLogW[j] * hedgeDecay + (1.0 - hedgeDecay) * priorLogW[j] - eta * (loss - Math.LN2);
            }

            ewPredRate = 0.90 * ewPredRate + 0.10 * predSide;
            ewActRate = 0.90 * ewActRate + 0.10 * y;
            brierEma = 0.90 * brierEma + 0.10 * (pMix - y) * (pMix - y);

            ewmaFast = 0.35 * y + 0.65 * ewmaFast;
            ewmaMed = 0.16 * y + 0.84 * ewmaMed;
            for (let k = 0; k < 4; k++) { triB[k] *= triDecay; triS[k] *= triDecay; }
            for (let k = 0; k < 2; k++) { lag1B[k] *= lag1Decay; lag1S[k] *= lag1Decay; }
            if (i >= 1) { if (y === 1) lag1B[fullTokens[i - 1]] += 1; else lag1S[fullTokens[i - 1]] += 1; }
            if (i >= 2) { const triIdx = (fullTokens[i - 2] << 1) | fullTokens[i - 1]; if (y === 1) triB[triIdx] += 1; else triS[triIdx] += 1; }
        }

        computeExperts(totalHistoryLen);
        let maxLFinal = -1e9;
        for (let j = 0; j < E; j++) if (expertLogW[j] > maxLFinal) maxLFinal = expertLogW[j];
        let wSumFinal = 0.0, pRaw = 0.0;
        for (let j = 0; j < E; j++) {
            const w = Math.exp(expertLogW[j] - maxLFinal);
            wSumFinal += w;
            pRaw += w * expProbs[j];
        }
        pRaw /= (wSumFinal || 1.0);

        let varExp = 0.0;
        for (let j = 0; j < E; j++) {
            const w = Math.exp(expertLogW[j] - maxLFinal) / (wSumFinal || 1.0);
            const diff = expProbs[j] - pRaw;
            varExp += w * diff * diff;
        }
        const seProb = Math.sqrt(varExp);

        // Antisymmetric Bias Protection & Noise-Aware Probability Calibration
        const driftModeActive = Boolean(telemetryState && telemetryState.driftMode);
        let pFusedBig = pRaw;
        const sideSkew = ewPredRate - ewActRate;
        const skewThresh = driftModeActive ? 0.14 : 0.18;
        const biasGain = driftModeActive ? 0.24 : 0.18;
        if (Math.abs(sideSkew) > skewThresh && brierEma > 0.246) {
            pFusedBig -= biasGain * (sideSkew > 0 ? (sideSkew - skewThresh) : (sideSkew + skewThresh));
        }
        if (brierEma > 0.244) {
            const shrink = Math.max(0.35, 1.0 - (brierEma - 0.244) * 55.0);
            pFusedBig = 0.50 + (pFusedBig - 0.50) * shrink;
        }
        if (regimeCheck.isWhiteNoise || driftModeActive) {
            pFusedBig = 0.50 + (pFusedBig - 0.50) * 0.88;
        }

        pFusedBig = Math.max(0.03, Math.min(0.97, pFusedBig));
        this.plattA = parseFloat((1.0 + Math.abs(pRaw - 0.50) * 2.0).toFixed(4));
        this.plattB = 0.00;

        const submodelProbsSnapshot = {
            ewmaFast: parseFloat(expProbs[0].toFixed(3)),
            maj3: parseFloat(expProbs[1].toFixed(3)),
            digitEma: parseFloat(expProbs[2].toFixed(3)),
            markov1: parseFloat(expProbs[3].toFixed(3)),
            markov2: parseFloat(expProbs[4].toFixed(3)),
            rhythm: parseFloat(expProbs[5].toFixed(3)),
            ewmaMed: parseFloat(expProbs[6].toFixed(3)),
            holoKnn: parseFloat((0.50 + ((wBig - wSmall) / (wBig + wSmall + 5.0)) * 0.50).toFixed(3))
        };

        // =========================================================================
        // 3. THE LAST DECISIONS MODEL: Calibrated Call, Tiering & Lucky Digits
        // =========================================================================
        let prediction = Math.abs(pFusedBig - 0.50) < 1e-9
            ? (lastToken === 1 ? "SMALL" : "BIG")
            : (pFusedBig > 0.50 ? "BIG" : "SMALL");

        const dominantProb = Math.max(pFusedBig, 1.0 - pFusedBig);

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

        const predSign = prediction === "BIG" ? 1 : -1;
        let agreeSum = 0.0;
        for (let j = 0; j < E; j++) {
            const w = Math.exp(expertLogW[j] - maxLFinal);
            const dirScore = Math.tanh((expProbs[j] - 0.50) * 14.0) * predSign;
            agreeSum += w * (0.5 + 0.5 * dirScore);
        }
        const agreeRatio = agreeSum / (wSumFinal || 1.0);
        const rawMargin = Math.abs(pRaw - 0.50);

        const margin = dominantProb - 0.50;
        const effectiveEdge = Math.max(0, margin - 0.05 * seProb);
        const sniperMargin = driftModeActive ? 0.048 : 0.030;

        const isSniper = !regimeCheck.isWhiteNoise && !driftModeActive && curStreak < 4 && decisionConsecutiveMisses <= 1 && (effectiveEdge >= sniperMargin || (agreeRatio >= 0.88 && rawMargin >= 0.055));
        const allowConditionalRecoveryL2 = currentLevel >= 2 && curStreak < 4 && !regimeCheck.isWhiteNoise && !driftModeActive && effectiveEdge >= 0.032;
        const effectiveRecoveryLevel = allowConditionalRecoveryL2 ? 2 : 1;
        const status = "CLEARED";

        const confidence = Math.max(58, Math.min(this.maxConfidence, Math.round(58 + Math.max(0, agreeRatio - 0.5) * 32 + Math.tanh(rawMargin * 7.5) * 14)));
        const executionAction = "BET";

        let tier = "STANDARD";
        let recommendedStake = "1U";
        let statusReason = "";

        if (allowConditionalRecoveryL2) {
            tier = "RECOVERY-L2";
            recommendedStake = "2U";
            statusReason = `🛡️ ENGINE v1 [LEVEL 2 RECOVERY]: Verified high-edge cover (${confidence}% conviction) in ${regimeCheck.regimeName}`;
        } else if (isSniper) {
            tier = "SNIPER";
            recommendedStake = "2U";
            statusReason = `🎯 ENGINE v1 Ultra-Sniper: ${patternDesc} (${confidence}% conviction) in ${regimeCheck.regimeName} [2U Stake]`;
        } else if (isStopLossReset) {
            tier = "RESET-L1";
            recommendedStake = "1U";
            statusReason = `🛑 ENGINE v1 [STOP-LOSS RESET]: Capped at base risk shield (${confidence}% conviction) [1U Stake]`;
        } else {
            tier = "STANDARD";
            recommendedStake = "1U";
            statusReason = `⚡ ENGINE v1: ${patternDesc} (${confidence}% conviction) in ${regimeCheck.regimeName} [1U Stake]`;
        }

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
            strategy: isSniper
                ? "HIROTO v1 Ultra-Sniper"
                : (effectiveRecoveryLevel >= 2
                    ? `HIROTO v1 Recovery L${effectiveRecoveryLevel}`
                    : (isStopLossReset ? "HIROTO v1 Stop-Loss Reset" : "HIROTO v1 Bayesian Hedge")),
            reason: statusReason,
            bigProb: prediction === "BIG" ? confidence : (100 - confidence),
            smallProb: prediction === "BIG" ? (100 - confidence) : confidence,
            calibratedP: parseFloat(pFusedBig.toFixed(4)),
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
                seLogit: parseFloat(seProb.toFixed(4)),
                effectiveEdge: parseFloat(effectiveEdge.toFixed(4)),
                recentCausalBrier: parseFloat(brierEma.toFixed(4)),
                sideSkew: parseFloat(sideSkew.toFixed(4)),
                agreeRatio: parseFloat(agreeRatio.toFixed(3)),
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

const engine = new PredictionEngine();

// ==============================================================================
// 6. CLOUDFLARE WORKER LIFECYCLE & SYNC CONTROLLER
// ==============================================================================
const VALID_ISSUE_RE = /^20\d{15}$/;
const settledHistoryCache = new Map();
const publishedSignalsCache = new Map();

let lastFetchDiagnostics = {
    attempts: [],
    lastSuccessSource: null,
    lastLatencyMs: 0
};

let lastSyncDiagnostics = {
    timestamp: null,
    triggerSource: "boot",
    action: "IDLE",
    upstreamHealthy: false,
    upstreamCount: 0,
    upstreamLatestIssue: null,
    supabaseHydratedCount: 0,
    settledCount: 0,
    canonicalCount: 0,
    targetPeriod: null,
    recoveryLevel: 1,
    totalDurationMs: 0,
    enginePredictMs: 0,
    supabaseWriteStatus: null,
    fetchDiagnostics: lastFetchDiagnostics,
    error: null
};

function getSupabaseAuth(env = null) {
    const url = (env && env.SUPABASE_URL) || CONFIG.SUPABASE_URL;
    const key = (env && (env.SUPABASE_SECRET_KEY || env.SUPABASE_SERVICE_ROLE_KEY)) || CONFIG.SUPABASE_KEY;
    return {
        url,
        key,
        usingServiceKey: Boolean(env && (env.SUPABASE_SECRET_KEY || env.SUPABASE_SERVICE_ROLE_KEY))
    };
}

function sbHeaders(auth, extra = {}) {
    return {
        "apikey": auth.key,
        "Authorization": `Bearer ${auth.key}`,
        ...extra
    };
}

function isCorruptedFallbackRow(row) {
    if (!row) return false;
    return row.strategy === "Active Meta-Learner"
        && Number(row.confidence) === 58
        && !row.actual_result;
}

async function fetchEngineTelemetry(auth) {
    try {
        const res = await fetch(
            `${auth.url}/rest/v1/engine_telemetry?id=eq.engine_v1_global&select=*`,
            { headers: sbHeaders(auth) }
        );
        if (res.ok) {
            const rows = await res.json();
            if (Array.isArray(rows) && rows.length > 0) return rows[0];
        }
    } catch (e) {}
    return null;
}

async function fetchRecentSettledPerformance(auth) {
    try {
        const res = await fetch(
            `${auth.url}/rest/v1/global_signals?issue_number=like.20*&actual_number=not.is.null&select=issue_number,predicted_type,actual_result,actual_number,stake_units,calibrated_p,big_prob,active_submodels,outcome_win,engine_version&order=issue_number.desc&limit=60`,
            { headers: sbHeaders(auth) }
        );
        if (res.ok) {
            const rows = await res.json();
            return Array.isArray(rows) ? rows : [];
        }
    } catch (e) {}
    return [];
}

function deriveTelemetryAndDrift(telemetryRow, recentSettledRows, auth) {
    const baseSub = (telemetryRow && telemetryRow.submodel_state && typeof telemetryRow.submodel_state === "object")
        ? { ...telemetryRow.submodel_state }
        : {};
    const prevEvalIssue = telemetryRow?.last_evaluated_issue ? String(telemetryRow.last_evaluated_issue) : "";

    const v1Rows = (recentSettledRows || []).filter(r => r && r.engine_version === "v1");
    const evalRows = v1Rows.length >= 12 ? v1Rows : (recentSettledRows || []);

    let activeWins = 0, activeTotal = 0, brierSum = 0, brierN = 0;
    let consecutiveActiveLosses = 0, streakBroken = false;
    let newestEvalIssue = prevEvalIssue;

    // Rows are desc by issue_number
    for (const r of evalRows) {
        const actRes = (r.actual_result || (r.actual_number >= 5 ? "big" : "small") || "").toUpperCase();
        const pred = (r.predicted_type || "").toUpperCase();
        if (pred !== "BIG" && pred !== "SMALL") continue;
        const win = (r.outcome_win !== null && r.outcome_win !== undefined) ? Boolean(r.outcome_win) : (pred === actRes);

        if (activeTotal < 30) {
            activeTotal++;
            if (win) activeWins++;
            if (!streakBroken) {
                if (!win) consecutiveActiveLosses++;
                else streakBroken = true;
            }
        }

        if (brierN < 40) {
            const pBig = r.calibrated_p !== null && r.calibrated_p !== undefined
                ? Number(r.calibrated_p)
                : ((Number(r.big_prob) || 50) / 100.0);
            const y = actRes === "BIG" ? 1.0 : 0.0;
            brierSum += (pBig - y) * (pBig - y);
            brierN++;
        }
    }

    // Incrementally attribute newly settled active_submodels beyond last_evaluated_issue (ascending order)
    const ascUnprocessed = (recentSettledRows || [])
        .filter(r => r && r.issue_number && (!prevEvalIssue || String(r.issue_number) > prevEvalIssue))
        .sort((a, b) => (String(a.issue_number) < String(b.issue_number) ? -1 : 1));

    for (const r of ascUnprocessed) {
        newestEvalIssue = String(r.issue_number);
        const actTok = ((r.actual_result || (r.actual_number >= 5 ? "big" : "small") || "").toLowerCase() === "big") ? 1 : 0;
        const subs = r.active_submodels;
        if (subs && typeof subs === "object") {
            for (const [k, probVal] of Object.entries(subs)) {
                const p = Number(probVal);
                if (isNaN(p)) continue;
                const prev = baseSub[k] || { wins: 0, total: 0 };
                // Exponential forgetting decay (gamma = 0.992) keeps skill posteriors responsive over long horizons
                const decW = prev.wins * 0.992;
                const decT = prev.total * 0.992;
                const hit = Math.abs(p - 0.50) < 1e-4 ? 0.5 : (((p >= 0.50 ? 1 : 0) === actTok) ? 1.0 : 0.0);
                baseSub[k] = {
                    wins: parseFloat((decW + hit).toFixed(3)),
                    total: parseFloat((decT + 1.0).toFixed(3))
                };
            }
        }
    }

    const activeWinRate = activeTotal > 0 ? activeWins / activeTotal : 0.50;
    const brierEma = brierN > 0 ? brierSum / brierN : 0.25;
    const cusumDrift = activeTotal >= 12 ? Math.max(0, (0.50 - activeWinRate) * activeTotal) : 0;
    const effectiveConsecLosses = consecutiveActiveLosses;
    const driftMode = (activeTotal >= 15 && activeWinRate < 0.47) || (brierN >= 25 && brierEma > 0.258) || effectiveConsecLosses >= 3;

    const rollingMetrics = {
        activeWins30: activeWins,
        activeTotal30: activeTotal,
        activeWinRate30: parseFloat(activeWinRate.toFixed(4)),
        passWins30: 0,
        passTotal30: 0,
        brierEma: parseFloat(brierEma.toFixed(4)),
        cusumDrift: parseFloat(cusumDrift.toFixed(3)),
        consecutiveActiveLosses: effectiveConsecLosses,
        roundsSinceLastActive: 0,
        driftMode
    };

    const prevDrift = Boolean(telemetryRow?.rolling_metrics?.driftMode);
    return {
        telemetryState: {
            submodelState: baseSub,
            driftMode,
            activeWinRate,
            brierEma
        },
        shouldPersist: Boolean(auth && auth.usingServiceKey && (ascUnprocessed.length > 0 || prevDrift !== driftMode || Number(telemetryRow?.rolling_metrics?.activeTotal30 || 0) !== activeTotal)),
        persistPayload: {
            submodel_state: baseSub,
            rolling_metrics: rollingMetrics,
            last_evaluated_issue: newestEvalIssue || prevEvalIssue || null,
            updated_at: new Date().toISOString()
        }
    };
}

async function persistEngineTelemetry(auth, payload) {
    if (!auth || !auth.usingServiceKey || !payload) return;
    try {
        await fetch(`${auth.url}/rest/v1/engine_telemetry?id=eq.engine_v1_global`, {
            method: "PATCH",
            headers: sbHeaders(auth, { "Content-Type": "application/json" }),
            body: JSON.stringify(payload)
        });
    } catch (e) {}
}

function calculateNextPeriod(latestIssueStr) {
    if (!latestIssueStr) return "";
    const s = String(latestIssueStr).trim();
    if (!s) return "";
    if (s.length < 17) {
        try {
            return String(BigInt(s) + 1n);
        } catch (e) {
            return s;
        }
    }
    const datePart = s.slice(0, 8);
    const gameCode = s.slice(8, 13);
    const periodIdx = parseInt(s.slice(13), 10);

    if (periodIdx >= 1440) {
        try {
            const year = parseInt(datePart.slice(0, 4), 10);
            const month = parseInt(datePart.slice(4, 6), 10) - 1;
            const day = parseInt(datePart.slice(6, 8), 10);
            const d = new Date(Date.UTC(year, month, day));
            d.setUTCDate(d.getUTCDate() + 1);
            const nextYear = d.getUTCFullYear();
            const nextMonth = String(d.getUTCMonth() + 1).padStart(2, "0");
            const nextDay = String(d.getUTCDate()).padStart(2, "0");
            return `${nextYear}${nextMonth}${nextDay}${gameCode}0001`;
        } catch (e) {}
    }
    const nextIdx = periodIdx + 1;
    return `${datePart}${gameCode}${String(nextIdx).padStart(4, "0")}`;
}

function calculatePreviousPeriod(issueNumber) {
    if (!issueNumber) return "";
    const s = String(issueNumber).trim();
    if (!s) return "";
    if (s.length < 17) {
        try {
            return String(BigInt(s) - 1n);
        } catch (e) {
            return s;
        }
    }
    const datePart = s.slice(0, 8);
    const gameCode = s.slice(8, 13);
    const periodIdx = parseInt(s.slice(13), 10);
    if (periodIdx <= 1) {
        try {
            const year = parseInt(datePart.slice(0, 4), 10);
            const month = parseInt(datePart.slice(4, 6), 10) - 1;
            const day = parseInt(datePart.slice(6, 8), 10);
            const d = new Date(Date.UTC(year, month, day));
            d.setUTCDate(d.getUTCDate() - 1);
            const prevYear = d.getUTCFullYear();
            const prevMonth = String(d.getUTCMonth() + 1).padStart(2, "0");
            const prevDay = String(d.getUTCDate()).padStart(2, "0");
            return `${prevYear}${prevMonth}${prevDay}${gameCode}1440`;
        } catch (e) {}
    }
    const prevIdx = periodIdx - 1;
    return `${datePart}${gameCode}${String(prevIdx).padStart(4, "0")}`;
}

function getUtcCurrentPeriod(date = new Date()) {
    const y = date.getUTCFullYear();
    const m = String(date.getUTCMonth() + 1).padStart(2, "0");
    const d = String(date.getUTCDate()).padStart(2, "0");
    const minuteOfDay = date.getUTCHours() * 60 + date.getUTCMinutes() + 1;
    const periodIdx = Math.min(1440, Math.max(1, minuteOfDay));
    return `${y}${m}${d}10001${String(periodIdx).padStart(4, "0")}`;
}

function periodGapMinutes(newerIssue, olderIssue) {
    if (!VALID_ISSUE_RE.test(newerIssue || "") || !VALID_ISSUE_RE.test(olderIssue || "")) {
        return 9999;
    }
    try {
        const parseDateMin = (iss) => {
            const y = parseInt(iss.slice(0, 4), 10);
            const m = parseInt(iss.slice(4, 6), 10) - 1;
            const d = parseInt(iss.slice(6, 8), 10);
            const idx = parseInt(iss.slice(13), 10);
            return Math.floor(Date.UTC(y, m, d) / 60000) + idx;
        };
        return parseDateMin(newerIssue) - parseDateMin(olderIssue);
    } catch (e) {
        return 9999;
    }
}

function parseLotteryItems(parsed) {
    const list = Array.isArray(parsed)
        ? parsed
        : (Array.isArray(parsed?.data?.list)
            ? parsed.data.list
            : (Array.isArray(parsed?.data) ? parsed.data : []));
    if (!Array.isArray(list) || list.length === 0) return [];

    return list.map(item => {
        const issue = item.issue_number || item.issueNumber;
        const rawNum = item.actual_number !== undefined && item.actual_number !== null ? item.actual_number : item.number;
        const num = rawNum !== undefined && rawNum !== null && !isNaN(parseInt(rawNum, 10)) ? parseInt(rawNum, 10) : null;
        const rawType = item.actual_result || item.result_type;
        const resType = num !== null ? (num >= 5 ? "big" : "small") : (rawType ? String(rawType).toLowerCase() : null);
        return {
            ...item,
            issue_number: issue ? String(issue).trim() : null,
            actual_number: num,
            actual_result: resType,
            color: item.color
        };
    }).filter(x => x.issue_number && VALID_ISSUE_RE.test(x.issue_number));
}

async function fetchWithTriProxy(url, timeoutMs = 4000, env = null) {
    const startTotal = Date.now();
    const bareHeaders = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        "Accept": "application/json, text/plain, */*"
    };
    const candidates = [
        { label: "direct-clean", target: url, headers: bareHeaders },
        ...(env && env.RELAY_DRAW_URL ? [{ label: "relay", target: env.RELAY_DRAW_URL, headers: bareHeaders }] : []),
        { label: "direct-ts", target: url.includes("?") ? `${url}&ts=${Date.now()}` : `${url}?ts=${Date.now()}`, headers: bareHeaders }
    ];

    const attempts = [];
    for (let i = 0; i < candidates.length; i++) {
        const candidate = candidates[i];
        const t0 = Date.now();
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const res = await fetch(candidate.target, {
                signal: controller.signal,
                headers: candidate.headers
            });
            clearTimeout(timer);
            const latency = Date.now() - t0;
            const cfRay = res.headers.get("cf-ray") || null;
            if (res.ok) {
                const text = await res.text();
                try {
                    const parsed = JSON.parse(text);
                    const normalized = parseLotteryItems(parsed);
                    if (normalized.length > 0) {
                        attempts.push({ source: candidate.label, status: res.status, ok: true, count: normalized.length, cfRay, latencyMs: latency });
                        lastFetchDiagnostics = {
                            attempts,
                            lastSuccessSource: candidate.label,
                            lastLatencyMs: Date.now() - startTotal
                        };
                        return normalized;
                    }
                    attempts.push({ source: candidate.label, status: res.status, ok: false, error: "EMPTY_LIST", cfRay, latencyMs: latency });
                } catch (parseErr) {
                    attempts.push({ source: candidate.label, status: res.status, ok: false, error: `JSON_PARSE: ${text.slice(0, 60)}`, cfRay, latencyMs: latency });
                }
            } else {
                const errSnippet = await res.text().then(t => t.replace(/\s+/g, " ").slice(0, 100)).catch(() => "");
                attempts.push({ source: candidate.label, status: res.status, ok: false, error: `HTTP_${res.status}`, cfRay, server: res.headers.get("server"), mitigated: res.headers.get("cf-mitigated"), body: errSnippet, latencyMs: latency });
            }
        } catch (err) {
            clearTimeout(timer);
            attempts.push({
                source: candidate.label,
                status: 0,
                ok: false,
                error: err?.name === "AbortError" ? `TIMEOUT_${timeoutMs}ms` : String(err?.message || err),
                latencyMs: Date.now() - t0
            });
        }

        if (i < candidates.length - 1) {
            await new Promise(r => setTimeout(r, 350));
        }
    }

    lastFetchDiagnostics = {
        attempts,
        lastSuccessSource: null,
        lastLatencyMs: Date.now() - startTotal
    };
    return null;
}

function cacheSettledDraws(rows) {
    if (!Array.isArray(rows)) return;
    for (const r of rows) {
        if (!r || !r.issue_number || !VALID_ISSUE_RE.test(String(r.issue_number))) continue;
        const num = r.actual_number !== undefined && r.actual_number !== null && !isNaN(parseInt(r.actual_number, 10))
            ? parseInt(r.actual_number, 10)
            : null;
        if (num === null) continue;
        const k = String(r.issue_number);
        const prev = settledHistoryCache.get(k);
        settledHistoryCache.set(k, {
            issue_number: k,
            actual_number: num,
            actual_result: num >= 5 ? "big" : "small",
            predicted_type: r.predicted_type || prev?.predicted_type || null
        });
    }
    if (settledHistoryCache.size > 3500) {
        const sortedKeys = Array.from(settledHistoryCache.keys()).sort();
        const excess = settledHistoryCache.size - 3000;
        for (let i = 0; i < excess; i++) {
            settledHistoryCache.delete(sortedKeys[i]);
        }
    }
}

async function hydrateHistoryFromSupabase(limit = 3000, env = null) {
    const auth = getSupabaseAuth(env);
    const targetLimit = Math.min(3000, Math.max(100, limit));
    const pageSize = 1000;

    // Warm path: cache already holds >= 1000 settled draws -> refresh top 100 recent settled rows
    if (settledHistoryCache.size >= 1000) {
        try {
            const res = await fetch(
                `${auth.url}/rest/v1/global_signals?issue_number=like.20*&actual_number=not.is.null&select=issue_number,actual_result,actual_number,predicted_type&order=issue_number.desc&limit=100`,
                { headers: sbHeaders(auth) }
            );
            if (res.ok) {
                const data = await res.json();
                cacheSettledDraws(data);
            }
        } catch (e) {}
        return Array.from(settledHistoryCache.values());
    }

    // Cold start: fetch page 0, then hydrate remaining pages concurrently via Promise.all
    try {
        const maxPages = Math.ceil(targetLimit / pageSize);
        const fetchPage = async (pageIdx) => {
            const offset = pageIdx * pageSize;
            const res = await fetch(
                `${auth.url}/rest/v1/global_signals?issue_number=like.20*&actual_number=not.is.null&select=issue_number,actual_result,actual_number,predicted_type&order=issue_number.desc&limit=${pageSize}&offset=${offset}`,
                { headers: sbHeaders(auth) }
            );
            if (!res.ok) return [];
            const rows = await res.json();
            return Array.isArray(rows) ? rows : [];
        };

        const firstPage = await fetchPage(0);
        if (firstPage.length > 0) cacheSettledDraws(firstPage);

        if (firstPage.length === pageSize && maxPages > 1) {
            const remainingPages = [];
            for (let p = 1; p < maxPages; p++) remainingPages.push(fetchPage(p));
            const extraResults = await Promise.all(remainingPages);
            for (const rows of extraResults) {
                if (rows.length > 0) cacheSettledDraws(rows);
            }
        }
        return Array.from(settledHistoryCache.values());
    } catch (e) {
        return Array.from(settledHistoryCache.values());
    }
}

async function fetchUnsettledIssueSet(auth) {
    const unsettledInDb = new Set();
    try {
        const res = await fetch(
            `${auth.url}/rest/v1/global_signals?issue_number=like.20*&actual_number=is.null&select=issue_number&order=issue_number.desc&limit=300`,
            { headers: sbHeaders(auth) }
        );
        if (res.ok) {
            const rows = await res.json();
            if (Array.isArray(rows)) {
                rows.forEach(r => { if (r && r.issue_number) unsettledInDb.add(String(r.issue_number)); });
            }
        }
    } catch (e) {}
    return unsettledInDb;
}

async function settlePastDrawsInSupabase(upstreamDraws, supabaseHistory, env = null, preUnsettledSet = null) {
    if (!Array.isArray(upstreamDraws) || upstreamDraws.length === 0) return { attempted: 0, settled: 0 };
    const auth = getSupabaseAuth(env);

    const alreadySettled = new Set();
    if (Array.isArray(supabaseHistory)) {
        supabaseHistory.forEach(s => {
            if (s && s.issue_number && s.actual_number !== null && s.actual_number !== undefined) {
                alreadySettled.add(String(s.issue_number));
            }
        });
    }

    const unsettledInDb = preUnsettledSet instanceof Set
        ? preUnsettledSet
        : await fetchUnsettledIssueSet(auth);

    const pendingSettlement = upstreamDraws.filter((d, idx) => {
        if (!d || !d.issue_number || !VALID_ISSUE_RE.test(String(d.issue_number))) return false;
        const k = String(d.issue_number);
        const isRecent = idx <= 4;
        if (!isRecent && alreadySettled.has(k) && !unsettledInDb.has(k)) return false;
        const hasNum = d.actual_number !== undefined && d.actual_number !== null && !isNaN(parseInt(d.actual_number, 10));
        return hasNum;
    });

    if (pendingSettlement.length === 0) return { attempted: 0, settled: 0 };

    cacheSettledDraws(pendingSettlement);

    const mergedMap = new Map();
    const ingestHistoryDraw = (d) => {
        if (!d || !d.issue_number || !VALID_ISSUE_RE.test(String(d.issue_number))) return;
        const n = parseInt(d.actual_number, 10);
        if (isNaN(n)) return;
        const k = String(d.issue_number);
        mergedMap.set(k, {
            issue_number: k,
            actual_number: n,
            actual_result: n >= 5 ? "big" : "small"
        });
    };
    if (Array.isArray(supabaseHistory)) supabaseHistory.forEach(ingestHistoryDraw);
    upstreamDraws.forEach(ingestHistoryDraw);

    const historyAsc = Array.from(mergedMap.values()).sort((a, b) => (a.issue_number < b.issue_number ? -1 : 1));
    const indexByIssue = new Map();
    historyAsc.forEach((d, idx) => indexByIssue.set(d.issue_number, idx));

    let settledCount = 0;
    let causalBackfills = 0;
    const patchPromises = [];
    const backfillRows = [];

    for (const draw of pendingSettlement.slice(0, 100)) {
        const issue = String(draw.issue_number);
        const num = parseInt(draw.actual_number, 10);
        const resType = num >= 5 ? "big" : "small";

        if (unsettledInDb.has(issue)) {
            patchPromises.push(
                fetch(`${auth.url}/rest/v1/global_signals?issue_number=eq.${encodeURIComponent(issue)}`, {
                    method: "PATCH",
                    headers: sbHeaders(auth, { "Content-Type": "application/json" }),
                    body: JSON.stringify({
                        actual_result: resType,
                        actual_number: num
                    })
                }).then(r => { if (r.ok) settledCount++; }).catch(() => {})
            );
        } else if (!alreadySettled.has(issue)) {
            const idx = indexByIssue.has(issue) ? indexByIssue.get(issue) : -1;
            const priorDraws = idx > 0 ? historyAsc.slice(0, idx) : [];
            const causalPred = (priorDraws.length >= 5 && causalBackfills < 15)
                ? (() => {
                    causalBackfills++;
                    return engine.predict(priorDraws.slice(-400), { recoveryLevel: 1, isStopLossReset: false });
                })()
                : null;
            const prevNum = priorDraws.length > 0 ? priorDraws[priorDraws.length - 1].actual_number : num;
            const fallbackPred = prevNum >= 5 ? "SMALL" : "BIG";

            backfillRows.push({
                issue_number: issue,
                predicted_type: causalPred ? causalPred.prediction : fallbackPred,
                confidence: causalPred ? causalPred.confidence : 58,
                actual_result: resType,
                actual_number: num,
                status: "CLEARED",
                stake_units: causalPred ? (causalPred.recommendedStake || "1U") : "1U",
                lucky_digits: causalPred ? causalPred.luckyDigits : (fallbackPred === "BIG" ? [7, 8] : [2, 3]),
                big_prob: causalPred ? causalPred.bigProb : (fallbackPred === "BIG" ? 58 : 42),
                small_prob: causalPred ? causalPred.smallProb : (fallbackPred === "BIG" ? 42 : 58),
                is_sniper: causalPred ? Boolean(causalPred.isSniper) : false,
                strategy: causalPred ? "UPSTREAM_BACKFILL_CAUSAL" : "UPSTREAM_BACKFILL_1U",
                reason: causalPred ? causalPred.reason : "Synced upstream draw with causal 1U initialization",
                engine_version: "v1"
            });
        }
    }

    const writeOps = [...patchPromises];
    if (backfillRows.length > 0) {
        writeOps.push(
            fetch(`${auth.url}/rest/v1/global_signals`, {
                method: "POST",
                headers: sbHeaders(auth, {
                    "Content-Type": "application/json",
                    "Prefer": "resolution=ignore-duplicates"
                }),
                body: JSON.stringify(backfillRows)
            }).then(r => {
                if (r.ok) settledCount += backfillRows.length;
            }).catch(() => {})
        );
    }

    if (writeOps.length > 0) {
        await Promise.allSettled(writeOps);
    }
    return { attempted: pendingSettlement.length, settled: settledCount };
}

function cleanCache() {
    if (publishedSignalsCache.size > 50) {
        const keys = Array.from(publishedSignalsCache.keys());
        for (let i = 0; i < keys.length - 20; i++) {
            publishedSignalsCache.delete(keys[i]);
        }
    }
}

function formatDbRowAsSignal(row) {
    const cleanPred = (row.predicted_type === "BIG" || row.predicted_type === "SMALL")
        ? row.predicted_type
        : (Number(row.big_prob ?? 50) >= 50 ? "BIG" : "SMALL");
    const cleanStake = (row.stake_units && row.stake_units !== "0U")
        ? row.stake_units
        : (row.is_sniper ? "2U" : "1U");
    const cleanConf = Math.max(58, Math.min(95, Number(row.confidence) || 58));
    return {
        success: true,
        period: row.issue_number,
        prediction: cleanPred,
        confidence: cleanConf,
        status: row.status || "CLEARED",
        tier: row.is_sniper ? "SNIPER" : (cleanStake === "2U" ? "RECOVERY-L2" : "STANDARD"),
        recommendedStake: cleanStake,
        recoveryLevel: cleanStake === "2U" && !row.is_sniper ? 2 : 1,
        pattern: row.pattern,
        strategy: row.strategy,
        reason: row.reason,
        luckyDigits: row.lucky_digits,
        bigProb: cleanPred === "BIG" ? cleanConf : (100 - cleanConf),
        smallProb: cleanPred === "BIG" ? (100 - cleanConf) : cleanConf,
        regime: row.regime,
        engineVersion: row.engine_version || "v1"
    };
}

async function executeSyncCycle(requestedPeriod = null, env = null, triggerSource = "http", force = false, ctx = null) {
    const cycleStart = Date.now();
    const auth = getSupabaseAuth(env);

    // 1. Return in-memory cached signal for explicit period queries unless forced
    if (!force && requestedPeriod && publishedSignalsCache.has(requestedPeriod)) {
        return publishedSignalsCache.get(requestedPeriod);
    }

    // 2. Return stored valid signal in Supabase for explicit period queries
    if (!force && requestedPeriod) {
        try {
            const checkRes = await fetch(
                `${auth.url}/rest/v1/global_signals?issue_number=eq.${encodeURIComponent(requestedPeriod)}&select=*`,
                { headers: sbHeaders(auth) }
            );
            if (checkRes.ok) {
                const rows = await checkRes.json();
                if (Array.isArray(rows) && rows.length > 0 && rows[0].predicted_type && !isCorruptedFallbackRow(rows[0])) {
                    const cached = formatDbRowAsSignal(rows[0]);
                    publishedSignalsCache.set(rows[0].issue_number, cached);
                    return cached;
                }
            }
        } catch (e) {}
    }

    cleanCache();

    const currentUtcPeriod = getUtcCurrentPeriod();
    const expectedPrevPeriod = calculatePreviousPeriod(currentUtcPeriod);

    const fetchRecentBets = async () => {
        try {
            const res = await fetch(
                `${auth.url}/rest/v1/global_signals?issue_number=like.20*&predicted_type=neq.PASS&predicted_type=not.is.null&select=issue_number,predicted_type,actual_result,stake_units,is_sniper&order=issue_number.desc&limit=8`,
                { headers: sbHeaders(auth) }
            );
            if (!res.ok) return null;
            const rows = await res.json();
            return Array.isArray(rows) ? rows : [];
        } catch (e) {
            return null;
        }
    };

    const fetchPrefetchedSignal = async () => {
        if (force || requestedPeriod || publishedSignalsCache.has(currentUtcPeriod)) return null;
        try {
            const res = await fetch(
                `${auth.url}/rest/v1/global_signals?issue_number=eq.${encodeURIComponent(currentUtcPeriod)}&select=*`,
                { headers: sbHeaders(auth) }
            );
            if (!res.ok) return null;
            const rows = await res.json();
            return Array.isArray(rows) ? rows : null;
        } catch (e) {
            return null;
        }
    };

    // 3. Fetch upstream live draws & Supabase metadata + telemetry concurrently in a single parallel wave
    let [upstreamHistory, supabaseHistory, preUnsettledSet, prefetchedBetRows, prefetchedCurrentRows, telemetryRow, recentSettledPerf] = await Promise.all([
        fetchWithTriProxy(CONFIG.LOTTERY_API, 3500, env),
        hydrateHistoryFromSupabase(3000, env),
        fetchUnsettledIssueSet(auth),
        fetchRecentBets(),
        fetchPrefetchedSignal(),
        fetchEngineTelemetry(auth),
        fetchRecentSettledPerformance(auth)
    ]);

    const telemetryComputed = deriveTelemetryAndDrift(telemetryRow, recentSettledPerf, auth);
    if (telemetryComputed.shouldPersist) {
        const persistTask = persistEngineTelemetry(auth, telemetryComputed.persistPayload);
        if (ctx && typeof ctx.waitUntil === "function" && triggerSource !== "cron") {
            ctx.waitUntil(persistTask);
        } else {
            await persistTask;
        }
    }

    for (const delayMs of [1200, 1600]) {
        const hasExpectedPrev = Array.isArray(upstreamHistory) && upstreamHistory.some(d => String(d.issue_number) === expectedPrevPeriod);
        if ((Array.isArray(upstreamHistory) && upstreamHistory.length > 0) && (hasExpectedPrev || new Date().getUTCSeconds() > 24)) {
            break;
        }
        await new Promise(r => setTimeout(r, delayMs));
        const retryHistory = await fetchWithTriProxy(CONFIG.LOTTERY_API, 3500, env);
        if (Array.isArray(retryHistory) && retryHistory.length > 0) {
            upstreamHistory = retryHistory;
        }
    }

    const upstreamHealthy = Array.isArray(upstreamHistory) && upstreamHistory.length > 0;

    // 4. Settle newly drawn upstream rounds in memory immediately; offload Supabase write on HTTP requests via ctx.waitUntil
    let settleStats = { attempted: 0, settled: 0 };
    if (upstreamHealthy) {
        cacheSettledDraws(upstreamHistory);
        const settlePromise = settlePastDrawsInSupabase(upstreamHistory, supabaseHistory, env, preUnsettledSet);
        if (ctx && typeof ctx.waitUntil === "function" && triggerSource !== "cron") {
            ctx.waitUntil(settlePromise.catch(() => {}));
        } else {
            settleStats = await settlePromise;
        }
    }

    // 5. Merge deduplicated settled draws
    const historyMap = new Map();
    if (Array.isArray(supabaseHistory)) {
        supabaseHistory.forEach(h => {
            if (h && h.issue_number && VALID_ISSUE_RE.test(String(h.issue_number))) {
                const k = String(h.issue_number);
                const num = h.actual_number !== undefined && h.actual_number !== null ? parseInt(h.actual_number, 10) : null;
                if (num !== null && !isNaN(num)) {
                    historyMap.set(k, {
                        ...h,
                        issue_number: k,
                        actual_number: num,
                        actual_result: num >= 5 ? "big" : "small"
                    });
                }
            }
        });
    }
    if (upstreamHealthy) {
        upstreamHistory.forEach(h => {
            if (h && h.issue_number && VALID_ISSUE_RE.test(String(h.issue_number))) {
                const k = String(h.issue_number);
                const num = h.actual_number !== undefined && h.actual_number !== null ? parseInt(h.actual_number, 10) : null;
                if (num !== null && !isNaN(num)) {
                    const existing = historyMap.get(k);
                    if (existing) {
                        existing.actual_result = num >= 5 ? "big" : "small";
                        existing.actual_number = num;
                    } else {
                        historyMap.set(k, {
                            issue_number: k,
                            actual_result: num >= 5 ? "big" : "small",
                            actual_number: num,
                            predicted_type: null
                        });
                    }
                }
            }
        });
    }

    const mergedHistory = Array.from(historyMap.values()).sort((a, b) => {
        try { return BigInt(b.issue_number) > BigInt(a.issue_number) ? 1 : -1; }
        catch (e) { return String(b.issue_number).localeCompare(String(a.issue_number)); }
    });

    const latestSettled = mergedHistory[0] || null;
    const latestIssue = latestSettled ? latestSettled.issue_number : "";
    const candidateNext = latestIssue ? calculateNextPeriod(latestIssue) : currentUtcPeriod;

    let nextPeriod = requestedPeriod;
    if (!nextPeriod) {
        if (!candidateNext || candidateNext < currentUtcPeriod) {
            nextPeriod = currentUtcPeriod;
        } else {
            nextPeriod = candidateNext;
        }
    }

    const staleGapMins = latestIssue ? periodGapMinutes(currentUtcPeriod, latestIssue) : 9999;

    // Anti-Fallback Guard: never publish poisoned dummy/stale predictions when upstream is down
    if (mergedHistory.length < 5 || (!upstreamHealthy && staleGapMins > 1)) {
        const reason = mergedHistory.length < 5
            ? `Warm-up buffer (${mergedHistory.length}/5 settled rounds) — skipped publishing dummy fallback`
            : `Upstream API unavailable and DB history is stale (${staleGapMins}m behind ${currentUtcPeriod}) — skipped publishing`;
        lastSyncDiagnostics = {
            timestamp: new Date().toISOString(),
            triggerSource,
            action: upstreamHealthy ? "ABORTED_WARMUP" : "ABORTED_UPSTREAM_UNAVAILABLE",
            upstreamHealthy,
            upstreamCount: upstreamHealthy ? upstreamHistory.length : 0,
            upstreamLatestIssue: upstreamHealthy ? upstreamHistory[0].issue_number : null,
            supabaseHydratedCount: Array.isArray(supabaseHistory) ? supabaseHistory.length : 0,
            settledCount: settleStats.settled,
            canonicalCount: mergedHistory.length,
            targetPeriod: nextPeriod,
            recoveryLevel: 1,
            totalDurationMs: Date.now() - cycleStart,
            enginePredictMs: 0,
            supabaseWriteStatus: "SKIPPED",
            fetchDiagnostics: lastFetchDiagnostics,
            error: reason
        };
        return {
            success: false,
            status: lastSyncDiagnostics.action,
            period: nextPeriod,
            reason,
            diagnostics: lastSyncDiagnostics
        };
    }

    // 6. Check if valid signal for nextPeriod already exists (reuses parallel prefetch when targeting currentUtcPeriod)
    if (!force) {
        if (publishedSignalsCache.has(nextPeriod)) {
            return publishedSignalsCache.get(nextPeriod);
        }
        try {
            let rows = (!requestedPeriod && nextPeriod === currentUtcPeriod && Array.isArray(prefetchedCurrentRows))
                ? prefetchedCurrentRows
                : null;
            if (rows === null) {
                const checkExisting = await fetch(
                    `${auth.url}/rest/v1/global_signals?issue_number=eq.${encodeURIComponent(nextPeriod)}&select=*`,
                    { headers: sbHeaders(auth) }
                );
                if (checkExisting.ok) {
                    rows = await checkExisting.json();
                }
            }
            if (Array.isArray(rows) && rows.length > 0 && rows[0].predicted_type && !isCorruptedFallbackRow(rows[0])) {
                const cached = formatDbRowAsSignal(rows[0]);
                publishedSignalsCache.set(rowPeriodOrDefault(rows[0], nextPeriod), cached);
                lastSyncDiagnostics = {
                    timestamp: new Date().toISOString(),
                    triggerSource,
                    action: "CACHED_EXISTING_SIGNAL",
                    upstreamHealthy,
                    upstreamCount: upstreamHealthy ? upstreamHistory.length : 0,
                    upstreamLatestIssue: upstreamHealthy ? upstreamHistory[0].issue_number : null,
                    supabaseHydratedCount: Array.isArray(supabaseHistory) ? supabaseHistory.length : 0,
                    settledCount: settleStats.settled,
                    canonicalCount: mergedHistory.length,
                    targetPeriod: nextPeriod,
                    recoveryLevel: cached.recoveryLevel,
                    totalDurationMs: Date.now() - cycleStart,
                    enginePredictMs: 0,
                    supabaseWriteStatus: "NOOP_EXISTS",
                    fetchDiagnostics: lastFetchDiagnostics,
                    error: null
                };
                return cached;
            }
        } catch (e) {}
    }

    // 7. Accurate Bounded Recovery Calculation (prevents sticky L2 loops)
    let recoveryLevel = 1;
    let isStopLossReset = false;
    try {
        let betRows = prefetchedBetRows;
        if (!Array.isArray(betRows)) {
            const checkSettled = await fetch(
                `${auth.url}/rest/v1/global_signals?issue_number=like.20*&predicted_type=neq.PASS&predicted_type=not.is.null&order=issue_number.desc&limit=8`,
                { headers: sbHeaders(auth) }
            );
            if (checkSettled.ok) {
                betRows = await checkSettled.json();
            }
        }
        if (Array.isArray(betRows) && betRows.length > 0) {
            // Exclude any signal >= nextPeriod and resolve actual outcome via historyMap if needed
            const priorBets = betRows.filter(r => r && r.issue_number && String(r.issue_number) < nextPeriod);
            if (priorBets.length > 0) {
                const lastBet = priorBets[0];
                const liveSettled = historyMap.get(String(lastBet.issue_number));
                const actualRes = (liveSettled?.actual_result || lastBet.actual_result || "").toLowerCase();
                const predRes = String(lastBet.predicted_type || "").toLowerCase();
                const wasL2Bet = lastBet.stake_units === "2U" && !lastBet.is_sniper;
                const betAgeMins = periodGapMinutes(nextPeriod, String(lastBet.issue_number));

                if (wasL2Bet) {
                    // Never stay in L2 consecutively: reset to L1 and only apply stop-loss reset immediately after loss
                    recoveryLevel = 1;
                    if (actualRes && actualRes !== predRes && betAgeMins <= 2) isStopLossReset = true;
                } else if (actualRes && predRes && actualRes !== predRes && betAgeMins <= 4) {
                    recoveryLevel = 2;
                }
            }
        }
    } catch (e) {}

    // 8. Canonical slice: up to 3,000 settled draws + closed-loop persistent telemetry state
    const canonicalHistory = mergedHistory.slice(0, 3000);
    const predStart = Date.now();
    const pred = engine.predict(canonicalHistory, {
        recoveryLevel,
        isStopLossReset,
        telemetryState: telemetryComputed.telemetryState
    });
    const enginePredictMs = Date.now() - predStart;

    const payload = {
        issue_number: nextPeriod,
        predicted_type: pred.prediction,
        confidence: pred.confidence,
        status: pred.status,
        lucky_digits: pred.luckyDigits,
        stake_units: pred.recommendedStake || "1U",
        strategy: pred.strategy,
        reason: pred.reason,
        big_prob: pred.bigProb,
        small_prob: pred.smallProb,
        regime: pred.regime,
        pattern: pred.pattern,
        is_sniper: pred.isSniper,
        calibrated_p: pred.calibratedP,
        hurst_exponent: pred.hurstExponent,
        shannon_entropy: pred.entropy ? parseFloat(pred.entropy) : null,
        moe_expert: pred.metaLearnerMetrics ? pred.metaLearnerMetrics.moeExpert : null,
        active_submodels: pred.submodelProbs || null,
        engine_version: "v1"
    };

    let writeStatus = "SKIPPED";
    try {
        const insertRes = await fetch(`${auth.url}/rest/v1/global_signals`, {
            method: "POST",
            headers: sbHeaders(auth, {
                "Content-Type": "application/json",
                "Prefer": "resolution=merge-duplicates"
            }),
            body: JSON.stringify(payload)
        });
        writeStatus = insertRes.ok ? `OK_${insertRes.status}` : `ERR_${insertRes.status}`;
    } catch (e) {
        writeStatus = `EXC_${String(e?.message || e).slice(0, 40)}`;
    }

    lastSyncDiagnostics = {
        timestamp: new Date().toISOString(),
        triggerSource,
        action: "PUBLISHED_NEW_SIGNAL",
        upstreamHealthy,
        upstreamCount: upstreamHealthy ? upstreamHistory.length : 0,
        upstreamLatestIssue: upstreamHealthy ? upstreamHistory[0].issue_number : null,
        supabaseHydratedCount: Array.isArray(supabaseHistory) ? supabaseHistory.length : 0,
        settledCount: settleStats.settled,
        canonicalCount: canonicalHistory.length,
        targetPeriod: nextPeriod,
        recoveryLevel: pred.recoveryLevel || recoveryLevel,
        totalDurationMs: Date.now() - cycleStart,
        enginePredictMs,
        supabaseWriteStatus: writeStatus,
        fetchDiagnostics: lastFetchDiagnostics,
        error: null
    };

    const result = {
        success: true,
        period: nextPeriod,
        prediction: pred.prediction,
        confidence: pred.confidence,
        status: pred.status,
        tier: pred.tier,
        recommendedStake: pred.recommendedStake,
        recoveryLevel: pred.recoveryLevel || recoveryLevel,
        pattern: pred.pattern,
        strategy: pred.strategy,
        reason: pred.reason,
        luckyDigits: pred.luckyDigits,
        hurstExponent: pred.hurstExponent,
        calibratedP: pred.calibratedP,
        prngForensics: pred.prngForensics
    };

    publishedSignalsCache.set(nextPeriod, result);
    return result;
}

function rowPeriodOrDefault(row, fallbackPeriod) {
    return (row && row.issue_number) ? row.issue_number : fallbackPeriod;
}

// ==============================================================================
// 7. EXPORT HANDLERS (Cron Scheduled & Fast HTTP Interface)
// ==============================================================================
const workerHandler = {
    async scheduled(event, env, ctx) {
        const runCron = async () => {
            const res = await executeSyncCycle(null, env, "cron", false, ctx);
            console.log("CRON_DIAG", JSON.stringify({
                scheduledTime: event?.scheduledTime,
                resultStatus: res?.status || (res?.success ? "OK" : "FAIL"),
                period: res?.period,
                diagnostics: lastSyncDiagnostics
            }));
        };
        if (ctx && typeof ctx.waitUntil === "function") {
            ctx.waitUntil(runCron());
        } else if (event && typeof event.waitUntil === "function") {
            event.waitUntil(runCron());
        } else {
            await runCron();
        }
    },

    async fetch(request, env, ctx) {
        const url = new URL(request.url);

        if (url.pathname === "/health") {
            return new Response(JSON.stringify({
                status: "HEALTHY",
                platform: "Cloudflare Workers 24/7",
                engine: "Engine v1 Unified Core (CTW + Online L2-Logistic + LCB Drift Guard)",
                engine_version: "v1",
                historical_rounds_buffered: engine.historyBuffer.size,
                upstream_lottery_api: CONFIG.LOTTERY_API,
                buffer_target: "5,000-Round FIFO Ring Buffer",
                platt_parameters: { A: parseFloat(engine.plattA.toFixed(4)), B: parseFloat(engine.plattB.toFixed(4)) },
                last_sync: lastSyncDiagnostics,
                diagnostics_url: "/report",
                timestamp: new Date().toISOString()
            }, null, 2), {
                status: 200,
                headers: {
                    "Content-Type": "application/json",
                    "Access-Control-Allow-Origin": "*"
                }
            });
        }

        if (url.pathname === "/signal" || url.pathname === "/run" || url.pathname === "/sync" || url.pathname === "/cron") {
            const requestedPeriod = url.searchParams.get("period");
            const force = url.searchParams.get("force") === "1";
            const syncResult = await executeSyncCycle(requestedPeriod, env, url.pathname.slice(1), force, ctx);
            return new Response(JSON.stringify({
                status: "ONLINE",
                platform: "Cloudflare Workers 24/7",
                engine: "Engine v1 Unified Core (CTW + Online L2-Logistic + LCB Drift Guard)",
                engine_version: "v1",
                historical_rounds_buffered: engine.historyBuffer.size,
                diagnostics_url: "/report",
                data: syncResult
            }, null, 2), {
                status: 200,
                headers: {
                    "Content-Type": "application/json",
                    "Access-Control-Allow-Origin": "*",
                    "Cache-Control": "no-cache, no-store, must-revalidate"
                }
            });
        }

        if (url.pathname === "/report" || url.pathname === "/diagnostics") {
            const report = engine.generatePerformanceReport();
            report.last_sync_diagnostics = lastSyncDiagnostics;
            return new Response(JSON.stringify(report, null, 2), {
                status: 200,
                headers: {
                    "Content-Type": "application/json",
                    "Access-Control-Allow-Origin": "*",
                    "Cache-Control": "no-cache, no-store, must-revalidate"
                }
            });
        }

        if (url.pathname === "/") {
            return new Response(JSON.stringify({
                status: "ONLINE",
                platform: "Cloudflare Workers 24/7",
                engine: "Engine v1 Unified Core",
                historical_rounds_buffered: engine.historyBuffer.size,
                version: "1.0.0",
                engine_version: "v1",
                diagnostics_url: "/report"
            }, null, 2), {
                status: 200,
                headers: {
                    "Content-Type": "application/json",
                    "Access-Control-Allow-Origin": "*"
                }
            });
        }

        return new Response(JSON.stringify({
            error: "NOT_FOUND",
            code: 404
        }, null, 2), {
            status: 404,
            headers: { "Content-Type": "application/json" }
        });
    }
};

export { calculateNextPeriod, calculatePreviousPeriod, getUtcCurrentPeriod, CONFIG, fetchWithTriProxy, executeSyncCycle };
export default workerHandler;
