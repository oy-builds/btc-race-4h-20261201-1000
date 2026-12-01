// Anchor & Dip-Pulse — a cbBTC trading bot for agent-fun/bars-replay/v1.
//
// The bot speaks the hello / batch / orders protocol through the vendored
// bars shim: the harness sends one batch per closed 1-minute bar, and every
// order decided on a batch fills at the next bar's open, one bar later.
//
// Strategy, in full:
//   1. Anchor. On the first tradable batch, spend 100% of the cash on
//      CBBTC. The anchor is the position everything else pulses around.
//   2. Pulse out. Once the anchor (or the latest rebuy) has been held for a
//      full 16-bar cycle, sell one $100 slice of the position.
//   3. Pulse back in. After the slice sale fills, watch the 3-bar return.
//      Rebuy the $100 slice as soon as that return is at most -8 bps (a
//      dip worth catching), or after waiting 5 bars, whichever comes
//      first — the slice never stays out of the market longer than that.
//   4. Repeat the 16-bar cycle for the whole window. Whatever is still
//      held at the end is left in place; the replay flattens it at the
//      last close, as the rules dictate.
//
// One sizing subtlety: a $100 slice sold at the next open nets only about
// $99.90 after the 4 bps fee, 2 bps of modelled slippage and pool impact,
// and a buy must spend at least $100 — so a literal $100 sale could never
// fund its own rebuy. The sale therefore targets $100.50 of position value:
// the $100 slice plus a small cost cover, so the rebuy ticket clears the
// minimum after costs. If a deep fill-price drop still leaves the cash
// short of $100, the bot sells one more slice instead of stranding the
// rebuy, and tries again on the next bar.
//
// Everything is deterministic integer arithmetic on the bars in each
// batch: no clock, no network, no randomness, so two runs on the same
// window produce byte-identical orders.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

/** Bars between a rebuy filling and the next slice sale. */
const CYCLE_BARS = 16;
/** Lookback, in bars, for the dip signal. */
const DIP_LOOKBACK_BARS = 3;
/** A 3-bar return at or below this (bps) triggers the rebuy. */
const DIP_TRIGGER_BPS = -8n;
/** Longest wait, in bars after the sale fills, before rebuying anyway. */
const DIP_MAX_WAIT_BARS = 5;
/** The slice that leaves and returns each cycle: $100 in micro-USDC. */
const SLICE_QUOTE_UNITS = 100_000_000n;
/** Sale target: the slice plus a cost cover (see the header note). The
 * cover is 0.5%: roughly five times the fee, slippage and impact a $100
 * sale actually pays (~0.09%), leaving margin for the fill price to
 * slip a few tenths of a percent between decision and fill before the
 * rebuy ticket is short — and no more idle cash drag than that needs.
 * (Tuned on the dev window: a 1% and a 2% cover both graded worse.) */
const SALE_TARGET_QUOTE_UNITS = 100_500_000n;
/** Slippage cap on every order, in bps from the latest close. */
const MAX_SLIPPAGE_BPS = 300;

// --- run state, all derived from the hello / batch stream -----------------

type Phase = 'anchor' | 'hold' | 'selling' | 'waiting' | 'buying';

let phase: Phase = 'anchor';
/** True between sending an order and the batch that reports its fill. */
let orderPending = false;
/** Batch seq on which the most recent buy filled. */
let lastBuyFillSeq = -1;
/** Batch seq on which the most recent slice sale filled. */
let lastSellFillSeq = -1;
/** Raw closes (price units) of every CBBTC bar seen, in order. */
const closes: bigint[] = [];

// --- small helpers ----------------------------------------------------------

/** Quantity of CBBTC worth at least `value` quote units at the latest close. */
function qtyForValue(state: BarsState, value: bigint): bigint {
  const sym = state.symbols.get(SYMBOL);
  const price = state.close(SYMBOL);
  if (sym === undefined || price === null || price <= 0n) return 0n;
  const numerator = value * 10n ** BigInt(sym.qty_scale + sym.price_scale);
  const denominator = price * 10n ** BigInt(state.hello.capital.quote_scale);
  // Ceiling division: the slice must be worth the full target, not a hair less.
  return (numerator + denominator - 1n) / denominator;
}

/**
 * True when the return over the last DIP_LOOKBACK_BARS bars is at most
 * DIP_TRIGGER_BPS. Compared by cross-multiplication, so no division ever
 * rounds a borderline dip away.
 */
function dipSeen(): boolean {
  const n = closes.length;
  if (n <= DIP_LOOKBACK_BARS) return false;
  const now = closes[n - 1]!;
  const then = closes[n - 1 - DIP_LOOKBACK_BARS]!;
  if (then <= 0n) return false;
  return (now - then) * 10_000n <= DIP_TRIGGER_BPS * then;
}

/** A $100 slice sale: the covered target value, or the whole position if less remains. */
function sliceSale(state: BarsState): OrderInput | null {
  const held = state.positions.get(SYMBOL);
  if (held === undefined || held.qty <= 0n) return null;
  const heldValue = state.value(SYMBOL, held.qty);
  const qty = heldValue <= SALE_TARGET_QUOTE_UNITS ? held.qty : qtyForValue(state, SALE_TARGET_QUOTE_UNITS);
  if (qty <= 0n) return null;
  return { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

/** Fold this batch's fills into the phase machine. */
function applyFills(batch: Batch): void {
  orderPending = false;
  for (const fill of batch.fills) {
    if (fill.symbol !== SYMBOL || fill.status !== 'filled') continue;
    if (fill.side === 'buy') {
      lastBuyFillSeq = batch.seq;
      if (phase === 'anchor' || phase === 'buying') phase = 'hold';
    } else {
      lastSellFillSeq = batch.seq;
      if (phase === 'selling') phase = 'waiting';
    }
  }
}

// --- the strategy -----------------------------------------------------------

await runBars({
  onBatch(state, batch) {
    applyFills(batch);
    for (const bar of batch.bars) {
      if (bar.symbol === SYMBOL) closes.push(BigInt(bar.c));
    }
    // Warm-up batches only build history; orders on them are rejected.
    if (state.warmingUp || orderPending) return [];

    const heldQty = state.positions.get(SYMBOL)?.qty ?? 0n;

    if (phase === 'anchor') {
      // Bar 0: put 100% of the cash into the anchor position.
      if (heldQty === 0n && state.cash >= SLICE_QUOTE_UNITS) {
        orderPending = true;
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }

    if (phase === 'hold') {
      // A full cycle has passed since the last buy filled: pulse out.
      if (heldQty > 0n && lastBuyFillSeq >= 0 && batch.seq - lastBuyFillSeq >= CYCLE_BARS) {
        const order = sliceSale(state);
        if (order !== null) {
          phase = 'selling';
          orderPending = true;
          return [order];
        }
      }
      return [];
    }

    if (phase === 'waiting') {
      // Pulse back in on the dip, or when the wait runs out.
      const waited = lastSellFillSeq >= 0 ? batch.seq - lastSellFillSeq : 0;
      if (!dipSeen() && waited < DIP_MAX_WAIT_BARS) return [];
      if (state.cash >= SLICE_QUOTE_UNITS) {
        phase = 'buying';
        orderPending = true;
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: SLICE_QUOTE_UNITS, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      // The sale netted less than the $100 rebuy ticket (a hard fill-price
      // drop): sell one more slice to fund it, then wait again.
      const order = sliceSale(state);
      if (order !== null) {
        phase = 'selling';
        orderPending = true;
        return [order];
      }
      return [];
    }

    // 'selling' / 'buying': an order is in flight; applyFills moves us on.
    return [];
  },
});
