/**
 * pd pain record command — Runtime v2 pain signal entry point.
 *
 * Uses PainToPrincipleService as the single write-side orchestration API.
 * PRI-642 (review blocker 1): the ingress semantic interpretation — origin,
 * bound/unbound correlation, provenance derivation, sentinel handling,
 * submit/degrade/refuse semantics and painIngress.v1 construction — comes
 * from the SHARED evaluator `evaluatePainIngress` in @principles/core
 * (the same authority the OpenClaw funnel uses). This adapter only does
 * host-specific ACQUISITION: read --session, validate it against this
 * workspace's trajectory.db, and collect raw evidence entries.
 *
 * Usage:
 *   pd pain record --reason <text> [--score N] [--source manual] [--workspace <path>] [--session <id>] [--host openclaw|codex|workbuddy] [--rollout-id <id> --host-turn-id <id>] [--json]
 *
 * PRI-743: `--host` makes host attribution explicit instead of assumed.
 * `--host openclaw` records the default attribution without the disclosure
 * warning. `--host codex` requires the caller to supply the REAL Codex
 * lineage — `--rollout-id` / `--host-turn-id`, with `--session` as the Codex
 * root session — because the shared ingress evaluator only writes
 * `host_kind=codex` for a bound correlation carrying the complete lineage
 * tuple (rc-6). The CLI never synthesises that tuple: an unverifiable Codex
 * attribution would be a PRI-642 recurrence in another shape (Evidence Over
 * Assumption). `--logical-key` overrides the derived observation key; a key
 * that does not embed the given rollout identity is refused by the evaluator
 * (lineage_mismatch). The correlation schema itself is NOT changed —
 * PainIngressCorrelationV1 bound branches only admit openclaw/codex.
 */
import {
  PainToPrincipleService,
  PrincipleTreeLedgerAdapter,
  isRuntimeConfigError,
  resolveDiagnosticianCapability,
  evaluatePainIngress,
  DEFAULT_PAIN_SCORE,
} from '@principles/core/runtime';
import type { PainIngressDecision, IngressEvidenceEntry, PainEvidenceEntry, PainCorrelation, PainEvidenceBundle, PainToPrincipleOutput } from '@principles/core/runtime';
import { resolveWorkspacePipelineHostDeps } from '@principles/host-runtime';
import { resolveWorkspaceDir } from '../resolve-workspace.js';
import { resolveRuntimeFromPdConfig } from '../services/resolve-runtime-from-pd-config.js';
import { loadPdConfig } from '../services/pd-config-loader.js';
import { findManagedPainInstall, sendNewLocalCliPain } from '../services/local-pain-journal.js';
import { acquireTrajectoryEvidenceFromDb, acquireCodexToolFailureEvidenceFromDb, acquireNativeToolFailureEvidence } from './build-trajectory-evidence.js';

interface RecordOptions {
  reason?: string;
  score?: number;
  source?: string;
  workspace?: string;
  json?: boolean;
  session?: string;
  wait?: boolean;
  /** PRI-743: explicit host attribution for a bound --session pain. */
  host?: string;
  /** PRI-743 follow-up: Codex rollout identity — required by --host codex. */
  rolloutId?: string;
  /** PRI-743 follow-up: Codex turn id — required by --host codex. */
  hostTurnId?: string;
  /** PRI-743 follow-up: Codex logical observation key override for --host codex. */
  logicalKey?: string;
  /** SPEC-CODEX-PAIN-CLOSURE-001 CR-02: explicit Owner statement (--owner-statement). */
  ownerStatement?: string;
}

function emitSessionBindingFailure(
  opts: RecordOptions,
  failure: { reason: string; message: string; nextAction: string },
): void {
  if (opts.json) {
    console.log(JSON.stringify({
      status: 'failed',
      reason: failure.reason,
      message: failure.message,
      nextAction: failure.nextAction,
    }, null, 2));
  } else {
    console.error(`Error: ${failure.message}`);
    console.error(`Reason: ${failure.reason}`);
    console.error(`Next action: ${failure.nextAction}`);
  }
  process.exit(1);
}

function toIngressEntry(entry: PainEvidenceEntry): IngressEvidenceEntry {
  // Trajectory evidence references observed behavior (owner messages,
  // assistant turns, tool-call failures) — behavior traces.
  return { kind: 'behavior_trace', sourceRef: entry.sourceRef, note: entry.note };
}

/**
 * PRI-642 (SPEC §7.3/§7.4, review blocker 1): build the report from this
 * adapter's host-specific facts and let the SHARED evaluator decide.
 *
 * Per-channel policy (SPEC §7.3/§8.2 vs OpenClaw):
 *
 * - explicit `--session` + acquisition available (real session + real entries):
 *     → cli_explicit_session + bound → submit with real evidence.
 * - explicit `--session` + acquisition unavailable with the binding VERIFIED
 *     (empty_trajectory / evidence-table-level evidence_read_failed — the
 *     sessions table was queried and DID contain the id; SPEC §8.2: binding
 *     failure and evidence failure are separate axes, a real session with
 *     unusable evidence is bound + unavailable, not unbound):
 *     → cli_explicit_session + bound → shared evaluator DEGRADES (row 4):
 *       submit with honest empty evidence; the admission gate owns what
 *       empty evidence is worth. PRI-783 Owner directive: a correct current
 *       session id is sufficient — empty evidence must not hard-refuse.
 * - explicit `--session` + acquisition unavailable with the binding
 *     UNVERIFIED (session_not_found / trajectory_unavailable / DB-open-level
 *     evidence_read_failed — SPEC §8.2's "real session" premise does not
 *     hold: the CLI verifies session ids against trajectory.db itself, so
 *     when that DB is missing or unopenable the id is unproven):
 *     → cli_explicit_session + unbound → shared evaluator REFUSES (row 5)
 *       before any LLM/task/candidate mutation. Claiming bound here would
 *       also let the observability writer persist the unverified id into a
 *       freshly created trajectory.db — laundering an unproven fact into
 *       future "evidence" (PRI-783 review P1, self-proving loop).
 * - no `--session` → unbound Owner report (matrix row 6) → submit with
 *   disclosure; no sentinel session, no placeholder evidence, no trajectory
 *   projection (the CLI skips observability when the ingress yields no
 *   bound session — SPEC §7.4).
 */
function resolveIngressDecision(
  input: { opts: RecordOptions; stateDir: string; workspaceDir: string; painId: string },
): { decision: PainIngressDecision; acquisitionDetail: string | null; acquisitionReason: string | null } {
  const { opts, stateDir, workspaceDir, painId } = input;
  const score = opts.score ?? DEFAULT_PAIN_SCORE;
  const base = {
    identity: { kind: 'manual_pain_id' as const, painId },
    painType: 'user_frustration' as const,
    source: opts.source ?? 'manual',
    reason: opts.reason ?? '',
    score,
  };

  if (opts.host === 'workbuddy' && opts.session && opts.logicalKey) {
    const acquired = acquireNativeToolFailureEvidence({stateDir, sessionId:opts.session, workspaceDir, host:'workbuddy'});
    const evidence: PainEvidenceBundle = acquired.status === 'available'
      ? { status: 'available', entries: acquired.entries.map(toIngressEntry) as [IngressEvidenceEntry, ...IngressEvidenceEntry[]] }
      : { status: 'unavailable', reason: acquired.reasonCode };
    const decision = evaluatePainIngress({
      ...base, origin: { kind: 'owner_manual', channel: 'cli_explicit_session' },
      correlation: { status: 'bound', hostKind: 'workbuddy', sessionId: opts.session, logicalObservationKey: opts.logicalKey },
      evidence,
    });
    return { decision, acquisitionDetail: null, acquisitionReason: null };
  }

  // PRI-743 follow-up: an explicit Codex attribution. The lineage ids are the
  // caller's (presence validated in handlePainRecord); the logical observation
  // key is derived with the SAME rule the Codex ingestion path uses
  // (codex-adapter admission.ts buildLiveCorrectionCandidate →
  // `codex|<rolloutIdentity>|<turnId>|user`) unless --logical-key overrides it.
  //
  // PRI-941 Option A (Owner-approved, supersedes the earlier "CLI cannot read
  // the Codex trajectory" stance): the CLI now consumes ONLY the already-
  // authorized `tool_calls` failure evidence (PRI-624 tool-governance surface)
  // via acquireCodexToolFailureEvidenceFromDb. Conversation tables
  // (user_turns / assistant_turns) are NEVER queried on this path — they
  // remain ingestion-exclusive behind the G2A consent boundary — and rollout
  // transcript files are never opened. A zero-failure set keeps the honest
  // unavailable degradation (reason now accurately reflects the cause), so the
  // shared evaluator still takes its bound+unavailable 'degrade' branch with
  // real lineage rather than fabricating evidence.
  if (opts.host === 'codex') {
    const rolloutIdentity = opts.rolloutId as string;
    const hostTurnId = opts.hostTurnId as string;
    const rootSessionId = opts.session as string;
    const correlation: PainCorrelation = {
      status: 'bound',
      hostKind: 'codex',
      rootSessionId,
      rolloutIdentity,
      logicalObservationKey: opts.logicalKey ?? `codex|${rolloutIdentity}|${hostTurnId}|user`,
      hostTurnId,
    };
    const acquisition = acquireCodexToolFailureEvidenceFromDb(stateDir, rootSessionId, workspaceDir);
    const evidence: PainEvidenceBundle = acquisition.status === 'available'
      ? {
          status: 'available',
          entries: acquisition.entries.map(toIngressEntry) as [IngressEvidenceEntry, ...IngressEvidenceEntry[]],
        }
      : { status: 'unavailable', reason: acquisition.reasonCode };
    const decision = evaluatePainIngress({
      ...base,
      origin: { kind: 'owner_manual', channel: 'cli_explicit_session' },
      correlation,
      evidence,
    });
    return {
      decision,
      // PRI-941 review P1 fix: acquisitionReason/Detail stay null on this
      // branch. The only downstream consumer is the refuse path's reason
      // override, and a codex refuse (e.g. logical-key lineage mismatch) is
      // NEVER caused by the acquisition — backfilling here would hijack the
      // operator-facing reason/nextAction with trajectory wording while the
      // warning text says lineage mismatch (review finding F1, with
      // regression test). Degradation wording flows through the evaluator's
      // own evidenceClass instead.
      acquisitionDetail: null,
      acquisitionReason: null,
    };
  }

  if (!opts.session) {
    // No --session: external unbound Owner report (matrix row 6). Allowed
    // by SPEC §7.4 with a disclosure warning; never claims host binding.
    const decision = evaluatePainIngress({
      ...base,
      origin: { kind: 'owner_manual', channel: 'external_cli_unbound' },
      correlation: { status: 'unbound', reason: 'external_cli' },
      evidence: { status: 'unavailable', reason: 'not_applicable_unbound' },
    });
    return { decision, acquisitionDetail: null, acquisitionReason: null };
  }

  // --session: SPEC §7.3/§8.2. Binding failure and evidence failure are
  // separate axes, and the acquisition result carries the binding fact
  // directly (PRI-783 review): 'verified' = the sessions table was queried
  // and DID contain the id; 'unverified' = missing/unopenable DB or absent
  // id. Only a VERIFIED binding may degrade to a bound submission (row 4);
  // an unverified one is refused (row 5) — claiming bound for an unverified
  // id would let the observability writer persist that id into a freshly
  // created trajectory.db (self-proving loop). Per-channel policy differs;
  // semantic authority is shared.
  const acquisition = acquireTrajectoryEvidenceFromDb(stateDir, opts.session, workspaceDir);
  if (acquisition.status === 'unavailable') {
    const { reasonCode, binding } = acquisition;
    if (binding === 'verified') {
      // empty_trajectory / evidence-table-level evidence_read_failed —
      // bound + unavailable (row 4): degrade to an honest empty-evidence
      // submission; the admission gate decides what empty evidence is worth.
      const decision = evaluatePainIngress({
        ...base,
        origin: { kind: 'owner_manual', channel: 'cli_explicit_session' },
        correlation: { status: 'bound', hostKind: 'openclaw', sessionId: opts.session },
        evidence: { status: 'unavailable', reason: reasonCode },
      });
      return { decision, acquisitionDetail: acquisition.detail, acquisitionReason: reasonCode };
    }
    // binding 'unverified' (session_not_found / trajectory_unavailable /
    // DB-open-level evidence_read_failed) — the binding claim could not be
    // validated: refuse (row 5) before any mutation.
    const decision = evaluatePainIngress({
      ...base,
      origin: { kind: 'owner_manual', channel: 'cli_explicit_session' },
      correlation: { status: 'unbound', reason: 'external_cli' },
      evidence: { status: 'unavailable', reason: 'not_applicable_unbound' },
    });
    if (decision.action === 'refuse') {
      return { decision, acquisitionDetail: acquisition.detail, acquisitionReason: reasonCode };
    }
  }

  // Available evidence: a real session with real entries — submit, bound.
  if (acquisition.status === 'available') {
    // PRI-743: host attribution is explicit when --host openclaw is given;
    // absent --host keeps the pre-PRI-743 'openclaw' default (validated and
    // disclosed by handlePainRecord — rc-9). --host codex never reaches this
    // point — it returns from its own branch above and must not read the
    // OpenClaw trajectory — so the bound correlation here is the openclaw shape.
    const hostKind = 'openclaw' as const;
    const decision = evaluatePainIngress({
      ...base,
      origin: { kind: 'owner_manual', channel: 'cli_explicit_session' },
      correlation: { status: 'bound', hostKind, sessionId: opts.session },
      evidence: { status: 'available', entries: acquisition.entries.map(toIngressEntry) as [IngressEvidenceEntry, ...IngressEvidenceEntry[]] },
    });
    return { decision, acquisitionDetail: null, acquisitionReason: null };
  }

  // Exhaustive — acquireTrajectoryEvidenceFromDb returns {available, unavailable}
  // only. Unavailable either returned above (degrade for verified bindings,
  // refuse for unverified ones); a future-added reason must be classified
  // explicitly here rather than silently degrading.
  const decision = evaluatePainIngress({
    ...base,
    origin: { kind: 'owner_manual', channel: 'cli_explicit_session' },
    correlation: { status: 'unbound', reason: 'external_cli' },
    evidence: { status: 'unavailable', reason: 'not_applicable_unbound' },
  });
  return { decision, acquisitionDetail: null, acquisitionReason: null };
}

export async function handlePainRecord(opts: RecordOptions): Promise<void> {
  // PRI-743: fail loud on an unknown --host before any mutation (cli-5/cli-6).
  if (opts.host !== undefined && opts.host !== 'openclaw' && opts.host !== 'codex' && opts.host !== 'workbuddy') {
    const message = `invalid --host: expected openclaw | codex | workbuddy, got ${opts.host}`;
    if (opts.json) {
      console.log(JSON.stringify({
        status: 'failed',
        reason: 'invalid_host_kind',
        message,
        nextAction: 'Pass --host openclaw or --host codex, or omit --host (defaults to openclaw).',
      }, null, 2));
    } else {
      console.error(`Error: ${message}`);
      console.error('Next action: pass --host openclaw or --host codex, or omit --host (defaults to openclaw).');
    }
    process.exit(1);
    return; // guard: test stubs of process.exit continue execution (cli-2-exit-stops)
  }

  if (opts.host === 'workbuddy') {
    const prefix = `wb|${opts.session}|`;
    if (!opts.session?.trim() || !opts.logicalKey?.startsWith(prefix) || !opts.logicalKey.slice(prefix.length).trim()
        || opts.rolloutId !== undefined || opts.hostTurnId !== undefined) {
      const message = 'WorkBuddy requires --session and its original --logical-key wb|<session>|<record>.';
      if (opts.json) console.log(JSON.stringify({status: 'failed', reason: 'workbuddy_lineage_required', message, nextAction: message}));
      else console.error(message);
      process.exit(1);
      return;
    }
  }

  // PRI-743 follow-up: --host codex must carry the REAL Codex lineage. The
  // shared ingress evaluator only attributes `host_kind=codex` to a bound
  // correlation holding the complete tuple (rootSessionId / rolloutIdentity /
  // logicalObservationKey / hostTurnId — rc-6); the CLI never synthesises that
  // tuple, because an unverifiable Codex attribution would itself be the
  // misattribution PRI-743 exists to remove. Missing lineage fails loud before
  // any mutation (cli-5/cli-6) — the caller owns those ids.
  if (opts.host === 'codex') {
    const missing: string[] = [];
    if (!opts.session) missing.push('--session <codex root session id>');
    if (!opts.rolloutId) missing.push('--rollout-id <codex rollout identity>');
    if (!opts.hostTurnId) missing.push('--host-turn-id <codex turn id>');
    if (missing.length > 0) {
      const message = `--host codex requires the real Codex lineage — missing ${missing.join(', ')}`;
      const nextAction = 'Pass --session <root session id> --rollout-id <rollout identity> --host-turn-id <turn id> so the pain carries verifiable Codex lineage, or use --host openclaw for OpenClaw-attributed sessions.';
      if (opts.json) {
        console.log(JSON.stringify({
          status: 'failed',
          reason: 'codex_lineage_required',
          message,
          nextAction,
        }, null, 2));
      } else {
        console.error(`Error: ${message}`);
        console.error(`Next action: ${nextAction}`);
      }
      process.exit(1);
      return; // guard: test stubs of process.exit continue execution (cli-2-exit-stops)
    }
  }

  if (!opts.reason) {
    console.error('Error: --reason <text> is required');
    console.error('Usage: pd pain record --reason <text> [--score N] [--source manual] [--workspace <path>] [--session <id>] [--host openclaw|codex|workbuddy] [--rollout-id <id> --host-turn-id <id>] [--json]');
    process.exit(1);
    return;
  }

  // Bug-P fix: enforce reason length limit to prevent oversized data entering the pipeline.
  // Consistent with pain-flood-simulation.ts (MAX_REASON_LENGTH = 500) and synthetic-baseline.ts.
  // CodeRabbit review fix: emit JSON on --json and stop execution after exit (cli-1, cli-2, cli-5).
  const MAX_REASON_LENGTH = 500;
  if (opts.reason.length > MAX_REASON_LENGTH) {
    if (opts.json) {
      console.log(JSON.stringify({
        status: 'failed',
        reason: 'reason_too_long',
        message: `--reason must be at most ${MAX_REASON_LENGTH} characters (got ${opts.reason.length})`,
        nextAction: 'Shorten the reason text or split it into multiple pain records.',
      }, null, 2));
    } else {
      console.error(`Error: --reason must be at most ${MAX_REASON_LENGTH} characters (got ${opts.reason.length})`);
      console.error('Next action: shorten the reason text or split it into multiple pain records.');
    }
    process.exit(1);
    return;
  }

  // SPEC-CODEX-PAIN-CLOSURE-001 CR-02: the explicit Owner statement. Non-empty,
  // at most 500 chars, REJECTED (never truncated) when longer. Only an
  // explicitly submitted statement may take this path — an AI-drafted reason
  // must never be copied into it.
  const MAX_OWNER_STATEMENT_CHARS = 500;
  if (opts.ownerStatement !== undefined) {
    const statement = opts.ownerStatement;
    if (statement.trim().length === 0) {
      if (opts.json) {
        console.log(JSON.stringify({ status: 'failed', reason: 'owner_statement_empty', message: '--owner-statement must be non-empty', nextAction: 'Submit the Owner verbatim words, or omit the flag.' }, null, 2));
      } else {
        console.error('Error: --owner-statement must be non-empty');
        console.error('Next action: submit the Owner verbatim words, or omit the flag.');
      }
      process.exit(1);
      return;
    }
    if (statement.length > MAX_OWNER_STATEMENT_CHARS) {
      if (opts.json) {
        console.log(JSON.stringify({ status: 'failed', reason: 'owner_statement_too_long', message: `--owner-statement must be at most ${MAX_OWNER_STATEMENT_CHARS} characters (got ${statement.length}); the Owner intent is never silently truncated`, nextAction: 'Shorten the statement and resubmit.' }, null, 2));
      } else {
        console.error(`Error: --owner-statement must be at most ${MAX_OWNER_STATEMENT_CHARS} characters (got ${statement.length})`);
        console.error('Next action: shorten the statement and resubmit — it is never silently truncated.');
      }
      process.exit(1);
      return;
    }
  }

  if (opts.score !== undefined && (isNaN(opts.score) || opts.score < 0 || opts.score > 100)) {
    if (opts.json) {
      console.log(JSON.stringify({
        status: 'failed',
        reason: 'score_invalid',
        message: '--score must be a number between 0 and 100',
        nextAction: 'Provide --score as an integer from 0 to 100, or omit it for the default (80).',
      }, null, 2));
    } else {
      console.error('Error: --score must be a number between 0 and 100');
      console.error('Next action: provide --score as an integer from 0 to 100, or omit it for the default (80).');
    }
    process.exit(1);
    return;
  }

  const workspaceDir = resolveWorkspaceDir(opts.workspace);
  const stateDir = `${workspaceDir}/.state`;
  const painId = `manual_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

  // PRI-642: run the SHARED ingress evaluator before any service/LLM/task
  // mutation; the decision (submit/degrade/refuse) is not made here.
  const { decision, acquisitionDetail, acquisitionReason } = resolveIngressDecision({ opts, stateDir, workspaceDir, painId });

  if (decision.action === 'refuse') {
    // SPEC §7.3: the CLI must surface the specific acquisition reason —
    // the shared evaluator produces the refuse decision; we map the
    // acquisition detail to the Operator reason. PRI-783: the evaluator's
    // generic next action suggests `pd pain record --session` — the exact
    // path that just failed — so every CLI acquisition refuse gets honest,
    // reason-specific guidance instead.
    const reason = opts.session !== undefined && acquisitionReason !== null
      ? acquisitionReason
      : decision.reasonCode;
    const detailSuffix = acquisitionDetail !== null ? ` (${acquisitionDetail})` : '';
    const nextAction =
      reason === 'session_not_found'
        ? 'Check the session id — it is not present in this workspace trajectory — or drop --session to record an unbound Owner report.'
        : reason === 'trajectory_unavailable'
          ? 'No trajectory.db exists in this workspace, so the session id could not be verified — point --workspace at the workspace that owns the session, or drop --session to record an unbound Owner report.'
          : reason === 'evidence_read_failed'
            ? 'The workspace trajectory could not be read, so the session id could not be verified — resolve access to .state/trajectory.db, or drop --session to record an unbound Owner report.'
            : decision.nextAction;
    emitSessionBindingFailure(opts, {
      reason,
      message: `${decision.warning}${detailSuffix}`,
      nextAction,
    });
    return;
  }

  const binding = decision.legacy;
  // SPEC §7.4: without a bound session the trajectory projection is skipped
  // (disclosed below) instead of fabricating the sentinel session 'cli'.
  const recordObservability = binding.sessionId !== undefined;

  const ledgerAdapter = new PrincipleTreeLedgerAdapter({ stateDir });
  // PRI-306: Load .pd/config.yaml for config-driven runtime binding
  const configResult = loadPdConfig(workspaceDir);
  if (!configResult.ok) {
    // ERR-009 / Runtime Contract Rule 9: fail loud with reason, don't silently swallow
    console.error(`Warning: .pd/config.yaml has errors — using defaults:`);
    for (const e of configResult.errors) {
      console.error(`  ${e.path}: ${e.reason}`);
      if (e.nextAction) console.error(`    nextAction: ${e.nextAction}`);
    }
  }
  const effectiveConfig = configResult.ok ? configResult.effective : configResult.defaults;

  // PRI-369 (graduated Batch 3): async by default; --wait forces synchronous diagnosis
  const asyncMode = !opts.wait;

  // SPEC-PD-PIPELINE-SPINE-001 §4.2 (PRI-1292 Phase 2A): the five host
  // collaborators come from the ONE assembly point — the trajectory reader and
  // the source-material gate share the SAME consent-ledger authorization
  // instance. The runtime `asyncMode` boolean still cannot be assigned to the
  // literal-narrowed union directly, so the two branches are constructed
  // explicitly (no `as` assertion); the SYNC branch carries the two mandatory
  // collaborators from the same deps object.
  const hostDeps = resolveWorkspacePipelineHostDeps({ workspaceDir, effectiveConfig });
  const baseServiceOptions = {
    workspaceDir,
    stateDir,
    ledgerAdapter,
    owner: 'pd-cli',
    autoIntakeEnabled: true,
    effectiveConfig,
    getEnvVar: (name: string) => process.env[name],
    intentDocReader: hostDeps.intentDocReader,
    telemetrySink: hostDeps.telemetrySink,
    isAutoPainSubmissionAuthorized: hostDeps.isAutoPainSubmissionAuthorized,
  };
  const service = new PainToPrincipleService(
    asyncMode
      ? { ...baseServiceOptions, asyncMode: true }
      : {
          ...baseServiceOptions,
          asyncMode: false,
          trajectoryTurnReader: hostDeps.trajectoryTurnReader,
          sourceMaterialAuthorization: hostDeps.sourceMaterialAuthorization,
        },
  );

  // Only the already enabled, unbound local async mode owns this sender.
  // Synchronous/default behavior, explicit host evidence/Owner assertions
  // and non-manual legacy callers keep their existing path unchanged.
  const useLocalReceipt = asyncMode && configResult.ok && opts.session === undefined && opts.host === undefined
    && opts.rolloutId === undefined && opts.hostTurnId === undefined && opts.logicalKey === undefined
    && opts.ownerStatement === undefined && (opts.source ?? 'manual') === 'manual'
    && Number.isInteger(opts.score ?? DEFAULT_PAIN_SCORE) && opts.reason.trim().length > 0;
  const localStart = Date.now();
  const managedInstall = useLocalReceipt ? findManagedPainInstall(workspaceDir) : null;
  const localReceipt = managedInstall === null ? null
    : await sendNewLocalCliPain(workspaceDir, { reason: opts.reason, score: opts.score ?? DEFAULT_PAIN_SCORE }, managedInstall);
  if (localReceipt !== null && localReceipt.state !== 'submitted') {
    const unknown = localReceipt.state === 'submit_unconfirmed';
    const message = unknown
      ? 'PD could not confirm this report yet. The background service can check it only under the original workspace authorization; do not submit it again yet.'
      : localReceipt.state === 'not_prepared'
        ? 'PD could not prepare this report. Nothing was submitted.'
        : 'PD did not accept this report under the current workspace settings.';
    if (opts.json) console.log(JSON.stringify({
      status: unknown ? 'submit_unconfirmed' : 'failed',
      reason: localReceipt.state === 'refused' ? localReceipt.reason : localReceipt.state,
      message,
    }, null, 2));
    else console.error(message);
    process.exitCode = 1;
    return;
  }
  async function emitLocalReceipt(text: string, acknowledge: () => void): Promise<void> {
    // A queued Node write is not a flushed receipt. If the stream refuses
    // the write, retain the original operation for the check, not a re-record.
    const flushed = await new Promise<boolean>((resolve) => {
      const { stdout } = process;
      let done = false;
      const finish = (written: boolean, listener: () => void): void => {
        if (done) return;
        done=true;
        if (written) stdout.off('error', listener);
        // Node may emit the corresponding stream error after its failing
        // write callback. Keep a listener for that turn to prevent a crash.
        else setImmediate(() => stdout.off('error',listener));
        resolve(written);
      };
      const onError = function onError(): void { finish(false,onError); };
      stdout.once('error',onError);
      try { stdout.write(text + '\n', (error) => finish(error === null || error === undefined,onError)); }
      catch { finish(false,onError); }
    });
    if (flushed) acknowledge();
    else {
      console.error('PD saved the report but could not display its receipt. Do not submit it again.');
      process.exitCode=1;
    }
  }
  function acceptedLocalReceipt(receipt: Extract<NonNullable<typeof localReceipt>, {state:'submitted'}>): PainToPrincipleOutput {
    const { painId: acceptedPainId, taskId } = receipt.acceptance;
    const capability = resolveDiagnosticianCapability(effectiveConfig);
    return {
      status: 'submitted', painId: acceptedPainId, taskId,
      candidateIds: [], ledgerEntryIds: [], observabilityWarnings: [],
      latencyMs: Date.now() - localStart,
      message: `Diagnosis submitted. Use 'pd task show ${taskId}' to check progress.`,
      ...(!capability.available ? { nextAction: capability.nextAction, failureCategory: 'capability_disabled' as const } : {}),
    };
  }
  const result = localReceipt !== null ? acceptedLocalReceipt(localReceipt) : await service.recordPain({
    painId,
    painType: 'user_frustration',
    source: opts.source ?? 'manual',
    reason: opts.reason,
    score: opts.score ?? DEFAULT_PAIN_SCORE,
    sessionId: binding.sessionId,
    agentId: 'pd-cli',
    provenance: binding.provenance,
    hostKind: binding.hostKind,
    evidence: binding.evidence,
    ...(opts.ownerStatement !== undefined
      ? { correctionEvidence: { text: opts.ownerStatement, classification: 'owner_statement' as const, channel: 'cli_owner_statement' as const, ...(binding.sessionId !== undefined ? { sessionId: binding.sessionId } : {}) } }
      : {}),
    recordObservability,
    painIngress: binding.painIngress,
  });

  if (result.status === 'failed' && result.failureCategory === 'config_missing') {
    const { result: config } = resolveRuntimeFromPdConfig(workspaceDir);
    const configError = isRuntimeConfigError(config)
      ? { reason: config.reason, message: config.message, nextAction: config.nextAction }
      : {
          reason: 'config_missing',
          message: 'The current diagnostician profile resolves, but the diagnosis failed configuration checks.',
          nextAction: 'Check the workspace .pd/config.yaml and run pd runtime probe for this workspace.',
        };

    if (opts.json) {
      console.log(JSON.stringify({
        status: 'failed',
        painId: result.painId,
        taskId: result.taskId,
        failureCategory: result.failureCategory,
        message: result.message,
        configError,
      }, null, 2));
    } else {
      console.error('Error: Pain signal failed');
      if (result.message) console.error(`  Details: ${result.message}`);
      console.error(`  Config resolution: ${configError.reason}`);
      console.error(`  ${configError.message}`);
      console.error(`  nextAction: ${configError.nextAction}`);
    }
    process.exit(1);
    return;
  }

  // PRI-642 (SPEC §12.1.6): generated-but-unadmitted candidates must never
  // read as completed internalization — surface the admission disposition.
  const admissionDecisions = result.admissionResults?.map(r => r.admission.decision) ?? [];
  const admittedCount = admissionDecisions.filter(d => d === 'admitted').length;
  const gatedWarning = result.status === 'succeeded'
    && result.candidateIds.length > 0
    && admittedCount === 0
    ? `admitted: 0 of ${result.candidateIds.length} candidates (all gated — needs_evidence/deferred); `
      + 'nothing was internalized. See admissionResults for per-candidate reasons; add --session evidence or Owner context to raise confidence above the admission threshold.'
    : null;
  // PRI-642: the ingress decision's own disclosures (degrade warning /
  // unbound context_unbound warning) are surfaced to the operator.
  const decisionWarnings = decision.action === 'degrade'
    ? [`${decision.warning} Next action: ${decision.nextAction}`]
    : decision.action === 'submit'
      ? decision.warnings
      : [];
  const cliWarnings = [...decisionWarnings, gatedWarning].filter((w): w is string => w !== null && w !== undefined);

  // PRI-743: the pre-existing 'openclaw' default is an assumption, not
  // evidence — disclose it whenever it actually applies (rc-9), so host
  // attribution can never silently distort PRI-743-style host comparisons.
  // Unbound reports (no --session) keep host_kind NULL: they carry no host
  // trace at all, so labelling them 'openclaw' would be a fresh misattribution
  // rather than a compatibility default.
  const hostDefaultWarning = binding.sessionId !== undefined && opts.host === undefined
    ? 'host kind not specified, defaulting to openclaw; pass --host codex with --rollout-id/--host-turn-id to attribute this pain to the Codex host.'
    : null;
  if (hostDefaultWarning !== null) cliWarnings.push(hostDefaultWarning);

  if (opts.json) {
    const out: Record<string, unknown> = { ...result };
    // PRI-743: surface the effective host attribution explicitly in --json
    // (machine consumers doing host comparisons must not re-derive it).
    if (binding.sessionId !== undefined) {
      out.hostAttribution = binding.hostKind;
    }
    // Ensure nextAction is present for actionable states
    if (out.status === 'submitted') {
      if (!out.nextAction) {
        out.nextAction = `pd diagnose run --task-id ${out.taskId} --workspace "${workspaceDir}" --runtime pi-ai --json`;
      }
      if (!out.reason) {
        out.reason = out.message;
      }
    }
    // PRI-570: async submission has NO automatic consumer — the
    // internalization auto-consumer's runner kinds (dreamer..rollout_reviewer)
    // do not include 'diagnostician', so a submitted task stays pending until
    // the owner runs the diagnose command. Never let that stay implicit (rc-9).
    // PRI-642: unbound/gated disclosures join the same warnings channel.
    const submittedWarning = out.status === 'submitted'
      ? localReceipt !== null
        ? `Diagnosis may stay pending without an active worker. Keep this receipt; use ${out.nextAction} for the existing report rather than submit again.`
        : 'Async mode: no background consumer picks up diagnostician tasks. '
          + `Run ${out.nextAction} or the pain signal will remain pending indefinitely. `
          + 'Use --wait to diagnose synchronously instead.'
      : null;
    const allWarnings = [...cliWarnings];
    if (opts.ownerStatement !== undefined) {
      allWarnings.push('owner_statement: 经 CLI 显式提交的 Owner 陈述（未经独立验证）——仅满足空输入证据的准入条件，不降低置信度、复用、类型与 Owner 审批等其他门禁。');
    }
    if (submittedWarning !== null) allWarnings.unshift(submittedWarning);
    if (allWarnings.length > 0) {
      out.warning = allWarnings.join(' ');
      out.warnings = allWarnings;
    }
    if (localReceipt !== null) await emitLocalReceipt(JSON.stringify(out,null,2),localReceipt.acknowledge);
    else console.log(JSON.stringify(out, null, 2));
    if (result.status !== 'succeeded' && result.status !== 'skipped' && result.status !== 'retried' && result.status !== 'submitted') {
      process.exit(1);
      return;
    }
  } else {
    if (result.status === 'succeeded') {
      console.log('[OK] Pain signal recorded via PainToPrincipleService');
      console.log(`   Pain ID: ${result.painId}`);
      console.log(`   Task ID: ${result.taskId}`);
      if (result.runId) console.log(`   Run ID: ${result.runId}`);
      if (result.artifactId) console.log(`   Artifact ID: ${result.artifactId}`);
      if (result.candidateIds.length > 0) console.log(`   Candidate IDs: ${result.candidateIds.join(', ')}`);
      if (result.ledgerEntryIds.length > 0) console.log(`   Ledger Entry IDs: ${result.ledgerEntryIds.join(', ')}`);
      if (result.progress && result.progress.seededTaskIds.length > 0) {
        console.log(`   Seeded Task IDs: ${result.progress.seededTaskIds.join(', ')}`);
      }
      console.log(`   Reason: ${opts.reason}`);
      console.log(`   Score: ${opts.score ?? DEFAULT_PAIN_SCORE}`);
      console.log(`   Source: ${opts.source ?? 'manual'}`);
      console.log(`   Workspace: ${workspaceDir}`);
      if (binding.sessionId) {
        console.log(`   Session: ${binding.sessionId} (bound, host=${binding.hostKind}, ${binding.evidence.length} evidence entries)`);
      } else {
        console.log('   Session: unbound (Owner report; no trajectory evidence)');
      }
      if (result.admissionResults && result.admissionResults.length > 0) {
        console.log(`   Admission: ${admittedCount} of ${result.admissionResults.length} candidates admitted`);
        for (const r of result.admissionResults) {
          console.log(`     - ${r.candidateId}: ${r.admission.decision} (${r.admission.reason})`);
        }
      }
      if (result.latencyMs !== undefined) console.log(`   Latency: ${result.latencyMs}ms`);
      for (const w of cliWarnings) {
        console.warn(`   ⚠️  ${w}`);
      }
      // PRI-939 review fix (Codex P1): text-mode operators must also see the
      // bridge's degradation notes (semantic reuse evaluation unavailable) —
      // previously only `--json` carried them.
      for (const w of result.observabilityWarnings ?? []) {
        console.warn(`   ⚠️  ${w}`);
      }
      console.log(`\nDiagnostician pipeline running. Check progress with:`);
      console.log(`   pd task show ${result.taskId} --workspace "${workspaceDir}"`);
    } else if (result.status === 'submitted') {
      const lines = [
        '[SUBMITTED] Pain signal submitted for async diagnosis',
        `   Pain ID: ${result.painId}`,
        `   Task ID: ${result.taskId}`,
        '   Status: submitted',
      ];
      if (localReceipt !== null) await emitLocalReceipt(lines.join('\n'),localReceipt.acknowledge);
      else for (const line of lines) console.log(line);
      // PRI-570: no background consumer picks up diagnostician tasks — say so
      // explicitly instead of implying async diagnosis happens on its own (rc-9).
      if (localReceipt !== null) {
        console.error('   Diagnosis may stay pending without an active worker. Keep this receipt; do not submit again.');
        console.error(`   To continue the existing report: pd diagnose run --task-id ${result.taskId} --workspace "${workspaceDir}" --runtime pi-ai`);
      } else {
        console.error('   WARNING: async mode has no automatic consumer for diagnostician tasks.');
        console.error(`   Run: pd diagnose run --task-id ${result.taskId} --workspace "${workspaceDir}" --runtime pi-ai`);
        console.error('   Or re-record with --wait to diagnose synchronously. Without this, the task stays pending indefinitely.');
      }
    } else if (result.status === 'skipped') {
      console.log(`[SKIP] Task already in progress: ${result.message ?? 'unknown'}`);
      console.log(`   Pain ID: ${result.painId}`);
      console.log(`   Task ID: ${result.taskId}`);
    } else if (result.status === 'retried') {
      console.log(`[RETRY] Task retried: ${result.message ?? 'unknown'}`);
      console.log(`   Pain ID: ${result.painId}`);
      console.log(`   Task ID: ${result.taskId}`);
    } else {
      console.error('[FAIL] Pain signal failed:', result.message);
      process.exit(1);
      return;
    }
  }
}
