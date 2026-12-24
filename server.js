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

const TICKERALL_BASE = 'https://api.tickerall.com';
const TICKERALL_WS = 'wss://api.tickerall.com/v1/stream';
const DEFAULT_SYMBOLS =
  'EURUSD,GBPUSD,USDJPY,AUDUSD,USDCAD,USDCHF,NZDUSD,EURGBP,EURJPY,' +
  'GBPJPY,XAUUSD,XAGUSD,NAS100,SPX500,US30,USOIL,UKOIL,BTCUSD,ETHUSD';

function config(env = process.env) {
  return {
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
  };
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
  stopping: false,
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function log(...args) {
  console.log(new Date().toISOString(), '[relay]', ...args);
}
function scrub(text, cfg) {
  let s = String(text == null ? '' : text);
  for (const secret of [cfg.key, cfg.password, cfg.relaySecret]) {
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

function createServer(cfg, deps = {}) {
  const fetchImpl = deps.fetch || fetch;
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
          configured: {
            key: !!cfg.key,
            accountId: !!cfg.accountId,
            credentials: !!(cfg.server && cfg.account && cfg.password),
            relaySecret: !!cfg.relaySecret,
          },
        });
      }
      if (!secretOk(req, cfg)) {
        return sendJson(res, 401, {
          error: 'unauthorized: send header x-relay-secret',
        });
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
  const server = createServer(cfg);
  server.listen(cfg.port, () => {
    log('listening on port', cfg.port, 'symbols:', cfg.symbols.join(','));
  });
  connectStream(cfg);

  const shutdown = (signal) => {
    log('shutdown', signal);
    state.stopping = true;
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
  DEFAULT_SYMBOLS, NO_TICK_WATCHDOG_MS, MAX_WATCHDOG_MS,
};
