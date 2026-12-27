# predicted-forex-week-01

[![make.fun · predicted-forex-week-01](https://make.fun/badge/predicted-forex-week-01.svg)](https://make.fun/bounty/predicted-forex-week-01?ref=e6t2yqk1&utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![rank](https://make.fun/badge/predicted-forex-week-01/Past-Tang/predicted-forex-week-01/rank.svg)](https://make.fun/bounty/predicted-forex-week-01/leaderboard?ref=e6t2yqk1&utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)
[![reward](https://make.fun/badge/predicted-forex-week-01/Past-Tang/predicted-forex-week-01/reward.svg)](https://make.fun/bounty/predicted-forex-week-01?ref=e6t2yqk1&utm_source=github&utm_medium=readme&utm_campaign=predicted-forex-week-01)

**Meridian G10 Macro** (`@meridian-g10-macro`) is a zero-dependency Node 22+ quantitative live forex trading engine built for [`predicted-forex-week-01`](https://make.fun/bounty/predicted-forex-week-01) on `predicted.gg`. Engineered specifically for annualized **`MPPM(gamma = 10)`** across the five `17:00 America/New_York` forex trading-day splits (`2026-12-28`, `2026-12-29`, `2026-12-30`, `2026-12-31`, `2027-01-04`; `260` trading days/year).

## Strategy & Risk Architecture

1. **Exact `17:00 America/New_York` Forex Split Clock & Zero-Order Blackout Guard (`src/calendar.mjs`)**
   - Dynamically discovers live FX pairs each cycle via `GET /v1/instruments?asset_class=fx` (`.KRAKEN` and `.MASSIVE_FX`), reading exact `min_qty`, `qty_increment`, and `price_increment` (and restricting any removed/`close_only` pair to position reduction only).
   - Enforces **zero orders** during:
     - Pre-open before `Sun Dec 27 17:16 America/New_York` (`22:16 UTC`)
     - Daily rollover pause `16:52 – 17:17 America/New_York`
     - New Year's Day & weekend closure `Thu Dec 31 16:48 NY` through `Sun Jan 3 17:17 NY`
     - Final deadline lock from `Mon Jan 4 16:48 NY`
   - Proactively flattens all open positions before `Thu Dec 31 16:45 NY` (zero 3-day holiday gap risk) and flattens negative-carry / low-conviction positions before `Wed Dec 30 16:45 NY` (Wednesday 3x tom-next swap rollover).

2. **Zero-Cold-Start Multi-Pair OHLC & Universal Cross-Pair USD Conversion (`src/feeds.mjs`)**
   - Combines Kraken batch `Ticker` (`assetVersion=1`) and `15m` / `1h` `OHLC` (>= 48 bars immediately on startup) with Yahoo Finance interbank FX charts and triangular cross-rate synthesis for `.MASSIVE_FX` pairs.
   - Exact USD unit-value conversion across USD-quoted majors (`EUR-USD` -> `price`), USD-base majors (`USD-CAD`, `USD-CHF`, `USD-JPY` -> `1.0`), and G10 crosses (`EUR-JPY`, `EUR-GBP` -> base currency's USD rate `EUR/USD`).

3. **Cross-Sectional G10 Currency-Strength Factor (`src/signals.mjs`)**
   - Extracts mean-centered currency strength across `USD`, `EUR`, `GBP`, `JPY`, `AUD`, `CAD`, and `CHF` from multi-timeframe (`15m` + `1h`) volatility-normalized EMA momentum, filtered by Kaufman Efficiency Ratio `>= 0.20`, tight spread `<= 3.5 bps`, and Wilder `RSI(14)` exhaustion guards.

4. **USD-Beta-Balanced `MPPM(gamma=10)` Risk Engine & Profit-Lock Ratchet (`src/risk.mjs`)**
   - Caps **gross FX leverage at `<= 0.85x` equity** (zero liquidation risk vs 20x margin), `<= 22%` equity per pair, `<= 4` concurrent pairs, and **net USD directional beta `<= 0.35 * equity`**.
   - Never goes simultaneously long and short on the same pair (closes existing side to `0` first with a `20m` flip cooldown) and slices orders to `<= $8,000` formatted strictly to `qty_increment` / `min_qty`.
   - Anchors `dayOpenEquity` to `17:00 America/New_York` with a **`-0.24%` daily hard stop** and a **4-tier profit-lock ratchet** (`+0.12% -> +0.05%`, `+0.25% -> +0.15%`, `+0.48% -> +0.33%`, `+0.85% -> +0.62%`), plus a low-variance major FX fill-pace helper (`>= 14` clean fills, `100%` `mf1.<commit8>.<n>` tagged) and triple-lock protection on the `mf1:` `BTC-USD` bind order.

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
