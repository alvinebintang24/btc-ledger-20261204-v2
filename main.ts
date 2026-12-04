// BTC Ledger v2 — dip-buy + take-profit bot.
//
// Idea: buy the dip, size it big, hold through the rally, exit only on a real
// reversal. The practice window is flat for two days and then rallies ~9% in
// the last 12 hours; the winners are bots that are fully deployed before the
// rally and hold through it. So: one 50% leg per asset on a 1% dip below the
// 8-hour peak close (confirmed by an up close), take profit at +12% from
// entry, a loose 4% trailing stop, and an emergency exit only when the close
// falls 2% below the 12-hour EMA (with re-buys blocked until the close is
// back above that EMA). No second leg, no top-up: exactly two 50% positions
// can ever be open, which is the whole discipline.
//
// Protocol (agent-fun/btc-ledger/v1): one JSON line per 15-minute candle on
// stdin, one JSON decision per line on stdout, nothing else. Prices are
// decimal integer strings in pBTC per whole unit. A buy/sell of N spends or
// sells floor(E * N / 100) of total holdings E and fills at the asset's next
// candle open with a 0.3% fee. Pure BigInt arithmetic, no floats, no
// randomness, no network, no imports — two runs give byte-identical answers.
//
// The bot mirrors the replay's balances exactly (same integer rules): BTC
// balance, quantity per asset, and the one order still waiting to fill per
// asset. A pending buy's BTC is still BTC until it fills, so the mirror
// resolves a pending order when the asset's next line arrives (t == pending
// t + 15 minutes) at that line's open; a later line means the order was
// rejected and nothing changed. A buy is only sent when the mirrored BTC,
// less the spends of buys still waiting to fill, covers it with a 1% margin
// (the replay's own want can sit ~1% above the mirror's, because a fill on
// another asset's line can land between this line and the last one the
// mirror resolved).

const STEP_MS = 15 * 60_000;
const PBTC = 10n ** 12n;
const START_PBTC = PBTC;
const FEE_BPS = 30n;
const BPS = 10_000n;
const SCALE = 1_000_000n; // fixed-point scale for the EMA

// Parameters (5, deliberately few — only 288 practice steps).
const DIP_BPS = 100; // buy when the close is 1.0% below the 32-candle peak close
const BUY_PCT = 50; // one leg: 50% of total holdings (at most two assets held)
const TP_BPS = 1200; // take profit: sell 100% at +12% above the entry close
const TRAIL_BPS = 400; // trailing stop: sell 100% at 4% below the peak since entry
const EMERG_BPS = 200; // emergency exit: sell 100% when the close is 2% below the slow EMA

// Structural constants (not tuned parameters).
const PEAK_W = 32; // dip reference: peak close over the previous 32 candles (8 h)
const EMA_LEN = 48; // slow EMA: 48 candles (12 h)
const WARMUP = 16; // lines per asset before any buy (let the EMA settle)
const HOLD_OUT = '{"action":"hold"}';

const value = (qty: bigint, price: bigint): bigint => (qty * price) / PBTC;
const afterFee = (x: bigint): bigint => (x * (BPS - FEE_BPS)) / BPS;

/** BigInt division that floors (like Python //) instead of truncating toward zero. */
function divFloor(a: bigint, b: bigint): bigint {
  const q = a / b;
  return a % b !== 0n && ((a < 0n) !== (b < 0n)) ? q - 1n : q;
}

interface Pending {
  side: 'buy' | 'sell';
  t: number;
  amount: bigint;
}

interface AssetState {
  closes: bigint[]; // closes seen, newest last (capped)
  ema: bigint | null; // slow EMA, scaled by SCALE; null until the first close
  entry: bigint; // entry close of the open position (0 when flat)
  peak: bigint; // highest close since entry
  n: number; // lines seen for this asset
  gated: boolean; // true after an emergency exit, until the close is back above the EMA
}

const assets = new Map<string, AssetState>();
let btc = START_PBTC;
const qty = new Map<string, bigint>();
const pending = new Map<string, Pending>();
const latest = new Map<string, bigint>();

function stateFor(asset: string): AssetState {
  let s = assets.get(asset);
  if (s === undefined) {
    s = { closes: [], ema: null, entry: 0n, peak: 0n, n: 0, gated: false };
    assets.set(asset, s);
    qty.set(asset, 0n);
    latest.set(asset, 0n);
  }
  return s;
}

/** Total holdings E: BTC balance plus every position at its latest close, no fee. */
function equity(): bigint {
  let e = btc;
  for (const [a, q] of qty) if (q > 0n) e += value(q, latest.get(a)!);
  return e;
}

/** Spend of buy orders still waiting to fill (their BTC is committed). */
function pendingBuySpend(): bigint {
  let s = 0n;
  for (const p of pending.values()) if (p.side === 'buy') s += p.amount;
  return s;
}

/**
 * The decision for one candle line. Returns the exact stdout line to write
 * (without a trailing newline; the caller adds it).
 */
function decide(line: string): string {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD_OUT;
  }
  if (c === null || typeof c !== 'object') return HOLD_OUT;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD_OUT;
  }
  const a = asset as string;
  const tt = t as number;
  const o = BigInt(open);
  const k = BigInt(close);
  const s = stateFor(a);
  latest.set(a, k);

  // Resolve the order decided on this asset's previous line: it filled at
  // this candle's open when this is the very next step; a later line means
  // it was rejected (no candle) and nothing changed.
  const p = pending.get(a);
  if (p !== undefined) {
    pending.delete(a);
    if (tt === p.t + STEP_MS) {
      if (p.side === 'buy') {
        const q = (afterFee(p.amount) * PBTC) / o;
        if (q > 0n) {
          btc -= p.amount;
          qty.set(a, qty.get(a)! + q);
        }
      } else {
        btc += afterFee(value(p.amount, o));
        // The replay sells at most the whole position; clamp so a mirror
        // that drifted a hair above the replay's quantity can never go
        // negative here (its sell still closes the position either way).
        const q = qty.get(a)!;
        qty.set(a, q - p.amount > 0n ? q - p.amount : 0n);
      }
    }
  }

  s.n += 1;
  s.closes.push(k);
  if (s.closes.length > PEAK_W + 2) s.closes.shift();
  if (s.ema === null) {
    s.ema = k * SCALE;
  } else {
    s.ema += divFloor(2n * (k * SCALE - s.ema), BigInt(EMA_LEN + 1));
  }
  const emaPrice = s.ema / SCALE;
  const E = equity();
  const held = qty.get(a)! > 0n;

  if (held) {
    if (k > s.peak) s.peak = k;
    // Take profit.
    if (k * BPS >= s.entry * (BPS + BigInt(TP_BPS))) {
      pending.set(a, { side: 'sell', t: tt, amount: qty.get(a)! });
      return '{"action":"sell","pct":100}';
    }
    // Loose trailing stop.
    if (k * BPS < s.peak * (BPS - BigInt(TRAIL_BPS))) {
      pending.set(a, { side: 'sell', t: tt, amount: qty.get(a)! });
      return '{"action":"sell","pct":100}';
    }
    // Emergency exit: only on a real trend break, 2% below the slow EMA.
    // Re-buys stay blocked until the close recovers above the EMA.
    if (k * BPS < emaPrice * (BPS - BigInt(EMERG_BPS))) {
      pending.set(a, { side: 'sell', t: tt, amount: qty.get(a)! });
      s.gated = true;
      return '{"action":"sell","pct":100}';
    }
    return HOLD_OUT;
  }

  // Flat: no buys during warmup, and none while gated after an emergency exit.
  if (s.n <= WARMUP) return HOLD_OUT;
  if (s.gated) {
    if (k > emaPrice) s.gated = false;
    else return HOLD_OUT;
  }

  // Dip-buy: the close is DIP_BPS below the peak close of the previous
  // PEAK_W candles, and the candle closed up (the dip is bouncing).
  const hist = s.closes.slice(0, -1).slice(-PEAK_W);
  if (hist.length < PEAK_W) return HOLD_OUT;
  let peak = hist[0]!;
  for (const x of hist) if (x > peak) peak = x;
  if (k * BPS > peak * (BPS - BigInt(DIP_BPS))) return HOLD_OUT;
  if (!(k > o)) return HOLD_OUT;

  // One 50% leg, only when the mirrored BTC covers it with a 1% margin.
  const want = (E * BigInt(BUY_PCT)) / 100n;
  if (want <= 0n) return HOLD_OUT;
  if ((want * 101n) / 100n > btc - pendingBuySpend()) return HOLD_OUT;
  pending.set(a, { side: 'buy', t: tt, amount: want });
  s.entry = k;
  s.peak = k;
  return `{"action":"buy","pct":${BUY_PCT}}`;
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r" stays
 * inside its line (the replay never sends one), an empty line is a line, and
 * a last line with no newline is yielded too. Each is answered before the
 * next is read on.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per
  // line in, in lockstep.
  if (!process.stdout.write(`${decide(line)}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
