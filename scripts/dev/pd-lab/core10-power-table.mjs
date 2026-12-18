#!/usr/bin/env node
// PD-Lab CORE-10 §7.3 power-planning table generator (SPEC-PD-LAB-CORE-10-v0.2
// §7.3 / §230). Deterministic offline artifact: runs the committed
// powerPlanningTable engine (seed 20261218, 10,000 simulations per scenario)
// over EXPLICIT-ASSUMPTION scenarios and writes the Markdown + JSON table the
// acceptance report references. Every scenario is an assumption, not a
// measurement — the header says so, and the JSON carries the exact inputs.
//
// Usage: node scripts/dev/pd-lab/core10-power-table.mjs [--out <file>]
// Default output: docs/reports/PD_LAB_CORE10_POWER_TABLE.md (next to the
// acceptance report). The companion JSON (same stem, .json) carries the
// machine-readable table for recomputation.

import fs from 'node:fs';
import path from 'node:path';
import { STUDY_STATISTICS_VERSION, POWER_PLANNING_SEED, POWER_SIMULATION_REPLICATES, powerPlanningTable } from './study-statistics.mjs';

const ALPHA_STAR = 0.05 / 7; // family α=0.05 over seven items (SPEC §214)
const N_GRID = [10, 20, 30, 50, 80, 120, 150, 200, 300, 500];

// Explicit-assumption scenarios. Names state the assumption in words; none
// of these numbers is measured — they are planning inputs the Owner can
// replace before any real run.
const X_SCENARIOS = [
  { name: 'X: 75% definite-win', scenario: { definiteWinRate: 0.75 } },
  { name: 'X: 70% definite-win', scenario: { definiteWinRate: 0.70 } },
  { name: 'X: 65% definite-win', scenario: { definiteWinRate: 0.65 } },
  { name: 'X: 60% definite-win', scenario: { definiteWinRate: 0.60 } },
];
const YQ_SCENARIOS = [
  { name: 'Y/Q: candidate 35% / reference 15% / same 40% / unknown 10%',
    scenario: { pCandidateWin: 0.35, pReferenceWin: 0.15, pSame: 0.40, pUnknown: 0.10 } },
  { name: 'Y/Q: candidate 30% / reference 20% / same 40% / unknown 10%',
    scenario: { pCandidateWin: 0.30, pReferenceWin: 0.20, pSame: 0.40, pUnknown: 0.10 } },
  { name: 'Y/Q: candidate 25% / reference 25% / same 40% / unknown 10% (null)',
    scenario: { pCandidateWin: 0.25, pReferenceWin: 0.25, pSame: 0.40, pUnknown: 0.10 } },
];

function main() {
  const outIdx = process.argv.indexOf('--out');
  const outPath = outIdx >= 0 ? process.argv[outIdx + 1] : path.join('docs', 'reports', 'PD_LAB_CORE10_POWER_TABLE.md');
  const rows = [];
  const json = {
    engine: STUDY_STATISTICS_VERSION,
    seed: POWER_PLANNING_SEED,
    simulationReplicates: POWER_SIMULATION_REPLICATES,
    alphaStar: ALPHA_STAR,
    nGrid: N_GRID,
    assumptionPolicy: 'INDEPENDENT_SIDES_EXPLICIT_ASSUMPTION — every scenario below is a PLANNING ASSUMPTION, not a measurement; correlation is not modeled and any real-run analysis must re-derive from actual data',
    xBinomial: [],
    yqPaired: [],
  };
  for (const { name, scenario } of X_SCENARIOS) {
    const table = powerPlanningTable({ studyShape: 'X_BINOMIAL', scenario, alpha: ALPHA_STAR, nGrid: N_GRID });
    json.xBinomial.push({ name, scenario, rows: table.rows });
    rows.push({ shape: 'X', name, table });
  }
  for (const { name, scenario } of YQ_SCENARIOS) {
    const table = powerPlanningTable({ studyShape: 'YQ_PAIRED', scenario, alpha: ALPHA_STAR, nGrid: N_GRID });
    json.yqPaired.push({ name, scenario, rows: table.rows });
    rows.push({ shape: 'YQ', name, table });
  }
  const lines = [];
  lines.push('# PD-Lab CORE-10 §7.3 Power-Planning Table (offline planning artifact)');
  lines.push('');
  lines.push(`- Engine: \`${STUDY_STATISTICS_VERSION}\`; seed ${POWER_PLANNING_SEED}; ${POWER_SIMULATION_REPLICATES.toLocaleString('en-US')} simulations per scenario.`);
  lines.push(`- Family α=0.05 over seven items → α* = 0.05/7 ≈ ${ALPHA_STAR.toPrecision(4)} (SPEC §214). Direction split α*/2.`);
  lines.push(`- n grid: ${N_GRID.join(', ')} independent groups.`);
  lines.push('- **Every scenario is an explicit planning assumption, not a measurement.** Sides are drawn independently per the engine\'s `INDEPENDENT_SIDES_EXPLICIT_ASSUMPTION` model; cross-arm correlation is NOT modeled. Single-item power is not joint power (§7.3: 同时模拟失访、A/A 噪声、护栏和预算 before any real run).');
  lines.push('- Machine-readable companion: `PD_LAB_CORE10_POWER_TABLE.json` (same directory) with the exact scenario inputs for recomputation.');
  lines.push('');
  for (const { shape, name, table } of rows) {
    lines.push(`## ${shape} — ${name}`);
    lines.push('');
    lines.push(shape === 'X'
      ? `Scenario input: definiteWinRate = ${table.scenario.definiteWinRate} (wins incl. tie/missing losses). Power = Pr[Bin(n,p) ≥ k(n,α*)], exact binomial.`
      : `Scenario input: ${JSON.stringify(table.scenario)} (per-group four-cell + unknown distribution). Power via ${POWER_SIMULATION_REPLICATES.toLocaleString('en-US')}-run worst-case simulation of §7.2.`);
    lines.push('');
    lines.push('| n | k(n, α*) | power | >=80% power? |');
    lines.push('|---:|---:|---:|---|');
    for (const row of table.rows) {
      lines.push(`| ${row.n} | ${row.threshold ?? 'unreachable'} | ${(row.power * 100).toFixed(1)}% | ${row.power >= 0.8 ? 'YES' : 'no'} |`);
    }
    lines.push('');
  }
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${lines.join('\n')}\n`);
  fs.writeFileSync(outPath.replace(/\.md$/, '.json'), `${JSON.stringify(json, null, 2)}\n`);
  process.stdout.write(`wrote ${outPath} + ${outPath.replace(/\.md$/, '.json')}\n`);
}

main();
