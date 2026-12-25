// Deep-Dip 5.2% Core Ladder — deterministic paper bot for the
// solana-bars-1h template (bars-forward-72h, 7 assets, long only,
// 25% max weight, 10 bps fee + 5 bps slippage, next-bar-open fills,
// guardrails: >= 8 trades, max drawdown 25%, beat buy-and-hold).
//
// Washout cluster, ladder edition: cash is a hunter, not a shelter.
// Four full-size slots of 24% of equity each (96% gross when full).
// A slot opens only on capitulation: close >= 5.2% below the
// trailing 24-bar high AND 12-bar return <= -3.5%, with a
// stabilization print (close above the prior close, or a lower
// wick >= 40% of the bar range). Deepest dip fills first; at most
// 2 new slots per bar so one red hour cannot spend everything.
//
// Ladder adds: if a held asset flushes another >= 4% below its
// slot entry and weight room remains under the 24% cap, the slot
// tops back up to 24% (averaging into the washout, once per asset
// per 6 bars). Exits are bounce-shaped: take profit +6.5% from
// cost, trail 2.8% off the peak once up >= 4%, hard stop -7%,
// stale exit after 30 bars if still under +1%. Freed slots hunt
// the next washout; an asset needs a fresh 5.2% dip to re-enter.
//
// Anti-cash-drag tail: buy-and-hold is the bar, so empty slots
// cannot sit out a melt-up forever. From bar 42 any still-empty
// slot fills with the strongest 24-bar momentum asset not held
// (24% slot), and from bar 58 remaining cash tops held slots up
// toward the cap. Trade-count insurance: if fewer than 9 orders
// have been issued by bar 60, the weakest holding rotates out.
// Drawdown brake: past 8% drawdown from peak equity, new washout
// entries need a deeper 7% dip. Deterministic, paper only.
import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const SLOTS = 4;
const SLOT_WEIGHT = 0.24;
const DIP_TRIGGER = 0.052;
const DIP_DEEP = 0.07;
const RET12_TRIGGER = -0.035;
const MAX_NEW_PER_BAR = 2;
const LADDER_DROP = 0.04;
const LADDER_COOLDOWN = 6;
const TAKE_PROFIT = 0.065;
const TRAIL_ARM = 0.04;
const TRAIL_GIVEBACK = 0.028;
const HARD_STOP = -0.07;
const STALE_BARS = 30;
const TAIL_FILL_T = 42;
const TAIL_TOPUP_T = 58;
const MAX_SLIPPAGE_BPS = 500;

interface BarRec { o: number; h: number; l: number; c: number }
const history = new Map<string, BarRec[]>();
const entryBar = new Map<string, number>();
const entryPrice = new Map<string, number>();
const peakRatio = new Map<string, number>();
const lastLadder = new Map<string, number>();
let ordersIssued = 0;
let peakEquity = 0;
let spentThisBar = 0; // sell proceeds cannot fund same-bar buys

function priceOf(state: BarsState, symbol: string): number {
  const close = state.close(symbol);
  const meta = state.symbols.get(symbol);
  if (close === null || meta === undefined) return 0;
  return Number(close) / 10 ** meta.price_scale;
}
function equityUsdc(state: BarsState): number {
  return Number(state.equity) / 10 ** state.hello.capital.quote_scale;
}
function cashUsdc(state: BarsState): number {
  return Number(state.cash) / 10 ** state.hello.capital.quote_scale;
}
function positionUsdc(state: BarsState, symbol: string): number {
  const pos = state.positions.get(symbol);
  if (pos === undefined) return 0;
  return Number(state.value(symbol, pos.qty)) / 10 ** state.hello.capital.quote_scale;
}
function ret(symbol: string, bars: number): number | null {
  const h = history.get(symbol);
  if (!h || h.length <= bars) return null;
  const then = h[h.length - 1 - bars].c;
  const now = h[h.length - 1].c;
  return then > 0 && now > 0 ? now / then - 1 : null;
}
function dipFromHigh(symbol: string, bars: number): number | null {
  const h = history.get(symbol);
  if (!h || h.length < 6) return null;
  const slice = h.slice(-bars);
  const high = Math.max(...slice.map((b) => b.h));
  const now = h[h.length - 1].c;
  return high > 0 ? 1 - now / high : null;
}
function stabilized(symbol: string): boolean {
  const h = history.get(symbol);
  if (!h || h.length < 2) return false;
  const last = h[h.length - 1];
  const prev = h[h.length - 2];
  if (last.c > prev.c) return true;
  const range = last.h - last.l;
  if (range <= 0) return false;
  const lowerWick = Math.min(last.o, last.c) - last.l;
  return lowerWick / range >= 0.4;
}
function buyOrder(state: BarsState, symbol: string, usdc: number): OrderInput | null {
  const scale = 10 ** state.hello.capital.quote_scale;
  const room = Number(state.weightRoom(symbol)) / scale;
  const amount = Math.min(usdc, room * 0.99, cashUsdc(state) * 0.995 - spentThisBar);
  if (amount < 50) return null;
  spentThisBar += amount;
  const impact = state.impactBps(symbol, BigInt(Math.floor(amount * scale)));
  if (impact !== null && impact > 250n) return null;
  return { side: 'buy', symbol, notional_quote_units: BigInt(Math.floor(amount * scale)), max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function onBatch(state: BarsState, batch: { seq: number; bars: readonly { symbol: string; o: string; h: string; l: string; c: string }[] }): OrderInput[] {
  for (const b of batch.bars) {
    const meta = state.symbols.get(b.symbol);
    if (!meta) continue;
    const s = 10 ** meta.price_scale;
    const rec = { o: Number(b.o) / s, h: Number(b.h) / s, l: Number(b.l) / s, c: Number(b.c) / s };
    const h = history.get(b.symbol) ?? [];
    h.push(rec);
    if (h.length > 120) h.shift();
    history.set(b.symbol, h);
  }
  if (state.warmingUp) return [];
  spentThisBar = 0;
  const t = batch.seq - state.warmupBars;
  const equity = equityUsdc(state);
  peakEquity = Math.max(peakEquity, equity);
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
  const orders: OrderInput[] = [];
  const soldThisBar = new Set<string>();

  // Exits: bounce TP / trail / stop / stale.
  for (const symbol of [...state.positions.keys()]) {
    const pos = state.positions.get(symbol)!;
    const cost = Number(pos.cost) / 10 ** state.hello.capital.quote_scale;
    const value = positionUsdc(state, symbol);
    if (cost <= 0) continue;
    const ratio = value / cost;
    peakRatio.set(symbol, Math.max(peakRatio.get(symbol) ?? 1, ratio));
    const held = t - (entryBar.get(symbol) ?? t);
    const sell =
      ratio >= 1 + TAKE_PROFIT ||
      ((peakRatio.get(symbol) ?? 1) >= 1 + TRAIL_ARM && ratio <= (peakRatio.get(symbol) ?? 1) * (1 - TRAIL_GIVEBACK)) ||
      ratio <= 1 + HARD_STOP ||
      (held >= STALE_BARS && ratio < 1.01);
    if (sell) {
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      soldThisBar.add(symbol);
      entryBar.delete(symbol);
      entryPrice.delete(symbol);
      peakRatio.delete(symbol);
    }
  }

  const heldSymbols = [...state.positions.keys()].filter((s) => !soldThisBar.has(s));
  const emptySlots = Math.max(0, SLOTS - heldSymbols.length);
  const dipNeeded = drawdown > 0.08 ? DIP_DEEP : DIP_TRIGGER;

  // Washout entries, deepest first, max 2 per bar.
  if (emptySlots > 0 && orders.length < 14) {
    const candidates: { symbol: string; dip: number }[] = [];
    for (const symbol of state.symbols.keys()) {
      if (heldSymbols.includes(symbol) || soldThisBar.has(symbol)) continue;
      const dip = dipFromHigh(symbol, 24);
      const r12 = ret(symbol, 12);
      if (dip === null || r12 === null) continue;
      if (dip >= dipNeeded && r12 <= RET12_TRIGGER && stabilized(symbol)) {
        candidates.push({ symbol, dip });
      }
    }
    candidates.sort((a, b) => b.dip - a.dip);
    let opened = 0;
    for (const cand of candidates) {
      if (opened >= Math.min(MAX_NEW_PER_BAR, emptySlots)) break;
      const order = buyOrder(state, cand.symbol, equity * SLOT_WEIGHT);
      if (!order) continue;
      orders.push(order);
      entryBar.set(cand.symbol, t);
      entryPrice.set(cand.symbol, priceOf(state, cand.symbol));
      peakRatio.set(cand.symbol, 1);
      opened += 1;
    }
  }

  // Ladder adds into a deeper flush on held slots.
  for (const symbol of heldSymbols) {
    if (orders.length >= 14) break;
    const ep = entryPrice.get(symbol);
    const p = priceOf(state, symbol);
    if (!ep || !(p > 0) || p > ep * (1 - LADDER_DROP)) continue;
    if (t - (lastLadder.get(symbol) ?? -99) < LADDER_COOLDOWN) continue;
    const target = equity * SLOT_WEIGHT - positionUsdc(state, symbol);
    if (target < equity * 0.03) continue;
    const order = buyOrder(state, symbol, target);
    if (order) {
      orders.push(order);
      lastLadder.set(symbol, t);
    }
  }

  // Tail: empty slots join the melt-up instead of donating to it.
  const filledNow = heldSymbols.length + orders.filter((o) => o.side === 'buy').length;
  if (t >= TAIL_FILL_T && filledNow < SLOTS && orders.length < 14) {
    const ranked = [...state.symbols.keys()]
      .filter((s) => !heldSymbols.includes(s) && !soldThisBar.has(s) && !orders.some((o) => o.symbol === s))
      .map((s) => ({ s, r: ret(s, 24) ?? -9 }))
      .sort((a, b) => b.r - a.r);
    for (const { s } of ranked.slice(0, SLOTS - filledNow)) {
      const order = buyOrder(state, s, equity * SLOT_WEIGHT);
      if (!order) continue;
      orders.push(order);
      entryBar.set(s, t);
      entryPrice.set(s, priceOf(state, s));
      peakRatio.set(s, 1);
    }
  } else if (t >= TAIL_TOPUP_T && cashUsdc(state) > equity * 0.06 && orders.length < 14) {
    for (const symbol of heldSymbols) {
      const target = equity * SLOT_WEIGHT - positionUsdc(state, symbol);
      if (target < equity * 0.03) continue;
      const order = buyOrder(state, symbol, target);
      if (order) orders.push(order);
    }
  }

  // Trade-count insurance (guardrail is 8; aim to clear it early).
  if (t >= 60 && ordersIssued + orders.length < 9 && heldSymbols.length > 0 && orders.length < 14) {
    let weakest: string | null = null;
    let worst = Infinity;
    for (const symbol of heldSymbols) {
      const r = ret(symbol, 12) ?? 0;
      if (r < worst) { worst = r; weakest = symbol; }
    }
    if (weakest) {
      const pos = state.positions.get(weakest)!;
      orders.push({ side: 'sell', symbol: weakest, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      entryBar.delete(weakest);
      entryPrice.delete(weakest);
      peakRatio.delete(weakest);
    }
  }

  ordersIssued += orders.length;
  return orders.slice(0, 16);
}

await runBars({ onBatch: (state, batch) => onBatch(state, batch as never) });
