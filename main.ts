// Solana memecoin paper-trading bot for make.fun's "$2 Sprint: 6-Hour Solana
// Memecoin Paper-Trading Bot" (pumpfun-replay/v2).
//
// Design (from local replay research on the house dev dataset, 1222 mints):
//   * Early trades on a fresh curve are a pump: the first trade lifts the
//     price, later sells dump it back near the curve's starting price. Buying
//     the pump top and holding loses ~20%; buying after the dump misses the
//     rare coins that keep rising to completion (~14x the starting price).
//     No single entry rule beats that structure on its own, so this bot runs
//     two legs that complement each other:
//   * BASE leg (guardrail + churn): buy every fresh curve once, on its very
//     first trade, for the minimum counted size (0.01 SOL). Exit on the first
//     sell trade once the position has lived at least 5 trades (the pump
//     usually continues a few trades, so waiting captures a little of it),
//     or when the curve goes quiet for 650 slots (dead money, free the slot).
//     This leg trades 20-50 distinct mints per 6h window, clearing the
//     20-mint guardrail, at roughly break-even.
//   * CORE leg (lottery): when a single buy of >= 0.5 SOL lands within a
//     curve's first 10 trades, buy up to 0.10 SOL (cap-limited). Those big
//     early buys are the only early signal that separated the handful of
//     slow completers (which run to ~14x) from the flash pumps. Hold with
//     TP +100% / SL -20% / 200-trade cap. At most ONE core position at a
//     time, so it never starves the base leg of slots.
//   * Everything is deterministic: no clock, no randomness, no environment.
//     Two runs of the entry produce byte-identical action logs.
//
// Entry accounting (mirrors the harness): an order decided on slot s fills
// at slot s+2. The entry price and entry trade count are recorded from the
// curve state in the batch where the buy fill arrives.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type BotState,
  type BuyInput,
  type SellInput,
} from './vendor/makefun-bot.ts';

// --- tuning constants (swept on the dev dataset, 6h windows) ---------------
const BASE_SIZE_LAMPORTS = LAMPORTS_PER_SOL / 100n; // 0.01 SOL, minimum counted round trip
const CORE_SIZE_LAMPORTS = LAMPORTS_PER_SOL / 10n; // 0.10 SOL, usually cap-limited below this
const CORE_MAX_POSITIONS = 1;
const WHALE_MIN_SOL_LAMPORTS = LAMPORTS_PER_SOL / 2n; // 0.5 SOL single buy
const WHALE_MAX_TRADE_INDEX = 9; // within the first 10 trades
const BASE_MIN_HOLD_TRADES = 5; // do not sell before 5 trades after the fill
const BASE_DEAD_IDLE_SLOTS = 650; // free the slot when the curve goes quiet
const CORE_TAKE_PROFIT = 1.0; // +100%
const CORE_STOP_LOSS = 0.2; // -20%
const CORE_HOLD_CAP_TRADES = 200;
const MAX_SLIPPAGE_BPS = 10_000; // wide open, like the house baseline

// --- per-mint bookkeeping ----------------------------------------------------
const decidedBase = new Set<string>();
const decidedCore = new Set<string>();
const coreMints = new Set<string>();
const lastTradeSlot = new Map<string, number>();
const entryPx = new Map<string, number>(); // SOL per token at the buy fill
const entryTradeIdx = new Map<string, number>(); // curve trade count at the fill
const pendingBuys = new Map<string, { mint: string; core: boolean }>(); // by client_id
const pendingBuyMints = new Set<string>();

function curvePx(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (c === undefined) return 0;
  const vq = Number(c.virtual_quote_reserves);
  const vt = Number(c.virtual_token_reserves);
  if (vt <= 0) return 0;
  return vq / vt;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    const tx = state.txFeeLamports();
    const orders: Array<BuyInput | SellInput> = [];

    // 1. Resolve buy fills that arrived in this batch. Record the entry
    //    price / trade count from the curve state; drop the pending record
    //    on any resolution (filled, rejected, failed).
    for (const f of batch.fills) {
      if (f.side !== 'buy') continue;
      const rec = pendingBuys.get(f.client_id);
      if (rec === undefined) continue;
      pendingBuys.delete(f.client_id);
      pendingBuyMints.delete(rec.mint);
      if (f.status !== 'filled') continue;
      const curve = state.curves.get(rec.mint);
      if (curve === undefined) continue;
      entryPx.set(rec.mint, curvePx(state, rec.mint));
      entryTradeIdx.set(rec.mint, curve.trades);
      if (rec.core) coreMints.add(rec.mint);
    }

    // 2. Scan this batch's events once: last-trade slot per mint, and the
    //    sell trades that can trigger a base exit. Mints with a sell already
    //    in flight are not exited again.
    const sellMints = new Set<string>();
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      lastTradeSlot.set(e.mint, slot);
      if (!e.is_buy) sellMints.add(e.mint);
    }
    const pendingSellMints = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSellMints.add(p.order.mint);
    }

    // 3. Exits.
    for (const [mint, pos] of state.positions) {
      if (pendingSellMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const px = curvePx(state, mint);
      const ep = entryPx.get(mint);
      const ei = entryTradeIdx.get(mint);
      if (px <= 0 || ep === undefined || ei === undefined || ep <= 0) continue;
      const heldTrades = curve.trades - ei;
      if (coreMints.has(mint)) {
        if (
          px >= ep * (1 + CORE_TAKE_PROFIT) ||
          px <= ep * (1 - CORE_STOP_LOSS) ||
          heldTrades >= CORE_HOLD_CAP_TRADES
        ) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
          coreMints.delete(mint);
          pendingSellMints.add(mint);
        }
      } else if (heldTrades >= BASE_MIN_HOLD_TRADES) {
        const lt = lastTradeSlot.get(mint);
        const idle = lt === undefined ? 0 : slot - lt;
        if (sellMints.has(mint) || idle >= BASE_DEAD_IDLE_SLOTS) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
          pendingSellMints.add(mint);
        }
      }
    }
    const soldMints = new Set(orders.filter((o) => o.side === 'sell').map((o) => o.mint));

    // 4. Entries. One pass counts this batch's trades per mint; a second
    //    pass evaluates the triggers in event order.
    if (orders.length < state.hello.caps.max_orders_per_batch) {
      const tradesInBatch = new Map<string, number>();
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent') continue;
        tradesInBatch.set(e.mint, (tradesInBatch.get(e.mint) ?? 0) + 1);
      }
      let free = state.freeCashLamports();
      let openN = state.committedPositionCount();
      let coreOpen = 0;
      for (const m of coreMints) if (state.positions.has(m)) coreOpen += 1;
      for (const rec of pendingBuys.values()) if (rec.core) coreOpen += 1;

      // 4a. CORE leg first (priority): a >=0.5 SOL buy within the first 10
      //     trades. The trade index counts buy events only, exactly as the
      //     local replay simulator evaluated it.
      const buyPosInBatch = new Map<string, number>();
      for (const e of batch.events) {
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (e.event !== 'TradeEvent' || !e.is_buy) continue;
        const mint = e.mint;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (decidedCore.has(mint) || state.positions.has(mint) || pendingBuyMints.has(mint)) continue;
        if (soldMints.has(mint)) continue;
        const nBuy = (buyPosInBatch.get(mint) ?? 0) + 1;
        buyPosInBatch.set(mint, nBuy);
        const tradesBefore = curve.trades - (tradesInBatch.get(mint) ?? 0);
        const idx = tradesBefore + nBuy - 1;
        if (idx > WHALE_MAX_TRADE_INDEX) continue;
        if (BigInt(e.sol_amount) < WHALE_MIN_SOL_LAMPORTS) continue;
        if (coreOpen >= CORE_MAX_POSITIONS) continue;
        if (openN >= state.hello.caps.max_open_positions) continue;
        decidedCore.add(mint);
        const cap = state.maxBuyLamports(mint);
        const amount = cap < CORE_SIZE_LAMPORTS ? cap : CORE_SIZE_LAMPORTS;
        if (amount < 10_000_000n) continue;
        if (free < amount + tx) continue;
        const id = state.clientId();
        pendingBuys.set(id, { mint, core: true });
        pendingBuyMints.add(mint);
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
        free -= amount + tx;
        openN += 1;
        coreOpen += 1;
      }

      // 4b. BASE leg: buy every fresh curve once, on its first trade.
      if (orders.length < state.hello.caps.max_orders_per_batch) {
        const posInBatch = new Map<string, number>();
        for (const e of batch.events) {
          if (orders.length >= state.hello.caps.max_orders_per_batch) break;
          if (e.event !== 'TradeEvent') continue;
          const mint = e.mint;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (decidedBase.has(mint) || state.positions.has(mint) || pendingBuyMints.has(mint)) continue;
          if (soldMints.has(mint) || coreMints.has(mint)) continue;
          const n = (posInBatch.get(mint) ?? 0) + 1;
          posInBatch.set(mint, n);
          const tradesBefore = curve.trades - (tradesInBatch.get(mint) ?? 0);
          const idx = tradesBefore + n - 1;
          if (idx !== 0) continue;
          if (openN >= state.hello.caps.max_open_positions) continue;
          decidedBase.add(mint);
          const cap = state.maxBuyLamports(mint);
          const amount = cap < BASE_SIZE_LAMPORTS ? cap : BASE_SIZE_LAMPORTS;
          if (amount < 10_000_000n) continue;
          if (free < amount + tx) continue;
          const id = state.clientId();
          pendingBuys.set(id, { mint, core: false });
          pendingBuyMints.add(mint);
          orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
          free -= amount + tx;
          openN += 1;
        }
      }
    }

    return orders;
  },
});
