export function evaluate(candles, params, ta) {
  const closes = ta.src(candles, 'close');
  const length = Number(params.length ?? 14);
  const ob = Number(params.overbought ?? 70);
  const os = Number(params.oversold ?? 30);
  const values = ta.rsi(closes, length);

  return {
    series: [
      {
        id: 'rsi_line',
        name: 'RSI(' + length + ')',
        seriesType: 'line',
        color: String(params.color || '#c084fc'),
        lineWidth: 2,
        data: candles.map((c, i) => ({ time: c.time, value: values[i] })),
      },
    ],
    referenceLines: [
      { price: ob, color: 'rgba(239, 68, 68, 0.55)', label: 'OB ' + ob, style: 'dashed' },
      { price: os, color: 'rgba(16, 185, 129, 0.55)', label: 'OS ' + os, style: 'dashed' },
    ],
    signals: [],
  };
}
