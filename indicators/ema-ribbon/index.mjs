export function evaluate(candles, params, ta) {
  const closes = ta.src(candles, 'close');
  const fastLen = Number(params.fastLength ?? 20);
  const slowLen = Number(params.slowLength ?? 50);
  const fast = ta.ema(closes, fastLen);
  const slow = ta.ema(closes, slowLen);

  return {
    series: [
      {
        id: 'ema_fast',
        name: 'EMA ' + fastLen,
        seriesType: 'line',
        color: String(params.fastColor || '#38bdf8'),
        lineWidth: 2,
        data: candles.map((c, i) => ({ time: c.time, value: fast[i] })),
      },
      {
        id: 'ema_slow',
        name: 'EMA ' + slowLen,
        seriesType: 'line',
        color: String(params.slowColor || '#f59e0b'),
        lineWidth: 2,
        data: candles.map((c, i) => ({ time: c.time, value: slow[i] })),
      },
    ],
    signals: [],
  };
}
