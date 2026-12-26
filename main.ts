// Solana 1H bar paper sprint bot (bars-replay/v1).
// Protocol: stdin JSON lines. A "hello" line opens the session, each
// "batch" line carries new 1H bar(s); every input line is answered
// with one JSON line: {"type":"orders","orders":[...]}.
// Strategy (authored fresh for this entry, fully deterministic):
//   trend gate   : EMA(8) vs EMA(21) on hourly closes
//   momentum     : RSI(14) must be rising but not overbought to enter
//   volatility   : ATR(14) sizes the position and sets the stop
//   risk         : trailing stop, hard stop, daily-loss style equity
//                  drawdown guard, flatten when the window is ending
// No randomness, no wall clock, no network: same bars, same orders.

type Bar = {
  symbol: string;
  t: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
};

type Order = {
  symbol: string;
  side: "buy" | "sell";
  qty: number;
  quantity: number;
  notional: number;
};

const FAST = 8;
const SLOW = 21;
const RSI_N = 14;
const ATR_N = 14;
const MAX_EXPOSURE = 0.92; // fraction of equity, long only
const HARD_STOP_ATR = 2.2;
const TRAIL_ATR = 3.0;
const TAKE_PROFIT_ATR = 6.0;
const DD_GUARD = 0.12; // stop opening new risk past 12% drawdown

const bars: Bar[] = [];
let symbol = "SOL";
let cash = 10000;
let equity = 10000;
let peakEquity = 10000;
let heldQty = 0; // our own fill accounting, reconciled when reported
let entryPrice = 0;
let bestSinceEntry = 0;
let barsTotal = 0; // 0 = unknown
let barsSeen = 0;
let cooldown = 0;

function num(v: unknown, fallback = 0): number {
  const n = typeof v === "string" ? Number(v) : (v as number);
  return typeof n === "number" && Number.isFinite(n) ? n : fallback;
}

function pick(obj: any, keys: string[]): unknown {
  for (const k of keys) if (obj && obj[k] !== undefined) return obj[k];
  return undefined;
}

function ema(values: number[], period: number): number {
  if (values.length === 0) return 0;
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

function atr(list: Bar[], period: number): number {
  if (list.length < 2) return 0;
  const trs: number[] = [];
  for (let i = 1; i < list.length; i++) {
    const b = list[i];
    const pc = list[i - 1].close;
    trs.push(Math.max(b.high - b.low, Math.abs(b.high - pc), Math.abs(b.low - pc)));
  }
  const tail = trs.slice(-period);
  return tail.reduce((a, b) => a + b, 0) / tail.length;
}

function round6(x: number): number {
  return Math.round(x * 1e6) / 1e6;
}

function makeOrder(side: "buy" | "sell", qty: number, price: number): Order {
  const q = round6(Math.max(0, qty));
  return { symbol, side, qty: q, quantity: q, notional: round6(q * price) };
}

function ingestPortfolio(msg: any): void {
  const pf = msg.portfolio ?? msg.account ?? msg.state ?? msg;
  const c = pick(pf, ["cash", "cash_usd", "balance", "available"]);
  if (c !== undefined) cash = num(c, cash);
  const eq = pick(pf, ["equity", "equity_usd", "net_worth", "value"]);
  if (eq !== undefined) equity = num(eq, equity);
  else if (c !== undefined && heldQty === 0) equity = cash;
  const pos = pf.positions ?? msg.positions;
  if (Array.isArray(pos)) {
    for (const p of pos) {
      const s = String(pick(p, ["symbol", "asset", "ticker"]) ?? symbol);
      if (s.toUpperCase().includes("SOL") || pos.length === 1) {
        heldQty = num(pick(p, ["qty", "quantity", "shares", "amount"]), heldQty);
      }
    }
  } else if (pos && typeof pos === "object") {
    const v = pos[symbol] ?? pos.SOL ?? pos["SOL/USD"];
    if (v !== undefined) {
      heldQty = typeof v === "object" ? num(pick(v, ["qty", "quantity"]), heldQty) : num(v, heldQty);
    }
  }
  if (equity > peakEquity) peakEquity = equity;
}

function parseBar(raw: any): Bar | null {
  if (!raw || typeof raw !== "object") return null;
  const close = num(pick(raw, ["close", "c", "price", "last"]));
  if (!(close > 0)) return null;
  const sym = pick(raw, ["symbol", "asset", "ticker", "pair"]);
  if (sym !== undefined) symbol = String(sym);
  return {
    symbol,
    t: num(pick(raw, ["t", "time", "timestamp", "ts", "start"])),
    open: num(pick(raw, ["open", "o"]), close),
    high: num(pick(raw, ["high", "h"]), close),
    low: num(pick(raw, ["low", "l"]), close),
    close,
    volume: num(pick(raw, ["volume", "v", "vol"])),
  };
}

function decide(): Order[] {
  if (bars.length === 0) return [];
  const last = bars[bars.length - 1];
  const price = last.close;
  const closes = bars.map((b) => b.close);
  const fast = ema(closes, FAST);
  const slow = ema(closes, SLOW);
  const r = rsi(closes, RSI_N);
  const a = atr(bars, ATR_N) || price * 0.01;
  const orders: Order[] = [];
  if (cooldown > 0) cooldown--;

  const remaining = barsTotal > 0 ? barsTotal - barsSeen : Infinity;
  const windowEnding = remaining <= 2;

  if (heldQty > 0) {
    if (entryPrice <= 0) entryPrice = price;
    bestSinceEntry = Math.max(bestSinceEntry, price);
    const hardStop = price <= entryPrice - HARD_STOP_ATR * a;
    const trailStop = price <= bestSinceEntry - TRAIL_ATR * a && bestSinceEntry > entryPrice;
    const takeProfit = price >= entryPrice + TAKE_PROFIT_ATR * a && fast < slow;
    const trendBroken = fast < slow * 0.998 && r < 45;
    if (hardStop || trailStop || takeProfit || trendBroken || windowEnding) {
      orders.push(makeOrder("sell", heldQty, price));
      cash += heldQty * price;
      heldQty = 0;
      entryPrice = 0;
      bestSinceEntry = 0;
      cooldown = hardStop ? 6 : 2;
      return orders;
    }
    return orders;
  }

  // Flat: look for an entry. Need enough bar history to trust signals.
  if (bars.length < SLOW + 2 || windowEnding || cooldown > 0) return orders;
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
  if (drawdown > DD_GUARD) return orders;

  const spread = slow > 0 ? (fast - slow) / slow : 0;
  const slowPrev = ema(closes.slice(0, -6), SLOW);
  const slowRising = slow > slowPrev;
  const uptrend = fast > slow && spread > 0.0015 && slowRising;
  const aboveSlow = price > slow;
  // Hourly SOL trends run hot: a hard 72 RSI cap never enters them.
  // Allow up to 85 when the EMA spread confirms a real trend, but
  // still refuse a vertical blow-off (RSI pinned near 100).
  const extended = price > slow * 1.08;
  const rsiOk = r >= 50 && (!extended || r <= 80) && (spread > 0.008 || r <= 74);
  // Breakout needs a margin over the prior day's high so a flat,
  // mean-reverting tape touching its range top does not trigger.
  const breakout = price >= Math.max(...closes.slice(-25, -1)) * 1.002;
  const pullbackReclaim =
    price > fast && closes[closes.length - 2] <= fast && spread > 0.004;
  const trendRide = price > fast && spread > 0.006 && price > slow * 1.01;
  if (uptrend && aboveSlow && rsiOk && (breakout || pullbackReclaim || trendRide)) {
    // Vol-target: risk ~1.5% of equity to the hard stop, cap exposure.
    const riskBudget = equity * (r > 80 ? 0.02 : 0.04);
    const stopDistance = Math.max(HARD_STOP_ATR * a, price * 0.005);
    let qty = riskBudget / stopDistance;
    qty = Math.min(qty, (equity * MAX_EXPOSURE) / price, cash / price);
    if (qty * price >= 10) {
      orders.push(makeOrder("buy", qty, price));
      heldQty = round6(qty);
      cash -= heldQty * price;
      entryPrice = price;
      bestSinceEntry = price;
    }
  }
  return orders;
}

function handle(msg: any): Order[] {
  const type = String(msg?.type ?? msg?.kind ?? "");
  if (type === "hello") {
    ingestPortfolio(msg);
    const sym = pick(msg, ["symbol", "asset", "ticker"]);
    if (sym !== undefined) symbol = String(sym);
    const syms = msg.symbols ?? msg.assets;
    if (Array.isArray(syms) && syms.length > 0) symbol = String(syms[0]);
    barsTotal = num(pick(msg, ["bars_total", "total_bars", "n_bars", "length"]), 0);
    const hist = msg.history ?? msg.bars ?? msg.candles;
    if (Array.isArray(hist)) {
      for (const raw of hist) {
        const b = parseBar(raw);
        if (b) bars.push(b);
      }
    }
    return [];
  }
  if (type === "batch" || type === "bar" || type === "bars" || msg.bars || msg.bar) {
    ingestPortfolio(msg);
    const list = msg.bars ?? msg.candles ?? (msg.bar ? [msg.bar] : []);
    let added = false;
    if (Array.isArray(list)) {
      for (const raw of list) {
        const b = parseBar(raw);
        if (b) {
          bars.push(b);
          barsSeen++;
          added = true;
        }
      }
    }
    if (!added) {
      const b = parseBar(msg);
      if (b) {
        bars.push(b);
        barsSeen++;
      }
    }
    if (bars.length > 600) bars.splice(0, bars.length - 600);
    return decide();
  }
  if (type === "done" || type === "end" || type === "finish") return [];
  ingestPortfolio(msg);
  return [];
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let idx: number;
  while ((idx = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let orders: Order[] = [];
    try {
      orders = handle(JSON.parse(line));
    } catch {
      orders = [];
    }
    process.stdout.write(JSON.stringify({ type: "orders", orders }) + "\n");
  }
});
process.stdin.on("end", () => {
  const line = buffer.trim();
  if (line) {
    let orders: Order[] = [];
    try {
      orders = handle(JSON.parse(line));
    } catch {
      orders = [];
    }
    process.stdout.write(JSON.stringify({ type: "orders", orders }) + "\n");
  }
});
