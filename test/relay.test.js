'use strict';
const test = require('node:test');
const assert = require('node:assert');
const relay = require('../server.js');

const CFG = {
  key: 'cf_api_test', accountId: 'acc_test1234', broker: 'mt5',
  server: 'MetaQuotes-Demo', account: '123', password: 'pw',
  symbols: ['EURUSD', 'XAUUSD'], relaySecret: 's3cret', port: 0,
};

function resetState() {
  relay.state.ticks.clear();
  relay.state.seqRuns.clear();
  relay.state.candleCache.clear();
  relay.state.accountId = null;
  relay.state.sessionInflight = null;
  relay.state.stopping = false;
}

async function withServer(fn) {
  const server = relay.createServer(CFG, {
    fetch: async () => ({
      ok: true, status: 200,
      text: async () => JSON.stringify({
        symbol: 'EURUSD', candles: [{ timestamp: 1, open: 1, high: 1, low: 1, close: 1 }],
      }),
    }),
  });
  await new Promise((r) => server.listen(0, r));
  const base = 'http://127.0.0.1:' + server.address().port;
  try { await fn(base); } finally { server.close(); }
}

test('config defaults include core symbols', () => {
  const c = relay.config({});
  assert.ok(c.symbols.includes('EURUSD'));
  assert.ok(c.symbols.includes('XAUUSD'));
  assert.strictEqual(c.broker, 'mt5');
});

test('secret check is timing-safe shaped and fail-closed', () => {
  assert.strictEqual(
    relay.secretOk({ headers: { 'x-relay-secret': 's3cret' } }, CFG), true);
  assert.strictEqual(
    relay.secretOk({ headers: { 'x-relay-secret': 'wrong' } }, CFG), false);
  assert.strictEqual(
    relay.secretOk({ headers: {} }, { ...CFG, relaySecret: '' }), false);
});

test('tick accept, dedupe by seq, quote age', () => {
  resetState();
  const now = Date.now();
  const t1 = relay.acceptTick({
    type: 'tick', symbol: 'EURUSD', bid: 1.0686, ask: 1.06863,
    ts: now - 5000, seq: 10, seqEpoch: 'e1',
  });
  assert.ok(t1);
  assert.strictEqual(
    relay.acceptTick({
      type: 'tick', symbol: 'EURUSD', bid: 1.07, ask: 1.07003,
      ts: now, seq: 10, seqEpoch: 'e1',
    }), null, 'duplicate seq rejected');
  const view = relay.quoteView(relay.state.ticks.get('EURUSD'), now);
  assert.strictEqual(view.ageSec, 5);
  assert.strictEqual(view.status, 'REAL-TIME');
  assert.ok(Math.abs(view.spread - 0.00003) < 1e-9);
  const stale = relay.quoteView(relay.state.ticks.get('EURUSD'), now + 60000);
  assert.strictEqual(stale.status, 'STALE');
});

test('health is open, price endpoints require secret', async () => {
  resetState();
  relay.acceptTick({
    type: 'tick', symbol: 'EURUSD', bid: 1.0686, ask: 1.06863,
    ts: Date.now(), seq: 1, seqEpoch: 'e1',
  });
  await withServer(async (base) => {
    const health = await (await fetch(base + '/health')).json();
    assert.strictEqual(health.ok, true);
    assert.strictEqual(health.configured.key, true);

    const denied = await fetch(base + '/quote?symbol=EURUSD');
    assert.strictEqual(denied.status, 401);

    const ok = await fetch(base + '/quote?symbol=EURUSD', {
      headers: { 'x-relay-secret': 's3cret' },
    });
    assert.strictEqual(ok.status, 200);
    const q = await ok.json();
    assert.strictEqual(q.bid, 1.0686);
    assert.strictEqual(q.provider, 'TickerAll (MT5 broker)');

    const batch = await (await fetch(
      base + '/quotes?symbols=EURUSD,XAUUSD',
      { headers: { 'x-relay-secret': 's3cret' } }
    )).json();
    assert.ok(batch.quotes.EURUSD);
    assert.deepStrictEqual(batch.missing, ['XAUUSD']);

    const candles = await (await fetch(
      base + '/candles?symbol=EURUSD&timeframe=H1&hours=24',
      { headers: { 'x-relay-secret': 's3cret' } }
    )).json();
    assert.strictEqual(candles.candles.length, 1);
  });
});

test('session attaches to account id without login POST', async () => {
  resetState();
  let posts = 0;
  const sess = await relay.ensureSession(CFG, false, async () => {
    posts++;
    throw new Error('should not be called');
  });
  assert.strictEqual(sess.accountId, 'acc_test1234');
  assert.strictEqual(posts, 0);
});

test('409 NOT_HOT re-posts session and retries once', async () => {
  resetState();
  const cfg = { ...CFG, accountId: '' };
  relay.state.accountId = 'acc_old';
  let sessionPosts = 0;
  const fetchImpl = async (url) => {
    if (String(url).endsWith('/v1/sessions')) {
      sessionPosts++;
      return { ok: true, status: 200,
        text: async () => JSON.stringify({ accountId: 'acc_new', isDemo: true }) };
    }
    if (String(url).includes('/v1/accounts/acc_old/')) {
      return { ok: false, status: 409,
        text: async () => JSON.stringify({
          error: 'BROKER_ACCOUNT_NOT_HOT', message: 'cooled' }) };
    }
    if (String(url).includes('/v1/accounts/acc_new') &&
        !String(url).includes('always-hot')) {
      return { ok: true, status: 200,
        text: async () => JSON.stringify({ status: 'connected', candles: [] }) };
    }
    return { ok: true, status: 200, text: async () => '{}' };
  };
  const d = await relay.taFetch(
    cfg, '/v1/accounts/acc_old/candles?symbol=EURUSD', {}, false, fetchImpl);
  assert.strictEqual(sessionPosts, 1);
  assert.deepStrictEqual(d.candles, []);
});

test('backoff grows and caps', () => {
  assert.ok(relay.backoffMs(0) < relay.backoffMs(3));
  assert.ok(relay.backoffMs(20) <= 30500);
});
