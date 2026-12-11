// Flow-Breakout Scalp — a pump.fun paper-trading bot for agent-fun/replay/v2.
//
// Idea, in one paragraph: most pump.fun coins bleed slowly and die, but a real
// buying wave shows up as a sharp price jump through the trailing high, driven by
// several distinct wallets putting net SOL in over the last few trades. This bot
// buys exactly that jump — one small stake per coin, never more — and exits fast:
// take profit at +15% of net value, stop at -10%, or give up after 3000 slots.
// It never chases a second entry on the same coin and never holds a loser hoping
// for a bounce. The edge is selectivity (flow-confirmed breakouts only) plus
// tiny stakes (0.01 SOL), which keeps the fixed 105k-lamport tx fee and the
// bonding-curve impact small relative to the move being captured.
//
// Everything here is a pure function of the batches the harness sends: no clock,
// no randomness, no environment, no I/O besides stdin/stdout. Two executions on
// the same data produce byte-identical replies.
//
// Wire protocol (agent-fun/replay/v2): newline-delimited JSON on stdin — hello,
// then one batch per slot, then done. Exactly one reply per batch, echoing its
// seq. Orders: buy {side, client_id, mint, quote_lamports, max_slippage_bps},
// sell {side, client_id, mint, token_amount, max_slippage_bps}.

const BPS = 10_000n;
const LAMPORTS_PER_SOL = 1_000_000_000n;

// --- strategy parameters (chosen by offline sweeps on the dev window) ---
const WINDOW_SLOTS = 1000; // trailing-high lookback, in slots
const BREAKOUT = 0.08; // buy when price >= trailing high * (1 + BREAKOUT)
const TAKE_PROFIT = 0.15; // exit when net value >= cost * (1 + TAKE_PROFIT)
const STOP_LOSS = 0.1; // exit when net value <= cost * (1 - STOP_LOSS)
const MAX_HOLD_SLOTS = 3000; // exit after holding this many slots
const STAKE_LAMPORTS = 10_000_000n; // 0.01 SOL per buy
const MIN_BUY_LAMPORTS = 10_000_000n; // never buy less (guardrail + tx fee)
const MIN_REAL_SOL_LAMPORTS = 2_000_000_000n; // min real SOL reserve at entry
const COOLDOWN_SLOTS = 150; // slots after an exit before re-entry on a mint
const MAX_ENTRIES_PER_MINT = 1; // one entry per coin, ever
const BUY_SLIPPAGE_BPS = 1000; // refuse a buy whose fill is >10% worse than decided
const SELL_SLIPPAGE_BPS = 10_000; // exits must fill: never refuse a sell on price
const FLOW_TRADES = 10; // entry flow filter looks at the last N trades
const MIN_FLOW_LAMPORTS = 500_000_000n; // min net buy SOL over FLOW_TRADES
const MIN_BUYERS = 4; // min distinct buying wallets over FLOW_TRADES

// --- per-curve state ---
interface CurveState {
  mint: string;
  createdSlot: number | null;
  virtualTokenReserves: bigint;
  virtualQuoteReserves: bigint;
  realTokenReserves: bigint;
  realQuoteReserves: bigint;
  reservesSlot: number;
  complete: boolean;
}

interface PricePoint {
  slot: number;
  price: number;
}

interface FlowPoint {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: string;
}

interface Tape {
  createdSlot: number;
  points: PricePoint[]; // trade prices, in order (pruned to the window)
  flows: FlowPoint[]; // recent trades, at most 40 kept
  entries: number;
  lastExitSlot: number;
}

interface PendingOrder {
  side: string;
  mint: string;
  quoteLamports: bigint; // buy amount; 0n for sells
}

interface WireOrder {
  side: string;
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;
const feeOf = (amount: bigint, bps: bigint): bigint => ceilDiv(amount * bps, BPS);

// Net SOL a position would return if sold right now at the latest reserves:
// constant-product sale, minus the protocol and creator curve fees, minus one tx fee.
function netValue(
  curve: CurveState,
  tokens: bigint,
  protocolBps: bigint,
  creatorBps: bigint,
  txFee: bigint,
): bigint {
  const q = (tokens * curve.virtualQuoteReserves) / (curve.virtualTokenReserves + tokens);
  const proceeds = q - feeOf(q, protocolBps) - feeOf(q, creatorBps);
  return proceeds - txFee;
}

async function main(): Promise<void> {
  let hello: any = null;
  let cash = 0n;
  const positions = new Map<string, { tokens: bigint; cost: bigint }>();
  const curves = new Map<string, CurveState>();
  const tapes = new Map<string, Tape>();
  const pending = new Map<string, PendingOrder>();
  const heldSince = new Map<string, number>();
  let orderCounter = 0;
  let txFee = 105_000n;
  let protocolBps = 95n;
  let creatorBps = 30n;
  let maxOpenPositions = 5;
  let maxOrdersPerBatch = 16;
  let maxOrderBps = 100n;

  const nextClientId = (): string => `o${++orderCounter}`;

  const getCurve = (mint: string, slot: number): CurveState => {
    let c = curves.get(mint);
    if (c === undefined) {
      c = {
        mint,
        createdSlot: null,
        virtualTokenReserves: 0n,
        virtualQuoteReserves: 0n,
        realTokenReserves: 0n,
        realQuoteReserves: 0n,
        reservesSlot: slot,
        complete: false,
      };
      curves.set(mint, c);
    }
    return c;
  };

  const getTape = (mint: string, slot: number): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { createdSlot: slot, points: [], flows: [], entries: 0, lastExitSlot: -1e9 };
      tapes.set(mint, t);
    }
    return t;
  };

  const freeCash = (): bigint => {
    let free = cash;
    for (const p of pending.values()) {
      free -= txFee;
      if (p.side === 'buy') free -= p.quoteLamports;
    }
    return free;
  };

  const committedCount = (): number => {
    const mints = new Set<string>(positions.keys());
    for (const p of pending.values()) if (p.side === 'buy') mints.add(p.mint);
    return mints.size;
  };

  const maxBuyLamports = (mint: string): bigint => {
    const c = curves.get(mint);
    if (c === undefined || c.complete) return 0n;
    return (c.realQuoteReserves * maxOrderBps) / BPS;
  };

  // Decide this batch's orders. Exits first, then entries.
  const decide = (batch: any): WireOrder[] => {
    const slot: number = batch.slot;
    const orders: WireOrder[] = [];
    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    for (const p of pending.values()) {
      if (p.side === 'sell') pendingSell.add(p.mint);
      else pendingBuy.add(p.mint);
    }

    // --- exits: take profit, stop loss, or time limit, on net liquidation value ---
    for (const [mint, pos] of positions) {
      if (pendingSell.has(mint)) continue;
      const curve = curves.get(mint);
      if (curve === undefined) continue;
      const net = netValue(curve, pos.tokens, protocolBps, creatorBps, txFee);
      const cost = pos.cost;
      const since = heldSince.get(mint);
      const age = since === undefined ? 0 : slot - since;
      const tpHit = net * 10_000n >= cost * BigInt(Math.round((1 + TAKE_PROFIT) * 10_000));
      const slHit = net * 10_000n <= cost * BigInt(Math.round((1 - STOP_LOSS) * 10_000));
      if (tpHit || slHit || age >= MAX_HOLD_SLOTS) {
        if (orders.length >= maxOrdersPerBatch) break;
        orders.push({
          side: 'sell',
          client_id: nextClientId(),
          mint,
          token_amount: pos.tokens.toString(),
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        const t = tapes.get(mint);
        if (t !== undefined) t.lastExitSlot = slot;
        heldSince.delete(mint);
      }
    }

    // --- entries: scan this batch's trades in order ---
    let free = freeCash();
    let openSlots = maxOpenPositions - committedCount();
    const sentBuy = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const t = getTape(e.mint, e.slot);
        t.createdSlot = e.slot;
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      const t = getTape(e.mint, e.slot);
      const price =
        Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
      t.flows.push({ slot, isBuy: e.is_buy, sol: BigInt(e.sol_amount), user: e.user });
      if (t.flows.length > 40) t.flows.shift();
      // Trailing high over trades strictly before this one, inside the window.
      let hi = 0;
      const pts = t.points;
      while (pts.length > 0 && pts[0].slot <= slot - WINDOW_SLOTS) pts.shift();
      for (const pt of pts) if (pt.price > hi) hi = pt.price;
      pts.push({ slot, price });
      if (hi <= 0) continue;
      if (price < hi * (1 + BREAKOUT)) continue;
      if (slot - t.createdSlot < 0) continue;
      if (t.entries >= MAX_ENTRIES_PER_MINT) continue;
      if (slot - t.lastExitSlot < COOLDOWN_SLOTS) continue;
      if (positions.has(e.mint)) continue;
      if (pendingBuy.has(e.mint)) continue;
      if (sentBuy.has(e.mint)) continue;
      // Flow filter: the jump must be backed by real net buying from several wallets.
      const recent = t.flows.slice(-FLOW_TRADES);
      let netFlow = 0n;
      const buyers = new Set<string>();
      for (const f of recent) {
        netFlow += f.isBuy ? f.sol : -f.sol;
        if (f.isBuy) buyers.add(f.user);
      }
      if (netFlow < MIN_FLOW_LAMPORTS) continue;
      if (buyers.size < MIN_BUYERS) continue;
      const curve = curves.get(e.mint);
      if (curve === undefined || curve.complete) continue;
      if (curve.realQuoteReserves < MIN_REAL_SOL_LAMPORTS) continue;
      if (openSlots <= 0) continue;
      if (orders.length >= maxOrdersPerBatch) break;
      const cap = maxBuyLamports(e.mint);
      const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
      if (amount < MIN_BUY_LAMPORTS) continue;
      if (free < amount + txFee) continue;
      orders.push({
        side: 'buy',
        client_id: nextClientId(),
        mint: e.mint,
        quote_lamports: amount.toString(),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      sentBuy.add(e.mint);
      t.entries += 1;
      free -= amount + txFee;
      openSlots -= 1;
    }
    return orders;
  };

  // Fold a batch into state, decide, and reply. Mirrors the harness order:
  // fills, then account, then marks, then events.
  const onBatch = (batch: any): WireOrder[] => {
    for (const f of batch.fills) {
      pending.delete(f.client_id);
      if (f.status === 'filled' && f.side === 'buy') heldSince.set(f.mint, f.slot);
      if (typeof f.client_id === 'string' && f.client_id.startsWith('_')) {
        heldSince.delete(f.mint); // harness close (_complete/_flatten/_writeoff)
      }
    }
    cash = BigInt(batch.account.cash_lamports);
    positions.clear();
    for (const p of batch.account.positions) {
      const tokens = BigInt(p.token_amount);
      if (tokens > 0n) {
        positions.set(p.mint, { tokens, cost: BigInt(p.cost_lamports) });
      }
    }
    for (const m of batch.marks) {
      const c = curves.get(m.mint);
      if (c !== undefined && m.slot < c.reservesSlot) continue;
      const curve = c ?? getCurve(m.mint, m.slot);
      curve.virtualTokenReserves = BigInt(m.virtual_token_reserves);
      curve.virtualQuoteReserves = BigInt(m.virtual_quote_reserves);
      curve.realTokenReserves = BigInt(m.real_token_reserves);
      curve.realQuoteReserves = BigInt(m.real_quote_reserves);
      curve.reservesSlot = m.slot;
    }
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const curve = getCurve(e.mint, e.slot);
        curve.createdSlot = e.slot;
        curve.virtualTokenReserves = BigInt(e.virtual_token_reserves);
        curve.virtualQuoteReserves = BigInt(e.virtual_quote_reserves);
        curve.realTokenReserves = BigInt(e.real_token_reserves);
        curve.realQuoteReserves = 0n;
        curve.reservesSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const curve = getCurve(e.mint, e.slot);
        curve.virtualTokenReserves = BigInt(e.virtual_token_reserves);
        curve.virtualQuoteReserves = BigInt(e.virtual_quote_reserves);
        curve.realTokenReserves = BigInt(e.real_token_reserves);
        curve.realQuoteReserves = BigInt(e.real_quote_reserves);
        curve.reservesSlot = e.slot;
      } else {
        const curve = getCurve(e.mint, e.slot);
        curve.complete = true;
      }
    }
    const orders = decide(batch);
    for (const o of orders) {
      pending.set(o.client_id, {
        side: o.side,
        mint: o.mint,
        quoteLamports: o.side === 'buy' ? BigInt(o.quote_lamports as string) : 0n,
      });
    }
    return orders;
  };

  // --- the line loop: hello, batch..., done ---
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffer = '';
  for await (const chunk of process.stdin) {
    buffer += decoder.decode(chunk, { stream: true });
    let nl = buffer.indexOf('\n');
    while (nl !== -1) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      if (line.trim() !== '') {
        const msg = JSON.parse(line);
        if (msg.type === 'hello') {
          if (hello !== null) throw new Error('a second hello');
          hello = msg;
          cash = BigInt(msg.capital.lamports);
          maxOpenPositions = msg.caps.max_open_positions;
          maxOrdersPerBatch = msg.caps.max_orders_per_batch;
          maxOrderBps = BigInt(msg.caps.max_order_bps_of_real_reserve);
          txFee =
            BigInt(msg.fees.base_fee_lamports) + BigInt(msg.fees.priority_fee_lamports);
          protocolBps = BigInt(msg.fees.protocol_bps_fallback);
          creatorBps = BigInt(msg.fees.creator_bps_fallback);
        } else if (msg.type === 'batch') {
          if (hello === null) throw new Error('a batch before hello');
          const orders = onBatch(msg);
          process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
        } else if (msg.type === 'done') {
          if (hello === null) throw new Error('done before hello');
          return;
        } else {
          throw new Error(`unknown message type ${String(msg.type)}`);
        }
      }
      nl = buffer.indexOf('\n');
    }
  }
  if (hello === null) throw new Error('input ended before hello');
  throw new Error('input ended before done');
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
