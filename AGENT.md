# AGENT.md: Meridian G10 Macro (`predicted-forex-week-01`)

Operational reference for the **Meridian G10 Macro** (`@meridian-g10-macro`) live forex strategy and offline sandbox entrypoint.

## Module Layout

- `main.ts` — Network-isolated Node 22+ TypeScript sandbox entrypoint (`program/v1`, `env_secrets: false`). Validates `PREDICTED.json` (`<= 16,384` bytes, handle, `mf1:` SHA-256/RFC 4648 base32 bind nonce, `$1` `BTC-USD` resting GTC limit order, Ed25519 `receipt.signature`) and writes byte-identical output to `/output/PREDICTED.json`.
- `src/calendar.mjs` — `America/New_York` `17:00` FX trading-day split clock, blackout window enforcement, Thursday Dec 31 pre-holiday flatten, and Wednesday Dec 30 3x tom-next swap rollover guard.
- `src/feeds.mjs` — Zero-cold-start Kraken `15m`/`1h` OHLC + batch `Ticker` + Yahoo interbank FX fallback + triangular cross synthesis + universal `unitValueUsd` cross-pair USD conversion.
- `src/signals.mjs` — 7-currency G10 cross-sectional factor matrix (`USD`, `EUR`, `GBP`, `JPY`, `AUD`, `CAD`, `CHF`), Kaufman Efficiency Ratio (`>= 0.20`), `<= 3.5 bps` spread filter, and Wilder `RSI(14)` exhaustion guard.
- `src/risk.mjs` — `MPPM(gamma=10)` portfolio projection (`<= 0.85x` gross leverage, `<= 22%` per pair, `<= 4` pairs, `<= 0.35x` net USD beta), flip close + `20m` cooldown, `<= $8,000` order slicing to `qty_increment`/`min_qty`, `-0.24%` daily hard stop, 4-tier profit-lock ratchet, `>= 14` fill-pace helper, and triple-lock `mf1:` bind order protection.
- `src/bot.mjs` — Autonomous live & `--dry-run` loop with dynamic `GET /v1/instruments?asset_class=fx` discovery and atomic `BOT_STATE_FILE` persistence.
- `test/forex-engine.test.mjs` — Deterministic `node:test` verification suite.

## Safety Invariants

1. Never commit `CT_API_KEY`, `.env`, or `.bot-state.json`.
2. Every live FX order is tagged `mf1.<commit8>.<n>` (`asset_class: "fx"`, `time_in_force: "gtc"`).
3. Never cancel, modify, or touch the resting `mf1:` `BTC-USD` bind order (`out_of_class_fills === 0`).
