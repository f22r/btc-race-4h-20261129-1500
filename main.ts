import { runBars, type Bar, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MIN_BUY_BUFFER = 100_500_000n;
const MIN_SELL_BUFFER = 101_000_000n;
const DUST_FLOOR = 108_000_000n;
const PACE_TARGET_TRADES = 24;

type Mode = 'NONE' | 'TREND_PB' | 'TREND_BRK' | 'PACE';

interface BotState {
  closes: number[];
  rets1m: number[];
  ema5: number;
  ema15: number;
  ema30: number;
  ema60: number;
  ema60Hist: number[];
  tradesFilled: number;
  mode: Mode;
  entrySlicesLeft: number;
  exitSlicesLeft: number;
  exitUrgent: boolean;
  targetNotional: number;
  barsHeld: number;
  cooldown: number;
  maxFavBps: number;
  lastShavePrice: number;
  shavesUsed: number;
  peakEquity: number;
  consecLosses: number;
  cycleCostStart: number;
  inPositionPrev: boolean;
  lastCycleProceeds: number;
  lastCycleCost: number;
  paceTrimPendingReload: boolean;
}

const st: BotState = {
  closes: [],
  rets1m: [],
  ema5: 0,
  ema15: 0,
  ema30: 0,
  ema60: 0,
  ema60Hist: [],
  tradesFilled: 0,
  mode: 'NONE',
  entrySlicesLeft: 0,
  exitSlicesLeft: 0,
  exitUrgent: false,
  targetNotional: 0,
  barsHeld: 0,
  cooldown: 0,
  maxFavBps: 0,
  lastShavePrice: 0,
  shavesUsed: 0,
  peakEquity: 1000,
  consecLosses: 0,
  cycleCostStart: 0,
  inPositionPrev: false,
  lastCycleProceeds: 0,
  lastCycleCost: 0,
  paceTrimPendingReload: false,
};

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function retBps(closes: number[], w: number): number {
  const n = closes.length;
  if (n <= w) return 0;
  const prev = closes[n - 1 - w];
  return prev > 0 ? ((closes[n - 1] / prev) - 1) * 10_000 : 0;
}

function stdev(vals: number[], w: number): number {
  const n = vals.length;
  if (n < 2) return 0;
  const count = Math.min(n, w);
  const start = n - count;
  let sum = 0;
  for (let i = start; i < n; i++) sum += vals[i];
  const mean = sum / count;
  let sq = 0;
  for (let i = start; i < n; i++) {
    const d = vals[i] - mean;
    sq += d * d;
  }
  return Math.sqrt(sq / (count - 1));
}

function zScore(vals: number[], w: number): number {
  const n = vals.length;
  if (n < w) return 0;
  const start = n - w;
  let sum = 0;
  for (let i = start; i < n; i++) sum += vals[i];
  const mean = sum / w;
  let sq = 0;
  for (let i = start; i < n; i++) {
    const d = vals[i] - mean;
    sq += d * d;
  }
  const sd = Math.sqrt(sq / (w - 1));
  return sd > 1e-9 ? (vals[n - 1] - mean) / sd : 0;
}

function efficiencyRatio(closes: number[], w: number): number {
  const n = closes.length;
  if (n <= w) return 0;
  const start = n - 1 - w;
  const net = Math.abs(closes[n - 1] - closes[start]);
  let path = 0;
  for (let i = start + 1; i < n; i++) {
    path += Math.abs(closes[i] - closes[i - 1]);
  }
  return path > 1e-9 ? net / path : 0;
}

function updateIndicators(bar: Bar): void {
  const c = Number(bar.c) / 1e5;
  const n = st.closes.length;
  if (n === 0) {
    st.ema5 = c;
    st.ema15 = c;
    st.ema30 = c;
    st.ema60 = c;
  } else {
    const prev = st.closes[n - 1];
    st.rets1m.push(prev > 0 ? ((c / prev) - 1) * 10_000 : 0);
    st.ema5 = st.ema5 + (2 / 6) * (c - st.ema5);
    st.ema15 = st.ema15 + (2 / 16) * (c - st.ema15);
    st.ema30 = st.ema30 + (2 / 31) * (c - st.ema30);
    st.ema60 = st.ema60 + (2 / 61) * (c - st.ema60);
  }
  st.closes.push(c);
  st.ema60Hist.push(st.ema60);
}

function makeBuyOrder(
  state: BarsState,
  desiredUsd: number,
  sliceUsd: number,
  slippageBps: number,
  allowFullMerge: boolean,
): OrderInput | null {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const floor = minNotional > MIN_BUY_BUFFER ? minNotional : MIN_BUY_BUFFER;
  const room = state.weightRoom(SYMBOL) ?? state.cash;
  const maxBuy = state.cash < room ? state.cash : room;
  if (maxBuy < floor) return null;

  let amt = BigInt(Math.round(desiredUsd * 1_000_000));
  if (amt > maxBuy) amt = maxBuy;
  if (amt < floor) {
    if (maxBuy >= floor && desiredUsd >= 95) {
      amt = floor;
    } else {
      return null;
    }
  }

  // Avoid leaving unspendable dust < $108 in cash
  const remCash = maxBuy - amt;
  const mergeCap = BigInt(Math.round(sliceUsd * 1.35 * 1_000_000));
  if (allowFullMerge && remCash > 0n && remCash < DUST_FLOOR && maxBuy <= mergeCap) {
    amt = maxBuy;
  }

  return {
    side: 'buy',
    symbol: SYMBOL,
    notional_quote_units: amt,
    max_slippage_bps: slippageBps,
  };
}

function makeSellOrder(
  state: BarsState,
  heldQty: bigint,
  desiredUsd: number,
  slippageBps: number,
  forceFull: boolean,
): OrderInput | null {
  if (heldQty <= 0n) return null;
  const posVal = state.value(SYMBOL, heldQty) ?? 0n;
  if (posVal <= 0n) return null;

  if (forceFull || posVal < DUST_FLOOR) {
    return { side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: slippageBps };
  }

  const desiredRaw = BigInt(Math.round(desiredUsd * 1_000_000));
  if (posVal - desiredRaw < DUST_FLOOR) {
    return { side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: slippageBps };
  }

  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const sellFloor = minNotional > MIN_SELL_BUFFER ? minNotional : MIN_SELL_BUFFER;
  const targetRaw = desiredRaw > sellFloor ? desiredRaw : sellFloor;

  let sellQty = (heldQty * targetRaw) / posVal;
  if (sellQty <= 0n) sellQty = 1n;
  if (sellQty >= heldQty) {
    return { side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: slippageBps };
  }

  // Ensure partial sell value >= sellFloor after integer rounding
  let estVal = state.value(SYMBOL, sellQty) ?? 0n;
  if (estVal < sellFloor) {
    sellQty = (heldQty * (sellFloor + 1_000_000n)) / posVal;
    if (sellQty >= heldQty) {
      return { side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: slippageBps };
    }
    estVal = state.value(SYMBOL, sellQty) ?? 0n;
    if (estVal < minNotional) {
      return { side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: slippageBps };
    }
  }

  const remVal = posVal - estVal;
  if (remVal < DUST_FLOOR) {
    return { side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: slippageBps };
  }

  return { side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: slippageBps };
}

await runBars({
  onHello(state) {
    st.peakEquity = Number(state.equity) / 1e6;
  },

  onBatch(state, batch) {
    for (const f of batch.fills) {
      if (f.status === 'filled') {
        st.tradesFilled++;
        if (f.side === 'buy') {
          st.lastCycleCost += Number(f.notional_quote_units) / 1e6;
        } else {
          st.lastCycleProceeds += (Number(f.notional_quote_units) - Number(f.fee_quote_units)) / 1e6;
        }
      }
    }

    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar) {
      updateIndicators(bar);
    }

    if (state.warmingUp) return [];

    const held = state.positions.get(SYMBOL);
    const heldQty = held ? held.qty : 0n;
    const eqUsd = Number(state.equity) / 1e6;
    if (eqUsd > st.peakEquity) st.peakEquity = eqUsd;

    // Detect cycle close for loss-streak tracking
    if (st.inPositionPrev && heldQty === 0n) {
      const cyclePnl = st.lastCycleProceeds - st.lastCycleCost;
      if (cyclePnl < -0.05) {
        st.consecLosses++;
      } else if (cyclePnl > 0.05) {
        st.consecLosses = 0;
      }
      st.mode = 'NONE';
      st.entrySlicesLeft = 0;
      st.exitSlicesLeft = 0;
      st.exitUrgent = false;
      st.barsHeld = 0;
      st.maxFavBps = 0;
      st.lastShavePrice = 0;
      st.shavesUsed = 0;
      st.lastCycleCost = 0;
      st.lastCycleProceeds = 0;
      st.cooldown = 3;
    }
    st.inPositionPrev = heldQty > 0n;

    if (st.cooldown > 0 && heldQty === 0n) {
      st.cooldown--;
    }

    if (!bar || state.close(SYMBOL) === null) return [];

    const seq = batch.seq;
    const c = st.closes[st.closes.length - 1];
    const barsSeen = st.closes.length;
    const depthArr = state.depthAt(SYMBOL);
    const depthUsd = depthArr !== null && depthArr.length > 0 ? Number(depthArr[0]) / 1e6 : 600_000;
    const sliceUsd = clamp(0.00018 * depthUsd, 115, 132);

    const dd = st.peakEquity > 0 ? (st.peakEquity - eqUsd) / st.peakEquity : 0;
    const riskScale =
      dd >= 0.03 || st.consecLosses >= 3 ? 0.40 :
      dd >= 0.02 || st.consecLosses >= 2 ? 0.65 : 1.0;

    const r2 = retBps(st.closes, 2);
    const r5 = retBps(st.closes, 5);
    const r15 = retBps(st.closes, 15);
    const r30 = retBps(st.closes, 30);
    const vol20 = stdev(st.rets1m, 20);
    const er30 = efficiencyRatio(st.closes, 30);
    const z15 = zScore(st.closes, 15);
    const e60PrevIdx = Math.max(0, st.ema60Hist.length - 16);
    const e60Slope = st.ema60Hist[e60PrevIdx] > 0
      ? ((st.ema60 / st.ema60Hist[e60PrevIdx]) - 1) * 10_000
      : 0;

    // 1. Manage existing position
    if (heldQty > 0n && held !== undefined) {
      st.barsHeld++;
      const posVal = Number(state.value(SYMBOL, heldQty) ?? 0n) / 1e6;
      const costUsd = Number(held.cost) / 1e6;
      const unrealBps = costUsd > 0 ? ((posVal / costUsd) - 1) * 10_000 : 0;
      if (unrealBps > st.maxFavBps) st.maxFavBps = unrealBps;

      // Active TWAP exit in progress
      if (st.exitSlicesLeft > 0) {
        const forceFull = st.exitSlicesLeft <= 1;
        const targetSellUsd = st.exitUrgent ? Math.max(sliceUsd * 2.5, posVal * 0.55) : sliceUsd;
        const ord = makeSellOrder(state, heldQty, targetSellUsd, st.exitUrgent ? 200 : 120, forceFull);
        st.exitSlicesLeft = Math.max(0, st.exitSlicesLeft - 1);
        return ord ? [ord] : [];
      }

      // PACE position exit logic (short-lived)
      if (st.mode === 'PACE') {
        if (st.barsHeld >= 2 || unrealBps >= 8.0 || unrealBps <= -18.0) {
          const ord = makeSellOrder(state, heldQty, posVal, 150, true);
          return ord ? [ord] : [];
        }
        return [];
      }

      // Hard Stop-Loss -> 2-bar fast TWAP exit
      if (unrealBps <= -45.0) {
        st.entrySlicesLeft = 0;
        st.exitUrgent = true;
        st.exitSlicesLeft = 1;
        const ord = makeSellOrder(state, heldQty, Math.max(sliceUsd * 2, posVal * 0.52), 200, posVal < 220);
        return ord ? [ord] : [];
      }

      // Trailing Profit Lock -> 6-bar TWAP exit
      if (st.maxFavBps >= 32.0 && (st.maxFavBps - unrealBps) >= 22.0) {
        st.entrySlicesLeft = 0;
        st.exitUrgent = false;
        st.exitSlicesLeft = 5;
        const ord = makeSellOrder(state, heldQty, sliceUsd, 120, false);
        return ord ? [ord] : [];
      }

      // Stall / Time-Decay Exit -> 6-bar TWAP exit
      if (st.barsHeld >= 35 && unrealBps < 8.0) {
        st.entrySlicesLeft = 0;
        st.exitUrgent = false;
        st.exitSlicesLeft = 5;
        const ord = makeSellOrder(state, heldQty, sliceUsd, 120, false);
        return ord ? [ord] : [];
      }

      // Continue TWAP entry slices
      if (st.entrySlicesLeft > 0) {
        if (r5 < -25.0 || unrealBps <= -30.0) {
          st.entrySlicesLeft = 0;
        } else {
          const cashUsd = Number(state.cash) / 1e6;
          const needUsd = st.targetNotional - posVal;
          if (needUsd >= 100.5 && cashUsd >= 100.5) {
            const ord = makeBuyOrder(state, Math.min(sliceUsd, needUsd), sliceUsd, 120, true);
            st.entrySlicesLeft--;
            if (ord) return [ord];
          } else {
            st.entrySlicesLeft = 0;
          }
        }
      }

      // Active Profit Shave (captures 10-15m mean reversion & drives organic trade count)
      if (
        st.entrySlicesLeft === 0 &&
        posVal >= 340 &&
        st.shavesUsed < 8 &&
        unrealBps >= 22.0 &&
        z15 >= 1.15 &&
        r5 >= 5.0 &&
        (st.lastShavePrice === 0 || ((c / st.lastShavePrice) - 1) * 10_000 >= 7.5)
      ) {
        const ord = makeSellOrder(state, heldQty, sliceUsd, 120, false);
        if (ord) {
          st.lastShavePrice = c;
          st.shavesUsed++;
          return [ord];
        }
      }

      // Dip Reload after Profit Shave
      if (
        st.entrySlicesLeft === 0 &&
        st.lastShavePrice > 0 &&
        ((c / st.lastShavePrice) - 1) * 10_000 <= -6.5 &&
        st.ema15 > st.ema60 &&
        r5 < 0 &&
        posVal < st.targetNotional - 108
      ) {
        const ord = makeBuyOrder(state, sliceUsd, sliceUsd, 120, true);
        if (ord) {
          st.lastShavePrice = 0;
          return [ord];
        }
      }

      // Urgent Pacemaker trim if holding large position late in 240-bar window with too few trades
      const remBars = 237 - seq;
      const remNeeded = Math.max(0, PACE_TARGET_TRADES - st.tradesFilled);
      if (
        seq >= 140 &&
        seq <= 237 &&
        remNeeded > 0 &&
        remBars <= remNeeded * 2 + 6 &&
        posVal >= 215
      ) {
        const ord = makeSellOrder(state, heldQty, 103, 150, false);
        if (ord) {
          st.paceTrimPendingReload = true;
          return [ord];
        }
      }

      if (st.paceTrimPendingReload && posVal < st.targetNotional - 108) {
        st.paceTrimPendingReload = false;
        const ord = makeBuyOrder(state, 102, 102, 150, false);
        if (ord) return [ord];
      }

      return [];
    }

    // 2. Flat: Evaluate new entries (ready by bar 18)
    if (barsSeen < 18) return [];

    if (st.cooldown === 0) {
      // Engine 1: Volatility-Gated Trend Pullback
      if (
        st.ema15 > st.ema60 &&
        r30 >= 24.0 &&
        r30 <= 75.0 &&
        r5 <= -5.0 &&
        vol20 >= 3.4 &&
        vol20 <= 14.0
      ) {
        st.mode = 'TREND_PB';
        st.targetNotional = eqUsd * 1.0 * riskScale;
        st.entrySlicesLeft = 7;
        st.barsHeld = 0;
        st.maxFavBps = 0;
        st.lastShavePrice = 0;
        st.shavesUsed = 0;
        const ord = makeBuyOrder(state, sliceUsd, sliceUsd, 120, false);
        return ord ? [ord] : [];
      }

      // Engine 2: Pullback-Gated Directional Expansion
      if (
        st.ema15 > st.ema60 &&
        er30 >= 0.45 &&
        r30 >= 30.0 &&
        r30 <= 55.0 &&
        r5 <= 1.0 &&
        vol20 >= 3.2 &&
        vol20 <= 9.0
      ) {
        st.mode = 'TREND_BRK';
        st.targetNotional = eqUsd * 0.88 * riskScale;
        st.entrySlicesLeft = 7;
        st.barsHeld = 0;
        st.maxFavBps = 0;
        st.lastShavePrice = 0;
        st.shavesUsed = 0;
        const ord = makeBuyOrder(state, sliceUsd, sliceUsd, 120, false);
        return ord ? [ord] : [];
      }
    }

    // 3. Engine 3: Signal-Conditioned Guardrail Pacemaker (240-bar race floor)
    const remBars = 237 - seq;
    const remNeeded = Math.max(0, PACE_TARGET_TRADES - st.tradesFilled);
    if (remNeeded > 0 && seq <= 237) {
      const softPace =
        seq >= 105 &&
        remBars <= remNeeded * 4 + 24 &&
        st.cooldown === 0 &&
        ((r15 <= -12.0 && r2 >= 1.0 && e60Slope > -3.0) || (st.ema15 > st.ema60 && r5 <= -2.0));

      const urgentPace = seq >= 140 && remBars <= remNeeded * 2 + 14;

      if (softPace || urgentPace) {
        st.mode = 'PACE';
        st.targetNotional = 102;
        st.entrySlicesLeft = 0;
        st.barsHeld = 0;
        st.maxFavBps = 0;
        const ord = makeBuyOrder(state, 102, 102, 150, false);
        return ord ? [ord] : [];
      }
    }

    return [];
  },
});
