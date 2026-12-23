// 18h/54h EMA crossover with a volatility brake, top-2, 4-bar rebalance.
// Fast EMA above slow EMA means the hourly trend is intact; the brake
// halves target size when 18-bar realised volatility is elevated, and
// a name is dropped outright when its fast EMA rolls under the slow one.
import { runBars } from "./vendor/makefun-bars.ts";
import type { OrderInput } from "./vendor/makefun-bars.ts";

const closes = new Map<string, number[]>();
const FAST = 18, SLOW = 54, EVERY = 4, TOP = 2;

function ema(xs: number[], span: number): number {
  const k = 2 / (span + 1);
  let v = xs[0];
  for (let i = 1; i < xs.length; i++) v = xs[i] * k + v * (1 - k);
  return v;
}
function vol18(xs: number[]): number {
  const rets: number[] = [];
  for (let i = xs.length - 18; i < xs.length; i++) rets.push(Math.log(xs[i] / xs[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  return Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length);
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const xs = closes.get(bar.symbol) ?? [];
      xs.push(Number(BigInt(bar.c)));
      if (xs.length > 80) xs.shift();
      closes.set(bar.symbol, xs);
    }
    if (state.warmingUp || batch.seq % EVERY !== 0) return [];
    const scored: { symbol: string; gap: number; vol: number }[] = [];
    for (const [symbol, xs] of closes) {
      if (xs.length < SLOW + 2) continue;
      const gap = ema(xs, FAST) / ema(xs, SLOW) - 1;
      if (gap > 0.0015) scored.push({ symbol, gap, vol: vol18(xs) });
    }
    scored.sort((a, b) => b.gap / (0.004 + b.vol) - a.gap / (0.004 + a.vol) || (a.symbol < b.symbol ? -1 : 1));
    const picks = scored.slice(0, TOP);
    const wanted = new Set(picks.map((p) => p.symbol));
    const orders: OrderInput[] = [];
    for (const [symbol, pos] of state.positions)
      if (!wanted.has(symbol) && pos.qty > 0n)
        orders.push({ side: "sell", symbol, qty: pos.qty, max_slippage_bps: 180 });
    let cash = state.cash;
    for (const p of picks) {
      // 22% of equity normally, 11% when hourly vol exceeds 1.2%.
      const bps = p.vol > 0.012 ? 1100n : 2200n;
      const target = (state.equity * bps) / 10000n;
      const held = state.value(p.symbol, state.positions.get(p.symbol)?.qty ?? 0n);
      let spend = target - held;
      const room = state.weightRoom(p.symbol);
      if (spend > room) spend = room;
      if (spend > cash) spend = cash;
      if (spend < 5_000_000n) continue;
      // Shrink size so modelled pool impact stays under ~150bps
      // instead of skipping thin names entirely.
      const impact = state.impactBps(p.symbol, spend);
      if (impact !== null && impact > 150n) spend = (spend * 150n) / impact;
      if (spend < 5_000_000n) continue;
      orders.push({ side: "buy", symbol: p.symbol, notional_quote_units: spend, max_slippage_bps: 180 });
      cash -= spend;
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
