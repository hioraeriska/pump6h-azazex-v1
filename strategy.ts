// Pump.fun Paper Sprint (azazex) — "Ignition Harvest" strategy.
//
// Two sleeves, both causal and deterministic (block_time clock only):
//  - TAIL sleeve: enter only on a confirmed flow ignition — price >= 1.7x the
//    creation price, trailing-60s buy volume >= 30 SOL, buy/sell volume ratio
//    >= 2, and >= 3 distinct buyers in the last 60 s. One 0.05 SOL entry per
//    mint, ever. A single gated add (0.05 SOL) only once the coin is a proven
//    runner (price >= 2.5x entry and trailing-60s buy volume >= 40 SOL).
//  - QUOTA sleeve: cheap 0.012 SOL micro-probes on fresh mints (real reserves
//    >= 1 SOL, first trade a net buy, age <= 60 s) only while fewer than 20
//    distinct mints have completed a >= 0.01 SOL round trip, and only while
//    at most 2 positions are committed — just enough to clear the guardrail.
//
// Exits (tail): hard stop -50% of entry; stall exit while below 2x entry when
// the ignition dies (trailing-60s buy volume < 10 SOL or price < 0.75x entry);
// sell 1/3 at +100%; time de-risk (120 s and < 2.5x entry -> sell half,
// 180 s and < 3x entry -> sell all); trailing stop 45% below the running high
// (once the peak is above entry, so 37-40% interim dips are survived).
// Exits (quota): +10% / -15% / 60 s, whichever first.
// Never re-enter a mint. Slippage 10000 bps on every order.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAM = 1_000_000_000n;
const TX_FEE = 105_000n; // base 5000 + priority 100000 lamports, per order
const MIN_RT = 10_000_000n; // 0.01 SOL round-trip floor
const MAX_POSITIONS = 5;
const MAX_ORDERS_PER_BATCH = 16;

const TAIL_ENTRY_SOL = 50_000_000n; // 0.05 SOL
const TAIL_ADD_SOL = 50_000_000n; // 0.05 SOL, one gated add max
const TAIL_MAX_SPENT_SOL = 100_000_000n; // 0.10 SOL per coin (entry + 1 add)
const QUOTA_PROBE_SOL = 12_000_000n; // 0.012 SOL
const IGN_MULT = 1.7;
const IGN_VOL60_SOL = 30n * LAM;
const IGN_BS_RATIO = 2;
const IGN_MIN_BUYERS = 3;
const IGN_AGE_MAX_S = 900;
const ADD_MULT = 2.5;
const ADD_VOL60_SOL = 40n * LAM;
const STALL_VOL60_SOL = 10n * LAM;
const TRAIL = 0.45;

interface FlowTrade {
  t: number;
  buy: boolean;
  amt: bigint;
  user: string;
}

interface MintState {
  mint: string;
  p0: number | null;
  createdTime: number | null;
  flow: FlowTrade[];
  flowStart: number;
  buyVol300: bigint;
  firstTradeNet: bigint | null;
  entryPrice: number | null;
  entryTime: number | null;
  peak: number;
  tookPartial: boolean;
  deriskHalf: boolean;
  deriskDone: boolean;
  exited: boolean;
  tailEntry: boolean;
  quotaDone: boolean;
  spent: bigint;
  buyFills: number;
  exitQueued: boolean;
}

function newMint(mint: string): MintState {
  return {
    mint,
    p0: null,
    createdTime: null,
    flow: [],
    flowStart: 0,
    buyVol300: 0n,
    firstTradeNet: null,
    entryPrice: null,
    entryTime: null,
    peak: 0,
    tookPartial: false,
    deriskHalf: false,
    deriskDone: false,
    exited: false,
    tailEntry: false,
    quotaDone: false,
    spent: 0n,
    buyFills: 0,
    exitQueued: false,
  };
}

export function createStrategy() {
  const mints = new Map<string, MintState>();
  const roundTrips = new Set<string>();
  let now = 0;

  function mintState(mint: string): MintState {
    let m = mints.get(mint);
    if (m === undefined) {
      m = newMint(mint);
      mints.set(mint, m);
    }
    return m;
  }

  function pruneFlow(m: MintState): void {
    while (m.flowStart < m.flow.length && m.flow[m.flowStart].t < now - 300) {
      const old = m.flow[m.flowStart];
      if (old.buy) m.buyVol300 -= old.amt;
      m.flowStart++;
    }
    if (m.flowStart > 1024) {
      m.flow = m.flow.slice(m.flowStart);
      m.flowStart = 0;
    }
  }

  function flow60(m: MintState): { buy: bigint; sell: bigint; buyers: Set<string> } {
    let buy = 0n;
    let sell = 0n;
    const buyers = new Set<string>();
    for (let i = m.flow.length - 1; i >= m.flowStart; i--) {
      const f = m.flow[i];
      if (f.t < now - 60) break;
      if (f.buy) {
        buy += f.amt;
        buyers.add(f.user);
      } else {
        sell += f.amt;
      }
    }
    return { buy, sell, buyers };
  }

  function priceOf(state: BotState, mint: string): number | null {
    const c = state.curves.get(mint);
    if (c === undefined || c.virtual_token_reserves <= 0n) return null;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  }

  function processFills(state: BotState, batch: Batch): void {
    for (const f of batch.fills) {
      const m = mints.get(f.mint);
      if (f.client_id.startsWith('_')) {
        // Harness close (complete / flatten / write-off): position is gone.
        if (m !== undefined && f.side === 'sell') {
          m.exited = true;
          m.exitQueued = false;
        }
        continue;
      }
      if (m === undefined) continue;
      if (f.status === 'filled' && f.side === 'buy') {
        const spent = BigInt(f.quote_lamports);
        const tokens = BigInt(f.token_amount);
        m.spent += spent;
        m.buyFills++;
        if (m.entryPrice === null && tokens > 0n) {
          m.entryPrice = Number(spent) / Number(tokens);
          m.entryTime = now;
          m.peak = m.entryPrice;
        }
      } else if (f.status === 'filled' && f.side === 'sell') {
        m.exitQueued = false;
        if (m.spent >= MIN_RT) roundTrips.add(f.mint);
      } else if (f.status === 'rejected' || f.status === 'failed') {
        if (f.side === 'sell') m.exitQueued = false;
      }
    }
    // Sync: a position the harness closed without a fill we tracked.
    for (const [mint, m] of mints) {
      if (m.entryPrice !== null && !m.exited && !state.positions.has(mint) && m.buyFills > 0) {
        let hasPendingBuy = false;
        for (const p of state.pending.values()) {
          if (p.order.mint === mint && p.order.side === 'buy') {
            hasPendingBuy = true;
            break;
          }
        }
        if (!hasPendingBuy) m.exited = true;
      }
    }
  }

  function managePosition(
    state: BotState,
    m: MintState,
    orders: OrderInput[],
    buySums: Map<string, bigint>,
  ): void {
    if (m.exitQueued) return;
    const pos = state.positions.get(m.mint);
    if (pos === undefined || pos.token_amount <= 0n || m.entryPrice === null || m.entryTime === null) return;
    const p = priceOf(state, m.mint);
    if (p === null) return;
    if (p > m.peak) m.peak = p;
    const entry = m.entryPrice;
    const tokens = pos.token_amount;
    const freeCash = (): bigint => {
      let free = state.freeCashLamports();
      for (const o of orders) {
        free -= TX_FEE;
        if (o.side === 'buy') free -= BigInt(o.quote_lamports);
      }
      return free;
    };

    // Quota sleeve positions: +10% / -15% / 60 s.
    if (!m.tailEntry) {
      const age = now - m.entryTime;
      if (p >= 1.1 * entry || p <= 0.85 * entry || age >= 60) {
        orders.push({ side: 'sell', mint: m.mint, token_amount: tokens, max_slippage_bps: 10000 });
        m.exitQueued = true;
      }
      return;
    }

    // Tail sleeve exits.
    if (p <= 0.5 * entry) {
      orders.push({ side: 'sell', mint: m.mint, token_amount: tokens, max_slippage_bps: 10000 });
      m.exitQueued = true;
      return;
    }
    const { buy: buyVol60 } = flow60(m);
    if (p < 2.0 * entry && (buyVol60 < STALL_VOL60_SOL || p < 0.75 * entry)) {
      orders.push({ side: 'sell', mint: m.mint, token_amount: tokens, max_slippage_bps: 10000 });
      m.exitQueued = true;
      return;
    }
    if (!m.tookPartial && p >= 2.0 * entry) {
      const third = tokens / 3n;
      if (third > 0n) {
        orders.push({ side: 'sell', mint: m.mint, token_amount: third, max_slippage_bps: 10000 });
        m.tookPartial = true;
      }
    }
    const age = now - m.entryTime;
    if (!m.deriskDone) {
      if (age >= 120 && p < 2.5 * entry && !m.deriskHalf) {
        const half = tokens / 2n;
        if (half > 0n) {
          orders.push({ side: 'sell', mint: m.mint, token_amount: half, max_slippage_bps: 10000 });
          m.deriskHalf = true;
        }
        return;
      }
      if (age >= 180 && p < 3.0 * entry) {
        orders.push({ side: 'sell', mint: m.mint, token_amount: tokens, max_slippage_bps: 10000 });
        m.exitQueued = true;
        m.deriskDone = true;
        return;
      }
    }
    if (m.peak > entry && p <= (1 - TRAIL) * m.peak) {
      orders.push({ side: 'sell', mint: m.mint, token_amount: tokens, max_slippage_bps: 10000 });
      m.exitQueued = true;
      return;
    }
    // Gated add: only on a proven runner.
    if (p >= ADD_MULT * entry && buyVol60 >= ADD_VOL60_SOL && m.spent < TAIL_MAX_SPENT_SOL) {
      const cap = state.maxBuyLamports(m.mint) - (buySums.get(m.mint) ?? 0n);
      let add = TAIL_ADD_SOL;
      if (add > cap) add = cap;
      const room = TAIL_MAX_SPENT_SOL - m.spent;
      if (add > room) add = room;
      if (add >= MIN_RT && freeCash() >= add) {
        orders.push({ side: 'buy', mint: m.mint, quote_lamports: add, max_slippage_bps: 10000 });
        buySums.set(m.mint, (buySums.get(m.mint) ?? 0n) + add);
      }
    }
  }

  function considerEntry(
    state: BotState,
    m: MintState,
    orders: OrderInput[],
    committed: Set<string>,
    orderedBuys: Set<string>,
    buySums: Map<string, bigint>,
  ): void {
    if (m.exited || m.tailEntry) return;
    if (m.createdTime === null || m.p0 === null) return;
    if (state.positions.has(m.mint)) return;
    const age = now - m.createdTime;
    const freeCash = (): bigint => {
      let free = state.freeCashLamports();
      for (const o of orders) {
        free -= TX_FEE;
        if (o.side === 'buy') free -= BigInt(o.quote_lamports);
      }
      return free;
    };

    // Quota sleeve: secure the 20-mint guardrail cheaply, early, and only
    // while slots are plentiful.
    if (roundTrips.size < 20 && !m.quotaDone && committed.size <= 2 && age <= 60) {
      const curve = state.curves.get(m.mint);
      if (curve !== undefined && curve.real_quote_reserves >= LAM && m.firstTradeNet !== null && m.firstTradeNet > 0n) {
        const size = QUOTA_PROBE_SOL;
        if (!orderedBuys.has(m.mint) && (buySums.get(m.mint) ?? 0n) + size <= state.maxBuyLamports(m.mint) && freeCash() >= size + TX_FEE) {
          orders.push({ side: 'buy', mint: m.mint, quote_lamports: size, max_slippage_bps: 10000 });
          buySums.set(m.mint, (buySums.get(m.mint) ?? 0n) + size);
          m.quotaDone = true;
          orderedBuys.add(m.mint);
          committed.add(m.mint);
          return;
        }
      }
    }

    // Tail sleeve: ignition entry.
    if (age > IGN_AGE_MAX_S) return;
    if (committed.size >= MAX_POSITIONS) return;
    if (orderedBuys.has(m.mint)) return;
    const p = priceOf(state, m.mint);
    if (p === null || p < IGN_MULT * m.p0) return;
    const { buy: buyVol60, sell: sellVol60, buyers } = flow60(m);
    if (buyVol60 < IGN_VOL60_SOL) return;
    if (sellVol60 > 0n && buyVol60 < BigInt(IGN_BS_RATIO) * sellVol60) return;
    if (buyers.size < IGN_MIN_BUYERS) return;
    let size = TAIL_ENTRY_SOL;
    const cap = state.maxBuyLamports(m.mint) - (buySums.get(m.mint) ?? 0n);
    if (size > cap) size = cap;
    if (size < MIN_RT) return;
    if (freeCash() < size + TX_FEE) return;
    orders.push({ side: 'buy', mint: m.mint, quote_lamports: size, max_slippage_bps: 10000 });
    buySums.set(m.mint, (buySums.get(m.mint) ?? 0n) + size);
    m.tailEntry = true;
    m.tookPartial = false;
    m.deriskHalf = false;
    m.deriskDone = false;
    orderedBuys.add(m.mint);
    committed.add(m.mint);
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      for (const e of batch.events) {
        if (e.block_time !== null && e.block_time > now) now = e.block_time;
      }
      processFills(state, batch);

      const orders: OrderInput[] = [];
      const buySums = new Map<string, bigint>();
      const orderedBuys = new Set<string>();
      const committed = new Set<string>();
      for (const mint of state.positions.keys()) committed.add(mint);
      for (const p of state.pending.values()) {
        if (p.order.side === 'buy') committed.add(p.order.mint);
      }

      // Feed this batch's events into per-mint state, considering entries
      // in event order (the price/flow a mint shows is only ever moved by
      // its own trades).
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const m = mintState(e.mint);
          if (e.block_time !== null) m.createdTime = e.block_time;
          const vt = BigInt(e.virtual_token_reserves);
          if (vt > 0n) m.p0 = Number(BigInt(e.virtual_quote_reserves)) / Number(vt);
        } else if (e.event === 'TradeEvent') {
          const m = mintState(e.mint);
          const bt = e.block_time ?? now;
          const amt = BigInt(e.quote_amount);
          m.flow.push({ t: bt, buy: e.is_buy, amt, user: e.user });
          if (e.is_buy) m.buyVol300 += amt;
          if (m.firstTradeNet === null) m.firstTradeNet = e.is_buy ? amt : -amt;
          pruneFlow(m);
          if (!state.positions.has(e.mint)) {
            considerEntry(state, m, orders, committed, orderedBuys, buySums);
          }
        } else if (e.event === 'CompleteEvent') {
          const m = mints.get(e.mint);
          if (m !== undefined) m.exited = true;
        }
        if (orders.length >= MAX_ORDERS_PER_BATCH) break;
      }

      // Manage every held position every batch: exits are time-based as well
      // as price-based, and a coin that goes quiet after entry must still
      // hit its proof deadline / time de-risk.
      for (const mint of state.positions.keys()) {
        const m = mints.get(mint);
        if (m === undefined) continue;
        managePosition(state, m, orders, buySums);
        if (orders.length >= MAX_ORDERS_PER_BATCH) break;
      }

      return orders.slice(0, MAX_ORDERS_PER_BATCH);
    },
  };
}
