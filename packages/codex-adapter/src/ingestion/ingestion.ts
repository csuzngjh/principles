import fs from 'node:fs';
import { classifyCodexVersion } from './codex-version.js';
/**
 * Codex conversation ingestion orchestrator (Codex Governance Closure
 * Slice A; SPEC rev 2 §7/§9/§17; PRI-1171 P1 seam migration).
 *
 * Called by pd-hook ONLY after `host.codex` is enabled and Codex
 * conversation-ingestion consent is granted — the gate check happens before
 * any transcript filesystem I/O, so non-granted consent means this module is
 * never entered and the transcript boundary receives zero calls (SPEC §10
 * hard privacy invariant, proven by a port spy test).
 *
 * Responsibilities: extract validated ingestion fields from the raw hook
 * payload (Codex protocol facts live in the adapter, not host-runtime), and
 * run the transcript delta through the host-neutral
 * `runConversationIngestion` pipeline with the Codex source adapter
 * (locate/decode/version guard live in transcript-source.ts; the pipeline
 * owns checkpoint, TOCTOU mapping, stop classification, and the store
 * commit). Verified tool outcomes ride the pipeline's pre-ingest hook so a
 * write failure still holds the checkpoint (CR-01 ordering).
 *
 * Stop (`turn_complete`) is the turn-complete ingestion trigger (G1 §2);
 * live `UserPromptSubmit`/`PostToolUse` contribute live observations that
 * the transcript replay later converges with (SPEC §10 source precedence).
 */
import type { HostEventKind } from '@principles/core/host';
import * as hostRuntime from '@principles/host-runtime';
import {
  CODEX_INGESTION_DISCLOSURE_VERSION,
  ingestGovernanceObservations,
  readConversationIngestionConsent,
  withCurrentConversationConsentGeneration,
  recordVerifiedToolOutcomes,
  resolveTextPolicy,
  type ConversationIngestionOutcome,
  type GovernanceObservationInput,
  type GovernanceSignalCandidate,
  type TextPolicy,
  type VerifiedToolOutcomeInput,
  type TranscriptDelta,
  type TranscriptPort,
} from '@principles/host-runtime';
import { createNodeTranscriptPort } from './transcript-decoder.js';
import { createCodexTranscriptSource } from './transcript-source.js';
import { resolveCodexHome } from './codex-home.js';
import { validateCodexTranscriptPath } from './transcript-path.js';
import { extractFields, type PayloadFields } from './ingestion-fields.js';
import { buildLiveCorrectionCandidate } from './admission.js';

export interface CodexIngestionOptions {
  readonly workspaceDir: string;
  readonly env?: { CODEX_HOME?: string | undefined };
  readonly now?: Date;
  readonly port?: TranscriptPort;
}

export type CodexIngestionOutcome =
  | {
    status: 'ok'; inserted: number; enriched: number; duplicates: number; warnings: readonly string[]; lagBytes: number;
    /** Live admission only; Stop/catch-up assess transcript corrections atomically at commit. */
    readonly admissionCandidates: readonly GovernanceSignalCandidate[];
    readonly rolloutIdentity: string;
  }
  | { status: 'degraded'; reason: string; nextAction: string; warnings: readonly string[] };

let activePort: TranscriptPort | null = null;

/** Test seam: inject/inspect the transcript filesystem boundary (zero-read proofs). */
export function setCodexTranscriptPortForTest(port: TranscriptPort | null): void {
  activePort = port;
}

function activeTranscriptPort(options: CodexIngestionOptions): TranscriptPort {
  return options.port ?? activePort ?? createNodeTranscriptPort();
}

/**
 * PRI-1179: the consent-tiered `visible_text` bound for Codex. The full tier is
 * reachable ONLY from a record that is `granted` against the CURRENT frozen
 * disclosure (`CODEX_INGESTION_DISCLOSURE_VERSION`); an absent, unreadable,
 * revoked or older-disclosure record resolves to the bounded tier. An
 * unreadable ledger resolves narrow on purpose — the health surface reports the
 * malformed record loudly, and no content is lost by staying bounded.
 */
function resolveCodexTextPolicy(workspaceDir: string): TextPolicy {
  const read = readConversationIngestionConsent(workspaceDir, 'codex');
  const record = read.ok ? read.record : null;
  return resolveTextPolicy(
    { decision: record?.decision ?? 'not_present', disclosureVersion: record?.disclosureVersion ?? null },
    CODEX_INGESTION_DISCLOSURE_VERSION,
  );
}

interface LiveObservationArgs {
  readonly fields: PayloadFields;
  readonly rolloutIdentity: string;
  readonly workspaceDir: string;
  readonly now: Date;
}

function ingestLiveObservation({ fields, rolloutIdentity, workspaceDir, now }: LiveObservationArgs): CodexIngestionOutcome {
  const nowIso = now.toISOString();
  let observation: GovernanceObservationInput | null = null;
  if (fields.turnId !== null && fields.prompt !== null) {
    observation = {
      hostKind: 'codex',
      rolloutIdentity,
      rootSessionId: fields.sessionId,
      hostTurnId: fields.turnId,
      kind: 'user_turn',
      logicalObservationKey: `codex|${rolloutIdentity}|${fields.turnId}|user`,
      visibleText: fields.prompt,
      source: 'live_hook',
      completeness: 'complete',
      observedAt: nowIso,
    };
  } else if (fields.turnId !== null && fields.toolUseId !== null) {
    observation = {
      hostKind: 'codex',
      rolloutIdentity,
      rootSessionId: fields.sessionId,
      hostTurnId: fields.turnId,
      kind: 'tool_call',
      logicalObservationKey: `codex|${rolloutIdentity}|${fields.toolUseId}`,
      toolUseId: fields.toolUseId,
      toolFacts: {
        toolName: fields.toolName,
        params: fields.toolInput ?? null,
        result: fields.toolResponse ?? null,
      },
      source: 'live_hook',
      completeness: 'complete',
      observedAt: nowIso,
    };
  }
  if (observation === null) {
    return { status: 'degraded', reason: 'transcript_path_invalid', nextAction: 'the live event lacks turn/prompt/tool identity; no observation was written.', warnings: [] };
  }
  const result = ingestGovernanceObservations({
    workspaceDir,
    // PRI-1179 P1: the LIVE path must apply the same consent-tiered bound as
    // the transcript replay. A narrower live bound stores a truncated
    // user_turn, and the replay then sees a content mismatch on the same
    // logical key — a lineage conflict that stalls the checkpoint forever.
    maxVisibleTextChars: resolveCodexTextPolicy(workspaceDir).maxChars,
    observations: [observation],
    now,
  });
  if (!result.ok) return { status: 'degraded', reason: result.reason ?? 'governance_write_failed', nextAction: result.nextAction ?? 'inspect the workspace trajectory database.', warnings: result.warnings };
  // Slice B: hand the live observation to the admission pass as a normalized
  // candidate (SPEC §12) — the caller (pd-hook) runs detection/admission.
  // Phase A: tool-call observations stay technical trajectory only; they never
  // become a behavioral-deviation Pain candidate by themselves.
  const candidate = observation.kind === 'user_turn'
    ? buildLiveCorrectionCandidate({ fields, rolloutIdentity })
    : null;
  return {
    status: 'ok', inserted: result.inserted, enriched: result.enriched, duplicates: result.duplicates, warnings: result.warnings, lagBytes: 0,
    admissionCandidates: candidate !== null ? [candidate] : [],
    rolloutIdentity,
  };
}

interface TranscriptDeltaArgs {
  readonly fallbackRootSessionId: string;
  /** Raw transcript path from the hook payload / checkpoint resolution — the source adapter revalidates it. */
  readonly transcriptPath: string | null;
  readonly workspaceDir: string;
  readonly env: { CODEX_HOME?: string | undefined };
  readonly now: Date;
  readonly port: TranscriptPort;
}

/** Exact Operator-facing degradation texts the Codex CLI vocabulary owns (quarantine commands etc.). */
const CODEX_PIPELINE_DEGRADE_TEXTS = {
  readFailedNextAction: 'verify the transcript file still exists and is a regular file inside the Codex sessions root.',
  checkpointInconsistentNextAction: 'the transcript is shorter than the committed checkpoint; quarantine the stale rollout records via `pd codex ingest quarantine` or re-ingest from a fresh rollout.',
  malformedNextAction: 'the record is stable-invalid; quarantine this record via `pd codex ingest quarantine` (dry-run default). Later records remain as lag.',
  oversizedNextAction: 'a single transcript record exceeds the bounded-read window; inspect the rollout file.',
} as const;

/**
 * SPEC-CODEX-PAIN-CLOSURE-001 CR-01: project decoded CommandExecution facts
 * onto the shared verified-outcome upgrade. The transcript's model-level call
 * name for the shell tool is `exec` while the PostToolUse hook names it
 * `Bash` (g1 fixture 04-post-tool-use.json ↔ normal-tool-final-turn.jsonl,
 * same tool_use_id) — the host-specific mapping stays here in the adapter.
 */
function collectVerifiedToolOutcomes(observations: readonly GovernanceObservationInput[]): VerifiedToolOutcomeInput[] {
  const outcomes: VerifiedToolOutcomeInput[] = [];
  for (const observation of observations) {
    if (observation.kind !== 'tool_call' || observation.toolUseId === undefined) continue;
    const facts = observation.toolFacts;
    if (typeof facts !== 'object' || facts === null || Array.isArray(facts)) continue;
    const {exitCode} = (facts as Record<string, unknown>);
    if (typeof exitCode !== 'number' || !Number.isInteger(exitCode)) continue;
    const rawName = (facts as Record<string, unknown>).toolName;
    // Codex may call the shell Bash in PreToolUse and exec_command in
    // the transcript. FIFO proximity alone cannot establish that alias.
    const exactShell = rawName === 'exec_command' && observation.toolUseId.length > 0
      && observation.transcriptToolCallId === observation.toolUseId;
    const toolName = exactShell || rawName === 'exec' || typeof rawName !== 'string' || rawName.length === 0 ? 'Bash' : rawName;
    const {stdout} = (facts as Record<string, unknown>);
    const {stderr} = (facts as Record<string, unknown>);
    const previewParts: string[] = [];
    if (typeof stderr === 'string' && stderr.length > 0) previewParts.push(stderr);
    if (typeof stdout === 'string' && stdout.length > 0) previewParts.push(stdout);
    const factRecord = facts as Record<string, unknown>;
    const rawCommand = factRecord.command;
    // The transcript stores the physical process argv (often a shell wrapper),
    // while the live Bash hook receives the semantic command string. Project the
    // transcript fact to the live shape; for wrapper argv the semantic command is
    // the final argument in the Codex fixture contract.
    const liveShapeCommand = Array.isArray(rawCommand) && rawCommand.every((part) => typeof part === 'string')
      ? rawCommand[rawCommand.length - 1]
      : rawCommand;
    outcomes.push({
      toolUseId: observation.toolUseId,
      ...(observation.hostTurnId !== undefined ? { hostTurnId: observation.hostTurnId } : {}),
      toolName,
      params: liveShapeCommand !== undefined ? { command: liveShapeCommand } : undefined,
      exitCode,
      ...(previewParts.length > 0 ? { outputPreview: previewParts.join('\n') } : {}),
    });
  }
  return outcomes;
}

/**
 * CR-01 rides the pipeline's pre-ingest hook: upgrade text-only live
 * observations with the host-verified exit codes BEFORE the checkpoint
 * advances, so a write failure holds the delta and the next Stop retries
 * instead of silently losing the verified facts.
 */
function codexVerifiedOutcomesPreIngest({ workspaceDir, delta, now: _now }: { workspaceDir: string; delta: TranscriptDelta; now: Date }): { ok: true } | { ok: false; reason: string; nextAction: string } {
  const verifiedOutcomes = collectVerifiedToolOutcomes(delta.observations);
  if (verifiedOutcomes.length === 0) return { ok: true };
  // SPEC-RULECODE-HOST-PROMOTION-001 R2: stamp the producing host on the
  // inserted rows so attribution-aware readers can prove provenance.
  const rootSessionId = delta.rollout.rootSessionId ?? '';
  const verified = recordVerifiedToolOutcomes({ workspaceDir, sessionId: rootSessionId, outcomes: verifiedOutcomes, hostKind: 'codex' });
  const failed = verified.find((result) => result.status === 'unavailable');
  if (failed !== undefined) {
    const reason = failed.reason === 'trajectory_db_not_found' ? 'verified_outcome_db_unavailable' : `verified_outcome_write_failed:${failed.reason.split(':', 2)[1] ?? ''}`;
    return { ok: false, reason, nextAction: 'inspect the workspace trajectory database; the transcript checkpoint was NOT advanced, the next Stop retries this delta.' };
  }
  return { ok: true };
}

/**
 * PRI-1262: live and catch-up ingestion reuse the FORMAL consent judgment —
 * the same v3 ledger `pd health` reads (`readConversationIngestionConsent`).
 * The PRI-1171 phasing invariant 'granted' made the runtime ingest even when
 * health reported `flag_on_without_grant`; now a missing / revoked / failed
 * record degrades with `consent_not_granted:<decision>` BEFORE any transcript
 * read, so runtime and health can no longer disagree. An unreadable ledger
 * resolves to 'not_present' (fail closed — nothing is read).
 */
function resolveCodexConsentGate(workspaceDir: string): { decision: 'granted' | 'pending' | 'revoked' | 'failed' | 'not_present' } {
  const read = readConversationIngestionConsent(workspaceDir, 'codex');
  const record = read.ok ? read.record : null;
  return { decision: record?.decision ?? 'not_present' };
}

function ingestTranscriptDelta({ fallbackRootSessionId, transcriptPath, workspaceDir, env, now, port }: TranscriptDeltaArgs): CodexIngestionOutcome {
  // Mixed runtime components cannot silently advance an old checkpoint without
  // the new atomic handoff. Refuse before decoding or writing observations.
  if (typeof hostRuntime.runCodexTranscriptIngestion !== 'function') {
    return { status: 'degraded', reason: 'codex_ingestion_runtime_requires_update',
      nextAction: 'Update the installed PD runtime as one cohort, then retry the transcript.', warnings: [] };
  }
  const consent = resolveCodexConsentGate(workspaceDir);
  const grant = consent.decision === 'granted'
    ? withCurrentConversationConsentGeneration(workspaceDir, ['codex'], generation =>
      ({ generation, textPolicy: resolveCodexTextPolicy(workspaceDir) }))
    : null;
  const outcome: ConversationIngestionOutcome = hostRuntime.runCodexTranscriptIngestion({
    workspaceDir,
    source: createCodexTranscriptSource({ env, fallbackRootSessionId, now }),
    session: { sessionId: fallbackRootSessionId },
    // Let the shared locator record a missing Stop path. It never discovers
    // other sessions or creates a checkpoint when the hint is absent.
    hints: transcriptPath === null ? {} : { transcriptPath },
    // The host.codex gate is checked by pd-hook / catch-up BEFORE this module
    // is entered; the consent LEDGER gate below is the PRI-1262 formal judgment.
    flags: { ingestionEnabled: true },
    consent: grant !== null ? consent : { decision: consent.decision === 'granted' ? 'failed' : consent.decision },
    // PRI-1179: the STORED TEXT bound is a separate fact from the gate above —
    // it comes from the recorded v3 consent record, so a stale disclosure or a
    // revoke can only ever narrow what is stored, never widen it.
    ...(grant !== null ? { textPolicy: grant.textPolicy } : {}),
    now,
    port,
    degradeTexts: CODEX_PIPELINE_DEGRADE_TEXTS,
    preIngest: codexVerifiedOutcomesPreIngest,
  }, grant?.generation);
  if (outcome.status === 'degraded') {
    return outcome;
  }
  return {
    status: 'ok',
    inserted: outcome.inserted,
    enriched: outcome.enriched,
    duplicates: outcome.duplicates,
    warnings: outcome.warnings,
    lagBytes: outcome.lagBytes,
    // Transcript Stage 1 already landed in the observation transaction. Keep
    // the hook's existing deferred candidate shape for live observations only.
    admissionCandidates: [],
    rolloutIdentity: outcome.sessionIdentity,
  };
}

export function ingestCodexConversation(rawPayload: unknown, kind: HostEventKind, options: CodexIngestionOptions): CodexIngestionOutcome {
  const fields = extractFields(rawPayload);
  if (fields === null || fields.sessionId.length === 0) {
    return { status: 'degraded', reason: 'transcript_path_invalid', nextAction: 'the hook payload lacks the required Codex identity fields.', warnings: [] };
  }
  const now = options.now ?? new Date();

  if (kind === 'before_prompt_build' || kind === 'after_tool_call') {
    if (fields.transcriptPath === null) {
      return { status: 'degraded', reason: 'transcript_unavailable', nextAction: 'Codex supplied no transcript for this event; nothing is read or fabricated.', warnings: [] };
    }
    // PRI-1262 review fix (2026-11-18): the live path used to write the user
    // prompt (and tool facts) WITHOUT the formal consent ledger judgment,
    // contradicting this module's own contract comment — a revoked / pending /
    // failed / absent ledger still captured the prompt as a bounded
    // `user_turn`. Now the SAME `resolveCodexConsentGate` verdict the catch-up
    // path applies gates the live write too: not granted → degrade with
    // `consent_not_granted:<decision>` BEFORE any observation is stored.
    const consent = resolveCodexConsentGate(options.workspaceDir);
    if (consent.decision !== 'granted') {
      return {
        status: 'degraded',
        reason: `consent_not_granted:${consent.decision}`,
        nextAction: 'conversation ingestion consent is not granted for this workspace; grant it via the PD consent flow (or re-grant after revoke) before live PD behavior is captured.',
        warnings: [],
      };
    }
    // Live observations key on the rollout identity derived from the SAME
    // validated transcript reference the Stop replay later converges with
    // (SPEC §10) — validate here exactly as before the seam migration.
    const home = resolveCodexHome(options.env);
    if (!home.ok) return { status: 'degraded', reason: home.reason, nextAction: home.nextAction, warnings: [] };
    const validated = validateCodexTranscriptPath(fields.transcriptPath, home.home);
    if (!validated.ok) return { status: 'degraded', reason: validated.reason, nextAction: validated.nextAction, warnings: [] };
    return ingestLiveObservation({ fields, rolloutIdentity: validated.rolloutIdentity, workspaceDir: options.workspaceDir, now });
  }
  return ingestTranscriptDelta({
    fallbackRootSessionId: fields.sessionId,
    transcriptPath: fields.transcriptPath,
    workspaceDir: options.workspaceDir,
    env: options.env ?? {},
    now,
    port: activeTranscriptPort(options),
  });
}

export interface CodexTranscriptFromPathArgs {
  readonly workspaceDir: string;
  /** Absolute transcript path (catch-up resolves it by exact rollout identity before calling). */
  readonly transcriptPath: string;
  /** Fallback root session when neither the transcript nor the checkpoint carries one. */
  readonly fallbackRootSessionId: string;
  readonly env?: { CODEX_HOME?: string | undefined };
  readonly now?: Date;
  readonly port?: TranscriptPort;
}

/**
 * PRI-624 (Slice C): bounded incremental ingest of one known rollout from its
 * durable checkpoint, driven by an explicit transcript path instead of a live
 * hook payload. The path is re-authorized through the same
 * `validateCodexTranscriptPath` containment + post-open identity contract the
 * hook path uses (SPEC §9) — callers MUST only pass paths resolved from
 * previously-authenticated rollouts (checkpoints), never discovered sessions.
 */
export function ingestCodexTranscriptFromPath(args: CodexTranscriptFromPathArgs): CodexIngestionOutcome {
  return ingestTranscriptDelta({
    fallbackRootSessionId: args.fallbackRootSessionId,
    transcriptPath: args.transcriptPath,
    workspaceDir: args.workspaceDir,
    env: args.env ?? {},
    now: args.now ?? new Date(),
    port: args.port ?? activeTranscriptPort({ workspaceDir: args.workspaceDir }),
  });
}

// A checkpoint may not exist at the first PreToolUse. Read only the bounded
// first record of the authenticated rollout, never a different session or PATH.
export function codexSessionVersion(raw: unknown, workspace: string, env: {CODEX_HOME?: string}): string | null {
  const fields = extractFields(raw);
  if (!fields?.transcriptPath || resolveCodexConsentGate(workspace).decision !== 'granted') return null;
  const home = resolveCodexHome(env);
  if (!home.ok) return null;
  const file = validateCodexTranscriptPath(fields.transcriptPath, home.home);
  if (!file.ok || file.rolloutIdentity !== fields.sessionId) return null;
  let fd: number | undefined;
  try {
    fd = fs.openSync(file.canonicalPath, 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.dev !== file.identity.dev || stat.ino !== file.identity.ino ||
        stat.size !== file.identity.size || stat.mtimeMs !== file.identity.mtimeMs || stat.nlink !== 1) return null;
    const bytes = Buffer.alloc(128 * 1024);
    const n = fs.readSync(fd, bytes, 0, bytes.length, 0);
    const end = bytes.subarray(0, n).indexOf(10);
    if (end < 1) return null;
    const row: unknown = JSON.parse(bytes.toString('utf8', 0, end));
    if (!row || typeof row !== 'object' || Reflect.get(row, 'type') !== 'session_meta') return null;
    const meta: unknown = Reflect.get(row, 'payload');
    if (!meta || typeof meta !== 'object' || Reflect.get(meta, 'id') !== file.rolloutIdentity) return null;
    const version: unknown = Reflect.get(meta, 'cli_version');
    return typeof version === 'string' && /^[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$/.test(version)
      && classifyCodexVersion(version).status === 'supported' ? version : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* best-effort cleanup */ }
    }
  }
}
