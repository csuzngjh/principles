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

/** Return waiver records for one rule from the bounded recent-session window, newest sessions first. */
export function readRecentPolicyAppeals(
  connection: SqliteConnection,
  ruleId: string,
  options: { readonly maxSessions?: number } = {},
): readonly PolicyAppealEvidence[] {
  const modeStore = new SqliteModeDeclarationStore(connection);
  const appeals: PolicyAppealEvidence[] = [];
  for (const session of modeStore.listRecentSessions(options.maxSessions ?? 100)) {
    for (const record of modeStore.listForSession(session.hostKind, session.projectWorkspacePath, session.hostSessionId)) {
      if (record.recordKind === 'waiver' && record.ruleId === ruleId) {
        appeals.push({
          appealedAt: record.recordedAt,
          hostKind: session.hostKind,
          projectWorkspacePath: session.projectWorkspacePath,
          hostSessionId: session.hostSessionId,
          reason: record.waiver.reason,
        });
      }
    }
  }
  return appeals;
}
