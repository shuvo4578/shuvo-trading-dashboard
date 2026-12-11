import test from 'node:test';
import assert from 'node:assert/strict';
import type { Candle } from '../../shared/types.ts';
import {
  analyzeSMC,
  checkCounterStructure,
  computeCurrencyStrengthMatrix,
  computeInstitutionalLevels,
} from '../engine/smcEngine.ts';
import {
  packCounterStructure,
  packCurrencyStrength,
  packInstitutionalLevels,
  packTimeframeSmc,
  roundNum,
} from './workerPayloadPacker.ts';

function makeSampleCandles(count = 20): Candle[] {
  const base = 1796800000;
  const out: Candle[] = [];
  let price = 3750.123456;
  for (let i = 0; i < count; i++) {
    const open = price;
    const close = i % 4 === 2 ? price - 4.25 : price + 5.75;
    const high = Math.max(open, close) + 1.85;
    const low = Math.min(open, close) - 1.45;
    out.push({
      time: base + i * 900,
      open,
      high,
      low,
      close,
      volume: 1000 + i * 55,
    });
    price = close;
  }
  return out;
}

test('roundNum strips IEEE-754 float artifacts cleanly without precision loss', () => {
  assert.equal(roundNum(3778.7349999999997, 3), 3778.735);
  assert.equal(roundNum(3781.1800000000003, 3), 3781.18);
  assert.equal(roundNum(1.0842500000000002, 5), 1.08425);
});

test('packTimeframeSmc preserves 100% of SMC events, buy/sell volume, net delta, and relative dtMin', () => {
  const candles = makeSampleCandles(25);
  const nowUnix = candles[candles.length - 1].time;
  const smc = analyzeSMC(candles, '15m');
  const packed = packTimeframeSmc(smc, 15, nowUnix, 3);

  assert.equal(packed.tf, '15m');
  assert.equal(packed.c.length, 15);
  assert.equal(packed.st.length, smc.structures.length);
  assert.equal(packed.fv.length, smc.fvgs.length);
  assert.equal(packed.ob.length, smc.orderBlocks.length);
  assert.equal(packed.lq.length, smc.liquidity.length);
  assert.equal(packed.psy, smc.overallPsychologySummary);

  const lastOrig = smc.enrichedCandles[smc.enrichedCandles.length - 1];
  const lastPacked = packed.c[packed.c.length - 1];
  assert.equal(lastPacked[0], 0); // nowUnix - nowUnix = 0 dtMin
  assert.equal(lastPacked[10], roundNum(lastOrig.psychology.estimatedBuyVolumePct, 1));
  assert.equal(lastPacked[11], roundNum(lastOrig.psychology.estimatedSellVolumePct, 1));
  assert.equal(lastPacked[12], roundNum(lastOrig.psychology.netDeltaVolumeProxy, 1));
  assert.equal(packed.c[0][0], -14 * 15); // 14 bars * 15m = -210 min
});

test('packInstitutionalLevels, packCurrencyStrength, and packCounterStructure retain all fields', () => {
  const day1 = Date.UTC(2026, 5, 1, 0, 0, 0) / 1000;
  const day2 = Date.UTC(2026, 5, 2, 0, 0, 0) / 1000;
  const candles: Candle[] = [
    { time: day1 + 3600 * 10, open: 100, high: 105, low: 98, close: 103, volume: 100 },
    { time: day2 + 3600 * 1, open: 103, high: 104, low: 101, close: 102, volume: 90 },
    { time: day2 + 3600 * 5, open: 102, high: 103, low: 101.5, close: 102.5, volume: 80 },
    { time: day2 + 3600 * 8, open: 102.5, high: 106, low: 102, close: 104, volume: 180 },
  ];
  const levels = computeInstitutionalLevels(candles, 103.5);
  const packedLv = packInstitutionalLevels(levels, 3);
  assert.equal(packedLv.length, 17);
  assert.equal(packedLv[0], 105);
  assert.equal(packedLv[1], 98);
  assert.equal(packedLv[11], 1); // sweptPDH
  assert.equal(packedLv[13], 1); // sweptAsianHigh

  const csm = packCurrencyStrength(
    computeCurrencyStrengthMatrix([
      { pair: 'EURUSD', pctChangeMain: 0.01, pctChangeLtf: 0.005, avgCloseScore: 75 },
    ])
  );
  assert.equal(csm.length, 2);
  assert.equal(csm[0][0], 'EUR');
  assert.equal(csm[0][2], 'S');

  const sample = makeSampleCandles(15);
  const cc = checkCounterStructure(sample, 'BUY');
  const packedCc = packCounterStructure(cc, sample[sample.length - 1].time, 3);
  assert.equal(packedCc.last5.length, 5);
  assert.equal(packedCc.summary, cc.summary);
});
