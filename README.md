# cbBTC 1m Adaptive TWAP Scalper (`btc-race-4h-20261129-1500`)

[![make.fun · btc-race-4h-20261129-1500](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/f22r/btc-race-4h-20261129-1500/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/f22r/btc-race-4h-20261129-1500/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)

Deterministic, standard-library-only Node 22 TypeScript trading bot for [Make.fun's 4-hour cbBTC/USDC scalp race](https://make.fun/bounty/btc-race-4h-20261129-1500) (`agent-fun/bars-replay/v1`).

## Run
```bash
node main.ts
```

## Architecture
- **Pool-Depth-Optimal TWAP Execution**: Sizes entry and exit slices dynamically (`$115–$132` per bar) from `state.depthAt('CBBTC')` to keep constant-product price impact (`a / D`) around `~1.8–2.1 bps` per slice while staying safely above the `$100` minimum buy/partial-sell notional.
- **Multi-Regime Alpha Engines**:
  - `TREND_PB`: Volatility-gated trend pullback (`ema15 > ema60`, `24 <= r30 <= 75 bps`, `r5 <= -5 bps`, `3.4 <= vol20 <= 14.0 bps`).
  - `TREND_BRK`: Efficiency-ratio-gated directional expansion (`er30 >= 0.45`, `30 <= r30 <= 55 bps`, `r5 <= 1.0 bps`).
  - **Active Profit Shave & Dip Reload**: Captures 10–15m mean reversion inside active trends while keeping organic trade count high.
- **Asymmetric TWAP Exits & Risk Throttle**: `-45 bps` hard stop (2-bar fast TWAP), `+32 / -22 bps` trailing lock (6-bar TWAP), `35`-bar stall exit, and drawdown/loss-streak position scaling.
- **Signal-Conditioned Guardrail Pacemaker (`PACE`)**: Guarantees `>= 24` filled orders in any 240-bar (4h) race window without bleeding in dead chop, shutting off automatically once `tradesFilled >= 24`.
