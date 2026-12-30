// OPT-002 guard: satellite bundles must not contain the LLM SDK graph.
//
// governance-audit.js and rulehost-evidence.js are small read-side artifacts;
// they never call an LLM at runtime. Before OPT-002 they each carried ~2.7 MB
// of pi-ai / pi-agent-core / undici / @google/genai / anthropic / openai
// pulled in transitively through VALUE imports of the
// `@principles/core/runtime` barrel. This guard turns reintroducing that
// propagation (e.g. a future `import { X } from '@principles/core/runtime'`
// on a satellite path) from an engineering-discipline problem into a build
// failure.
//
// PRI-919 adds the second budget leg: a per-satellite SIZE ceiling on the
// same esbuild metafile (outputs[].bytes). Both legs share this file as the
// single SSoT (satellite roster + forbidden packages + size budgets), so a
// new satellite without a budget fails loud instead of going unmeasured.
//
// Wired into packages/openclaw-plugin/esbuild.config.js on every official
// bundle build (dev + production), fed the live esbuild metafile — and thus
// reached from `npm run check-satellite-bundle-deps` and the tail of
// `npm run verify:merge` (OPT-003). Also usable as a CLI over a persisted
// metafile JSON for tests and forensics:
//   node scripts/build/check-satellite-purity.mjs --metafile <file.json> [--production]

import { readFileSync } from 'node:fs';
import { argv } from 'node:process';

/** Satellite bundle outputs, by filename suffix (metafile keys are paths). */
export const SATELLITE_OUTPUT_SUFFIXES = [
  'governance-audit.js',
  'rulehost-evidence.js',
];

/**
 * Size budget per satellite, per build mode (esbuild metafile
 * outputs[].bytes — verified byte-identical to the written file in both
 * modes). Baselines measured 2026-09-24 on main (see
 * docs/release/bundle-budget-audit.md §2). Tolerances:
 *   production +10% — minified, stable measure (mission-recommended value);
 *   development +25% — inline sourcemaps amplify any upstream source-byte
 *   change ~2x; the OPT-002 pollution class is a ~40x jump and trips any
 *   ceiling. A legitimate change that crosses a max updates the baseline
 *   here — an explicit, review-visible action, never a silent pass.
 */
export const SIZE_BUDGETS = {
  'governance-audit.js': {
    // Rebaselined 2026-11-18 (PRI-1269 repair round): the Principle Context
    // Batch 1 retirement + S1-S4 diagnostic projection added bounded strings
    // (deprecation notices, diagnostic labels) to the plugin entry.
    production: { baseline: 77944, max: 85738 },
    development: { baseline: 693112, max: 866390 },
  },
  'rulehost-evidence.js': {
    // Rebaselined 2026-12-04 (PRI-1333): the shared evidence writer this
    // satellite bundles now carries the E0 forward-observation evidence
    // primitives and v3→v4 schema-cutover boundary (exact opportunity/write
    // provenance, close/Pain invalidation, migration validation). Production
    // measured 80,777 and development 740,816 (Windows local, inline
    // sourcemaps; CI Linux development measured 737,036). The +10% max follows
    // the governance-audit precedent.
    // Rebaselined 2026-12-05 (rule-policy 11.5): `buildRuleHostAction` now classifies
    // execute commands (command-class / shell-structure parser) and derives policy path
    // keys, and this satellite bundles that builder. Production measured 91,116 (the
    // builder change alone is +6,407 over 84,709); development measured 810,394, still
    // under its 814,898 max.
    // Rebaselined 2026-12-06 (rule-policy phase 3 checkpoint): this satellite also
    // bundles `src/core/trajectory.ts` (session-activity readers, +~37 KB source) and the
    // phase-2 cognitive-act registry (`cognitive-acts.js`, ~20 KB). Production measured
    // 112,467 (+21,351 / +23.4% over 91,116). The +10% max follows the precedent above.
    production: { baseline: 112467, max: 123714 },
    // Rebaselined 2026-11-02: Windows PowerShell read-only query cmdlets
    // (Get-Content / Get-ChildItem / Select-String / …) are classified by the
    // shared bash-risk classifier this satellite bundles. Production measured
    // 67,422 in CI and locally; trimming command families changed only ~440
    // bytes, so the growth is the classifier shape path, not the strings.
    // Development measured 570,388 (Windows local; inline sourcemaps).
    // Rebaselined 2026-11-01 (PRI-739), superseding the 2026-09-24 figures in
    // docs/release/bundle-budget-audit.md §2: the bounded approved-rule
    // revision, the host recovery-control marker and the official-recovery
    // evaluation obligation all live in the shared runtime this satellite
    // bundles. Measured 562,140 (Windows local) / 559,348 (CI Linux) with the
    // change, 559,348 without this commit's share of it. Follow-up candidate:
    // the revision operation is Console-only and should not need to travel
    // here at all — narrowing the barrel would pay this back.
    // Rebaselined 2026-12-06 (PRI-1337, rule-policy phase 3): CI Linux development
    // measured 837,680 (inline sourcemaps alongside production 112,467). +10% max.
    // Rebaselined 2026-12-13 (command-class-windows): the positive-only fallback in
    // `command-class.js` adds 2,552 bytesInOutput under development inline sourcemaps.
    // Same-machine forensics measured origin/main 918,035 and this PR 928,067
    // (+10,032 output bytes; production 107,126 -> 108,251, +1,125), with zero
    // node_modules input changes. The +10% max follows the precedent above.
    // #3370 CI 52642275056 measured 1,022,856 with inline source maps
    // after the observation scope and trajectory changes. Keep production
    // limits and the dependency checks unchanged.
    development: { baseline: 1022856, max: 1125142 },
  },
};

/**
 * Vendored LLM SDK package path segments (matched at the
 * `node_modules/<pkg>/` boundary only, so source-file names and other
 * vendors' nested dirs never trip it — see matchesForbiddenPackage).
 * bundle.js is excluded from the check: the main package legitimately owns
 * the LLM runtime (host adapters) — see OPT-002.
 */
export const FORBIDDEN_LLM_PACKAGES = [
  '@earendil-works/pi-ai',
  '@earendil-works/pi-agent-core',
  '@anthropic-ai',
  'openai',
  '@google/genai',
  'undici',
];

const EXAMPLE_INPUTS_PER_PACKAGE = 3;
const TOP_INPUTS_PER_VIOLATION = 3;

function normalizePath(p) {
  return p.replaceAll('\\', '/').toLowerCase();
}

/**
 * Matches only at a package-directory boundary directly under node_modules
 * (`…/node_modules/<pkg>/…`), so a source file named like a vendor (e.g.
 * `src/adapters/openai-compat-shim.ts`) can never trip the guard.
 * `@anthropic-ai` is a scope, not a full package name: it intentionally
 * matches every package one level below it (`node_modules/@anthropic-ai/<pkg>/`).
 */
function matchesForbiddenPackage(normInput, pkg) {
  const needle = `node_modules/${pkg.toLowerCase()}`;
  let idx = normInput.indexOf(needle);
  while (idx !== -1) {
    const after = idx + needle.length;
    if (pkg === '@anthropic-ai' ? normInput[after] === '/' : normInput.startsWith('/', after)) {
      return true;
    }
    idx = normInput.indexOf(needle, idx + 1);
  }
  return false;
}

/**
 * @param {unknown} metafile esbuild BuildResult.metafile (validated as unknown, rc-1)
 * @returns {{output: string, input: string, pkg: string}[]} one row per violating input
 * @throws if the metafile is malformed OR an expected satellite output is
 * missing / unreadable — a guard that silently passes on absence is worse
 * than no guard at all (rc-3).
 */
export function collectSatelliteViolations(metafile) {
  if (typeof metafile !== 'object' || metafile === null || !Object.hasOwn(metafile, 'outputs')) {
    throw new Error('[satellite-purity] invalid input: expected an esbuild metafile object with an `outputs` map');
  }
  const outputs = /** @type {Record<string, unknown>} */ (metafile.outputs);
  const outputEntries = Object.entries(outputs);

  const satelliteOutputs = [];
  for (const suffix of SATELLITE_OUTPUT_SUFFIXES) {
    const matched = outputEntries.filter(([outputPath]) => outputPath.endsWith(suffix));
    if (matched.length === 0) {
      throw new Error(
        `[satellite-purity] invalid metafile: expected satellite output '${suffix}' is missing from outputs — ` +
        'the guard must not pass on absence (a build that forgot the satellite, or an entryPoint rename, would slip through).'
      );
    }
    for (const [outputPath, output] of matched) {
      if (typeof output !== 'object' || output === null || typeof output.inputs !== 'object' || output.inputs === null) {
        throw new Error(`[satellite-purity] invalid metafile: satellite output '${outputPath}' has a missing or malformed inputs map`);
      }
      satelliteOutputs.push([outputPath, /** @type {Record<string, unknown>} */ (output.inputs)]);
    }
  }

  const violations = [];
  for (const [outputPath, inputs] of satelliteOutputs) {
    for (const inputPath of Object.keys(inputs)) {
      const norm = normalizePath(inputPath);
      if (!norm.includes('node_modules/')) continue;
      const hit = FORBIDDEN_LLM_PACKAGES.find((pkg) => matchesForbiddenPackage(norm, pkg));
      if (hit) violations.push({ output: outputPath, input: inputPath, pkg: hit });
    }
  }
  return violations;
}

/**
 * PRI-919 size-budget leg: every satellite output's metafile bytes must stay
 * under its mode ceiling. Fail loud (rc-3) on missing/invalid `bytes`, on a
 * satellite missing from outputs, and on a satellite with no budget entry —
 * an unmeasured satellite is exactly the ERR-146 failure class (declared
 * coverage that never executed).
 * @param {unknown} metafile esbuild BuildResult.metafile (validated as unknown, rc-1)
 * @param {{ isProduction?: boolean }} [options] default: auto-detect from
 *   process.argv — assertSatellitePurity runs inside the esbuild process, so
 *   the `--production` flag there selects the production budget.
 * @returns {{output: string, suffix: string, mode: string, bytes: number, baseline: number, max: number, topInputs: {input: string, bytesInOutput: number}[]}[]}
 */
export function collectSizeBudgetViolations(metafile, { isProduction = argv.includes('--production') } = {}) {
  if (typeof metafile !== 'object' || metafile === null || !Object.hasOwn(metafile, 'outputs')) {
    throw new Error('[bundle-budget] invalid input: expected an esbuild metafile object with an `outputs` map');
  }
  const outputs = /** @type {Record<string, unknown>} */ (metafile.outputs);
  const outputEntries = Object.entries(outputs);
  const mode = isProduction ? 'production' : 'development';

  const violations = [];
  for (const suffix of SATELLITE_OUTPUT_SUFFIXES) {
    const budget = SIZE_BUDGETS[suffix]?.[mode];
    if (!budget) {
      throw new Error(
        `[bundle-budget] no ${mode} size budget for satellite '${suffix}' — ` +
        'every satellite needs a SIZE_BUDGETS entry; a guard that skips unknown outputs is not a guard.',
      );
    }
    const matched = outputEntries.filter(([outputPath]) => outputPath.endsWith(suffix));
    if (matched.length === 0) {
      throw new Error(
        `[bundle-budget] invalid metafile: expected satellite output '${suffix}' is missing from outputs — ` +
        'the size budget must not pass on absence.',
      );
    }
    for (const [outputPath, output] of matched) {
      const out = /** @type {{ bytes?: unknown, inputs?: Record<string, { bytesInOutput?: unknown }> | null }} */ (
        typeof output === 'object' && output !== null ? output : {}
      );
      if (typeof out.bytes !== 'number' || !Number.isFinite(out.bytes)) {
        throw new Error(`[bundle-budget] invalid metafile: satellite output '${outputPath}' has a missing or non-numeric \`bytes\` field`);
      }
      if (out.bytes > budget.max) {
        const inputs = Object.entries(out.inputs ?? {})
          .map(([input, v]) => ({ input, bytesInOutput: typeof v?.bytesInOutput === 'number' ? v.bytesInOutput : 0 }))
          .sort((a, b) => b.bytesInOutput - a.bytesInOutput)
          .slice(0, TOP_INPUTS_PER_VIOLATION);
        violations.push({ output: outputPath, suffix, mode, bytes: out.bytes, baseline: budget.baseline, max: budget.max, topInputs: inputs });
      }
    }
  }
  return violations;
}

/** Sizes (metafile bytes) of each satellite's first matching output, for the PASS report. */
function satelliteSizesBySuffix(metafile) {
  const outputs = /** @type {Record<string, { bytes?: unknown }>} */ (metafile.outputs);
  const sizes = {};
  for (const suffix of SATELLITE_OUTPUT_SUFFIXES) {
    const entry = Object.entries(outputs).find(([p]) => p.endsWith(suffix));
    sizes[suffix] = entry && typeof entry[1]?.bytes === 'number' ? entry[1].bytes : 'n/a';
  }
  return sizes;
}

/**
 * Fail loud (rc-3/rc-9): throws with the violating SDK packages, per-package
 * bounded example inputs, size-budget overruns with baseline/current/delta
 * and top contributors, and the fix pointer. On success, logs the positive
 * evidence line (OPT-003: `Forbidden dependency count: 0` per satellite)
 * plus the mission PASS block, and returns the summary.
 * @param {unknown} metafile
 * @param {{ isProduction?: boolean }} [options]
 * @returns {{total: number, perSatellite: Record<string, number>}} zeroed counts on success
 */
export function assertSatellitePurity(metafile, options = {}) {
  const violations = collectSatelliteViolations(metafile);
  const sizeViolations = collectSizeBudgetViolations(metafile, options);
  const perSatellite = Object.fromEntries(SATELLITE_OUTPUT_SUFFIXES.map((s) => [s, 0]));
  for (const v of violations) {
    const suffix = SATELLITE_OUTPUT_SUFFIXES.find((s) => v.output.endsWith(s));
    if (suffix) perSatellite[suffix] += 1;
  }
  if (violations.length === 0 && sizeViolations.length === 0) {
    const breakdown = Object.entries(perSatellite).map(([s, n]) => `${s}: ${n}`).join(', ');
    console.log(`[satellite-purity] OK: Forbidden dependency count: 0 (${breakdown})`);
    const mode = (options.isProduction ?? argv.includes('--production')) ? 'production' : 'development';
    const sizes = satelliteSizesBySuffix(metafile);
    const lines = [`Bundle dependency budget PASS (${mode})`];
    for (const suffix of SATELLITE_OUTPUT_SUFFIXES) {
      const budget = SIZE_BUDGETS[suffix][mode];
      lines.push(
        '',
        'artifact:',
        suffix,
        '',
        'size:',
        `${sizes[suffix]} (budget max ${budget.max}, baseline ${budget.baseline})`,
        '',
        'forbidden dependencies:',
        String(perSatellite[suffix]),
      );
    }
    console.log(lines.join('\n'));
    return { total: 0, perSatellite };
  }
  const lines = [];
  if (violations.length > 0) {
    lines.push(
      `[satellite-purity] FAIL: LLM SDK dependencies found inside satellite bundles (${violations.length} inputs).`,
      'Satellites (governance-audit / rulehost-evidence) must not reach the LLM graph.',
      'Root cause pattern: a VALUE import of the @principles/core/runtime barrel on a',
      'satellite path re-pulls the whole transitive graph — import the specific leaf',
      'subpath instead (e.g. @principles/core/runtime/trajectory-schema). See OPT-002.',
    );
    for (const pkg of FORBIDDEN_LLM_PACKAGES) {
      const hits = violations.filter((v) => v.pkg === pkg);
      if (hits.length === 0) continue;
      lines.push(`  - ${pkg}: ${hits.length} inputs in [${[...new Set(hits.map((h) => h.output))].join(', ')}]`);
      for (const h of hits.slice(0, EXAMPLE_INPUTS_PER_PACKAGE)) {
        lines.push(`      e.g. ${h.input}`);
      }
    }
  }
  for (const v of sizeViolations) {
    const delta = v.bytes - v.baseline;
    const pct = ((delta / v.baseline) * 100).toFixed(1);
    lines.push(
      '',
      `[satellite-purity] FAIL: size budget exceeded in ${v.output}`,
      '',
      'bundle:',
      v.suffix,
      '',
      'violated rule:',
      'SIZE_BUDGET_EXCEEDED',
      '',
      'mode:',
      v.mode,
      '',
      'baseline:',
      String(v.baseline),
      '',
      'max:',
      String(v.max),
      '',
      'current:',
      String(v.bytes),
      '',
      'size delta:',
      `+${delta} (+${pct}%)`,
      '',
      'introduced by (largest inputs in the bundle):',
      ...v.topInputs.map((t) => `  ${t.bytesInOutput} ${t.input}`),
      '',
      'If the growth is legitimate, rebaseline SIZE_BUDGETS in this file in the',
      'same PR so the jump is review-visible (docs/release/bundle-budget-audit.md).',
    );
  }
  throw new Error(lines.join('\n'));
}

// CLI mode: `node check-satellite-purity.mjs --metafile <file.json> [--production]`.
// Flag-triggered rather than entry-module detection — portable on Windows.
if (argv.includes('--metafile')) {
  runCli();
}

function runCli() {
  const idx = argv.indexOf('--metafile');
  const metafilePath = idx !== -1 ? argv[idx + 1] : undefined;
  if (!metafilePath || metafilePath.startsWith('-')) {
    console.error('Usage: node scripts/build/check-satellite-purity.mjs --metafile <esbuild-metafile.json> [--production]');
    process.exit(2);
  }
  try {
    const metafile = JSON.parse(readFileSync(metafilePath, 'utf8'));
    // assertSatellitePurity logs the `Forbidden dependency count: 0` evidence
    // line itself on success (OPT-003) and throws with the violation list on failure.
    assertSatellitePurity(metafile, { isProduction: argv.includes('--production') });
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
