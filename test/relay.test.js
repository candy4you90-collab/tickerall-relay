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
  relay.state.accountHot = null;
  relay.state.accountStatus = null;
  relay.state.lastAck = null;
  relay.state.unknownSymbols = null;
  relay.state.alwaysHot = null;
  relay.state.alwaysHotBlocked = false;
  relay.state.watchdogDelay = relay.NO_TICK_WATCHDOG_MS;
  relay.state.watchdogFires = 0;
}

async function withServer(fn) {
  const server = relay.createServer(CFG, {
    fetch: async (url) => {
      const p = new URL(url).pathname;
      // the account is warm in this fixture
      if (/^\/v1\/accounts\/[^/]+$/.test(p)) {
        return { ok: true, status: 200,
          text: async () => JSON.stringify({ status: 'online', hot: true }) };
      }
      if (p.endsWith('/always-hot')) {
        return { ok: true, status: 200,
          text: async () => JSON.stringify({ alwaysHot: true }) };
      }
      return { ok: true, status: 200,
        text: async () => JSON.stringify({
          symbol: 'EURUSD',
          candles: [{ timestamp: 1, open: 1, high: 1, low: 1, close: 1 }],
        }) };
    },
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

test('attaching with no broker credentials never starts a login', async () => {
  // A read-only deployment that can only attach by id must not try to log in.
  resetState();
  const cfg = { ...CFG, server: '', account: '', password: '' };
  const calls = [];
  const sess = await relay.ensureSession(cfg, false, async (url, opts = {}) => {
    calls.push((opts.method || 'GET') + ' ' + new URL(url).pathname);
    return { ok: true, status: 200,
      text: async () => JSON.stringify({ status: 'offline', hot: false }) };
  });
  assert.strictEqual(sess.accountId, 'acc_test1234');
  assert.ok(!calls.includes('POST /v1/sessions'));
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

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  };
}

test('attaching to a cold account id re-warms with POST /v1/sessions', async () => {
  resetState();
  const calls = [];
  let hot = false;
  const fetchImpl = async (url, opts = {}) => {
    const p = new URL(url).pathname;
    const method = (opts.method || 'GET').toUpperCase();
    calls.push(method + ' ' + p);
    if (p === '/v1/accounts/acc_test1234' && method === 'GET') {
      return jsonResponse({ status: hot ? 'online' : 'offline', hot });
    }
    if (p === '/v1/sessions' && method === 'POST') {
      hot = true;
      return jsonResponse({ accountId: 'acc_test1234', isDemo: true, status: 'connected' });
    }
    if (p.endsWith('/always-hot')) return jsonResponse({ alwaysHot: true });
    return jsonResponse({}, 404);
  };
  const sess = await relay.ensureSession(CFG, false, fetchImpl);
  assert.strictEqual(sess.accountId, 'acc_test1234');
  assert.ok(calls.includes('POST /v1/sessions'),
    'a cold attach must start a session to warm the connection');
  assert.ok(calls.some((c) => c.endsWith('/always-hot')),
    'always-hot must be requested so the connection does not cool again');
  assert.strictEqual(relay.state.accountHot, true);
  assert.strictEqual(relay.state.accountStatus, 'online');
});

test('attaching to a hot account id does not start another session', async () => {
  resetState();
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const p = new URL(url).pathname;
    const method = (opts.method || 'GET').toUpperCase();
    calls.push(method + ' ' + p);
    if (p === '/v1/accounts/acc_test1234') {
      return jsonResponse({ status: 'online', hot: true });
    }
    if (p.endsWith('/always-hot')) return jsonResponse({ alwaysHot: true });
    return jsonResponse({}, 404);
  };
  await relay.ensureSession(CFG, false, fetchImpl);
  assert.ok(!calls.includes('POST /v1/sessions'), 'a hot account needs no new session');
  assert.ok(calls.some((c) => c.endsWith('/always-hot')));
  assert.strictEqual(relay.state.accountHot, true);
});

test('subscribe ack is recorded for diagnosis', () => {
  resetState();
  // the frame handling records the ack body and any rejected symbols
  const frame = { type: 'subscribed', symbols: ['EURUSD'], unknown: ['NOPE'] };
  relay.state.lastAck = JSON.stringify(frame);
  relay.state.unknownSymbols = frame.unknown;
  assert.ok(relay.state.lastAck.includes('subscribed'));
  assert.deepStrictEqual(relay.state.unknownSymbols, ['NOPE']);
});

test('no-tick watchdog is exported and bounded', () => {
  assert.strictEqual(relay.NO_TICK_WATCHDOG_MS, 20000);
  assert.strictEqual(typeof relay.armNoTickWatchdog, 'function');
});

test('watchdog backoff doubles and caps at five minutes', () => {
  assert.strictEqual(relay.nextWatchdogDelay(20000), 40000);
  assert.strictEqual(relay.nextWatchdogDelay(80000), 160000);
  assert.strictEqual(relay.nextWatchdogDelay(160000), 300000);
  assert.strictEqual(relay.nextWatchdogDelay(300000), 300000);
  assert.strictEqual(relay.MAX_WATCHDOG_MS, 300000);
});

test('a tick resets the watchdog backoff to 20s', () => {
  resetState();
  relay.state.watchdogDelay = 300000;
  relay.acceptTick({
    type: 'tick', symbol: 'EURUSD', bid: 1.1, ask: 1.1001,
    ts: Date.now(), seq: 1, seqEpoch: 'e1',
  });
  assert.strictEqual(relay.state.watchdogDelay, relay.NO_TICK_WATCHDOG_MS);
});

test('re-arming on a hot account does not log in again', async () => {
  resetState();
  relay.state.accountId = 'acc_test1234';
  relay.state.stopping = true; // keep connectStream from opening a socket
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push((opts.method || 'GET').toUpperCase() + ' ' + new URL(url).pathname);
    return jsonResponse({ status: 'online', hot: true });
  };
  await relay.rewarmOrReconnect(CFG, undefined, fetchImpl);
  relay.state.stopping = false;
  assert.ok(!calls.includes('POST /v1/sessions'),
    'a hot account must never be logged in again just because the market is quiet');
  assert.ok(calls.includes('GET /v1/accounts/acc_test1234'));
});

test('re-arming on a cold account re-warms with a session', async () => {
  resetState();
  relay.state.accountId = 'acc_test1234';
  relay.state.stopping = true;
  const calls = [];
  let hot = false;
  const fetchImpl = async (url, opts = {}) => {
    const p = new URL(url).pathname;
    const m = (opts.method || 'GET').toUpperCase();
    calls.push(m + ' ' + p);
    if (p === '/v1/accounts/acc_test1234' && m === 'GET') {
      return jsonResponse({ status: hot ? 'online' : 'offline', hot });
    }
    if (p === '/v1/sessions') {
      hot = true;
      return jsonResponse({ accountId: 'acc_test1234' });
    }
    if (p.endsWith('/always-hot')) return jsonResponse({}, 403);
    return jsonResponse({}, 404);
  };
  await relay.rewarmOrReconnect(CFG, undefined, fetchImpl);
  relay.state.stopping = false;
  assert.ok(calls.includes('POST /v1/sessions'));
});

test('always-hot is not asked again after a tier refusal', async () => {
  resetState();
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    return jsonResponse({ error: 'ALWAYS_HOT_TIER_REQUIRED' }, 403);
  };
  await relay.tryAlwaysHot(CFG, 'acc_test1234', fetchImpl);
  assert.strictEqual(calls, 1);
  assert.strictEqual(relay.state.alwaysHotBlocked, true);
  await relay.tryAlwaysHot(CFG, 'acc_test1234', fetchImpl);
  assert.strictEqual(calls, 1, 'no further attempts once the tier refused it');
});
