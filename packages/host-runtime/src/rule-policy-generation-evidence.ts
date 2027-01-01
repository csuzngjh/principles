/**
 * Host I/O adapter for RulePolicy Artificer generation evidence.
 *
 * Core owns validation and the revision loop; this module only reads the canonical
 * trajectory database read-only and reconstructs the pain-linked source decision
 * point plus replay timelines through the same production fact computation pieces
 * already used by `pd rule replay`.
 */
import {
  FACT_CATALOG,
  type PolicyGenerationEvidence,
  type PolicyGenerationEvidenceProvider,
  type PolicyGenerationSourceEvidence,
  type RulePolicyV2,
} from '@principles/core/runtime/internalization/rule-policy-gate';
import type { FactId } from '@principles/core/runtime/internalization/rule-policy-facts';
import type { GovernanceHostKind, ToolSemanticRegistry } from '@principles/core/runtime';
import {
  buildPolicyReplaySessionTimelines,
  readPolicyReplayTrajectoryRows,
  reconstructPolicySourceCaseFromRows,
  type PolicyReplayTrajectoryRow,
} from './rule-policy-replay-evidence.js';
import { resolveWorkspaceHostToolSemantics } from './host-tool-semantic-resolver.js';
import { rulePolicyHostCapabilities } from './rule-policy-host-defaults.js';

const ALL_FACT_IDS: ReadonlySet<FactId> = new Set(Object.values(FACT_CATALOG).map((fact) => fact.id));

function probePolicy(): RulePolicyV2 {
  return {
    version: 2,
    principleId: 'policy-generation-probe',
    appliesTo: ['write'],
    trigger: { const: true },
    obligation: {
      label: 'probe',
      acts: ['investigate'],
      customChecks: [],
      freshAfter: 'session',
      scope: { enforce: false },
      requireEvidenceCrossCheck: false,
    },
    suggestedEnforcement: { start: 'observe', escalateAfterReminders: null, waiverQuota: 0 },
    extraExemptPrefixes: [],
    messages: { why: 'probe' },
    tests: [],
  };
}

function sourceToolCallId(evidenceRefs: readonly string[]): number {
  for (const ref of evidenceRefs) {
    const match = /^tool_call:(\d+)$/.exec(ref);
    if (match?.[1] !== undefined) {
      const id = Number.parseInt(match[1], 10);
      if (Number.isSafeInteger(id) && id > 0) return id;
    }
  }
  throw new Error('policy_source_tool_call_ref_missing');
}

function hostKindOf(row: PolicyReplayTrajectoryRow): GovernanceHostKind {
  if (row.hostKind === 'openclaw' || row.hostKind === 'codex' || row.hostKind === 'workbuddy') return row.hostKind;
  throw new Error(`policy_source_host_kind_invalid:${row.hostKind}`);
}

interface EvidenceSnapshot {
  readonly rows: readonly PolicyReplayTrajectoryRow[];
  readonly toolSemantics: ToolSemanticRegistry;
}

/** Create the production evidence provider for one governance workspace. */
export function createRulePolicyGenerationEvidenceProvider(workspaceDir:string,scope?:{
  readonly hostKinds:readonly GovernanceHostKind[];
  readonly sourceToolCallId:number;
}):PolicyGenerationEvidenceProvider {
  let snapshot: EvidenceSnapshot | undefined;
  const load = (): EvidenceSnapshot => {
    if (snapshot !== undefined) return snapshot;
    const semantics = resolveWorkspaceHostToolSemantics(workspaceDir);
    if (!semantics.ok) throw new Error(`policy_generation_tool_semantics_unavailable:${semantics.reason}`);
    const source=scope===undefined?undefined:readPolicyReplayTrajectoryRows(workspaceDir,{hostKinds:scope.hostKinds,toolCallId:scope.sourceToolCallId}).rows[0];
    if(scope!==undefined&&!source)throw new Error('policy_source_outside_authorized_host');
    snapshot = {
      rows: readPolicyReplayTrajectoryRows(workspaceDir,source&&scope?{hostKinds:scope.hostKinds,projectDir:source.projectDir}:{}).rows,
      toolSemantics: semantics.registry,
    };
    return snapshot;
  };
  const reconstruct = (policy: RulePolicyV2, evidenceRefs: readonly string[]): NonNullable<ReturnType<typeof reconstructPolicySourceCaseFromRows>> => {
    const current = load();
    const toolCallId = sourceToolCallId(evidenceRefs);
    const sourceCase = reconstructPolicySourceCaseFromRows({
      rows: current.rows,
      toolCallId,
      policy,
      options: { toolSemantics: current.toolSemantics, neededFactIds: ALL_FACT_IDS },
    });
    if (sourceCase === null) {
      const existsInRows = current.rows.some((r) => r.id === toolCallId);
      if (!existsInRows) {
        throw new Error(`policy_source_tool_call_missing:${toolCallId}`);
      }
      throw new Error(`policy_source_route_not_admitted:${toolCallId}`);
    }
    return sourceCase;
  };

  return {
    prepareSource({ evidenceRefs }): Promise<PolicyGenerationSourceEvidence> {
      const sourceCase = reconstruct(probePolicy(), evidenceRefs);
      return Promise.resolve({ sourceCase });
    },
    prepare({ policy, evidenceRefs }): Promise<PolicyGenerationEvidence> {
      const current = load();
      const sourceCase = reconstruct(policy, evidenceRefs);
      const toolCallId = sourceToolCallId(evidenceRefs);
      const sourceRow = current.rows.find((row) => row.id === toolCallId);
      if (sourceRow === undefined) throw new Error(`policy_source_tool_call_missing:${toolCallId}`);
      return Promise.resolve({
        sourceCase,
        sessions: buildPolicyReplaySessionTimelines(current.rows, policy, {
          toolSemantics: current.toolSemantics,
          neededFactIds: ALL_FACT_IDS,
          sourceToolCallId: toolCallId,
        }),
        host: rulePolicyHostCapabilities(hostKindOf(sourceRow)),
      });
    },
  };
}
