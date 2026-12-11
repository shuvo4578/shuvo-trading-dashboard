export function evaluate(candles, params, ta) {
  const closes = ta.src(candles, 'close');
  const length = Number(params.length ?? 20);
  const mult = Number(params.mult ?? 2);
  const bandColor = String(params.color || '#a855f7');
  const { basis, upper, lower } = ta.bb(closes, length, mult);

  return {
    series: [
      {
        id: 'bb_upper',
        name: 'BB Upper',
        seriesType: 'line',
        color: bandColor,
        lineWidth: 1,
        data: candles.map((c, i) => ({ time: c.time, value: upper[i] })),
      },
      {
        id: 'bb_basis',
        name: 'BB Basis',
        seriesType: 'line',
        color: '#94a3b8',
        lineWidth: 1,
        lineStyle: 'dashed',
        data: candles.map((c, i) => ({ time: c.time, value: basis[i] })),
      },
      {
        id: 'bb_lower',
        name: 'BB Lower',
        seriesType: 'line',
        color: bandColor,
        lineWidth: 1,
        data: candles.map((c, i) => ({ time: c.time, value: lower[i] })),
      },
    ],
    signals: [],
  };
}
