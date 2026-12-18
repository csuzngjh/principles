/**
 * pd rule — RulePolicyV2 owner-facing inspection commands.
 *
 * `pd rule replay` is strictly read-only: it validates an artifact's policy,
 * opens trajectory.db read-only through host-runtime, replays in memory, and
 * compares sha256 of trajectory.db plus -wal (when present) before and after.
 * A concurrent external change is reported as replay evidence invalid; this
 * command itself never writes database or filesystem state.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Command } from 'commander';
import { SqliteConnection, SqlitePIArtifactStore } from '@principles/core/runtime';
import {
  COGNITIVE_ACT_REGISTRY_VERSION,
  FACT_CATALOG_VERSION,
  effectiveExemptPrefixes,
  simulatePolicyReplay,
  validateRulePolicyV2,
  runPolicyTests,
  buildPolicyCaseMatrix,
  runPolicyCaseMatrix,
  type HostPolicyDefaults,
  type MatrixCaseResult,
  type PolicyEnv,
  type PolicyMatrixBuild,
  type PolicyTestCaseResult,
  type PolicyTestReport,
  type ReplayReport,
  type RulePolicyV2,
} from '@principles/core/runtime/internalization/rule-policy-gate';
import { readPolicyReplaySessionTimelines } from '@principles/host-runtime';
import { BUILTIN_EXEMPT_PREFIXES } from '@principles/host-runtime/rule-policy-host-defaults';
import { resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import { emitResult } from '../services/cli-output.js';
import { registerRuleLabelCommand } from './rule-label.js';
import { registerRuleChallengerCommands } from './rule-challenger.js';
import { resolveWorkspaceDir } from '../resolve-workspace.js';

interface ReplayOptions {
  artifactId?: string;
  workspace?: string;
  since?: string;
  json?: boolean;
}

interface LoadedPolicy {
  readonly policy: RulePolicyV2;
  readonly ruleId: string;
  readonly factCatalogVersion: number;
  readonly actRegistryVersion: number;
}

export interface RuleReplayOutput {
  readonly status: 'ok' | 'refused';
  readonly artifactId?: string;
  readonly workspace?: string;
  readonly since?: string;
  readonly report?: ReplayReport;
  readonly artifactTests?: { readonly total: number; readonly passed: number; readonly failed: number; readonly failedCaseIds: readonly string[] };
  readonly fixedMatrix?: { readonly total: number; readonly passed: number; readonly failed: number; readonly failedCaseIds: readonly string[]; readonly notEvaluable?: string };
  readonly skippedUnscopedRows?: number;
  readonly skippedRoutes?: Record<string, number>;
  readonly integrity?: {
    readonly trajectoryDb: 'unchanged';
    readonly wal: 'unchanged' | 'absent';
    readonly shmNote: 'readonly_open_may_create_shm';
  };
  readonly reason?: string;
  readonly nextAction?: string;
  readonly detail?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function own(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function positiveInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : null;
}

function sha256File(filePath: string): string {
  const fd = fs.openSync(filePath, 'r');
  try {
    const hash = crypto.createHash('sha256');
    const buffer = Buffer.alloc(1024 * 1024);
    for (;;) {
      const count = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (count === 0) break;
      hash.update(buffer.subarray(0, count));
    }
    return hash.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

interface TrajectoryHashSnapshot {
  readonly db: string;
  readonly wal: string | null;
}

function hashSnapshot(workspaceDir: string): TrajectoryHashSnapshot {
  const dbPath = resolveTrajectoryDbPath(workspaceDir);
  const walPath = `${dbPath}-wal`;
  return {
    db: sha256File(dbPath),
    wal: fs.existsSync(walPath) ? sha256File(walPath) : null,
  };
}

function sameSnapshot(left: TrajectoryHashSnapshot, right: TrajectoryHashSnapshot): boolean {
  return left.db === right.db && left.wal === right.wal;
}

function parseSince(value: string | undefined): { readonly ok: true; readonly since?: string } | { readonly ok: false; readonly reason: string } {
  if (value === undefined) return { ok: true };
  const match = /^(7|30)d$/.exec(value);
  if (match === null) return { ok: false, reason: 'since_invalid' };
  const days = Number(match[1]);
  return { ok: true, since: new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString() };
}

async function loadPolicy(workspaceDir: string, artifactId: string): Promise<LoadedPolicy> {
  const connection = new SqliteConnection({ workspaceDir, readonly: true, bootstrapIfMissing: false });
  try {
    const store = new SqlitePIArtifactStore(connection);
    const artifact = await store.getArtifactById(artifactId);
    if (artifact === null) throw new Error('artifact_not_found');
    let content: unknown;
    try {
      content = JSON.parse(artifact.contentJson);
    } catch (error: unknown) {
      throw new Error(`artifact_content_json_invalid:${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    if (!isRecord(content)) throw new Error('artifact_content_not_object');
    const validated = validateRulePolicyV2(own(content, 'rulePolicy'));
    if (!validated.ok) {
      const detail = validated.errors.slice(0, 5).map((error) => `${error.path}: ${error.message}`).join('; ');
      throw new Error(`policy_artifact_invalid:${detail}`);
    }
    const factCatalogVersion = positiveInteger(own(content, 'factCatalogVersion'));
    const actRegistryVersion = positiveInteger(own(content, 'actRegistryVersion'));
    if (factCatalogVersion === null || actRegistryVersion === null) throw new Error('policy_artifact_versions_missing');
    if (factCatalogVersion > FACT_CATALOG_VERSION || actRegistryVersion > COGNITIVE_ACT_REGISTRY_VERSION) {
      throw new Error(`catalog_version_unsupported:fact=${factCatalogVersion},act=${actRegistryVersion}`);
    }
    const ruleIdValue = own(content, 'ruleId');
    return {
      policy: validated.policy,
      ruleId: typeof ruleIdValue === 'string' && ruleIdValue.trim().length > 0 ? ruleIdValue : artifact.sourceRuleId ?? artifact.artifactId,
      factCatalogVersion,
      actRegistryVersion,
    };
  } finally {
    connection.close();
  }
}

function refuse(json: boolean, output: Omit<RuleReplayOutput, 'status'> & { readonly reason: string; readonly nextAction: string }): void {
  emitResult({ status: 'refused', ...output } satisfies RuleReplayOutput, {
    json,
    formatText: (value) => `Error: ${value.reason}${value.detail === undefined ? '' : ` (${value.detail})`}\n→ ${value.nextAction}`,
  });
  process.exitCode = 1;
}

function formatReport(output: RuleReplayOutput): string {
  const { report } = output;
  if (report === undefined) return `Error: ${output.reason ?? 'unknown'}\n→ ${output.nextAction ?? 'retry'}`;
  const lines = [
    `RulePolicy replay: ${output.artifactId ?? ''}`,
    `simulated enforcement: ${report.simulatedEnforcement.start} (${report.simulatedEnforcementSource}; no reminder escalation simulated)`,
    `source case triggered: ${report.sourceCaseTriggered ? 'yes' : 'no'}`,
    `sessions with applicable actions: ${report.sessionsWithApplicableActions}`,
    `sessions first triggered: ${report.sessionsFirstTriggered}`,
    `trigger share (sessions): ${report.triggerShare.toFixed(3)}`,
    `judgement trigger share: ${report.judgementTriggerShare.toFixed(3)} (${report.judgementTriggerTriggeredJudgements}/${report.judgementTriggerApplicableJudgements}, source sessions excluded: ${report.judgementTriggerExcludedSessions})`,
    `unknown share: ${report.unknownShare.toFixed(3)}`,
    `target unproven share: ${report.targetUnprovenShare.toFixed(3)}`,
    `artifact tests: ${output.artifactTests?.passed ?? 0}/${output.artifactTests?.total ?? 0} passed`,
    `fixed matrix: ${output.fixedMatrix?.passed ?? 0}/${output.fixedMatrix?.total ?? 0} passed`,
  ];
  for (const sample of report.samples) {
    lines.push(`sample ${sample.sessionIdPrefix} call ${sample.sequence} (${sample.cause}, ${sample.conclusion}): ${sample.explanation.join('; ') || sample.reason}`);
  }
  lines.push(`integrity: trajectory.db ${output.integrity?.trajectoryDb ?? 'unchecked'}, wal ${output.integrity?.wal ?? 'unchecked'}`);
  return lines.join('\n');
}

export async function handleRuleReplay(opts: ReplayOptions): Promise<void> {
  const json = opts.json ?? false;
  if (typeof opts.artifactId !== 'string' || opts.artifactId.trim().length === 0) {
    refuse(json, {
      reason: 'missing_argument',
      nextAction: 'Pass --artifact-id <id>. Usage: pd rule replay --artifact-id <id> [--workspace <dir>] [--since 7d|30d] [--json].',
    });
    return;
  }
  const sinceParsed = parseSince(opts.since);
  if (!sinceParsed.ok) {
    refuse(json, {
      reason: sinceParsed.reason,
      nextAction: 'Use --since 7d or --since 30d, or omit --since to replay all retained trajectory rows.',
    });
    return;
  }

  let workspaceDir: string;
  try {
    workspaceDir = opts.workspace === undefined ? resolveWorkspaceDir() : path.resolve(opts.workspace);
  } catch (error: unknown) {
    refuse(json, {
      reason: 'workspace_unavailable',
      detail: error instanceof Error ? error.message : String(error),
      nextAction: 'Pass --workspace <dir> for the initialized governance workspace that owns state.db and trajectory.db.',
    });
    return;
  }

  try {
    const loaded = await loadPolicy(workspaceDir, opts.artifactId);
    const before = hashSnapshot(workspaceDir);
    const timelines = readPolicyReplaySessionTimelines(workspaceDir, loaded.policy, {
      ...(sinceParsed.since === undefined ? {} : { since: sinceParsed.since }),
    });
    const env: PolicyEnv = {
      locale: 'zh-CN',
      platform: process.platform,
      ruleId: loaded.ruleId,
      effectiveExemptPrefixes: effectiveExemptPrefixes(loaded.policy, { builtin: BUILTIN_EXEMPT_PREFIXES, hostDefault: [] }),
    };
    const report = simulatePolicyReplay(loaded.policy, timelines.timelines, env);
    const artifactTests: PolicyTestReport = runPolicyTests(loaded.policy, [], env);
    const hostDefaults: HostPolicyDefaults = { exemptPrefixes: env.effectiveExemptPrefixes };
    const matrixBuild: PolicyMatrixBuild = buildPolicyCaseMatrix(loaded.policy, loaded.policy.suggestedEnforcement, hostDefaults);
    const matrixResults: readonly MatrixCaseResult[] = matrixBuild.evaluable ? runPolicyCaseMatrix(matrixBuild.cases, env) : [];
    const failedTestIds = artifactTests.results.filter((result: PolicyTestCaseResult) => !result.pass).map((result) => result.id);
    const matrixPassed = matrixResults.filter((result) => result.pass).length;
    const after = hashSnapshot(workspaceDir);
    if (!sameSnapshot(before, after)) {
      refuse(json, {
        artifactId: opts.artifactId,
        workspace: workspaceDir,
        reason: 'trajectory_changed_during_replay',
        nextAction: 'Retry when the host is not writing trajectory rows; this replay wrote nothing and its evidence snapshot was not stable.',
      });
      return;
    }
    const output: RuleReplayOutput = {
      status: 'ok',
      artifactId: opts.artifactId,
      workspace: workspaceDir,
      ...(opts.since === undefined ? {} : { since: opts.since }),
      report,
      artifactTests: { total: artifactTests.total, passed: artifactTests.passed, failed: artifactTests.failed, failedCaseIds: failedTestIds },
      fixedMatrix: matrixBuild.evaluable ? {
        total: matrixResults.length,
        passed: matrixPassed,
        failed: matrixResults.length - matrixPassed,
        failedCaseIds: matrixResults.filter((result) => !result.pass).map((result) => result.id),
      } : { total: 0, passed: 0, failed: 0, failedCaseIds: [], notEvaluable: matrixBuild.reason },
      skippedUnscopedRows: timelines.skippedUnscopedRows,
      skippedRoutes: timelines.skippedRoutes,
      integrity: { trajectoryDb: 'unchanged', wal: before.wal === null ? 'absent' : 'unchanged', shmNote: 'readonly_open_may_create_shm' },
    };
    emitResult(output, { json, formatText: formatReport });
  } catch (error: unknown) {
    refuse(json, {
      artifactId: opts.artifactId,
      workspace: workspaceDir,
      reason: 'replay_failed',
      detail: error instanceof Error ? error.message : String(error),
      nextAction: 'Check that the artifact is a valid RulePolicyV2 artifact and that trajectory.db exists and is readable. Nothing was written.',
    });
  }
}

export function registerRuleCommand(program: Command): void {
  const rule = program
    .command('rule')
    .description('RulePolicyV2 inspection commands');

  rule
    .command('replay')
    .description('Read-only replay of a RulePolicyV2 artifact over retained trajectory sessions')
    .requiredOption('--artifact-id <id>', 'PI artifact id containing contentJson.rulePolicy')
    .option('-w, --workspace <path>', 'Governance workspace directory')
    .option('--since <window>', 'Replay only rows in the window: 7d or 30d')
    .option('--json', 'Output exactly one JSON object')
    .action(async (opts: ReplayOptions) => {
      await handleRuleReplay(opts);
    });

  registerRuleLabelCommand(rule);
  registerRuleChallengerCommands(rule);
}
