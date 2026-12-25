'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  createWatcher, watcherConfig, formatAlert, scrubWatcher, parseTf,
} = require('../watcher.js');
const relay = require('../server.js');

const NOW = Date.UTC(2026, 0, 5, 14, 0, 0); // Monday 14:00 UTC, FX open
const TOKEN = '123456:TESTtokenSECRET';
const CHAT = '987654321';

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'relay-watch-'));
}
function env(extra = {}) {
  return {
    TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: CHAT,
    DATA_DIR: tmpDir(), WATCH_SYMBOLS: 'EURUSD', WATCH_TFS: '1H',
    ...extra,
  };
}
function bars(tfMs, count = 200, endT = NOW - tfMs) {
  const out = [];
  for (let i = count - 1; i >= 0; i--) {
    const t = endT - i * tfMs;
    out.push({ t, o: 1.10, h: 1.11, l: 1.09, c: 1.105, v: 10 });
  }
  return out;
}
function signalResult(extra = {}) {
  return {
    score: 82, price: 1.105, atr: 0.002, bias: 1,
    present: ['Valid Elliott structure', 'BOS', 'Fibonacci confluence'],
    signal: {
      direction: 'BUY', entry: 1.105, sl: 1.095,
      tp: [1.115, 1.125, 1.135], rr: 2.0,
    },
    ...extra,
  };
}
function mockEngine(result) {
  return {
    analyze: () => result,
    sessionInfo: () => ({ fxOpen: true, warnings: [] }),
    scalpingGates: () => ({ gates: [], atrFloorPct: 0.012 }),
  };
}
function freshTick(ageSec = 5) {
  return {
    symbol: 'EURUSD', bid: 1.1050, ask: 1.1052, spread: 0.0002,
    timestamp: NOW - ageSec * 1000, receivedAt: NOW,
  };
}
function makeWatcher({ cfgEnv, engine, tick, barMap, sent }) {
  const cfg = watcherConfig(cfgEnv || env(), ['EURUSD', 'BTCUSD']);
  return createWatcher(cfg, {
    engine: engine || mockEngine(signalResult()),
    getBars: (symbol, tf) => (barMap && barMap[tf]) || bars(3600000),
    getTick: () => (tick === undefined ? freshTick() : tick),
    fetchImpl: async (url, opts) => {
      sent.push({ url, body: JSON.parse(opts.body) });
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
    log: () => {}, logError: () => {},
  });
}

test('disabled cleanly without Telegram env', async () => {
  const cfg = watcherConfig({ DATA_DIR: tmpDir() }, ['EURUSD']);
  assert.strictEqual(cfg.enabled, false);
  assert.match(cfg.reason, /TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID/);
  const w = createWatcher(cfg, { engine: mockEngine(signalResult()) });
  assert.strictEqual(w.health().enabled, false);
  assert.strictEqual(w.health().reason, cfg.reason);
  assert.match(w.health().engineHash, /^[0-9a-f]{12}$/);
  assert.strictEqual((await w.runOnce(NOW)).ran, false);
  const partial = watcherConfig({ TELEGRAM_BOT_TOKEN: TOKEN }, []);
  assert.strictEqual(partial.reason, 'TELEGRAM_CHAT_ID not set');
});

test('defaults: 17 relay symbols, 1H/4H, 300s, 70/65 thresholds', () => {
  const cfg = watcherConfig(
    { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: CHAT },
    ['EURUSD', 'GBPUSD', 'BTCUSD', 'ETHUSD']);
  assert.strictEqual(cfg.enabled, true);
  assert.deepStrictEqual(cfg.symbols, ['EURUSD', 'GBPUSD']); // no crypto
  assert.deepStrictEqual(cfg.timeframes, ['1H', '4H']);
  assert.strictEqual(cfg.intervalSec, 300);
  assert.strictEqual(cfg.minScoreMain, 70);
  assert.strictEqual(cfg.minScoreScalping, 65);
  assert.strictEqual(parseTf('H4'), '4H');
  assert.strictEqual(parseTf('5m'), '5m');
  assert.strictEqual(parseTf('bogus'), null);
});

test('alert sent once, deduped per bar, cooldown across bars', async () => {
  const sent = [];
  const e = env();
  const w = makeWatcher({ cfgEnv: e, sent });
  const r1 = await w.runOnce(NOW);
  assert.strictEqual(r1.alerted, 1);
  assert.strictEqual(sent.length, 1);
  assert.match(sent[0].url, /api\.telegram\.org\/bot/);
  assert.strictEqual(sent[0].body.chat_id, CHAT);
  assert.match(sent[0].body.text, /EURUSD 1H BUY · score 82/);
  assert.match(sent[0].body.text, /Entry 1\.10500 · SL 1\.09500/);
  assert.match(sent[0].body.text, /R:R 1:2\.00/);
  assert.match(sent[0].body.text, /Not financial advice/);
  // Same bar again: no re-alert.
  assert.strictEqual((await w.runOnce(NOW + 300000)).alerted, 0);
  assert.strictEqual(sent.length, 1);
  // New bar inside cooldown (240m default): still no re-alert.
  const w2bars = { H1: bars(3600000, 200, NOW) };
  const w2 = makeWatcher({ cfgEnv: e, sent, barMap: w2bars,
    tick: { ...freshTick(), timestamp: NOW + 3600000 } });
  // w2 reloads persisted dedupe from same DATA_DIR.
  const r3 = await w2.runOnce(NOW + 3600000 + 5000);
  assert.strictEqual(r3.alerted, 0);
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(w2.health().alertsSent, 1);
  assert.strictEqual(w2.health().dedupePersistent, true);
});

test('stale tick and closed market block alerts', async () => {
  const sent = [];
  const stale = makeWatcher({ sent, tick: freshTick(3600) });
  const r = await stale.runOnce(NOW);
  assert.strictEqual(r.alerted, 0);
  assert.strictEqual(sent.length, 0);
  const check = await stale.checkOne('EURUSD', '1H', NOW, new Map());
  assert.match(check.reason, /stale tick/);

  const closedEngine = mockEngine(signalResult());
  closedEngine.sessionInfo = () => ({ fxOpen: false, warnings: [] });
  const closed = makeWatcher({ sent, engine: closedEngine });
  const c = await closed.checkOne('EURUSD', '1H', NOW, new Map());
  assert.strictEqual(c.reason, 'market closed');
  assert.strictEqual(sent.length, 0);
});

test('below threshold / few confirmations / no signal: no alert', async () => {
  const sent = [];
  const low = makeWatcher({ sent,
    engine: mockEngine(signalResult({ score: 69 })) });
  assert.match(
    (await low.checkOne('EURUSD', '1H', NOW, new Map())).reason,
    /below threshold 70/);
  const few = makeWatcher({ sent, engine: mockEngine(
    signalResult({ present: ['only one'] })) });
  assert.match(
    (await few.checkOne('EURUSD', '1H', NOW, new Map())).reason,
    /only 1 confirmations/);
  const none = makeWatcher({ sent, engine: mockEngine(
    signalResult({ signal: null, score: 55 })) });
  assert.match(
    (await none.checkOne('EURUSD', '1H', NOW, new Map())).reason,
    /no confirmed setup/);
  assert.strictEqual(sent.length, 0);
});

test('scalping 5m uses 65 threshold and ATR/spread gates', async () => {
  const sent = [];
  const e = env({ WATCH_TFS: '5m' });
  const barMap = { M5: bars(300000) };
  const ok = makeWatcher({ cfgEnv: e, sent, barMap,
    engine: mockEngine(signalResult({ score: 66 })) });
  assert.strictEqual((await ok.runOnce(NOW)).alerted, 1);
  assert.match(sent[0].body.text, /EURUSD 5m BUY · score 66/);

  const gatedEngine = mockEngine(signalResult({ score: 80 }));
  gatedEngine.scalpingGates = () => ({
    gates: ['Volatility below 5M floor'], atrFloorPct: 0.012 });
  const gated = makeWatcher({ cfgEnv: env({ WATCH_TFS: '5m' }),
    sent, barMap, engine: gatedEngine });
  const r = await gated.checkOne('EURUSD', '5m', NOW, new Map());
  assert.match(r.reason, /Volatility below/);
  assert.strictEqual(sent.length, 1);
});

test('telegram failure is scrubbed, counted, never leaks token/chat', async () => {
  const cfg = watcherConfig(env(), ['EURUSD']);
  const w = createWatcher(cfg, {
    engine: mockEngine(signalResult()),
    getBars: () => bars(3600000),
    getTick: () => freshTick(),
    fetchImpl: async () => ({
      ok: false, status: 401,
      json: async () => ({
        ok: false,
        description: 'Unauthorized bot' + TOKEN + ' chat ' + CHAT,
      }),
    }),
    log: () => {}, logError: () => {},
  });
  const r = await w.runOnce(NOW);
  assert.strictEqual(r.errors, 1);
  const health = JSON.stringify(w.health());
  assert.ok(!health.includes(TOKEN), 'token leaked into health');
  assert.ok(!health.includes(CHAT), 'chat id leaked into health');
  assert.match(w.health().lastError, /\[redacted\]/);
  assert.strictEqual(
    scrubWatcher('x ' + TOKEN + ' y ' + CHAT, cfg),
    'x [redacted] y [redacted]');
});

test('health via server shows watcher disabled reason, no secrets', async () => {
  const cfg = relay.config({ DATA_DIR: tmpDir() });
  assert.strictEqual(cfg.watcher.enabled, false);
  relay.state.watcher = null;
  const server = relay.createServer(cfg);
  await new Promise((r) => server.listen(0, r));
  try {
    const res = await fetch(
      'http://127.0.0.1:' + server.address().port + '/health');
    const body = await res.json();
    assert.strictEqual(body.watcher.enabled, false);
    assert.match(body.watcher.engineHash, /^[0-9a-f]{12}$/);
    assert.match(body.watcher.reason, /TELEGRAM_BOT_TOKEN/);
    assert.strictEqual(body.configured.telegram, false);
  } finally {
    server.close();
  }
  // Scrub covers telegram secrets too.
  const cfg2 = relay.config({
    TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: CHAT,
    DATA_DIR: tmpDir(),
  });
  const scrubbed = relay.scrub('leak ' + TOKEN + ' ' + CHAT, cfg2);
  assert.ok(!scrubbed.includes(TOKEN) && !scrubbed.includes(CHAT));
});

test('bundled engine loads and analyzes closed bars', () => {
  const engine = require('../engine.js');
  assert.strictEqual(typeof engine.analyze, 'function');
  const r = engine.analyze(bars(3600000, 300), {
    minScore: 70, tfMs: 3600000, now: NOW, symbol: 'EURUSD',
  });
  assert.ok(isFinite(r.score));
  assert.strictEqual(r.closedCandlesOnly, true);
});

test('formatAlert carries levels, score, disclaimer', () => {
  const text = formatAlert({
    symbol: 'XAUUSD', tf: '4H', now: NOW,
    result: signalResult({
      score: 91,
      signal: { direction: 'SELL', entry: 2650.5, sl: 2670,
        tp: [2630, 2610], rr: 2.05 },
    }),
  });
  assert.match(text, /XAUUSD 4H SELL · score 91/);
  assert.match(text, /Entry 2650\.50 · SL 2670\.00 · TP 2630\.00 \/ 2610\.00/);
  assert.match(text, /UNVERIFIED/);
  assert.match(text, /Not financial advice\. No order placed\./);
});

/* ---------------- POST /test-alert ---------------- */
const RELAY_SECRET = 'test-relay-secret';

function testAlertSetup({ telegramFetch, envExtra = {}, now = NOW } = {}) {
  const cfg = relay.config({
    RELAY_SECRET,
    TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: CHAT,
    DATA_DIR: tmpDir(), WATCH_SYMBOLS: 'EURUSD,GBPUSD',
    WATCH_TFS: '1H,4H',
    ...envExtra,
  });
  const sent = [];
  const watcher = createWatcher(cfg.watcher, {
    engine: mockEngine(signalResult()),
    getBars: () => bars(3600000),
    getTick: () => freshTick(),
    fetchImpl: telegramFetch || (async (url, opts) => {
      sent.push({ url, body: JSON.parse(opts.body) });
      return {
        ok: true, status: 200,
        json: async () => ({ ok: true, result: { message_id: 4242 } }),
      };
    }),
    log: () => {}, logError: () => {},
  });
  const server = relay.createServer(cfg, { watcher, now: () => now });
  return { cfg, watcher, server, sent };
}
async function postTestAlert(server, secret) {
  const headers = secret ? { 'x-relay-secret': secret } : {};
  const res = await fetch(
    'http://127.0.0.1:' + server.address().port + '/test-alert',
    { method: 'POST', headers });
  return { status: res.status, body: await res.json() };
}

test('/test-alert requires the relay secret, sends nothing without it',
  async () => {
    const { server, sent } = testAlertSetup();
    await new Promise((r) => server.listen(0, r));
    try {
      assert.strictEqual((await postTestAlert(server, null)).status, 401);
      assert.strictEqual((await postTestAlert(server, 'wrong')).status, 401);
      const get = await fetch(
        'http://127.0.0.1:' + server.address().port + '/test-alert',
        { headers: { 'x-relay-secret': RELAY_SECRET } });
      assert.strictEqual(get.status, 405);
      assert.strictEqual(sent.length, 0);
    } finally { server.close(); }
  });

test('/test-alert sends via the watcher sender, labeled TEST, not a signal',
  async () => {
    const { server, sent, watcher } = testAlertSetup();
    await new Promise((r) => server.listen(0, r));
    try {
      const { status, body } = await postTestAlert(server, RELAY_SECRET);
      assert.strictEqual(status, 200);
      assert.strictEqual(body.ok, true);
      assert.strictEqual(body.telegramMessageId, 4242);
      // Same code path as a real alert: same URL shape, same chat id.
      assert.strictEqual(sent.length, 1);
      assert.strictEqual(sent[0].url,
        'https://api.telegram.org/bot' + TOKEN + '/sendMessage');
      assert.strictEqual(sent[0].body.chat_id, CHAT);
      const text = sent[0].body.text;
      assert.match(text, /TEST alert/);
      assert.match(text, /Not a signal/);
      assert.match(text, /2026-01-05 14:00:00 UTC/);
      assert.match(text, /2 symbols \(EURUSD, GBPUSD\) · 1H, 4H · every 300s/);
      assert.match(text, /Thresholds: main 70 \/ scalping 65 · engine [0-9a-f]{12}/);
      assert.match(text, /Not financial advice\. No order placed\./);
      assert.ok(!text.includes(TOKEN) && !text.includes(CHAT));
      // A test is not an alert: counters and dedupe stay untouched.
      assert.strictEqual(watcher.health().alertsSent, 0);
      assert.strictEqual(watcher.health().lastAlertAt, null);
    } finally { server.close(); }
  });

test('/test-alert is 503 with reason when the watcher is disabled',
  async () => {
    const { server, sent } = testAlertSetup({
      envExtra: { TELEGRAM_BOT_TOKEN: '', TELEGRAM_CHAT_ID: '' },
    });
    await new Promise((r) => server.listen(0, r));
    try {
      const { status, body } = await postTestAlert(server, RELAY_SECRET);
      assert.strictEqual(status, 503);
      assert.strictEqual(body.ok, false);
      assert.match(body.reason, /TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID/);
      assert.strictEqual(sent.length, 0);
    } finally { server.close(); }
  });

test('/test-alert failure is scrubbed: wrong chat/bot found, no leak',
  async () => {
    const { server } = testAlertSetup({
      telegramFetch: async () => ({
        ok: false, status: 400,
        json: async () => ({
          ok: false,
          description: 'Bad Request: chat not found bot' + TOKEN +
            ' chat ' + CHAT,
        }),
      }),
    });
    await new Promise((r) => server.listen(0, r));
    try {
      const { status, body } = await postTestAlert(server, RELAY_SECRET);
      assert.strictEqual(status, 502);
      assert.strictEqual(body.ok, false);
      assert.match(body.error, /chat not found/);
      assert.match(body.error, /\[redacted\]/);
      const raw = JSON.stringify(body);
      assert.ok(!raw.includes(TOKEN), 'token leaked in response');
      assert.ok(!raw.includes(CHAT), 'chat id leaked in response');
    } finally { server.close(); }
  });

test('/test-alert rate limited to one per minute', async () => {
    let now = NOW;
    const { server, sent } = testAlertSetup();
    // Rebuild with a movable clock.
    server.close();
    const cfg = relay.config({
      RELAY_SECRET, TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: CHAT,
      DATA_DIR: tmpDir(), WATCH_SYMBOLS: 'EURUSD', WATCH_TFS: '1H',
    });
    const watcher = createWatcher(cfg.watcher, {
      engine: mockEngine(signalResult()),
      getBars: () => bars(3600000), getTick: () => freshTick(),
      fetchImpl: async (url, opts) => {
        sent.push({ url, body: JSON.parse(opts.body) });
        return { ok: true, status: 200,
          json: async () => ({ ok: true, result: { message_id: 1 } }) };
      },
      log: () => {}, logError: () => {},
    });
    const s2 = relay.createServer(cfg, { watcher, now: () => now });
    await new Promise((r) => s2.listen(0, r));
    try {
      assert.strictEqual((await postTestAlert(s2, RELAY_SECRET)).status, 200);
      now += 30000;
      const limited = await postTestAlert(s2, RELAY_SECRET);
      assert.strictEqual(limited.status, 429);
      assert.strictEqual(limited.body.retryAfterSec, 30);
      assert.strictEqual(sent.length, 1);
      now += 30000; // one minute after the first: allowed again
      assert.strictEqual((await postTestAlert(s2, RELAY_SECRET)).status, 200);
      assert.strictEqual(sent.length, 2);
    } finally { s2.close(); }
  });

/* ---------------- startup message ---------------- */
const flush = () => new Promise((r) => setImmediate(r));

function startupWatcher({ cfgEnv, sent, logs, errors, fetchImpl }) {
  const cfg = watcherConfig(cfgEnv || env(), ['EURUSD']);
  return createWatcher(cfg, {
    engine: mockEngine(signalResult()),
    getBars: () => bars(3600000),
    getTick: () => freshTick(),
    getHistoryInfo: () => ({ totalBars: 97840, persistent: true }),
    fetchImpl: fetchImpl || (async (url, opts) => {
      sent.push({ url, body: JSON.parse(opts.body) });
      return { ok: true, status: 200,
        json: async () => ({ ok: true, result: { message_id: 777 } }) };
    }),
    log: (...a) => logs && logs.push(a.join(' ')),
    logError: (...a) => errors && errors.push(a.join(' ')),
  });
}

test('startup message sent once on start via the watcher sender', async () => {
  const sent = [];
  const w = startupWatcher({
    cfgEnv: env({ WATCH_SYMBOLS: 'EURUSD,GBPUSD', WATCH_TFS: '1H,4H' }),
    sent,
  });
  assert.strictEqual(w.health().startupMessage, 'pending');
  w.start();
  w.start(); // idempotent: no second loop, no second message
  await flush(); await flush();
  try {
    assert.strictEqual(sent.length, 1);
    // Same code path as a real alert: same URL shape, same chat id.
    assert.strictEqual(sent[0].url,
      'https://api.telegram.org/bot' + TOKEN + '/sendMessage');
    assert.strictEqual(sent[0].body.chat_id, CHAT);
    const text = sent[0].body.text;
    assert.match(text, /watcher started/);
    assert.match(text, /Not a signal/);
    assert.match(text, /2 symbols \(EURUSD, GBPUSD\) · 1H, 4H · every 300s/);
    assert.match(text, /Thresholds: main 70 \/ scalping 65 · engine [0-9a-f]{12}/);
    assert.match(text, /History: 97,840 bars · persistent volume/);
    assert.match(text, /No signals until the market opens \/ data is fresh\./);
    assert.match(text, /Not financial advice\. No order placed\./);
    assert.ok(!text.includes(TOKEN) && !text.includes(CHAT));
    assert.strictEqual(w.health().startupMessage, 'sent');
    assert.ok(w.health().startupMessageAt);
    // Not an alert: counters/dedupe untouched, direct re-send refused.
    assert.strictEqual(w.health().alertsSent, 0);
    assert.strictEqual((await w.sendStartupMessage()).sent, false);
    assert.strictEqual(sent.length, 1);
  } finally { w.stop(); }
});

test('startup message not sent when disabled or opted out', async () => {
  const sent = [];
  const off = startupWatcher({
    cfgEnv: env({ WATCH_STARTUP_MESSAGE: '0' }), sent });
  assert.strictEqual(off.config.startupMessage, false);
  assert.strictEqual(off.health().startupMessage, 'disabled');
  off.start();
  await flush(); await flush();
  off.stop();
  assert.strictEqual(sent.length, 0);

  const noTelegram = startupWatcher({
    cfgEnv: { DATA_DIR: tmpDir() }, sent });
  assert.strictEqual(noTelegram.health().enabled, false);
  assert.strictEqual(noTelegram.start(), null);
  await flush();
  assert.strictEqual(sent.length, 0);
  // Opt-out spellings all disable; unset/other values stay on.
  for (const v of ['0', 'off', 'false', 'no', ' OFF ']) {
    assert.strictEqual(
      watcherConfig(env({ WATCH_STARTUP_MESSAGE: v }), []).startupMessage,
      false, v);
  }
  assert.strictEqual(watcherConfig(env(), []).startupMessage, true);
  assert.strictEqual(
    watcherConfig(env({ WATCH_STARTUP_MESSAGE: '1' }), []).startupMessage,
    true);
});

test('startup message failure scrubbed, in health, never fatal', async () => {
  const errors = [];
  let calls = 0;
  const w = startupWatcher({
    sent: [], errors,
    fetchImpl: async () => {
      calls += 1;
      return { ok: false, status: 400, json: async () => ({
        ok: false,
        description: 'Bad Request: chat not found bot' + TOKEN +
          ' chat ' + CHAT,
      }) };
    },
  });
  w.start(); // must not throw or block despite Telegram failure
  await flush(); await flush();
  try {
    assert.strictEqual(calls, 1); // single attempt, no retry spam
    assert.strictEqual(w.health().startupMessage, 'failed');
    assert.match(w.health().lastError, /chat not found/);
    assert.match(w.health().lastError, /\[redacted\]/);
    const raw = JSON.stringify(w.health()) + errors.join('\n');
    assert.ok(!raw.includes(TOKEN), 'token leaked');
    assert.ok(!raw.includes(CHAT), 'chat id leaked');
    assert.ok(errors.some((e) => /startup message failed/.test(e)));
    // Watcher still fully usable afterwards.
    assert.strictEqual(w.health().enabled, true);
  } finally { w.stop(); }
});
