# AGENT.md: Meridian London-NY FX (`v3.0` · `predicted-forex-week-01`)

Operational reference for the **Meridian London-NY FX (`v3.0`)** (`@meridian-london-ny-fx`) live forex strategy and offline sandbox entrypoint.

## Module Layout

- `main.ts` — Network-isolated Node 22+ TypeScript sandbox entrypoint (`program/v1`, `env_secrets: false`). Validates `PREDICTED.json` (`<= 16,384` bytes, bound handle `meridian-london-ny-fx`, `mf1:` SHA-256/RFC 4648 base32 bind nonce, `$1` `BTC-USD` resting GTC limit order, 64-byte Ed25519 `receipt.signature`) and writes byte-identical output to `/output/PREDICTED.json`.
- `src/calendar.mjs` — `America/New_York` `17:00` FX trading-day split clock, `06:00Z–21:00Z` active London + NY window, `16:40–17:20 NY` rollover shield, Thursday Dec 31 pre-holiday flatten, and Wednesday Dec 30 3x swap guard.
- `src/feeds.mjs` — Zero-cold-start Kraken `15m`/`1h` OHLC + batch `Ticker` + Yahoo interbank FX fallback + stabilized closed-candle OHLC + verified `pairUsdPerUnit` / `qtyToUsd` / `usdToRawQty` across `XXX-USD`, `USD-YYY`, and crosses.
- `src/signals.mjs` — 7-currency G10 cross-sectional factor matrix across `EUR-USD`, `GBP-USD`, `AUD-USD`, `USD-JPY`, `USD-CAD`, `USD-CHF`, `EUR-JPY`, `EUR-GBP` with `spread <= 2.2 bps`, Kaufman `ER >= 0.34`, runner `ER >= 0.42`, and aligned `15m + 1h` EMAs.
- `src/risk.mjs` — `1.50x–1.88x` high-conviction `MPPM(gamma=10)` leader allocator (`0.55x–0.75x` per top 2–3 leaders within `2.0x` account buying power), USD-direction correlation alignment (no self-cancelling Long-USD vs Short-USD), cross-session `ER >= 0.42` runner hold with breakeven/profit trailing stops & ATR stops, `45m` flip cooldown, uncapped high-scale daily ratchet (`+1.10% -> +0.65%`, `>= +1.40% -> peak - 0.38%`), `-0.85%` daily hard stop, and triple-lock `mf1:` bind order protection.
- `src/bot.mjs` — Autonomous live & `--dry-run` loop with dynamic `GET /v1/instruments?asset_class=fx` discovery and atomic `BOT_STATE_FILE` persistence.
- `test/forex-engine.test.mjs` — Deterministic `node:test` verification suite.

## Safety Invariants

1. Never commit `CT_API_KEY`, `.env`, or `.bot-state.json`.
2. Every live FX order is tagged `mf1.<commit8>.<n>` (`asset_class: "fx"`, `time_in_force: "gtc"`).
3. Never cancel, modify, or touch the resting `mf1:` `BTC-USD` bind order (`out_of_class_fills === 0`).
