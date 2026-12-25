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
