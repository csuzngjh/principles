import { realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { SqliteConnection } from '@principles/core/runtime';
import {
  decisionRegistrationSchema,
  normalizeDecisionRegistration,
  validateModeDeclarationV2,
  checkHostSessionId,
  STATE_PRESETS,
  SqliteModeDeclarationStore,
  ModeDeclarationStoreError,
  inspectModeDeclarationSchemaReadiness,
  type ModeDeclarationV2,
  type ModeCrossCheck,
} from '@principles/core/runtime/internalization/rule-policy-modes';
import { loadActivePolicies, liveDecisionQuestions, type ActivePolicy } from './rule-policy-active.js';
import { loadPdConfigForPlugin } from './pd-config.js';
import { computeCrossCheckFromTrajectory, computePrincipleCrossCheck } from './decision-cross-check.js';
import { digestDecisionRegistrationInput } from './decision-delivery/host-decision-attestation.js';

/** The native capability's core-owned wire schema, available without a database. */
export { decisionRegistrationSchema };

export type DecisionRegistrationHost = 'codex' | 'workbuddy' | 'openclaw';

export const PENDING_DECISION_PROTOCOL = 'pd.decision-pending.v1' as const;
const READBACK_DEADLINE_MS = 1000;

export interface VerifiedDecisionInvocation {
  readonly instanceId: string;
  readonly projectRoot: string;
  readonly sessionId: string;
  readonly callId: string;
  readonly turnId: string;
  /** Check the exact same installation, metadata grant, session, project and turn again at commit. */
  stillAuthorized(): boolean;
  crossCheck(declaration: ModeDeclarationV2): Promise<ModeCrossCheck>;
}

export interface DecisionRegistrationSource {
  readonly invocationKey: string;
  readonly requestDigest: string;
}

export interface RegisterModeDeclarationInput {
  readonly connection: SqliteConnection;
  /** Governance workspace root (used for trajectory & principle cross-checks). */
  readonly governanceWorkspace?: string;
  readonly host: DecisionRegistrationHost;
  readonly projectRoot: string;
  readonly sessionId: string;
  readonly input: unknown;
  /** Defaults to `'mcp_registration'`. Use `'v2_declaration'` for manual CLI V2 input. */
  readonly mode?: 'mcp_registration' | 'v2_declaration';
  /** Trusted native invocation provenance; omitted for manual CLI calls. */
  readonly source?: DecisionRegistrationSource;
  readonly stillAuthorized?: () => boolean;
  /** Optional cross-check override (used by unit tests and adapters providing pre-verified checks). */
  readonly crossCheckOverride?: (declaration: ModeDeclarationV2) => Promise<ModeCrossCheck | null>;
  readonly signal?: AbortSignal;
  readonly now?: Date;
  readonly platform?: string;
}

export type DecisionObligationStatus = 'none_observed' | 'outstanding' | 'satisfied_for_target' | 'unknown';
export type DecisionCheckStatus = 'conflict_observed' | 'no_conflict_observed' | 'insufficient_evidence' | 'not_applicable';

export interface ValidatePendingDecisionRegistrationInput {
  readonly connection: SqliteConnection;
  readonly governanceWorkspace?: string;
  readonly host: DecisionRegistrationHost;
  readonly projectRoot: string;
  readonly input: unknown;
  readonly ttlMs?: number;
  readonly now?: Date;
  readonly platform?: string;
}

export interface DecisionQuestionPrompt {
  readonly act: string;
  readonly id: string;
  readonly text: string;
}

export interface DecisionValidationIssue {
  readonly path: string;
  readonly code: 'invalid_field';
  readonly hint: string;
}

export interface DecisionCoverageSummary {
  readonly preset: string;
  readonly basis: 'this_revision';
  readonly covered: readonly string[];
  readonly missing: readonly string[];
}

export type DecisionRegistrationOutcome =
  | {
    readonly status: 'registered';
    readonly revision: number;
    readonly replayed: boolean;
    readonly recordedActs: readonly string[];
    readonly obligation: DecisionObligationStatus;
    readonly check: DecisionCheckStatus;
    readonly coverage: DecisionCoverageSummary | null;
    readonly nextAction: string;
    readonly warnings?: readonly string[];
  }
  | {
    readonly status: 'needs_input';
    readonly reason: 'invalid_declaration';
    readonly questions: readonly DecisionQuestionPrompt[];
    readonly issues: readonly DecisionValidationIssue[];
    readonly nextAction: string;
  }
  | {
    readonly status: 'refused';
    readonly reason: string;
    readonly detail?: string;
    readonly nextAction: string;
  }
  | {
    readonly status: 'unconfirmed';
    readonly reason: 'commit_unknown';
    readonly lookupRef?: string;
    readonly nextAction: string;
  }
  | {
    readonly status: 'unavailable';
    readonly reason: 'schema_not_ready' | 'admission_unavailable';
    readonly missingColumns?: readonly string[];
    readonly nextAction: string;
  };

export type PendingDecisionValidationOutcome =
  | {
    readonly status: 'pending_host_confirmation';
    readonly protocol: typeof PENDING_DECISION_PROTOCOL;
    readonly inputDigest: string;
    readonly expiresAt: string;
    readonly nextAction: string;
  }
  | {
    readonly status: 'needs_input';
    readonly reason: 'invalid_declaration';
    readonly questions: readonly DecisionQuestionPrompt[];
    readonly issues: readonly DecisionValidationIssue[];
    readonly nextAction: string;
  }
  | {
    readonly status: 'refused';
    readonly reason: string;
    readonly nextAction: string;
  }
  | {
    readonly status: 'unavailable';
    readonly reason: 'schema_not_ready' | 'admission_unavailable';
    readonly missingColumns?: readonly string[];
    readonly nextAction: string;
  };

/**
 * Single live config gate checking whether `decisionRegistration.enabledHosts` includes `host`.
 */
export function isDecisionRegistrationEnabledForHost(
  workspaceDir: string,
  host: DecisionRegistrationHost,
): boolean {
  const loaded = loadPdConfigForPlugin(workspaceDir);
  if (!loaded.ok) return false;
  const hosts = loaded.effective.config.decisionRegistration?.enabledHosts;
  return Array.isArray(hosts) && hosts.includes(host);
}

function stop(reason: string) {
  return { status: 'refused' as const, reason, nextAction: '未登记。仅继续独立获准的工作，不要改用命令行重试。' };
}

function policySnapshot(connection: SqliteConnection) {
  const { active, faults } = loadActivePolicies(connection);
  if (faults.length) throw new Error('policy_unavailable');
  const live = active.filter((p) => p.mode === 'live');
  return {
    live,
    fingerprint: digestDecisionRegistrationInput(live),
    ...liveDecisionQuestions(live),
  };
}

function formatInvalidIssues(errors: readonly { path: string; message: string }[]) {
  return errors.slice(0, 16).map((e) => ({
    path: e.path
      .replace(/^acts\.weigh/, 'compare')
      .replace(/^acts\.clarify\./, '')
      .replace(/^acts\.|^decisionBasis\./, '')
      .replace(/^rationale$/, 'decision')
      .replace(/\.customAnswers\..*$/, '.answers')
      .slice(0, 240),
    code: 'invalid_field' as const,
    hint: '核对字段、类型、适用问题及实际证据。',
  }));
}

function buildNeedsInput(
  snapshot: ReturnType<typeof policySnapshot>,
  errors: readonly { path: string; message: string }[],
) {
  const questions = snapshot.checks.filter((q) =>
    errors.some((e) => e.path === `acts.${q.act}.customAnswers.${q.id}`),
  );
  if (questions.length > 64 || questions.some((q) => q.id.length > 256 || q.question.length > 500)) {
    return stop('policy_not_representable');
  }
  return {
    status: 'needs_input' as const,
    reason: 'invalid_declaration' as const,
    questions: questions.map((q) => ({ act: q.act, id: q.id, text: q.question })),
    issues: formatInvalidIssues(errors),
    nextAction: '请仅修正真实的缺口。不要补造检查结果或授权。',
  };
}

function computeObligation(
  live: readonly ActivePolicy[],
  declaration: ModeDeclarationV2,
  recordedActs: readonly string[],
): { obligation: DecisionObligationStatus; missingActs: string[] } {
  if (live.length === 0) return { obligation: 'none_observed', missingActs: [] };
  const requiredActs = new Set<string>();
  let hasAnyRequirement = false;
  let allCovered = true;
  for (const entry of live) {
    for (const act of entry.policy.obligation.acts) {
      hasAnyRequirement = true;
      if (!recordedActs.includes(act)) {
        allCovered = false;
        requiredActs.add(act);
      }
    }
    for (const check of entry.policy.obligation.customChecks) {
      hasAnyRequirement = true;
      const actRecord: unknown = Reflect.get(declaration.acts, check.act);
      const customAnswers: unknown = actRecord && typeof actRecord === 'object'
        ? Reflect.get(actRecord, 'customAnswers')
        : undefined;
      const answer: unknown = customAnswers && typeof customAnswers === 'object'
        ? Reflect.get(customAnswers, check.id)
        : undefined;
      if (typeof answer !== 'string' || answer.trim().length === 0) {
        allCovered = false;
        requiredActs.add(check.act);
      }
    }
  }
  if (!hasAnyRequirement) return { obligation: 'none_observed', missingActs: [] };
  return allCovered
    ? { obligation: 'satisfied_for_target', missingActs: [] }
    : { obligation: 'outstanding', missingActs: [...requiredActs] };
}

function computeCheckStatus(
  declaration: ModeDeclarationV2,
  crossCheck: ModeCrossCheck | null,
): DecisionCheckStatus {
  const hasOverridden = declaration.decisionBasis.principles.some((p) => p.overridden === true);
  if (hasOverridden) return 'conflict_observed';
  if (crossCheck === null) return 'not_applicable';

  const principleEntries = crossCheck.principles?.entries ?? [];
  const hasUnknownPrinciple = principleEntries.some((entry) => entry.status === 'unknown_id');
  const actScores = Object.values(crossCheck.acts ?? {});
  const hasLowActScore = actScores.some((entry) => entry !== undefined && entry.score !== null && entry.score < 0.5);
  if (hasUnknownPrinciple || hasLowActScore) return 'conflict_observed';

  const hasCheckedPrinciple = crossCheck.principles?.status === 'checked' && principleEntries.length > 0;
  const hasScoredAct = actScores.some((entry) => entry !== undefined && entry.score !== null);
  if (hasCheckedPrinciple || hasScoredAct) return 'no_conflict_observed';

  if (crossCheck.principles?.status === 'unavailable') return 'insufficient_evidence';
  return 'insufficient_evidence';
}

function computeNextAction(args: {
  replayed: boolean;
  declaration: ModeDeclarationV2;
  crossCheck: ModeCrossCheck | null;
  obligation: DecisionObligationStatus;
  missingActs: readonly string[];
}): string {
  const hasUnknownPrinciple = (args.crossCheck?.principles?.entries ?? [])
    .some((entry) => entry.status === 'unknown_id');
  if (hasUnknownPrinciple) {
    return '存在未在工作区匹配到的原则 ID，请核对上下文 ID 并仅继续允许的只读工作。';
  }
  if (args.declaration.decisionBasis.readOnly) {
    return '已记录只读承诺。继续允许的只读工作。';
  }
  if (args.obligation === 'outstanding' && args.missingActs.length > 0) {
    return `已登记，但当前生效规则仍缺：${args.missingActs.join('、')}。请补齐或核对当前授权。`;
  }
  if (args.replayed) {
    return '已确认原修订。重新核对当前授权。';
  }
  return '已登记。仅执行当前已获准的行动。';
}

function buildRegisteredReceipt(args: {
  revision: number;
  replayed: boolean;
  recordedActs: readonly string[];
  declaration: ModeDeclarationV2;
  crossCheck: ModeCrossCheck | null;
  live: readonly ActivePolicy[];
}) {
  const preset = Object.values(STATE_PRESETS).find((p) => p.id === args.declaration.mode);
  const { obligation, missingActs } = computeObligation(args.live, args.declaration, args.recordedActs);
  const check = computeCheckStatus(args.declaration, args.crossCheck);
  const warnings: string[] = [];
  if (args.crossCheck?.principles?.status === 'unavailable') {
    warnings.push('principle_cross_check_unavailable');
  }
  const nextAction = computeNextAction({
    replayed: args.replayed,
    declaration: args.declaration,
    crossCheck: args.crossCheck,
    obligation,
    missingActs,
  });
  return {
    status: 'registered' as const,
    revision: args.revision,
    replayed: args.replayed,
    recordedActs: args.recordedActs,
    obligation,
    check,
    coverage: preset
      ? {
        preset: preset.id,
        basis: 'this_revision' as const,
        covered: preset.acts.filter((id) => args.recordedActs.includes(id)),
        missing: preset.acts.filter((id) => !args.recordedActs.includes(id)),
      }
      : null,
    nextAction,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

function canonicalRealpath(target: string): string | null {
  if (!isAbsolute(target)) return null;
  try {
    return realpathSync.native(target);
  } catch {
    return null;
  }
}

/**
 * Single application-level commit service shared by MCP (`pd_register_decision`),
 * WorkBuddy synchronous `PostToolUse` callback, and `pd-cli` (`mode declare`).
 */
export async function registerModeDeclaration(
  args: RegisterModeDeclarationInput,
): Promise<DecisionRegistrationOutcome> {
  const platform = args.platform ?? process.platform;
  let enteredWrite = false;
  let liveSnapshot: ReturnType<typeof policySnapshot> | null = null;
  let resolvedDeclaration: ModeDeclarationV2 | null = null;
  let resolvedCrossCheck: ModeCrossCheck | null = null;

  try {
    const readiness = inspectModeDeclarationSchemaReadiness(args.connection);
    if (!readiness.ready) {
      return {
        status: 'unavailable' as const,
        reason: 'schema_not_ready' as const,
        missingColumns: readiness.missingColumns,
        nextAction: 'mode_declarations 表缺少来源追溯列，请先升级数据库架构后重试。',
      };
    }

    if (args.signal?.aborted || (args.stillAuthorized && !args.stillAuthorized())) {
      return stop('identity_unverified');
    }

    if (!checkHostSessionId(args.sessionId).ok) {
      return stop('identity_invalid');
    }

    const canonicalProjectRoot = canonicalRealpath(args.projectRoot);
    if (canonicalProjectRoot === null || canonicalProjectRoot !== args.projectRoot) {
      return stop('identity_invalid');
    }

    const snapshot = policySnapshot(args.connection);
    liveSnapshot = snapshot;

    const normalized = args.mode === 'v2_declaration'
      ? validateModeDeclarationV2(args.input, {
        projectRoot: canonicalProjectRoot,
        platform,
        requiredCustomCheckIds: snapshot.required,
      })
      : normalizeDecisionRegistration(args.input, {
        projectRoot: canonicalProjectRoot,
        platform,
        requiredCustomCheckIds: snapshot.required,
      });

    if (!normalized.ok) {
      return buildNeedsInput(snapshot, normalized.errors);
    }

    const { declaration } = normalized;
    resolvedDeclaration = declaration;

    let crossCheck: ModeCrossCheck | null = null;
    if (args.crossCheckOverride) {
      crossCheck = await args.crossCheckOverride(declaration);
    } else if (args.governanceWorkspace !== undefined) {
      const trajectoryRead = computeCrossCheckFromTrajectory({
        governanceWorkspace: args.governanceWorkspace,
        projectRoot: canonicalProjectRoot,
        sessionId: args.sessionId,
        hostKind: args.host,
        declaration,
        platform,
      });
      if (!trajectoryRead.ok) {
        return trajectoryRead.refusal;
      }
      const principleCrossCheck = await computePrincipleCrossCheck(
        args.governanceWorkspace,
        declaration.decisionBasis.principles,
      );
      crossCheck = {
        acts: trajectoryRead.crossCheck ?? {},
        principles: principleCrossCheck,
      };
    }
    resolvedCrossCheck = crossCheck;

    const store = new SqliteModeDeclarationStore(args.connection, { platform });
    const record = args.connection.getDb().transaction(() => {
      if (
        args.signal?.aborted
        || (args.stillAuthorized && !args.stillAuthorized())
        || canonicalRealpath(canonicalProjectRoot) !== canonicalProjectRoot
        || snapshot.fingerprint !== policySnapshot(args.connection).fingerprint
      ) {
        return null;
      }
      enteredWrite = true;
      return store.declare({
        hostKind: args.host,
        projectWorkspacePath: canonicalProjectRoot,
        hostSessionId: args.sessionId,
        ...(args.source ? { source: args.source } : {}),
        declaration,
        crossCheck,
        requiredCustomCheckIds: snapshot.required,
        // recordedAt is the durable registration boundary, not when the
        // asynchronous cross-check started. Historical decision views must
        // not see a declaration that had not yet been recorded.
        now: args.now ?? new Date(),
      });
    }).immediate();

    if (!record) return stop('authority_changed');
    return buildRegisteredReceipt({
      revision: record.revision,
      replayed: record.replayed === true,
      recordedActs: record.actIds,
      declaration,
      crossCheck,
      live: snapshot.live,
    });
  } catch (error) {
    if (error instanceof ModeDeclarationStoreError && error.code === 'invocation_conflict') {
      return stop(error.code);
    }
    if (enteredWrite) {
      const invocationKey = args.source?.invocationKey;
      const requestDigest = args.source?.requestDigest;
      if (invocationKey && requestDigest) {
        const readbackStart = Date.now();
        try {
          const store = new SqliteModeDeclarationStore(args.connection, { platform });
          const found = store.findBySourceInvocationKey(invocationKey);
          if (Date.now() - readbackStart <= READBACK_DEADLINE_MS && found && found.requestDigest === requestDigest) {
            return buildRegisteredReceipt({
              revision: found.record.revision,
              replayed: true,
              recordedActs: found.record.actIds,
              declaration: resolvedDeclaration ?? found.record.declaration,
              crossCheck: resolvedCrossCheck ?? found.record.crossCheck,
              live: liveSnapshot?.live ?? [],
            });
          }
        } catch {
          // Bounded read-back failed; fall through to unconfirmed.
        }
      }
      return {
        status: 'unconfirmed' as const,
        reason: 'commit_unknown' as const,
        ...(invocationKey ? { lookupRef: invocationKey.slice(0, 12) } : {}),
        nextAction: '先核查原修订，不要重复提交。',
      };
    }
    return {
      status: 'unavailable' as const,
      reason: 'admission_unavailable' as const,
      nextAction: '未登记。继续已获准的独立工作。',
    };
  }
}

/**
 * WorkBuddy Path B pre-validation: validates config gate, schema readiness,
 * input normalization, and live policy questions without writing anything.
 */
export function validatePendingDecisionRegistration(
  args: ValidatePendingDecisionRegistrationInput,
): PendingDecisionValidationOutcome {
  const platform = args.platform ?? process.platform;
  const ttlMs = args.ttlMs ?? 5_000;
  const nowMs = (args.now ?? new Date()).getTime();
  try {
    if (args.governanceWorkspace !== undefined && !isDecisionRegistrationEnabledForHost(args.governanceWorkspace, args.host)) {
      return stop('host_decision_registration_disabled');
    }
    const readiness = inspectModeDeclarationSchemaReadiness(args.connection);
    if (!readiness.ready) {
      return {
        status: 'unavailable' as const,
        reason: 'schema_not_ready' as const,
        missingColumns: readiness.missingColumns,
        nextAction: 'mode_declarations 表缺少来源追溯列，请先升级数据库架构后重试。',
      };
    }
    const canonicalProjectRoot = canonicalRealpath(args.projectRoot);
    if (canonicalProjectRoot === null || canonicalProjectRoot !== args.projectRoot) {
      return stop('identity_invalid');
    }
    const snapshot = policySnapshot(args.connection);
    const normalized = normalizeDecisionRegistration(args.input, {
      projectRoot: canonicalProjectRoot,
      platform,
      requiredCustomCheckIds: snapshot.required,
    });
    if (!normalized.ok) {
      return buildNeedsInput(snapshot, normalized.errors);
    }
    return {
      status: 'pending_host_confirmation' as const,
      protocol: PENDING_DECISION_PROTOCOL,
      inputDigest: digestDecisionRegistrationInput(args.input),
      expiresAt: new Date(nowMs + ttlMs).toISOString(),
      nextAction: '已通过预校验但尚未写入。等待宿主确认并提交本次调用。',
    };
  } catch {
    return {
      status: 'unavailable' as const,
      reason: 'admission_unavailable' as const,
      nextAction: '未登记。继续已获准的独立工作。',
    };
  }
}

/** Direct, fully attested dispatch only. Neither the model nor the transport chooses the database. */
export function createDecisionRegistrationCapability(
  connection: SqliteConnection,
  host: DecisionRegistrationHost,
  verify: (meta: unknown) => VerifiedDecisionInvocation | null,
): {
  host: DecisionRegistrationHost;
  schema: typeof decisionRegistrationSchema;
  submit(input: unknown, meta: unknown, signal: AbortSignal): Promise<unknown>;
} {
  return {
    host,
    schema: decisionRegistrationSchema,
    async submit(input: unknown, meta: unknown, signal: AbortSignal) {
      let origin: VerifiedDecisionInvocation | null = null;
      try {
        origin = verify(meta);
      } catch {
        return {
          status: 'unavailable' as const,
          reason: 'admission_unavailable' as const,
          nextAction: '未登记。继续已获准的独立工作。',
        };
      }
      if (!origin || signal.aborted || !origin.stillAuthorized()) {
        return stop('identity_unverified');
      }
      const { instanceId, projectRoot, sessionId, callId, turnId } = origin;
      if (
        ![instanceId, sessionId, callId, turnId].every((id) => checkHostSessionId(id).ok)
        || !isAbsolute(projectRoot)
        || canonicalRealpath(projectRoot) !== projectRoot
      ) {
        return stop('identity_invalid');
      }
      const source: DecisionRegistrationSource = {
        invocationKey: digestDecisionRegistrationInput([host, instanceId, sessionId, turnId, callId]),
        requestDigest: digestDecisionRegistrationInput(input),
      };
      return registerModeDeclaration({
        connection,
        host,
        projectRoot,
        sessionId,
        input,
        mode: 'mcp_registration',
        source,
        stillAuthorized: () => origin.stillAuthorized(),
        crossCheckOverride: (declaration) => origin.crossCheck(declaration),
        signal,
      });
    },
  };
}
