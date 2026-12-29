/**
 * Production LLM auditor for the R5 idle-turn audit.
 *
 * This module hides evidence collection, active-principle lookup, prompt
 * construction, pi-ai invocation, and untrusted-output validation behind the
 * single `IdleTurnAuditor` seam consumed by `runIdleTurnAuditCycle`.
 */
import {
  readAuditEvidenceSnapshot,
  canInjectionOverlapEvidence,
  type AuditEvidenceCoverage,
  type AuditEvidenceSnapshot,
  type EvidenceRow,
} from './idle-audit-evidence.js';
import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { openSqliteDatabase } from './workspace-database.js';
import {
  PiAiRuntimeAdapter,
  RUNTIME_CONTRACT_SCHEMA_VERSION,
  buildL2PrincipleReaderFromLedger,
  type PDRuntimeAdapter,
} from '@principles/core/runtime';
import { loadLedger } from '@principles/core/principle-tree-ledger';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { canonicalizeWorkspacePath } from './product-telemetry/workspace-scope.js';
import { createSignalClassifierForWorkspace, type SignalClassifierProfile } from './signal-classifier.js';
import type { IdleAuditLlmFinding, IdleAuditSessionCandidate, IdleTurnAuditor } from './idle-turn-audit.js';
import {
  extractVerificationFacts,
  type SessionVerificationFacts,
} from './verification-evidence-facts.js';

const DEFAULT_AUDIT_TIMEOUT_MS = 120_000;
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function truncate(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  return collapsed.length <= maxChars ? collapsed : `${collapsed.slice(0, maxChars - 1)}…`;
}

function collectAuditEvidenceSnapshot(
  workspaceDir: string,
  candidate: IdleAuditSessionCandidate,
): AuditEvidenceSnapshot | null {
  const dbPath = resolveTrajectoryDbPath(workspaceDir);
  if (!fs.existsSync(dbPath)) return null;
  let db: Database.Database | null = null;
  try {
    db = openSqliteDatabase(dbPath, { readonly: true });
    return readAuditEvidenceSnapshot(db, candidate);
  } finally {
    if (db !== null) {
      try { db.close(); } catch { /* readonly close best-effort */ }
    }
  }
}

async function listActivePrinciplesAsync(workspaceDir: string): Promise<{ id: string; statement: string }[] | null> {
  try {
    const reader = buildL2PrincipleReaderFromLedger(loadLedger(path.join(workspaceDir, '.state')), {
      logger: { warn: () => undefined },
    });
    return await reader.listActivePrinciples();
  } catch {
    return null;
  }
}

function listSessionInjectedPrincipleIds(
  workspaceDir: string,
  candidate: IdleAuditSessionCandidate,
  evidence: readonly EvidenceRow[],
): Set<string> | null {
  const logsRoot = path.resolve(workspaceDir, '.state', 'logs');
  if (!fs.existsSync(logsRoot)) return null;
  let files: string[];
  try {
    files = fs.readdirSync(logsRoot)
      .filter((name) => name.startsWith('events_') && name.endsWith('.jsonl'))
      .sort()
      .reverse();
  } catch {
    return null;
  }
  if (files.length === 0) return null;
  const resolvedWorkspaceKey = canonicalizeWorkspacePath(workspaceDir);
  const injected = new Set<string>();
  let foundAnyInjectionEvent = false;
  for (const name of files) {
    const filePath = path.resolve(logsRoot, name);
    if (!filePath.startsWith(logsRoot + path.sep) || path.basename(name) !== name) continue;
    let raw: string;
    try {
      raw = fs.readFileSync(filePath, 'utf8');
    } catch {
      continue;
    }
    for (const line of raw.split('\n')) {
      if (!line.includes('runtime_v2_prompt_activations_injected')) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isRecord(parsed) || parsed.type !== 'runtime_v2_prompt_activations_injected') continue;
      const { data } = parsed;
      if (!isRecord(data)) continue;
      const evWorkspace = typeof data.workspaceDir === 'string' ? data.workspaceDir.trim() : '';
      const evSession = (typeof data.sessionId === 'string' ? data.sessionId.trim() : '')
        || (typeof parsed.sessionId === 'string' ? parsed.sessionId.trim() : '');
      const evHost = typeof data.hostKind === 'string' ? data.hostKind.trim() : '';
      if (!evWorkspace || canonicalizeWorkspacePath(evWorkspace) !== resolvedWorkspaceKey) continue;
      if (evSession !== candidate.sessionId) continue;
      if (evHost !== candidate.hostKind) continue;
      if (!Array.isArray(data.principleIds)) continue;
      if (!canInjectionOverlapEvidence(
        typeof data.runId === 'string' ? data.runId : null,
        typeof parsed.ts === 'string' ? parsed.ts : null,
        evidence,
      )) continue;
      foundAnyInjectionEvent = true;
      for (const pid of data.principleIds) {
        if (typeof pid === 'string' && pid.trim().length > 0) injected.add(pid.trim());
      }
    }
  }
  return foundAnyInjectionEvent ? injected : null;
}

function extractJsonObject(raw: unknown): Record<string, unknown> | null {
  if (isRecord(raw)) return raw;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const fenceMatch = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  const candidateText = fenceMatch?.[1]?.trim() ?? trimmed;
  try {
    const parsed: unknown = JSON.parse(candidateText);
    if (isRecord(parsed)) return parsed;
  } catch {
    // Fall through to brace-bounded extraction
  }
  const firstBrace = candidateText.indexOf('{');
  const lastBrace = candidateText.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      const parsed: unknown = JSON.parse(candidateText.slice(firstBrace, lastBrace + 1));
      if (isRecord(parsed)) return parsed;
    } catch {
      return null;
    }
  }
  return null;
}

function buildAuditPrompt(args: {
  readonly candidate: IdleAuditSessionCandidate;
  readonly principles: readonly { id: string; statement: string }[];
  readonly evidence: readonly EvidenceRow[];
  readonly verificationFacts: SessionVerificationFacts;
  readonly evidenceCoverage?: AuditEvidenceCoverage;
}): string {
  return JSON.stringify({
    task: 'Review the bounded host-session evidence for a behavior deviation from an active principle.',
    rules: [
      'Judge only evidence present in this payload; do not invent missing facts.',
      'A deviation is a violation of an active principle by assistant behavior, not merely task failure or user dissatisfaction.',
      'Return detected=false when evidence is insufficient or no active principle clearly applies.',
      'Use verificationFacts as observable ground truth; when evidenceTruncated=true or latestTestOutcome="unknown", never assume a test passed or failed without explicit supporting text.',
      'The evidence array is a bounded display window, not a continuous conversation: evidenceCoverage reports the fact-window size, truncation and how many rows were omitted between the preserved first Owner goal and the latest tail. Never infer behavior in omitted turns.',
      'When evidenceCoverage.firstUserGoal="unavailable", the true first Owner goal is missing — never treat the earliest surviving row as the first turn.',
      'editWithoutPriorReadObserved and broadMultiFileEditObserved strictly reflect the bounded observed window; never assume earlier turns outside this window skipped reading or lacked user authorization.',
      'Per-file relations come only from verificationFacts.successfullyReadFilePaths / editedWithoutSuccessfulReadPaths; a failed read, a directory/search listing or missing tool fields never prove a file was read, and fileReadRelationComplete=false keeps the relation unknown.',
      'staleAfterEdit / editWithoutObservedTest / testPassedAfterEditObserved are deterministic window facts computed from observed tool rows only — assistant wording never changes them; staleAfterEdit means a passing run predates the latest edit with no passing run after it, and a test failure alone is still not a deviation.',
      'When detected=true, principleId must be copied exactly from activePrinciples, and observedAt must be copied exactly from the evidence row where the deviation occurred, with its evidenceIndex.',
      'Return exactly one JSON object and no markdown.',
    ],
    outputShape: {
      detected: 'boolean',
      principleId: 'string, required when detected=true',
      observedAt: 'ISO timestamp copied from evidence, required when detected=true',
      evidenceIndex: 'index of that exact evidence row when detected=true',
      excerpt: 'short evidence excerpt',
      confidence: 'number between 0 and 1',
      reasoning: 'brief factual explanation',
    },
    session: {
      hostKind: args.candidate.hostKind,
      sessionId: args.candidate.sessionId,
      turnCount: args.candidate.turnCount,
      lastTurnCompletedAt: args.candidate.lastTurnCompletedAt,
    },
    verificationFacts: args.verificationFacts,
    ...(args.evidenceCoverage !== undefined ? { evidenceCoverage: args.evidenceCoverage } : {}),
    activePrinciples: args.principles,
    evidence: args.evidence.map(({ at, kind, text }, evidenceIndex) => ({ evidenceIndex, at, kind, text })),
  });
}

function parseFinding(rawPayload: unknown, evidence: readonly EvidenceRow[], principles: readonly { id: string }[]): IdleAuditLlmFinding | null {
  const payload = extractJsonObject(rawPayload);
  if (payload === null || typeof payload.detected !== 'boolean') return null;
  if (!payload.detected) return { detected: false };
  if (typeof payload.principleId !== 'string' || payload.principleId.trim().length === 0) return null;
  if (typeof payload.observedAt !== 'string' || !Number.isFinite(Date.parse(payload.observedAt))) return null;
  if (!principles.some(p => p.id === payload.principleId)) return null;
  const matches = evidence.filter((row, index) => row.at === payload.observedAt
    && row.kind !== 'user' && row.kind !== 'user_turn'
    && (payload.evidenceIndex === undefined || payload.evidenceIndex === index));
  const [row] = matches;
  if (!row || matches.length !== 1 || (payload.runId !== undefined && payload.runId !== row.runId)) return null;
  return {
    detected: true,
    principleId: payload.principleId.trim(),
    observedAt: payload.observedAt,
    ...(row.runId ? { runId: row.runId } : {}),
    ...(row.turnStartedAt ? { turnStartedAt: row.turnStartedAt } : {}),
    ...(typeof payload.excerpt === 'string' ? { excerpt: truncate(payload.excerpt, 800) } : {}),
    ...(typeof payload.confidence === 'number' && Number.isFinite(payload.confidence) ? { confidence: Math.max(0, Math.min(1, payload.confidence)) } : {}),
    ...(typeof payload.reasoning === 'string' ? { reasoning: truncate(payload.reasoning, 1000) } : {}),
  };
}

export interface CreateIdleTurnAuditorOptions {
  readonly adapter?: Pick<PDRuntimeAdapter, 'startRun' | 'pollRun' | 'fetchOutput'>;
  readonly timeoutMs?: number;
  readonly log?: (event: string, detail: string) => void;
}

/** Build an auditor from an already-resolved pi-ai profile (no config I/O). */
export function createIdleTurnAuditor(
  profile: SignalClassifierProfile,
  workspaceDir: string,
  options: CreateIdleTurnAuditorOptions = {},
): IdleTurnAuditor {
  const timeoutMs = options.timeoutMs ?? Math.min(profile.timeoutMs, DEFAULT_AUDIT_TIMEOUT_MS);
  const adapter = options.adapter ?? new PiAiRuntimeAdapter({
    provider: profile.provider,
    model: profile.model,
    apiKeyEnv: profile.apiKeyEnv,
    timeoutMs,
    maxTokens: profile.maxTokens,
    baseUrl: profile.baseUrl,
    workspace: workspaceDir,
    outputPathStrategy: 'json_mode_first',
    maxRepairAttempts: 1,
  });

  return async (candidate) => {
    const snapshot = candidate.preloadedEvidence === undefined
      ? collectAuditEvidenceSnapshot(workspaceDir, candidate)
      : null;
    const evidence = candidate.preloadedEvidence ?? snapshot?.displayRows ?? [];
    const activePrinciples = await listActivePrinciplesAsync(workspaceDir);
    if (!activePrinciples) return { detected: false, failure: 'ledger_unavailable' };
    if (evidence.length === 0) return { detected: false, failure: 'no_evidence' };
    if (activePrinciples.length === 0) return { detected: false, failure: 'no_active_principles' };
    const injectedIds = listSessionInjectedPrincipleIds(workspaceDir, candidate, evidence);
    if (injectedIds === null) return { detected: false, failure: 'missing_injection_event' };
    const principles = activePrinciples.filter((p) => injectedIds.has(p.id));
    if (principles.length === 0) return { detected: false, failure: 'no_active_principles' };
    const verificationFacts = candidate.preloadedVerificationFacts
      ?? (snapshot === null
        ? extractVerificationFacts(evidence)
        : extractVerificationFacts(snapshot.factRows, { windowTruncated: snapshot.coverage.factWindowTruncated }));
    const evidenceCoverage = candidate.preloadedEvidenceCoverage ?? snapshot?.coverage;
    const prompt = buildAuditPrompt({ candidate, principles, evidence, verificationFacts, evidenceCoverage });
    try {
      const handle = await adapter.startRun({
        agentSpec: { agentId: 'idle-turn-auditor', schemaVersion: RUNTIME_CONTRACT_SCHEMA_VERSION },
        inputPayload: { prompt },
        contextItems: [],
        timeoutMs,
        maxTokens: 1_200,
        systemPrompt: 'You are a strict behavior-deviation auditor. Use only supplied evidence and return exactly one JSON object.',
      });
      let status = await adapter.pollRun(handle.runId);
      const deadline = performance.now() + timeoutMs;
      while (status.status === 'running' && performance.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        status = await adapter.pollRun(handle.runId);
      }
      if (status.status !== 'succeeded') {
        options.log?.('IDLE_AUDIT_LLM_NOT_SUCCEEDED', JSON.stringify({ status: status.status }));
        return { detected: false, failure: status.status === 'running' ? 'timeout' : 'llm_failed' };
      }
      const output = await adapter.fetchOutput(handle.runId);
      return parseFinding(output?.payload, evidence, principles) ?? { detected: false, failure: 'invalid_output' };
    } catch (error) {
      options.log?.('IDLE_AUDIT_LLM_FAILED', String(error).slice(0, 200));
      return { detected: false, failure: 'llm_failed' };
    }
  };
}

export type IdleTurnAuditorResolution =
  | { readonly ok: true; readonly auditor: IdleTurnAuditor }
  | { readonly ok: false; readonly reason: string; readonly readiness: string };

/** Resolve the existing lightweight signalCollector pi-ai profile and build the production auditor. */
export function createIdleTurnAuditorForWorkspace(
  workspaceDir: string,
  options: CreateIdleTurnAuditorOptions = {},
): IdleTurnAuditorResolution {
  const resolved = createSignalClassifierForWorkspace(workspaceDir, {
    timeoutMs: options.timeoutMs ?? DEFAULT_AUDIT_TIMEOUT_MS,
    ...(options.log !== undefined ? { log: options.log } : {}),
  });
  if (!resolved.ok) {
    return { ok: false, reason: resolved.reason, readiness: resolved.readiness };
  }
  return { ok: true, auditor: createIdleTurnAuditor(resolved.profile, path.resolve(workspaceDir), options) };
}
