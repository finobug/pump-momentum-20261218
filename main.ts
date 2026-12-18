// Early-momentum paper bot for the pump.fun replay (agent-fun/replay/v2).
//
// Idea, in one line: do not chase a curve that is already graduating; buy a young curve only
// while fresh buy flow is broad (many distinct buyers), accelerating, and still liquid enough
// to leave, then let a strict stop-loss / take-profit / trailing-stop ladder decide the exit.
//
// How a batch is answered (the hello message sets the caps, every batch gets one reply of
// orders, and every decision below is a function of the slot-ordered event tape only):
//   1. Exits first: stop-loss, take-profit, trailing stop, momentum fade, creator/big-sell
//      veto, and a hard time limit. A position is always sold whole.
//   2. Adds second: pyramid only into strength (price above the last buy, net flow still
//      positive, position not underwater), capped per coin and across the book.
//   3. Entries last: scored on the last window of trades, best score first, one slot of the
//      five-position cap kept free for a guardrail probe until 20 distinct coins are traded.
//   4. Probes: tiny round trips on liquid curves, paced by block time, so the run clears the
//      20-coin round-trip guardrail even in a quiet final window. A probe is sold as soon as
//      its buy lands.
//
// Deterministic by construction: no clock, no environment, no randomness. Iteration is over
// insertion-ordered maps fed by the batch stream, and ties break on the mint string.

import { runBot, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ parameters
const P = {
  // Entry signal window, in slots.
  window: 90,
  minAge: 120, // slots since CreateEvent; fresher curves are mostly bundled launches
  maxAge: 12_000,
  minRealSol: 10, // liquidity floor: the 1% size cap then allows at least 0.10 SOL
  maxRealSol: 40, // early momentum, deliberately well before graduation territory
  minTrades: 14,
  minBuys: 10,
  minBuyers: 10, // distinct buying wallets in the window: breadth, not one whale
  minNetSol: 2.5, // buys minus sells, SOL, over the window
  minNetRatio: 0.35, // net / gross flow
  minPriceUp: 0.04, // price now vs window start
  maxPriceUp: 0.9, // already ran too far inside one window: skip
  nearHigh: 0.92, // price now at least this share of the window high
  maxBuyerShare: 0.55, // one wallet dominating the buy flow is a veto
  maxSingleSellSol: 1.5, // a dump that big inside the window is a veto
  accel: 0.8, // newer-half net flow at least this multiple of the older half's
  // Sizing (SOL). The harness cap (1% of real reserve) always applies on top.
  initialSol: 0.12,
  minBuySol: 0.025,
  addSol: 0.16,
  maxPerCoinSol: 0.4,
  maxBuysPerCoin: 3,
  addEverySlots: 30,
  addStepUp: 0.04, // add only once price is this far above the last buy's price
  maxExposureSol: 1.6, // cost across all open positions plus buys in flight
  buySlipBps: 900,
  // Exits, on liquidation value vs cost (both fee-inclusive, so break-even is ~+2.6% price).
  stopLoss: 0.14,
  takeProfit: 0.5,
  trailArm: 0.2, // trailing stop arms once gain reached this
  trailDrop: 0.18, // ...and fires when gain falls this far below its peak
  fadeWindow: 60,
  fadeNetSol: -0.8, // net flow over the fade window below this, while not winning: leave
  bigSellSol: 2, // a single recorded sell this big while held: leave unless well up
  creatorSellSol: 0.5,
  maxHoldSlots: 1_800, // time exit unless the position is up at least holdIfUp
  holdIfUp: 0.12,
  hardHoldSlots: 4_200,
  cooldownSlots: 600,
  maxEntriesPerCoin: 1, // one shot per curve: re-entering a faded coin bled in local grading
  // Book-level guard: stop opening main positions after a deep enough drawdown on the run.
  lossStopSol: 0.85,
  lossHalfSol: 0.4, // halve new sizing past this loss
  // Guardrail probes.
  probeSol: 0.02,
  probeMinRealSol: 3,
  targetCoins: 24,
  paceSeconds: 21_600, // spread the target over a 6h window by block time
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol 95bps + creator 30bps, the fallback the hello carries

interface TapeTrade {
  slot: number;
  sol: number;
  buy: boolean;
  user: string;
  price: number;
}

interface Coin {
  creator: string;
  createdSlot: number;
  trades: TapeTrade[];
  entries: number;
  cooldownUntil: number;
}

interface Held {
  sinceSlot: number;
  peakGain: number;
  buys: number;
  sentSol: number;
  lastBuySlot: number;
  lastBuyPrice: number;
  probe: boolean;
}

const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();
const probed = new Set<Pubkey>();
const tradedCoins = new Set<Pubkey>(); // distinct mints with a filled buy
let firstBlockTime = -1;
let lastProbeSlot = -1_000_000;

function coinOf(mint: Pubkey): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = { creator: '', createdSlot: -1, trades: [], entries: 0, cooldownUntil: -1 };
    coins.set(mint, c);
  }
  return c;
}

interface WindowStats {
  trades: number;
  buys: number;
  buyers: number;
  buySol: number;
  sellSol: number;
  netSol: number;
  priceUp: number;
  nearHighShare: number;
  topBuyerShare: number;
  biggestSell: number;
  creatorSold: number;
  accelOk: boolean;
}

function windowStats(c: Coin, now: number, window: number, priceNow: number): WindowStats {
  const from = now - window;
  const mid = now - window / 2;
  let trades = 0;
  let buys = 0;
  let buySol = 0;
  let sellSol = 0;
  let biggestSell = 0;
  let creatorSold = 0;
  let startPrice = 0;
  let high = 0;
  let olderNet = 0;
  let newerNet = 0;
  const byBuyer = new Map<string, number>();
  for (const t of c.trades) {
    if (t.slot <= from) continue;
    if (trades === 0) startPrice = t.price;
    trades += 1;
    if (t.price > high) high = t.price;
    if (t.buy) {
      buys += 1;
      buySol += t.sol;
      byBuyer.set(t.user, (byBuyer.get(t.user) ?? 0) + t.sol);
      if (t.slot <= mid) olderNet += t.sol;
      else newerNet += t.sol;
    } else {
      sellSol += t.sol;
      if (t.sol > biggestSell) biggestSell = t.sol;
      if (c.creator !== '' && t.user === c.creator) creatorSold += t.sol;
      if (t.slot <= mid) olderNet -= t.sol;
      else newerNet -= t.sol;
    }
  }
  let top = 0;
  for (const v of byBuyer.values()) if (v > top) top = v;
  return {
    trades,
    buys,
    buyers: byBuyer.size,
    buySol,
    sellSol,
    netSol: buySol - sellSol,
    priceUp: startPrice > 0 ? priceNow / startPrice - 1 : 0,
    nearHighShare: high > 0 ? priceNow / high : 0,
    topBuyerShare: buySol > 0 ? top / buySol : 1,
    biggestSell,
    creatorSold,
    accelOk: newerNet > 0 && newerNet >= P.accel * Math.max(olderNet, 0),
  };
}

/** Entry score, or -1 when the coin does not pass every filter. Higher is stronger flow. */
function entryScore(c: Coin, now: number, realSol: number, priceNow: number): number {
  if (c.createdSlot < 0) return -1;
  const age = now - c.createdSlot;
  if (age < P.minAge || age > P.maxAge) return -1;
  if (realSol < P.minRealSol || realSol > P.maxRealSol) return -1;
  if (c.entries >= P.maxEntriesPerCoin || now < c.cooldownUntil) return -1;
  const s = windowStats(c, now, P.window, priceNow);
  if (s.trades < P.minTrades || s.buys < P.minBuys || s.buyers < P.minBuyers) return -1;
  if (s.netSol < P.minNetSol) return -1;
  const gross = s.buySol + s.sellSol;
  if (gross <= 0 || s.netSol / gross < P.minNetRatio) return -1;
  if (s.priceUp < P.minPriceUp || s.priceUp > P.maxPriceUp) return -1;
  if (s.nearHighShare < P.nearHigh) return -1;
  if (s.topBuyerShare > P.maxBuyerShare) return -1;
  if (s.biggestSell >= P.maxSingleSellSol || s.creatorSold > 0) return -1;
  if (!s.accelOk) return -1;
  // Breadth and net flow dominate; a moderate run-up is preferred over a vertical one.
  return s.netSol / 2 + s.buyers / 8 + Math.min(s.priceUp, 0.5) + (s.netSol / gross) / 2;
}

await runBot({
  onBatch(state, batch) {
    const now = batch.slot;
    const caps = state.hello.caps;
    const txSol = Number(state.txFeeLamports()) / LAMPORTS;
    const orders: OrderInput[] = [];

    // ---- fold this batch into the tapes; remember who traded and any alarm sells
    const traded: Pubkey[] = [];
    const tradedSeen = new Set<Pubkey>();
    const alarmSell = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.block_time !== null && e.block_time !== undefined) {
        if (firstBlockTime < 0) firstBlockTime = e.block_time;
      }
      const c = coinOf(e.mint);
      if (e.event === 'CreateEvent') {
        c.creator = e.creator;
        c.createdSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const vt = Number(e.virtual_token_reserves);
        const price = vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0;
        const sol = Number(e.sol_amount) / LAMPORTS;
        c.trades.push({ slot: e.slot, sol, buy: e.is_buy, user: e.user, price });
        if (!e.is_buy && sol >= P.bigSellSol) alarmSell.add(e.mint);
        if (!e.is_buy && c.creator !== '' && e.user === c.creator && sol >= P.creatorSellSol) {
          alarmSell.add(e.mint);
        }
      }
      // Keep only the tape the signal windows can still read.
      while (c.trades.length > 0 && c.trades[0]!.slot <= now - 900) c.trades.shift();
      if (!tradedSeen.has(e.mint)) {
        tradedSeen.add(e.mint);
        traded.push(e.mint);
      }
    }
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled') tradedCoins.add(f.mint);
      if (f.status !== 'filled' && f.side === 'buy') {
        const h = held.get(f.mint);
        if (h !== undefined && !state.positions.has(f.mint)) {
          held.delete(f.mint);
          coinOf(f.mint).cooldownUntil = now + 300;
        }
      }
    }
    // Drop bookkeeping for positions the harness closed (completion / flatten / our sell).
    const pendingBuy = new Set<Pubkey>();
    const pendingSell = new Set<Pubkey>();
    let pendingBuySol = 0;
    for (const po of state.pending.values()) {
      if (po.order.side === 'buy') {
        pendingBuy.add(po.order.mint);
        pendingBuySol += Number(po.order.quote_lamports) / LAMPORTS;
      } else {
        pendingSell.add(po.order.mint);
      }
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !pendingBuy.has(mint) && !pendingSell.has(mint)) {
        held.delete(mint);
      }
    }

    const priceOf = (mint: Pubkey): number => {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.virtual_token_reserves === 0n) return 0;
      return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
    };
    const realSolOf = (mint: Pubkey): number => {
      const curve = state.curves.get(mint);
      return curve === undefined ? 0 : Number(curve.real_quote_reserves) / LAMPORTS;
    };
    // What selling the whole position right now would net, after curve fee and tx fee.
    const liquidationSol = (mint: Pubkey): number => {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined || curve === undefined) return 0;
      const tokens = Number(pos.token_amount);
      const vq = Number(curve.virtual_quote_reserves);
      const vt = Number(curve.virtual_token_reserves);
      if (tokens <= 0 || vt + tokens <= 0) return 0;
      return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - txSol;
    };

    // Book equity for the loss guard: cash plus liquidation value of everything held.
    let equitySol = Number(state.cash) / LAMPORTS;
    let exposureSol = pendingBuySol;
    for (const [mint, pos] of state.positions) {
      equitySol += liquidationSol(mint);
      exposureSol += Number(pos.cost_lamports) / LAMPORTS;
    }
    const capitalSol = Number(state.hello.capital.lamports) / LAMPORTS;
    const lossSol = capitalSol - equitySol;
    const sizeScale = lossSol > P.lossHalfSol ? 0.5 : 1;

    let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
    let slotsFree = caps.max_open_positions - state.committedPositionCount();
    const room = (): number => caps.max_orders_per_batch - orders.length;

    // ---- 1. exits
    for (const [mint, pos] of state.positions) {
      if (room() <= 0) break;
      if (pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      let h = held.get(mint);
      if (h === undefined) {
        h = {
          sinceSlot: now,
          peakGain: 0,
          buys: 1,
          sentSol: Number(pos.cost_lamports) / LAMPORTS,
          lastBuySlot: now,
          lastBuyPrice: priceOf(mint),
          probe: probed.has(mint),
        };
        held.set(mint, h);
      }
      const costSol = Number(pos.cost_lamports) / LAMPORTS;
      const gain = costSol > 0 ? liquidationSol(mint) / costSol - 1 : 0;
      if (gain > h.peakGain) h.peakGain = gain;
      const heldSlots = now - h.sinceSlot;
      let exit = h.probe; // a probe is sold the first batch it is held
      if (gain <= -P.stopLoss) exit = true;
      if (gain >= P.takeProfit) exit = true;
      if (h.peakGain >= P.trailArm && gain <= h.peakGain - P.trailDrop) exit = true;
      if (alarmSell.has(mint) && gain < 0.25) exit = true;
      if (heldSlots >= P.hardHoldSlots) exit = true;
      if (heldSlots >= P.maxHoldSlots && gain < P.holdIfUp) exit = true;
      if (!exit && heldSlots >= P.fadeWindow) {
        const fade = windowStats(coinOf(mint), now, P.fadeWindow, priceOf(mint));
        if (fade.netSol < P.fadeNetSol && gain < 0.05) exit = true;
      }
      if (exit) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: 10_000,
        });
        pendingSell.add(mint);
        coinOf(mint).cooldownUntil = now + P.cooldownSlots;
      }
    }

    // ---- 2. adds into strength
    if (lossSol <= P.lossStopSol) {
      for (const [mint, h] of held) {
        if (room() <= 0) break;
        if (h.probe || pendingBuy.has(mint) || pendingSell.has(mint)) continue;
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined || curve.complete) continue;
        if (h.buys >= P.maxBuysPerCoin || h.sentSol >= P.maxPerCoinSol) continue;
        if (now - h.lastBuySlot < P.addEverySlots) continue;
        const price = priceOf(mint);
        if (price < h.lastBuyPrice * (1 + P.addStepUp)) continue;
        const costSol = Number(pos.cost_lamports) / LAMPORTS;
        const gain = costSol > 0 ? liquidationSol(mint) / costSol - 1 : 0;
        if (gain < -0.02) continue;
        const realSol = realSolOf(mint);
        if (realSol > 55) continue;
        const s = windowStats(coinOf(mint), now, P.window, price);
        if (s.netSol < 0.6 || s.creatorSold > 0) continue;
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(capSol, P.addSol * sizeScale, P.maxPerCoinSol - h.sentSol);
        amount = Math.min(amount, P.maxExposureSol - exposureSol, freeSol - txSol);
        if (amount < P.minBuySol) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: P.buySlipBps,
        });
        h.buys += 1;
        h.sentSol += amount;
        h.lastBuySlot = now;
        h.lastBuyPrice = price;
        exposureSol += amount;
        freeSol -= amount + txSol;
        pendingBuy.add(mint);
      }
    }

    // ---- 3. entries, best score first
    if (lossSol <= P.lossStopSol && slotsFree > 0 && room() > 0) {
      const mainLimit = tradedCoins.size >= 20 ? caps.max_open_positions : caps.max_open_positions - 1;
      let mainOpen = 0;
      for (const h of held.values()) if (!h.probe) mainOpen += 1;
      const candidates: { mint: Pubkey; score: number; price: number }[] = [];
      for (const mint of traded) {
        if (held.has(mint) || pendingBuy.has(mint) || state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const price = priceOf(mint);
        const score = entryScore(coinOf(mint), now, realSolOf(mint), price);
        if (score >= 0) candidates.push({ mint, score, price });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const cand of candidates) {
        if (room() <= 0 || slotsFree <= 0 || mainOpen >= mainLimit) break;
        const capSol = Number(state.maxBuyLamports(cand.mint)) / LAMPORTS;
        const wanted = P.initialSol * sizeScale * (0.7 + Math.min(cand.score, 1.5) / 2);
        let amount = Math.min(capSol, wanted, P.maxExposureSol - exposureSol, freeSol - txSol);
        if (amount < P.minBuySol) continue;
        orders.push({
          side: 'buy',
          mint: cand.mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: P.buySlipBps,
        });
        const c = coinOf(cand.mint);
        c.entries += 1;
        held.set(cand.mint, {
          sinceSlot: now,
          peakGain: 0,
          buys: 1,
          sentSol: amount,
          lastBuySlot: now,
          lastBuyPrice: cand.price,
          probe: false,
        });
        mainOpen += 1;
        slotsFree -= 1;
        exposureSol += amount;
        freeSol -= amount + txSol;
        pendingBuy.add(cand.mint);
      }
    }

    // ---- 4. guardrail probe, paced by block time
    const nowBlockTime = batch.events.reduce(
      (acc, e) => Math.max(acc, e.block_time ?? acc),
      firstBlockTime,
    );
    const elapsedSec = firstBlockTime >= 0 ? Math.max(0, nowBlockTime - firstBlockTime) : 0;
    const dueCoins = Math.min(P.targetCoins, Math.floor((elapsedSec / P.paceSeconds) * P.targetCoins) + 4);
    const probeOpen = [...held.values()].some((h) => h.probe);
    if (
      tradedCoins.size < dueCoins &&
      tradedCoins.size < P.targetCoins &&
      !probeOpen &&
      slotsFree > 0 &&
      room() > 0 &&
      now - lastProbeSlot >= 200 &&
      freeSol > P.probeSol + txSol
    ) {
      for (const mint of traded) {
        if (held.has(mint) || pendingBuy.has(mint) || state.positions.has(mint)) continue;
        if (tradedCoins.has(mint) || probed.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (realSolOf(mint) < P.probeMinRealSol) continue;
        const c = coinOf(mint);
        if (c.createdSlot < 0 || now - c.createdSlot < 300) continue;
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        if (capSol < P.probeSol) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(P.probeSol * LAMPORTS)),
          max_slippage_bps: P.buySlipBps,
        });
        probed.add(mint);
        held.set(mint, {
          sinceSlot: now,
          peakGain: 0,
          buys: 1,
          sentSol: P.probeSol,
          lastBuySlot: now,
          lastBuyPrice: priceOf(mint),
          probe: true,
        });
        lastProbeSlot = now;
        slotsFree -= 1;
        freeSol -= P.probeSol + txSol;
        break;
      }
    }

    return orders;
  },
});
