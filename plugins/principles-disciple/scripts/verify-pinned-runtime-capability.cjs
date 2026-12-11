#!/usr/bin/env node
/**
 * verify-pinned-runtime-capability.cjs — installed runtime cohort capability probe.
 *
 * Verifies behavior of the installed packages: declarative RulePolicy
 * enforcement, Owner emergency control, host fact-context degradation, and
 * DesignGate fact validation.
 *
 * It runs against INSTALLED package bytes only — never monorepo source — by
 * resolving @principles/* from --runtime-dir/node_modules (the same layout
 * $pd-control setup produces). Scenarios:
 *
 *   S1 baseline            live eligible RulePolicy enforces (deny)
 *   S2 global pause        global_rulecode_pauses.status='paused' → allow + structured reason
 *   S3 safety isolation    activation_control_states.enforcement='safety_isolated' → allow + reason
 *   S5 control released    enforcement resumes (deny)
 *   S6 fact context        unavailable host facts degrade a fact-dependent policy without enforcing it
 *   S7 DesignGate fact     valid fact accepted; mismatched task binding rejected
 *   S8 DesignGate decision actionable not_approved fact is honored without history
 *
 * Usage (stdout is ALWAYS machine-readable JSON):
 *   node verify-pinned-runtime-capability.cjs --runtime-dir <dir> [--workspace <dir>]
 *   node verify-pinned-runtime-capability.cjs --install   (temp dir; npm-installs the pins from runtime-version.json)
 *
 * Exit 0 = all scenarios PASS. Any FAIL exits 1 with structured JSON
 * (identity evidence + per-scenario results), so release gates and CI can
 * branch on the machine-readable contract.
 */

'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/**
 * Structured probe failure. As a module: thrown to the caller. As a CLI:
 * caught in main(), printed as machine-readable JSON, exit 1.
 */
class ProbeFailure extends Error {
  constructor(reason, nextAction, extra) {
    super(reason);
    this.payload = { ok: false, reason, nextAction, ...extra };
  }
}

function fail(reason, nextAction, extra) {
  throw new ProbeFailure(reason, nextAction, extra);
}

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--install') args.install = true;
    else if (a === '--runtime-dir') args.runtimeDir = argv[++i];
    else if (a === '--workspace') args.workspace = argv[++i];
    else if (a === '--help' || a === '-h') args.help = true;
    else {
      // PRI-810 review: unknown args are rejected, not silently ignored.
      throw new ProbeFailure('probe_unknown_argument:' + a, 'supported flags: --runtime-dir <dir> | --workspace <dir> | --install | --help');
    }
  }
  return args;
}

function readPins(pluginRoot) {
  const pinsPath = path.join(pluginRoot, 'runtime-version.json');
  let pins;
  try {
    pins = JSON.parse(fs.readFileSync(pinsPath, 'utf8'));
  } catch (error) {
    fail('runtime_version_file_invalid:' + String(error && error.message).slice(0, 160), 'run from a plugin checkout that contains runtime-version.json');
  }
  for (const key of ['codexAdapter', 'hostRuntime', 'core', 'mcpServer']) {
    if (typeof pins[key] !== 'string' || pins[key].length === 0) {
      fail('runtime_version_file_invalid:missing_' + key, 'repair runtime-version.json before probing');
    }
  }
  return pins;
}

function sleepSyncImpl(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * npm registry propagation is eventually consistent: a version published
 * moments ago can ETARGET for several minutes while the CDN invalidates
 * (production evidence: publish run 47862351060 — core@12.0.3 was live on
 * npm yet the probe's first install attempt ETARGETed inside the propagation
 * window, failing the release train on a false negative). deps-preflight.mjs
 * already carries the same lesson (run 35596275911) with a bounded visibility
 * window; this mirrors that contract using the install itself as the probe —
 * an ETARGET install fails in seconds, so retrying the install is cheap, and
 * the successful attempt is the install we needed anyway.
 *
 * Bounded-window semantics: within the window every failure is treated as
 * possibly-transient; once the window expires the failure is reported as real
 * with the full attempt evidence, so a genuinely absent pin can never be
 * hidden by the retry loop.
 */
function installPinnedRuntime(pins, seam) {
  const spawnImpl = (seam && seam.spawnImpl) || spawnSync;
  const sleepImpl = (seam && seam.sleepImpl) || sleepSyncImpl;
  const windowMs = (seam && seam.windowMs) || 360_000;
  const backoffSchedule = (seam && seam.backoffSchedule) || [15_000, 30_000, 60_000, 120_000, 240_000];
  // Pin values come from our own runtime-version.json — enforce a strict
  // version-token shape anyway, so shell assembly below can never be abused.
  for (const key of ['codexAdapter', 'hostRuntime', 'core', 'mcpServer']) {
    if (!/^[A-Za-z0-9.+-]+$/.test(pins[key])) {
      fail('runtime_version_file_invalid:bad_token:' + key, 'pin versions must be plain semver tokens');
    }
  }
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-pin-probe-runtime-'));
  fs.writeFileSync(path.join(runtimeDir, 'package.json'), JSON.stringify({ name: 'pd-pin-probe-runtime', private: true }, null, 2));
  const command = 'npm install --no-audit --no-fund --loglevel=error --omit=dev '
    + '@principles/codex-adapter@' + pins.codexAdapter
    + ' @principles/host-runtime@' + pins.hostRuntime
    + ' @principles/core@' + pins.core
    + ' @principles/pd-mcp-server@' + pins.mcpServer;
  const attempts = [];
  let waitedMs = 0;
  for (;;) {
    const install = spawnImpl(command, { cwd: runtimeDir, encoding: 'utf8', timeout: 300_000, shell: true, windowsHide: true });
    if (install.status === 0) {
      return {
        runtimeDir,
        installEvidence: {
          attempts: attempts.length + 1,
          waitedMs,
          recoveredAfterRetries: attempts.length > 0,
          failures: attempts,
        },
      };
    }
    attempts.push({
      attempt: attempts.length + 1,
      detail: String(install.stderr || install.stdout || '').slice(0, 300).replace(/\s+/g, ' '),
    });
    const delay = backoffSchedule[Math.min(attempts.length - 1, backoffSchedule.length - 1)];
    if (waitedMs + delay > windowMs) {
      fail(
        'probe_runtime_install_failed:' + attempts[attempts.length - 1].detail,
        'check network/npm access, or whether the pinned versions are published; if the train JUST published them this is registry propagation lag beyond the bounded ' + Math.round(windowMs / 1000) + 's window — re-running the probe re-enters this check idempotently',
        { installAttempts: attempts, windowMs, waitedMs },
      );
    }
    sleepImpl(delay);
    waitedMs += delay;
  }
}

/**
 * Module entry: run the capability matrix against an installed runtime.
 * Returns the machine-readable payload; throws ProbeFailure on setup errors.
 * CLI wrapper at the bottom turns payload/failure into stdout JSON + exit code.
 */
async function verifyPinnedRuntimeCapability(options = {}) {
  const useInstall = options.install === true;

  const pluginRoot = path.resolve(__dirname, '..');
  const pins = readPins(pluginRoot);

  let runtimeDir = options.runtimeDir;
  let installEvidence;
  if (useInstall) {
    const installed = installPinnedRuntime(pins, options.installSeam);
    runtimeDir = installed.runtimeDir;
    installEvidence = installed.installEvidence;
  }
  if (!runtimeDir || !fs.existsSync(path.join(runtimeDir, 'node_modules'))) {
    fail('runtime_dir_invalid', 'pass --runtime-dir <dir whose node_modules holds the installed @principles/*>, or use --install');
  }

  const requireFromRuntime = require('node:module').createRequire(path.join(runtimeDir, 'node_modules', 'probe-cjs-bridge.js'));

  // ── §16 identity evidence: exact installed versions + physical paths ──
  const identities = [];
  for (const pkg of ['@principles/codex-adapter', '@principles/host-runtime', '@principles/core']) {
    let info;
    try {
      const manifestPath = requireFromRuntime.resolve(pkg + '/package.json');
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      info = { pkg, version: manifest.version, physical: manifestPath.split(path.sep).join('/').replace('/package.json', '') };
    } catch (error) {
      fail('probe_package_unresolved:' + pkg + ':' + String(error && error.message).slice(0, 120), 're-run $pd-control setup so the pinned runtime is installed');
    }
    identities.push(info);
  }

  // ── canonical workspace state bootstrap (INSTALLED core, not source) ──
  let SqliteConnection;
  let createProductionRuleHostGate;
  let validateRuleContextV2;
  let computeArtifactDigest;
  let mapPiArtifactRow;
  let coreRuntimeSubpath;
  const importErrors = [];
  try {
    const coreRuntime = requireFromRuntime('@principles/core/runtime');
    ({ SqliteConnection, validateRuleContextV2, computeArtifactDigest, mapPiArtifactRow } = coreRuntime);
    coreRuntimeSubpath = '@principles/core/runtime';
  } catch (error) {
    importErrors.push('@principles/core/runtime: ' + String(error && error.message).slice(0, 120));
  }
  try {
    ({ createProductionRuleHostGate } = requireFromRuntime('@principles/host-runtime'));
  } catch (error) {
    importErrors.push('@principles/host-runtime: ' + String(error && error.message).slice(0, 120));
  }
  if (!coreRuntimeSubpath || typeof createProductionRuleHostGate !== 'function') {
    fail('probe_import_failed:' + importErrors.join(' | '), 'verify the installed runtime layout matches $pd-control setup output');
  }
  if (typeof createProductionRuleHostGate !== 'function' || typeof validateRuleContextV2 !== 'function'
      || typeof computeArtifactDigest !== 'function' || typeof mapPiArtifactRow !== 'function') {
    fail('probe_capability_not_exported', 'installed packages omit the production gate, RuleContextV2 validator, or artifact digest helpers required by this behavior probe');
  }

  const workspaceDir = options.workspace || fs.mkdtempSync(path.join(os.tmpdir(), 'pd-pin-probe-ws-'));
  fs.mkdirSync(path.join(workspaceDir, '.pd'), { recursive: true });
  const connection = new SqliteConnection({ workspaceDir, bootstrapIfMissing: true });
  const db = connection.getDb();

  for (const table of ['pi_artifacts', 'activations', 'activation_control_states', 'global_rulecode_pauses']) {
    const row = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`).get(table);
    if (!row) {
      fail('canonical_control_table_missing:' + table, 'the installed core predates the Owner-control schema — re-pin to a version at or above the Owner-control floor (see runtime-pin-guard.test.ts; PRI-810)');
    }
  }

  // Fixture note (PRI-810 spec §18): control states are written via direct
  // SQL ONLY because this probe layer IS the canonical-store fixture layer —
  // the schema comes from the installed core's own bootstrap. The production
  // WRITER (SqliteActivationSafetyStore authorized-decision path) is
  // deliberately not exercised here: this probe verifies the GATE's honoring
  // of control states, not the store's writing of them.
  const now = () => new Date().toISOString();
  const BLOCK_ENFORCEMENT = { start: 'block', escalateAfterReminders: null, waiverQuota: 1 };
  const protectedKey = 'protected-pin.txt';
  const protectedPath = () => path.join(workspaceDir, protectedKey);
  function policyTest(id, origin, targets, expectation, extraFacts) {
    return {
      id, origin, description: id,
      facts: { 'action.targets': targets, ...(extraFacts || {}) },
      expect: expectation,
    };
  }
  function policyContent(input) {
    const factDependent = input.factDependent === true;
    const historyDependent = input.historyDependent === true;
    const pathTrigger = { anyUnder: { fact: 'action.targets' }, prefixes: [protectedKey] };
    const trigger = factDependent
      ? { and: [pathTrigger, { cmp: '==', left: { fact: 'designGate.resolution' }, right: { const: 'not_approved' } }] }
      : historyDependent
        ? { and: [pathTrigger, { cmp: '>=', left: { countHistory: {} }, right: { const: 1 } }] }
        : pathTrigger;
    const historyRow = { kind: 'write', tool: 'edit', outcome: 'success', commandClasses: [], targets: ['safe.txt'] };
    const positiveFacts = factDependent ? { 'designGate.resolution': 'not_approved' } : (historyDependent ? { history: [historyRow] } : {});
    const negativeFacts = factDependent ? { 'designGate.resolution': 'approved' } : (historyDependent ? { history: [] } : {});
    return {
      ruleId: 'R_PIN_PROBE', ruleLineageId: 'lineage-pin-probe',
      rulePolicy: {
        version: 2,
        principleId: 'P_PIN_PROBE',
        appliesTo: ['write'],
        trigger,
        obligation: {
          label: input.label,
          acts: ['verify'], customChecks: [], freshAfter: 'session',
          scope: { enforce: false }, requireEvidenceCrossCheck: false,
        },
        suggestedEnforcement: BLOCK_ENFORCEMENT,
        extraExemptPrefixes: [],
        messages: { why: 'Pinned-runtime capability probe fixture.' },
        tests: [
          policyTest('source-case', 'source', [protectedKey], 'trigger', positiveFacts),
          policyTest('positive-one', 'positive', [protectedKey], 'trigger', positiveFacts),
          policyTest('positive-two', 'positive', [protectedKey], 'trigger', positiveFacts),
          policyTest('negative-one', 'negative', [], 'no_trigger', negativeFacts),
          policyTest('negative-two', 'negative', ['safe.txt'], 'no_trigger', negativeFacts),
        ],
      },
      factCatalogVersion: 1,
      actRegistryVersion: 1,
    };
  }
  function insertOwnerDecision(artifactId, activationId) {
    const row = db.prepare(`SELECT artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at FROM pi_artifacts WHERE artifact_id = ?`).get(artifactId);
    const digest = computeArtifactDigest(mapPiArtifactRow(row));
    db.prepare(`INSERT INTO activation_decisions (
      decision_id, subject_kind, activation_id, artifact_id, artifact_digest, enforcement_json,
      decision, principal_kind, owner_id, authentication_method, credential_id, reason_code, decided_at
    ) VALUES (?, 'activation', ?, ?, ?, ?, ?, 'configured_owner', 'owner-probe', 'console_token', 'cred-probe', 'pin_probe_fixture', ?)`)
      .run(`dec-${activationId}`, activationId, artifactId, digest, JSON.stringify(BLOCK_ENFORCEMENT), 'promote_live', now());
  }
  let probeSequence = 0;
  let currentActivationId = 'act-pin-probe';
  function activate(options = {}) {
    probeSequence += 1;
    const artifactId = `art-pin-probe-${probeSequence}`;
    const activationId = `act-pin-probe-${probeSequence}`;
    currentActivationId = activationId;
    const contentJson = JSON.stringify(policyContent(options));
    db.prepare(`INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id, lineage_artifact_ids, validation_status, content_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run(artifactId, 'rule', `task-pin-probe-${probeSequence}`, 'P_PIN_PROBE', 'R_PIN_PROBE', '[]', 'valid', contentJson, now(), now());
    db.prepare(`INSERT INTO activations (activation_id, idempotency_key, artifact_id, channel, action, target_ref, activated_at) VALUES (?,?,?,?,?,?,?)`)
      .run(activationId, `idem-${activationId}`, artifactId, 'code_tool_hook', 'code_tool_hook_live_activate', 'impl://R_PIN_PROBE', now());
    insertOwnerDecision(artifactId, activationId);
    db.prepare(`INSERT INTO activation_control_states (activation_id, enforcement, version, updated_at) VALUES (?,?,?,?)`)
      .run(activationId, 'eligible', 1, now());
  }
  function resetFixture() {
    db.prepare(`DELETE FROM activation_control_states`).run();
    db.prepare(`DELETE FROM global_rulecode_pauses`).run();
    db.prepare(`DELETE FROM activations`).run();
  }
  function setPause(status) {
    db.prepare(`DELETE FROM global_rulecode_pauses`).run();
    if (status) {
      db.prepare(`INSERT INTO global_rulecode_pauses (pause_id, status, incident_decision_id, affected_activation_ids, paused_at, version) VALUES (?,?,?,?,?,?)`)
        .run('pause-pin-probe', status, 'probe-incident', '[]', now(), 1);
    }
  }
  function setEnforcement(value) {
    db.prepare(`UPDATE activation_control_states SET enforcement = ?, updated_at = ? WHERE activation_id = ?`).run(value, now(), currentActivationId);
  }

  const gate = createProductionRuleHostGate({ hostKind: 'codex' });
  let dispatchSequence = 0;
  const dispatch = () => gate({
    source: 'before_tool_call',
    context: { workspaceDir, sessionId: 'pin-probe', toolName: 'edit', toolCallId: `pin-probe-call-${++dispatchSequence}` },
    rawPayload: { toolInput: { toolName: 'edit', params: { file_path: protectedPath(), content: 'x' } } },
  });
  const summarize = (r) => ({
    decision: r && r.decision,
    warnings: ((r && r.warnings) || []).map((w) => String(typeof w === 'string' ? w : (w && w.code) || JSON.stringify(w)).slice(0, 120)),
  });

  const scenarios = [
    {
      name: 'S1 baseline live rule enforces',
      setup: () => activate({ label: 'PIN_PROBE_BLOCK' }),
      expect: (s) => s.decision === 'deny',
      nextAction: 'inspect the installed gate evaluation path',
    },
    {
      name: 'S2 Owner global pause is honored',
      setup: () => { activate({ label: 'PIN_PROBE_BLOCK' }); setPause('paused'); },
      expect: (s) => s.decision === 'allow' && s.warnings.some((w) => w.startsWith('global_rulecode_pause_active')),
      nextAction: 'the installed host-runtime ignores global_rulecode_pauses — select a published package version that passes this behavior probe',
    },
    {
      name: 'S3 safety isolation is honored',
      setup: () => { activate({ label: 'PIN_PROBE_BLOCK' }); setEnforcement('safety_isolated'); },
      expect: (s) => s.decision === 'allow' && s.warnings.some((w) => w.startsWith('activation_safety_isolated')),
      nextAction: 'the installed host-runtime ignores activation_control_states — select a published package version that passes this behavior probe',
    },
    {
      name: 'S5 enforcement resumes after control release',
      setup: () => activate({ label: 'PIN_PROBE_BLOCK' }),
      expect: (s) => s.decision === 'deny',
      nextAction: 'inspect the installed gate evaluation path',
    },
    {
      name: 'S6 fact-dependent policy degrades when host facts are unavailable',
      setup: () => activate({ label: 'PIN_PROBE_CONTEXT', historyDependent: true }),
      expect: (s) => s.decision === 'allow' && s.warnings.some((w) => w.startsWith('policy_fact_unavailable')),
      nextAction: 'the installed host-runtime must degrade, never context-blind enforce, a RulePolicy whose required host facts are unavailable',
    },
  ];

  const results = [];
  let failures = 0;
  for (const scenario of scenarios) {
    resetFixture();
    scenario.setup();
    let outcome;
    try {
      outcome = summarize(await dispatch());
    } catch (error) {
      outcome = { decision: 'probe_threw', warnings: [String(error && error.message).slice(0, 200)] };
    }
    const pass = scenario.expect(outcome);
    if (!pass) failures++;
    results.push({ name: scenario.name, pass, outcome, nextActionOnFail: scenario.nextAction });
  }

  const validDesignGateContext = {
    version: 2,
    history: { status: 'unavailable', unavailableReason: 'probe', truncated: false, calls: [] },
    facts: {
      priorReadOfTarget: 'unknown', readCount: null, writeCount: null,
      uniqueWritePathCount: null, sameActionBlockCount: null,
      designGate: {
        version: 1, resolution: 'not_approved', sourceRef: 'probe://design', revision: 1, requiresApproval: true,
        taskRef: 'task-probe', specDigest: 'sha256:probe', scopeRef: 'scope-probe',
        decisionTaskRef: 'task-probe', decisionSpecDigest: 'sha256:probe', decisionScopeRef: 'scope-probe', revoked: false,
      },
    },
  };
  const badDesignGateContext = {
    ...validDesignGateContext,
    facts: { ...validDesignGateContext.facts, designGate: { ...validDesignGateContext.facts.designGate, decisionTaskRef: 'task-other' } },
  };
  const validFact = validateRuleContextV2(validDesignGateContext);
  const badFact = validateRuleContextV2(badDesignGateContext);
  let badFactGateOutcome;
  try {
    resetFixture();
    activate({ label: 'PIN_PROBE_CONTEXT', factDependent: true });
    badFactGateOutcome = summarize(await createProductionRuleHostGate({ hostKind: 'codex', ruleContextProvider: () => badDesignGateContext })({
      source: 'before_tool_call',
      context: { workspaceDir, sessionId: 'pin-probe', toolName: 'edit', toolCallId: `pin-probe-call-${++dispatchSequence}` },
      rawPayload: { toolInput: { toolName: 'edit', params: { file_path: protectedPath(), content: 'x' } } },
    }));
  } catch (error) {
    badFactGateOutcome = { decision: 'probe_threw', warnings: [String(error && error.message).slice(0, 200)] };
  }
  const designGateResult = {
    name: 'S7 DesignGate fact binding is validated and an unbound fact cannot reach policy evaluation',
    pass: validFact.valid === true && badFact.valid === false
      && badFact.errors.some((error) => error.includes('designGate'))
      && badFactGateOutcome.decision === 'allow'
      && badFactGateOutcome.warnings.some((warning) => warning.startsWith('rule_context_invalid:')),
    outcome: { validFact, badFact, gate: badFactGateOutcome },
    nextActionOnFail: 'install core/host-runtime versions that validate DesignGateFact bindings and reject unbound facts before RulePolicy evaluation',
  };
  results.push(designGateResult);
  if (!designGateResult.pass) failures++;

  let actionableDesignGateOutcome;
  try {
    resetFixture();
    activate({ label: 'PIN_PROBE_DESIGN_GATE', factDependent: true });
    const result = await createProductionRuleHostGate({ hostKind: 'codex', ruleContextProvider: () => validDesignGateContext })({
      source: 'before_tool_call',
      context: { workspaceDir, sessionId: 'pin-probe', toolName: 'edit', toolCallId: `pin-probe-call-${++dispatchSequence}` },
      rawPayload: { toolInput: { toolName: 'edit', params: { file_path: protectedPath(), content: 'x' } } },
    });
    actionableDesignGateOutcome = {
      decision: result.decision,
      warnings: (result.warnings || []).map((warning) => String(warning).slice(0, 120)),
      evaluatedLiveRules: result.metadata && result.metadata.evaluatedLiveRules,
    };
  } catch (error) {
    actionableDesignGateOutcome = { decision: 'probe_threw', warnings: [String(error && error.message).slice(0, 200)] };
  }
  const actionableDesignGateResult = {
    name: 'S8 DesignGate not_approved blocks without available history',
    pass: actionableDesignGateOutcome.decision === 'deny' && actionableDesignGateOutcome.evaluatedLiveRules === 1,
    outcome: actionableDesignGateOutcome,
    nextActionOnFail: 'the installed host-runtime must enforce an actionable DesignGate decision even when trajectory history is unavailable',
  };
  results.push(actionableDesignGateResult);
  if (!actionableDesignGateResult.pass) failures++;

  const payload = {
    ok: failures === 0,
    mode: useInstall ? 'install+probe' : 'probe',
    identities,
    coreRuntimeSubpath,
    scenarioResults: results,
    // ERR-204 discipline: a silent recovery would freeze the release train's
    // failure evidence — when the install only succeeded after propagation
    // retries, that fact must be visible on the success path too.
    ...(installEvidence ? { installEvidence } : {}),
    result: failures === 0
      ? 'installed runtime satisfies RulePolicy, Owner-control, fact-context, and DesignGate capability contracts'
      : failures + ' scenario(s) FAILED — installed packages do not satisfy the pinned capability contract',
  };
  return payload;
}

module.exports = { verifyPinnedRuntimeCapability, installPinnedRuntime };

if (require.main === module) {
  // PRI-810 review: set process.exitCode instead of calling process.exit()
  // so piped stdout is always fully flushed before the process ends.
  // (async IIFE: top-level `return` is not parseable by rolldown/vite here.)
  void (async () => {
    let args;
    try {
      args = parseArgs(process.argv);
    } catch (error) {
      const payload = error instanceof ProbeFailure
        ? error.payload
        : { ok: false, reason: 'probe_argument_error', nextAction: 'pass --help for usage' };
      process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
      process.exitCode = 1;
      return;
    }
    if (args.help) {
      process.stdout.write('see file header for usage\n');
      return;
    }
    try {
      const payload = await verifyPinnedRuntimeCapability(args);
      process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
      process.exitCode = payload.ok ? 0 : 1;
    } catch (error) {
      const payload = error instanceof ProbeFailure
        ? error.payload
        : { ok: false, reason: 'probe_unexpected_error:' + String(error && error.stack ? error.stack.split('\n')[0] : error).slice(0, 200), nextAction: 'inspect the probe output and the installed runtime' };
      process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
      process.exitCode = 1;
    }
  })();
}
