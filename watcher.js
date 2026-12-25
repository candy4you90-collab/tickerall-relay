'use strict';
/*
 * Always-on Telegram setup watcher (relay-side).
 *
 * Runs inside the relay process, which is already always-on and already
 * holds the TickerAll session, so it adds no new host, cron job, or
 * database: the loop reads the relay's own persisted closed bars, runs
 * the bundled Elliott engine (engine.js — a copy of the app's
 * js/engine.js, see README "Engine sync"), and sends a Telegram message
 * only for a confirmed signal at/above threshold on fresh data.
 *
 * Honesty rules mirror the app: closed candles only, score threshold
 * (main 70 / scalping 65), several confirmations present, minimum R:R
 * (main 1:2 / scalping 1.25), scalping ATR floor + spread gates, and a
 * hard block on stale ticks / closed market. No signal is ever sent
 * from old bars after a restart: freshness is checked every run.
 *
 * Disabled cleanly when TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID are
 * absent: no loop, /health reports watcher:{enabled:false,reason}.
 * The token and chat id are never logged and are scrubbed from errors.
 * No orders are placed; alerts are information only.
 *
 * On boot with Telegram configured, one startup message is sent through
 * the same sender as real alerts (WATCH_STARTUP_MESSAGE=0 disables):
 * if it never arrives, the token/chat-id/bot-started chain is broken
 * and that is known within a minute, without handling the relay secret
 * that POST /test-alert requires for deliberate tests.
 */
const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');

// Engine version visibility: sha256 of the bundled engine.js computed
// once at startup. /health exposes the first 12 chars so drift vs the
// app's js/engine.js is visible (compare: sha256sum js/engine.js).
const ENGINE_HASH = (() => {
  try {
    return crypto.createHash('sha256')
      .update(fs.readFileSync(path.join(__dirname, 'engine.js')))
      .digest('hex').slice(0, 12);
  } catch { return null; }
})();

// The 17 relay symbols (app universe). BTCUSD/ETHUSD ticks are relayed
// for quoting but are not watched by default; add via WATCH_SYMBOLS.
const DEFAULT_WATCH_SYMBOLS = [
  'EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'USDCAD', 'USDCHF', 'NZDUSD',
  'EURGBP', 'EURJPY', 'GBPJPY', 'XAUUSD', 'XAGUSD', 'NAS100', 'SPX500',
  'US30', 'USOIL', 'UKOIL',
];

// App timeframe label -> persisted history timeframe + length.
// 3m is aggregated from persisted M1 by the bar provider in server.js.
const WATCH_TIMEFRAMES = {
  '1m': { historyTf: 'M1', ms: 60000, scalping: true, scalpKey: '1MIN' },
  '3m': { historyTf: 'M3', ms: 180000, scalping: true, scalpKey: '3M' },
  '5m': { historyTf: 'M5', ms: 300000, scalping: true, scalpKey: '5M' },
  '15m': { historyTf: 'M15', ms: 900000, scalping: false },
  '30m': { historyTf: 'M30', ms: 1800000, scalping: false },
  '1H': { historyTf: 'H1', ms: 3600000, scalping: false },
  '4H': { historyTf: 'H4', ms: 14400000, scalping: false },
  '1D': { historyTf: 'D1', ms: 86400000, scalping: false },
};
// Higher timeframe used for bias context (neutral when unavailable —
// HTF bias confirms or stays silent, it is never fabricated).
const HTF_FOR = {
  '1m': '15m', '3m': '30m', '5m': '1H', '15m': '1H',
  '30m': '4H', '1H': '4H', '4H': '1D', '1D': null,
};

function parseTf(raw) {
  const s = String(raw || '').trim();
  const upper = s.toUpperCase();
  const aliases = {
    M1: '1m', M3: '3m', M5: '5m', M15: '15m', M30: '30m',
    H1: '1H', H4: '4H', D1: '1D', '1MIN': '1m',
  };
  if (aliases[upper]) return aliases[upper];
  if (WATCH_TIMEFRAMES[s]) return s;
  const lower = s.toLowerCase();
  if (WATCH_TIMEFRAMES[lower]) return lower;
  return null;
}

function num(env, name, fallback, min, max) {
  const v = Number(env[name]);
  if (!isFinite(v)) return fallback;
  return Math.min(max, Math.max(min, v));
}

function watcherConfig(env = process.env, subscribedSymbols = []) {
  const token = env.TELEGRAM_BOT_TOKEN || '';
  const chatId = env.TELEGRAM_CHAT_ID || '';
  const symbols = env.WATCH_SYMBOLS
    ? env.WATCH_SYMBOLS.split(',').map((s) => s.trim().toUpperCase())
        .filter(Boolean)
    : DEFAULT_WATCH_SYMBOLS.filter(
        (s) => !subscribedSymbols.length || subscribedSymbols.includes(s));
  const tfsRaw = (env.WATCH_TFS || '1H,4H').split(',');
  const timeframes = [];
  const invalidTfs = [];
  for (const raw of tfsRaw) {
    const tf = parseTf(raw);
    if (tf && !timeframes.includes(tf)) timeframes.push(tf);
    else if (String(raw).trim()) invalidTfs.push(String(raw).trim());
  }
  const explicitlyOff = /^(0|false|off|no)$/i.test(
    String(env.WATCH_ENABLED || '').trim());
  let reason = null;
  if (explicitlyOff) reason = 'WATCH_ENABLED is off';
  else if (!token && !chatId) {
    reason = 'TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID not set';
  } else if (!token) reason = 'TELEGRAM_BOT_TOKEN not set';
  else if (!chatId) reason = 'TELEGRAM_CHAT_ID not set';
  else if (!symbols.length) reason = 'no watch symbols configured';
  else if (!timeframes.length) reason = 'no valid WATCH_TFS configured';
  return {
    enabled: !reason,
    reason,
    token,
    chatId,
    symbols,
    timeframes,
    invalidTfs,
    intervalSec: num(env, 'WATCH_INTERVAL_SEC', 300, 30, 86400),
    minScoreMain: num(env, 'WATCH_MIN_SCORE_MAIN', 70, 0, 100),
    minScoreScalping: num(env, 'WATCH_MIN_SCORE_SCALPING', 65, 0, 100),
    minRrMain: num(env, 'WATCH_MIN_RR_MAIN', 2, 0, 20),
    minRrScalping: num(env, 'WATCH_MIN_RR_SCALPING', 1.25, 0, 20),
    minConfirmations: num(env, 'WATCH_MIN_CONFIRMATIONS', 3, 0, 10),
    cooldownMin: num(env, 'WATCH_COOLDOWN_MIN', 240, 0, 10080),
    maxTickAgeSec: num(env, 'WATCH_MAX_TICK_AGE_SEC', 180, 10, 3600),
    bars: Math.round(num(env, 'WATCH_BARS', 500, 150, 5000)),
    // One startup message per boot proves the Telegram path without
    // the relay secret; WATCH_STARTUP_MESSAGE=0 (or off/false/no)
    // opts out. Any other value, or unset, leaves it on.
    startupMessage: !/^(0|false|off|no)$/i.test(
      String(env.WATCH_STARTUP_MESSAGE || '').trim()),
    dataDir: env.DATA_DIR || './data',
  };
}

function scrubWatcher(text, cfg) {
  let s = String(text == null ? '' : text);
  for (const secret of [cfg && cfg.token, cfg && cfg.chatId]) {
    if (secret) s = s.split(secret).join('[redacted]');
  }
  // Telegram error bodies/URLs can embed the bot token path segment.
  s = s.replace(/bot[0-9]+:[A-Za-z0-9_-]+/g, 'bot[redacted]');
  return s.slice(0, 500);
}

function decimalsFor(symbol) {
  const s = String(symbol || '').toUpperCase();
  if (s.endsWith('JPY')) return 3;
  if (s === 'XAUUSD') return 2;
  if (s === 'XAGUSD') return 3;
  if (/^[A-Z]{6}$/.test(s)) return 5; // FX pair
  return 2; // indices / oil
}
function fmtPrice(symbol, v) {
  return isFinite(v) ? Number(v).toFixed(decimalsFor(symbol)) : '—';
}

function formatAlert({ symbol, tf, result, now }) {
  const sig = result.signal;
  const lines = [
    'Elliott Wave AI — setup alert',
    symbol + ' ' + tf + ' ' + sig.direction +
      ' · score ' + result.score,
    'Entry ' + fmtPrice(symbol, sig.entry) +
      ' · SL ' + fmtPrice(symbol, sig.sl) +
      ' · TP ' + (sig.tp || []).map((t) => fmtPrice(symbol, t)).join(' / '),
    'R:R 1:' + (isFinite(sig.rr) ? Number(sig.rr).toFixed(2) : '—') +
      ' · confirmations ' + (result.present || []).length,
  ];
  if (result.present && result.present.length) {
    lines.push(result.present.slice(0, 4).join('; '));
  }
  lines.push(new Date(now).toISOString().replace('T', ' ').slice(0, 16) +
    ' UTC · closed-candle signal, UNVERIFIED strategy');
  lines.push('Not financial advice. No order placed.');
  return lines.join('\n');
}

// End-to-end Telegram path proof, usable while the market is closed:
// clearly labeled TEST, carries the live watcher config summary, and is
// sent through sendTelegram — the exact sender real alerts use — so a
// wrong chat id or a bot that was never started fails here, not at the
// next market open. Never counts as an alert and never touches dedupe.
function formatTestAlert(cfg, now) {
  return [
    'Elliott Wave AI — TEST alert',
    'This is a test of the Telegram alert path. Not a signal — ' +
      'no setup, no trade.',
    new Date(now).toISOString().replace('T', ' ').slice(0, 19) + ' UTC',
    'Watcher: ' + cfg.symbols.length + ' symbols (' +
      cfg.symbols.join(', ') + ') · ' + cfg.timeframes.join(', ') +
      ' · every ' + cfg.intervalSec + 's',
    'Thresholds: main ' + cfg.minScoreMain +
      ' / scalping ' + cfg.minScoreScalping +
      ' · engine ' + (ENGINE_HASH || 'unknown'),
    'Not financial advice. No order placed.',
  ].join('\n');
}

// Boot proof through the same sendTelegram as real alerts: config
// summary so a stale deploy is visible in the message itself, history
// depth/persistence when the server provides it, and the freshness
// line so a closed-market boot never reads as a signal promise.
function formatStartupMessage(cfg, now, history) {
  const lines = [
    'Elliott Wave AI — watcher started',
    'Relay restarted; Telegram alert path is live. Not a signal — ' +
      'no setup, no trade.',
    new Date(now).toISOString().replace('T', ' ').slice(0, 19) + ' UTC',
    'Watcher: ' + cfg.symbols.length + ' symbols (' +
      cfg.symbols.join(', ') + ') · ' + cfg.timeframes.join(', ') +
      ' · every ' + cfg.intervalSec + 's',
    'Thresholds: main ' + cfg.minScoreMain +
      ' / scalping ' + cfg.minScoreScalping +
      ' · engine ' + (ENGINE_HASH || 'unknown'),
  ];
  if (history && isFinite(history.totalBars)) {
    lines.push('History: ' +
      Number(history.totalBars).toLocaleString('en-US') + ' bars · ' +
      (history.persistent
        ? 'persistent volume'
        : 'IN-MEMORY ONLY (not persistent — check DATA_DIR volume)'));
  }
  lines.push('No signals until the market opens / data is fresh.');
  lines.push('Not financial advice. No order placed.');
  return lines.join('\n');
}

async function sendTelegram(cfg, text, fetchImpl = fetch) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 10000);
  try {
    const res = await fetchImpl(
      'https://api.telegram.org/bot' + cfg.token + '/sendMessage', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: cfg.chatId,
          text,
          disable_web_page_preview: true,
        }),
        signal: ctl.signal,
      });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.ok === false) {
      throw new Error('Telegram sendMessage failed: HTTP ' + res.status +
        ' ' + scrubWatcher(body.description || '', cfg));
    }
    return body;
  } catch (e) {
    throw new Error(scrubWatcher(e.message || e, cfg));
  } finally {
    clearTimeout(timer);
  }
}

/*
 * deps: {
 *   engine,                       // bundled Elliott engine (analyze, ...)
 *   getBars(symbol, historyTf),   // closed persisted bars, oldest first
 *   getTick(symbol),              // latest tick or null
 *   getHistoryInfo?,              // () -> {totalBars, persistent} | null
 *   fetchImpl?, now?, log?, logError?
 * }
 */
function createWatcher(cfg, deps = {}) {
  const engine = deps.engine || require('./engine.js');
  const getBars = deps.getBars || (() => []);
  const getTick = deps.getTick || (() => null);
  const getHistoryInfo = deps.getHistoryInfo || (() => null);
  const fetchImpl = deps.fetchImpl || fetch;
  const log = deps.log || (() => {});
  const logError = deps.logError || log;

  const state = {
    enabled: cfg.enabled,
    reason: cfg.reason,
    symbols: cfg.symbols,
    timeframes: cfg.timeframes,
    intervalSec: cfg.intervalSec,
    lastRunAt: null,
    lastRunMs: null,
    runs: 0,
    checked: 0,
    alertsSent: 0,
    lastAlertAt: null,
    lastError: null,
    persistent: false,
    running: false,
    // 'pending' until the once-per-boot attempt resolves, then
    // 'sent' / 'failed'; 'disabled' when opted out or watcher off.
    startupMessage: cfg.enabled && cfg.startupMessage
      ? 'pending' : 'disabled',
    startupMessageAt: null,
  };
  let startupAttempted = false;
  // Dedupe/cooldown, persisted in DATA_DIR so a redeploy cannot
  // re-alert the same setup. key -> {at, barT, direction, score}
  let sent = {};
  const stateFile = path.join(cfg.dataDir, 'watcher-state.json');

  function loadState() {
    try {
      const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        sent = parsed.sent && typeof parsed.sent === 'object'
          ? parsed.sent : {};
        state.alertsSent = Number(parsed.alertsSent) || 0;
        state.lastAlertAt = parsed.lastAlertAt || null;
      }
      state.persistent = true;
    } catch (e) {
      if (e.code === 'ENOENT') {
        state.persistent = true; // first run; created on first save
      } else {
        state.persistent = false;
        logError('WARNING: watcher state unreadable (' +
          scrubWatcher(e.code || e.message, cfg) +
          '); dedupe is IN-MEMORY ONLY and a restart may re-alert.');
      }
    }
  }
  function saveState() {
    try {
      fs.mkdirSync(cfg.dataDir, { recursive: true });
      const tmp = stateFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({
        sent, alertsSent: state.alertsSent,
        lastAlertAt: state.lastAlertAt,
      }));
      fs.renameSync(tmp, stateFile);
      state.persistent = true;
    } catch (e) {
      state.persistent = false;
      logError('WARNING: watcher state unwritable (' +
        scrubWatcher(e.code || e.message, cfg) +
        '); dedupe is IN-MEMORY ONLY and a restart may re-alert.');
    }
  }
  if (cfg.enabled) loadState();

  function closedBars(symbol, tf, now) {
    const spec = WATCH_TIMEFRAMES[tf];
    const all = getBars(symbol, spec.historyTf) || [];
    // Persisted bars are closed by construction; filter again so a
    // forming/seeded partial bar can never reach the engine.
    const closed = all.filter((b) => b && isFinite(b.t) &&
      b.t + spec.ms <= now);
    return closed.slice(-cfg.bars);
  }

  function htfBias(symbol, tf, now, cache) {
    const htf = HTF_FOR[tf];
    if (!htf) return 0;
    const key = symbol + '|' + htf;
    if (cache.has(key)) return cache.get(key);
    let bias = 0;
    try {
      const bars = closedBars(symbol, htf, now);
      if (bars.length >= 60) {
        const r = engine.analyze(bars, {
          minScore: 0, tfMs: WATCH_TIMEFRAMES[htf].ms, now, symbol,
        });
        bias = r && r.bias > 0.4 ? 1 : r && r.bias < -0.4 ? -1 : 0;
      }
    } catch { bias = 0; }
    cache.set(key, bias);
    return bias;
  }

  // Returns {alerted, reason} — reason explains every non-alert so
  // tests and logs can distinguish honest NO TRADE from breakage.
  async function checkOne(symbol, tf, now, cache) {
    const spec = WATCH_TIMEFRAMES[tf];
    const tick = getTick(symbol);
    if (!tick) return { alerted: false, reason: 'no tick yet' };
    const tickAgeSec = Math.max(0, (now - tick.timestamp) / 1000);
    if (tickAgeSec > cfg.maxTickAgeSec) {
      return { alerted: false, reason: 'stale tick (' +
        Math.round(tickAgeSec) + 's old)' };
    }
    const session = engine.sessionInfo
      ? engine.sessionInfo(new Date(now), symbol) : { fxOpen: true };
    if (session.fxOpen === false) {
      return { alerted: false, reason: 'market closed' };
    }
    const bars = closedBars(symbol, tf, now);
    if (bars.length < 60) {
      return { alerted: false, reason: 'insufficient history (' +
        bars.length + ' closed bars)' };
    }
    const lastBar = bars[bars.length - 1];
    if (now - (lastBar.t + spec.ms) > 2 * spec.ms) {
      return { alerted: false, reason: 'stale history (last closed ' +
        tf + ' bar ended ' +
        Math.round((now - lastBar.t - spec.ms) / 60000) + 'm ago)' };
    }
    const mid = (tick.bid + tick.ask) / 2;
    const spreadPct = mid > 0 && isFinite(tick.spread)
      ? (tick.spread / mid) * 100 : null;
    const minScore = spec.scalping
      ? cfg.minScoreScalping : cfg.minScoreMain;
    const minRR = spec.scalping ? cfg.minRrScalping : cfg.minRrMain;
    const result = engine.analyze(bars, {
      minScore, minRR, tfMs: spec.ms, now, symbol,
      htfBias: htfBias(symbol, tf, now, cache),
      spreadPct,
      dataStatus: 'LIVE',
      feedTimestamp: tick.timestamp,
      staleMs: cfg.maxTickAgeSec * 1000,
    });
    if (!result || !result.signal) {
      return { alerted: false, reason: 'no confirmed setup (score ' +
        (result ? result.score : '—') + ')' };
    }
    if (result.score < minScore) {
      return { alerted: false, reason: 'score ' + result.score +
        ' below threshold ' + minScore };
    }
    const confirmations = (result.present || []).length;
    if (confirmations < cfg.minConfirmations) {
      return { alerted: false, reason: 'only ' + confirmations +
        ' confirmations (< ' + cfg.minConfirmations + ')' };
    }
    if (spec.scalping && engine.scalpingGates) {
      const atrPct = result.price > 0
        ? (result.atr / result.price) * 100 : null;
      const { gates } = engine.scalpingGates({
        tf: spec.scalpKey, atrPct, spreadPct,
        htfBias: htfBias(symbol, tf, now, cache),
      });
      if (gates.length) return { alerted: false, reason: gates.join('; ') };
    }
    const key = symbol + '|' + tf + '|' + result.signal.direction;
    const prev = sent[key];
    if (prev && prev.barT === lastBar.t) {
      return { alerted: false, reason: 'already alerted for this bar' };
    }
    if (prev && now - prev.at < cfg.cooldownMin * 60000) {
      return { alerted: false, reason: 'cooldown (' +
        Math.ceil((cfg.cooldownMin * 60000 - (now - prev.at)) / 60000) +
        'm left)' };
    }
    const text = formatAlert({ symbol, tf, result, now });
    await sendTelegram(cfg, text, fetchImpl);
    sent[key] = {
      at: now, barT: lastBar.t,
      direction: result.signal.direction, score: result.score,
    };
    state.alertsSent += 1;
    state.lastAlertAt = new Date(now).toISOString();
    saveState();
    log('watcher alert sent:', symbol, tf, result.signal.direction,
      'score', result.score);
    return { alerted: true, reason: 'alert sent', text };
  }

  async function runOnce(now = Date.now()) {
    if (!cfg.enabled) return { ran: false, reason: cfg.reason };
    if (state.running) return { ran: false, reason: 'already running' };
    state.running = true;
    const started = Date.now();
    const summary = { ran: true, checked: 0, alerted: 0, errors: 0 };
    try {
      const cache = new Map();
      for (const symbol of cfg.symbols) {
        for (const tf of cfg.timeframes) {
          summary.checked += 1;
          try {
            const r = await checkOne(symbol, tf, now, cache);
            if (r.alerted) summary.alerted += 1;
          } catch (e) {
            summary.errors += 1;
            state.lastError = scrubWatcher(e.message || e, cfg);
            logError('watcher check failed:', symbol, tf, state.lastError);
          }
        }
      }
      state.lastRunAt = new Date(now).toISOString();
      state.runs += 1;
      state.checked += summary.checked;
      if (!summary.errors) state.lastError = null;
    } finally {
      state.lastRunMs = Date.now() - started;
      state.running = false;
    }
    return summary;
  }

  // Same sender, same config, same scrubbing as a real alert; only the
  // text differs. Throws a scrubbed Error on Telegram failure.
  async function sendTestAlert(now = Date.now()) {
    if (!cfg.enabled) {
      throw new Error('watcher disabled: ' + cfg.reason);
    }
    const text = formatTestAlert(cfg, now);
    const body = await sendTelegram(cfg, text, fetchImpl);
    const messageId = body && body.result &&
      isFinite(body.result.message_id) ? body.result.message_id : null;
    log('watcher TEST alert sent (message ' +
      (messageId == null ? 'id unknown' : messageId) + ')');
    return { ok: true, telegramMessageId: messageId, text };
  }

  // Exactly one attempt per boot, through the same sendTelegram as
  // real alerts. Never throws, never blocks start(), no retry: a
  // failure is logged scrubbed and lands in health lastError, and the
  // missing message on the phone is itself the signal to investigate.
  // Does not count as an alert and does not touch dedupe state.
  async function sendStartupMessage(now = Date.now()) {
    if (!cfg.enabled) return { sent: false, reason: cfg.reason };
    if (!cfg.startupMessage) {
      return { sent: false, reason: 'WATCH_STARTUP_MESSAGE is off' };
    }
    if (startupAttempted) {
      return { sent: false, reason: 'already attempted this boot' };
    }
    startupAttempted = true; // set before await: no concurrent double-send
    let history = null;
    try { history = getHistoryInfo(); } catch { history = null; }
    try {
      const text = formatStartupMessage(cfg, now, history);
      const body = await sendTelegram(cfg, text, fetchImpl);
      const messageId = body && body.result &&
        isFinite(body.result.message_id) ? body.result.message_id : null;
      state.startupMessage = 'sent';
      state.startupMessageAt = new Date(now).toISOString();
      log('watcher startup message sent (message ' +
        (messageId == null ? 'id unknown' : messageId) + ')');
      return { sent: true, telegramMessageId: messageId, text };
    } catch (e) {
      state.startupMessage = 'failed';
      state.lastError = scrubWatcher(e.message || e, cfg);
      logError('watcher startup message failed:', state.lastError);
      return { sent: false, reason: state.lastError };
    }
  }

  let timer = null;
  let started = false;
  function start() {
    if (!cfg.enabled) {
      log('watcher disabled:', cfg.reason);
      return null;
    }
    if (started) return timer; // idempotent: one loop, one startup msg
    started = true;
    log('watcher enabled:', cfg.symbols.length, 'symbols x',
      cfg.timeframes.join(','), 'every', cfg.intervalSec + 's',
      'thresholds main', cfg.minScoreMain,
      '/ scalping', cfg.minScoreScalping);
    // Fire-and-forget boot proof; sendStartupMessage never throws and
    // a Telegram outage must not delay or crash the relay.
    sendStartupMessage().catch((e) => logError(
      'watcher startup message failed:', scrubWatcher(e.message || e, cfg)));
    // First run shortly after boot (history seed may still be filling;
    // freshness + history gates keep it honest), then on interval.
    const first = setTimeout(() => {
      runOnce().catch((e) => logError('watcher run failed:',
        scrubWatcher(e.message || e, cfg)));
    }, 60000);
    if (first.unref) first.unref();
    timer = setInterval(() => {
      runOnce().catch((e) => logError('watcher run failed:',
        scrubWatcher(e.message || e, cfg)));
    }, cfg.intervalSec * 1000);
    if (timer.unref) timer.unref();
    return timer;
  }
  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
    started = false; // startupAttempted stays: once per boot, period
  }
  function health() {
    if (!cfg.enabled) return { enabled: false, reason: cfg.reason, engineHash: ENGINE_HASH };
    return {
      enabled: true,
      engineHash: ENGINE_HASH,
      symbols: cfg.symbols.length,
      timeframes: cfg.timeframes,
      intervalSec: cfg.intervalSec,
      thresholds: {
        main: cfg.minScoreMain, scalping: cfg.minScoreScalping,
      },
      lastRunAt: state.lastRunAt,
      lastRunMs: state.lastRunMs,
      runs: state.runs,
      checked: state.checked,
      alertsSent: state.alertsSent,
      lastAlertAt: state.lastAlertAt,
      startupMessage: state.startupMessage,
      startupMessageAt: state.startupMessageAt,
      lastError: state.lastError,
      dedupePersistent: state.persistent,
    };
  }

  return {
    runOnce, checkOne, sendTestAlert, sendStartupMessage,
    start, stop, health, state,
    config: cfg,
  };
}

module.exports = {
  ENGINE_HASH,
  createWatcher, watcherConfig, formatAlert, formatTestAlert,
  formatStartupMessage, sendTelegram,
  scrubWatcher, parseTf, DEFAULT_WATCH_SYMBOLS, WATCH_TIMEFRAMES,
};
