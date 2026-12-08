// Multi-window backtest, risk metrics and per-coin screening for the
// pump.fun paper bot. Runs the dev-window replay under several failure-key
// and fee scenarios so a single lucky (or unlucky) draw cannot flatter the
// headline number, then summarises risk and concentration from the trips
// and per-mint PnL of the baseline run.
//
//   node tools/analysis.ts <kit dir> ['{"stakeSol":0.3}']
//
// Every figure is printed one per line with its unit (SOL or %).

import { createStrategy, DEFAULT_PARAMS, type Params } from '../strategy.ts';
import {
  loadDataset,
  makeHello,
  phaseSeed,
  simulate,
  type Dataset,
  type SimResult,
} from './sim.ts';

const LAMPORTS_PER_SOL = 1e9;
const FAIL_KEYS: bigint[] = [11n, 22n, 33n, 44n];
const FEE_MULTIPLIERS: bigint[] = [1n, 2n];

/** Lamports to SOL with a fixed number of decimals. */
function toSol(x: bigint, digits = 4): string {
  return (Number(x) / LAMPORTS_PER_SOL).toFixed(digits);
}

/** Fraction as a percentage string. */
function toPct(x: number, digits = 1): string {
  return (x * 100).toFixed(digits) + '%';
}

export interface WindowRow {
  failKey: bigint;
  feeMultiplier: bigint;
  netPnlSol: number;
  fills: number;
  maxDrawdown: number;
}

export interface MultiWindowSummary {
  rows: WindowRow[];
  meanNetPnlSol: number;
  worstNetPnlSol: number;
  bestNetPnlSol: number;
  meanFills: number;
  worstDrawdown: number;
}

/**
 * Replay the same strategy under every combination of failKey and
 * feeMultiplier, then summarise the spread of outcomes.
 */
export function multiWindow(
  ds: Dataset,
  hello: ReturnType<typeof makeHello>,
  params: Params,
): MultiWindowSummary {
  const rows: WindowRow[] = [];
  for (const failKey of FAIL_KEYS) {
    for (const feeMultiplier of FEE_MULTIPLIERS) {
      const r = simulate(ds, hello, createStrategy(params), { failKey, feeMultiplier });
      rows.push({
        failKey,
        feeMultiplier,
        netPnlSol: Number(r.netPnl) / LAMPORTS_PER_SOL,
        fills: r.fills,
        maxDrawdown: r.maxDrawdown,
      });
    }
  }
  const pnls = rows.map((r) => r.netPnlSol);
  return {
    rows,
    meanNetPnlSol: pnls.reduce((a, b) => a + b, 0) / pnls.length,
    worstNetPnlSol: Math.min(...pnls),
    bestNetPnlSol: Math.max(...pnls),
    meanFills: rows.reduce((a, r) => a + r.fills, 0) / rows.length,
    worstDrawdown: Math.max(...rows.map((r) => r.maxDrawdown)),
  };
}

export interface RiskMetrics {
  winRate: number;
  profitFactor: number;
  payoffRatio: number;
  expectancySol: number;
  maxWinStreak: number;
  maxLossStreak: number;
  maxWinSol: number;
  maxLossSol: number;
  trades: number;
}

/** Longest run of consecutive trips with the given sign of pnl. */
function longestRun(trips: SimResult['trips'], positive: boolean): number {
  let best = 0;
  let cur = 0;
  for (const t of trips) {
    const hit = positive ? t.pnl > 0n : t.pnl < 0n;
    cur = hit ? cur + 1 : 0;
    if (cur > best) best = cur;
  }
  return best;
}

/** Win rate, payoff, expectancy, streaks and extremes from one run's trips. */
export function riskMetrics(result: SimResult): RiskMetrics {
  const trips = result.trips;
  const wins = trips.filter((t) => t.pnl > 0n);
  const losses = trips.filter((t) => t.pnl < 0n);
  const grossWin = wins.reduce((a, t) => a + t.pnl, 0n);
  const grossLoss = losses.reduce((a, t) => a + t.pnl, 0n); // negative or zero
  const winRate = trips.length === 0 ? 0 : wins.length / trips.length;
  const avgWin = wins.length === 0 ? 0 : Number(grossWin) / wins.length / LAMPORTS_PER_SOL;
  const avgLoss = losses.length === 0 ? 0 : Math.abs(Number(grossLoss)) / losses.length / LAMPORTS_PER_SOL;
  return {
    winRate,
    profitFactor: grossLoss === 0n ? (grossWin > 0n ? Number.POSITIVE_INFINITY : 0) : Number(grossWin) / Math.abs(Number(grossLoss)),
    payoffRatio: avgLoss === 0 ? 0 : avgWin / avgLoss,
    expectancySol: trips.length === 0 ? 0 : Number(result.netPnl) / trips.length / LAMPORTS_PER_SOL,
    maxWinStreak: longestRun(trips, true),
    maxLossStreak: longestRun(trips, false),
    maxWinSol: wins.length === 0 ? 0 : Number(wins.reduce((a, t) => (t.pnl > a ? t.pnl : a), wins[0].pnl)) / LAMPORTS_PER_SOL,
    maxLossSol: losses.length === 0 ? 0 : Number(losses.reduce((a, t) => (t.pnl < a ? t.pnl : a), losses[0].pnl)) / LAMPORTS_PER_SOL,
    trades: trips.length,
  };
}

export interface CoinScreening {
  winningCoins: number;
  losingCoins: number;
  topWinners: { mint: string; pnlSol: number }[];
  worstLosers: { mint: string; pnlSol: number }[];
  top1Concentration: number;
}

/** Per-mint winners/losers, the top and bottom coins, and Top-1 concentration. */
export function coinScreening(result: SimResult): CoinScreening {
  const rows = [...result.perMint.entries()]
    .map(([mint, pnl]) => ({ mint: mint.slice(0, 8), pnlSol: Number(pnl) / LAMPORTS_PER_SOL }))
    .sort((a, b) => b.pnlSol - a.pnlSol);
  const totalSol = Number(result.netPnl) / LAMPORTS_PER_SOL;
  return {
    winningCoins: rows.filter((r) => r.pnlSol > 0).length,
    losingCoins: rows.filter((r) => r.pnlSol < 0).length,
    topWinners: rows.slice(0, 5),
    worstLosers: rows.slice(-3).reverse(),
    top1Concentration: totalSol === 0 || rows.length === 0 ? 0 : rows[0].pnlSol / totalSol,
  };
}

function printReport(summary: MultiWindowSummary, risk: RiskMetrics, screen: CoinScreening): void {
  console.log('--- multi-window backtest ---');
  for (const r of summary.rows) {
    console.log(
      `failKey ${r.failKey} fee ${r.feeMultiplier}x: net ${r.netPnlSol.toFixed(4)} SOL  fills ${r.fills}  maxDrawdown ${toPct(r.maxDrawdown)}`,
    );
  }
  console.log(`mean net PnL: ${summary.meanNetPnlSol.toFixed(4)} SOL`);
  console.log(`worst net PnL: ${summary.worstNetPnlSol.toFixed(4)} SOL`);
  console.log(`best net PnL: ${summary.bestNetPnlSol.toFixed(4)} SOL`);
  console.log(`mean fills: ${summary.meanFills.toFixed(1)}`);
  console.log(`worst max drawdown: ${toPct(summary.worstDrawdown)}`);
  console.log('--- risk metrics (baseline run) ---');
  console.log(`trades: ${risk.trades}`);
  console.log(`win rate: ${toPct(risk.winRate)}`);
  console.log(`profit factor: ${Number.isFinite(risk.profitFactor) ? risk.profitFactor.toFixed(2) : 'inf'}`);
  console.log(`payoff ratio: ${risk.payoffRatio.toFixed(2)}`);
  console.log(`expectancy: ${risk.expectancySol.toFixed(4)} SOL/trade`);
  console.log(`max win streak: ${risk.maxWinStreak} trades`);
  console.log(`max loss streak: ${risk.maxLossStreak} trades`);
  console.log(`max single win: ${risk.maxWinSol.toFixed(4)} SOL`);
  console.log(`max single loss: ${risk.maxLossSol.toFixed(4)} SOL`);
  console.log('--- coin screening (baseline run) ---');
  console.log(`winning coins: ${screen.winningCoins}`);
  console.log(`losing coins: ${screen.losingCoins}`);
  for (const w of screen.topWinners) {
    console.log(`top winner ${w.mint}: ${w.pnlSol.toFixed(4)} SOL`);
  }
  for (const l of screen.worstLosers) {
    console.log(`worst loser ${l.mint}: ${l.pnlSol.toFixed(4)} SOL`);
  }
  console.log(`top-1 concentration: ${toPct(screen.top1Concentration)}`);
}

function main(): void {
  const kit = process.argv[2];
  if (kit === undefined) {
    console.error('usage: node tools/analysis.ts <kit dir> [params json]');
    process.exit(2);
  }
  let overrides: Partial<Params> = {};
  const raw = process.argv[3];
  if (raw !== undefined && raw.startsWith('{')) {
    try {
      overrides = JSON.parse(raw) as Partial<Params>;
    } catch {
      console.error('usage: node tools/analysis.ts <kit dir> [params json]');
      process.exit(2);
    }
  }
  const ds = loadDataset(kit);
  const hello = makeHello(phaseSeed('pilot-pumpfun-replay', 'dev', ds.sha256));
  const params = { ...DEFAULT_PARAMS, ...overrides };
  const summary = multiWindow(ds, hello, params);
  const baseline = simulate(ds, hello, createStrategy(params));
  printReport(summary, riskMetrics(baseline), coinScreening(baseline));
}

main();
