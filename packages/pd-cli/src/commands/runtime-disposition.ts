/**
 * pd runtime disposition — Read-only unified evidence disposition & backlog
 * recovery preview (SPEC-PD-EVIDENCE-RECOVERY-001 FR-07 / FR-08).
 *
 * Strictly read-only: zero DB writes, zero LLM calls.
 * Reuses `projectWorkspaceEvidenceDisposition` from `@principles/host-runtime`,
 * the exact same projection consumed by Console and Companion.
 */
import * as path from 'node:path';
import type { Command } from 'commander';
import {
  projectWorkspaceEvidenceDisposition,
  type WorkspaceEvidenceDispositionReport,
} from '@principles/host-runtime';
import { resolveWorkspaceDir } from '../resolve-workspace.js';

export interface RuntimeDispositionOptions {
  readonly workspace?: string;
  readonly recoveryPreview?: boolean;
  readonly maxItems?: number;
  readonly json?: boolean;
}

function formatText(report: WorkspaceEvidenceDispositionReport): string {
  const s = report.summary;
  const lines = [
    `Evidence Disposition (${report.checkedAt})`,
    `Workspace: ${report.workspaceDir}`,
    `  Owner action required:      ${s.ownerActionRequired}`,
    `  System waiting:             ${s.systemWaiting}`,
    `  Engineering / restricted:   ${s.engineeringIssues}`,
    `  Recoverable backlog:        ${s.recoverableBacklog}`,
    `  Inconclusive / ended:       ${s.inconclusiveOrEnded}`,
    `  Unreadable / corrupt:       ${s.unreadableOrCorrupt}`,
    `  Runnable pending tasks:     ${s.runnablePending}`,
    `  Dependency-blocked pending: ${s.dependencyBlockedPending}`,
  ];
  if (report.hostAuthorizations.length > 0) {
    lines.push('Host Authorizations:');
    for (const auth of report.hostAuthorizations) {
      lines.push(
        `  - ${auth.hostKind}: mode=${auth.mode} ok=${String(auth.ok)} purpose=${auth.purpose ?? 'none'}`
        + (auth.scopeConflict ? ' [SCOPE_CONFLICT]' : ''),
      );
    }
  }
  if (report.observationCoverage) {
    const oc = report.observationCoverage;
    lines.push(`Observation Opportunities: OPEN=${oc.open} INDETERMINATE=${oc.indeterminate} CLOSED=${oc.closed}`);
  }
  if (report.engineeringGroups.length > 0) {
    lines.push('Engineering Issue Groups:');
    for (const group of report.engineeringGroups) {
      lines.push(`  - [${group.hostKind}/${group.purpose}] ${group.reasonCode}: ${group.count}`);
    }
  }
  if (report.unavailable.length > 0) {
    lines.push('Unavailable Sources:');
    for (const u of report.unavailable) {
      lines.push(`  - ${u.source}: ${u.reason}`);
    }
  }
  return lines.join('\n');
}

export async function handleRuntimeDisposition(opts: RuntimeDispositionOptions): Promise<void> {
  const workspaceDir = opts.workspace ? path.resolve(opts.workspace) : resolveWorkspaceDir();
  const report = projectWorkspaceEvidenceDisposition({
    workspaceDir,
    includeRecoveryPreview: opts.recoveryPreview === true,
    ...(opts.maxItems !== undefined && Number.isFinite(opts.maxItems) ? { maxItems: Math.floor(opts.maxItems) } : {}),
  });
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  console.log(formatText(report));
}

export function registerRuntimeDispositionCommand(runtimeCmd: Command): void {
  runtimeCmd
    .command('disposition')
    .description('Read-only unified evidence disposition and backlog recovery preview')
    .option('-w, --workspace <path>', 'Workspace directory')
    .option('--recovery-preview', 'Include read-only backlog recovery preview')
    .option('--max-items <n>', 'Maximum items to return', (v) => Number.parseInt(v, 10))
    .option('--json', 'Emit strict JSON result')
    .action(async (opts: RuntimeDispositionOptions) => {
      await handleRuntimeDisposition(opts);
    });
}
