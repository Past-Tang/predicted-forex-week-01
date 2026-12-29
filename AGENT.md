# AGENT.md: Meridian London-NY FX (`v2` · `predicted-forex-week-01`)

Operational reference for the **Meridian London-NY FX** (`@meridian-london-ny-fx`) live forex strategy and offline sandbox entrypoint.

## Module Layout

- `main.ts` — Network-isolated Node 22+ TypeScript sandbox entrypoint (`program/v1`, `env_secrets: false`). Validates `PREDICTED.json` (`<= 16,384` bytes, bound handle `meridian-london-ny-fx`, `mf1:` SHA-256/RFC 4648 base32 bind nonce, `$1` `BTC-USD` resting GTC limit order, 64-byte Ed25519 `receipt.signature`) and writes byte-identical output to `/output/PREDICTED.json`.
- `src/calendar.mjs` — `America/New_York` `17:00` FX trading-day split clock, `07:00Z–19:30Z` Prime London/NY session gate, `16:40–17:20 NY` rollover shield, Thursday Dec 31 pre-holiday flatten, and Wednesday Dec 30 3x swap guard.
- `src/feeds.mjs` — Zero-cold-start Kraken `15m`/`1h` OHLC + batch `Ticker` + Yahoo interbank FX fallback + stabilized closed-candle OHLC + verified `pairUsdPerUnit` / `qtyToUsd` / `usdToRawQty` across `XXX-USD`, `USD-YYY`, and crosses.
- `src/signals.mjs` — 7-currency G10 cross-sectional factor matrix driving the 5 liquid G10 majors (`EUR-USD`, `GBP-USD`, `AUD-USD`, `USD-JPY`, `USD-CAD`) with `spread <= 1.8 bps`, Kaufman `ER >= 0.34`, and aligned `15m + 1h` EMAs.
- `src/risk.mjs` — `MPPM(gamma=10)` risk engine (`<= 28%` gross, `<= 10%` pair, `<= 3` pairs, `<= 18%` net USD, `>= 72%` cash reserve), `45m` anti-whipsaw cooldown, `25%` relative notional deadband, `-0.14%` daily hard stop, 3-tier early profit-lock ratchet (`+0.08%->+0.035%`, `+0.18%->+0.10%`, `+0.35%->+0.22%`), `$1,900` calibrated slice pacing while `window_fills < 13`, and triple-lock `mf1:` bind order protection.
- `src/bot.mjs` — Autonomous live & `--dry-run` loop with dynamic `GET /v1/instruments?asset_class=fx` discovery and atomic `BOT_STATE_FILE` persistence.
- `test/forex-engine.test.mjs` — Deterministic `node:test` verification suite.

## Safety Invariants

1. Never commit `CT_API_KEY`, `.env`, or `.bot-state.json`.
2. Every live FX order is tagged `mf1.<commit8>.<n>` (`asset_class: "fx"`, `time_in_force: "gtc"`).
3. Never cancel, modify, or touch the resting `mf1:` `BTC-USD` bind order (`out_of_class_fills === 0`).
