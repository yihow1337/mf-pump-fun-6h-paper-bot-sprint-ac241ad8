// The trading policy for the pump.fun 6h replay.
//
// What the dev window says about this market (measured over its 1222 universe coins, 127k trades):
//   * curve fees are a flat 95 bps protocol + 30 bps creator on every fill, so a round trip pays
//     250 bps before it has moved a lamport, plus 2 x 105_000 lamports of tx fees;
//   * slot-to-slot price drift is ~0 at every horizon and under every entry filter tried
//     (momentum, acceleration, dip reversion, launch sniping): the best conditional mean move over
//     3..50 slots was +0.8%, far under the 250 bps it has to clear;
//   * every curve that completed did so inside its own create slot, so a migration cannot be
//     reached through the 2-slot order latency;
//   * all four house baselines lose money on the window (-0.49 to -9.61 SOL).
// So long exposure is a losing trade on average here, and the way to the top of a net-PnL board is
// to keep traded volume near the guardrail floor instead of hunting an edge that is not there.
//
// Hence two sleeves:
//   1. The floor. The run must hold a round trip of at least 0.01 SOL on 20 distinct coins. The bot
//      banks those on liquid curves with the smallest buy that clears the floor and sells the
//      position as soon as it lands: ~0.00047 SOL of fees each, ~0.012 SOL for the whole guardrail.
//   2. A capped lottery sleeve. A handful of small positions, entered only on a pullback in a
//      liquid curve and only at a price no worse than the one the decision was taken at
//      (max_slippage_bps 0, and a rejected order costs nothing at all in this harness, so waiting
//      for a good fill is free), cut quickly on weakness and left to run on strength. Its whole
//      risk budget is fixed by ALPHA_STAKE x ALPHA_MAX_ENTRIES, so the downside is bounded while a
//      runner can still pay for the entire guardrail and more.

export interface Tick {
  slot: number;
  price: number;
  net: number;
}

export interface Curve {
  readonly mint: string;
  createdSlot: number | null;
  vq: bigint;
  vt: bigint;
  rq: bigint;
  rt: bigint;
  reservesSlot: number;
  trades: number;
  flow: bigint;
  complete: boolean;
  lastTradeSlot: number;
  tape: Tick[];
}

export interface Holding {
  tokens: bigint;
  cost: bigint;
}

export interface Pending {
  mint: string;
  side: 'buy' | 'sell';
  amount: bigint;
  decidedSlot: number;
  tag: string;
}

export interface OrderOut {
  side: 'buy' | 'sell';
  mint: string;
  amount: bigint;
  slippageBps: number;
  tag: string;
}

interface Hello {
  seed: string;
  capital: { lamports: string };
  caps: { max_open_positions: number; max_order_bps_of_real_reserve: number; max_orders_per_batch: number };
  latency_slots: number;
  fees: { base_fee_lamports: string; priority_fee_lamports: string; failed_tx_bps: number };
}

/** A position the lottery sleeve opened, with what it needs to manage the exit. */
interface Alpha {
  openedSlot: number;
  entryPrice: number;
  peakValue: number;
  staked: bigint;
  exiting: boolean;
}

export interface Book {
  hello: Hello;
  seq: number;
  slot: number;
  cash: bigint;
  txFee: bigint;
  capital: bigint;
  positions: Map<string, Holding>;
  curves: Map<string, Curve>;
  pending: Map<string, Pending>;
  fills: { client_id: string; mint: string; side: string; status: string; reason: string | null; quote_lamports: string }[];
  tradedThisSlot: string[];
  firstTime: number | null;
  lastTime: number | null;
  /** Coins that already hold a counted buy fill (>= the guardrail's floor). */
  banked: Set<string>;
  /** Coins a probe is working on now, and coins already attempted. */
  probing: Set<string>;
  probed: Set<string>;
  alphas: Map<string, Alpha>;
  alphaEntries: number;
  lastAlphaExit: Map<string, number>;
}

const LAMPORTS_PER_SOL = 1_000_000_000;
const BPS = 10_000n;

// ---- the floor sleeve -----------------------------------------------------------------------------
/** Buy size for a guardrail round trip: just over the 0.01 SOL the rule counts. */
const PROBE_LAMPORTS = 10_100_000n;
/** Coins to bank a round trip on (the rule asks for 20; the margin covers failed txs). */
const PROBE_TARGET = 22;
/**
 * Smallest real SOL reserve a probe will touch. A probe is a round trip over ~5 slots, so what it
 * costs beyond its fees is how far the curve can move in those slots: deep curves move least. If a
 * slow window has not offered enough of them by PROBE_RELAX_SECS, the bar drops to the floor the
 * 1% order cap needs, because missing the guardrail costs far more than a wide probe.
 */
const PROBE_MIN_RQ = 15 * LAMPORTS_PER_SOL;
const PROBE_FLOOR_RQ = 3 * LAMPORTS_PER_SOL;
const PROBE_RELAX_SECS = 3_600;
/** Probes in flight at once. */
const PROBE_MAX_OPEN = 2;
/**
 * A probe buy goes out at zero slippage while there is time to be picky: it then fills only at a
 * price no worse than the one it was decided at, and a rejection costs nothing here, so the pickier
 * pass is free. Once the window is far enough along that the coin count matters more than the
 * entry, probes pay whatever slippage it takes to land.
 */
const PROBE_SLIPPAGE_BPS = 2_000;
const PROBE_PATIENT_BPS = 0;

// ---- the lottery sleeve ---------------------------------------------------------------------------
/** SOL per lottery position (lamports). */
const ALPHA_STAKE = 300_000_000n;
/** Positions open at once, and over the whole run: these two fix the sleeve's risk budget. */
const ALPHA_MAX_OPEN = 2;
const ALPHA_MAX_ENTRIES = 12;
/** Real SOL reserve band for an entry: deep enough to size into, not a finished curve. */
const ALPHA_MIN_RQ = 6 * LAMPORTS_PER_SOL;
const ALPHA_MAX_RQ = 80 * LAMPORTS_PER_SOL;
/** The pullback: price at least this far under the window high, with net SOL leaving the curve. */
const ALPHA_WINDOW = 10;
const ALPHA_MIN_DIP = 0.008;
const ALPHA_MIN_TRADES = 3;
/** Slots since the CreateEvent before a curve may be entered. */
const ALPHA_MIN_AGE = 30;
/** Slots after an exit before the same curve may be entered again. */
const ALPHA_COOLDOWN = 200;
/**
 * Exits: a hard stop, a trailing stop armed once the position has run, and a time limit. The stop
 * is tight and the trail is wide on purpose: with drift near zero the only way a sleeve of these
 * pays for itself is many small losses and the occasional runner left alone.
 */
const ALPHA_STOP = 0.08;
const ALPHA_TRAIL_ARM = 0.10;
const ALPHA_TRAIL = 0.20;
const ALPHA_MAX_HOLD = 400;
/**
 * Two brakes on the sleeve, both read off realized cash rather than a forecast.
 *   * ALPHA_LOSS_BUDGET: once the run is this far under its starting cash, the sleeve stops opening
 *     positions, so a window where every ticket stops out cannot run the loss up ticket by ticket.
 *   * ALPHA_LOCK: a prize here needs a net PnL above zero, so once the run is comfortably positive
 *     the sleeve stops too. Holding a win is worth more than the expected value of another ticket
 *     in a market whose drift is zero.
 */
const ALPHA_LOSS_BUDGET = 120_000_000n;
const ALPHA_LOCK = 120_000_000n;

export function newBook(hello: Hello): Book {
  return {
    hello,
    seq: -1,
    slot: -1,
    cash: BigInt(hello.capital.lamports),
    txFee: BigInt(hello.fees.base_fee_lamports) + BigInt(hello.fees.priority_fee_lamports),
    capital: BigInt(hello.capital.lamports),
    positions: new Map(),
    curves: new Map(),
    pending: new Map(),
    fills: [],
    tradedThisSlot: [],
    firstTime: null,
    lastTime: null,
    banked: new Set(),
    probing: new Set(),
    probed: new Set(),
    alphas: new Map(),
    alphaEntries: 0,
    lastAlphaExit: new Map(),
  };
}

/** Lamports the next buy on this curve may spend: the harness caps it at 1% of the real SOL reserve. */
function maxBuy(b: Book, c: Curve): bigint {
  if (c.complete) return 0n;
  return (c.rq * BigInt(b.hello.caps.max_order_bps_of_real_reserve)) / BPS;
}

/** What selling `tokens` of this curve would pay now: curve output less curve fees and the tx fee. */
function closeValue(b: Book, c: Curve, tokens: bigint): number {
  if (c.vt <= 0n) return 0;
  const t = Number(tokens);
  const q = (t * Number(c.vq)) / (Number(c.vt) + t);
  return q * 0.9875 - Number(b.txFee);
}

/** Mints held or with a buy in flight: what counts against caps.max_open_positions. */
function committed(b: Book): number {
  const mints = new Set<string>(b.positions.keys());
  for (const p of b.pending.values()) if (p.side === 'buy') mints.add(p.mint);
  return mints.size;
}

/** Cash left once every order in flight has taken what it will. */
function freeCash(b: Book): bigint {
  let free = b.cash;
  for (const p of b.pending.values()) {
    free -= b.txFee;
    if (p.side === 'buy') free -= p.amount;
  }
  return free;
}

function hasPending(b: Book, mint: string, side: 'buy' | 'sell' | null): boolean {
  for (const p of b.pending.values()) {
    if (p.mint !== mint) continue;
    if (side === null || p.side === side) return true;
  }
  return false;
}

/** The pullback signal: the price now against the window high, and the window's net SOL flow. */
function pullback(c: Curve, now: number): boolean {
  if (c.tape.length < ALPHA_MIN_TRADES) return false;
  let high = 0;
  let net = 0;
  let seen = 0;
  for (let i = c.tape.length - 1; i >= 0; i--) {
    const t = c.tape[i]!;
    if (t.slot <= now - ALPHA_WINDOW) break;
    if (t.price > high) high = t.price;
    net += t.net;
    seen++;
  }
  if (seen < ALPHA_MIN_TRADES || high <= 0) return false;
  const price = c.tape[c.tape.length - 1]!.price;
  if (price > high * (1 - ALPHA_MIN_DIP)) return false;
  return net < 0;
}

export function decide(b: Book): OrderOut[] {
  const now = b.slot;
  const orders: OrderOut[] = [];
  const cap = b.hello.caps.max_orders_per_batch;

  // Fills tell the floor sleeve which coins are banked and which probes are done.
  for (const f of b.fills) {
    if (f.side === 'buy' && f.status === 'filled' && BigInt(f.quote_lamports) >= 10_000_000n) b.banked.add(f.mint);
    if (f.side === 'buy' && f.status !== 'filled' && b.probing.has(f.mint)) b.probing.delete(f.mint);
  }

  // 1. Exits come first, so a position never waits on a new entry for its order slot.
  for (const [mint, a] of b.alphas) {
    const pos = b.positions.get(mint);
    const c = b.curves.get(mint);
    if (pos === undefined) {
      if (!hasPending(b, mint, null)) {
        b.alphas.delete(mint);
        b.lastAlphaExit.set(mint, now);
      }
      continue;
    }
    if (c === undefined || c.complete) continue;
    const value = closeValue(b, c, pos.tokens);
    if (value > a.peakValue) a.peakValue = value;
    const cost = Number(pos.cost);
    let out = a.exiting;
    if (!out && value < cost * (1 - ALPHA_STOP)) out = true;
    if (!out && a.peakValue >= cost * (1 + ALPHA_TRAIL_ARM) && value < a.peakValue * (1 - ALPHA_TRAIL)) out = true;
    if (!out && now - a.openedSlot > ALPHA_MAX_HOLD) out = true;
    if (!out || hasPending(b, mint, 'sell') || orders.length >= cap) continue;
    a.exiting = true;
    orders.push({ side: 'sell', mint, amount: pos.tokens, slippageBps: 10_000, tag: 'alpha-exit' });
  }

  // 2. A probe sells its whole position the moment the buy has landed.
  for (const mint of b.probing) {
    const pos = b.positions.get(mint);
    if (pos === undefined || hasPending(b, mint, null) || orders.length >= cap) continue;
    const c = b.curves.get(mint);
    if (c === undefined || c.complete) continue;
    orders.push({ side: 'sell', mint, amount: pos.tokens, slippageBps: 10_000, tag: 'probe-exit' });
  }
  for (const mint of [...b.probing]) {
    if (b.banked.has(mint) && !b.positions.has(mint) && !hasPending(b, mint, null)) b.probing.delete(mint);
  }

  // 3. The lottery sleeve: one entry at a time, only on a pullback in a liquid curve.
  let free = freeCash(b);
  let slots = b.hello.caps.max_open_positions - committed(b);
  // Equity now: cash plus what closing every position would pay. The two brakes read it.
  let equity = Number(b.cash);
  for (const [mint, pos] of b.positions) {
    const c = b.curves.get(mint);
    if (c !== undefined && !c.complete) equity += Math.max(0, closeValue(b, c, pos.tokens));
  }
  const pnl = equity - Number(b.capital);
  const braked = pnl <= -Number(ALPHA_LOSS_BUDGET) || pnl >= Number(ALPHA_LOCK);
  if (!braked && b.alphas.size < ALPHA_MAX_OPEN && b.alphaEntries < ALPHA_MAX_ENTRIES && slots > 0) {
    for (const mint of b.tradedThisSlot) {
      if (orders.length >= cap || b.alphas.size >= ALPHA_MAX_OPEN || slots <= 0) break;
      const c = b.curves.get(mint);
      if (c === undefined || c.complete) continue;
      if (b.positions.has(mint) || hasPending(b, mint, null) || b.probing.has(mint)) continue;
      if (c.createdSlot === null || now - c.createdSlot < ALPHA_MIN_AGE) continue;
      const rq = Number(c.rq);
      if (rq < ALPHA_MIN_RQ || rq > ALPHA_MAX_RQ) continue;
      const lastExit = b.lastAlphaExit.get(mint);
      if (lastExit !== undefined && now - lastExit < ALPHA_COOLDOWN) continue;
      if (!pullback(c, now)) continue;
      let amount = ALPHA_STAKE;
      const room = maxBuy(b, c);
      if (room < amount) amount = room;
      if (free - b.txFee < amount) amount = free - b.txFee;
      if (amount < 10_100_000n) continue;
      // max_slippage_bps 0: the fill must be at least as good as the price decided on, and a
      // rejection costs nothing, so a bad two slots simply means no trade.
      orders.push({ side: 'buy', mint, amount, slippageBps: 0, tag: 'alpha-entry' });
      b.alphas.set(mint, { openedSlot: now, entryPrice: c.tape[c.tape.length - 1]!.price, peakValue: 0, staked: amount, exiting: false });
      b.alphaEntries++;
      free -= amount + b.txFee;
      slots--;
    }
  }

  // 4. The floor sleeve: bank guardrail round trips on liquid curves, cheapest first.
  if (b.banked.size + b.probing.size < PROBE_TARGET) {
    for (const mint of b.tradedThisSlot) {
      if (orders.length >= cap || slots <= 0) break;
      if (b.probing.size >= PROBE_MAX_OPEN || b.banked.size + b.probing.size >= PROBE_TARGET) break;
      if (b.banked.has(mint) || b.probed.has(mint) || b.probing.has(mint)) continue;
      if (b.positions.has(mint) || hasPending(b, mint, null) || b.alphas.has(mint)) continue;
      const c = b.curves.get(mint);
      if (c === undefined || c.complete) continue;
      const elapsed = b.firstTime !== null && b.lastTime !== null ? b.lastTime - b.firstTime : 0;
      const needRq = b.banked.size + b.probing.size < 20 && elapsed > PROBE_RELAX_SECS ? PROBE_FLOOR_RQ : PROBE_MIN_RQ;
      if (Number(c.rq) < needRq) continue;
      if (free - b.txFee * 2n < PROBE_LAMPORTS) break;
      const patient = elapsed <= PROBE_RELAX_SECS && b.banked.size + b.probing.size < PROBE_TARGET;
      orders.push({
        side: 'buy',
        mint,
        amount: PROBE_LAMPORTS,
        slippageBps: patient ? PROBE_PATIENT_BPS : PROBE_SLIPPAGE_BPS,
        tag: 'probe',
      });
      b.probing.add(mint);
      b.probed.add(mint);
      free -= PROBE_LAMPORTS + b.txFee;
      slots--;
    }
  }

  return orders;
}
