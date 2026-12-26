// Solana 1H bar paper sprint bot (agent-fun/bars-replay/v1).
//
// Wire protocol is owned by the vendored SDK shim (vendor/makefun-bars.ts,
// byte-identical copy of the kit's sdk/makefun-bars.ts): the harness sends
// hello, then one batch per bar, then done; runBars answers exactly one
// reply per batch echoing its seq. This file is only the strategy.
//
// Strategy (authored for this entry, fully deterministic — no clock, no
// randomness, no network; same bars give the same orders):
//   trend gate : EMA(8) above EMA(21) with a real spread, slow EMA rising
//   momentum   : RSI(14) in a healthy band (blocks blow-off extension)
//   volatility : ATR(14) sets the hard stop and trailing stop distance
//   sizing     : most of equity when the gate is open, capped by the
//                harness weight cap, available cash, and pool impact
//   exits      : hard stop, trailing stop, trend break, take-profit fade
import { runBars, type Bar, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const FAST = 8;
const SLOW = 21;
const RSI_N = 14;
const ATR_N = 14;
const MAX_SLIPPAGE_BPS = 100;
const HARD_STOP_ATR = 2.2; // dev-tuned: wider stops tested worse
const TRAIL_ATR = 3.0;

interface Series {
  closes: number[];
  ranges: number[]; // true ranges, same scale as closes
  entryClose: number; // close when our buy was decided (0 = flat/unknown)
  bestClose: number;
  cooldown: number;
}

const series = new Map<string, Series>();

function getSeries(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { closes: [], ranges: [], entryClose: 0, bestClose: 0, cooldown: 0 };
    series.set(symbol, s);
  }
  return s;
}

function ema(values: number[], period: number): number {
  const k = 2 / (period + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

function rsi(closes: number[], period: number): number {
  if (closes.length <= period) return 50;
  let gain = 0;
  let loss = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gain += d;
    else loss -= d;
  }
  if (loss === 0) return 100;
  const rs = gain / period / (loss / period);
  return 100 - 100 / (1 + rs);
}

function atr(s: Series): number {
  const tail = s.ranges.slice(-ATR_N);
  if (tail.length === 0) return 0;
  return tail.reduce((a, b) => a + b, 0) / tail.length;
}

function ingest(state: BarsState, bar: Bar): Series {
  const s = getSeries(bar.symbol);
  const scale = state.symbols.get(bar.symbol)?.price_scale ?? 0;
  const unit = 10 ** scale;
  const close = Number(bar.c) / unit;
  const high = Number(bar.h) / unit;
  const low = Number(bar.l) / unit;
  const prev = s.closes.length > 0 ? s.closes[s.closes.length - 1] : close;
  s.ranges.push(Math.max(high - low, Math.abs(high - prev), Math.abs(low - prev)));
  s.closes.push(close);
  if (s.closes.length > 400) {
    s.closes.splice(0, s.closes.length - 400);
    s.ranges.splice(0, s.ranges.length - 400);
  }
  return s;
}

function decide(state: BarsState, symbol: string, s: Series): OrderInput[] {
  const closes = s.closes;
  if (closes.length < SLOW + 2) return [];
  const price = closes[closes.length - 1];
  const fast = ema(closes, FAST);
  const slow = ema(closes, SLOW);
  const r = rsi(closes, RSI_N);
  const a = atr(s) || price * 0.01;
  const held = state.positions.get(symbol);
  const heldQty = held?.qty ?? 0n;

  if (heldQty > 0n) {
    if (s.entryClose <= 0) s.entryClose = price;
    s.bestClose = Math.max(s.bestClose, price);
    const hardStop = price <= s.entryClose - HARD_STOP_ATR * a;
    const trailStop = s.bestClose > s.entryClose && price <= s.bestClose - TRAIL_ATR * a;
    const trendBroken = fast < slow * 0.998 && r < 45;
    const profitFade = price >= s.entryClose + 6 * a && fast < slow;
    if (hardStop || trailStop || trendBroken || profitFade) {
      s.entryClose = 0;
      s.bestClose = 0;
      s.cooldown = hardStop ? 6 : 2;
      return [{ side: 'sell', symbol, qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    return [];
  }

  s.entryClose = 0;
  s.bestClose = 0;
  if (s.cooldown > 0) {
    s.cooldown--;
    return [];
  }
  if (state.warmingUp) return [];

  const spread = slow > 0 ? (fast - slow) / slow : 0;
  const slowPrev = ema(closes.slice(0, -6), SLOW);
  const uptrend = fast > slow && spread > 0.004 && slow > slowPrev;
  const extended = price > slow * 1.08;
  const rsiOk = r >= 50 && (!extended || r <= 80) && (spread > 0.008 || r <= 74);
  const breakout = price >= Math.max(...closes.slice(-25, -1)) * 1.002;
  const pullbackReclaim = price > fast && closes[closes.length - 2] <= fast && spread > 0.004;
  const trendRide = price > fast && spread > 0.006 && price > slow * 1.01;
  if (!(uptrend && price > slow && rsiOk && (breakout || pullbackReclaim || trendRide))) return [];

  // Size: most of equity, but never past cash or the weight cap, and
  // shrink while the pool impact estimate is expensive.
  let spend = (state.equity * 50n) / 100n;
  if (spend > state.cash) spend = state.cash;
  const room = state.weightRoom(symbol);
  if (spend > room) spend = room;
  for (let i = 0; i < 8 && spend > 0n; i++) {
    const impact = state.impactBps(symbol, spend);
    if (impact === null || impact <= 50n) break;
    spend = spend / 2n;
  }
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  // Keep a small cash buffer so the fee never pushes the buy over cash.
  spend = (spend * 995n) / 1000n;
  if (spend <= minNotional) return [];
  s.entryClose = price;
  s.bestClose = price;
  return [{ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS }];
}

await runBars({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    for (const bar of batch.bars) {
      const s = ingest(state, bar);
      orders.push(...decide(state, bar.symbol, s));
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
