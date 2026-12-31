/** Host evidence adapter for the RulePolicy refiner (Requirement 17). Read-only; all state is re-read per round. */
import {
  SqliteConnection,
  type PolicyRefinerInputEvidence,
  type PolicyRefinerInputProvider,
} from '@principles/core/runtime';
import {
  SqliteDecisionLedgerStore,
  computePolicyMetrics,
  type PolicyMetrics,
} from '@principles/core/runtime/internalization/rule-policy-modes';
import {
  validateRulePolicyArtifactContent,
  renderRulePolicyCard,
  type RulePolicyArtifactContent,
  type RulePolicyV2,
} from '@principles/core/runtime/internalization/rule-policy-gate';
import { loadActivePolicies } from './rule-policy-active.js';
import {
  readPolicyReplaySessionTimelines,
  readPolicyReplayTrajectoryRows,
} from './rule-policy-replay-evidence.js';
import { loadPdConfigForPlugin } from './pd-config.js';
import { readPolicyAppealsInWindow } from './rule-policy-appeals.js';
import {
  deriveImplicitPolicySamples,
  type ImplicitSessionTimeline,
  type ImplicitTimelineEvent,
} from './rule-policy-implicit-labels.js';

function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value); }
function nonEmptyString(value: unknown): string | null { return typeof value === 'string' && value.trim().length > 0 ? value : null; }

interface ArtifactSnapshot {
  readonly content: RulePolicyArtifactContent;
  readonly sourceScribeArtifactId: string | null;
}

function readArtifact(connection: SqliteConnection, artifactId: string): ArtifactSnapshot {
  const row: unknown = connection.getDb().prepare('SELECT content_json FROM pi_artifacts WHERE artifact_id = ?').get(artifactId);
  if (!isRecord(row) || typeof row.content_json !== 'string') throw new Error(`policy_refiner_artifact_missing:${artifactId}`);
  let parsed: unknown;
  try { parsed = JSON.parse(row.content_json); } catch { throw new Error(`policy_refiner_artifact_content_invalid:${artifactId}`); }
  const validated = validateRulePolicyArtifactContent(parsed);
  if (!validated.ok) throw new Error(`policy_refiner_artifact_invalid:${validated.errors.join(';')}`);
  const contract = isRecord(validated.content.inputContract) ? validated.content.inputContract : {};
  const source = nonEmptyString(contract.sourceScribeArtifactId);
  return { content: validated.content, sourceScribeArtifactId: source };
}

function readJsonArtifact(connection: SqliteConnection, artifactId: string | null): unknown {
  if (artifactId === null) return null;
  const row: unknown = connection.getDb().prepare('SELECT content_json FROM pi_artifacts WHERE artifact_id = ?').get(artifactId);
  if (!isRecord(row) || typeof row.content_json !== 'string') return null;
  try { return JSON.parse(row.content_json); } catch { return null; }
}

function readHostCapabilities(contract: unknown): { readonly exemptPrefixes: readonly string[]; readonly hasDesignGate: boolean; readonly hasAdvisoryChannel: boolean; readonly hasTurnEndPushback?: boolean } {
  if (!isRecord(contract) || !isRecord(contract.hostCapabilities)) {
    throw new Error('policy_refiner_host_capabilities_missing');
  }
  const caps = contract.hostCapabilities;
  const exempt = Array.isArray(caps.exemptPrefixes) ? caps.exemptPrefixes.filter((item): item is string => typeof item === 'string') : null;
  if (exempt === null || typeof caps.hasDesignGate !== 'boolean' || typeof caps.hasAdvisoryChannel !== 'boolean') {
    throw new Error('policy_refiner_host_capabilities_invalid');
  }
  return { exemptPrefixes: exempt, hasDesignGate: caps.hasDesignGate, hasAdvisoryChannel: caps.hasAdvisoryChannel, hasTurnEndPushback: caps.hasTurnEndPushback === true };
}


export function readOwnerRejectionReasons(connection: SqliteConnection, ruleLineageId: string): readonly string[] {
  const rows: unknown = connection.getDb().prepare(`
    SELECT d.reason_code, d.note, d.decided_at
    FROM activation_decisions d
    JOIN activations a ON a.activation_id = d.activation_id AND a.artifact_id = d.artifact_id
    JOIN pi_artifacts p ON p.artifact_id = d.artifact_id
    WHERE d.decision = 'reject_after_shadow'
      AND d.principal_kind = 'configured_owner'
      AND a.action = 'code_tool_hook_challenger_activate'
      AND json_extract(p.content_json, '$.ruleLineageId') = ?
    ORDER BY d.decided_at DESC
    LIMIT 10
  `).all(ruleLineageId);
  if (!Array.isArray(rows)) throw new Error('policy_refiner_rejection_feedback_query_invalid');
  return rows.map((row) => {
    if (!isRecord(row)) throw new Error('policy_refiner_rejection_feedback_row_invalid');
    const note = nonEmptyString(row.note) ?? '(no note)';
    const reasonCode = nonEmptyString(row.reason_code) ?? 'owner_rejected_challenger';
    const decidedAt = nonEmptyString(row.decided_at) ?? 'unknown-time';
    return `${decidedAt} ${reasonCode}: ${note}`;
  });
}

function buildRefinerSamples(input: {
  readonly decisions: readonly {
    readonly decisionId: string;
    readonly hostKind: string;
    readonly projectWorkspacePath: string;
    readonly hostSessionId: string;
    readonly decidedAt: string;
    readonly exprResult: string;
    readonly conclusion: string;
    readonly advisoryDelivered: boolean;
    readonly facts: Readonly<Record<string, unknown>>;
  }[];
  readonly appeals: readonly {
    readonly appealedAt: string;
    readonly hostKind: string;
    readonly projectWorkspacePath: string;
    readonly hostSessionId: string;
    readonly reason: string;
  }[];
  readonly labels: readonly { readonly labelId: string; readonly targetId: string; readonly label: string; readonly note: string | null }[];
  readonly labelCases: readonly { readonly labelId: string; readonly facts: Readonly<Record<string, unknown>>; readonly description: string }[];
  readonly timelines?: readonly ImplicitSessionTimeline[];
}): readonly unknown[] {
  const samples: unknown[] = [];
  const decisionsById = new Map(input.decisions.map((decision) => [decision.decisionId, decision]));
  const sessionKey = (value: { readonly hostKind: string; readonly projectWorkspacePath: string; readonly hostSessionId: string }): string => `${value.hostKind}\0${value.projectWorkspacePath}\0${value.hostSessionId}`;
  type AppealDecision = (typeof input.decisions)[number];
  const decisionsBySession = new Map<string, AppealDecision[]>();
  for (const decision of input.decisions) {
    // A neutral observation (or text that was never delivered) is not an appeal-relevant intervention.
    if (decision.exprResult !== 'true'
      || (decision.conclusion !== 'block' && !(decision.conclusion === 'remind' && decision.advisoryDelivered))) continue;
    const key = sessionKey(decision);
    const bucket = decisionsBySession.get(key);
    if (bucket === undefined) decisionsBySession.set(key, [decision]);
    else bucket.push(decision);
  }
  for (const bucket of decisionsBySession.values()) {
    bucket.sort((left, right) => (left.decidedAt > right.decidedAt ? -1 : left.decidedAt < right.decidedAt ? 1 : 0));
  }
  // Only the first twenty appeals can survive the final display budget, so the
  // model never pays the cost of associating older undisplayed appeals. Metrics
  // still use the complete arrays passed to prepareInput; this subset is only
  // for bounded model samples. Per-session buckets keep association roughly
  // proportional to decisions-per-session instead of appeals × all decisions.
  for (const appeal of input.appeals.slice(0, 20)) {
    const bucket = decisionsBySession.get(sessionKey(appeal)) ?? [];
    const preceding = bucket.find((candidate) => candidate.decidedAt < appeal.appealedAt);
    // A waiver records a rule/session, not the action it refers to. Do not turn temporal proximity into a link.
    samples.push({
      kind: 'waiver', appealedAt: appeal.appealedAt, hostSessionId: appeal.hostSessionId, reason: appeal.reason,
      decisionId: null, facts: null, conclusion: null,
      precedingDecisionContext: preceding === undefined
        ? null
        : { decisionId: preceding.decisionId, facts: preceding.facts, conclusion: preceding.conclusion },
    });
  }
  for (const label of input.labels.filter((item) => item.label === 'false_positive')) {
    const decision = decisionsById.get(label.targetId);
    samples.push({ kind: 'false_positive', labelId: label.labelId, note: label.note, decisionId: label.targetId, facts: decision?.facts ?? null, conclusion: decision?.conclusion ?? null, decidedAt: decision?.decidedAt ?? null });
  }
  for (const label of input.labels.filter((item) => item.label === 'missed')) {
    const testCase = input.labelCases.find((item) => item.labelId === label.labelId);
    samples.push({ kind: 'missed', labelId: label.labelId, note: label.note, targetId: label.targetId, facts: testCase?.facts ?? null, description: testCase?.description ?? null });
  }
  const remainingSlots = Math.max(0, 20 - samples.length);
  if (remainingSlots > 0 && input.timelines && input.timelines.length > 0) {
    const implicitSamples = deriveImplicitPolicySamples({
      decisions: input.decisions,
      appeals: input.appeals,
      timelines: input.timelines,
      maxSamples: Math.min(remainingSlots, 8),
    });
    samples.push(...implicitSamples);
  }
  return samples.slice(0, 20);
}


function sourceToolCallId(refs: readonly string[] | undefined): number | undefined {
  for (const ref of refs ?? []) {
    const match = /^tool_call:(\d+)$/.exec(ref);
    if (match?.[1] !== undefined) {
      const id = Number.parseInt(match[1], 10);
      if (Number.isSafeInteger(id) && id > 0) return id;
    }
  }
  return undefined;
}

/** Production provider. It never writes; refinement tasks read the live artifact and ledger fresh. */
export function createPolicyRefinerEvidenceProvider(workspaceDir: string): PolicyRefinerInputProvider {
  return {
    async prepareInput({ artifactId }): Promise<PolicyRefinerInputEvidence> {
      const connection = new SqliteConnection({ workspaceDir, readonly: true, bootstrapIfMissing: false });
      try {
        const active = loadActivePolicies(connection).active.find((policy) => policy.artifactId === artifactId && policy.mode === 'live');
        if (active === undefined) throw new Error(`policy_not_current_live:${artifactId}`);
        const artifact = readArtifact(connection, artifactId);
        const ledger = new SqliteDecisionLedgerStore(connection);
        const now = new Date();
        const since = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);
        const decisions = ledger.listDecisionsForRuleVersionInWindow(active.ruleId, 'live', since);
        const labels = ledger.listLabels(active.ruleLineageId, 1000);
        const metricLabels = ledger.listLabelsForRuleInWindow(active.ruleLineageId, since);
        const cases = ledger.listLabelCases(active.ruleLineageId);
        const appeals = readPolicyAppealsInWindow(connection, active.ruleId, since);
        const metrics: PolicyMetrics = computePolicyMetrics({
          decisions,
          applicableCount: ledger.countApplicableJudgements(active.ruleId, active.mode, { since, until: now }),
          labels: metricLabels,
          appeals,
          now,
        });
        const inputContract = isRecord(artifact.content.inputContract) ? artifact.content.inputContract : {};
        const strictness = loadPdConfigForPlugin(workspaceDir).effective.config.workspace?.strictness ?? 'medium';
        let implicitTimelines: readonly ImplicitSessionTimeline[] | undefined;
        if (decisions.length > 0 && labels.length < 20) {
          try {
            // Fetch the recent suffix plus one row to detect truncation, ordered
            // by actual timestamp rather than ISO string/offset spelling.
            const { rows, skippedUnscopedRows } = readPolicyReplayTrajectoryRows(workspaceDir, {
              timeWindow: { fromMs: since.getTime() },
              newestFirst: true,
              maxRows: 5001,
            });
            const retained = rows.slice(0, 5000);
            const cutoff = retained.at(-1);
            const completeAfterMs = rows.length + skippedUnscopedRows > 5000 && cutoff
              ? Date.parse(cutoff.createdAt) : undefined;
            const grouped = new Map<string, {
              readonly hostKind: string;
              readonly projectWorkspacePath: string;
              readonly hostSessionId: string;
              readonly events: ImplicitTimelineEvent[];
              readonly completeAfterMs?: number;
            }>();
            for (const row of retained) {
              const key = `${row.hostKind}\0${row.projectDir}\0${row.sessionId}`;
              let bucket = grouped.get(key);
              if (bucket === undefined) {
                bucket = {
                  hostKind: row.hostKind,
                  projectWorkspacePath: row.projectDir,
                  hostSessionId: row.sessionId,
                  events: [],
                  ...(completeAfterMs !== undefined ? { completeAfterMs } : {}),
                };
                grouped.set(key, bucket);
              }
              let command: string | undefined;
              try {
                const parsed: unknown = JSON.parse(row.paramsJson);
                if (isRecord(parsed)) {
                  const { command: rawCommand, cmd: rawCmd } = parsed;
                  if (typeof rawCommand === 'string') command = rawCommand;
                  else if (typeof rawCmd === 'string') command = rawCmd;
                }
              } catch {
                // Ignore malformed paramsJson when extracting optional shell command.
              }
              bucket.events.push({
                at: row.createdAt,
                kind: 'tool',
                tool: row.toolName,
                outcome: row.outcome,
                ...(command !== undefined ? { command } : {}),
              });
            }
            implicitTimelines = [...grouped.values()];
          } catch {
            // Fail-open: implicit sample enrichment is best-effort and never blocks refinement.
          }
        }
        return {
          currentArtifactId: artifactId,
          ruleLineageId: active.ruleLineageId,
          versionSequence: artifact.content.meta.versionSequence,
          currentPolicy: active.policy,
          enforcement: active.enforcement,
          strictness,
          principle: readJsonArtifact(connection, artifact.sourceScribeArtifactId),
          intentContract: inputContract.intentContract ?? null,
          ruleCard: renderRulePolicyCard(active.policy, active.enforcement, readHostCapabilities(artifact.content.inputContract), 'en'),
          currentInputContract: artifact.content.inputContract,
          host: readHostCapabilities(artifact.content.inputContract),
          metrics,
          samples: buildRefinerSamples({ decisions, appeals, labels, labelCases: cases, ...(implicitTimelines ? { timelines: implicitTimelines } : {}) }),
          rejectionReasons: readOwnerRejectionReasons(connection, active.ruleLineageId),
          labelCases: cases.map((testCase) => ({
            caseId: testCase.caseId,
            labelId: testCase.labelId,
            facts: testCase.facts,
            expect: testCase.expect,
            description: testCase.description,
          })),
        };
      } finally { connection.close(); }
    },
    async prepare({ policy, host, sourceEvidenceRefs }: { readonly policy: RulePolicyV2; readonly ruleLineageId: string; readonly host?: { readonly exemptPrefixes: readonly string[]; readonly hasDesignGate: boolean; readonly hasAdvisoryChannel: boolean; readonly hasTurnEndPushback?: boolean }; readonly sourceEvidenceRefs?: readonly string[] }) {
      // The matrix must run in the same host-capability context as the artifact being refined.
      // The runner passes the artifact-carried capabilities; guessing a host here would make a
      // multi-host matrix silently wrong, so a missing context is a programming error.
      if (host === undefined) throw new Error('policy_refiner_host_capabilities_required');
      const effectiveHost = host;
      return {
        sessions: readPolicyReplaySessionTimelines(workspaceDir, policy, { ...(sourceToolCallId(sourceEvidenceRefs) === undefined ? {} : { sourceToolCallId: sourceToolCallId(sourceEvidenceRefs) }) }).timelines,
        host: effectiveHost,
      };
    },
  };
}
