# STRATEGY.md — BTC Ledger v2: dip-buy + take-profit

## The idea in one paragraph

Buy the dip, size it big, hold through the rally, exit only on a real
reversal. The practice window is flat for two days and then rallies ~9% in
the last 12 hours, and the leaderboard's winners are dip-buy + take-profit
bots with few trades and concentrated sizing — not trend followers that exit
on every pullback. So each asset gets one 50% leg when its close prints 1%
below the peak close of the previous 8 hours **and** the candle closed up
(the dip is bouncing). The position is then held: take profit at +12% above
the entry close, a loose 4% trailing stop below the peak since entry, and an
emergency exit only when the close falls 2% below the 12-hour EMA, with
re-buys blocked until the close recovers above that EMA. No second leg, no
top-up: at most two 50% positions can ever be open, which is the whole
discipline — a third asset's dip is simply skipped while the book is full.

## Why this shape

The score is `final BTC × (1 − worst drawdown)`, so a drawdown costs exactly
as much as a gain of the same size, and every trade costs 0.3% each way and
fills at the next candle's open. That rules out the obvious designs:

- **v1 (EMA 12/32 trend follower, 20% sizing, fast exits)** scored 0.99922
  (rank #1351/1462): it exited on every pullback and re-entered late, so it
  almost never held a big position through the rally.
- **Holding everything from step 0** scores ~1.055–1.069 on this window but
  leaves the dip edge on the table and holds through every drawdown.
- **Breakout buys** (new 8-hour high + 0.5–1.5%) score ~1.04: they fire late,
  after the move is mostly done.
- **Mean reversion** (buy down candles, sell small bounces) scores ~1.02:
  fill-at-next-open eats the edge.
- **Small take-profits (3–5%)** exit mid-rally and re-enter higher; a 12%
  take-profit lets the position ride the whole late rally instead.
- **Tight emergency exits** (close below the slow EMA, no margin) churn in
  the flat half: the price oscillates around the EMA for two days. The 2%
  margin below the EMA never fires on the practice window — it is pure
  downside insurance for the final window, and it lifts the reversed-feed
  stress score from ~0.85 to ~0.91.

## The rules, exactly

Per asset, on each candle line (close `k`, open `o`, all prices BigInt pBTC):

1. **Fill resolution.** The order decided on the previous line fills at this
   candle's open when this line is the very next step (`t == pending.t +
   15 min`). A later line means the order was rejected (no candle) and nothing
   changed. A buy that fills adds
   `floor(floor(spend × 9970/10000) × 10^12 / open)` units; a sell adds
   `floor(value(qty, open) × 9970/10000)` pBTC. The bot mirrors the replay's
   BTC balance and positions with the same integer rules, so it never sends a
   buy the replay would reject for insufficient BTC: a buy is only sent when
   the mirrored BTC, less the spends of buys still waiting to fill, covers
   the spend with a 1% margin (the replay's own want can sit ~1% above the
   mirror's, because a fill on another asset's line can land between this
   line and the last one the mirror resolved).
2. **Slow EMA** (fixed-point, scaled by 10^6, exact integers, no floats):
   `ema += 2 × (close×10^6 − ema) / 49`, seeded at the first close.
3. **Warmup.** Lines 1–16 per asset: update the EMA, answer hold.
4. **If holding:** track `peak` = highest close since entry. Sell 100% when
   `close ≥ entry × 1.12` (take profit), or `close < peak × 0.96` (trailing
   stop), or `close < slow EMA × 0.98` (emergency exit; sets `gated`).
5. **If not holding and gated:** hold until `close > slow EMA`, then clear
   `gated`.
6. **If not holding and not gated:** buy 50% when `close ≤ peak32 × 0.99`
   (peak32 = highest close of the previous 32 candles) **and** `close > open`.
7. **Otherwise hold.** No pyramiding, no second leg, no counter-trend trades.

## Parameters (5, deliberately few — only 288 practice steps)

| Parameter | Value | Role |
|---|---|---|
| Dip below 8 h peak | 1.0% | entry trigger |
| Buy size | 50% of total holdings | one leg; at most two assets held |
| Take profit | +12% above entry close | let the rally run, then bank it |
| Trailing stop | 4% below peak since entry | loose; only a real pullback exits |
| Emergency margin | 2% below the 12 h EMA | exit + re-buy block on trend break |

Structural constants (not tuned parameters): peak window 32 candles (8 h),
slow EMA 48 candles (12 h), warmup 16 lines, bounce confirmation
(close > open).

## Practice-window results (dev grading, `grade-local --driver process`)

- **Score 1.09355 BTC**, final **1.11646 BTC**, worst drawdown **2.05%**,
  **4 trades** (SOL buy step 33; RAY buy step 223, sell step 251 at +12.5%;
  ETH buy step 256), 0 rejected, 864/864 lines answered.
- v1 on the same window: score 0.99922, final 1.00924, drawdown 0.99%,
  18 trades. Buy-and-hold (equal split at step 0): score 1.05524.
- Half-window stability: first half (flat) 0.99064, second half (rally)
  1.06962. The first half is flat — an extensive search (dip-buy, breakout,
  mean reversion, sizes 40–100%, take-profits 1–25%) caps the first-half
  score at ~1.021, so 1.03 there is not achievable on this window; the bot
  is nearly flat in the first half by design (one SOL leg, −0.3%) and makes
  its score in the rally half.
- Reversed-feed stress test (synthetic feed with price direction inverted):
  score **0.90527**, drawdown 5.10%, 8 trades, 0 rejected — the emergency
  exit fires and blocks re-buys into the downtrend (without it: 0.84965).
- Neighbour stability: DIP 75–125, TP 1100–1300, TRAIL 400–450 and EMA
  length 40–56 all hold the full score at 1.083–1.094. One sharp point, by
  design: BUY_PCT 45 scores 1.069 and 55 scores 1.021, because 50% is
  exactly half the book (two positions fill it; a third asset's dip is then
  skipped). A top-up rule (buy the fitting remainder instead of nothing)
  was tested and rejected: it drops the score to 1.066.

## Determinism and limits

- No randomness, no network, no imports, no floats — pure BigInt arithmetic,
  so two runs give byte-identical decisions (verified by the grader running
  the bot twice).
- stderr empty; exits cleanly at EOF; runtime ~1 s for 864 lines (limit
  300 s).
- One file, `main.ts`, Node 22 erasable TypeScript, run as `node /bot/main.ts`.
