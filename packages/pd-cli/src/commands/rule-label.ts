/**
 * `pd rule label` — Owner labels on policy judgments (Requirement 13.4/13.5).
 *
 * Writes go through the existing Owner identity mechanism (ADR-0022): a registered
 * Owner credential is required; there is no break-glass path for a governance write.
 * Everything is validated before the first write, and the label plus its generated
 * case land in one SQLite transaction — a refused or failed command writes no state.
 *
 * Case generation (design §14): correct_block on a decision expects trigger from the
 * decision's fact snapshot; false_positive expects no_trigger; missed rebuilds the
 * selected call's facts from the trajectory through the same reconstruction functions
 * Replay uses, and expects trigger. substantive/perfunctory/unclear are registration-only.
 */
import * as path from 'node:path';
import type { Command } from 'commander';
import {
  SqliteConnection,
  resolveOwnerIdentity,
  defaultOwnerIdentityHomeDir,
} from '@principles/core/runtime';
import { SqliteDecisionLedgerStore } from '@principles/core/runtime/internalization/rule-policy-modes';
import {
  buildPolicyLabelCase,
  validateRulePolicyV2,
  referencedFactIds,
  type PolicyLabelCaseExpectation,
} from '@principles/core/runtime/internalization/rule-policy-gate';
import {
  readPolicyReplayTrajectoryRows,
  reconstructPolicySourceCaseFromRows,
  resolveWorkspaceHostToolSemantics,
} from '@principles/host-runtime';
import { emitResult } from '../services/cli-output.js';
import { resolveWorkspaceDir } from '../resolve-workspace.js';

export interface RuleLabelOptions {
  decision?: string;
  session?: string;
  toolCall?: string;
  artifactId?: string;
  label?: string;
  note?: string;
  workspace?: string;
  json?: boolean;
}

export interface RuleLabelOutput {
  readonly status: 'ok' | 'refused';
  readonly labelId?: string;
  readonly caseId?: string;
  readonly expect?: PolicyLabelCaseExpectation;
  readonly ruleLineageId?: string;
  readonly targetKind?: 'decision' | 'session';
  readonly targetId?: string;
  readonly label?: string;
  readonly reason?: string;
  readonly nextAction?: string;
  readonly detail?: string;
}

const LABEL_VALUES = ['correct_block', 'false_positive', 'missed', 'substantive', 'perfunctory', 'unclear'] as const;
type LabelValue = (typeof LABEL_VALUES)[number];

function refuse(json: boolean, output: { readonly reason: string; readonly nextAction: string; readonly detail?: string }): void {
  emitResult({ status: 'refused', ...output } satisfies RuleLabelOutput, {
    json,
    formatText: (value) => `Error: ${value.reason}${value.detail === undefined ? '' : ` (${value.detail})`}\n→ ${value.nextAction}`,
  });
  process.exitCode = 1;
}

type ValidatedArgs = {
  readonly label: LabelValue;
  readonly note?: string;
} & (
  | { readonly targetKind: 'decision'; readonly decisionId: string }
  | { readonly targetKind: 'session'; readonly sessionId: string; readonly artifactId: string; readonly toolCallId?: number }
);

/** Type guard: the trimmed string when present and non-empty, null otherwise. */
function nonEmptyString(value: string | undefined): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

/** Validates flag coherence before anything is touched; returns the failure reason or the parsed args. */
function validateArgs(opts: RuleLabelOptions): { ok: true; args: ValidatedArgs } | { ok: false; reason: string; nextAction: string } {
  if (typeof opts.label !== 'string' || !(LABEL_VALUES as readonly string[]).includes(opts.label)) {
    return {
      ok: false,
      reason: 'label_invalid',
      nextAction: `Pass --label <${LABEL_VALUES.join('|')}>.`,
    };
  }
  const label = opts.label as LabelValue;
  const decisionId = nonEmptyString(opts.decision);
  const sessionId = nonEmptyString(opts.session);
  const toolCallRaw = nonEmptyString(opts.toolCall);
  const artifactId = nonEmptyString(opts.artifactId);

  if (opts.note !== undefined && (opts.note.trim().length === 0 || opts.note.length > 500)) {
    return { ok: false, reason: 'note_invalid', nextAction: 'The note must be 1 to 500 characters.' };
  }

  if (decisionId !== null) {
    if (sessionId !== null) {
      return { ok: false, reason: 'target_ambiguous', nextAction: 'Label either a decision (--decision) or a session call (--session), not both.' };
    }
    if (label === 'missed') {
      return { ok: false, reason: 'missed_needs_session_target', nextAction: 'A missed label marks a call that was never judged: pass --session <id> --tool-call <n> --artifact-id <id>.' };
    }
    if (toolCallRaw !== null || artifactId !== null) {
      return { ok: false, reason: 'decision_target_extra_flags', nextAction: 'A decision label needs only --decision <id>; the decision row already carries its rule lineage.' };
    }
    return { ok: true, args: { label, targetKind: 'decision', decisionId, ...(opts.note === undefined ? {} : { note: opts.note }) } };
  }

  if (sessionId === null) {
    return { ok: false, reason: 'target_missing', nextAction: 'Pass --decision <id>, or --session <id> with --artifact-id (and --tool-call <n> for missed).' };
  }

  // Block feedback names a real decision, never an entire session.
  if (label === 'correct_block' || label === 'false_positive') {
    return { ok: false, reason: 'block_label_needs_decision', nextAction: 'Pass --decision <id> for a live tool-call block verdict.' };
  }
  // session target: the rule context always comes from --artifact-id
  if (artifactId === null) {
    return { ok: false, reason: 'artifact_missing', nextAction: 'A session label names the rule it belongs to: pass --artifact-id <id>.' };
  }
  if (label === 'missed') {
    if (toolCallRaw === null) {
      return { ok: false, reason: 'tool_call_missing', nextAction: 'A missed label marks one concrete call: pass --tool-call <n> (the trajectory row id shown in the session view).' };
    }
    const toolCallId = Number.parseInt(toolCallRaw, 10);
    if (!Number.isInteger(toolCallId) || toolCallId <= 0) {
      return { ok: false, reason: 'tool_call_invalid', nextAction: 'Pass the numeric trajectory row id of the call, e.g. --tool-call 128.' };
    }
    return { ok: true, args: { label, targetKind: 'session', sessionId, toolCallId, artifactId, ...(opts.note === undefined ? {} : { note: opts.note }) } };
  }
  if (toolCallRaw !== null) {
    return { ok: false, reason: 'tool_call_only_for_missed', nextAction: 'Only a missed label rebuilds one call; drop --tool-call or use --label missed.' };
  }
  return { ok: true, args: { label, targetKind: 'session', sessionId, artifactId, ...(opts.note === undefined ? {} : { note: opts.note }) } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function handleRuleLabel(opts: RuleLabelOptions): Promise<void> {
  const json = opts.json ?? false;
  const parsed = validateArgs(opts);
  if (!parsed.ok) {
    refuse(json, { reason: parsed.reason, nextAction: parsed.nextAction });
    return;
  }
  const { args } = parsed;

  // Owner identity (ADR-0022): a registered Owner credential is the only authority for a governance write.
  const identity = resolveOwnerIdentity(process.env, defaultOwnerIdentityHomeDir());
  const { ownerId } = identity;
  if (!ownerId || !identity.credentialId) {
    refuse(json, {
      reason: 'owner_authentication_required',
      nextAction: 'Register the Owner identity (PD_OWNER_ID + PD_OWNER_CREDENTIAL_ID, or ~/.pd/owner.json) and retry; labeling is an Owner governance write.',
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
      nextAction: 'Pass --workspace <dir> for the initialized governance workspace that owns state.db.',
    });
    return;
  }

  const connection = new SqliteConnection({ workspaceDir, readonly: false, bootstrapIfMissing: false });
  try {
    const ledger = new SqliteDecisionLedgerStore(connection);

    // ── Resolve lineage and case facts; everything validated before the first write ──
    let ruleLineageId: string;
    let targetId: string;
    let caseFacts: Readonly<Record<string, unknown>> | null = null;
    let caseTarget: Parameters<typeof buildPolicyLabelCase>[0]['target'];

    if (args.targetKind === 'decision') {
      const decision = ledger.getDecision(args.decisionId);
      if (decision === null) {
        refuse(json, {
          reason: 'decision_not_found',
          nextAction: 'Label a decision that is still listed (decisions are purged with the retention window); use pd rule replay or the Console to find one.',
        });
        return;
      }
      if ((args.label === 'correct_block' || args.label === 'false_positive')
        && !SqliteDecisionLedgerStore.isBlockLabelEligible(decision)) {
        refuse(json, { reason: 'decision_not_block_verdict', nextAction: 'Choose a live tool-call block verdict for this feedback.' });
        return;
      }
      ({ ruleLineageId } = decision);
      ({ decisionId: targetId } = decision);
      caseFacts = decision.facts;
      caseTarget = { kind: 'decision', decisionId: decision.decisionId };
    } else {
      // session target: lineage comes from the artifact's generation meta
      const artifactRow: unknown = connection.getDb()
        .prepare('SELECT content_json FROM pi_artifacts WHERE artifact_id = ?')
        .get(args.artifactId);
      if (!isRecord(artifactRow) || typeof artifactRow.content_json !== 'string') {
        refuse(json, { reason: 'artifact_not_found', nextAction: 'Pass --artifact-id of a rule artifact present in this workspace.' });
        return;
      }
      let metaLineage: unknown;
      let policyRaw: unknown;
      try {
        const content: unknown = JSON.parse(artifactRow.content_json);
        if (!isRecord(content)) throw new Error('artifact content is not an object');
        const meta = isRecord(content.meta) ? content.meta : undefined;
        metaLineage = meta?.ruleLineageId;
        policyRaw = content.rulePolicy;
      } catch {
        refuse(json, { reason: 'artifact_content_invalid', nextAction: 'The artifact content is not valid JSON; inspect it before labeling.' });
        return;
      }
      if (typeof metaLineage !== 'string' || metaLineage.trim().length === 0) {
        refuse(json, { reason: 'artifact_lineage_missing', nextAction: 'The artifact carries no meta.ruleLineageId; only generated RulePolicyV2 artifacts can own session labels.' });
        return;
      }
      ruleLineageId = metaLineage;
      targetId = args.sessionId;
      caseTarget = { kind: 'session', sessionId: args.sessionId, toolCallId: args.toolCallId ?? 0 };

      if (args.label === 'missed') {
        // Rebuild the selected call's facts through the same reconstruction Replay uses.
        const semantics = resolveWorkspaceHostToolSemantics(workspaceDir);
        if (!semantics.ok) {
          refuse(json, { reason: 'tool_semantics_unavailable', detail: semantics.reason, nextAction: 'Declare the host tool mappings for this workspace, then retry.' });
          return;
        }
        const validated = validateRulePolicyV2(policyRaw);
        if (!validated.ok) {
          refuse(json, { reason: 'policy_artifact_invalid', nextAction: 'The artifact rulePolicy does not validate; inspect it before labeling its misses.' });
          return;
        }
        const rows = readPolicyReplayTrajectoryRows(workspaceDir, {});
        // The call must belong to the labeled session: a session is the
        // (hostKind, projectDir, sessionId) triple, so the row's session id must match
        // and its host/project must be consistent with the session's own rows.
        const targetRow = rows.rows.find((row) => row.id === args.toolCallId);
        if (targetRow !== undefined) {
          const belongs = targetRow.sessionId === args.sessionId
            && !rows.rows.some((row) => row.sessionId === args.sessionId
              && (row.projectDir !== targetRow.projectDir || row.hostKind !== targetRow.hostKind));
          if (!belongs) {
            refuse(json, {
              reason: 'tool_call_not_in_session',
              nextAction: 'That call belongs to a different session or scope; pass the trajectory row id of a call inside the session you are labeling.',
            });
            return;
          }
        }
        const reconstructed = reconstructPolicySourceCaseFromRows({
          rows: rows.rows,
          toolCallId: args.toolCallId ?? 0,
          policy: validated.policy,
          options: { toolSemantics: semantics.registry, neededFactIds: referencedFactIds(validated.policy) },
        });
        if (reconstructed === null) {
          refuse(json, {
            reason: 'tool_call_not_found',
            nextAction: 'Pass the trajectory row id of a call inside that session, as listed in the session view or pd rule replay samples.',
          });
          return;
        }
        caseFacts = reconstructed.facts;
      }
    }

    const spec = caseFacts !== null
      ? buildPolicyLabelCase({ label: args.label, facts: caseFacts, target: caseTarget })
      : null;

    // ── Atomic write: label + case commit together or not at all ──
    const now = new Date();
    try {
      const written = connection.getDb().transaction(() => {
        const label = ledger.addLabel({
          ruleLineageId,
          targetKind: args.targetKind,
          targetId,
          label: args.label,
          ...(args.note === undefined ? {} : { note: args.note }),
          actorKind: 'owner',
          ownerId,
        }, now);
        const caseRecord = spec === null ? null : ledger.addLabelCase({
          ruleLineageId,
          labelId: label.labelId,
          facts: spec.facts,
          expect: spec.expect,
          description: spec.description,
        }, now);
        return { label, caseRecord };
      }).immediate();

      const output: RuleLabelOutput = {
        status: 'ok',
        labelId: written.label.labelId,
        ruleLineageId,
        targetKind: args.targetKind,
        targetId,
        label: args.label,
        ...(written.caseRecord === null ? {} : { caseId: written.caseRecord.caseId, expect: written.caseRecord.expect }),
      };
      emitResult(output, {
        json,
        formatText: (value) => {
          const lines = [`Label recorded: ${value.label} on ${value.targetKind} ${value.targetId} (lineage ${value.ruleLineageId})`];
          if (value.caseId !== undefined) lines.push(`Case generated: expects ${value.expect} (case ${value.caseId})`);
          else lines.push('Registration-only label: no test case generated.');
          return lines.join('\n');
        },
      });
    } catch (error: unknown) {
      refuse(json, {
        reason: 'label_write_failed',
        detail: error instanceof Error ? error.message : String(error),
        nextAction: 'Nothing was written. Fix the reported problem and retry; the label and its case commit atomically.',
      });
    }
  } finally {
    connection.close();
  }
}

export function registerRuleLabelCommand(rule: Command): void {
  rule
    .command('label')
    .description('Record an Owner label on a policy decision or session call, generating its test case')
    .option('--decision <id>', 'Decision row id (correct_block/false_positive, or registration labels)')
    .option('--session <id>', 'Host session id (missed, or registration labels)')
    .option('--tool-call <n>', 'Trajectory row id of the missed call (required for --label missed)')
    .option('--artifact-id <id>', 'Rule artifact id (required for session targets)')
    .requiredOption('--label <kind>', `One of ${LABEL_VALUES.join('|')}`)
    .option('--note <text>', '1-500 character Owner note')
    .option('-w, --workspace <path>', 'Governance workspace directory')
    .option('--json', 'Output exactly one JSON object')
    .action(async (opts: RuleLabelOptions) => {
      await handleRuleLabel(opts);
    });
}
