/**
 * pd codex setup — consent UX for Codex conversation ingestion (Codex
 * Governance Closure Slice D, PRI-625; SPEC rev 2 §17; G2A frozen disclosure).
 *
 * The ONE authority for enabling `codex_conversation_ingestion`: presents the
 * G2A-frozen disclosure text verbatim (Chinese SSoT; optional English
 * rendering) and records the Owner's explicit decision BEFORE the flag is
 * flipped. Declining leaves the flag off, leaves every existing
 * prompt/RuleHost/tool governance surface untouched, and never opens a
 * transcript (this command performs no Codex-home I/O at all). Upgrade paths
 * never call this command, so upgrading can never enable ingestion.
 *
 * Modes:
 * - default: print disclosure, then interactive prompt (TTY) for an explicit
 *   yes/no; EOF/abort mutates nothing and records nothing.
 * - --accept / --decline: non-interactive explicit decision (the plugin's
 *   $pd-control setup presents the disclosure itself, then calls one of these).
 * - --show-disclosure: print the frozen text for the requested language and
 *   exit; no mutation, no record.
 *
 * Config writes are line-targeted edits of .pd/config.yaml (comments
 * preserved), atomic, and round-trip verified: if the rewritten config does
 * not validate with the flag at the intended value, the previous content is
 * restored and the failure is loud — a half-consented state is impossible.
 *
 * CLI gate compliance:
 * - cli-1: --json outputs exactly one parseable JSON object on stdout.
 * - cli-2: exit paths stop execution.
 * - cli-4: --accept and --decline are mutually exclusive.
 * - cli-5: refused/failed runs mutate nothing (consent + flag both untouched).
 * - cli-6: every refusal/degradation carries reason + nextAction.
 */
import * as fs from 'node:fs';
import * as readline from 'node:readline/promises';
import { resolveWorkspaceDir } from '../resolve-workspace.js';
import {
  CODEX_INGESTION_DISCLOSURE_VERSION,
  getCodexIngestionDisclosureText,
  deriveCodexIngestionConsentState,
  getPdConfigPath,
  loadPdConfigForPlugin,
  readCodexIngestionConsent,
  recordCodexIngestionConsent,
  type CodexIngestionConsentDecision,
  type CodexIngestionConsentState,
  type CodexIngestionDisclosureLanguage,
  runSourceRevocationSweep,
} from '@principles/host-runtime';
import { computeFeatureFlagsFromConfig, isFeatureEnabled } from '@principles/core/runtime';

export interface CodexSetupOptions {
  workspace?: string;
  json?: boolean;
  lang?: string;
  accept?: boolean;
  decline?: boolean;
  showDisclosure?: boolean;
}

export interface CodexSetupReport {
  generatedAt: string;
  host: 'codex';
  workspace: string;
  status: 'ok' | 'degraded';
  decision?: CodexIngestionConsentDecision;
  consentStateBefore: CodexIngestionConsentState;
  consentState: CodexIngestionConsentState;
  disclosureVersion: string;
  hostCodexFlagEnabled: boolean;
  warnings: string[];
  reason?: string;
  nextAction?: string;
}

// ── Interactive decision ─────────────────────────────────────────────────────

async function promptExplicitDecision(disclosure: string): Promise<'granted' | 'declined' | 'aborted'> {
  process.stdout.write(disclosure);
  process.stdout.write(
    '\n按上述说明做出选择（y = 开启对话观察并写入治理闭环 / n = 拒绝，保持关闭）。\n' +
    'Make your choice per the disclosure above (y = enable / n = decline, keep off):\n> ',
  );
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question('')).trim().toLowerCase();
    if (answer === 'y' || answer === 'yes') return 'granted';
    if (answer === 'n' || answer === 'no') return 'declined';
    return 'aborted';
  } finally {
    rl.close();
  }
}

// ── Command handler ──────────────────────────────────────────────────────────

function languageFrom(lang: string | undefined): CodexIngestionDisclosureLanguage {
  return lang === 'en' ? 'en' : 'zh';
}

export async function handleCodexSetup(options: CodexSetupOptions): Promise<void> {
  const generatedAt = new Date().toISOString();

  if (options.showDisclosure) {
    process.stdout.write(getCodexIngestionDisclosureText(languageFrom(options.lang)));
    process.stdout.write('\n');
    return;
  }

  const workspace = resolveWorkspaceDir(options.workspace);
  const warnings: string[] = [];
  const finish = (report: CodexSetupReport): void => {
    if (options.json) {
      // cli-1: exactly one parseable JSON object on stdout.
      console.log(JSON.stringify(report));
    } else {
      const lines = [
        'Codex conversation-ingestion setup (' + report.workspace + ')',
        '  status:             ' + report.status,
        '  disclosureVersion:  ' + report.disclosureVersion,
        '  consent (before):   ' + report.consentStateBefore,
        '  consent (now):      ' + report.consentState,
        '  host.codex flag:    ' + String(report.hostCodexFlagEnabled),
      ];
      for (const warning of report.warnings) lines.push('  warning: ' + warning);
      if (report.reason !== undefined) lines.push('  reason: ' + report.reason);
      if (report.nextAction !== undefined) lines.push('  next action: ' + report.nextAction);
      console.log(lines.join('\n'));
    }
    if (report.status === 'degraded') process.exitCode = 1;
  };

  const refuse = (reason: string, nextAction: string, consentStateBefore: CodexIngestionConsentState = 'not_present'): void => {
    finish({
      generatedAt, host: 'codex', workspace, status: 'degraded',
      consentStateBefore, consentState: consentStateBefore, disclosureVersion: CODEX_INGESTION_DISCLOSURE_VERSION,
      hostCodexFlagEnabled: false, warnings, reason, nextAction,
    });
  };

  // cli-4: explicit mutual exclusion.
  if (options.accept && options.decline) {
    refuse('accept_decline_mutex', 'Pass either --accept or --decline, not both.');
    return;
  }

  // Workspace must exist as a PD workspace (config present) before anything
  // can be consented (cli-5).
  const configPath = getPdConfigPath(workspace);
  if (!fs.existsSync(configPath)) {
    refuse('workspace_config_not_found', 'No .pd/config.yaml at ' + workspace + '. Run `pd runtime init --confirm` first, then re-run `pd codex setup`.');
    return;
  }
  const configLoad = loadPdConfigForPlugin(workspace);
  if (!configLoad.ok) {
    refuse(
      'workspace_config_malformed: ' + (configLoad.errors[0]?.reason ?? 'unknown'),
      'Fix .pd/config.yaml first (' + (configLoad.errors[0]?.nextAction ?? 'fix YAML syntax') + '); PD will not record consent against a config it cannot validate.',
    );
    return;
  }
  const flags = computeFeatureFlagsFromConfig(configLoad.effective);
  const hostCodexEnabled = isFeatureEnabled(flags, 'host.codex');

  const consentRead = readCodexIngestionConsent(workspace);
  if (!consentRead.ok) {
    refuse(consentRead.reason, consentRead.nextAction);
    return;
  }
  const consentStateBefore = deriveCodexIngestionConsentState(consentRead.record, hostCodexEnabled);

  // Resolve the decision.
  let decision: 'granted' | 'declined' | 'aborted';
  if (options.accept) decision = 'granted';
  else if (options.decline) decision = 'declined';
  else if (options.json) {
    refuse('decision_required', 'Machine mode must state the decision explicitly: re-run with --accept or --decline (use --show-disclosure to print the frozen text for presentation first).');
    return;
  } else if (process.stdin.isTTY) {
    decision = await promptExplicitDecision(getCodexIngestionDisclosureText(languageFrom(options.lang)) + '\n');
    if (decision === 'aborted') {
      refuse('decision_aborted', 'Nothing was changed or recorded. Re-run `pd codex setup` to see the disclosure again.');
      return;
    }
  } else {
    refuse('decision_required', 'No TTY available for the interactive prompt. Present the disclosure (`pd codex setup --show-disclosure`), then re-run with --accept or --decline.');
    return;
  }

  const recordConsent = (decisionState: CodexIngestionConsentDecision, failureReason?: string) =>
    recordCodexIngestionConsent(workspace, {
      decision: decisionState,
      decidedVia: 'pd_codex_setup',
      ...(failureReason !== undefined ? { failureReason } : {}),
    });

  if (decision === 'declined') {
    const revoked = recordConsent('revoked');
    if (!revoked.ok) {
      refuse(revoked.reason, revoked.nextAction, consentStateBefore);
      return;
    }
    // PRI-1283 R3: revocation triggers the immediate excerpt sweep. The
    // decline decision itself is already durable (revoked record);
    // a sweep that cannot complete is surfaced loudly as a warning and stays
    // retryable via `pd consent sweep-revoked --apply`.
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
    finish({
      generatedAt, host: 'codex', workspace, status: 'ok',
      decision: 'revoked',
      consentStateBefore,
      consentState: deriveCodexIngestionConsentState(revoked.record, hostCodexEnabled),
      disclosureVersion: revoked.record.disclosureVersion,
      hostCodexFlagEnabled: hostCodexEnabled,
      warnings,
      nextAction: 'Ingestion stays off; prompt injection, RuleHost, and tool governance are unchanged. No transcript was or will be read.',
    });
    return;
  }

  // ACCEPT flow — writes only the v3 consent ledger.
  const granted = recordConsent('granted');
  if (!granted.ok) {
    refuse(granted.reason, granted.nextAction, consentStateBefore);
    return;
  }

  const nextWarnings = [...warnings];
  if (!hostCodexEnabled) {
    nextWarnings.push('host.codex is disabled — ingestion stays inactive until features.host.codex.enabled=true; enable it explicitly if this workspace should run Codex governance at all.');
  }

  finish({
    generatedAt, host: 'codex', workspace, status: 'ok',
    decision: 'granted',
    consentStateBefore,
    consentState: deriveCodexIngestionConsentState(granted.record, hostCodexEnabled),
    disclosureVersion: granted.record.disclosureVersion,
    hostCodexFlagEnabled: hostCodexEnabled,
    warnings: nextWarnings,
  });
}
