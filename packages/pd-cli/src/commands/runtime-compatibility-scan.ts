/**
 * pd runtime compatibility-scan — scan active RuleCode for retired
 * RuleHost contract dependencies (2026-08-19).
 *
 * Read-only operator command and the installer's upgrade preflight entry
 * point. Loads ACTIVE code_tool_hook activations (activations ⋈ pi_artifacts
 * from .pd/state.db) and reports every rule whose implementationCode still
 * references a contract symbol this runtime removed (recentThinking,
 * planStatus, hasPlanFile, getPlanStatus(), hasPlanFile()).
 *
 * Output contract (cli-1 strict-json, cli-5 no mutation, cli-6 nextAction):
 * - --json emits exactly one parseable JSON object on stdout.
 * - clean / no_state_db / incomplete → exit 0. `incomplete` = nothing was
 *   found, but some ACTIVE rows could not be read, so their compatibility is
 *   unverified; it is a warning, never an upgrade gate (ok stays true).
 * - legacy_dependency / scan_failed → exit 1 with reason + nextAction.
 *   The command never writes to the workspace.
 *
 * ERR refs: ERR-001/ERR-005 (rows validated from unknown), ERR-002 (every
 * refusal carries reason + nextAction), ERR-014 (bounded JSON output of
 * known shapes).
 */

import * as path from 'path';
import type { Command } from 'commander';
import {
  ActivationCompatibilityReadModel,
  formatLegacyRuleContractRemediation,
  type ActivationCompatibilityScanResult,
  type EvidenceCompatibilityReport,
  type LegacyRuleContractFinding,
} from '@principles/core/runtime';
import { resolveWorkspaceDir } from '../resolve-workspace.js';
import { emitResult, emitError } from '../services/cli-output.js';

function formatFinding(f: LegacyRuleContractFinding): string {
  const rule = f.ruleId ?? f.artifactId;
  const activation = f.activationId ? ` (activation ${f.activationId})` : '';
  return `  ${rule}${activation}: ${f.symbol}`;
}

/**
 * PRI-1326 — evidence-semantics classification section (read-only audit
 * output over ALL validated rule artifacts, active and historical). The
 * activation gate enforces; this section only makes the classification
 * visible. `incomplete` is never worded as clean (AC-11).
 */
function appendEvidenceSection(lines: string[], evidence: EvidenceCompatibilityReport, parentStatus: ActivationCompatibilityScanResult['status']): void {
  lines.push(`evidence compatibility: ${evidence.status} (scannedArtifacts: ${evidence.scannedArtifacts})`);
  if (evidence.findings.length > 0) {
    lines.push('Evidence-semantics findings (these rules cannot be (re)activated until regenerated or deactivated):');
    for (const finding of evidence.findings) {
      const rule = finding.ruleId ?? finding.artifactId;
      const activation = finding.activationId ? ` (activation ${finding.activationId}, ACTIVE)` : '';
      lines.push(`  ${rule}${activation}: ${finding.defectClass}`);
    }
    if (evidence.remediation) lines.push(evidence.remediation);
  } else if (evidence.status === 'incomplete') {
    lines.push('Evidence classification is INCOMPLETE: some validated artifacts could not be read, so their compatibility is unverified.');
  } else if (evidence.scannedArtifacts === 0 && parentStatus !== 'no_state_db' && parentStatus !== 'scan_failed') {
    lines.push('No validated rule artifacts were found to classify.');
  } else if (parentStatus !== 'no_state_db' && parentStatus !== 'scan_failed' && evidence.skipped.length === 0) {
    // The comply claim requires EVERY artifact classified: skipped entries
    // (unverified artifacts) forbid it even when no finding exists.
    lines.push('All validated rule artifacts comply with the PRI-1324 evidence semantics.');
  }
  // PRI-1326-R2: the unverified population renders INDEPENDENTLY of findings.
  // Before this fix the if/else-if chain above only printed skipped entries
  // when findings were empty, so a mixed scan (evidence_incompatible + skipped)
  // hid whole artifacts the operator never saw classified — silently reading
  // as if every artifact had been checked (ERR-182 disagreeing-combination).
  if (evidence.skipped.length > 0) {
    if (evidence.findings.length > 0) {
      lines.push('Additionally, some validated artifacts could NOT be evidence-classified, so their compatibility is unverified:');
    }
    for (const entry of evidence.skipped) {
      const sample = entry.sampleArtifactIds.length > 0 ? ` (sample: ${entry.sampleArtifactIds.join(', ')})` : '';
      lines.push(`  ${entry.reason}=${entry.count}${sample}`);
    }
  }
  if (evidence.nextAction) lines.push(`evidence nextAction: ${evidence.nextAction}`);
  if (evidence.reason) lines.push(`evidence reason: ${evidence.reason}`);
}

/** Human-readable output contract; exported for parser-level display tests (cli-7). */
export function formatTextOutput(output: ActivationCompatibilityScanResult): string {
  const lines: string[] = [];
  lines.push('PD Runtime Compatibility Scan');
  lines.push(`workspace: ${output.workspaceDir}`);
  lines.push(`status: ${output.status}`);
  lines.push(`scannedActivations: ${output.scannedActivations}`);
  // Human path must see skips too — `--json`-only visibility would not fix
  // the operator who reads the terminal (2B-a).
  if (output.skipped.length > 0) {
    const total = output.skipped.reduce((sum, entry) => sum + entry.count, 0);
    lines.push(
      `skipped: ${total} active row(s) could not be scanned — ${output.skipped.map((entry) => `${entry.reason}=${entry.count}`).join(', ')}`,
    );
  }
  lines.push('');
  if (output.findings.length > 0) {
    lines.push('Retired-contract dependencies (these rules will NOT execute on this runtime):');
    for (const f of output.findings) lines.push(formatFinding(f));
  } else if (output.status === 'incomplete') {
    // Never print the "nothing to see" line here: findings are empty only
    // because some rows could not be read, not because every row was checked.
    lines.push('No active rule was FOUND to reference a retired RuleHost contract symbol,');
    lines.push('but this scan is INCOMPLETE: some active rules could not be read, so their compatibility is unverified.');
    for (const entry of output.skipped) {
      const sample = entry.sampleActivationIds.length > 0 ? ` (sample: ${entry.sampleActivationIds.join(', ')})` : '';
      lines.push(`  ${entry.reason}=${entry.count}${sample}`);
    }
  } else if (output.status === 'scan_failed') {
    // A failed scan has no evidence at all — before 5B this fell through to the
    // "nothing to see" sentence, which was a false clean claim (SCAN-10).
    lines.push('The compatibility scan FAILED: no conclusion about rule compatibility can be drawn.');
  } else {
    lines.push('No active rule references a retired RuleHost contract symbol.');
  }
  lines.push('');
  appendEvidenceSection(lines, output.evidenceCompatibility, output.status);
  if (output.reason) lines.push(`reason: ${output.reason}`);
  if (output.nextAction) lines.push(`nextAction: ${output.nextAction}`);
  return lines.join('\n');
}

export interface RuntimeCompatibilityScanOptions {
  workspace?: string;
  json?: boolean;
}

export async function handleRuntimeCompatibilityScan(opts: RuntimeCompatibilityScanOptions): Promise<void> {
  const workspaceDir = opts.workspace
    ? path.resolve(opts.workspace)
    : resolveWorkspaceDir();

  try {
    const output = new ActivationCompatibilityReadModel({ workspaceDir }).scan();
    if (output.status === 'legacy_dependency') {
      // Surface the full remediation text in the payload (cli-6) while
      // keeping --json a single parseable object.
      const enriched = { ...output, remediation: formatLegacyRuleContractRemediation(output.findings) };
      emitResult(enriched, { json: opts.json ?? false, formatText: formatTextOutput });
      process.exitCode = 1; // cli-2: exit code only, no process.exit()
      return;
    }
    emitResult(output, { json: opts.json ?? false, formatText: formatTextOutput });
    // Only a failed scan exits non-zero. `incomplete` is ok=true by design:
    // it reports unverified rows, it does not block.
    if (!output.ok) {
      process.exitCode = 1;
    }
  } catch (err) {
    process.exitCode = emitError(err, {
      json: opts.json ?? false,
      nextAction: 'Check workspace directory and permissions, then retry.',
    });
  }
}

/**
 * Register the compatibility-scan subcommand on the `pd runtime` command
 * group. Exported so parser-level wiring tests exercise the same
 * registration index.ts uses (cli-7).
 */
export function registerRuntimeCompatibilityScanCommand(runtimeCmd: Command): void {
  runtimeCmd
    .command('compatibility-scan', { hidden: true })
    .description('Scan active RuleCode for retired RuleHost contract dependencies (read-only; used by the installer upgrade preflight)')
    .option('-w, --workspace <path>', 'Workspace directory')
    .option('--json', 'Output raw JSON')
    .action(async (opts: { workspace?: string; json?: boolean }) => {
      await handleRuntimeCompatibilityScan({
        workspace: opts.workspace,
        json: opts.json === true,
      });
    });
}
