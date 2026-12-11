export function evaluate(candles, params, ta) {
  const closes = ta.src(candles, 'close');
  const fastLen = Number(params.fastLength ?? 9);
  const slowLen = Number(params.slowLength ?? 21);
  const fast = ta.ema(closes, fastLen);
  const slow = ta.ema(closes, slowLen);
  const longCond = ta.crossover(fast, slow);
  const shortCond = ta.crossunder(fast, slow);

  const signals = [];
  for (let i = 0; i < candles.length; i++) {
    if (longCond[i]) {
      signals.push({
        time: candles[i].time,
        direction: 'BUY',
        price: candles[i].close,
        label: 'EMA BUY',
        reason: 'EMA ' + fastLen + ' crossed above EMA ' + slowLen,
      });
    } else if (shortCond[i]) {
      signals.push({
        time: candles[i].time,
        direction: 'SELL',
        price: candles[i].close,
        label: 'EMA SELL',
        reason: 'EMA ' + fastLen + ' crossed below EMA ' + slowLen,
      });
    }
  }

  return {
    series: [
      {
        id: 'strat_fast',
        name: 'Fast EMA ' + fastLen,
        seriesType: 'line',
        color: '#22d3ee',
        lineWidth: 2,
        data: candles.map((c, i) => ({ time: c.time, value: fast[i] })),
      },
      {
        id: 'strat_slow',
        name: 'Slow EMA ' + slowLen,
        seriesType: 'line',
        color: '#f43f5e',
        lineWidth: 2,
        data: candles.map((c, i) => ({ time: c.time, value: slow[i] })),
      },
    ],
    signals,
  };
}
