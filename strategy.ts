// Inflow-confirmed momentum for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// The dev window punishes naive momentum: most coins that spike fade within minutes, and a
// buy at the first sign of strength is usually a buy at a local top. This bot therefore asks
// for three things at once before it spends anything:
//
//   1. The curve is past its launch phase (40-600 slots old) and already holds real SOL
//      (at least 9 SOL), so the 1%-of-reserve order cap still allows a meaningful position.
//   2. Short-window inflow is strong and broad: net buy pressure over the last 15 slots is
//      large, spread over several distinct buyers, and the 60-slot window agrees. A single
//      large buy (a whale print) can substitute for part of the breadth requirement.
//   3. Sell pressure inside the window is contained, and the price still sits near its
//      recent high, so the move has not already rolled over.
//
// Entries start small and pyramid only into confirmed strength: an add-on buy needs the
// price above the last fill's decision price and inflow still positive, so false starts
// cost one small stake while genuine runners accumulate size. Exits are mechanical: a
// stop against cost, a trailing stop that arms once the position is well up, a fade exit
// when short-window flow turns decisively negative, and a hard time limit. All exits sell
// the whole position at wide slippage; a sell that waits for a better price in a dump is
// how paper gains evaporate.
//
// Guardrail pacing: the run must finish with round trips of at least 0.01 SOL on at least
// 20 coins. The main strategy normally clears that on its own; if the coin count lags the
// pace implied by elapsed slots, tiny probe round trips on the most liquid curve top it up.
//
// Deterministic by construction: no clock, no randomness, no environment reads. Iteration
// is over insertion-ordered maps fed by the batch stream, and candidates are ranked by a
// score with the mint string as tie-break.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry age window in slots since the CreateEvent. */
  minAge: number;
  maxAge: number;
  /** Minimum real SOL reserve at entry. */
  minRqSol: number;
  /** Short inflow window (slots) and its thresholds. */
  winShort: number;
  minNetShort: number;
  minBuyersShort: number;
  /** Longer confirmation window and threshold. */
  winLong: number;
  minNetLong: number;
  /** Sell SOL in the short window may be at most this share of buy SOL there. */
  maxSellShare: number;
  /** Price must be at least this share of its recent (winLong) high. */
  nearHigh: number;
  /** Whale alternative: one buy of at least this size relaxes breadth/net thresholds. */
  whaleSol: number;
  whaleMinNet: number;
  whaleMinBuyers: number;
  /** Position building. */
  initialSol: number;
  addSol: number;
  maxStakeSol: number;
  minBuySol: number;
  /** Add only when price is at least this multiple of the last buy's decision price. */
  addStep: number;
  /** Add only while short-window net inflow is at least this. */
  addMinNet: number;
  /** Exits. */
  stopLoss: number;
  trailArm: number;
  trail: number;
  /** Fade exit: short-window net below -fadeNetSol sells. */
  fadeNetSol: number;
  maxHold: number;
  /** Slots to wait after an exit before the same coin may be entered again. */
  cooldown: number;
  maxEntriesPerCoin: number;
  /** Most main positions at once (one slot of the cap stays free for probes). */
  maxMain: number;
  /** Most SOL at cost across main positions. */
  maxExposureSol: number;
  buySlipBps: number;
  /** Guardrail pacing. */
  targetCoins: number;
  /** Slots assumed for the full window when pacing probes (6h is roughly 100k slots). */
  paceSlots: number;
  probeSol: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 40,
  maxAge: 600,
  minRqSol: 9,
  winShort: 15,
  minNetShort: 3.0,
  minBuyersShort: 6,
  winLong: 60,
  minNetLong: 3.5,
  maxSellShare: 0.45,
  nearHigh: 0.9,
  whaleSol: 3.0,
  whaleMinNet: 2.0,
  whaleMinBuyers: 4,
  initialSol: 0.12,
  addSol: 0.12,
  maxStakeSol: 0.36,
  minBuySol: 0.02,
  addStep: 1.05,
  addMinNet: 1.0,
  stopLoss: 0.22,
  trailArm: 0.3,
  trail: 0.22,
  fadeNetSol: 1.5,
  maxHold: 2500,
  cooldown: 300,
  maxEntriesPerCoin: 2,
  maxMain: 4,
  maxExposureSol: 3.5,
  buySlipBps: 2500,
  targetCoins: 24,
  paceSlots: 100_000,
  probeSol: 0.02,
};

const LAMPORTS = 1e9;
const CURVE_FEE_BPS = 125; // protocol 95 + creator 30, the fallback the harness quotes

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastBuyPrice: number;
}

interface Flow {
  net: number;
  buySol: number;
  sellSol: number;
  buyers: number;
  bigBuy: number;
  high: number;
  lastPrice: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Map<Pubkey, boolean>(); // mint -> sell sent?
  const roundTripCoins = new Set<Pubkey>();
  const boughtCoins = new Set<Pubkey>();
  let firstSlot: number | null = null;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Flow statistics over the last `window` slots of a tape, at slot `now`. */
  const flow = (t: Tape, now: number, window: number): Flow => {
    let net = 0;
    let buySol = 0;
    let sellSol = 0;
    let bigBuy = 0;
    let high = 0;
    let lastPrice = 0;
    const buyers = new Set<string>();
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot < now - window) break;
      if (tr.buy) {
        net += tr.sol;
        buySol += tr.sol;
        buyers.add(tr.user);
        if (tr.sol > bigBuy) bigBuy = tr.sol;
      } else {
        net -= tr.sol;
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
      if (lastPrice === 0) lastPrice = tr.price;
    }
    return { net, buySol, sellSol, buyers: buyers.size, bigBuy, high, lastPrice };
  };

  /** SOL value of closing `tokens` now: curve quote minus curve fees and one tx fee. */
  const closeValue = (state: BotState, mint: Pubkey, tokens: bigint): number => {
    const c = state.curves.get(mint);
    if (c === undefined || tokens <= 0n) return 0;
    const vq = Number(c.virtual_quote_reserves);
    const vt = Number(c.virtual_token_reserves);
    const t = Number(tokens);
    if (vq <= 0 || vt <= 0) return 0;
    const raw = (t * vq) / (vt + t);
    const capped = Math.min(raw, Number(c.real_quote_reserves));
    const net = capped * (1 - CURVE_FEE_BPS / 10_000);
    return Math.max(0, net - Number(state.txFeeLamports())) / LAMPORTS;
  };

  const priceOf = (state: BotState, mint: Pubkey): number => {
    const c = state.curves.get(mint);
    if (c === undefined) return 0;
    const vt = Number(c.virtual_token_reserves);
    return vt > 0 ? Number(c.virtual_quote_reserves) / vt : 0;
  };

  /** Entry test; returns a ranking score when the coin qualifies, else -1. */
  const entryScore = (state: BotState, mint: Pubkey, now: number): number => {
    const t = tapes.get(mint);
    const c = state.curves.get(mint);
    if (t === undefined || c === undefined || c.complete) return -1;
    if (t.created === null) return -1;
    const age = now - t.created;
    if (age < p.minAge || age > p.maxAge) return -1;
    if (t.entries >= p.maxEntriesPerCoin) return -1;
    if (now - t.lastExit < p.cooldown) return -1;
    const rq = Number(c.real_quote_reserves) / LAMPORTS;
    if (rq < p.minRqSol) return -1;
    const fs = flow(t, now, p.winShort);
    const fl = flow(t, now, p.winLong);
    if (fl.net < p.minNetLong) return -1;
    if (fs.buySol <= 0 || fs.sellSol > p.maxSellShare * fs.buySol) return -1;
    const price = priceOf(state, mint);
    if (fl.high > 0 && price < p.nearHigh * fl.high) return -1;
    const broad = fs.net >= p.minNetShort && fs.buyers >= p.minBuyersShort;
    const whale = fs.bigBuy >= p.whaleSol && fs.net >= p.whaleMinNet && fs.buyers >= p.whaleMinBuyers;
    if (!broad && !whale) return -1;
    // Rank by inflow strength per unit of reserve, breadth as a mild bonus.
    return fs.net / Math.max(rq, 1) + 0.02 * fs.buyers + (whale ? 0.05 : 0);
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      if (firstSlot === null) firstSlot = now;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Fold this batch's events into tapes.
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const vt = Number(BigInt(e.virtual_token_reserves));
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol: Number(BigInt(e.quote_amount)) / LAMPORTS,
            user: e.user,
            price: vt > 0 ? Number(BigInt(e.virtual_quote_reserves)) / vt : 0,
          });
          // Keep only what the longest window can still read, plus a margin.
          const keepFrom = e.slot - p.winLong - 10;
          while (t.trades.length > 0 && t.trades[0]!.slot < keepFrom) t.trades.shift();
        }
      }
      // Fold fills into position bookkeeping.
      for (const f of batch.fills) {
        if (f.status !== 'filled') continue;
        if (f.side === 'buy') {
          boughtCoins.add(f.mint);
          const h = held.get(f.mint);
          if (h !== undefined) h.filled = true;
          if (probes.has(f.mint)) probes.set(f.mint, false);
        } else {
          if (boughtCoins.has(f.mint)) roundTripCoins.add(f.mint);
          probes.delete(f.mint);
        }
      }

      const orders: OrderInput[] = [];
      const caps = state.hello.caps;
      let freeCash = Number(state.freeCashLamports()) / LAMPORTS;

      // --- exits first: they free position slots and cash for entries.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!state.pending.size || ![...state.pending.values()].some((x) => x.order.mint === mint)) {
            held.delete(mint);
            const t = tapes.get(mint);
            if (t !== undefined && h.filled) t.lastExit = now;
          }
          continue;
        }
        if (h.exiting) continue;
        const value = closeValue(state, mint, pos.token_amount);
        if (value > h.peakValue) h.peakValue = value;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const t = tapes.get(mint);
        const fs = t !== undefined ? flow(t, now, p.winShort) : null;
        const stop = cost > 0 && value <= cost * (1 - p.stopLoss);
        const trail = cost > 0 && h.peakValue >= cost * (1 + p.trailArm) && value <= h.peakValue * (1 - p.trail);
        const fade = fs !== null && fs.net <= -p.fadeNetSol;
        const time = now - h.opened >= p.maxHold;
        if (stop || trail || fade || time) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
          h.exiting = true;
          freeCash -= tx;
        }
      }

      // --- pyramid adds into confirmed strength.
      let exposure = 0;
      for (const [mint] of held) {
        const pos = state.positions.get(mint);
        if (pos !== undefined) exposure += Number(pos.cost_lamports) / LAMPORTS;
      }
      for (const [mint, h] of held) {
        if (h.exiting || !h.filled) continue;
        if (h.invested >= p.maxStakeSol) continue;
        if (orders.length >= caps.max_orders_per_batch) break;
        const t = tapes.get(mint);
        if (t === undefined) continue;
        const price = priceOf(state, mint);
        if (price < h.lastBuyPrice * p.addStep) continue;
        const fs = flow(t, now, p.winShort);
        if (fs.net < p.addMinNet) continue;
        const cap = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        const want = Math.min(p.addSol, p.maxStakeSol - h.invested, cap);
        if (want < p.minBuySol) continue;
        if (exposure + want > p.maxExposureSol) continue;
        if (freeCash < want + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(want * LAMPORTS)), max_slippage_bps: p.buySlipBps });
        h.invested += want;
        h.lastBuyPrice = price;
        exposure += want;
        freeCash -= want + tx;
      }

      // --- fresh entries, best score first.
      const mainOpen = [...held.keys()].filter((m) => !probes.has(m)).length;
      let slotsLeft = Math.min(p.maxMain - mainOpen, caps.max_open_positions - state.committedPositionCount());
      if (slotsLeft > 0 && orders.length < caps.max_orders_per_batch) {
        const scored: { mint: Pubkey; score: number }[] = [];
        for (const e of batch.events) {
          if (e.event !== 'TradeEvent') continue;
          if (held.has(e.mint) || probes.has(e.mint)) continue;
          if (scored.some((s) => s.mint === e.mint)) continue;
          const score = entryScore(state, e.mint, now);
          if (score >= 0) scored.push({ mint: e.mint, score });
        }
        scored.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
        for (const s of scored) {
          if (slotsLeft <= 0 || orders.length >= caps.max_orders_per_batch) break;
          const cap = Number(state.maxBuyLamports(s.mint)) / LAMPORTS;
          const want = Math.min(p.initialSol, cap);
          if (want < p.minBuySol) continue;
          if (exposure + want > p.maxExposureSol) continue;
          if (freeCash < want + tx) continue;
          orders.push({ side: 'buy', mint: s.mint, quote_lamports: BigInt(Math.floor(want * LAMPORTS)), max_slippage_bps: p.buySlipBps });
          const t = tapeOf(s.mint);
          t.entries += 1;
          held.set(s.mint, { opened: now, peakValue: 0, invested: want, exiting: false, filled: false, lastBuyPrice: priceOf(state, s.mint) });
          exposure += want;
          freeCash -= want + tx;
          slotsLeft -= 1;
        }
      }

      // --- guardrail probes: top up the round-trip coin count when it lags pace.
      const elapsed = now - firstSlot;
      const due = Math.floor((p.targetCoins * Math.min(elapsed, p.paceSlots)) / p.paceSlots);
      // Sell probes that landed.
      for (const [mint, sellSent] of probes) {
        if (sellSent) continue;
        const pos = state.positions.get(mint);
        if (pos !== undefined && pos.token_amount > 0n && orders.length < caps.max_orders_per_batch) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
          probes.set(mint, true);
          freeCash -= tx;
        }
      }
      if (roundTripCoins.size + probes.size < due && orders.length < caps.max_orders_per_batch) {
        if (state.committedPositionCount() < caps.max_open_positions && freeCash > p.probeSol + tx) {
          // Most liquid curve with a recent trade that we do not already hold.
          let best: Pubkey | null = null;
          let bestRq = 0;
          for (const [mint, c] of state.curves) {
            if (c.complete || held.has(mint) || probes.has(mint) || roundTripCoins.has(mint)) continue;
            if (now - c.reserves_slot > 60) continue;
            const r = Number(c.real_quote_reserves) / LAMPORTS;
            if (r > bestRq) {
              bestRq = r;
              best = mint;
            }
          }
          if (best !== null && bestRq >= 20) {
            const cap = Number(state.maxBuyLamports(best)) / LAMPORTS;
            const want = Math.min(p.probeSol, cap);
            if (want >= 0.011) {
              orders.push({ side: 'buy', mint: best, quote_lamports: BigInt(Math.floor(want * LAMPORTS)), max_slippage_bps: 10_000 });
              probes.set(best, false);
              freeCash -= want + tx;
            }
          }
        }
      }

      return orders.slice(0, caps.max_orders_per_batch);
    },
  };
}
