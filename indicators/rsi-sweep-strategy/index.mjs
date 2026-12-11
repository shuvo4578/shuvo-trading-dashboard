export function evaluate(candles, params, ta) {
  const closes = ta.src(candles, 'close');
  const length = Number(params.length ?? 14);
  const ob = Number(params.overbought ?? 70);
  const os = Number(params.oversold ?? 30);
  const rsiVals = ta.rsi(closes, length);
  const buyCross = ta.crossoverValue(rsiVals, os);
  const sellCross = ta.crossunderValue(rsiVals, ob);

  const signals = [];
  for (let i = 0; i < candles.length; i++) {
    if (buyCross[i]) {
      signals.push({
        time: candles[i].time,
        direction: 'BUY',
        price: candles[i].close,
        label: 'RSI BUY',
        reason: 'RSI reclaimed above ' + os,
      });
    } else if (sellCross[i]) {
      signals.push({
        time: candles[i].time,
        direction: 'SELL',
        price: candles[i].close,
        label: 'RSI SELL',
        reason: 'RSI rejected below ' + ob,
      });
    }
  }

  return {
    series: [
      {
        id: 'rsi_strat',
        name: 'RSI(' + length + ')',
        seriesType: 'line',
        color: '#2dd4bf',
        lineWidth: 2,
        data: candles.map((c, i) => ({ time: c.time, value: rsiVals[i] })),
      },
    ],
    referenceLines: [
      { price: ob, color: 'rgba(239, 68, 68, 0.55)', label: 'OB ' + ob, style: 'dashed' },
      { price: os, color: 'rgba(16, 185, 129, 0.55)', label: 'OS ' + os, style: 'dashed' },
    ],
    signals,
  };
}
