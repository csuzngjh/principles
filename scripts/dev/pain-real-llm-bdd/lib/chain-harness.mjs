/**
 * PRI-1147 real-LLM BDD harness — shared helpers.
 *
 * Drives the REAL production chain end-to-end:
 *   processHookInvocation (codex-adapter) → ingestion → admission → pending
 *   → runStage2CorrectionCycle (host-runtime) with the REAL pi-ai classifier
 *   resolved from the isolated workspace's own .pd/config.yaml.
 *
 * No mocks: the Stage-2 classifier is built by the production factory
 * (createSignalClassifierForWorkspace) against a real provider; only the
 * workspace/codex-home filesystem roots are isolated per sample.
 *
 * Conventions:
 * - Every workspace/codex-home lives under a per-run temp root (os.tmpdir()).
 * - No hardcoded absolute paths (check:workspace-tools rule).
 * - All SQL is parameterized; unknown values are serialized with bounded previews.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');

const coreRuntime = await import('@principles/core/runtime');
const codexAdapter = await import('@principles/codex-adapter');
const hostRuntime = await import('@principles/host-runtime');
const pluginRuntime = await import('principles-disciple');

const { getDefaultPdConfig } = coreRuntime;
const { processHookInvocation } = codexAdapter;
const { runStage2CorrectionCycle, createSignalClassifierForWorkspace } = hostRuntime;
const { initTrajectorySchema } = pluginRuntime;
const { SqliteConnection } = coreRuntime;

/** sha256 hex of UTF-8 text (input_hash column of the run ledger). */
export function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/** rc-8: bounded, key-preserving serialization for logs. */
export function safePreview(value, maxLen = 300) {
  const text = JSON.stringify(value, (_k, v) => (typeof v === 'string' && v.length > 400 ? v.slice(0, 400) + '…' : v));
  if (text === undefined) return String(value);
  return text.length > maxLen ? text.slice(0, maxLen) + '…' : text;
}

export function redactSecrets(text) {
  return text
    .replace(/(ZAI_API_KEY|AMD_RADEON_API_KEY|DEEPSEEK_API_KEY|apiKey|api_key)(=|["'\s:]+)[A-Za-z0-9._\-]{8,}/g, '$1$2***REDACTED***')
    .replace(/Bearer\s+[A-Za-z0-9._\-]{8,}/g, 'Bearer ***REDACTED***');
}

/** D5/G-category learned keyword seed (source=llm ⇒ never direct STRONG). */
export function writeLearnedKeywordStore(workspaceDir, keywords) {
  fs.writeFileSync(
    path.join(workspaceDir, '.state', 'correction_keywords.json'),
    JSON.stringify({ keywords }),
  );
}

/**
 * Build the workspace .pd/config.yaml from the DEFAULT config (same pattern as
 * host-runtime tests): enable host.codex + codex_conversation_ingestion +
 * signal_collector, bind the signalCollector internal agent to a pi-ai
 * profile. Provider/model come from env so the dataset stays provider-neutral.
 */
export function buildWorkspaceConfig({ provider, model, apiKeyEnv, timeoutMs, maxTokens, reasoning, baseUrl }) {
  // PRI-1150 review P2-E: getDefaultPdConfig shallow-spreads DEFAULT_FEATURE_FLAGS,
  // so mutating `config.features['host.codex']` in place polluted the SHARED
  // default object for every later caller in this process (including the 45
  // production-chain samples). Deep-clone before mutating.
  const config = structuredClone(getDefaultPdConfig());
  if (config.features['host.codex']) config.features['host.codex'].enabled = true;
  config.features['codex_conversation_ingestion'] = { enabled: true, category: 'quiet' };
  config.features['signal_collector'] = { enabled: true, category: 'quiet' };
  config.internalAgents.defaultRuntime = 'pi-ai-bdd';
  config.internalAgents.agents.signalCollector = { enabled: true, runtimeProfile: 'pi-ai-bdd' };
  config.runtimeProfiles['pi-ai-bdd'] = {
    type: 'pi-ai',
    provider,
    model,
    apiKeyEnv,
    timeoutMs,
    maxTokens,
    reasoning,
    ...(baseUrl ? { baseUrl } : {}),
  };
  return config;
}

/**
 * One isolated sample environment: PD workspace + CODEX_HOME with a valid
 * rollout transcript file (rollout-<ts>-<uuid>.jsonl under sessions/).
 */
export function bootstrapSampleEnv({ runRoot, sampleId, config, learnedKeywords }) {
  const sampleRoot = path.join(runRoot, sampleId);
  const workspaceDir = path.join(sampleRoot, 'ws');
  const codexHome = path.join(sampleRoot, 'codex-home');
  const sessionsDir = path.join(codexHome, 'sessions');
  fs.mkdirSync(path.join(workspaceDir, '.pd'), { recursive: true });
  fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
  fs.mkdirSync(sessionsDir, { recursive: true });

  fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), JSON.stringify(config, null, 2));

  // PRI-1262 (PR #2701 integration): live AND catch-up ingestion reuse the
  // FORMAL v3 consent verdict — without a granted ledger record the hook
  // degrades `consent_not_granted:<decision>` BEFORE any observation or
  // admission marker is written, and every Stage-1/Stage-2 cycle in the
  // harness would classify as stage1_not_admitted. A granted sample
  // environment must therefore carry the same granted record a real granted
  // workspace has (same shape as packages/codex-adapter tests/helpers/
  // consent.ts; current disclosure, fresh decidedAt — a stale decidedAt would
  // expire the fixture text at write time).
  fs.writeFileSync(
    path.join(workspaceDir, '.state', 'conversation-ingestion-consent.json'),
    JSON.stringify({
      schemaVersion: '3',
      hosts: {
        codex: {
          schemaVersion: '3',
          decision: 'granted',
          disclosureVersion: 'g2b-2026-11-12',
          decidedAt: new Date().toISOString(),
          decidedVia: 'owner_directive',
        },
      },
    }, null, 2),
  );

  // Production-path database initialization (same functions pd runtime init uses).
  const stateConn = new SqliteConnection({ workspaceDir, kind: 'state' });
  stateConn.getDb().close();
  initTrajectorySchema(workspaceDir);

  if (Array.isArray(learnedKeywords) && learnedKeywords.length > 0) {
    writeLearnedKeywordStore(workspaceDir, learnedKeywords);
  }

  const rolloutUuid = crypto.randomUUID();
  const rolloutFileName = `rollout-20261107T000000-${rolloutUuid}.jsonl`;
  const transcriptPath = path.join(sessionsDir, rolloutFileName);
  fs.writeFileSync(transcriptPath, '');

  return { sampleRoot, workspaceDir, codexHome, transcriptPath, rolloutIdentity: rolloutUuid.toLowerCase() };
}

export function buildUserPromptSubmitPayload({ workspaceDir, transcriptPath, sessionId, turnId, text }) {
  return {
    session_id: sessionId,
    turn_id: turnId,
    transcript_path: transcriptPath,
    cwd: workspaceDir,
    hook_event_name: 'UserPromptSubmit',
    model: 'glm-5.3-flash',
    permission_mode: 'bypassPermissions',
    stop_hook_active: false,
    prompt: text,
  };
}

/**
 * Drive the REAL production hook entry (processHookInvocation) exactly like
 * the Codex runtime does: raw JSON stdin + CODEX_HOME env + cwd.
 */
export async function driveHook({ payload, workspaceDir, codexHome }) {
  // Production-default PD home mode: the sample CODEX_HOME lives under the
  // run root, which an experiment-mode PD_EXPERIMENT_ROOT (injected by the
  // shared vitest setup) would refuse. Strip it so the production hook sees
  // the exact resolution a real Codex session gets; the fixture workspace
  // under the run root stays the only write target.
  const env = { ...process.env, CODEX_HOME: codexHome, PD_EXPERIMENT_ROOT: undefined };
  delete env.PD_EXPERIMENT_ROOT;
  let result;
  try {
    result = await processHookInvocation(JSON.stringify(payload), env, workspaceDir);
  } catch (error) {
    return {
      exitCode: null,
      stdout: {},
      stderr: [redactSecrets(`processHookInvocation threw: ${String(error).slice(0, 200)}`)],
      failed: true,
      failureReason: 'hook_threw',
    };
  }
  const stderr = (result.stderr ?? []).map((line) => redactSecrets(String(line)));
  const failed = result.exitCode !== 0;
  return {
    exitCode: result.exitCode,
    stdout: result.stdout ?? {},
    stderr,
    failed,
    ...(failed ? { failureReason: `hook_exit_${result.exitCode}` } : {}),
  };
}

function openReadonly(ws) {
  return new Database(path.join(ws, '.state', 'trajectory.db'), { readonly: true, fileMustExist: true });
}

/** Read the full admission state for one logical observation key. */
export function readAdmissionState(workspaceDir, logicalKey) {
  const db = openReadonly(workspaceDir);
  try {
    const marker = db.prepare('SELECT * FROM governance_signal_admissions WHERE logical_observation_key = ?').get(logicalKey) ?? null;
    const pain = db.prepare('SELECT * FROM pain_events WHERE canonical_pain_id = ?')
      .get(marker && marker.canonical_pain_id ? marker.canonical_pain_id : '__none__') ?? null;
    const observation = db.prepare('SELECT logical_key, kind, visible_text, completeness FROM governance_observations WHERE logical_key = ?').get(logicalKey) ?? null;
    const painCount = db.prepare('SELECT COUNT(*) AS n FROM pain_events').get()?.n ?? 0;
    return {
      marker: marker ? {
        decision: marker.decision,
        reason: marker.reason,
        ruleVersion: marker.rule_version,
        canonicalPainId: marker.canonical_pain_id,
        updatedAt: marker.updated_at,
        // rc-8 bounded string preview (logs only — never machine-read).
        payloadPreview: safePreview(parseJsonSafe(marker.task_payload_json)),
        // PRI-1150 review P1-B: STRUCTURED parsed payload for evidence rows.
        // Pending and D6 terminal shapes retain review facts; admitted settlement
        // replaces this JSON with the pain-event payload, so readers also reconcile
        // the measured classifier-call trace captured before settlement.
        // Evidence readers use readMarkerFacts (below), never the preview string.
        payloadParsed: parseJsonSafe(marker.task_payload_json),
      } : null,
      pain: pain ? { canonicalPainId: pain.canonical_pain_id, score: pain.score, source: pain.source, hostKind: pain.host_kind } : null,
      observation: observation ? { kind: observation.kind, completeness: observation.completeness } : null,
      painCount,
    };
  } finally {
    db.close();
  }
}

/**
 * PRI-1150 review P1-B: scalar-only Stage-2 facts for evidence rows.
 *
 * The persisted marker has three relevant post-cycle shapes:
 *   - pending review: { review: { attempts, reviewResult: { verdict, confidence, reason } } }
 *   - D6 terminal: { decision, reason, attempts, confidence, settledAt }
 *   - admitted pain: the review payload has been replaced by the pain event
 *     payload, which intentionally contains no classifier fields.
 *
 * For the admitted-pain shape, use the harness's measured classifier-call
 * trace captured before the marker payload was replaced. This is still
 * desensitized: only scalar outcomes are returned, never prompt/payload text.
 */
export function readMarkerFacts(payloadParsed, classifierCalls = []) {
  const payload = payloadParsed && typeof payloadParsed === 'object' ? payloadParsed : null;
  const pending = payload?.review ?? null;
  const pendingResult = pending?.reviewResult ?? null;
  const calls = Array.isArray(classifierCalls) ? classifierCalls : [];
  const lastVerdictCall = [...calls].reverse().find((call) =>
    call?.status === 'ok'
    && call.verdict
    && typeof call.verdict.type === 'string');
  const isD6Terminal = typeof payload?.decision === 'string';

  return {
    attempts: typeof payload?.attempts === 'number'
      ? payload.attempts
      : (typeof pending?.attempts === 'number' ? pending.attempts : (calls.length > 0 ? calls.length : null)),
    confidence: typeof payload?.confidence === 'number'
      ? payload.confidence
      : (typeof pendingResult?.confidence === 'number'
        ? pendingResult.confidence
        : (typeof lastVerdictCall?.verdict?.confidence === 'number' ? lastVerdictCall.verdict.confidence : null)),
    verdict: typeof pendingResult?.verdict === 'string'
      ? pendingResult.verdict
      : (typeof lastVerdictCall?.verdict?.type === 'string' ? lastVerdictCall.verdict.type : null),
    reason: typeof pendingResult?.reason === 'string'
      ? pendingResult.reason
      : (isD6Terminal && typeof payload?.reason === 'string'
        ? payload.reason
        : (typeof lastVerdictCall?.verdict?.reason === 'string'
          ? lastVerdictCall.verdict.reason
          : (typeof payload?.reason === 'string' ? payload.reason : null))),
  };
}

/** All admission markers (used by D6 idempotency/TTL checks). */
export function readAllMarkers(workspaceDir) {
  const db = openReadonly(workspaceDir);
  try {
    const rows = db.prepare('SELECT logical_observation_key, decision, reason, canonical_pain_id, task_payload_json, created_at, updated_at FROM governance_signal_admissions ORDER BY id').all();
    return rows.map((r) => ({
      logicalKey: r.logical_observation_key,
      decision: r.decision,
      reason: r.reason,
      canonicalPainId: r.canonical_pain_id,
      payload: parseJsonSafe(r.task_payload_json),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  } finally {
    db.close();
  }
}

export function readPainCount(workspaceDir) {
  const db = openReadonly(workspaceDir);
  try {
    return db.prepare('SELECT COUNT(*) AS n FROM pain_events').get()?.n ?? 0;
  } finally {
    db.close();
  }
}

function parseJsonSafe(text) {
  if (typeof text !== 'string') return null;
  try { return JSON.parse(text); } catch { return { unparseable: true }; }
}

/**
 * Run the REAL Stage-2 correction cycle (the exact function the production
 * workers call as their final step) until the marker reaches a terminal
 * decision, capturing per-cycle reports and per-call LLM measurements.
 *
 * classifierWrap must be the REAL classifier from createSignalClassifierForWorkspace.
 *
 * P1-3: NO aggregateBudgetMs / classificationTimeoutMs overrides are passed —
 * the production DEFAULTS (60s aggregate == 60s per classification) apply,
 * exactly like a real worker cycle. (The former explicit 120s budget masked
 * the D-DEF1 fractional-timeout defect; the fix is in production code and
 * covered by the host-runtime regression test + the fault-injection
 * post-fix regression.)
 */
export async function runStage2UntilTerminal({ workspaceDir, classifierWrap, maxCycles = 8 }) {
  const cycles = [];
  for (let i = 0; i < maxCycles; i += 1) {
    const report = await runStage2CorrectionCycle({
      workspaceDir,
      classifier: classifierWrap.fn,
      classifierState: 'used',
    });
    cycles.push({
      cycle: i + 1,
      ok: report.ok,
      claimed: report.claimed,
      admitted: report.admitted,
      resolvedNone: report.resolvedNone,
      abandoned: report.abandoned,
      stillPending: report.stillPending,
      skipped: report.skipped,
      expired: report.expired,
      durationMs: report.durationMs,
      ...(report.reason ? { reason: report.reason } : {}),
      degradations: report.degradations,
    });
    if (report.claimed === 0 || (report.stillPending === 0 && report.skipped === 0)) break;
    if (report.stillPending > 0 && report.skipped === 0 && report.claimed > 0) continue;
    if (report.stillPending === 0) break;
  }
  return cycles;
}

/**
 * Build the REAL classifier from the workspace's own config (production
 * resolution path) and wrap it with per-call latency/outcome measurement.
 * The wrapped function delegates to the real adapter call — nothing about
 * the request is altered.
 */
export function buildMeasuredClassifier(workspaceDir) {
  const resolution = createSignalClassifierForWorkspace(workspaceDir, {
    log: () => {},
  });
  if (!resolution.ok) {
    return { ok: false, readiness: resolution.readiness, reason: resolution.reason, nextAction: resolution.nextAction };
  }
  const realClassifier = resolution.classifier;
  const calls = [];
  const fn = async (text, options) => {
    const startedAt = Date.now();
    let result = null;
    let errorText = null;
    try {
      result = await realClassifier(text, options);
    } catch (error) {
      errorText = String(error).slice(0, 200);
    }
    const latencyMs = Date.now() - startedAt;
    calls.push({
      latencyMs,
      status: errorText !== null ? 'threw' : result === null ? 'no_verdict' : 'ok',
      timeout_ms: options?.timeoutMs ?? null,
      ...(result ? { verdict: { is_feedback: result.is_feedback, type: result.type, confidence: result.confidence, reason: result.reason } } : {}),
      ...(errorText ? { error: redactSecrets(errorText) } : {}),
    });
    return result;
  };
  return {
    ok: true,
    profile: resolution.profile,
    fn,
    calls,
    summary: () => {
      const total = calls.length;
      const okCalls = calls.filter((c) => c.status === 'ok');
      const latencies = okCalls.map((c) => c.latencyMs).sort((a, b) => a - b);
      const p95 = latencies.length === 0 ? null : latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95))];
      return {
        totalCalls: total,
        okCalls: okCalls.length,
        noVerdictCalls: calls.filter((c) => c.status === 'no_verdict').length,
        threwCalls: calls.filter((c) => c.status === 'threw').length,
        avgLatencyMs: okCalls.length === 0 ? null : Math.round(okCalls.reduce((s, c) => s + c.latencyMs, 0) / okCalls.length),
        p95LatencyMs: p95,
      };
    },
  };
}

/** Unique ids per sample so logical keys never collide. */
export function sampleIds(sampleId, index) {
  const hex = crypto.randomBytes(16).toString('hex');
  return {
    sessionId: `sess-${sampleId.toLowerCase()}-${hex.slice(0, 8)}`,
    turnId: `turn-${String(index).padStart(3, '0')}-${hex.slice(8, 24)}`,
  };
}
