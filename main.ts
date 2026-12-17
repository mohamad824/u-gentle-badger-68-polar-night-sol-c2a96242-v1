// Polar Night Regime Rider — an original long-only hourly rotation bot.
//
// Idea, in one paragraph: over a short final window the prize goes to whoever
// is concentrated in the right names while the tape rises and mostly in cash
// while it falls. So this bot (1) reads the market regime from the whole
// universe — median 24-bar return and how many symbols are above water over
// 24 bars — and scales exposure with it, (2) ranks symbols by a plain blend
// of 12-bar and 3-bar momentum and holds only the leaders, equally weighted
// up to the per-symbol cap, rebalanced every 6 bars, and (3) protects every
// position with a hard stop and a trailing exit that arms once a position
// has gained 3%. Parameters are round numbers chosen a priori (24/12/3-bar
// lookbacks, 6-bar rebalance, 3% stops); nothing is fitted to the dev window
// beyond sanity-checking that the rules behave there.
//
// Mechanics that matter under this harness:
//   - Orders decided on a bar fill at the next open; a sell's proceeds cannot
//     fund a buy in the same reply. When a rebalance sells, the target list
//     is remembered and the buys are completed on the following bar.
//   - The first decision waits for three closes (or uses warm-up history if
//     the harness provides it), so the opening book is chosen on evidence,
//     not on symbol names.
//   - A symbol stopped out cools down for 3 bars before it can re-enter.
//   - Between rebalances, a free slot plus idle cash can take one strong
//     candidate (3-bar momentum above +0.5% in a non-weak regime).
//   - Guardrail insurance: if fewer than 10 orders have been sent by bar 30,
//     a rebalance swaps the weakest holding for the best outsider, so the
//     minimum-trades bar is met by real rotation rather than churn for its
//     own sake.
//   - Fully deterministic: no clock, no environment, no randomness. Ties in
//     the ranking keep universe order.

import { BPS, runBars, type OrderInput } from './vendor/makefun-bars.ts';

const REGIME_BARS = 24; // window for the market-regime read
const MOM_BARS = 12; // main ranking lookback
const FAST_BARS = 3; // short momentum tilt / first-decision wait
const REBALANCE_EVERY = 6;
const HARD_STOP = 0.03; // exit a position 3% under its cost
const TRAIL_ARM = 1.03; // trailing exit arms at +3% over cost
const TRAIL_GIVEBACK = 0.03; // ...and fires 3% under the peak value ratio
const COOLDOWN_BARS = 3;
const BUY_SLIPPAGE_BPS = 200;
const SELL_SLIPPAGE_BPS = 300;

interface Holding {
  /** Highest value/cost ratio seen since entry (or since the last top-up). */
  peak: number;
  /** Cost at last sighting, to notice top-ups and restart the trail. */
  cost: bigint;
  /** Tradable-bar index when the position was first seen. */
  since: number;
}

const closes = new Map<string, number[]>();
const holdings = new Map<string, Holding>();
const cooldownUntil = new Map<string, number>();
let tradable = -1; // index of the current tradable bar (warm-up excluded)
let submitted = 0;
let pending: { symbols: string[]; weightBps: number } | null = null;

function momentum(symbol: string, bars: number): number {
  const h = closes.get(symbol) ?? [];
  if (h.length < 2) return 0;
  const back = Math.min(bars, h.length - 1);
  return h[h.length - 1] / h[h.length - 1 - back] - 1;
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const h = closes.get(bar.symbol) ?? [];
      h.push(Number(bar.c));
      if (h.length > 96) h.shift();
      closes.set(bar.symbol, h);
    }
    if (state.warmingUp) return [];
    tradable += 1;
    const t = tradable;
    const universe = state.hello.symbols.map((s) => s.symbol);
    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const orders: OrderInput[] = [];

    // Track holdings; forget symbols that have left the book.
    for (const symbol of [...holdings.keys()]) {
      if (!state.positions.has(symbol)) holdings.delete(symbol);
    }
    for (const [symbol, pos] of state.positions) {
      const ratio = pos.cost > 0n ? Number(state.value(symbol, pos.qty)) / Number(pos.cost) : 1;
      const known = holdings.get(symbol);
      if (known === undefined) {
        holdings.set(symbol, { peak: ratio, cost: pos.cost, since: t });
      } else if (pos.cost > known.cost + known.cost / 100n) {
        known.peak = ratio; // topped up: restart the trail from here
        known.cost = pos.cost;
      } else {
        known.peak = Math.max(known.peak, ratio);
        known.cost = pos.cost;
      }
    }

    // Regime: breadth and median drift over the regime window.
    const drifts = universe.map((s) => momentum(s, REGIME_BARS));
    const breadth = drifts.filter((d) => d > 0).length;
    const drift = median(drifts);
    let exposureBps: number;
    let slots: number;
    if (breadth >= 5 && drift > 0) {
      exposureBps = 10_000;
      slots = 4;
    } else if (breadth >= 3 || drift > -0.005) {
      exposureBps = 7_500;
      slots = 3;
    } else {
      exposureBps = 2_000;
      slots = 2;
    }
    slots = Math.min(slots, caps.max_open_positions);
    const weightBps = Math.min(Math.floor(exposureBps / slots), caps.max_weight_bps);

    const score = (s: string) => momentum(s, MOM_BARS) + 0.5 * momentum(s, FAST_BARS);
    const ranked = [...universe].sort((a, b) => score(b) - score(a));
    const cooling = (s: string) => (cooldownUntil.get(s) ?? -1) > t;

    // Protective exits, checked every bar.
    const exiting = new Set<string>();
    for (const [symbol, pos] of state.positions) {
      const held = holdings.get(symbol);
      if (held === undefined || t - held.since < 2 || pos.cost === 0n) continue;
      const ratio = Number(state.value(symbol, pos.qty)) / Number(pos.cost);
      const stopped = ratio <= 1 - HARD_STOP;
      const trailed = held.peak >= TRAIL_ARM && ratio <= held.peak * (1 - TRAIL_GIVEBACK);
      if (stopped || trailed) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        exiting.add(symbol);
        cooldownUntil.set(symbol, t + COOLDOWN_BARS);
      }
    }

    const buyToward = (symbols: string[], wBps: number) => {
      let cash = state.cash;
      const target = (state.equity * BigInt(wBps)) / BPS;
      for (const symbol of symbols) {
        if (orders.length >= caps.max_orders_per_bar || exiting.has(symbol)) continue;
        const pos = state.positions.get(symbol);
        const heldValue = pos === undefined ? 0n : state.value(symbol, pos.qty);
        let need = target - heldValue;
        if (need <= state.equity / 50n) continue; // ignore dust top-ups (<2%)
        if (need > cash) need = cash;
        if (need < minNotional) continue;
        orders.push({ side: 'buy', symbol, notional_quote_units: need, max_slippage_bps: BUY_SLIPPAGE_BPS });
        cash -= need;
      }
    };

    // With a warm-up the history is already long at the first tradable bar,
    // so decide immediately instead of waiting out the three-close delay.
    const historyReady = universe.every((s) => (closes.get(s)?.length ?? 0) >= MOM_BARS);
    const isRebalance =
      t === FAST_BARS - 1 || (t === 0 && historyReady) || (t >= REBALANCE_EVERY && t % REBALANCE_EVERY === 0);

    if (pending !== null && !isRebalance) {
      // Complete yesterday's rotation now that sell proceeds are cash.
      buyToward(pending.symbols, pending.weightBps);
      pending = null;
    } else if (isRebalance) {
      pending = null;
      let target = ranked.filter((s) => !cooling(s)).slice(0, slots);
      // Minimum-trades insurance via one genuine swap (see header).
      if (t >= 30 && submitted + orders.length < 10) {
        const outsider = ranked.find((s) => !target.includes(s) && !cooling(s) && !state.positions.has(s));
        const weakestHeld = [...target].reverse().find((s) => state.positions.has(s));
        if (outsider !== undefined && weakestHeld !== undefined) {
          target = target.map((s) => (s === weakestHeld ? outsider : s));
        }
      }
      const targetValue = (state.equity * BigInt(weightBps)) / BPS;
      let sold = false;
      for (const [symbol, pos] of state.positions) {
        if (exiting.has(symbol) || orders.length >= caps.max_orders_per_bar) continue;
        const value = state.value(symbol, pos.qty);
        if (!target.includes(symbol)) {
          orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
          exiting.add(symbol);
          sold = true;
        } else if (value > (targetValue * 7n) / 5n && value > 0n) {
          // Trim only a clearly overweight winner (>1.4x target).
          const excessQty = (pos.qty * (value - targetValue)) / value;
          if (excessQty > 0n) {
            orders.push({ side: 'sell', symbol, qty: excessQty, max_slippage_bps: SELL_SLIPPAGE_BPS });
            sold = true;
          }
        }
      }
      buyToward(target, weightBps);
      if (sold) pending = { symbols: target, weightBps };
    } else if (t >= REBALANCE_EVERY && breadth >= 3) {
      // Opportunistic refill of a free slot between rebalances.
      const open = state.positions.size - exiting.size;
      if (open < slots && state.cash > state.equity / 10n) {
        const candidate = ranked.find(
          (s) => !state.positions.has(s) && !exiting.has(s) && !cooling(s) && momentum(s, FAST_BARS) > 0.005,
        );
        if (candidate !== undefined) {
          const w = Math.min(weightBps, Math.floor(exposureBps / 4));
          const amount = state.cash < (state.equity * BigInt(w)) / BPS ? state.cash : (state.equity * BigInt(w)) / BPS;
          if (amount > state.equity / 20n && amount >= minNotional && orders.length < caps.max_orders_per_bar) {
            orders.push({ side: 'buy', symbol: candidate, notional_quote_units: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
          }
        }
      }
    }

    submitted += orders.length;
    return orders.slice(0, caps.max_orders_per_bar);
  },
});
