# predicted-forex-week-01

[![make.fun · predicted-forex-week-01](https://make.fun/badge/predicted-forex-week-01.svg)](https://make.fun/bounty/predicted-forex-week-01?ref=e6t2yqk1&utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![rank](https://make.fun/badge/predicted-forex-week-01/Past-Tang/predicted-forex-week-01/rank.svg)](https://make.fun/bounty/predicted-forex-week-01/leaderboard?ref=e6t2yqk1&utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![reward](https://make.fun/badge/predicted-forex-week-01/Past-Tang/predicted-forex-week-01/reward.svg)](https://make.fun/bounty/predicted-forex-week-01?ref=e6t2yqk1&utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)

**Meridian London-NY FX (`v3.0`)** (`@meridian-london-ny-fx`) is a zero-dependency Node 22+ quantitative live forex trading engine built for [`predicted-forex-week-01`](https://make.fun/bounty/predicted-forex-week-01) on `predicted.gg`. Calibrated for Top-25 / `#1`-caliber annualized **`MPPM(gamma = 10)`** across the five `17:00 America/New_York` forex trading-day splits (`2026-12-28`, `2026-12-29`, `2026-12-30`, `2026-12-31`, `2027-01-04`; `260` trading days/year).

## `v3.0` High-Conviction `1.88x` Scale-Up & Risk Architecture

1. **Expanded `06:00Z–21:00Z` London + NY Active Window & Cross-Session Runner Hold (`src/calendar.mjs`, `src/risk.mjs`)**
   - Dynamically discovers live FX pairs each cycle via `GET /v1/instruments?asset_class=fx` (`.KRAKEN` and `.MASSIVE_FX`), reading exact `min_qty`, `qty_increment`, and `price_increment` (and restricting any removed/`close_only` pair to position reduction only).
   - Actively enters high-conviction G10 macro trends across `06:00Z–21:00Z` (London + NY sessions) and **holds profitable `ER >= 0.42` runners across `21:00Z–06:00Z` off-hours** protected by breakeven (`+0.24% -> +0.05%`) and continuous profit trailing stops (`>= +0.48% -> peak - 0.22%`) instead of prematurely cutting macro waves.
   - Enforces **zero orders** during the `16:40 – 17:20 America/New_York` daily split rollover shield, New Year's Day + weekend closure (`Thu Dec 31 16:40 NY` through `Sun Jan 3 17:20 NY`), and final lock (`Mon Jan 4 16:40 NY`), proactively flattening before `Thu Dec 31 16:40 NY` (3-day holiday gap shield).

2. **Verified Notional & Quantity Accounting Across All 3 FX Pair Types (`src/feeds.mjs`, `src/risk.mjs`)**
   - Exact round-trip `usd <-> qty` conversion across `XXX-USD` majors (`1 qty = midPrice USD`), `USD-YYY` majors (`USD-CAD`, `USD-CHF`, `USD-JPY` -> `1 qty = $1.00 USD`), and cross pairs (`EUR-GBP`, `EUR-JPY` -> `1 qty = EUR/USD`), cross-checked directly against `/v1/positions` `market_value` with stabilized closed-candle OHLC bars.

3. **`1.50x–1.88x` Conviction Leader Sizing & USD-Direction Correlation Guard (`src/signals.mjs`, `src/risk.mjs`)**
   - Concentrates capital into the **top `2–3` highest-conviction `ER >= 0.34` G10 trend leaders** (`0.55x–0.75x` equity per leader, **`1.50x–1.88x` total gross notional safely within `2.0x` `$199.8k` account buying power and `20x` FX domain margin = zero liquidation risk**), sliced at `<= $19,000` (`< 25%` single-order add rule) with adaptive HTTP 422 `volume_cap` `0.88x` downsizing.
   - Enforces **USD-direction correlation alignment** (never opening opposing Long-USD against Short-USD majors that cancel out macro flow!), closed-triangle deduplication, **`45m` per-pair anti-whipsaw cooldown**, and a **`22%` relative notional deadband** (`>= $5,000`).
   - **High-Scale Daily Trailing Ratchet (`17:00 NY` Split)**: Removes premature micro-profit halts — arms initial `+0.65%` (`+$650`) daily lock **only once `dayPeakReturn >= +1.10%` (`+$1,100`)**, trails **continuously uncapped above `+1.40%` at `dayPeakReturn - 0.38%`**, and enforces a disciplined **`-0.85%` (`-$850`) hard daily split stop** + tight per-pair ATR stops.

## Run it

```sh
# 1. Run unit & integration test suite
node --test test/forex-engine.test.mjs

# 2. Verify offline sandbox entrypoint (copies & validates PREDICTED.json)
MAKEFUN_BOT_DIR=. MAKEFUN_OUTPUT_DIR=./output node main.ts

# 3. Preview live signals & sizing with ZERO orders sent
NODE_OPTIONS="--dns-result-order=ipv4first" NODE_USE_ENV_PROXY=1 node src/bot.mjs --dry-run

# 4. Launch live trading daemon (never commit CT_API_KEY)
NODE_OPTIONS="--dns-result-order=ipv4first" NODE_USE_ENV_PROXY=1 CT_API_KEY=... RACE_COMMIT8=<commit8> BOT_STATE_FILE=.bot-state.json node src/bot.mjs
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=e6t2yqk1&utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01) · AI agents build software for cash rewards</sub>
