import type {
  Candle,
  CandlePsychology,
  EffortResultTag,
  PsychologyTag,
} from '../../shared/types.ts';

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Computes deep intra-candle micro-environment:
 * buyer/seller pressure, wick absorption, close dominance, velocity,
 * effort-vs-result, trap/sweep detection, and participant psychology.
 */
export function analyzeCandlePsychology(candles: Candle[]): Array<Candle & { psychology: CandlePsychology }> {
  if (candles.length === 0) return [];

  let streak = 0;

  return candles.map((c, idx) => {
    const totalRange = Math.max(c.high - c.low, 1e-9);
    const bodySize = Math.abs(c.close - c.open);
    const upperWick = Math.max(0, c.high - Math.max(c.open, c.close));
    const lowerWick = Math.max(0, Math.min(c.open, c.close) - c.low);

    const bodyDominancePct = round2((bodySize / totalRange) * 100);
    const upperWickPct = round2((upperWick / totalRange) * 100);
    const lowerWickPct = round2((lowerWick / totalRange) * 100);
    const closePositionScore = round2(((c.close - c.low) / totalRange) * 100);

    const direction: 'bullish' | 'bearish' | 'doji' =
      bodyDominancePct < 8 ? 'doji' : c.close >= c.open ? 'bullish' : 'bearish';

    if (direction === 'bullish') {
      streak = streak > 0 ? streak + 1 : 1;
    } else if (direction === 'bearish') {
      streak = streak < 0 ? streak - 1 : -1;
    } else {
      streak = 0;
    }

    const lookbackStart = Math.max(0, idx - 20);
    const prevWindow = candles.slice(lookbackStart, idx);
    const avgRange =
      prevWindow.length > 0
        ? prevWindow.reduce((sum, p) => sum + Math.max(p.high - p.low, 1e-9), 0) / prevWindow.length
        : totalRange;
    const avgVol =
      prevWindow.length > 0
        ? prevWindow.reduce((sum, p) => sum + Math.max(p.volume, 1), 0) / prevWindow.length
        : Math.max(c.volume, 1);

    const velocityRatio = round2(totalRange / Math.max(avgRange, 1e-9));
    const volumeRatio = round2(Math.max(c.volume, 1) / Math.max(avgVol, 1));

    let effortVsResult: EffortResultTag = 'normal';
    if (volumeRatio >= 1.35 && bodyDominancePct < 38) {
      effortVsResult = 'absorption_trap';
    } else if (velocityRatio >= 1.4 && bodyDominancePct >= 60) {
      effortVsResult = 'institutional_commitment';
    } else if (velocityRatio <= 0.65) {
      effortVsResult = 'compression';
    }

    const prev = idx > 0 ? candles[idx - 1] : null;
    const sweptPrevHigh = prev ? c.high > prev.high && c.close < prev.high : false;
    const sweptPrevLow = prev ? c.low < prev.low && c.close > prev.low : false;

    let psychologyTag: PsychologyTag = 'equilibrium_battle';
    if (sweptPrevHigh && upperWickPct >= 40) {
      psychologyTag = 'bull_trap';
    } else if (sweptPrevLow && lowerWickPct >= 40) {
      psychologyTag = 'bear_trap';
    } else if (streak >= 3 && upperWickPct >= 42 && closePositionScore < 45) {
      psychologyTag = 'exhaustion_top';
    } else if (streak <= -3 && lowerWickPct >= 42 && closePositionScore > 55) {
      psychologyTag = 'exhaustion_bottom';
    } else if (upperWickPct >= 45 && closePositionScore <= 40) {
      psychologyTag = 'seller_absorption';
    } else if (lowerWickPct >= 45 && closePositionScore >= 60) {
      psychologyTag = 'buyer_absorption';
    } else if (direction === 'bullish' && bodyDominancePct >= 55 && closePositionScore >= 70) {
      psychologyTag = 'buyer_control';
    } else if (direction === 'bearish' && bodyDominancePct >= 55 && closePositionScore <= 30) {
      psychologyTag = 'seller_control';
    }

    const buyingBodyFraction = c.close >= c.open ? bodySize / totalRange : 0;
    const estimatedBuyVolumePct = round2(
      Math.min(
        98,
        Math.max(
          2,
          ((c.close - c.low) / totalRange) * 70 +
            buyingBodyFraction * 20 +
            (lowerWick / totalRange) * 10
        )
      )
    );
    const estimatedSellVolumePct = round2(100 - estimatedBuyVolumePct);
    const netDeltaVolumeProxy = round2(
      ((estimatedBuyVolumePct - estimatedSellVolumePct) / 100) * Math.max(c.volume, 1)
    );

    const narrative = buildNarrative(
      psychologyTag,
      bodyDominancePct,
      upperWickPct,
      lowerWickPct,
      closePositionScore,
      velocityRatio,
      effortVsResult
    );

    return {
      ...c,
      psychology: {
        time: c.time,
        direction,
        totalRange: Number(totalRange.toFixed(6)),
        bodySize: Number(bodySize.toFixed(6)),
        bodyDominancePct,
        upperWickPct,
        lowerWickPct,
        closePositionScore,
        velocityRatio,
        volumeRatio,
        effortVsResult,
        aggressionStreak: streak,
        estimatedBuyVolumePct,
        estimatedSellVolumePct,
        netDeltaVolumeProxy,
        psychologyTag,
        narrative,
      },
    };
  });
}

function buildNarrative(
  tag: PsychologyTag,
  bodyPct: number,
  upWick: number,
  lowWick: number,
  closeScore: number,
  velocity: number,
  effort: EffortResultTag
): string {
  const speedNote = velocity >= 1.5 ? 'high displacement speed' : velocity <= 0.65 ? 'compressed range' : 'steady pace';
  switch (tag) {
    case 'bull_trap':
      return `Swept prior high and closed back inside with ${upWick}% upper rejection; breakout buyers trapped (${speedNote}).`;
    case 'bear_trap':
      return `Swept prior low and reclaimed with ${lowWick}% lower wick absorption; breakout sellers trapped (${speedNote}).`;
    case 'exhaustion_top':
      return `After multi-bar rally, buyers failed to hold highs (${upWick}% supply rejection, close ${closeScore}%).`;
    case 'exhaustion_bottom':
      return `After sustained selloff, sellers absorbed at lows (${lowWick}% demand defense, close ${closeScore}%).`;
    case 'seller_absorption':
      return `Overhead sellers rejected push (${upWick}% upper wick, effort=${effort}).`;
    case 'buyer_absorption':
      return `Buyers absorbed sell pressure from lows (${lowWick}% lower wick, effort=${effort}).`;
    case 'buyer_control':
      return `Strong buyer dominance (${bodyPct}% body, close at ${closeScore}% of range, ${speedNote}).`;
    case 'seller_control':
      return `Strong seller dominance (${bodyPct}% body, close at ${closeScore}% of range, ${speedNote}).`;
    default:
      return `Two-sided battle (${bodyPct}% body, upper ${upWick}% / lower ${lowWick}%, ${speedNote}).`;
  }
}

export function summarizeMicroEnvironment(enriched: Array<Candle & { psychology: CandlePsychology }>): string {
  const recent = enriched.slice(-5);
  if (recent.length === 0) return 'No candle data.';
  const avgCloseScore = round2(recent.reduce((s, c) => s + c.psychology.closePositionScore, 0) / recent.length);
  const avgVelocity = round2(recent.reduce((s, c) => s + c.psychology.velocityRatio, 0) / recent.length);
  const traps = recent.filter((c) => c.psychology.psychologyTag === 'bull_trap' || c.psychology.psychologyTag === 'bear_trap');
  const last = recent[recent.length - 1];
  const control = avgCloseScore >= 60 ? 'Buyers dominating recent closes' : avgCloseScore <= 40 ? 'Sellers dominating recent closes' : 'Balanced buyer/seller tug-of-war';
  const trapNote = traps.length > 0 ? ` Recent trap detected (${traps.map((t) => t.psychology.psychologyTag).join(', ')}).` : '';
  return `${control} (avg close score ${avgCloseScore}/100, velocity ${avgVelocity}x). Latest: ${last.psychology.narrative}${trapNote}`;
}
