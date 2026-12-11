export function evaluate(candles, params, ta) {
  const closes = ta.src(candles, 'close');
  const fast = Number(params.fastLength ?? 12);
  const slow = Number(params.slowLength ?? 26);
  const sig = Number(params.signalLength ?? 9);
  const { macdLine, signalLine, histogram } = ta.macd(closes, fast, slow, sig);

  return {
    series: [
      {
        id: 'macd_hist',
        name: 'Histogram',
        seriesType: 'histogram',
        color: '#10b981',
        data: candles.map((c, i) => ({
          time: c.time,
          value: histogram[i],
          color: (histogram[i] ?? 0) >= 0 ? 'rgba(16, 185, 129, 0.65)' : 'rgba(239, 68, 68, 0.65)',
        })),
      },
      {
        id: 'macd_line',
        name: 'MACD',
        seriesType: 'line',
        color: '#00f0ff',
        lineWidth: 2,
        data: candles.map((c, i) => ({ time: c.time, value: macdLine[i] })),
      },
      {
        id: 'macd_signal',
        name: 'Signal',
        seriesType: 'line',
        color: '#f59e0b',
        lineWidth: 1,
        data: candles.map((c, i) => ({ time: c.time, value: signalLine[i] })),
      },
    ],
    referenceLines: [{ price: 0, color: 'rgba(148, 163, 184, 0.4)', label: '0', style: 'dotted' }],
    signals: [],
  };
}
