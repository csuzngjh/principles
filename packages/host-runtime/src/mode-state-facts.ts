/**
 * Mode-state fact loader (SPEC-PD-RULE-POLICY-001 Requirement 8; design.md §8).
 *
 * Reads one session's Mode_Store records and live Decision_Ledger reminders from the
 * governance workspace connection the gate already holds, and returns the
 * `ModeStateFact` the policy evaluator consumes.
 *
 * Trust boundary: every input of `loadModeStateFact` comes from the host event or from
 * the host's own configuration. There is deliberately NO parameter that carries tool
 * arguments, because the values below are rendered into commands the agent is told to
 * run; a path or id taken from a tool call would let the agent steer that command.
 *
 * Failure is never silent (rc-9): any read error becomes `status: 'unavailable'` with a
 * bounded reason, which the evaluator turns into `unknown` (never into a reminder or block).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { GovernanceHostKind, SqliteConnection } from '@principles/core/runtime';
import type { ModeStateFact } from '@principles/core/runtime/internalization/rule-context-v2';
import {
  SqliteDecisionLedgerStore,
  SqliteModeDeclarationStore,
  checkHostSessionId,
  MODE_DECLARATION_DIR_KEY,
} from '@principles/core/runtime/internalization/rule-policy-modes';
import { toPolicyPathKey } from '@principles/core/runtime/internalization/rule-policy-paths';
import { renderPdRecoveryCommand } from '@principles/core/runtime/internalization/bash-risk';
import { realPathForPolicyTarget } from './rule-policy-paths-fs.js';

const REASON_MAX = 300;
const LABEL_SLUG_MAX = 40;
const SESSION_PREFIX_LENGTH = 8;
/**
 * Substituted by the message renderer with the rule being blocked (core's
 * `policy-messages.ts` substitutes the same token). It travels inside the command as an
 * option value, so it is plain text in every shell.
 */
const RULE_ID_PLACEHOLDER = '__RULE_ID__';

export interface ModeStateQuery {
  /** The governance workspace connection the gate already holds. */
  governanceDb: SqliteConnection;
  /** Project directory of the session, as the host reports it. */
  projectRoot: string;
  /** Host that produced the session; required because session ids are only unique within a host. */
  hostKind?: GovernanceHostKind;
  /** Host-reported session id (never a tool argument). */
  hostSessionId: string;
  /** Governance workspace directory, printed in the hints. */
  governanceWorkspaceDir: string;
  /** The installer-owned absolute pd shim, exactly as resolved (never pre-quoted); null when no shim is proven, so no hint is printed. */
  pdBin: string | null;
  /** Rules relevant to this session; reminders are grouped for these only. */
  ruleIds: readonly string[];
  beforeToolCallId?: string;
  /**
   * For an independently scoped historical native action, only observations
   * strictly before this canonical occurrence time may be replayed.
   * The caller must attest the action identity/scope and current consent;
   * this projection supplies factual mode state, never an Owner label.
   */
  beforeNativeOccurrenceAt?: string;
  /** Obligation label used to name the suggested declaration file. */
  labelHint?: string;
  /** Path key platform; defaults to `process.platform`. */
  platform?: string;
}

function emptyFact(): Omit<ModeStateFact, 'status'> {
  return {
    version: 1,
    acts: {},
    scopePaths: null,
    scopeRevision: null,
    latestSituationClass: null,
    waiversByRule: {},
    remindersByRule: {},
    declareHint: null,
    waiveHint: null,
    suggestedFile: null,
  };
}

function unavailable(reason: string): ModeStateFact {
  const text = reason.replace(/\s+/g, ' ').trim().slice(0, REASON_MAX);
  return { ...emptyFact(), status: 'unavailable', unavailableReason: text.length > 0 ? text : 'unknown' };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ── hint values ────────────────────────────────────────────────────────────

function slug(text: string | undefined): string {
  const cleaned = (text ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, LABEL_SLUG_MAX).replace(/-+$/g, '');
  return cleaned.length > 0 ? cleaned : 'mode';
}

function sessionPrefix(sessionId: string): string {
  const cleaned = sessionId.slice(0, SESSION_PREFIX_LENGTH).replace(/[^A-Za-z0-9_-]/g, '-');
  return cleaned.length > 0 ? cleaned : 'session';
}

interface Hints {
  declareHint: string;
  waiveHint: string;
  suggestedFile: string;
}

/**
 * Both commands are written by core's recovery-command renderer, the one module that also
 * reads commands back for the gate; it prints nothing its recogniser would refuse, so a
 * hint is by construction a recovery control for the rule that is about to block.
 */
function buildHints(q: ModeStateQuery, sessionId: string): Hints | null {
  if (q.pdBin === null) return null;
  const stem = `${slug(q.labelHint)}-${sessionPrefix(sessionId)}`;
  const common: readonly (readonly [string, string])[] = [
    ['--workspace', q.governanceWorkspaceDir],
    ['--project', q.projectRoot],
    ['--session', sessionId],
  ];
  const declare = renderPdRecoveryCommand({
    pdBin: q.pdBin,
    command: ['mode', 'declare'],
    options: [...common, ['--file', `${MODE_DECLARATION_DIR_KEY}/${stem}.json`]],
  });
  // The rule id stays a placeholder: the message renderer substitutes the rule being blocked.
  // The reason itself never travels on a command line — every shell reads free text
  // differently — but into a file of the same never-blocked directory as the declaration.
  const waive = renderPdRecoveryCommand({
    pdBin: q.pdBin,
    command: ['mode', 'waive'],
    options: [...common, ['--rule', RULE_ID_PLACEHOLDER], ['--reason-file', `${MODE_DECLARATION_DIR_KEY}/waive-${stem}.txt`]],
  });
  if (!declare.ok || !waive.ok) return null;
  return { declareHint: declare.command, waiveHint: waive.command, suggestedFile: `${MODE_DECLARATION_DIR_KEY}/${stem}.json` };
}

// ── scope ──────────────────────────────────────────────────────────────────

/**
 * Policy keys for the project-relative `inScope` entries of a declaration, or null when
 * ANY entry cannot be converted (or none exist). A partly converted scope would silently
 * shrink the allowed area and flag legitimate writes as drift, so the whole scope is
 * treated as untrusted instead.
 */
export function toScopeKeys(inScope: readonly string[], projectRoot: string, platform: string): readonly string[] | null {
  if (inScope.length === 0) return null;
  const root = projectRoot.replace(/[\\/]+$/, '');
  let realRoot: string | null = null;
  if (platform === process.platform && path.isAbsolute(projectRoot) && fs.existsSync(projectRoot)) {
    const resolvedRoot = realPathForPolicyTarget(path.resolve(projectRoot));
    if (!resolvedRoot.ok) return null;
    realRoot = resolvedRoot.path;
  }
  const keys: string[] = [];
  for (const entry of inScope) {
    const kept = entry.split(/[\\/]/).filter((segment) => segment !== '' && segment !== '.');
    if (kept.length === 0 || kept.includes('..')) return null;
    const key = toPolicyPathKey(`${root}/${kept.join('/')}`, projectRoot, platform);
    if (key === null || key === '') return null;
    if (realRoot !== null) {
      const resolvedEntry = realPathForPolicyTarget(path.resolve(projectRoot, ...kept));
      if (!resolvedEntry.ok) return null;
      const realKey = toPolicyPathKey(resolvedEntry.path, realRoot, platform);
      if (realKey === null || realKey === '') return null;
      keys.push(realKey);
    } else {
      keys.push(key);
    }
  }
  return keys;
}

// ── load ───────────────────────────────────────────────────────────────────

function customAnswerIdsOf(declarationActs: Readonly<Record<string, unknown>>, actId: string): readonly string[] {
  const output = Object.hasOwn(declarationActs, actId) ? declarationActs[actId] : undefined;
  if (!isRecord(output) || !Object.hasOwn(output, 'customAnswers')) return [];
  const answers = output.customAnswers;
  return isRecord(answers) ? Object.keys(answers) : [];
}

function groupAscending(entries: readonly (readonly [string, string])[]): Record<string, string[]> {
  const grouped = new Map<string, string[]>();
  for (const [ruleId, at] of entries) {
    const times = grouped.get(ruleId) ?? [];
    times.push(at);
    grouped.set(ruleId, times);
  }
  // ISO timestamps from the stores share one format, so lexicographic order is chronological.
  return Object.fromEntries([...grouped].map(([ruleId, times]) => [ruleId, [...times].sort()]));
}

function describeError(error: unknown): string {
  const code = isRecord(error) && typeof error.code === 'string' ? `${error.code}: ` : '';
  const message = error instanceof Error ? error.message : String(error);
  return `mode_state_read_failed: ${code}${message}`;
}

/**
 * Mode state of one session. Never throws: a failure to read is `unavailable` with a reason.
 */
export function loadModeStateFact(q: ModeStateQuery): ModeStateFact {
  const session = checkHostSessionId(q.hostSessionId);
  if (!session.ok) return unavailable(`session_id_invalid: ${session.reason}`);
  const hints = q.pdBin === null
    ? { declareHint: null, waiveHint: null, suggestedFile: null }
    : buildHints(q, session.sessionId);
  if (hints === null) {
    return unavailable('hint_unsafe_value: a workspace, project, session id or pd shim path contains a character some shell would act on, so no recovery command can be rendered safely');
  }

  try {
    if (q.hostKind === undefined) return unavailable('host_kind_unavailable: the gate did not identify the host, so mode state cannot be attributed');
    const platform = q.platform ?? process.platform;
    const storedRecords = new SqliteModeDeclarationStore(q.governanceDb, { platform }).listForSession(q.hostKind, q.projectRoot, session.sessionId);
    const allReminders = new SqliteDecisionLedgerStore(q.governanceDb).listRemindersForSession({ hostKind: q.hostKind, projectWorkspacePath: q.projectRoot, hostSessionId: session.sessionId, beforeToolCallId: q.beforeToolCallId });
    const cutoff = q.beforeNativeOccurrenceAt;
    if (cutoff !== undefined) {
      const instant = Date.parse(cutoff);
      if (!Number.isFinite(instant) || new Date(instant).toISOString() !== cutoff) {
        return unavailable('native_occurrence_boundary_unverified');
      }
      // Separate host/SQLite writers do not establish a total order for
      // equal timestamps. A backwards clock likewise cannot prove which
      // declaration was in force for this physical action.
      if (storedRecords.some((record, index) => {
        const previous=storedRecords[index-1];
        return record.recordedAt===cutoff||(previous!==undefined&&previous.recordedAt>record.recordedAt);
      })) {
        return unavailable('native_occurrence_order_unverified');
      }
    }
    const records = cutoff === undefined ? storedRecords : storedRecords.filter((record) => record.recordedAt < cutoff);

    const acts: ModeStateFact['acts'] = {};
    let latestSituationClass: ModeStateFact['latestSituationClass'] = null;
    let scopeSource: { inScope: readonly string[]; revision: number } | null = null;
    const waivers: (readonly [string, string])[] = [];
    for (const record of records) {
      if (record.recordKind === 'waiver') {
        waivers.push([record.ruleId, record.recordedAt]);
        continue;
      }
      latestSituationClass = record.situationClass;
      for (const actId of record.actIds) {
        const crossCheck = record.crossCheck?.acts[actId];
        acts[actId] = {
          recordedAt: record.recordedAt,
          revision: record.revision,
          customAnswerIds: customAnswerIdsOf(record.declaration.acts, actId),
          ...(crossCheck === undefined ? {} : { crossCheck: { kind: crossCheck.kind, score: crossCheck.score } }),
        };
      }
      if (record.scopePaths !== null) scopeSource = { inScope: record.scopePaths, revision: record.revision };
    }

    const scopePaths = scopeSource === null ? null : toScopeKeys(scopeSource.inScope, q.projectRoot, platform);
    const wanted = new Set(q.ruleIds);
    const remindersByRule = groupAscending(
      Object.entries(allReminders).filter(([ruleId]) => wanted.has(ruleId)).flatMap(([ruleId, times]) =>
        times.filter((at) => cutoff === undefined || at < cutoff).map((at): readonly [string, string] => [ruleId, at])),
    );
    const declared = latestSituationClass !== null;
    return {
      ...emptyFact(),
      status: declared ? 'declared' : 'absent',
      acts: declared ? acts : {},
      scopePaths: declared ? scopePaths : null,
      scopeRevision: declared && scopePaths !== null && scopeSource !== null ? scopeSource.revision : null,
      latestSituationClass,
      waiversByRule: groupAscending(waivers),
      remindersByRule,
      ...hints,
    };
  } catch (error) {
    return unavailable(describeError(error));
  }
}

// ── pd binary ──────────────────────────────────────────────────────────────

export type { TrustedPdBinaryResolution as TrustedPdBinary } from './trusted-pd-binary.js';
export { resolveTrustedPdBinary } from './trusted-pd-binary.js';
