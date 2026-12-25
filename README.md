# TickerAll Relay

Always-on price relay for [TickerAll](https://tickerall.com/docs) (MT5/MT4
broker API). It holds **one permanent WebSocket** to TickerAll, subscribes to
your broker symbols, caches the latest tick per symbol, and serves
secret-protected HTTP quote/candle endpoints.

Built for a serverless app (e.g. on Vercel) that cannot hold a permanent
stream itself: the app asks this relay for prices instead of opening its own
stream per request.

**Read-only.** This service never places, changes, or closes orders. Use a
TickerAll **read-only** API key (`cf_api_…`).

## Endpoints

| Route | Secret required | Description |
|---|---|---|
| `GET /health` | No | Stream state, tick counts, last-tick age, config presence (no secret values) |
| `GET /quote?symbol=EURUSD` | Yes | Latest tick: `bid`, `ask`, `spread`, `last`, `timestamp`, `ageSec`, `seq`, `provider`, `status` (`REAL-TIME` ≤30s old, else `STALE`) |
| `GET /quotes?symbols=EURUSD,XAUUSD` | Yes | Batch quotes plus `missing` list (defaults to all subscribed symbols) |
| `GET /candles?symbol=EURUSD&timeframe=H1&hours=168` | Yes | Proxies TickerAll account candles (`M1 M5 M15 M30 H1 H4 D1 W1 MN1`), 30s cache |
| `GET /history?symbol=EURUSD&timeframe=M1&limit=1000` | Yes | Persisted bars built by the relay from its own tick stream (`M1 M5 M15 M30 H1 H4 D1`), plus `coverage {from,to,count,returned}` and the forming bar |
| `POST /test-alert` | Yes | Sends one clearly-labeled TEST Telegram message through the watcher's own sender (same code path as a real alert) to prove token/chat-id/bot-started end to end, market open or not. `200 {ok, telegramMessageId}`, `503` with reason when the watcher is disabled, `502` scrubbed Telegram error, rate-limited to 1/minute (`429`) |

Secret-protected routes require the header:

```
x-relay-secret: <RELAY_SECRET>
```

Wrong or missing secret returns `401`. If `RELAY_SECRET` is not set, price
endpoints fail closed.

## Environment variables

Set these on the host (Northflank → Service → Environment variables).
Never commit real values.

| Variable | Required | Value |
|---|---|---|
| `TICKERALL_KEY` | Yes | Read-only TickerAll API key, starts `cf_api_` |
| `TICKERALL_ACCOUNT_ID` | Recommended | Your already-connected TickerAll account ID; attaches without a fresh broker login |
| `BROKER` | Yes | `mt5` |
| `BROKER_SERVER` | Yes* | Your MT5 server, e.g. `MetaQuotes-Demo` |
| `BROKER_ACCOUNT` | Yes* | Your MT5 account number |
| `BROKER_PASSWORD` | Yes* | Your MT5 password (investor password works with a read-only key) |
| `SYMBOLS` | No | Comma-separated **broker-native** symbol names. Default: `EURUSD,GBPUSD,USDJPY,AUDUSD,USDCAD,USDCHF,NZDUSD,EURGBP,EURJPY,GBPJPY,XAUUSD,XAGUSD,NAS100,SPX500,US30,USOIL,UKOIL,BTCUSD,ETHUSD` |
| `RELAY_SECRET` | Yes | Long random shared secret; the calling app sends it as `x-relay-secret` |
| `PORT` | No | Injected by Northflank; defaults to `8080` locally |
| `DATA_DIR` | No | Directory for persisted candle JSONL files. Default `./data`. **On Northflank this must be a persistent volume mount** (see below) or history is lost on redeploy |
| `HISTORY_MAX_BARS` | No | Retention cap per symbol/timeframe. Default `100000` |
| `HISTORY_SEED_HOURS` | No | On boot, seed gaps from upstream M1 candles for this many hours. Default `168`; `0` disables |
| `TELEGRAM_BOT_TOKEN` | Watcher | Bot token from @BotFather. Watcher is disabled (health says why) until both Telegram vars are set. Never logged |
| `TELEGRAM_CHAT_ID` | Watcher | Chat id alerts are sent to. Never logged |
| `WATCH_ENABLED` | No | `off` disables the watcher even with Telegram vars set |
| `WATCH_SYMBOLS` | No | Comma-separated broker symbols to watch. Default: the 17 relay symbols (FX, metals, indices, oil; not BTCUSD/ETHUSD) intersected with `SYMBOLS` |
| `WATCH_TFS` | No | Comma-separated timeframes: `1m 3m 5m 15m 30m 1H 4H 1D` (or `M5 H1` style). Default `1H,4H`; add `5m` for scalping alerts |
| `WATCH_INTERVAL_SEC` | No | Seconds between watcher runs. Default `300` |
| `WATCH_MIN_SCORE_MAIN` | No | Main-timeframe score threshold. Default `70` |
| `WATCH_MIN_SCORE_SCALPING` | No | Scalping (1m/3m/5m) score threshold. Default `65` |
| `WATCH_MIN_RR_MAIN` / `WATCH_MIN_RR_SCALPING` | No | Minimum R:R. Defaults `2` / `1.25` |
| `WATCH_MIN_CONFIRMATIONS` | No | Minimum engine confirmations present. Default `3` |
| `WATCH_COOLDOWN_MIN` | No | Minutes before the same symbol/timeframe/direction can alert again. Default `240`. The same closed bar never alerts twice |
| `WATCH_MAX_TICK_AGE_SEC` | No | Hard stale block: no alert if the last tick is older. Default `180` |
| `WATCH_BARS` | No | Closed bars fed to the engine per check. Default `500` |
| `WATCH_STARTUP_MESSAGE` | No | One Telegram startup message per boot when the watcher is configured (symbols, timeframes, thresholds, interval, engine hash, history bars/persistence). Set `0` to disable |

\* Broker credentials are required to create/re-warm a session when the
account cools (`409 BROKER_ACCOUNT_NOT_HOT`), even if
`TICKERALL_ACCOUNT_ID` is set.

## Deploy on Northflank

1. Create a new **Service** → **Combined service** (build + deploy).
2. Source: this GitHub repository, branch `main`, build type **Dockerfile**
   (repo root). No build command needed.
3. Port: expose the port Northflank injects via `PORT` (HTTP). Northflank
   detects it from the Dockerfile `EXPOSE`/runtime env; set the service port
   to the same value if asked.
4. Add every environment variable from the table above as **secret**
   runtime variables.
5. Deploy. Then open `https://<your-northflank-domain>/health` — expect
   `"ok": true`, `"streamOpen": true`, and `lastTickAgeSec` small.
6. Test a quote:

   ```bash
   curl -H "x-relay-secret: $RELAY_SECRET" \
     "https://<your-northflank-domain>/quote?symbol=EURUSD"
   ```

7. Point your app at the relay: give the app the relay base URL and the same
   `RELAY_SECRET` (server-side env there too), and have it call `/quote`,
   `/quotes`, and `/candles` instead of streaming directly.

Keep the service at **1 replica** — one permanent stream is the point;
replicas would each open their own broker session.

## Run locally

```bash
cp .env.example .env   # fill in real values; .env is gitignored
set -a; . ./.env; set +a
npm start
curl localhost:8080/health
```

Requires Node ≥ 20 (22+ recommended; the Dockerfile pins `node:22-alpine`
for the built-in global `WebSocket`). Zero npm dependencies.

## Tests

```bash
npm test
```

Mocked tests cover secret auth, tick acceptance/sequence dedupe, quote age
and staleness, health/quote/batch/candle endpoints, account-id attach
without login, and 409 `BROKER_ACCOUNT_NOT_HOT` relogin-retry.

## Behavior notes

- Session is created once (or attached via `TICKERALL_ACCOUNT_ID`), polled
  until the broker connection is hot, and always-hot is attempted once.
- Stream drops reconnect with exponential backoff (1s → 30s cap) and
  re-subscribe. `NOT_HOT` frames trigger one session re-warm + resubscribe.
- Tick sequence gaps/resets are detected per TickerAll docs; duplicate or
  old-run ticks are ignored.
- Upstream errors log status code and body (secrets scrubbed) so timeout
  vs 409 vs 5xx is visible in host logs.
- Graceful shutdown on `SIGTERM`/`SIGINT`.

## Candle persistence

The relay builds bars from its own tick stream: M1 from ticks (bid prices,
matching MT5 candle convention), aggregated to M5/M15/M30/H1/H4/D1 in UTC
buckets. Closed bars append to JSONL files under `DATA_DIR`, one file per
symbol/timeframe (`EURUSD_M1.jsonl`). On boot it seeds the pre-boot gap
from upstream M1 candles (`HISTORY_SEED_HOURS`) and derives aggregates.
`GET /history` serves the persisted bars with coverage, plus
`bucketTimezone: "UTC"` and a `note` caveat in every response: H4/D1
buckets are UTC, not broker server time — do not mix with broker daily
bars without alignment. `/health` reports per-symbol/timeframe counts
under `history` (no account ID).

Storage is small: ~90 bytes/bar, M1 ≈ 2.9 MB per symbol-month, all
timeframes ≈ 3.6 MB per symbol-month (~70 MB/month for 19 symbols),
bounded by `HISTORY_MAX_BARS` retention per series.

**Northflank volume step (required for durability):** the container
filesystem is ephemeral — without a volume, history resets on every
redeploy/restart. In Northflank: Service → **Volumes** → add a persistent
volume (1 GB is years of headroom), mount it e.g. at `/data`, set
`DATA_DIR=/data`, redeploy, then check `/health` shows
`history.persistent: true` and counts growing. Keep **1 replica**: two
replicas would double-write the same files. If `DATA_DIR` is unwritable
(or a write fails mid-run) the relay degrades to in-memory bars and logs
a loud `WARNING: … IN-MEMORY ONLY …` on stderr at startup/write failure,
repeated verbatim in `/health` `history.error` with `persistent: false` —
never a silent reset. Quoting and streaming are never affected.

## Telegram setup watcher (always-on alerts)

The relay is already always-on and already holds the broker session, so
the watcher runs **inside this process** — no cron job, queue, database,
or extra host, and no extra cost on the current plan. Every
`WATCH_INTERVAL_SEC` (default 5 minutes) it reads the relay's own
persisted **closed** bars for each watch symbol/timeframe, runs the
bundled Elliott engine (`engine.js`), and sends one Telegram message
only when all of these hold:

- engine signal present, score ≥ threshold (main 70 / scalping 65),
  ≥ `WATCH_MIN_CONFIRMATIONS` confirmations, R:R ≥ minimum
  (main 1:2 / scalping 1.25), scalping ATR-floor and spread gates pass;
- data fresh: last tick within `WATCH_MAX_TICK_AGE_SEC`, market open,
  last closed bar current — a restart after downtime never alerts from
  old bars;
- not a repeat: same closed bar never alerts twice, and the same
  symbol/timeframe/direction is cooled down for `WATCH_COOLDOWN_MIN`.
  Dedupe state persists in `DATA_DIR/watcher-state.json`, so redeploys
  cannot re-alert the same setup.

Message: symbol, timeframe, direction, score, entry, SL, TP ladder,
R:R, confirmations, and "Not financial advice. No order placed."
Alerts are information only; nothing is traded.

Setup: create a bot with @BotFather, message it once, get your chat id
(e.g. via `https://api.telegram.org/bot<token>/getUpdates`), then set
`TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` as secret env vars and
redeploy. Until both are set the watcher is disabled and `/health`
reports `watcher: {enabled: false, reason: ...}`; once running it
reports symbols/timeframes, thresholds, `lastRunAt`, `alertsSent`,
`lastAlertAt`, scrubbed `lastError`, and `dedupePersistent`. The token
and chat id are scrubbed from logs, errors, and `/health` like every
other secret. To include scalping alerts, set `WATCH_TFS=5m,1H,4H`
(3m is aggregated from persisted M1).

Every boot with Telegram configured, the watcher sends **one startup
message** through the same sender as real alerts — symbols,
timeframes, thresholds, interval, engine hash, history bars and
persistence, and "No signals until the market opens / data is fresh."
That proves BotFather → token → chat id → phone on every restart
without anyone handling the relay secret: if the chat id is wrong or
the bot was never started, the message simply never arrives and you
know within a minute. A failed attempt is logged scrubbed, shows as
`watcher.startupMessage: "failed"` with `lastError` in `/health`
(`"sent"`/`"pending"`/`"disabled"` otherwise), is never retried, and
never blocks or crashes the relay. It does not count as an alert and
does not touch dedupe. `WATCH_STARTUP_MESSAGE=0` disables it.

For a deliberate test later, prove the Telegram path on demand — a
wrong chat id or a bot that was never started should fail today, not
at the first setup:

```bash
curl -X POST -H "x-relay-secret: $RELAY_SECRET" \
  "https://<your-northflank-domain>/test-alert"
# -> {"ok":true,"telegramMessageId":123,"timestamp":...}
```

The TEST message carries the live watcher config (symbols, timeframes,
thresholds, engine hash) and says "Not a signal". It does not count as
an alert and does not touch dedupe state.

### Engine sync (important)

`engine.js` in this repo is a **copy** of the Elliott Wave AI app's
`js/engine.js` — the relay cannot import from the app repo. Whenever
the app engine changes (scoring, gates, levels), re-copy it before
deploying the relay, or watcher alerts will silently use the old rules:

```bash
cp <elliott-wave-ai-pro>/js/engine.js ./engine.js
npm test   # bundled-engine smoke test must pass
```

The copy is byte-identical to the app file, so `diff` against the app
checkout shows immediately whether the relay is behind. Drift is also
visible live: `/health` `watcher.engineHash` is the first 12 chars of
the sha256 of the bundled `engine.js`, computed at startup — compare
with `sha256sum <elliott-wave-ai-pro>/js/engine.js`.
