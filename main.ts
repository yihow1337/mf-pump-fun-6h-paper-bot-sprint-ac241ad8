// Entrypoint for the agent-fun/replay/v2 pump.fun replay (make.fun pumpfun-replay template).
//
// This file owns the wire: it reads one JSON line at a time from stdin, keeps the account, the
// curves and the orders in flight current, asks the strategy for this slot's orders and writes
// exactly one reply line per batch, echoing the batch's seq. Diagnostics go to stderr; stdout
// carries replies only.
//
// Written from the protocol in the kit (protocol.schema.json, sdk/ts/makefun-bot.ts) rather than
// vendoring the shim, so every line the grader runs is this entry's own.
//
// Determinism: no clock, no environment, no randomness, and every iteration is over an
// insertion-ordered Map or an array the batch stream built, so the two graded executions produce
// byte-identical action logs.

import { decide, newBook, type Book, type Curve, type OrderOut } from './strategy.ts';

const MAX_REPLY_BYTES = 65_536;

interface WireFill {
  client_id: string;
  mint: string;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected' | 'failed';
  reason: string | null;
  decided_slot: number;
  slot: number;
  quote_lamports: string;
  token_amount: string;
  fee_lamports: string;
  tx_fee_lamports: string;
}

interface WireMark {
  mint: string;
  slot: number;
  virtual_token_reserves: string;
  virtual_quote_reserves: string;
  real_token_reserves: string;
  real_quote_reserves: string;
}

interface WirePosition {
  mint: string;
  token_amount: string;
  cost_lamports: string;
}

interface WireBatch {
  type: 'batch';
  seq: number;
  slot: number;
  events: Record<string, unknown>[];
  marks: WireMark[];
  fills: WireFill[];
  account: { cash_lamports: string; positions: WirePosition[] };
}

/** Everything the strategy is handed, rebuilt from the stream before each decision. */
export interface Hello {
  type: 'hello';
  seed: string;
  capital: { lamports: string };
  caps: { max_open_positions: number; max_order_bps_of_real_reserve: number; max_orders_per_batch: number };
  latency_slots: number;
  fees: { base_fee_lamports: string; priority_fee_lamports: string; failed_tx_bps: number };
}

const num = (v: unknown): bigint => BigInt(typeof v === 'string' ? v : String(v));

function main(): void {
  let hello: Hello | null = null;
  let book: Book | null = null;
  let orderSeq = 0;

  const emit = (line: string): void => {
    process.stdout.write(line + '\n');
  };

  const onBatch = (batch: WireBatch): void => {
    const b = book!;
    b.seq = batch.seq;
    b.slot = batch.slot;

    // 1. Fills first: they clear orders in flight and tell the strategy what landed.
    for (const f of batch.fills) {
      b.pending.delete(f.client_id);
      b.fills.push(f);
    }

    // 2. The account as of those fills.
    b.cash = num(batch.account.cash_lamports);
    b.positions.clear();
    for (const p of batch.account.positions) {
      const tokens = num(p.token_amount);
      if (tokens > 0n) b.positions.set(p.mint, { tokens, cost: num(p.cost_lamports) });
    }

    // 3. Marks: the latest reserves of everything held or pending.
    for (const m of batch.marks) {
      const c = curveOf(b, m.mint, null, m.slot);
      if (m.slot < c.reservesSlot) continue;
      c.vq = num(m.virtual_quote_reserves);
      c.vt = num(m.virtual_token_reserves);
      c.rq = num(m.real_quote_reserves);
      c.rt = num(m.real_token_reserves);
      c.reservesSlot = m.slot;
    }

    // 4. This slot's chain events, in chain order.
    b.tradedThisSlot.length = 0;
    for (const raw of batch.events) {
      const kind = raw.event as string;
      const mint = raw.mint as string;
      if (kind === 'CreateEvent') {
        const c = curveOf(b, mint, batch.slot, batch.slot);
        c.createdSlot = batch.slot;
        c.vq = num(raw.virtual_quote_reserves);
        c.vt = num(raw.virtual_token_reserves);
        c.rq = 0n;
        c.rt = num(raw.real_token_reserves);
      } else if (kind === 'TradeEvent') {
        const c = curveOf(b, mint, null, batch.slot);
        c.vq = num(raw.virtual_quote_reserves);
        c.vt = num(raw.virtual_token_reserves);
        c.rq = num(raw.real_quote_reserves);
        c.rt = num(raw.real_token_reserves);
        c.reservesSlot = batch.slot;
        c.trades += 1;
        const sol = num(raw.quote_amount);
        const isBuy = raw.is_buy === true;
        c.flow += isBuy ? sol : -sol;
        const price = Number(c.vq) / Number(c.vt);
        c.tape.push({ slot: batch.slot, price, net: isBuy ? Number(sol) : -Number(sol) });
        if (c.tape.length > 48) c.tape.shift();
        if (c.lastTradeSlot !== batch.slot) b.tradedThisSlot.push(mint);
        c.lastTradeSlot = batch.slot;
        const t = raw.block_time;
        if (typeof t === 'number') {
          if (b.firstTime === null) b.firstTime = t;
          if (b.lastTime === null || t > b.lastTime) b.lastTime = t;
        }
      } else if (kind === 'CompleteEvent') {
        curveOf(b, mint, null, batch.slot).complete = true;
      }
    }

    // 5. Decide, then send at most caps.max_orders_per_batch orders.
    const wanted = decide(b);
    const cap = hello!.caps.max_orders_per_batch;
    const orders: Record<string, string | number>[] = [];
    for (const o of wanted) {
      if (orders.length >= cap) break;
      const id = `${o.side === 'buy' ? 'b' : 's'}${++orderSeq}`;
      const wire: Record<string, string | number> =
        o.side === 'buy'
          ? { side: 'buy', client_id: id, mint: o.mint, quote_lamports: o.amount.toString(), max_slippage_bps: o.slippageBps }
          : { side: 'sell', client_id: id, mint: o.mint, token_amount: o.amount.toString(), max_slippage_bps: o.slippageBps };
      orders.push(wire);
      b.pending.set(id, { mint: o.mint, side: o.side, amount: o.amount, decidedSlot: batch.slot, tag: o.tag });
    }
    let line = JSON.stringify({ type: 'reply', seq: batch.seq, orders });
    if (Buffer.byteLength(line, 'utf8') > MAX_REPLY_BYTES) line = JSON.stringify({ type: 'reply', seq: batch.seq, orders: [] });
    b.fills.length = 0;
    emit(line);
  };

  const onLine = (line: string): void => {
    if (line === '') return;
    const msg = JSON.parse(line) as { type?: string };
    if (msg.type === 'hello') {
      hello = msg as unknown as Hello;
      book = newBook(hello);
    } else if (msg.type === 'batch') {
      if (book === null) throw new Error('a batch before hello');
      onBatch(msg as unknown as WireBatch);
    } else if (msg.type === 'done') {
      process.exitCode = 0;
    }
  };

  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    buf += chunk;
    for (;;) {
      const nl = buf.indexOf('\n');
      if (nl < 0) break;
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      onLine(line.endsWith('\r') ? line.slice(0, -1) : line);
    }
  });
  process.stdin.on('end', () => {
    if (buf.trim() !== '') onLine(buf.trim());
  });
}

/** The curve record of a mint, created on first sight. */
function curveOf(b: Book, mint: string, created: number | null, slot: number): Curve {
  let c = b.curves.get(mint);
  if (c === undefined) {
    c = {
      mint,
      createdSlot: created,
      vq: 0n,
      vt: 0n,
      rq: 0n,
      rt: 0n,
      reservesSlot: slot,
      trades: 0,
      flow: 0n,
      complete: false,
      lastTradeSlot: -1,
      tape: [],
    };
    b.curves.set(mint, c);
  }
  return c;
}

main();
