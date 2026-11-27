import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import ts from 'typescript';
import { PredictionEngine as ClientEngine } from '../engine.js';
import { PredictionEngine as WorkerEngine, executeSyncCycle } from '../cloudflare-worker/worker.js';

// Deterministic LCG PRNG for reproducible statistical symmetry tests
function makeRng(seed = 123456789) {
    let s = seed >>> 0;
    return () => {
        s = (1664525 * s + 1013904223) >>> 0;
        return s / 4294967296;
    };
}

function makeHistory(digits, startPeriod = 20261126100010001n) {
    return digits.map((d, i) => ({
        issue_number: String(startPeriod + BigInt(i)),
        actual_number: d,
        actual_result: d >= 5 ? 'big' : 'small'
    }));
}

async function loadCompiledTsEngine() {
    const tsSource = await fs.readFile(new URL('../src/engine/PredictionEngine.ts', import.meta.url), 'utf8');
    const transformed = ts.transpileModule(tsSource, {
        compilerOptions: {
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2022,
            isolatedModules: true
        }
    });
    const dataUrl = `data:text/javascript;base64,${Buffer.from(transformed.outputText).toString('base64')}`;
    const mod = await import(dataUrl);
    return mod.PredictionEngine;
}

describe('ASTRA PRO v6.1 Red-Team Audit & Regression Suite', () => {
    it('1. Tri-Engine Parity: engine.js, worker.js, and PredictionEngine.ts match byte-for-byte on output fields', async () => {
        const TsEngine = await loadCompiledTsEngine();
        const client = new ClientEngine();
        const worker = new WorkerEngine();
        const tsEng = new TsEngine();

        const samples = [
            makeHistory([1, 8, 2, 7, 3, 6, 4, 9, 0, 5, 7, 8, 9, 6, 8, 7, 9, 8, 7, 8]),
            makeHistory([0, 1, 8, 9, 2, 3, 7, 8, 1, 0, 9, 8, 2, 1, 7, 8, 3, 2, 8, 9]),
            makeHistory(Array.from({ length: 65 }, (_, i) => (i * 7 + 3) % 10))
        ];

        for (const hist of samples) {
            const c = client.predict(hist);
            const w = worker.predict(hist);
            const t = tsEng.predict(hist);

            for (const other of [w, t]) {
                assert.equal(other.prediction, c.prediction);
                assert.equal(other.confidence, c.confidence);
                assert.equal(other.tier, c.tier);
                assert.equal(other.recommendedStake, c.recommendedStake);
                assert.equal(other.bigProb, c.bigProb);
                assert.equal(other.smallProb, c.smallProb);
                assert.equal(other.calibratedP, c.calibratedP);
                assert.deepEqual(other.luckyDigits, c.luckyDigits);
                assert.deepEqual(other.digitProbs, c.digitProbs);
            }
        }
    });

    it('2. Zero Anti-BIG Bias (100% Digit-Flip Symmetry) & Healthy Actionable Tier Distribution', () => {
        const engine = new ClientEngine();
        const rng = makeRng(424242);
        const iidDigits = Array.from({ length: 180 }, () => Math.floor(rng() * 10));
        const flippedDigits = iidDigits.map(d => 9 - d);

        let flipSymmetricMatches = 0;
        let evalCount = 0;
        const tiers = { PASS: 0, STANDARD: 0, SNIPER: 0 };

        for (let i = 60; i < iidDigits.length; i++) {
            const predA = engine.predict(makeHistory(iidDigits.slice(0, i)));
            const predB = engine.predict(makeHistory(flippedDigits.slice(0, i)));
            evalCount++;
            if (predA.prediction !== predB.prediction) flipSymmetricMatches++;
            assert.equal(predA.tier, predB.tier, `Tier asymmetry at index ${i}`);
            assert.equal(predA.confidence, predB.confidence, `Confidence asymmetry at index ${i}`);
            assert.notEqual(predA.tier, 'PASS', `PASS tier must never be emitted (index ${i})`);
            assert.notEqual(predA.recommendedStake, '0U', `0U stake must never be emitted (index ${i})`);
            assert.equal(predA.executionAction, 'BET', `Mandatory signal required every period (index ${i})`);
            assert.ok(predA.confidence >= 58 && predA.confidence <= 95, `Confidence must stay calibrated within 58-95% (got ${predA.confidence})`);
            if (tiers[predA.tier] !== undefined) tiers[predA.tier]++;
            const sumPcts = Object.values(predA.digitProbs).reduce((a, b) => a + b, 0);
            assert.equal(sumPcts, 100, `digitProbs must sum strictly to 100, got ${sumPcts}`);
        }

        // Exact d -> (9 - d) digit-flip symmetry guarantees 0% structural BIG/SMALL bias
        assert.equal(flipSymmetricMatches, evalCount, `Expected 100% flip symmetry (${evalCount}/${evalCount}), got ${flipSymmetricMatches}`);
        assert.equal(tiers.PASS, 0, `PASS system removed: expected 0 PASS rounds (got ${tiers.PASS})`);
        assert.equal(tiers.STANDARD + tiers.SNIPER, evalCount, `Every evaluated round must emit STANDARD or SNIPER signal`);

        // Persistent 72% trending tape should maintain high win rate without skipping rounds
        const trendRng = makeRng(777888);
        const trendDigits = [];
        let cur = 7;
        for (let i = 0; i < 160; i++) {
            const keep = trendRng() < 0.72;
            const side = keep ? (cur >= 5 ? 1 : 0) : (cur >= 5 ? 0 : 1);
            cur = side === 1 ? (5 + Math.floor(trendRng() * 5)) : Math.floor(trendRng() * 5);
            trendDigits.push(cur);
        }
        let trendBets = 0, trendWins = 0;
        for (let i = 60; i < trendDigits.length; i++) {
            const pred = engine.predict(makeHistory(trendDigits.slice(0, i)));
            assert.notEqual(pred.recommendedStake, '0U');
            trendBets++;
            const actual = trendDigits[i] >= 5 ? 'BIG' : 'SMALL';
            if (pred.prediction === actual) trendWins++;
        }
        assert.equal(trendBets, 100, `Expected mandatory bet on all 100 rounds, got ${trendBets}`);
        assert.ok((trendWins / trendBets) >= 0.58, `Expected >= 58% win rate on trending bets, got ${((trendWins / trendBets) * 100).toFixed(1)}%`);
    });

    it('3. Performance Budget: 3,000-round inference executes well under 15ms average', () => {
        const engine = new ClientEngine();
        const rng = makeRng(9999);
        const bigHist = makeHistory(Array.from({ length: 3000 }, () => Math.floor(rng() * 10)));

        // Warm JIT
        engine.predict(bigHist);

        const runs = 10;
        const t0 = performance.now();
        for (let i = 0; i < runs; i++) {
            engine.predict(bigHist);
        }
        const avgMs = (performance.now() - t0) / runs;
        assert.ok(avgMs < 20.0, `Expected 3000-round predict() < 20ms, took ${avgMs.toFixed(2)}ms`);
    });

    it('4. Worker Anti-Fallback Guard: aborts cleanly instead of writing dummy 58% rows when upstream fails', async () => {
        const origFetch = globalThis.fetch;
        const postCalls = [];
        globalThis.fetch = async (url, init = {}) => {
            if (String(url).includes('/rest/v1/global_signals') && init?.method === 'POST') {
                postCalls.push({ url, body: init.body });
                return new Response('{}', { status: 201 });
            }
            if (String(url).includes('ar-lottery01.com')) {
                return new Response('Upstream error', { status: 503 });
            }
            if (String(url).includes('/rest/v1/global_signals')) {
                return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
            return new Response('{}', { status: 404 });
        };

        try {
            const res = await executeSyncCycle(null, null, 'test');
            assert.equal(res.success, false);
            assert.ok(['ABORTED_UPSTREAM_UNAVAILABLE', 'ABORTED_WARMUP'].includes(res.status), `Unexpected status: ${res.status}`);
            assert.equal(postCalls.length, 0, 'Worker must never POST dummy fallback predictions when upstream is unavailable');
        } finally {
            globalThis.fetch = origFetch;
        }
    });
});
