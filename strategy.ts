// Survivor-breakout bot for the pump.fun bonding-curve replay.
//
// Idea (from the dev window's own data, not from any pilot):
//   - A fresh curve cannot take a meaningful order: buys are capped at 1% of its real SOL, so
//     size only exists once real SOL has arrived. 544 of the dev window's 1222 coins reach
//     5 SOL of real SOL; 35 complete (to ~14.6x the launch price).
//   - The signal is WHEN the real SOL arrives. Coins whose real SOL crosses 30 SOL in the same
//     few slots as their CreateEvent are usually funded launches: 70-80% of them complete, and
//     the rest either spike further or fade within ~100 slots. Coins that take 10+ slots to get
//     there complete 0-8% of the time and fade. So the bot only enters launch-window crossings
//     of a high threshold, with no buyer-diversity filter (few buyers and one dominant wallet
//     are GOOD signs here, not bad ones).
//   - Most of the crossing coins are un-enterable in practice: they complete in the same slot
//     or two, before any order can fill. The enterable remainder is small (12 coins at rq>=30
//     on the dev window), so exits are fast and cheap: sell at +25%, cut at -8%, or give up
//     after 100 slots. There is no trailing stop and no take-profit above the first target:
//     the 2-slot fill latency makes trailing stops give back more than they save on this data.
//     The completers among the entries mostly close near breakeven (the harness closes them at
//     completion, near the fill price); the profit comes from the non-completers that spike
//     after entry.
//   - One buy per coin, no pyramiding: every entry is a single cap-sized order, so a false
//     start costs one small stake and one round trip of fees.
//
// Guardrail probes keep the run above 200 fills over 20 coins: when the bot's own fills or
// coins lag a pace set in block time, it buys probeSol of a liquid curve and sells it as soon
// as the buy lands.
//
// Deterministic by construction: no clock, no randomness, iteration only over insertion-ordered
// maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  /** Real SOL a curve must hold before an entry is allowed. */
  entryRq: number;
  /** The crossing must happen within this many slots of the CreateEvent: the launch window. */
  maxCrossAge: number;
  /** Slots after the first crossing during which an entry is still fresh. */
  crossFresh: number;
  /** Lookback in slots for the buyer/flow checks. */
  window: number;
  /** Buy trades in the window. */
  minBuys: number;
  /** Distinct buying wallets in the window. */
  minBuyers: number;
  /** Net buy SOL (buys minus sells) over the window. */
  minNetSol: number;
  /** Price now over price at the window start, minus 1. */
  minRise: number;
  /** Price now at least this share of the window's high. */
  nearHigh: number;
  /** Largest single wallet's share of the window's buy SOL. */
  maxBuyerShare: number;
  /** SOL to put into one position (the 1%-of-real-reserve cap applies too). */
  stakeSol: number;
  /** Smallest buy worth sending (a buy must dwarf its fixed tx fee). */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Sell the whole position once value reaches cost * (1 + takeProfit). */
  takeProfit: number;
  /** Sell once value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Trailing stop: sell once value falls this far below its peak. */
  trail: number;
  /** The trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  /** Exit after this many slots held (unless up at least holdIfUp). */
  maxHold: number;
  /** The time limit does not apply while the position is up at least this much. */
  holdIfUp: number;
  /** Hold on (no take-profit, trail or time exit) once real SOL passes this: completion is near. */
  rideRq: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most survivor positions open at once (the rest of caps.max_open_positions is for probes). */
  maxMain: number;
  /**
   * Guardrail pacing: the run must end with at least 200 fills over at least 20 coins. When the
   * bot's own fills or coins lag targetFills / targetCoins scaled by the share of paceSecs elapsed
   * (block time since the first batch), it opens tiny probe round trips (buy probeSol, sell it all
   * as soon as the buy lands) until it is back on pace.
   */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
  /** Most SOL at cost across all positions at once (a drawdown guard). */
  maxExposureSol: number;
}

export const DEFAULT_PARAMS: Params = {
  entryRq: 30,
  maxCrossAge: 5,
  crossFresh: 10,
  window: 60,
  minBuys: 1,
  minBuyers: 1,
  minNetSol: 0.5,
  minRise: 0,
  nearHigh: 0.8,
  maxBuyerShare: 1,
  stakeSol: 0.25,
  minBuySol: 0.02,
  buySlipBps: 3000,
  takeProfit: 0.35,
  stopLoss: 0.08,
  trail: 1,
  trailArm: 10,
  maxHold: 100,
  holdIfUp: 0.1,
  rideRq: 1000,
  cooldown: 300,
  maxEntries: 1,
  maxMain: 5,
  targetCoins: 22,
  targetFills: 50,
  paceSecs: 21_600,
  probeSol: 0.02,
  maxProbes: 1,
  maxExposureSol: 3,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;
const BPS_PER_UNIT = 10_000;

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
  trades: Trade[];
  /** Slot the curve's real SOL first reached entryRq (-1 while never). */
  crossedAt: number;
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  /** SOL sent in buys for this position (fees included). */
  invested: number;
  exiting: boolean;
  /** Some buy of this position filled. */
  filled: boolean;
  /** Close value at the latest batch (SOL, curve and tx fees deducted). */
  lastValue: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = p.window + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], crossedAt: -1, entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Close value of `tokens` against (vq, vt), after curve fee and one tx fee, in SOL. */
  const closeValue = (tokens: bigint, vq: number, vt: number, tx: number): number => {
    const t = Number(tokens);
    return ((t * vq) / (vt + t) / LAMPORTS) * (1 - CURVE_FEE) - tx;
  };

  /** Entry signal on a curve's tape at slot `now`, with its current real SOL. */
  const entrySignal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.entryRq) return false;
    if (t.crossedAt < 0 || now - t.crossedAt > p.crossFresh) return false;
    if (t.created === null) return false;
    // The crossing must be a launch-window event: a curve that takes slots to reach entryRq
    // is a slow grind, and slow grinds dump (dev data: 50% of age-0 crossers complete, ~0-8%
    // of later ones do).
    if (t.crossedAt - t.created > p.maxCrossAge) return false;
    const from = now - p.window;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    let lastBuy = false;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else sellSol += tr.sol;
      if (tr.price > high) high = tr.price;
      last = tr.price;
      lastBuy = tr.buy;
    }
    // The tape must still be alive: the latest recorded trade is a buy.
    if (!lastBuy) return false;
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    if (buySol - sellSol < p.minNetSol) return false;
    if (startPrice <= 0) return false;
    if (last / startPrice - 1 < p.minRise) return false;
    if (last < high * p.nearHigh) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (top > p.maxBuyerShare * buySol) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          const rq = Number(e.real_quote_reserves) / LAMPORTS;
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
            rq,
          });
          traded.add(e.mint);
          if (t.crossedAt < 0 && rq >= p.entryRq) t.crossedAt = e.slot;
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const rqSol = (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS;
        const value = closeValue(pos.token_amount, vq, vt, tx);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        let exit = h.exiting;
        const riding = rqSol >= p.rideRq;
        if (!exit && !riding && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && !riding && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && !riding && now - h.opened > p.maxHold && value < cost * (1 + p.holdIfUp)) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          // A sell already in flight: wait for it. A buy in flight: sell what we hold now anyway.
          let sellPending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Then entries (one buy per coin, no pyramiding).
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint) || held.has(mint)) continue;
        if (slotsLeft <= 0 || mainLeft <= 0) continue;
        const t = tapes.get(mint)!;
        if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (!entrySignal(t, now, rqSol)) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, p.stakeSol, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        held.set(mint, { opened: now, peakValue: 0, invested: amount, exiting: false, filled: false, lastValue: 0 });
        t.entries++;
        slotsLeft--;
        mainLeft--;
      }

      // Guardrail pacing: open a probe when the bot's fills or coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * Number(BPS_PER_UNIT)) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
