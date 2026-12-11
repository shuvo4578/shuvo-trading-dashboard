export function register(ctx) {
  ctx.register_tool(
    {
      name: 'get_plugin_audit_count',
      description: 'Returns count of trade open/close audit events logged by this plugin.',
      parameters: { type: 'object', properties: {} },
    },
    async () => {
      const raw = ctx.readData('events.jsonl') || '';
      const lines = raw.split('\n').filter(Boolean);
      return { eventCount: lines.length, latest: lines.slice(-3) };
    }
  );

  ctx.register_hook('on_trade_open', async (payload) => {
    const prev = ctx.readData('events.jsonl') || '';
    ctx.writeData('events.jsonl', prev + JSON.stringify({ event: 'open', pair: payload.pair, ts: new Date().toISOString() }) + '\n');
  });

  ctx.register_hook('on_trade_close', async (payload) => {
    const prev = ctx.readData('events.jsonl') || '';
    ctx.writeData('events.jsonl', prev + JSON.stringify({ event: 'close', pair: payload.pair, pnl: payload.realizedPnl, ts: new Date().toISOString() }) + '\n');
  });
}
