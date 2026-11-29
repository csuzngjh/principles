/**
 * `pd openclaw setup` — OpenClaw conversation-ingestion consent CLI (Fix-H,
 * P0 consent re-audit 2026-11-29).
 *
 * Before this command, OpenClaw was the only PD host with NO Owner consent
 * entry: the ledger v3 already supported hostKind 'openclaw', the consumption
 * gates already consulted it, but nothing could RECORD a grant or a
 * revocation — and the capture layer didn't consult it at all (Fix-A closes
 * the capture half). This command mirrors `pd workbuddy setup` semantics on
 * the existing ledger authority:
 *
 *   --show-disclosure : print the disclosure (read-only early exit)
 *   --accept          : record decision=granted (decidedVia=owner_directive)
 *   --decline         : record decision=revoked AND run the immediate
 *                       source-revocation sweep (--apply), which with Fix-E
 *                       now covers trajectory turn rows and their blobs
 *
 * Deliberately NOT touched here: the host config flag
 * (plugins.entries.principles-disciple.hooks.allowConversationAccess).
 * The flag is the OWNER-EDITED host config — PD never rewrites it (the
 * auto-grant that did was removed in Fix-A/§F2). This command REPORTS the
 * flag's live state as a warning so the operator knows both gates.
 *
 * CLI discipline: cli-1 (--json = exactly one machine-readable report),
 * cli-4 (--accept/--decline mutex; explicit decision required with --json),
 * cli-5 (a failed consent write mutates nothing), cli-6 (structured
 * reason/nextAction on degraded outcomes).
 */

import { resolveWorkspaceDir } from '../resolve-workspace.js';
import { assertSafeDirectoryRoot } from '../utils/path-security.js';
import {
  readConversationIngestionConsent,
  recordConversationIngestionConsent,
  runSourceRevocationSweep,
  deriveConversationIngestionConsentState,
  type ConversationIngestionConsentState,
} from '@principles/host-runtime';
import { shouldBlockOpenClawConversationReads, assertExperimentPathInsideRoot } from 'principles-disciple';

export const OPENCLAW_INGESTION_DISCLOSURE_VERSION = 'oc-2026-11-29';
const SETUP_COMMAND = 'pd openclaw setup';

export interface OpenclawSetupOptions {
  workspace?: string;
  json?: boolean;
  accept?: boolean;
  decline?: boolean;
  showDisclosure?: boolean;
}

export interface OpenclawSetupReport {
  generatedAt: string;
  host: 'openclaw';
  workspace: string;
  status: 'ok' | 'degraded';
  decision?: 'granted' | 'revoked';
  consentStateBefore: ConversationIngestionConsentState;
  consentState: ConversationIngestionConsentState;
  disclosureVersion: string;
  /** Live host-config flag state — REPORTED, never rewritten by this command. */
  hostFlag: {
    name: string;
    authorized: boolean;
    /** Structured live read-side verdict (fail-closed semantics). */
    readsBlocked: boolean;
  };
  warnings: string[];
  reason?: string;
  nextAction?: string;
}

export function getOpenclawIngestionDisclosureText(): string {
  return [
    'PD · OpenClaw 会话采集授权（' + OPENCLAW_INGESTION_DISCLOSURE_VERSION + '）',
    '',
    '开启后，PD 只在 OpenClaw 主动投递的 hook 事件里接收当前会话内容，',
    '并把以下内容写入本工作区的 trajectory.db，供 Pain 诊断与原则内化使用：',
    '  - 您本人输入的话语（user_turns）',
    '  - 助手的可见回复（assistant_turns）',
    '',
    '采集受两道门约束，缺一不可（fail-closed）：',
    '  1. 宿主配置 plugins.entries.principles-disciple.hooks.allowConversationAccess = true',
    '  2. 本同意记录 decision=granted（pd openclaw setup --accept）',
    '',
    '任一门不满足时，PD 只保留会话轮次事实（不含任何正文），不写入、不读取任何对话正文。',
    '',
    '随时可用 `' + SETUP_COMMAND + ' --decline` 撤销；撤销会立即清退已入库正文',
    '（trajectory 轮次、blob、治理观察、signal_confirmations 摘录与 pain 链中的宿主正文），并阻止后续采集。',
    '',
    '共享工作区例外：若同一 workspace 还有其他宿主（如 WorkBuddy）保持授权，',
    '宿主不可归属的轮次/摘录表会被保留（见 sweep 报告 skipped 列表），仅清退可归属部分。',
  ].join('\n');
}

/** Live read-side flag verdict, without ever writing the host config. */
function readHostFlagState(): { name: string; authorized: boolean; readsBlocked: boolean } {
  const readsBlocked = shouldBlockOpenClawConversationReads();
  return { name: 'allowConversationAccess', authorized: !readsBlocked, readsBlocked };
}

/**
 * `pd openclaw setup` entry point: record/revoke the OpenClaw consent ledger
 * record and report the (untouched) host flag state.
 */
export async function handleOpenclawSetup(options: OpenclawSetupOptions): Promise<void> {
  const generatedAt = new Date().toISOString();
  const warnings: string[] = [];
  // F2 (2026-11-29 review): the plugin hooks resolve the workspace through
  // PD_WORKSPACE_DIR → OPENCLAW_WORKSPACE (path-resolver detectWorkspaceDir
  // order). The ledger must land where the plugin reads — so this command
  // honors BOTH explicit env sources ahead of resolveWorkspaceDir's chain,
  // and flags a bare cwd-discovery resolution as a warning instead of
  // silently writing into whatever the cwd happens to discover.
  let workspace: string;
  try {
    const pdEnv = process.env.PD_WORKSPACE_DIR?.trim();
    const ocEnv = process.env.OPENCLAW_WORKSPACE?.trim();
    const explicitEnv = pdEnv ? pdEnv : ocEnv;
    if (options.workspace !== undefined && options.workspace.trim() !== '') {
      // Review round 2 (2026-11-29): the winning RAW path goes through the
      // SAME safety validation as the shared resolver — never a bare
      // path.resolve. assertSafeDirectoryRoot rejects the filesystem root and
      // surviving `..` traversal (a drive-root --decline would otherwise
      // write a consent record and run a purge at the disk root while the
      // real workspace stays authorized).
      workspace = assertSafeDirectoryRoot(options.workspace.trim(), '--workspace');
    } else if (explicitEnv) {
      workspace = assertSafeDirectoryRoot(explicitEnv, 'PD_WORKSPACE_DIR/OPENCLAW_WORKSPACE');
    } else {
      workspace = resolveWorkspaceDir(undefined);
      warnings.push('workspace resolved by cwd discovery (no -w / PD_WORKSPACE_DIR / OPENCLAW_WORKSPACE) — pass -w <workspace> explicitly to be certain of the target.');
    }
    // Review round 2: experiment-mode containment. The plugin's own resolver
    // asserts every workspace against PD_EXPERIMENT_ROOT; this CLI must not
    // become the bypass that revokes (and purges) the PRODUCTION workspace
    // from inside an experiment via an inherited env pointer. No-op when
    // PD_EXPERIMENT_ROOT is unset (production behavior unchanged).
    assertExperimentPathInsideRoot(workspace, 'pd openclaw setup');
  } catch (error) {
    const detail = String(error instanceof Error ? error.message : error);
    // Review round 3: an invalid experiment ROOT is not a workspace problem —
    // telling the operator to "pass -w" would just be refused again by the
    // same guard. Route the remedy to the actual parameter.
    const isInvalidExperimentRoot = detail.includes('PD_EXPERIMENT_ROOT') && detail.includes('absolute');
    const reasonSlug = isInvalidExperimentRoot ? 'experiment_root_invalid' : 'workspace_unresolvable';
    const nextAction = isInvalidExperimentRoot
      ? 'Set PD_EXPERIMENT_ROOT to an ABSOLUTE experiment root path, or unset it for a production run.'
      : 'Pass -w <workspace> explicitly, or set PD_WORKSPACE_DIR.';
    console.error(`pd openclaw setup FAILED: ${reasonSlug}: ${detail}`);
    console.error(`  next: ${nextAction}`);
    // F7 (2026-11-29 review): under --json even a workspace-resolution
    // failure emits exactly one machine-readable degraded report (cli-1/cli-6)
    // — prose-only stderr leaves stdout empty.
    if (options.json === true) {
      console.log(JSON.stringify({
        generatedAt, host: 'openclaw', workspace: '', status: 'degraded',
        consentStateBefore: 'not_present', consentState: 'not_present',
        disclosureVersion: OPENCLAW_INGESTION_DISCLOSURE_VERSION,
        hostFlag: readHostFlagState(),
        warnings: [],
        reason: reasonSlug + ': ' + detail,
        nextAction,
      } satisfies OpenclawSetupReport));
    }
    process.exitCode = 1;
    return;
  }

  const finish = (report: OpenclawSetupReport): void => {
    if (options.json === true) {
      console.log(JSON.stringify(report));
    } else {
      const lines = [
        'OpenClaw conversation-ingestion setup (' + report.workspace + ')',
        '  status:             ' + report.status,
        '  disclosureVersion:  ' + report.disclosureVersion,
        '  consent (before):   ' + report.consentStateBefore,
        '  consent (now):      ' + report.consentState,
        '  host flag:          ' + (report.hostFlag.authorized ? 'allowConversationAccess=true' : 'NOT true (hooks not delivered / capture denied)'),
      ];
      for (const warning of report.warnings) lines.push('  warning: ' + warning);
      if (report.reason !== undefined) lines.push('  reason: ' + report.reason);
      if (report.nextAction !== undefined) lines.push('  next action: ' + report.nextAction);
      console.log(lines.join('\n'));
    }
    if (report.status === 'degraded') process.exitCode = 1;
  };
  const refuse = (
    reason: string,
    nextAction: string,
    consentStateBefore: ConversationIngestionConsentState = 'not_present',
  ): void => {
    finish({
      generatedAt, host: 'openclaw', workspace, status: 'degraded',
      consentStateBefore, consentState: consentStateBefore,
      disclosureVersion: OPENCLAW_INGESTION_DISCLOSURE_VERSION,
      hostFlag: readHostFlagState(),
      warnings: [], reason, nextAction,
    });
  };

  if (options.showDisclosure === true && (options.accept === true || options.decline === true || options.json === true)) {
    refuse(
      'show_disclosure_conflicts_with_decision',
      '--show-disclosure only prints the disclosure. Drop --accept/--decline/--json, or run `pd openclaw setup --accept|--decline [--json]` to record a decision.',
    );
    return;
  }
  if (options.accept === true && options.decline === true) {
    refuse('accept_decline_mutex', 'Pass either --accept or --decline, not both.');
    return;
  }
  if (options.showDisclosure === true) {
    console.log(getOpenclawIngestionDisclosureText());
    const before = readConversationIngestionConsent(workspace, 'openclaw');
    const stateBefore = before.ok && before.record !== null
      ? deriveConversationIngestionConsentState(before.record, true)
      : 'not_present';
    finish({
      generatedAt, host: 'openclaw', workspace, status: 'ok',
      consentStateBefore: stateBefore, consentState: stateBefore,
      disclosureVersion: OPENCLAW_INGESTION_DISCLOSURE_VERSION,
      hostFlag: readHostFlagState(),
      warnings: [],
    });
    return;
  }
  if (options.accept !== true && options.decline !== true) {
    refuse(
      'decision_not_explicit',
      'Pass --accept (grant) or --decline (revoke), or --show-disclosure.',
    );
    return;
  }

  const decision: 'granted' | 'revoked' = options.accept === true ? 'granted' : 'revoked';
  const before = readConversationIngestionConsent(workspace, 'openclaw');
  const stateBefore = before.ok && before.record !== null
    ? deriveConversationIngestionConsentState(before.record, true)
    : 'not_present';

  // cli-5: write the ledger FIRST here? No — grant path has no flag half to
  // roll back (we never touch the host config), so a single ledger write is
  // atomic enough; a failure reports degraded and mutates nothing.
  const recorded = recordConversationIngestionConsent(
    workspace,
    'openclaw',
    {
      decision,
      decidedVia: 'owner_directive',
      disclosureVersion: OPENCLAW_INGESTION_DISCLOSURE_VERSION,
      evidenceRef: '`' + SETUP_COMMAND + ' --' + (decision === 'granted' ? 'accept' : 'decline') + '` at ' + generatedAt,
    },
  );
  if (!recorded.ok) {
    refuse(
      'consent_write_failed:' + recorded.reason,
      recorded.nextAction,
      stateBefore,
    );
    return;
  }
  const stateAfter = deriveConversationIngestionConsentState(recorded.record, true);
  const flag = readHostFlagState();
  if (decision === 'granted' && !flag.authorized) {
    warnings.push('host flag allowConversationAccess is NOT true: hooks are not delivered and capture stays denied until the Owner sets it in the OpenClaw config.');
  }
  // Sweep status for cli-6: a revoke whose purge did not COMPLETE must not
  // report ok/exit 0 (F5) — the ledger is already revoked while body material
  // may remain on disk.
  let sweepStatus: 'completed' | 'partial' | 'failed' | 'error' = 'completed';
  let sweepReason: string | undefined;
  if (decision === 'revoked') {
    if (flag.authorized) {
      warnings.push('host flag allowConversationAccess is still true: the consent gate now blocks all body capture, but the Owner may also set the flag false to stop hook delivery entirely.');
    }
    // PRI-1283 R3 semantics, now with Fix-E r2 coverage: revoke → immediate
    // purge (file-first blob deletion, turn tables, signal_confirmations).
    // Review round 2: the workspace path is DOUBLE-QUOTED in every retry
    // hint — an unquoted path with spaces makes the copied command parse the
    // tail as extra arguments (cli-6: the recovery guidance must be
    // executable as printed).
    const retryHint = `'pd consent sweep-revoked --apply --workspace "${workspace}"'`;
    try {
      const sweep = await runSourceRevocationSweep({ workspaceDir: workspace, apply: true });
      // F14: shared-workspace skips are informational but MUST surface — the
      // purge deliberately retained host-unattributed material.
      const skippedNotes = sweep.hosts.flatMap((h) => (h.skipped ?? []).map((s) => `${h.hostKind}: ${s}`));
      if (skippedNotes.length > 0) {
        warnings.push(`source-revocation sweep skipped steps (retained by shared-workspace guard): ${skippedNotes.join('; ')}`);
      }
      if (sweep.outcome === 'partial') {
        sweepStatus = 'partial';
        sweepReason = `source-revocation sweep partial: ${sweep.hosts.map((h) => `${h.hostKind}:${h.failures.length} failures`).join('; ')}`;
        warnings.push(sweepReason + ` — rerun ${retryHint}`);
      } else if (sweep.outcome === 'failed') {
        sweepStatus = 'failed';
        sweepReason = `source-revocation sweep failed: ${sweep.reason}`;
        warnings.push(sweepReason + ` — rerun ${retryHint}`);
      }
    } catch (error) {
      sweepStatus = 'error';
      sweepReason = `source-revocation sweep error: ${error instanceof Error ? error.message.slice(0, 160) : String(error).slice(0, 160)}`;
      warnings.push(sweepReason + ` — rerun ${retryHint}`);
    }
  }
  finish({
    generatedAt, host: 'openclaw', workspace,
    status: sweepStatus === 'completed' ? 'ok' : 'degraded',
    decision,
    consentStateBefore: stateBefore, consentState: stateAfter,
    disclosureVersion: OPENCLAW_INGESTION_DISCLOSURE_VERSION,
    hostFlag: flag,
    warnings,
    ...(sweepReason !== undefined
      ? {
          reason: sweepReason,
          nextAction: `Rerun 'pd consent sweep-revoked --apply --workspace "${workspace}"' to finish the purge; capture stays blocked either way.`,
        }
      : {}),
  });
}
