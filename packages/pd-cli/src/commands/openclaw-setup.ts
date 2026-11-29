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
import {
  readConversationIngestionConsent,
  recordConversationIngestionConsent,
  runSourceRevocationSweep,
  deriveConversationIngestionConsentState,
  type ConversationIngestionConsentState,
} from '@principles/host-runtime';
import { shouldBlockOpenClawConversationReads } from 'principles-disciple';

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
    '（trajectory 轮次、blob、治理观察与 pain 链中的宿主正文），并阻止后续采集。',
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
  // Same resolution chain the plugin hooks use (--workspace > PD_WORKSPACE_DIR
  // > config default > discovery). The ledger must land where the plugin reads.
  let workspace: string;
  try {
    workspace = resolveWorkspaceDir(options.workspace);
  } catch (error) {
    console.error(`pd openclaw setup FAILED: workspace resolution failed: ${String(error instanceof Error ? error.message : error)}`);
    console.error('  next: pass -w <workspace> explicitly, or set PD_WORKSPACE_DIR.');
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
  const warnings: string[] = [];
  const flag = readHostFlagState();
  if (decision === 'granted' && !flag.authorized) {
    warnings.push('host flag allowConversationAccess is NOT true: hooks are not delivered and capture stays denied until the Owner sets it in the OpenClaw config.');
  }
  if (decision === 'revoked') {
    if (flag.authorized) {
      warnings.push('host flag allowConversationAccess is still true: the consent gate now blocks all body capture, but the Owner may also set the flag false to stop hook delivery entirely.');
    }
    // PRI-1283 R3 semantics, now with Fix-E coverage: revoke → immediate purge.
    try {
      const sweep = await runSourceRevocationSweep({ workspaceDir: workspace, apply: true });
      if (sweep.outcome === 'partial') {
        warnings.push(`source-revocation sweep partial: ${sweep.hosts.map((h) => `${h.hostKind}:${h.failures.length} failures`).join('; ')} — rerun 'pd consent sweep-revoked --apply'`);
      } else if (sweep.outcome === 'failed') {
        warnings.push(`source-revocation sweep failed: ${sweep.reason} — rerun 'pd consent sweep-revoked --apply'`);
      }
    } catch (error) {
      warnings.push(`source-revocation sweep error: ${error instanceof Error ? error.message.slice(0, 160) : String(error).slice(0, 160)} — rerun 'pd consent sweep-revoked --apply'`);
    }
  }
  finish({
    generatedAt, host: 'openclaw', workspace, status: 'ok', decision,
    consentStateBefore: stateBefore, consentState: stateAfter,
    disclosureVersion: OPENCLAW_INGESTION_DISCLOSURE_VERSION,
    hostFlag: flag,
    warnings,
  });
}
