'use strict';
/*
 * TickerAll always-on price relay.
 *
 * One permanent WebSocket to TickerAll (MT5 broker feed, read-only),
 * tick cache in memory, secret-protected HTTP quote/candle endpoints.
 * Designed to run on an always-on host (Northflank, VPS, Railway, Fly)
 * so a serverless app can fetch broker bid/ask without opening its own
 * stream per request.
 *
 * No orders are ever placed, changed, or closed. The TickerAll key and
 * broker password live only in this service's environment variables and
 * are never returned by any endpoint or written to logs.
 */
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createWatcher, watcherConfig, ENGINE_HASH } = require('./watcher.js');
const { createDemoFutures, demoFuturesConfig } = require('./demo-futures-watcher.js');

const TICKERALL_BASE = 'https://api.tickerall.com';
const TICKERALL_WS = 'wss://api.tickerall.com/v1/stream';
// Crypto: BTCUSD/ETHUSD verified accepted by broker (ack rejected:[]).
// Remaining BASEUSD names are UNVERIFIED until GET /symbols (secret) or a
// subscribe ack confirms them; unknownSymbols in /health flags rejects.
// POL only — MATIC is the old name for the same asset, never both.
const CRYPTO_SYMBOLS = 'BTCUSD,ETHUSD,SOLUSD,XRPUSD,ADAUSD,DOGEUSD,BNBUSD,' +
  'LINKUSD,AVAXUSD,DOTUSD,POLUSD,LTCUSD,UNIUSD,ARBUSD,SUIUSD,INJUSD,NEARUSD';
const DEFAULT_SYMBOLS =
  'EURUSD,GBPUSD,USDJPY,AUDUSD,USDCAD,USDCHF,NZDUSD,EURGBP,EURJPY,' +
  'GBPJPY,XAUUSD,XAGUSD,NAS100,SPX500,US30,USOIL,UKOIL,' + CRYPTO_SYMBOLS;

function config(env = process.env) {
  const cfg = {
    key: env.TICKERALL_KEY || '',
    accountId: env.TICKERALL_ACCOUNT_ID || '',
    broker: (env.BROKER || 'mt5').toLowerCase(),
    server: env.BROKER_SERVER || '',
    account: env.BROKER_ACCOUNT || '',
    password: env.BROKER_PASSWORD || '',
    symbols: (env.SYMBOLS || DEFAULT_SYMBOLS)
      .split(',').map((s) => s.trim().toUpperCase()).filter(Boolean),
    relaySecret: env.RELAY_SECRET || '',
    port: Number(env.PORT) || 8080,
    // Candle persistence. DATA_DIR should point at a persistent volume on
    // Northflank (see README); without one the container filesystem is
    // ephemeral and history resets on redeploy/restart.
    dataDir: env.DATA_DIR || './data',
    historyMaxBars: Math.max(1000,
      Number(env.HISTORY_MAX_BARS) || 100000), // per symbol/timeframe
    historySeedHours: env.HISTORY_SEED_HOURS == null
      ? 168 : Math.max(0, Number(env.HISTORY_SEED_HOURS) || 0),
  };
  cfg.watcher = watcherConfig(env, cfg.symbols);
  cfg.demoFutures = demoFuturesConfig(env);
  return cfg;
}

/* ---------------- state ---------------- */
const state = {
  startedAt: Date.now(),
  accountId: null,
  isDemo: null,
  sessionAt: 0,
  sessionInflight: null,
  ws: null,
  wsOpen: false,
  reconnectAttempt: 0,
  reconnectTimer: null,
  reloginInflight: null,
  lastFrameType: null,
  lastFrameCode: null,
  lastFrameAt: 0,
  lastTickAt: 0,
  alwaysHot: null,
  alwaysHotBlocked: false, // tier does not include always-hot: stop asking
  accountHot: null, // live connection state from GET /v1/accounts/:id
  accountStatus: null, // "online" / "offline" / "error ..."
  lastAck: null, // scrubbed subscribe ack body, for diagnosing silence
  unknownSymbols: null, // symbols the ack flagged, if it says
  watchdogTimer: null,
  watchdogFires: 0,
  watchdogDelay: 20000, // grows while nothing ticks, resets on a tick
  ticks: new Map(), // brokerSymbol -> {bid,ask,spread,timestamp,seq,receivedAt}
  seqRuns: new Map(), // brokerSymbol -> {epoch, seq, ended:[]}
  candleCache: new Map(), // key -> {at, body}
  history: null, // candle persistence store, set by initHistory()
  watcher: null, // Telegram setup watcher, set by main()
  stopping: false,
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function log(...args) {
  console.log(new Date().toISOString(), '[relay]', ...args);
}
function logError(...args) {
  console.error(new Date().toISOString(), '[relay] WARNING:', ...args);
}
// Loud, unambiguous fallback warning: repeated verbatim in
// /health history.error so an in-memory reset can never be silent.
function historyFallbackWarning(dir, cause) {
  return 'WARNING: DATA_DIR unwritable (' + dir + ': ' + cause + '); ' +
    'candle history is IN-MEMORY ONLY and will be lost on ' +
    'restart/redeploy. Mount a persistent volume and set DATA_DIR to it.';
}
const HISTORY_BUCKET_TIMEZONE = 'UTC';
const HISTORY_TZ_NOTE = 'H4/D1 buckets are UTC, not broker server time; ' +
  'do not mix with broker daily bars without alignment.';
function scrub(text, cfg) {
  let s = String(text == null ? '' : text);
  for (const secret of [cfg.key, cfg.password, cfg.relaySecret, cfg.accountId, state.accountId,
    cfg.watcher && cfg.watcher.token, cfg.watcher && cfg.watcher.chatId]) {
    if (secret) s = s.split(secret).join('[redacted]');
  }
  return s.slice(0, 500);
}

/* ---------------- TickerAll REST ---------------- */
async function taFetch(cfg, path, opts = {}, retried = false, fetchImpl = fetch) {
  if (!cfg.key) throw new Error('TICKERALL_KEY not configured');
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 15000);
  let r, text;
  try {
    r = await fetchImpl(TICKERALL_BASE + path, {
      method: opts.method || 'GET',
      headers: {
        Authorization: 'Bearer ' + cfg.key,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      signal: ctl.signal,
    });
    text = await r.text();
  } finally {
    clearTimeout(timer);
  }
  let data;
  try { data = JSON.parse(text); } catch { data = {}; }
  if (!r.ok) {
    const code = data.error || data.code || 'HTTP_' + r.status;
    const notHot = r.status === 409 || /NOT_HOT/.test(String(code));
    if (!retried && notHot && !opts.noRelogin && !path.startsWith('/v1/sessions')) {
      const sess = await ensureSession(cfg, true, fetchImpl);
      const retryPath = path.replace(
        /\/v1\/accounts\/[^/]+\//,
        '/v1/accounts/' + encodeURIComponent(sess.accountId) + '/'
      );
      return taFetch(cfg, retryPath, opts, true, fetchImpl);
    }
    const err = new Error(
      'TickerAll upstream ' + r.status + ' ' + code + ': ' +
      scrub(data.message || text, cfg)
    );
    err.status = r.status;
    err.code = code;
    err.body = scrub(text, cfg);
    log('upstream error', JSON.stringify({ status: r.status, code, body: err.body }));
    throw err;
  }
  return data;
}

async function pollHot(cfg, accountId, fetchImpl = fetch) {
  // After a session POST the broker connection may take seconds to go
  // hot; subscribing before that yields silence instead of an error.
  for (let i = 0; i < 15; i++) {
    try {
      const d = await taFetch(
        cfg, '/v1/accounts/' + encodeURIComponent(accountId),
        { noRelogin: true }, false, fetchImpl
      );
      const s = String(
        d.status || d.state || d.connectionStatus || ''
      ).toLowerCase();
      if (d.connected === true || d.hot === true || d.isHot === true ||
          /connected|online|hot|live|ready/.test(s)) {
        state.accountHot = true;
        state.accountStatus = s || 'connected';
        return s || 'connected';
      }
      if (i === 0) log('account status:', s || 'unknown-shape');
    } catch (e) {
      if (e.status === 404) return 'unknown'; // proceed; stream will tell us
      log('hot poll:', scrub(e.message, cfg));
    }
    await sleep(1000);
  }
  return 'poll-timeout';
}

async function tryAlwaysHot(cfg, accountId, fetchImpl = fetch) {
  // Read-only keys may call this per docs. Payload shape is not fully
  // documented; try the obvious shapes, record the result, never fatal.
  // A plan without always-hot answers 403 ALWAYS_HOT_TIER_REQUIRED: that will
  // not change while the process runs, so stop asking instead of failing on
  // every re-warm.
  if (state.alwaysHotBlocked) return state.alwaysHot;
  const shapes = [{ alwaysHot: true }, { enabled: true }, { hot: true }];
  for (const body of shapes) {
    try {
      await taFetch(
        cfg,
        '/v1/accounts/' + encodeURIComponent(accountId) + '/always-hot',
        { method: 'PATCH', body, noRelogin: true }, false, fetchImpl
      );
      state.alwaysHot = { ok: true, at: Date.now() };
      log('always-hot enabled');
      return state.alwaysHot;
    } catch (e) {
      state.alwaysHot = {
        ok: false, status: e.status || null, code: e.code || null,
        message: scrub(e.message, cfg), at: Date.now(),
      };
      if (String(e.code || '').includes('ALWAYS_HOT_TIER_REQUIRED')) {
        state.alwaysHotBlocked = true;
        log('always-hot not available on this plan; not asking again');
        return state.alwaysHot;
      }
      if (e.status !== 400) break; // only payload-shape errors are retryable
    }
  }
  log('always-hot not enabled:', JSON.stringify(state.alwaysHot));
  return state.alwaysHot;
}

async function accountHotState(cfg, accountId, fetchImpl = fetch) {
  // TickerAll keeps a broker connection hot only for a window after a
  // session is started, and GET /v1/accounts/:id is the live answer.
  try {
    const d = await taFetch(
      cfg, '/v1/accounts/' + encodeURIComponent(accountId),
      { noRelogin: true }, false, fetchImpl
    );
    const s = String(d.status || d.state || '').toLowerCase();
    const hot = d.hot === true || d.connected === true || d.isHot === true ||
      s === 'online' || s === 'connected' || s === 'live';
    state.accountHot = hot;
    state.accountStatus = s || (hot ? 'online' : 'unknown');
    return hot;
  } catch (e) {
    state.accountHot = null;
    state.accountStatus = 'error ' + (e.status || '') + ' ' + (e.code || '');
    log('account state check failed:', scrub(e.message, cfg));
    return false;
  }
}

async function ensureSession(cfg, force = false, fetchImpl = fetch) {
  if (state.sessionInflight) return state.sessionInflight;
  const promise = (async () => {
    if (!force && state.accountId) {
      return { accountId: state.accountId, isDemo: state.isDemo };
    }
    if (!force && cfg.accountId) {
      // Attaching by id does NOT warm the broker connection: TickerAll only
      // warms it when a session is started. Check the live state and re-warm
      // when the account has cooled, otherwise the stream stays silent.
      state.accountId = cfg.accountId;
      state.sessionAt = Date.now();
      log('attaching to existing account id (…' + cfg.accountId.slice(-4) + ')');
      const hot = await accountHotState(cfg, cfg.accountId, fetchImpl);
      log('attached account hot:', hot, state.accountStatus || '');
      if (hot) {
        await tryAlwaysHot(cfg, cfg.accountId, fetchImpl);
        return { accountId: state.accountId, isDemo: state.isDemo };
      }
      if (!(cfg.server && cfg.account && cfg.password)) {
        log('account is cold and no broker credentials are set; ' +
          'the stream will stay silent until it is warmed');
        return { accountId: state.accountId, isDemo: state.isDemo };
      }
      log('account cold; re-warming with POST /v1/sessions');
      state.accountId = null; // fall through to a real session start
    }
    if (!(cfg.server && cfg.account && cfg.password)) {
      throw new Error(
        'No TICKERALL_ACCOUNT_ID and broker credentials ' +
        '(BROKER_SERVER/BROKER_ACCOUNT/BROKER_PASSWORD) not configured'
      );
    }
    const d = await taFetch(cfg, '/v1/sessions', {
      method: 'POST',
      body: {
        broker: cfg.broker || 'mt5',
        server: cfg.server,
        account: isFinite(+cfg.account) ? +cfg.account : cfg.account,
        password: cfg.password,
      },
    }, false, fetchImpl);
    if (!d.accountId) throw new Error('TickerAll session returned no accountId');
    state.accountId = d.accountId;
    state.isDemo = d.isDemo != null ? !!d.isDemo : null;
    state.sessionAt = Date.now();
    log('session created, account …' + String(d.accountId).slice(-4),
        'isDemo=' + state.isDemo);
    const status = await pollHot(cfg, d.accountId, fetchImpl);
    log('account hot poll result:', status);
    await tryAlwaysHot(cfg, d.accountId, fetchImpl);
    return { accountId: state.accountId, isDemo: state.isDemo };
  })().finally(() => {
    if (state.sessionInflight === promise) state.sessionInflight = null;
  });
  state.sessionInflight = promise;
  return promise;
}


/* ---------------- candle persistence ----------------
 * The relay is always-on and already receives every tick, so it builds
 * bars itself: M1 from the tick stream (bid prices, matching MT5 candle
 * convention), aggregated to M5/M15/M30/H1/H4/D1 (UTC buckets). Closed
 * bars append to JSONL files under DATA_DIR, one file per symbol/timeframe
 * (EURUSD_M1.jsonl). In a few weeks this is real scalping-timeframe
 * history no provider hands out in one fetch.
 *
 * Storage: one JSONL bar is ~90 bytes. M1 for one symbol is ~31,680
 * trading minutes/month (~2.9 MB); all timeframes together ~3.6 MB per
 * symbol-month, so 19 symbols is roughly 70 MB/month before retention.
 *
 * Northflank: the container filesystem is EPHEMERAL. Mount a persistent
 * volume and set DATA_DIR to its mount path, or history resets on every
 * redeploy/restart. If DATA_DIR is unwritable the relay degrades to
 * in-memory bars (capped by the same retention) and says so in /health;
 * quoting/streaming are never affected.
 */
const HISTORY_TIMEFRAMES = ['M1', 'M5', 'M15', 'M30', 'H1', 'H4', 'D1'];
const HISTORY_TF_MS = {
  M1: 60000, M3: 180000, M5: 300000, // M3 derived for watcher, not persisted M15: 900000, M30: 1800000,
  H1: 3600000, H4: 14400000, D1: 86400000,
};

function bucketStart(ts, timeframe) {
  const ms = HISTORY_TF_MS[timeframe];
  return Math.floor(ts / ms) * ms;
}
function historyKey(symbol, timeframe) { return symbol + '|' + timeframe; }
function historyFile(dir, symbol, timeframe) {
  const safe = String(symbol).replace(/[^A-Z0-9._-]/gi, '_');
  return path.join(dir, safe + '_' + timeframe + '.jsonl');
}
function validBar(b) {
  return b && isFinite(b.t) && isFinite(b.o) && isFinite(b.h) &&
    isFinite(b.l) && isFinite(b.c);
}
function parseBarLine(line) {
  try {
    const b = JSON.parse(line);
    if (!validBar(b)) return null;
    return { t: +b.t, o: +b.o, h: +b.h, l: +b.l, c: +b.c, v: +b.v || 0 };
  } catch { return null; }
}

function initHistory(cfg) {
  const store = {
    dir: cfg.dataDir, writable: false, loaded: false, error: null,
    maxBars: cfg.historyMaxBars || 100000,
    series: new Map(), // key -> {symbol,timeframe,count,firstT,lastT}
    memory: new Map(), // key -> bars[] (fallback when disk unwritable)
    open: new Map(),   // key -> forming bar (never persisted until closed)
  };
  state.history = store;
  try {
    fs.mkdirSync(store.dir, { recursive: true });
    // Probe writability without touching data files.
    const probe = path.join(store.dir, '.write-probe');
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
    store.writable = true;
    for (const name of fs.readdirSync(store.dir)) {
      const m = /^(.+)_(M1|M5|M15|M30|H1|H4|D1)\.jsonl$/.exec(name);
      if (!m) continue;
      const symbol = m[1], timeframe = m[2];
      let count = 0, firstT = null, lastT = null;
      for (const line of fs.readFileSync(path.join(store.dir, name), 'utf8')
        .split('\n')) {
        const b = line && parseBarLine(line);
        if (!b) continue;
        count += 1;
        if (firstT == null) firstT = b.t;
        lastT = b.t;
      }
      if (count) {
        store.series.set(historyKey(symbol, timeframe),
          { symbol, timeframe, count, firstT, lastT });
      }
    }
  } catch (e) {
    store.writable = false;
    store.error = historyFallbackWarning(store.dir,
      String(e.code || e.message || e));
    logError(store.error);
  }
  store.loaded = true;
  const total = [...store.series.values()]
    .reduce((a, x) => a + x.count, 0);
  if (store.writable) {
    log('history: persisting to', store.dir, total, 'bars loaded');
  } else {
    logError(store.error || historyFallbackWarning(store.dir, 'not writable'));
    log('history: in-memory only,', total, 'bars loaded');
  }
  return store;
}

function seriesMeta(store, symbol, timeframe) {
  const key = historyKey(symbol, timeframe);
  let meta = store.series.get(key);
  if (!meta) {
    meta = { symbol, timeframe, count: 0, firstT: null, lastT: null };
    store.series.set(key, meta);
  }
  return meta;
}

function readHistoryBars(symbol, timeframe) {
  const store = state.history;
  if (!store) return [];
  const key = historyKey(symbol, timeframe);
  if (!store.writable) return [...(store.memory.get(key) || [])];
  try {
    return fs.readFileSync(historyFile(store.dir, symbol, timeframe), 'utf8')
      .split('\n').map(parseBarLine).filter(Boolean);
  } catch { return []; }
}

function rewriteHistory(symbol, timeframe, bars) {
  const store = state.history;
  const key = historyKey(symbol, timeframe);
  const trimmed = bars.slice(-store.maxBars);
  if (store.writable) {
    const file = historyFile(store.dir, symbol, timeframe);
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, trimmed.map((b) => JSON.stringify(b)).join('\n') +
      (trimmed.length ? '\n' : ''));
    fs.renameSync(tmp, file);
  } else {
    store.memory.set(key, trimmed);
  }
  const meta = seriesMeta(store, symbol, timeframe);
  meta.count = trimmed.length;
  meta.firstT = trimmed.length ? trimmed[0].t : null;
  meta.lastT = trimmed.length ? trimmed[trimmed.length - 1].t : null;
  return trimmed;
}

// Append one closed bar. Bars at/before the last persisted timestamp are
// duplicates (seed overlap, replay) and are skipped.
function appendHistoryBar(symbol, timeframe, bar) {
  const store = state.history;
  if (!store || !validBar(bar)) return false;
  const meta = seriesMeta(store, symbol, timeframe);
  if (meta.lastT != null && bar.t <= meta.lastT) return false;
  try {
    if (store.writable) {
      fs.appendFileSync(historyFile(store.dir, symbol, timeframe),
        JSON.stringify(bar) + '\n');
    } else {
      const key = historyKey(symbol, timeframe);
      const arr = store.memory.get(key) || [];
      arr.push(bar);
      store.memory.set(key, arr.slice(-store.maxBars));
    }
  } catch (e) {
    // Disk failed mid-run (volume full/unmounted): degrade, never crash
    // the price stream for a history write.
    store.writable = false;
    store.error = historyFallbackWarning(store.dir,
      'write failed: ' + String(e.code || e.message || e));
    logError(store.error);
    const key = historyKey(symbol, timeframe);
    const arr = store.memory.get(key) || [];
    arr.push(bar);
    store.memory.set(key, arr.slice(-store.maxBars));
  }
  meta.count += 1;
  if (meta.firstT == null) meta.firstT = bar.t;
  meta.lastT = bar.t;
  // Retention: trim in batches so rewrites stay rare.
  if (meta.count > store.maxBars + 1000) {
    rewriteHistory(symbol, timeframe, readHistoryBars(symbol, timeframe));
  }
  return true;
}

// Merge seed bars (may be older than what is persisted): union by t,
// existing bars win, sorted, retention-capped, file rewritten once.
function mergeHistoryBars(symbol, timeframe, bars) {
  const store = state.history;
  if (!store) return 0;
  const existing = readHistoryBars(symbol, timeframe);
  const byT = new Map();
  for (const b of bars) if (validBar(b)) byT.set(b.t, b);
  for (const b of existing) byT.set(b.t, b); // persisted bars win
  const merged = [...byT.values()].sort((a, b) => a.t - b.t);
  rewriteHistory(symbol, timeframe, merged);
  return Math.max(0, merged.length - existing.length); // newly added
}

// Feed one accepted tick into bar building for every timeframe. A tick in
// a later bucket closes the forming bar; late ticks (older bucket) are
// ignored for history. Empty buckets produce no bar (market closed).
function ingestTickHistory(tick) {
  const store = state.history;
  if (!store || !tick || tick.staleFrame) return;
  const price = tick.bid;
  for (const timeframe of HISTORY_TIMEFRAMES) {
    const key = historyKey(tick.symbol, timeframe);
    const bucket = bucketStart(tick.timestamp, timeframe);
    let bar = store.open.get(key);
    if (bar && bucket < bar.t) continue; // late tick
    if (bar && bucket > bar.t) {
      appendHistoryBar(tick.symbol, timeframe, bar);
      bar = null;
    }
    if (!bar) {
      bar = { t: bucket, o: price, h: price, l: price, c: price, v: 0 };
      store.open.set(key, bar);
    }
    bar.h = Math.max(bar.h, price);
    bar.l = Math.min(bar.l, price);
    bar.c = price;
    bar.v += 1; // tick count; broker tick volume is not in the tick frame
  }
}

function aggregateBars(bars, timeframe) {
  const byBucket = new Map();
  for (const b of [...bars].sort((a, b) => a.t - b.t)) {
    const bucket = bucketStart(b.t, timeframe);
    let agg = byBucket.get(bucket);
    if (!agg) {
      agg = { t: bucket, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v || 0 };
      byBucket.set(bucket, agg);
    } else {
      agg.h = Math.max(agg.h, b.h);
      agg.l = Math.min(agg.l, b.l);
      agg.c = b.c;
      agg.v += b.v || 0;
    }
  }
  return [...byBucket.values()];
}

function parseUpstreamCandles(d) {
  return ((d && d.candles) || []).map((r) => {
    let t = r.timestamp != null ? r.timestamp
      : (r.time != null ? r.time : r.t);
    t = typeof t === 'string' ? Date.parse(t) : +t;
    if (t > 0 && t < 1e12) t *= 1000;
    return {
      t, o: +r.open, h: +r.high, l: +r.low, c: +r.close,
      v: +(r.volume != null ? r.volume
        : (r.tickVolume != null ? r.tickVolume : 0)) || 0,
    };
  }).filter(validBar);
}

// Seed on boot from upstream M1 candles to fill the gap before this
// process started (or while it was down), then derive aggregates from
// those M1 bars. Background and sequential: one call per symbol, well
// inside the candle budget. Failure is logged, never fatal.
async function seedHistory(cfg, fetchImpl = fetch) {
  const store = state.history;
  if (!store || !cfg.historySeedHours) return { seeded: 0 };
  let seeded = 0;
  try {
    const sess = await ensureSession(cfg, false, fetchImpl);
    for (const symbol of cfg.symbols) {
      if (state.stopping) break;
      try {
        const qs = 'symbol=' + encodeURIComponent(symbol) +
          '&timeframe=M1&hours=' + cfg.historySeedHours;
        const d = await taFetch(cfg,
          '/v1/accounts/' + encodeURIComponent(sess.accountId) +
          '/candles?' + qs, {}, false, fetchImpl);
        const now = Date.now();
        const closed = parseUpstreamCandles(d)
          .filter((b) => b.t + HISTORY_TF_MS.M1 <= now);
        if (!closed.length) continue;
        mergeHistoryBars(symbol, 'M1', closed);
        for (const timeframe of HISTORY_TIMEFRAMES.slice(1)) {
          mergeHistoryBars(symbol, timeframe,
            aggregateBars(closed, timeframe)
              .filter((b) => b.t + HISTORY_TF_MS[timeframe] <= now));
        }
        seeded += closed.length;
      } catch (e) {
        log('history seed', symbol, 'failed:', scrub(e.message, cfg));
      }
    }
  } catch (e) {
    log('history seed skipped:', scrub(e.message, cfg));
  }
  log('history seed complete:', seeded, 'M1 bars fetched');
  return { seeded };
}

function historyHealth() {
  const store = state.history;
  if (!store) return { enabled: false };
  const counts = {};
  let totalBars = 0;
  for (const meta of store.series.values()) {
    if (!counts[meta.symbol]) counts[meta.symbol] = {};
    counts[meta.symbol][meta.timeframe] = meta.count;
    totalBars += meta.count;
  }
  return {
    enabled: true,
    writable: store.writable,
    persistent: store.writable, // false = ephemeral/in-memory, see README
    error: store.error,
    maxBarsPerSeries: store.maxBars,
    totalBars,
    counts,
  };
}

/* ---------------- tick handling ---------------- */
function acceptTick(frame) {
  if (!frame || (frame.type !== 'tick' && frame.stale !== true)) return null;
  const symbol = String(frame.symbol || '').toUpperCase();
  const bid = +frame.bid, ask = +frame.ask;
  if (!symbol || !isFinite(bid) || !isFinite(ask)) return null;
  // Sequence gap/reset handling per TickerAll docs.
  if (frame.seq != null && frame.seqEpoch != null) {
    let run = state.seqRuns.get(symbol);
    if (run && run.ended.includes(frame.seqEpoch)) return null; // old run
    if (run && frame.seqEpoch !== run.epoch) {
      run.ended.push(run.epoch);
      if (run.ended.length > 8) run.ended.shift();
      run.epoch = frame.seqEpoch;
      run.seq = frame.seq - 1;
      log('tick numbering restarted for', symbol);
    }
    if (!run) {
      run = { epoch: frame.seqEpoch, seq: frame.seq - 1, ended: [] };
      state.seqRuns.set(symbol, run);
    }
    if (frame.seq <= run.seq) return null; // duplicate / not newer
    if (frame.seq > run.seq + 1) {
      log('tick gap', symbol, 'missed', frame.seq - run.seq - 1);
    }
    run.seq = frame.seq;
  }
  let ts = frame.ts != null ? +frame.ts
    : frame.timestamp != null
      ? (typeof frame.timestamp === 'string'
          ? Date.parse(frame.timestamp) : +frame.timestamp)
      : Date.now();
  if (ts > 0 && ts < 1e12) ts *= 1000;
  const tick = {
    symbol, bid, ask, spread: ask - bid,
    timestamp: ts || Date.now(),
    seq: frame.seq != null ? frame.seq : null,
    staleFrame: frame.stale === true,
    receivedAt: Date.now(),
  };
  state.ticks.set(symbol, tick);
  ingestTickHistory(tick);
  state.lastTickAt = tick.receivedAt;
  state.watchdogDelay = NO_TICK_WATCHDOG_MS; // ticks are flowing again
  return tick;
}

function quoteView(tick, now = Date.now()) {
  if (!tick) return null;
  const ageSec = Math.max(0, Math.round((now - tick.timestamp) / 1000));
  return {
    symbol: tick.symbol,
    bid: tick.bid,
    ask: tick.ask,
    spread: tick.spread,
    last: (tick.bid + tick.ask) / 2,
    timestamp: tick.timestamp,
    ageSec,
    seq: tick.seq,
    staleFrame: !!tick.staleFrame,
    provider: 'TickerAll (MT5 broker)',
    status: ageSec <= 30 ? 'REAL-TIME' : 'STALE',
  };
}

/* ---------------- WebSocket stream ---------------- */
function backoffMs(attempt) {
  return Math.min(30000, 1000 * Math.pow(2, Math.min(attempt, 5))) +
    Math.floor(Math.random() * 500);
}

const NO_TICK_WATCHDOG_MS = 20000;
const MAX_WATCHDOG_MS = 300000; // 5 minutes

function nextWatchdogDelay(current) {
  return Math.min(MAX_WATCHDOG_MS, Math.max(NO_TICK_WATCHDOG_MS, current * 2));
}

// Re-arm the stream without logging in again when the broker connection is
// still hot: a silent market is not a dead session. A cold account gets a real
// POST /v1/sessions, which is the only thing that warms it.
async function rewarmOrReconnect(cfg, WebSocketImpl = globalThis.WebSocket,
  fetchImpl = fetch) {
  if (state.reloginInflight) return state.reloginInflight;
  const promise = (async () => {
    let hot = false;
    if (state.accountId) {
      hot = await accountHotState(cfg, state.accountId, fetchImpl);
    }
    if (!hot && cfg.server && cfg.account && cfg.password) {
      log('account cold on re-arm; re-warming with POST /v1/sessions');
      state.accountId = null;
      await ensureSession(cfg, true, fetchImpl)
        .catch((e) => log('re-warm failed:', scrub(e.message, cfg)));
    } else if (hot) {
      log('account still hot on re-arm; reconnecting the stream only');
    }
    if (!state.stopping) connectStream(cfg, WebSocketImpl);
  })().finally(() => {
    if (state.reloginInflight === promise) state.reloginInflight = null;
  });
  state.reloginInflight = promise;
  return promise;
}

function armNoTickWatchdog(cfg, ws, WebSocketImpl) {
  if (state.watchdogTimer) clearTimeout(state.watchdogTimer);
  const delay = state.watchdogDelay || NO_TICK_WATCHDOG_MS;
  state.watchdogTimer = setTimeout(() => {
    if (state.stopping || state.ws !== ws) return;
    if (state.lastTickAt && Date.now() - state.lastTickAt < NO_TICK_WATCHDOG_MS) {
      // Ticks are flowing: keep a cheap periodic check so a socket that dies
      // silently is still noticed, but never touch the connection.
      state.watchdogDelay = NO_TICK_WATCHDOG_MS;
      armNoTickWatchdog(cfg, ws, WebSocketImpl);
      return;
    }
    state.watchdogFires += 1;
    state.watchdogDelay = nextWatchdogDelay(delay);
    log('no ticks', delay / 1000 + 's after subscribe; next check in',
      state.watchdogDelay / 1000 + 's');
    try { ws.close(); } catch {}
    rewarmOrReconnect(cfg, WebSocketImpl);
  }, delay);
  if (state.watchdogTimer.unref) state.watchdogTimer.unref();
}

function connectStream(cfg, WebSocketImpl = globalThis.WebSocket) {
  if (state.stopping) return;
  if (typeof WebSocketImpl === 'undefined') {
    log('FATAL: global WebSocket unavailable; use Node >= 22');
    return;
  }
  // One stream at a time: a re-warm closes the old socket and reconnects,
  // and the close handler would otherwise race it with a second socket.
  if (state.reconnectTimer) {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
  }
  if (state.ws) {
    try { state.ws.close(); } catch {}
    state.ws = null;
    state.wsOpen = false;
  }
  ensureSession(cfg).then((sess) => {
    if (state.stopping) return;
    const ws = new WebSocketImpl(
      TICKERALL_WS + '?token=' + encodeURIComponent(cfg.key)
    );
    state.ws = ws;
    state.wsOpen = false;

    ws.addEventListener('open', () => {
      state.wsOpen = true;
      state.reconnectAttempt = 0;
      log('stream open; subscribing', cfg.symbols.length, 'symbols');
      ws.send(JSON.stringify({
        type: 'subscribe',
        channels: [{
          kind: 'ticks',
          accountId: sess.accountId,
          symbols: cfg.symbols,
        }],
      }));
      armNoTickWatchdog(cfg, ws, WebSocketImpl);
    });

    ws.addEventListener('message', (ev) => {
      let frame;
      try { frame = JSON.parse(String(ev.data)); } catch {
        state.lastFrameType = 'non-json';
        state.lastFrameAt = Date.now();
        return;
      }
      state.lastFrameType = frame.type || (frame.stale ? 'stale-tick' : 'unknown');
      state.lastFrameCode = frame.code || frame.error || null;
      state.lastFrameAt = Date.now();

      if (frame.type === 'tick' || frame.stale === true) {
        acceptTick(frame);
        return;
      }
      if (frame.type === 'error' || frame.code) {
        const code = String(frame.code || frame.error || 'STREAM_ERROR');
        log('stream error frame', code, scrub(frame.message || '', cfg));
        if (/NOT_HOT/.test(code)) {
          // Cooled session: relogin once, then reconnect + resubscribe.
          try { ws.close(); } catch {}
          reloginAndReconnect(cfg, WebSocketImpl);
        } else if (code === 'STREAM_DROPPED' || code === 'INTERNAL') {
          try { ws.close(); } catch {} // close handler reconnects
        }
        return;
      }
      // subscribed / ack / event frames: recorded above, nothing to do.
      if (frame.type === 'subscribed' || frame.type === 'ack') {
        let ack = scrub(JSON.stringify(frame), cfg);
        if (state.accountId) ack = ack.split(state.accountId).join('[account]');
        state.lastAck = ack;
        const unk = frame.unknown || frame.unknownSymbols ||
          frame.rejected || frame.invalid || null;
        if (unk) state.unknownSymbols = unk;
        log('subscribe acknowledged');
      }
    });

    ws.addEventListener('error', () => {
      log('stream websocket error event');
    });

    ws.addEventListener('close', (ev) => {
      state.wsOpen = false;
      if (state.ws === ws) state.ws = null;
      if (state.stopping) return;
      const wait = backoffMs(state.reconnectAttempt++);
      log('stream closed', ev && ev.code, 'reconnecting in', wait, 'ms');
      state.reconnectTimer = setTimeout(
        () => connectStream(cfg, WebSocketImpl), wait
      );
      if (state.reconnectTimer.unref) state.reconnectTimer.unref();
    });
  }).catch((e) => {
    log('session failed:', scrub(e.message, cfg));
    if (state.stopping) return;
    const wait = backoffMs(state.reconnectAttempt++);
    state.reconnectTimer = setTimeout(
      () => connectStream(cfg, WebSocketImpl), wait
    );
    if (state.reconnectTimer.unref) state.reconnectTimer.unref();
  });
}

function reloginAndReconnect(cfg, WebSocketImpl = globalThis.WebSocket) {
  if (state.reloginInflight) return state.reloginInflight;
  // Re-warming means a real POST /v1/sessions: attaching by id alone cannot
  // bring a cooled connection back, so force it whenever we hold credentials.
  const canRelogin = !!(cfg.server && cfg.account && cfg.password);
  if (canRelogin) state.accountId = null;
  const promise = ensureSession(cfg, canRelogin)
    .catch((e) => log('relogin failed:', scrub(e.message, cfg)))
    .finally(() => {
      state.reloginInflight = null;
      if (!state.stopping) connectStream(cfg, WebSocketImpl);
    });
  state.reloginInflight = promise;
  return promise;
}

/* ---------------- HTTP API ---------------- */
function secretOk(req, cfg) {
  if (!cfg.relaySecret) return false; // fail closed: no secret, no prices
  const given = String(req.headers['x-relay-secret'] || '');
  const a = Buffer.from(given);
  const b = Buffer.from(cfg.relaySecret);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
  });
  res.end(text);
}

async function handleCandles(cfg, url, res, fetchImpl = fetch) {
  const symbol = String(url.searchParams.get('symbol') || '').toUpperCase();
  const timeframe = String(url.searchParams.get('timeframe') || 'H1').toUpperCase();
  const hours = Math.min(175200, Math.max(1,
    Number(url.searchParams.get('hours')) || 168));
  if (!symbol) return sendJson(res, 400, { error: 'symbol required' });
  const cacheKey = symbol + '|' + timeframe + '|' + hours;
  const hit = state.candleCache.get(cacheKey);
  if (hit && Date.now() - hit.at < 30000) {
    return sendJson(res, 200, { ...hit.body, cached: true });
  }
  const sess = await ensureSession(cfg, false, fetchImpl);
  const qs = 'symbol=' + encodeURIComponent(symbol) +
    '&timeframe=' + encodeURIComponent(timeframe) +
    '&hours=' + hours;
  const d = await taFetch(
    cfg,
    '/v1/accounts/' + encodeURIComponent(sess.accountId) + '/candles?' + qs,
    {}, false, fetchImpl
  );
  const body = {
    symbol: d.symbol || symbol,
    timeframe,
    provider: 'TickerAll (MT5 broker)',
    candles: d.candles || [],
    coverage: d.coverage || null,
    truncated: d.truncated === true,
    timestamp: Date.now(),
  };
  state.candleCache.set(cacheKey, { at: Date.now(), body });
  if (state.candleCache.size > 200) {
    state.candleCache.delete(state.candleCache.keys().next().value);
  }
  return sendJson(res, 200, body);
}

const TEST_ALERT_MIN_INTERVAL_MS = 60000; // 1/min: proof, not a spam cannon

function createServer(cfg, deps = {}) {
  const fetchImpl = deps.fetch || fetch;
  const nowImpl = deps.now || Date.now;
  let lastTestAlertAt = 0;
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/health') {
        return sendJson(res, 200, {
          ok: true,
          service: 'tickerall-relay',
          uptimeSec: Math.round((Date.now() - state.startedAt) / 1000),
          streamOpen: state.wsOpen,
          symbolsSubscribed: cfg.symbols.length,
          symbolsWithTicks: state.ticks.size,
          lastTickAgeSec: state.lastTickAt
            ? Math.round((Date.now() - state.lastTickAt) / 1000) : null,
          lastFrameType: state.lastFrameType,
          lastFrameCode: state.lastFrameCode,
          accountAttached: !!state.accountId,
          accountHot: state.accountHot,
          accountStatus: state.accountStatus,
          sessionAgeSec: state.sessionAt
            ? Math.round((Date.now() - state.sessionAt) / 1000) : null,
          alwaysHot: state.alwaysHot,
          lastAck: state.lastAck,
          unknownSymbols: state.unknownSymbols,
          noTickWatchdogFires: state.watchdogFires,
          noTickWatchdogDelaySec: Math.round(
            (state.watchdogDelay || NO_TICK_WATCHDOG_MS) / 1000),
          history: historyHealth(),
          watcher: state.watcher ? state.watcher.health()
            : { enabled: false,
                reason: (cfg.watcher && cfg.watcher.reason) ||
                  'watcher not started',
                engineHash: ENGINE_HASH },
          demoFutures: state.demoFutures ? state.demoFutures.health()
            : { enabled: false, reason: 'demo futures watcher not started' },
          configured: {
            key: !!cfg.key,
            accountId: !!cfg.accountId,
            credentials: !!(cfg.server && cfg.account && cfg.password),
            relaySecret: !!cfg.relaySecret,
            telegram: !!(cfg.watcher && cfg.watcher.enabled),
          },
        });
      }
      if (!secretOk(req, cfg)) {
        return sendJson(res, 401, {
          error: 'unauthorized: send header x-relay-secret',
        });
      }
      if (url.pathname === '/symbols') {
        // Broker-native symbol list (secret): verify exact crypto naming
        // before trusting BASEUSD guesses. Returns names only.
        const sess = await ensureSession(cfg, false, fetchImpl);
        const d = await taFetch(cfg, '/v1/accounts/' +
          encodeURIComponent(sess.accountId) + '/symbols', {}, false, fetchImpl);
        const raw = Array.isArray(d) ? d : (d.symbols || d.data || d.items || d.results || []);
        const names = raw.map((e) => typeof e === 'string' ? e : (e.symbol || e.name || e.ticker)).filter(Boolean);
        const filter = String(url.searchParams.get('filter') || '').toUpperCase();
        return sendJson(res, 200, { count: names.length,
          symbols: filter ? names.filter((n) => n.toUpperCase().includes(filter)) : names,
          subscribed: cfg.symbols, unknownSymbols: state.unknownSymbols });
      }
      if (url.pathname === '/test-alert') {
        // Secret already enforced above, same as /quote. Sends through
        // the watcher's own sender so the whole Telegram path (token,
        // chat id, bot started) is proven, market open or not.
        if (req.method !== 'POST') {
          return sendJson(res, 405, { ok: false, error: 'POST required' });
        }
        const watcher = deps.watcher || state.watcher;
        if (!cfg.watcher || !cfg.watcher.enabled) {
          return sendJson(res, 503, {
            ok: false,
            error: 'watcher disabled: ' +
              ((cfg.watcher && cfg.watcher.reason) || 'not configured'),
            reason: (cfg.watcher && cfg.watcher.reason) || 'not configured',
          });
        }
        if (!watcher || typeof watcher.sendTestAlert !== 'function') {
          return sendJson(res, 503, {
            ok: false, error: 'watcher not started',
            reason: 'watcher not started',
          });
        }
        const now = nowImpl();
        const waitMs = TEST_ALERT_MIN_INTERVAL_MS - (now - lastTestAlertAt);
        if (lastTestAlertAt && waitMs > 0) {
          return sendJson(res, 429, {
            ok: false,
            error: 'rate limited: one test alert per minute',
            retryAfterSec: Math.ceil(waitMs / 1000),
          });
        }
        lastTestAlertAt = now; // attempts count too: failures can't spam
        try {
          const r = await watcher.sendTestAlert(now);
          return sendJson(res, 200, {
            ok: true,
            telegramMessageId: r.telegramMessageId,
            timestamp: now,
          });
        } catch (e) {
          return sendJson(res, 502, {
            ok: false, error: scrub(e.message || e, cfg),
          });
        }
      }
      if (url.pathname === '/quote') {
        const symbol = String(url.searchParams.get('symbol') || '').toUpperCase();
        const view = quoteView(state.ticks.get(symbol));
        if (!view) {
          return sendJson(res, 404, {
            error: 'no tick yet for ' + symbol,
            symbol,
            subscribed: cfg.symbols.includes(symbol),
            streamOpen: state.wsOpen,
          });
        }
        return sendJson(res, 200, view);
      }
      if (url.pathname === '/quotes') {
        const list = String(url.searchParams.get('symbols') || '')
          .split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
        const symbols = list.length ? list : cfg.symbols;
        const quotes = {};
        const missing = [];
        for (const s of symbols) {
          const view = quoteView(state.ticks.get(s));
          if (view) quotes[s] = view; else missing.push(s);
        }
        return sendJson(res, 200, {
          quotes, missing, timestamp: Date.now(),
          provider: 'TickerAll (MT5 broker)',
        });
      }
      if (url.pathname === '/history') {
        const symbol = String(url.searchParams.get('symbol') || '')
          .toUpperCase();
        const timeframe = String(url.searchParams.get('timeframe') || 'M1')
          .toUpperCase();
        if (!symbol) return sendJson(res, 400, { error: 'symbol required' });
        if (!HISTORY_TIMEFRAMES.includes(timeframe)) {
          return sendJson(res, 400, {
            error: 'timeframe must be one of ' + HISTORY_TIMEFRAMES.join(' '),
          });
        }
        const limit = Math.min(50000, Math.max(1,
          Number(url.searchParams.get('limit')) || 1000));
        const all = readHistoryBars(symbol, timeframe);
        const bars = all.slice(-limit);
        const store = state.history;
        const forming = store
          ? store.open.get(historyKey(symbol, timeframe)) || null : null;
        return sendJson(res, 200, {
          symbol,
          timeframe,
          provider: 'TickerAll relay (persisted broker bars)',
          candles: bars,
          forming,
          coverage: {
            from: all.length ? all[0].t : null,
            to: all.length ? all[all.length - 1].t : null,
            count: all.length,
            returned: bars.length,
          },
          persistent: !!(store && store.writable),
          bucketTimezone: HISTORY_BUCKET_TIMEZONE,
          note: HISTORY_TZ_NOTE,
          timestamp: Date.now(),
        });
      }
      if (url.pathname === '/candles') {
        return await handleCandles(cfg, url, res, fetchImpl);
      }
      return sendJson(res, 404, { error: 'not found' });
    } catch (e) {
      log('request error:', scrub(e.message, cfg));
      return sendJson(res, e.status || 502, {
        error: scrub(e.message, cfg),
        code: e.code || null,
        upstreamStatus: e.status || null,
      });
    }
  });
}

function main() {
  const cfg = config();
  if (!cfg.key) log('WARNING: TICKERALL_KEY not set; stream will fail');
  if (!cfg.relaySecret) {
    log('WARNING: RELAY_SECRET not set; price endpoints fail closed (401)');
  }
  initHistory(cfg);
  // Always-on Telegram setup watcher: reads persisted closed bars,
  // runs the bundled engine, alerts only on fresh confirmed setups.
  // Disabled cleanly (health says why) without Telegram env vars.
  // Created before listen so /test-alert never races a missing watcher.
  state.watcher = createWatcher(cfg.watcher, {
    getBars: (symbol, historyTf) => historyTf === 'M3'
      ? aggregateBars(readHistoryBars(symbol, 'M1'), 'M3')
      : readHistoryBars(symbol, historyTf),
    getTick: (symbol) => state.ticks.get(symbol) || null,
    // Startup message reports history depth/persistence at boot.
    getHistoryInfo: () => {
      const h = historyHealth();
      return h.enabled
        ? { totalBars: h.totalBars, persistent: h.persistent } : null;
    },
    log, logError,
  });
  const server = createServer(cfg);
  server.listen(cfg.port, () => {
    log('listening on port', cfg.port, 'symbols:', cfg.symbols.join(','));
  });
  connectStream(cfg);
  state.demoFutures = createDemoFutures(cfg.demoFutures, { log, logError });
  state.watcher.start();
  state.demoFutures.start();
  // Fill pre-boot gaps from upstream M1 candles in the background.
  seedHistory(cfg).catch((e) => log('history seed error:', scrub(e.message, cfg)));

  const shutdown = (signal) => {
    log('shutdown', signal);
    state.stopping = true;
    if (state.watcher) state.watcher.stop();
    if (state.demoFutures) state.demoFutures.stop();
    if (state.reconnectTimer) clearTimeout(state.reconnectTimer);
    try { if (state.ws) state.ws.close(); } catch {}
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

if (require.main === module) main();

module.exports = {
  config, state, acceptTick, quoteView, secretOk, backoffMs,
  ensureSession, accountHotState, tryAlwaysHot, taFetch, createServer, connectStream,
  armNoTickWatchdog, rewarmOrReconnect, nextWatchdogDelay,
  initHistory, ingestTickHistory, appendHistoryBar, mergeHistoryBars,
  readHistoryBars, aggregateBars, bucketStart, seedHistory, historyHealth,
  parseUpstreamCandles, HISTORY_TIMEFRAMES, HISTORY_TF_MS, scrub,
  createWatcher, watcherConfig,
  DEFAULT_SYMBOLS, NO_TICK_WATCHDOG_MS, MAX_WATCHDOG_MS,
  TEST_ALERT_MIN_INTERVAL_MS,
};
