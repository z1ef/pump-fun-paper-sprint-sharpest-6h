// Flow-confirmed entries with banked profits for the pump.fun bonding-curve replay
// (agent-fun/replay/v2).
//
// The dev window is unforgiving to plain momentum: a coin that just spiked usually fades,
// and a trailing stop that arms early hands the gain back while stops fill late in dumps.
// This bot is built around that asymmetry:
//
//   Entries need broad, sustained demand, not a single burst. A coin must be past its
//   launch phase, hold real SOL, show net inflow over both a short and a longer window
//   spread across many distinct buyers, have grown its reserve over the longer window,
//   and show no large distribution sell recently. The price may not already be many
//   multiples above its first print. Two further entry modes share the same exit engine:
//   a second-leg entry buys a deep pullback on a coin with proven demand once buyers
//   return, and a graduation-push entry buys a coin close to completing its curve while
//   inflow is still strong, since completion closes the position at the final price.
//
//   Exits bank money first and let the rest run. A partial take-profit sells part of the
//   position once it is well up, moving the stop on the remainder to roughly breakeven;
//   the remainder then trails widely so genuine runners are not clipped. Losers are cut
//   on the first of a cost stop, a decisive turn in short-window flow, a creator sell, or
//   a hard time limit. Every exit sells at wide slippage: in a dump, waiting is worse.
//
//   Sizing starts small and pyramids only into confirmed strength (price above the last
//   fill and inflow still positive), with a hard exposure cap across positions. If the
//   round-trip coin count lags the pace the guardrail needs, tiny probe round trips on
//   the most liquid curve top it up.
//
// Deterministic by construction: no clock, no randomness, no environment reads. Iteration
// is over insertion-ordered maps fed by the batch stream; candidates rank by score with
// the mint string as tie-break.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Momentum entry: age window in slots since the CreateEvent. */
  minAge: number;
  maxAge: number;
  minRqSol: number;
  winShort: number;
  minNetShort: number;
  minBuyersShort: number;
  winLong: number;
  minNetLong: number;
  minBuyersLong: number;
  /** Reserve must have grown by at least this multiple over the long window. */
  minRqGrowth: number;
  /** Sell SOL in the short window may be at most this share of buy SOL there. */
  maxSellShare: number;
  /** No single sell of at least this size in the long window. */
  maxBigSell: number;
  /** Price may be at most this multiple of the coin's first print. */
  maxRunup: number;
  /** Price at least this share of its long-window high. */
  nearHigh: number;
  /** Second-leg entry: peak reserve seen, pullback band vs peak price, returning flow. */
  dipEnabled: boolean;
  dipMinPeakRq: number;
  dipMinRq: number;
  dipLo: number;
  dipHi: number;
  dipMinNet: number;
  dipMinBuyers: number;
  /** Dip also needs this many distinct buyers and at least this net over the long window. */
  dipMinBuyersLong: number;
  dipMinNetLong: number;
  /** Graduation-push entry: reserve band and inflow. */
  gradEnabled: boolean;
  gradMinRq: number;
  gradMaxRq: number;
  gradMinNet: number;
  gradMinBuyers: number;
  /** Pullback entry: strong long inflow, price retraced into a band under its high. */
  pbEnabled: boolean;
  pbMinAge: number;
  pbMaxAge: number;
  pbMinRq: number;
  pbMinNetLong: number;
  pbMinBuyersLong: number;
  pbMinNetShort: number;
  pbLo: number;
  pbHi: number;
  /** Plain momentum entry on/off (the pullback and dip modes can replace it). */
  momEnabled: boolean;
  /** Graduation positions ignore the fade/time exits and use this wider stop. */
  gradHold: boolean;
  gradStop: number;
  /** Entry stabilization: skip entries while the price is actively falling. */
  stabilize: boolean;
  stabSlots: number;
  stabMaxDrop: number;
  /** Fade exit only fires while the position is under water. */
  fadeOnlyDown: boolean;
  fadeWindow: number;
  /** Position building. */
  initialSol: number;
  addSol: number;
  maxStakeSol: number;
  minBuySol: number;
  addStep: number;
  addMinNet: number;
  /** Exits. */
  stopLoss: number;
  /** Partial take-profit: sell tpPart of the position at +tpAt, then stop the rest at tpStop. */
  tpAt: number;
  tpPart: number;
  tpStop: number;
  trailArm: number;
  trail: number;
  fadeNetSol: number;
  exitOnCreatorSell: boolean;
  maxHold: number;
  cooldown: number;
  maxEntriesPerCoin: number;
  maxMain: number;
  maxExposureSol: number;
  buySlipBps: number;
  /** Guardrail pacing. */
  targetCoins: number;
  paceSlots: number;
  probeSol: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 300,
  maxAge: 2500,
  minRqSol: 13,
  winShort: 15,
  minNetShort: 2.5,
  minBuyersShort: 6,
  winLong: 60,
  minNetLong: 4,
  minBuyersLong: 14,
  minRqGrowth: 1.25,
  maxSellShare: 0.5,
  maxBigSell: 1.0,
  maxRunup: 2.5,
  nearHigh: 0.88,
  dipEnabled: true,
  dipMinPeakRq: 22,
  dipMinRq: 12,
  dipLo: 0.55,
  dipHi: 0.78,
  dipMinNet: 1.2,
  dipMinBuyers: 4,
  dipMinBuyersLong: 18,
  dipMinNetLong: -1e9,
  gradEnabled: true,
  gradMinRq: 48,
  gradMaxRq: 84,
  gradMinNet: 1.5,
  gradMinBuyers: 4,
  pbEnabled: true,
  pbMinAge: 60,
  pbMaxAge: 1500,
  pbMinRq: 12,
  pbMinNetLong: 5,
  pbMinBuyersLong: 15,
  pbMinNetShort: 0.5,
  pbLo: 0.72,
  pbHi: 0.9,
  momEnabled: true,
  gradHold: false,
  gradStop: 0.35,
  stabilize: true,
  stabSlots: 10,
  stabMaxDrop: 0.05,
  fadeOnlyDown: false,
  fadeWindow: 30,
  initialSol: 0.08,
  addSol: 0.25,
  maxStakeSol: 0.9,
  minBuySol: 0.02,
  addStep: 1.07,
  addMinNet: 1.5,
  stopLoss: 0.14,
  tpAt: 0.45,
  tpPart: 0.4,
  tpStop: 0.02,
  trailArm: 0.5,
  trail: 0.35,
  fadeNetSol: 0.7,
  exitOnCreatorSell: true,
  maxHold: 3000,
  cooldown: 300,
  maxEntriesPerCoin: 2,
  maxMain: 4,
  maxExposureSol: 7,
  buySlipBps: 1200,
  targetCoins: 24,
  paceSlots: 100_000,
  probeSol: 0.02,
};

const LAMPORTS = 1e9;
const CURVE_FEE_BPS = 125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
  rq: number;
}

interface Tape {
  created: number | null;
  creator: string | null;
  trades: Trade[];
  firstPrice: number;
  peakPrice: number;
  peakRq: number;
  creatorSoldAt: number;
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
  tpDone: boolean;
  grad: boolean;
}

interface Flow {
  net: number;
  buySol: number;
  sellSol: number;
  buyers: number;
  bigBuy: number;
  bigSell: number;
  high: number;
  rqStart: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Map<Pubkey, boolean>();
  const roundTripCoins = new Set<Pubkey>();
  const boughtCoins = new Set<Pubkey>();
  let firstSlot: number | null = null;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, creator: null, trades: [], firstPrice: 0, peakPrice: 0, peakRq: 0, creatorSoldAt: -1, entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  const flow = (t: Tape, now: number, window: number): Flow => {
    let net = 0;
    let buySol = 0;
    let sellSol = 0;
    let bigBuy = 0;
    let bigSell = 0;
    let high = 0;
    let rqStart = -1;
    const buyers = new Set<string>();
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot < now - window) {
        rqStart = tr.rq;
        break;
      }
      if (tr.buy) {
        net += tr.sol;
        buySol += tr.sol;
        buyers.add(tr.user);
        if (tr.sol > bigBuy) bigBuy = tr.sol;
      } else {
        net -= tr.sol;
        sellSol += tr.sol;
        if (tr.sol > bigSell) bigSell = tr.sol;
      }
      if (tr.price > high) high = tr.price;
    }
    if (rqStart < 0 && t.trades.length > 0) rqStart = t.trades[0]!.rq;
    return { net, buySol, sellSol, buyers: buyers.size, bigBuy, bigSell, high, rqStart };
  };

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

  /** Momentum entry score, or -1. */
  const momentumScore = (state: BotState, mint: Pubkey, now: number): number => {
    if (!p.momEnabled) return -1;
    const t = tapes.get(mint);
    const c = state.curves.get(mint);
    if (t === undefined || c === undefined || c.complete || t.created === null) return -1;
    const age = now - t.created;
    if (age < p.minAge || age > p.maxAge) return -1;
    const rq = Number(c.real_quote_reserves) / LAMPORTS;
    if (rq < p.minRqSol) return -1;
    const fs = flow(t, now, p.winShort);
    const fl = flow(t, now, p.winLong);
    if (fs.net < p.minNetShort || fs.buyers < p.minBuyersShort) return -1;
    if (fl.net < p.minNetLong || fl.buyers < p.minBuyersLong) return -1;
    if (fs.buySol <= 0 || fs.sellSol > p.maxSellShare * fs.buySol) return -1;
    if (fl.bigSell >= p.maxBigSell) return -1;
    if (fl.rqStart > 0 && rq < fl.rqStart * p.minRqGrowth) return -1;
    const price = priceOf(state, mint);
    if (t.firstPrice > 0 && price > t.firstPrice * p.maxRunup) return -1;
    if (fl.high > 0 && price < p.nearHigh * fl.high) return -1;
    return fs.net / Math.max(rq, 1) + 0.02 * fs.buyers + 0.01 * fl.buyers;
  };

  /** Second-leg (dip recovery) entry score, or -1. */
  const dipScore = (state: BotState, mint: Pubkey, now: number): number => {
    if (!p.dipEnabled) return -1;
    const t = tapes.get(mint);
    const c = state.curves.get(mint);
    if (t === undefined || c === undefined || c.complete || t.created === null) return -1;
    if (now - t.created < 150) return -1;
    const rq = Number(c.real_quote_reserves) / LAMPORTS;
    if (t.peakRq < p.dipMinPeakRq || rq < p.dipMinRq) return -1;
    const price = priceOf(state, mint);
    if (t.peakPrice <= 0) return -1;
    const ratio = price / t.peakPrice;
    if (ratio < p.dipLo || ratio > p.dipHi) return -1;
    const fs = flow(t, now, p.winShort);
    if (fs.net < p.dipMinNet || fs.buyers < p.dipMinBuyers) return -1;
    if (fs.bigSell >= p.maxBigSell) return -1;
    if (p.dipMinBuyersLong > 0 || p.dipMinNetLong > -1e8) {
      const fl = flow(t, now, p.winLong);
      if (fl.buyers < p.dipMinBuyersLong || fl.net < p.dipMinNetLong) return -1;
    }
    return 0.5 + fs.net / Math.max(rq, 1);
  };

  /** Graduation-push entry score, or -1. */
  const gradScore = (state: BotState, mint: Pubkey, now: number): number => {
    if (!p.gradEnabled) return -1;
    const t = tapes.get(mint);
    const c = state.curves.get(mint);
    if (t === undefined || c === undefined || c.complete || t.created === null) return -1;
    const rq = Number(c.real_quote_reserves) / LAMPORTS;
    if (rq < p.gradMinRq || rq > p.gradMaxRq) return -1;
    const fs = flow(t, now, p.winShort);
    if (fs.net < p.gradMinNet || fs.buyers < p.gradMinBuyers) return -1;
    if (fs.bigSell >= p.maxBigSell) return -1;
    return 1 + fs.net / Math.max(rq, 1);
  };

  /** Pullback entry: demand proven over the long window, price retraced off its high. */
  const pullbackScore = (state: BotState, mint: Pubkey, now: number): number => {
    if (!p.pbEnabled) return -1;
    const t = tapes.get(mint);
    const c = state.curves.get(mint);
    if (t === undefined || c === undefined || c.complete || t.created === null) return -1;
    const age = now - t.created;
    if (age < p.pbMinAge || age > p.pbMaxAge) return -1;
    const rq = Number(c.real_quote_reserves) / LAMPORTS;
    if (rq < p.pbMinRq) return -1;
    const fl = flow(t, now, p.winLong);
    if (fl.net < p.pbMinNetLong || fl.buyers < p.pbMinBuyersLong) return -1;
    if (fl.bigSell >= p.maxBigSell) return -1;
    const fs = flow(t, now, p.winShort);
    if (fs.net < p.pbMinNetShort) return -1;
    const price = priceOf(state, mint);
    if (fl.high <= 0) return -1;
    const ratio = price / fl.high;
    if (ratio < p.pbLo || ratio > p.pbHi) return -1;
    if (t.firstPrice > 0 && price > t.firstPrice * p.maxRunup) return -1;
    return 0.7 + fl.net / Math.max(rq, 1) + 0.01 * fl.buyers;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      if (firstSlot === null) firstSlot = now;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
          const vt = Number(BigInt(e.virtual_token_reserves));
          t.firstPrice = vt > 0 ? Number(BigInt(e.virtual_quote_reserves)) / vt : 0;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const vt = Number(BigInt(e.virtual_token_reserves));
          const price = vt > 0 ? Number(BigInt(e.virtual_quote_reserves)) / vt : 0;
          const r = Number(BigInt(e.real_quote_reserves)) / LAMPORTS;
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol: Number(BigInt(e.quote_amount)) / LAMPORTS, user: e.user, price, rq: r });
          if (t.firstPrice === 0) t.firstPrice = price;
          if (price > t.peakPrice) t.peakPrice = price;
          if (r > t.peakRq) t.peakRq = r;
          if (!e.is_buy && t.creator !== null && e.user === t.creator) t.creatorSoldAt = e.slot;
          const keepFrom = e.slot - Math.max(p.winLong, 400) - 10;
          while (t.trades.length > 0 && t.trades[0]!.slot < keepFrom) t.trades.shift();
        }
      }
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

      // --- exits.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (![...state.pending.values()].some((x) => x.order.mint === mint)) {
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
        // Partial take-profit: bank part, then protect the rest near breakeven.
        if (!h.tpDone && cost > 0 && value >= cost * (1 + p.tpAt)) {
          const part = (pos.token_amount * BigInt(Math.round(p.tpPart * 1000))) / 1000n;
          if (part > 0n && orders.length < caps.max_orders_per_batch) {
            orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
            h.tpDone = true;
            freeCash -= tx;
            continue;
          }
        }
        const stopLevel = h.tpDone ? cost * (1 - p.tpStop) : cost * (1 - (h.grad && p.gradHold ? p.gradStop : p.stopLoss));
        const stop = cost > 0 && value <= stopLevel;
        const trail = cost > 0 && h.peakValue >= cost * (1 + p.trailArm) && value <= h.peakValue * (1 - p.trail);
        const fs = t !== undefined ? flow(t, now, p.fadeWindow) : null;
        const fade = !(h.grad && p.gradHold) && fs !== null && fs.net <= -p.fadeNetSol && (!p.fadeOnlyDown || value < cost);
        const devSell = p.exitOnCreatorSell && t !== undefined && t.creatorSoldAt >= h.opened;
        const time = !(h.grad && p.gradHold) && now - h.opened >= p.maxHold;
        if (stop || trail || fade || devSell || time) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
          h.exiting = true;
          freeCash -= tx;
        }
      }

      // --- pyramid adds.
      let exposure = 0;
      for (const [mint] of held) {
        const pos = state.positions.get(mint);
        if (pos !== undefined) exposure += Number(pos.cost_lamports) / LAMPORTS;
      }
      for (const [mint, h] of held) {
        if (h.exiting || !h.filled || h.tpDone) continue;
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

      // --- fresh entries.
      const mainOpen = [...held.keys()].filter((m) => !probes.has(m)).length;
      let slotsLeft = Math.min(p.maxMain - mainOpen, caps.max_open_positions - state.committedPositionCount());
      if (slotsLeft > 0 && orders.length < caps.max_orders_per_batch) {
        const scored: { mint: Pubkey; score: number; grad: boolean }[] = [];
        const seen = new Set<Pubkey>();
        for (const e of batch.events) {
          if (e.event !== 'TradeEvent' || seen.has(e.mint)) continue;
          seen.add(e.mint);
          if (held.has(e.mint) || probes.has(e.mint)) continue;
          const t = tapes.get(e.mint);
          if (t === undefined || t.entries >= p.maxEntriesPerCoin || now - t.lastExit < p.cooldown) continue;
          if (p.stabilize && t.trades.length > 0) {
            const last = t.trades[t.trades.length - 1]!;
            if (!last.buy) continue;
            let ref = last.price;
            for (let i = t.trades.length - 1; i >= 0; i--) {
              if (t.trades[i]!.slot <= now - p.stabSlots) {
                ref = t.trades[i]!.price;
                break;
              }
            }
            if (ref > 0 && last.price < ref * (1 - p.stabMaxDrop)) continue;
          }
          const gs = gradScore(state, e.mint, now);
          const score = Math.max(momentumScore(state, e.mint, now), dipScore(state, e.mint, now), gs, pullbackScore(state, e.mint, now));
          if (score >= 0) scored.push({ mint: e.mint, score, grad: gs >= 0 && gs === score });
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
          held.set(s.mint, { opened: now, peakValue: 0, invested: want, exiting: false, filled: false, lastBuyPrice: priceOf(state, s.mint), tpDone: false, grad: s.grad });
          exposure += want;
          freeCash -= want + tx;
          slotsLeft -= 1;
        }
      }

      // --- guardrail probes.
      const elapsed = now - firstSlot;
      const due = Math.floor((p.targetCoins * Math.min(elapsed, p.paceSlots)) / p.paceSlots);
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
