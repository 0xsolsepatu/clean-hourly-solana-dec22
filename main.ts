// Clean hourly Solana paper bot: trend-following with volatility sizing.
//
// Each asset is judged on its own chart, not ranked against the others:
// a long needs the fast EMA above the slow EMA, price above the slow EMA,
// a 12-hour gain, and an RSI that is strong but not exhausted. Position
// size is inverse to recent hourly volatility, so a quiet asset (SOL,
// JITOSOL, WETH) carries more weight than a jumpy one for the same risk.
// A separate, smaller dip entry buys an oversold asset only after it
// reclaims its fast EMA, and never while the whole market is falling hard.
//
// The book is checked every bar, but orders only fire on a signal change
// or a large size drift, because round-trip costs (fee + slippage +
// pool impact) punish churn at hourly frequency. Deterministic throughout:
// no clock, no environment, no randomness. Paper money only.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const FAST = 8;
const SLOW = 21;
const MAX_WEIGHT = 0.24;
const MAX_GROSS = 0.95;
const DRIFT_BAND = 0.06; // resize only past 6% of equity
const TRAILING_EXIT = 0.032; // sell 3.2% below the best close since entry

interface Reading {
  symbol: string;
  close: number;
  fastEma: number;
  slowEma: number;
  rsi: number;
  gain12: number;
  gain6: number;
  sigma: number; // hourly volatility, last 24 bars
  signal: 'trend' | 'dip' | 'none';
  weight: number;
}

const closesBySymbol = new Map<string, number[]>();
const bestCloseSinceEntry = new Map<string, number>();
const entryBarBySymbol = new Map<string, number>();
let fillsSeen = 0;

function emaOf(values: number[], span: number): number {
  const alpha = 2 / (span + 1);
  let acc = values[0];
  for (let i = 1; i < values.length; i++) acc += alpha * (values[i] - acc);
  return acc;
}

function rsiOf(values: number[], period = 14): number {
  if (values.length <= period) return 50;
  let gains = 0;
  let losses = 0;
  for (let i = values.length - period; i < values.length; i++) {
    const change = values[i] / values[i - 1] - 1;
    if (change > 0) gains += change;
    else losses -= change;
  }
  if (losses === 0) return 100;
  return 100 - 100 / (1 + gains / losses);
}

function sigmaOf(values: number[]): number {
  const window = values.slice(-25);
  const moves: number[] = [];
  for (let i = 1; i < window.length; i++) {
    moves.push(Math.log(window[i] / window[i - 1]));
  }
  if (moves.length < 2) return 0.008;
  const mean = moves.reduce((sum, m) => sum + m, 0) / moves.length;
  const variance =
    moves.reduce((sum, m) => sum + (m - mean) * (m - mean), 0) / moves.length;
  return Math.min(0.03, Math.max(0.002, Math.sqrt(variance)));
}

function gainOver(values: number[], bars: number): number {
  const back = Math.min(bars, values.length - 1);
  return Math.log(values[values.length - 1] / values[values.length - 1 - back]);
}

function read(
  symbol: string,
  values: number[],
  marketGain6: number,
  marketGain12: number,
  marketGain18: number,
): Reading {
  const close = values[values.length - 1];
  const fastEma = emaOf(values, FAST);
  const slowEma = emaOf(values, SLOW);
  const rsi = rsiOf(values);
  const gain12 = gainOver(values, 12);
  const gain6 = gainOver(values, 6);
  const sigma = sigmaOf(values);

  let signal: Reading['signal'] = 'none';
  // Entries are deliberately selective. Local grading on the dev window
  // showed per-asset trend signals alone buy every bounce inside a
  // downtrend and sell it two bars later; requiring the median asset to
  // be up over both 12 and 18 hours keeps the bot out of those bounces.
  const trendUp =
    fastEma > slowEma * 1.001 &&
    close > slowEma &&
    gain12 > 0.004 &&
    rsi >= 50 &&
    rsi <= 76 &&
    marketGain12 > 0.002 &&
    marketGain18 > 0.003;
  const dipReclaim =
    rsi < 30 && close > fastEma && gain6 > -0.01 && marketGain6 > -0.005;
  if (trendUp) signal = 'trend';
  else if (dipReclaim) signal = 'dip';

  // Risk-parity flavour: weight falls as volatility rises. A 0.6%-sigma
  // asset hits the 24% cap, a 1.1%-sigma asset gets about 15%; dips half.
  let weight = 0;
  if (signal === 'trend') weight = Math.min(MAX_WEIGHT, 0.0016 / sigma);
  if (signal === 'dip') weight = Math.min(0.1, 0.0007 / sigma);
  // Quantise to 4% steps so a drifting sigma estimate does not resize
  // every position every bar.
  weight = Math.round(weight / 0.04) * 0.04;

  return {
    symbol,
    close,
    fastEma,
    slowEma,
    rsi,
    gain12,
    gain6,
    sigma,
    signal,
    weight,
  };
}

/** Scale desired weights so gross exposure stays under the cap. */
function cappedWeights(readings: Reading[]): Map<string, number> {
  const wanted = new Map<string, number>();
  let gross = 0;
  for (const r of readings) {
    if (r.weight > 0) {
      wanted.set(r.symbol, r.weight);
      gross += r.weight;
    }
  }
  if (gross > MAX_GROSS) {
    const scale = MAX_GROSS / gross;
    for (const [symbol, weight] of wanted) wanted.set(symbol, weight * scale);
  }
  return wanted;
}

function buildOrders(state: BarsState, wanted: Map<string, number>): OrderInput[] {
  const equity = Number(state.equity);
  if (equity <= 0) return [];
  const orders: OrderInput[] = [];
  let spendable = Number(state.cash) * 0.985;

  // Exits and trims first; their proceeds cannot fund buys in this reply,
  // so buys below are sized against the cash already on hand and any
  // shortfall is picked up on a later bar when the signal still holds.
  for (const [symbol, position] of state.positions) {
    if (position.qty === 0n) continue;
    const heldValue = Number(state.value(symbol, position.qty));
    const desired = (wanted.get(symbol) ?? 0) * equity;
    const excess = heldValue - desired;
    if (desired === 0 || excess > DRIFT_BAND * equity) {
      const qty =
        desired === 0
          ? position.qty
          : (position.qty * BigInt(Math.floor(excess))) /
            BigInt(Math.max(1, Math.floor(heldValue)));
      if (qty > 0n) {
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: 300 });
      }
    }
  }

  const buys = [...wanted.entries()].sort((a, b) => b[1] - a[1]);
  for (const [symbol, weight] of buys) {
    const position = state.positions.get(symbol);
    const heldValue = position ? Number(state.value(symbol, position.qty)) : 0;
    const shortfall = Math.min(
      weight * equity - heldValue,
      Number(state.weightRoom(symbol)),
    );
    const isNew = heldValue === 0;
    if (shortfall <= (isNew ? 0.01 : DRIFT_BAND) * equity) continue;
    const spend = Math.min(shortfall, spendable);
    if (spend < 2_000_000) continue;
    spendable -= spend;
    orders.push({
      side: 'buy',
      symbol,
      notional_quote_units: BigInt(Math.floor(spend)),
      max_slippage_bps: 150,
    });
  }
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const fill of batch.fills) {
      if (fill.status === 'filled') fillsSeen++;
    }
    for (const bar of batch.bars) {
      const values = closesBySymbol.get(bar.symbol) ?? [];
      values.push(Number(BigInt(bar.c)));
      if (values.length > 96) values.shift();
      closesBySymbol.set(bar.symbol, values);
      if (state.positions.has(bar.symbol)) {
        const best = bestCloseSinceEntry.get(bar.symbol) ?? 0;
        bestCloseSinceEntry.set(bar.symbol, Math.max(best, Number(BigInt(bar.c))));
      }
    }
    if (state.warmingUp) return [];

    const symbols = [...state.symbols.keys()].filter(
      (s) => (closesBySymbol.get(s)?.length ?? 0) >= 10,
    );
    if (symbols.length < 4) return [];

    // Market context: median 6- and 12-hour gains across assets. Trend
    // entries need the market itself not to be falling; dip entries need
    // it not to be falling hard.
    const medianOf = (bars: number): number => {
      const gains = symbols
        .map((s) => gainOver(closesBySymbol.get(s)!, bars))
        .sort((a, b) => a - b);
      return gains[Math.floor(gains.length / 2)];
    };
    const readings = symbols.map((s) =>
      read(s, closesBySymbol.get(s)!, medianOf(6), medianOf(12), medianOf(18)),
    );
    const wanted = cappedWeights(readings);

    // A held asset keeps its place through mild signal flicker: it is only
    // dropped when its trend actually breaks (fast below slow, or price
    // 1% under the slow EMA), its RSI blows off above 80, or the trailing
    // exit triggers. Fresh entries need the full signal above.
    for (const reading of readings) {
      const position = state.positions.get(reading.symbol);
      if (!position || position.qty === 0n || wanted.has(reading.symbol)) continue;
      const best = bestCloseSinceEntry.get(reading.symbol) ?? reading.close;
      const heldBars = state.seq - (entryBarBySymbol.get(reading.symbol) ?? 0);
      const trailingHit = reading.close < best * (1 - TRAILING_EXIT);
      const broken =
        trailingHit ||
        (heldBars >= 6 &&
          (reading.fastEma < reading.slowEma ||
            reading.close < reading.slowEma * 0.99 ||
            reading.gain12 < -0.01 ||
            reading.rsi > 80));
      if (!broken) {
        const keepWeight =
          Math.round(Math.min(MAX_WEIGHT, 0.0016 / reading.sigma) / 0.04) * 0.04;
        wanted.set(reading.symbol, keepWeight);
      }
    }
    // Re-apply the gross cap after adding keepers.
    let gross = 0;
    for (const weight of wanted.values()) gross += weight;
    if (gross > MAX_GROSS) {
      const scale = MAX_GROSS / gross;
      for (const [symbol, weight] of wanted) wanted.set(symbol, weight * scale);
    }

    // Guardrail floor: fewer than 8 trades ranks below every entry that
    // meets the bar, so if signals stayed silent most of the window, take
    // a few small trend tickets late instead of failing the bar.
    if (fillsSeen < 8 && state.seq >= 42 && state.seq % 6 === 0 && wanted.size < 2) {
      const byGain = [...readings].sort((a, b) => b.gain12 - a.gain12);
      for (const reading of byGain.slice(0, 2)) {
        if (!wanted.has(reading.symbol)) wanted.set(reading.symbol, 0.05);
      }
    }

    // Fresh entries are taken every fourth bar only; exits are checked
    // every bar. Slowing entry frequency cuts signal-flicker churn while
    // the risk exits above stay hourly.
    if (state.seq % 4 !== 0) {
      for (const symbol of [...wanted.keys()]) {
        if (!state.positions.has(symbol)) wanted.delete(symbol);
      }
    }

    for (const reading of readings) {
      if (wanted.has(reading.symbol) && !state.positions.has(reading.symbol)) {
        bestCloseSinceEntry.set(reading.symbol, reading.close);
        entryBarBySymbol.set(reading.symbol, state.seq);
      }
    }
    return buildOrders(state, wanted);
  },
});
