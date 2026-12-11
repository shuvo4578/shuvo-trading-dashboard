export function register(ctx) {
  function getKillzoneInfo() {
    const hourUtc = new Date().getUTCHours();
    if (hourUtc >= 7 && hourUtc < 10) return { session: 'London Open Killzone', liquidity: 'high' };
    if (hourUtc >= 12 && hourUtc < 16) return { session: 'New York Killzone', liquidity: 'peak' };
    if (hourUtc >= 0 && hourUtc < 4) return { session: 'Asian Range', liquidity: 'accumulation' };
    return { session: 'Off-Killzone Transition', liquidity: 'moderate' };
  }

  ctx.register_tool(
    {
      name: 'get_current_killzone',
      description: 'Returns the current UTC institutional trading session killzone and liquidity context.',
      parameters: { type: 'object', properties: {} },
    },
    async () => getKillzoneInfo()
  );

  ctx.register_hook('transform_context', async () => {
    return { killzone: getKillzoneInfo() };
  });

  ctx.register_hook('chart_overlay', async (payload) => {
    const mid = Number(payload.lastClose || 0);
    if (!mid) return [];
    const kz = getKillzoneInfo();
    return [
      {
        id: 'kz_overlay_' + payload.pair,
        plugin: ctx.pluginSlug,
        pair: payload.pair,
        kind: 'zone_label',
        price: mid,
        label: kz.session,
        color: '#38BDF8',
      },
    ];
  });
}
