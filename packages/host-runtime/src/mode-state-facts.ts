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
import { resolvePdHome } from '@principles/install-layout';
import type { GovernanceHostKind, SqliteConnection } from '@principles/core/runtime';
import type { ModeStateFact } from '@principles/core/runtime/internalization/rule-context-v2';
import {
  SqliteDecisionLedgerStore,
  SqliteModeDeclarationStore,
  checkHostSessionId,
} from '@principles/core/runtime/internalization/rule-policy-modes';
import { toPolicyPathKey } from '@principles/core/runtime/internalization/rule-policy-paths';
import { realPathForPolicyTarget } from './rule-policy-paths-fs.js';

const REASON_MAX = 300;
const LABEL_SLUG_MAX = 40;
const SESSION_PREFIX_LENGTH = 8;
const MODES_DIR = '.principles/modes';
const RULE_ID_PLACEHOLDER = '{ruleId}';
const REASON_PLACEHOLDER = {
  'zh-CN': '<写明为什么这次不适用>',
  en: '<say why this does not apply this time>',
} as const;

export type ModeStateLocale = keyof typeof REASON_PLACEHOLDER;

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
  /** Command word for pd, already resolved and, when it has spaces, quoted (see `resolveTrustedPdBinary`). */
  pdBin: string;
  locale?: ModeStateLocale;
  /** Rules relevant to this session; reminders are grouped for these only. */
  ruleIds: readonly string[];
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

function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Values inside double quotes must not be able to end the quote, expand, or span lines:
 * the agent is told to run these commands, and the Recovery_Marker recogniser refuses any
 * command with expansion anyway.
 */
function isSafeQuotedValue(value: string): boolean {
  return value.length > 0 && !/["`$]/.test(value) && !hasControlCharacter(value);
}

/**
 * A bare word or path without spaces or shell syntax, or one pair of double quotes around
 * a safe value (a path with spaces). Backslashes are allowed so `C:\Users\x\pd.cmd` works.
 */
function isSafePdBin(value: string): boolean {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) return isSafeQuotedValue(value.slice(1, -1));
  return value.length > 0 && !/[\s"'`$;&|<>(){}*?[\]#~!]/.test(value) && !hasControlCharacter(value);
}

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

function buildHints(q: ModeStateQuery, sessionId: string): Hints | null {
  const values = [q.governanceWorkspaceDir, q.projectRoot, sessionId];
  if (!isSafePdBin(q.pdBin) || !values.every(isSafeQuotedValue)) return null;
  const suggestedFile = `${MODES_DIR}/${slug(q.labelHint)}-${sessionPrefix(sessionId)}.json`;
  const common = `--workspace "${q.governanceWorkspaceDir}" --project "${q.projectRoot}" --session "${sessionId}"`;
  const reason = REASON_PLACEHOLDER[q.locale ?? 'zh-CN'];
  return {
    declareHint: `${q.pdBin} mode declare ${common} --file "${suggestedFile}"`,
    // `{ruleId}` stays literal: the message renderer substitutes the rule being blocked.
    waiveHint: `${q.pdBin} mode waive ${common} --rule "${RULE_ID_PLACEHOLDER}" --reason "${reason}"`,
    suggestedFile,
  };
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
  const hints = buildHints(q, session.sessionId);
  if (hints === null) {
    return unavailable('hint_unsafe_value: a workspace, project, session id or pd binary contains a quote, expansion or control character, so no recovery command can be rendered safely');
  }

  try {
    if (q.hostKind === undefined) return unavailable('host_kind_unavailable: the gate did not identify the host, so mode state cannot be attributed');
    const platform = q.platform ?? process.platform;
    const records = new SqliteModeDeclarationStore(q.governanceDb, { platform }).listForSession(q.hostKind, q.projectRoot, session.sessionId);
    const allReminders = new SqliteDecisionLedgerStore(q.governanceDb).listRemindersForSession(q.hostKind, q.projectRoot, session.sessionId);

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
        const crossCheck = record.crossCheck?.[actId];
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
      Object.entries(allReminders).filter(([ruleId]) => wanted.has(ruleId)).flatMap(([ruleId, times]) => times.map((at): readonly [string, string] => [ruleId, at])),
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

export interface TrustedPdBinary {
  /** Command word to print in hints: absolute path (quoted when it has spaces) or bare `pd`. */
  bin: string;
  /** Normalised absolute paths `identifyRecoveryControl` may treat as the installed pd. Empty for bare `pd`. */
  trusted: readonly string[];
  source: 'installed_runtime' | 'path_lookup';
  /** Why the bare `pd` fallback was used. */
  reason?: string;
}

function bareFallback(reason: string): TrustedPdBinary {
  return { bin: 'pd', trusted: [], source: 'path_lookup', reason };
}

/**
 * The pd shim the installer owns (`<PD home>/runtime/bin/pd.cmd` on Windows, `pd` elsewhere),
 * resolved from the same PD-home authority the installer uses. Read-only: nothing under the
 * install directory is created or changed. When the shim cannot be proven to exist the
 * result is the bare `pd` (resolved through PATH by the shell), which is recognised without
 * any trusted path and therefore cannot be spoofed by a file the agent wrote.
 */
export function resolveTrustedPdBinary(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: string = process.platform,
): TrustedPdBinary {
  const home = resolvePdHome({ env });
  if (!home.ok) return bareFallback(`pd_home_unresolved: ${home.reason}`);
  const shim = path.resolve(home.runtimeDir, 'bin', platform === 'win32' ? 'pd.cmd' : 'pd');
  try {
    if (!fs.statSync(shim).isFile()) return bareFallback(`shim_not_found: ${shim} is not a file`);
  } catch (error) {
    const code = isRecord(error) && typeof error.code === 'string' ? error.code : 'unreadable';
    return bareFallback(`shim_not_found: ${shim} (${code})`);
  }
  return {
    bin: /\s/.test(shim) ? `"${shim}"` : shim,
    trusted: [shim],
    source: 'installed_runtime',
  };
}
