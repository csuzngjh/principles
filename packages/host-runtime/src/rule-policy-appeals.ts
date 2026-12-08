/** Derived read-only waiver/appeal projection for RulePolicy metrics and refiner evidence. Mode_Store remains the authority. */
import type { SqliteConnection } from '@principles/core/runtime';
import { SqliteModeDeclarationStore } from '@principles/core/runtime/internalization/rule-policy-modes';

export interface PolicyAppealEvidence {
  readonly appealedAt: string;
  readonly hostKind: string;
  readonly projectWorkspacePath: string;
  readonly hostSessionId: string;
  readonly reason: string;
}

/** Return every waiver record for one rule in the evidence window, oldest first. */
export function readPolicyAppealsInWindow(
  connection: SqliteConnection,
  ruleId: string,
  since: Date,
): readonly PolicyAppealEvidence[] {
  const modeStore = new SqliteModeDeclarationStore(connection);
  return modeStore.listWaiversForRuleSince(ruleId, since).map((record) => ({
    appealedAt: record.recordedAt,
    hostKind: record.hostKind,
    projectWorkspacePath: record.projectWorkspacePath,
    hostSessionId: record.hostSessionId,
    reason: record.waiver.reason,
  }));
}
