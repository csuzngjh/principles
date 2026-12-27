/**
 * `pd_register_decision` production assembly for all three PD hosts
 * (SPEC-PD-RULE-POLICY-DECISION-CHAIN-001 v0.7 §2.3 / M1–M3, M5, M8).
 *
 * Startup gate: returns an enabled capability ONLY when `host !== null` AND
 * the effective configuration enables `host` in `decisionRegistration.enabledHosts`.
 * An absent host list defaults to the supported hosts; an explicit empty
 * list (or an omitted host in a subset) leaves the tool unregistered on
 * `tools/list`. A malformed `.pd/config.yaml` degrades the decision tool
 * cleanly (`pd_config_invalid`) without affecting recall or submit.
 *
 * Runtime authority: EVERY request re-reads `.pd/config.yaml` and checks both
 * `isDecisionRegistrationEnabledForHost(workspaceDir, host)` and
 * `host_identity_minimal_metadata.enabled === true` so revocation takes effect
 * immediately without restarting the MCP server.
 *
 * Per-request host identity verification:
 *   - Codex: `_meta` via `readCodexPainInvocation` + `readHostDecisionAttestation`
 *     for `'codex'` → direct synchronous commit (`registered`). Missing, expired,
 *     or conflicting attestation fails closed (`refused`, zero writes).
 *   - WorkBuddy: `_meta` via `resolveHostSubmissionContext('workbuddy', meta)`.
 *     - `pd.host-context.v1` with `(sessionId, toolCallId)` matching WorkBuddy's
 *       `PreToolUse` attestation → direct synchronous commit (`registered`).
 *     - `baggage`-only (`codebuddy.session_id`, no `toolCallId`) → pre-validation
 *       via `validatePendingDecisionRegistration` returning
 *       `pending_host_confirmation` (zero writes; WorkBuddy `PostToolUse` commits).
 *     - Conflicting or missing identity → fail closed (`refused`, zero writes).
 *   - OpenClaw: `_meta` via `resolveHostSubmissionContext('openclaw', meta)`.
 *     - `pd.host-context.v1` with `(sessionId, toolCallId)` matching OpenClaw's
 *       `before_tool_call` attestation → direct synchronous commit (`registered`).
 *     - Absent `_meta` or missing `toolCallId` → fail closed (`refused`,
 *       `reason: 'identity_unverified'`, zero writes — never emits
 *       `pending_host_confirmation`).
 */
import * as fs from 'node:fs';
import {
  computeFeatureFlagsFromConfig,
  resolveHostSubmissionContext,
  SqliteConnection,
} from '@principles/core/runtime';
import { loadPdConfigForPlugin } from '@principles/host-runtime/pd-config';
import {
  computeCrossCheckFromTrajectory,
  computePrincipleCrossCheck,
  createDecisionRegistrationCapability,
  decisionRegistrationSchema,
  isDecisionRegistrationEnabledForHost,
  readCodexPainInvocation,
  readHostDecisionAttestation,
  validatePendingDecisionRegistration,
  type HostDecisionAttestationResult,
} from '@principles/host-runtime';
import type { DecisionCapability } from './decision-tool.js';
import type { PdMcpHost } from './workspace.js';

export interface DecisionAssemblyResult {
  readonly ok: boolean;
  /** Present ONLY when `ok === true` AND the effective decisionRegistration.enabledHosts includes host. */
  readonly capability?: DecisionCapability;
  /** Fixed closed reason code safe for logs (never raw paths or YAML fragments). */
  readonly reasonCode?: 'pd_config_invalid';
  /** Number of config validation errors (scalar count leaks nothing). */
  readonly errorCount?: number;
}

const FALLBACK_TURN_ID = 'no_turn';
const SAFE_REASON_RE = /^[a-z_]{1,80}$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isMinimalMetadataGranted(workspaceDir: string): boolean {
  const loaded = loadPdConfigForPlugin(workspaceDir);
  if (!loaded.ok) return false;
  return computeFeatureFlagsFromConfig(loaded.effective).flags.host_identity_minimal_metadata?.enabled === true;
}

function checkLiveAuthority(workspaceDir: string, host: PdMcpHost): { ok: true } | { ok: false; reason: string; nextAction: string } {
  const loaded = loadPdConfigForPlugin(workspaceDir);
  if (!loaded.ok) {
    return {
      ok: false,
      reason: 'pd_config_invalid',
      nextAction: '当前工作区配置无效，未登记。仅继续独立获准的工作。',
    };
  }
  const hosts = loaded.effective.config.decisionRegistration?.enabledHosts;
  if (!Array.isArray(hosts) || !hosts.includes(host)) {
    return {
      ok: false,
      reason: 'host_decision_registration_disabled',
      nextAction: '当前宿主未启用决策登记，未登记。仅继续独立获准的工作。',
    };
  }
  if (computeFeatureFlagsFromConfig(loaded.effective).flags.host_identity_minimal_metadata?.enabled !== true) {
    return {
      ok: false,
      reason: 'blocked_by_consent',
      nextAction: '最小身份元数据授权未开启，未登记。仅继续独立获准的工作。',
    };
  }
  return { ok: true };
}

function refused(reason: string, nextAction = '未登记。仅继续独立获准的工作，不要改用命令行重试。') {
  return {
    status: 'refused' as const,
    reason: SAFE_REASON_RE.test(reason) ? reason : 'identity_unverified',
    nextAction,
  };
}

function mapAttestationFailure(status: Exclude<HostDecisionAttestationResult['status'], 'attested'>): ReturnType<typeof refused> {
  switch (status) {
    case 'expired':
      return refused('attestation_expired', '宿主调用证明已过期，未登记。仅继续独立获准的工作。');
    case 'conflict':
      return refused('attestation_conflict', '宿主调用证明与当前请求不一致，未登记。仅继续独立获准的工作。');
    case 'unavailable':
      return refused('attestation_unavailable', '工作区状态不可用，未登记。仅继续独立获准的工作。');
    case 'absent':
    case 'inconclusive':
    default:
      return refused('identity_unverified', '缺少有效的宿主调用证明，未登记。仅继续独立获准的工作。');
  }
}

/**
 * Strip optional internal fields (`detail`, `missingColumns`) that are not part
 * of the strict MCP receipt contract so `decision-tool.ts` never misclassifies
 * a known refusal/unavailable receipt as `commit_unknown` and never leaks raw
 * error strings or filesystem paths.
 */
function sanitizeOutcomeForMcp(raw: unknown): unknown {
  if (!isPlainRecord(raw)) return raw;
  const {status} = raw;
  if (status === 'refused' || status === 'unavailable' || status === 'needs_input' || status === 'unconfirmed') {
    const out: Record<string, unknown> = {
      status,
      reason: typeof raw.reason === 'string' && SAFE_REASON_RE.test(raw.reason) ? raw.reason : 'admission_unavailable',
      nextAction: typeof raw.nextAction === 'string' && raw.nextAction.length > 0
        ? raw.nextAction.slice(0, 500)
        : '未登记。仅继续独立获准的工作。',
    };
    if (status === 'unconfirmed' && typeof raw.lookupRef === 'string' && /^[a-f0-9]{8,64}$/.test(raw.lookupRef)) {
      out.lookupRef = raw.lookupRef;
    }
    if (Array.isArray(raw.issues)) {
      out.issues = raw.issues;
    }
    if (Array.isArray(raw.questions)) {
      out.questions = raw.questions;
    }
    return out;
  }
  return raw;
}

function canonicalRealpath(target: string): string | null {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return null;
  }
}

async function withWorkspaceConnection<T>(
  workspaceDir: string,
  fn: (connection: SqliteConnection) => Promise<T> | T,
): Promise<T> {
  const connection = new SqliteConnection({ workspaceDir, bootstrapIfMissing: false });
  try {
    return await fn(connection);
  } finally {
    connection.close();
  }
}

/**
 * Assemble the production `pd_register_decision` capability bound to
 * `workspaceDir` and `host`.
 */
export function assembleDecisionCapability(
  workspaceDir: string,
  host: PdMcpHost,
): DecisionAssemblyResult {
  const loaded = loadPdConfigForPlugin(workspaceDir);
  if (!loaded.ok) {
    return {
      ok: false,
      reasonCode: 'pd_config_invalid',
      errorCount: loaded.errors.length,
    };
  }

  const enabledHosts = loaded.effective.config.decisionRegistration?.enabledHosts;
  if (!Array.isArray(enabledHosts) || !enabledHosts.includes(host)) {
    return { ok: true };
  }

  // The same authoritative schema the registration service uses; no startup database connection.
  const schema = decisionRegistrationSchema;

  const commitAttested = async (params: {
    input: unknown;
    meta: unknown;
    signal: AbortSignal;
    invocationKey: string;
    projectRoot: string;
    sessionId: string;
    turnId: string;
    callId: string;
  }): Promise<unknown> => {
    let crossCheckRefusal = false;
    const raw = await withWorkspaceConnection(workspaceDir, async (connection) => {
      const capability = createDecisionRegistrationCapability(connection, host, () => ({
        invocationKey: params.invocationKey,
        projectRoot: params.projectRoot,
        sessionId: params.sessionId,
        turnId: params.turnId,
        callId: params.callId,
        stillAuthorized: () => {
          if (!isDecisionRegistrationEnabledForHost(workspaceDir, host) || !isMinimalMetadataGranted(workspaceDir)) return false;
          const current = readHostDecisionAttestation({
            governanceWorkspace: workspaceDir, host, sessionId: params.sessionId,
            ...(host === 'codex' ? { turnId: params.turnId } : {}),
            callId: params.callId, request: params.input,
          });
          return current.status === 'attested' && current.attestation.key === params.invocationKey
            && current.attestation.projectRoot === params.projectRoot;
        },
        async crossCheck(declaration) {
          const trajectoryRead = computeCrossCheckFromTrajectory({
            governanceWorkspace: workspaceDir,
            projectRoot: params.projectRoot,
            sessionId: params.sessionId,
            hostKind: host,
            declaration,
            platform: process.platform,
          });
          if (!trajectoryRead.ok) {
            crossCheckRefusal = true;
            throw new Error('cross_check_unavailable');
          }
          const principles = await computePrincipleCrossCheck(
            workspaceDir,
            declaration.decisionBasis.principles,
          );
          return {
            acts: trajectoryRead.crossCheck ?? {},
            principles,
          };
        },
      }));
      return capability.submit(params.input, params.meta, params.signal);
    });
    if (crossCheckRefusal) {
      return refused('cross_check_unavailable', '轨迹库不可读，未登记。仅继续独立获准的工作。');
    }
    return sanitizeOutcomeForMcp(raw);
  };

  const capability: DecisionCapability = {
    host,
    schema,
    async submit(input: unknown, meta: unknown, signal: AbortSignal): Promise<unknown> {
      const authority = checkLiveAuthority(workspaceDir, host);
      if (!authority.ok) {
        return refused(authority.reason, authority.nextAction);
      }
      if (signal.aborted) {
        return refused('identity_unverified');
      }

      if (host === 'codex') {
        const invocation = readCodexPainInvocation(meta);
        if (invocation === null) {
          return refused('identity_unverified', '缺少有效的 Codex 调用元数据，未登记。仅继续独立获准的工作。');
        }
        const attested = readHostDecisionAttestation({
          governanceWorkspace: workspaceDir,
          host: 'codex',
          sessionId: invocation.threadId,
          turnId: invocation.turnId,
          callId: invocation.callId,
          request: input,
        });
        if (attested.status !== 'attested') {
          return mapAttestationFailure(attested.status);
        }
        return commitAttested({
          input,
          meta,
          signal,
          invocationKey: attested.attestation.key,
          projectRoot: attested.attestation.projectRoot,
          sessionId: invocation.threadId,
          turnId: invocation.turnId,
          callId: invocation.callId,
        });
      }

      const recordMeta = isPlainRecord(meta) ? meta : undefined;
      const resolved = resolveHostSubmissionContext(host, recordMeta);
      if (resolved.status === 'invalid') {
        return refused('host_context_invalid', '宿主上下文元数据冲突或无效，未登记。仅继续独立获准的工作。');
      }
      if (resolved.status === 'missing') {
        return refused('identity_unverified', '缺少可信的宿主上下文元数据，未登记。仅继续独立获准的工作。');
      }

      const { sessionId, submissionTurnId, toolCallId } = resolved.context;

      if (toolCallId !== undefined) {
        const attested = readHostDecisionAttestation({
          governanceWorkspace: workspaceDir,
          host,
          sessionId,
          // Both native hooks attest at session + physical tool-call granularity.
          // A transport-only turn id must not change the hook lookup key.
          callId: toolCallId,
          request: input,
        });
        if (attested.status !== 'attested') {
          return mapAttestationFailure(attested.status);
        }
        return commitAttested({
          input,
          meta,
          signal,
          invocationKey: attested.attestation.key,
          projectRoot: attested.attestation.projectRoot,
          sessionId,
          turnId: submissionTurnId ?? FALLBACK_TURN_ID,
          callId: toolCallId,
        });
      }

      if (host === 'workbuddy') {
        // WorkBuddy baggage-only `_meta`: pre-validate with ZERO writes and
        // return `pending_host_confirmation` so WorkBuddy's synchronous
        // `PostToolUse` hook performs the actual commit.
        const projectRoot = canonicalRealpath(workspaceDir);
        if (projectRoot === null) {
          return refused('identity_invalid');
        }
        const pending = await withWorkspaceConnection(workspaceDir, (connection) =>
          validatePendingDecisionRegistration({
            connection,
            governanceWorkspace: workspaceDir,
            host: 'workbuddy',
            projectRoot,
            input,
          }),
        );
        return sanitizeOutcomeForMcp(pending);
      }

      // OpenClaw `after_tool_call` returns void, so a missing toolCallId can
      // never be confirmed post-hoc. Fail closed with zero writes.
      return refused('identity_unverified', '缺少可信的 OpenClaw 调用标识，未登记。仅继续独立获准的工作。');
    },
  };

  return { ok: true, capability };
}
