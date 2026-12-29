# predicted-forex-week-01

[![make.fun · predicted-forex-week-01](https://make.fun/badge/predicted-forex-week-01.svg)](https://make.fun/bounty/predicted-forex-week-01?ref=e6t2yqk1&utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![rank](https://make.fun/badge/predicted-forex-week-01/Past-Tang/predicted-forex-week-01/rank.svg)](https://make.fun/bounty/predicted-forex-week-01/leaderboard?ref=e6t2yqk1&utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![reward](https://make.fun/badge/predicted-forex-week-01/Past-Tang/predicted-forex-week-01/reward.svg)](https://make.fun/bounty/predicted-forex-week-01?ref=e6t2yqk1&utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)

**Meridian London-NY FX (`v2`)** (`@meridian-london-ny-fx`) is a zero-dependency Node 22+ quantitative live forex trading engine built for [`predicted-forex-week-01`](https://make.fun/bounty/predicted-forex-week-01) on `predicted.gg`. Engineered specifically for annualized **`MPPM(gamma = 10)`** across the five `17:00 America/New_York` forex trading-day splits (`2026-12-28`, `2026-12-29`, `2026-12-30`, `2026-12-31`, `2027-01-04`; `260` trading days/year).

## `v2` Microstructure & Risk Architecture

1. **Prime London + London/NY Overlap Window (`07:00Z–19:30Z` ONLY) & `16:40–17:20 NY` Rollover Shield (`src/calendar.mjs`)**
   - Dynamically discovers live FX pairs each cycle via `GET /v1/instruments?asset_class=fx` (`.KRAKEN` and `.MASSIVE_FX`), reading exact `min_qty`, `qty_increment`, and `price_increment` (and restricting any removed/`close_only` pair to position reduction only).
   - Places **zero new entries outside `07:00Z–19:30Z`** (dead Asian hours), holding existing positions overnight only when unrealized profit exceeds `+0.08%` with aligned momentum.
   - Enforces **zero orders** during the `16:40 – 17:20 America/New_York` daily split rollover shield, New Year's Day + weekend closure (`Thu Dec 31 16:40 NY` through `Sun Jan 3 17:20 NY`), and final lock (`Mon Jan 4 16:40 NY`), while proactively flattening before `Thu Dec 31 16:40 NY` and `Wed Dec 30 16:40 NY` (3x Wednesday swap guard).

2. **Verified Notional & Quantity Accounting Across All 3 FX Pair Types (`src/feeds.mjs`, `src/risk.mjs`)**
   - Exact round-trip `usd <-> qty` conversion across `XXX-USD` majors (`1 qty = midPrice USD`), `USD-YYY` majors (`USD-CAD`, `USD-CHF`, `USD-JPY` -> `1 qty = $1.00 USD`), and cross pairs (`EUR-GBP`, `EUR-JPY` -> `1 qty = EUR/USD`), cross-checked directly against `/v1/positions` `market_value` with stabilized closed-candle OHLC bars.

3. **Tight-Spread Liquid G10 Majors (`<= 1.8 bps`) & Anti-Whipsaw Execution (`src/signals.mjs`, `src/risk.mjs`)**
   - Trades at most **`3` concurrent pairs** from the 5 deepest G10 majors (`EUR-USD`, `GBP-USD`, `AUD-USD`, `USD-JPY`, `USD-CAD`), requiring live spread **`<= 1.8 bps`**, Kaufman Efficiency **`ER >= 0.34`**, aligned `15m` + `1h` EMAs, a **`45m` per-pair anti-whipsaw cooldown** after any close or trim, and a **`25%` relative notional deadband** (`>= max($1,800, 0.25 * |targetUsd|)`).
   - Caps **total gross FX exposure at `<= 28%` (`$28,000`, `>= 72%` USD cash reserve)**, **`<= 10%` (`$10,000`) per pair**, and **net directional USD exposure at `<= 18%` (`$18,000`)**.
   - Anchors `dayOpenEquity` to `17:00 America/New_York` with a **`-0.14%` (`-$140`) daily hard stop** and a **3-tier early profit-lock ratchet** (`+0.08% -> +0.035%`, `+0.18% -> +0.10%`, `+0.35% -> +0.22%`), calibrated `$1,900` (`$1,600–$2,200`) slice pacing while `window_fills < 13`, `100%` `mf1.<commit8>.<n>` order tags, and triple-lock protection on the `mf1:` `BTC-USD` bind order.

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
