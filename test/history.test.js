'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const relay = require('../server.js');

const CFG = {
  key: 'cf_api_test', accountId: 'acc_test1234', broker: 'mt5',
  server: 'MetaQuotes-Demo', account: '123', password: 'pw',
  symbols: ['EURUSD'], relaySecret: 's3cret', port: 0,
  historyMaxBars: 100000, historySeedHours: 168,
};
function tmpCfg(extra = {}) {
  return { ...CFG, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'relay-hist-')), ...extra };
}
function tick(symbol, bid, ts) {
  return { symbol, bid, ask: bid + 0.0002, spread: 0.0002, timestamp: ts, seq: null, staleFrame: false, receivedAt: ts };
}
const T0 = Date.UTC(2026, 0, 5, 10, 0, 0); // Monday 10:00 UTC

test('ticks build M1 bars and aggregates close on bucket roll', () => {
  relay.initHistory(tmpCfg());
  // minute 10:00: o=1.10 h=1.12 l=1.09 c=1.11 ; 10:01 closes it
  relay.ingestTickHistory(tick('EURUSD', 1.10, T0 + 1000));
  relay.ingestTickHistory(tick('EURUSD', 1.12, T0 + 20000));
  relay.ingestTickHistory(tick('EURUSD', 1.09, T0 + 40000));
  relay.ingestTickHistory(tick('EURUSD', 1.11, T0 + 59000));
  assert.strictEqual(relay.readHistoryBars('EURUSD', 'M1').length, 0); // forming
  relay.ingestTickHistory(tick('EURUSD', 1.13, T0 + 61000));
  const m1 = relay.readHistoryBars('EURUSD', 'M1');
  assert.strictEqual(m1.length, 1);
  assert.deepStrictEqual(m1[0], { t: T0, o: 1.10, h: 1.12, l: 1.09, c: 1.11, v: 4 });
  // M5 still forming (same bucket), closes at 10:05
  relay.ingestTickHistory(tick('EURUSD', 1.14, T0 + 5 * 60000 + 1000));
  const m5 = relay.readHistoryBars('EURUSD', 'M5');
  assert.strictEqual(m5.length, 1);
  assert.strictEqual(m5[0].t, T0);
  assert.strictEqual(m5[0].o, 1.10);
  assert.strictEqual(m5[0].h, 1.13);
  assert.strictEqual(m5[0].c, 1.13);
  // late tick in a closed bucket is ignored
  relay.ingestTickHistory(tick('EURUSD', 9.99, T0 + 30000));
  assert.strictEqual(relay.readHistoryBars('EURUSD', 'M1')[0].h, 1.12);
});

test('persistence round-trip across re-init, dedupe on append', () => {
  const cfg = tmpCfg();
  relay.initHistory(cfg);
  relay.appendHistoryBar('EURUSD', 'M1', { t: T0, o: 1, h: 2, l: 0.5, c: 1.5, v: 3 });
  assert.strictEqual(
    relay.appendHistoryBar('EURUSD', 'M1', { t: T0, o: 9, h: 9, l: 9, c: 9, v: 1 }),
    false); // duplicate t skipped
  relay.initHistory(cfg); // simulate restart
  const bars = relay.readHistoryBars('EURUSD', 'M1');
  assert.strictEqual(bars.length, 1);
  assert.strictEqual(bars[0].c, 1.5);
  const health = relay.historyHealth();
  assert.strictEqual(health.persistent, true);
  assert.strictEqual(health.counts.EURUSD.M1, 1);
  assert.strictEqual(JSON.stringify(health).includes('acc_test1234'), false);
});

test('unwritable DATA_DIR degrades to in-memory, never throws', () => {
  const blocker = path.join(os.tmpdir(), 'relay-hist-blocker-' + Date.now());
  fs.writeFileSync(blocker, 'x');
  const cfg = tmpCfg({ dataDir: path.join(blocker, 'data') });
  const errs = [];
  const origError = console.error;
  console.error = (...a) => errs.push(a.join(' '));
  try { relay.initHistory(cfg); } finally { console.error = origError; }
  assert.strictEqual(relay.state.history.writable, false);
  // Loud fallback: WARNING on console.error at startup, repeated in health.
  assert.ok(errs.some((e) => e.includes('WARNING') &&
    e.includes('IN-MEMORY ONLY')), 'expected loud WARNING, got: ' + errs);
  assert.ok(relay.historyHealth().error.includes('WARNING'));
  assert.ok(relay.historyHealth().error.includes('IN-MEMORY ONLY'));
  relay.ingestTickHistory(tick('EURUSD', 1.10, T0));
  relay.ingestTickHistory(tick('EURUSD', 1.11, T0 + 61000));
  assert.strictEqual(relay.readHistoryBars('EURUSD', 'M1').length, 1);
  assert.strictEqual(relay.historyHealth().persistent, false);
});

test('retention cap trims oldest bars', () => {
  const cfg = tmpCfg({ historyMaxBars: 1000 });
  relay.initHistory(cfg);
  const bars = Array.from({ length: 1500 }, (_, i) =>
    ({ t: T0 + i * 60000, o: 1, h: 1, l: 1, c: 1, v: 1 }));
  relay.mergeHistoryBars('EURUSD', 'M1', bars);
  const kept = relay.readHistoryBars('EURUSD', 'M1');
  assert.strictEqual(kept.length, 1000);
  assert.strictEqual(kept[0].t, T0 + 500 * 60000);
});

test('seed merges upstream M1, derives aggregates, fills older gap', async () => {
  const cfg = tmpCfg();
  relay.initHistory(cfg);
  relay.state.accountId = 'acc_test1234';
  relay.state.sessionInflight = null;
  const rows = Array.from({ length: 10 }, (_, i) => ({
    timestamp: T0 + i * 60000, open: 1 + i / 100, high: 1.02 + i / 100,
    low: 0.99 + i / 100, close: 1.01 + i / 100, volume: 5,
  }));
  const fetchImpl = async (url) => {
    const p = new URL(url).pathname;
    if (/^\/v1\/accounts\/[^/]+$/.test(p)) {
      return { ok: true, status: 200,
        text: async () => JSON.stringify({ status: 'online', hot: true }) };
    }
    if (p.endsWith('/always-hot')) {
      return { ok: true, status: 200, text: async () => '{}' };
    }
    if (p.endsWith('/candles')) {
      return { ok: true, status: 200,
        text: async () => JSON.stringify({ symbol: 'EURUSD', candles: rows }) };
    }
    throw new Error('unexpected ' + p);
  };
  const { seeded } = await relay.seedHistory(cfg, fetchImpl);
  assert.strictEqual(seeded, 10);
  assert.strictEqual(relay.readHistoryBars('EURUSD', 'M1').length, 10);
  assert.strictEqual(relay.readHistoryBars('EURUSD', 'M5').length, 2);
  // re-seed is a no-op (dedupe)
  await relay.seedHistory(cfg, fetchImpl);
  assert.strictEqual(relay.readHistoryBars('EURUSD', 'M1').length, 10);
});

test('/history requires secret and returns coverage', async () => {
  const cfg = tmpCfg();
  relay.initHistory(cfg);
  relay.appendHistoryBar('EURUSD', 'M1', { t: T0, o: 1, h: 2, l: 0.5, c: 1.5, v: 3 });
  const server = relay.createServer(cfg);
  await new Promise((r) => server.listen(0, r));
  const base = 'http://127.0.0.1:' + server.address().port;
  try {
    const noSecret = await fetch(base + '/history?symbol=EURUSD&timeframe=M1');
    assert.strictEqual(noSecret.status, 401);
    const ok = await fetch(base + '/history?symbol=EURUSD&timeframe=M1&limit=10',
      { headers: { 'x-relay-secret': 's3cret' } });
    assert.strictEqual(ok.status, 200);
    const body = await ok.json();
    assert.strictEqual(body.candles.length, 1);
    assert.deepStrictEqual(body.coverage,
      { from: T0, to: T0, count: 1, returned: 1 });
    assert.strictEqual(body.bucketTimezone, 'UTC');
    assert.strictEqual(body.note,
      'H4/D1 buckets are UTC, not broker server time; ' +
      'do not mix with broker daily bars without alignment.');
    const bad = await fetch(base + '/history?symbol=EURUSD&timeframe=M3',
      { headers: { 'x-relay-secret': 's3cret' } });
    assert.strictEqual(bad.status, 400);
    const health = await (await fetch(base + '/health')).json();
    assert.strictEqual(health.history.counts.EURUSD.M1, 1);
    assert.strictEqual(JSON.stringify(health).includes('acc_test1234'), false);
  } finally {
    server.close();
  }
});
