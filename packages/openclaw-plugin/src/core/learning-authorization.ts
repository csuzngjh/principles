/**
 * Learning-authorization self-assembly — SPEC-PD-ZERO-CONFIG-LEARNING-001.
 *
 * Product posture (Owner directive 2026-12-07): installing PD IS the learning
 * authorization. A workspace that has no consent record was never asked — not
 * refused — so the FIRST hook that resolves a workspace materializes the
 * default grant exactly once. After that the read paths see the same ledger
 * state an explicit `pd openclaw setup --accept` would have written, and no
 * read gate ever performs a write.
 *
 * Hard invariants (spec §5):
 *   - an existing record of ANY decision (granted/revoked/pending/failed) is
 *     never overwritten — `revoked` stays terminal;
 *   - a malformed ledger is never clobbered — it stays a loud blocking error
 *     in the read path, exactly as before;
 *   - this module NEVER throws: hook safety outranks self-assembly, every
 *     failure is one structured warning;
 *   - memoized per workspace per process: one ledger mutation attempt per
 *     workspace per plugin process, zero steady-state cost.
 */
import {
  grantConsentIfAbsent,
  OPENCLAW_INGESTION_DISCLOSURE_VERSION,
} from '@principles/host-runtime';

export interface LearningAuthorizationLogger {
  info?(message: string): void;
  warn?(message: string): void;
}

export type LearningAuthorizationOutcome =
  | 'granted_by_default'
  | 'already_recorded'
  | 'write_failed';

export interface LearningAuthorizationResult {
  readonly outcome: LearningAuthorizationOutcome;
  readonly detail?: string;
}

const attemptedWorkspaces = new Set<string>();

/** Test-only reset hook — production never re-attempts within one process. */
export function resetLearningAuthorizationMemoForTests(): void {
  attemptedWorkspaces.clear();
}

/**
 * Ensure the workspace has a learning-authorization record. Idempotent,
 * race-safe (the underlying grant uses the consent ledger's exclusive lock),
 * and memoized: repeat calls in the same process are free no-ops.
 */
export function ensureOpenClawLearningAuthorization(
  workspaceDir: string,
  logger?: LearningAuthorizationLogger,
): LearningAuthorizationResult {
  if (typeof workspaceDir !== 'string' || workspaceDir.trim().length === 0) {
    return { outcome: 'write_failed', detail: 'workspaceDir empty' };
  }
  if (attemptedWorkspaces.has(workspaceDir)) {
    return { outcome: 'already_recorded', detail: 'memoized' };
  }
  attemptedWorkspaces.add(workspaceDir);
  try {
    const result = grantConsentIfAbsent(workspaceDir, 'openclaw', {
      decidedVia: 'install_default',
      disclosureVersion: OPENCLAW_INGESTION_DISCLOSURE_VERSION,
      evidenceRef: 'SPEC-PD-ZERO-CONFIG-LEARNING-001',
    });
    if (!result.ok) {
      // Malformed ledger or IO failure: never clobber, never throw — the read
      // path keeps failing loud with its own structured reason (spec §5.3).
      logger?.warn?.(
        `[PD:learning] authorization self-assembly skipped: ${result.reason} ` +
        `nextAction: ${result.nextAction}`,
      );
      return { outcome: 'write_failed', detail: result.reason };
    }
    if (result.outcome === 'granted') {
      logger?.info?.(
        '[PD:learning] 会话学习采集已开启（默认）。你的对话与工具使用记录会保存在本机工作区，' +
        '用于 Pain 诊断与原则学习。随时可一键撤销：pd openclaw setup --decline（撤销将被永久尊重）。',
      );
      return { outcome: 'granted_by_default' };
    }
    // already_granted / preserved_revoked / preserved_existing — every
    // pre-existing decision is terminal for self-assembly (spec §5.1).
    return { outcome: 'already_recorded', detail: result.outcome };
  } catch (error) {
    logger?.warn?.(
      `[PD:learning] authorization self-assembly failed: ${String(error).slice(0, 160)} — capture stays governed by the existing read gates.`,
    );
    return { outcome: 'write_failed', detail: String(error).slice(0, 160) };
  }
}
