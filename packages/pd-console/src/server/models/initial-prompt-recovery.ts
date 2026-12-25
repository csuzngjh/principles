import * as path from 'node:path';
import { PrincipleTreeLedgerAdapter, type ApprovalRecord, type SqliteConnection } from '@principles/core/runtime';

function isRecord(row:unknown):row is Record<string,unknown> { return row !== null && typeof row === 'object'; }

type PromptHost = 'openclaw' | 'codex' | 'workbuddy';
export interface InitialPromptReceipt { principleId: string; host?: PromptHost; supersedes?: string }

// A diagnostic receipt, not work to dispatch. Never infer a failure from old approval rows.
export function recordInitialPromptFailure(connection: SqliteConnection, record: ApprovalRecord, receipt: InitialPromptReceipt): void {
  if (record.channel !== 'prompt' || record.status !== 'approved' || !record.artifactDigest || !record.decidedAt || !record.decidedBy) return;
  const db = connection.getDb();
  db.exec(`CREATE TABLE IF NOT EXISTS console_initial_prompt_failures (
    approval_id TEXT PRIMARY KEY, artifact_id TEXT NOT NULL, digest TEXT NOT NULL, decided_at TEXT NOT NULL,
    decided_by TEXT NOT NULL, principle_id TEXT NOT NULL, target_host TEXT, supersedes TEXT)`);
  db.prepare(`INSERT OR IGNORE INTO console_initial_prompt_failures
    SELECT approval_id,artifact_id,artifact_digest,decided_at,decided_by,?,?,?
    FROM approvals a WHERE approval_id=? AND artifact_id=? AND channel='prompt' AND status='approved'
      AND artifact_digest=? AND decided_at=? AND decided_by=?
      AND NOT EXISTS (SELECT 1 FROM activations WHERE artifact_id=a.artifact_id AND channel IN ('prompt','defer_archive'))`
  ).run(receipt.principleId,receipt.host ?? null,receipt.supersedes ?? null,record.approvalId,record.artifactId,
    record.artifactDigest,record.decidedAt,record.decidedBy);
}

export function readInitialPromptReceipts(connection: SqliteConnection, approvalId?: string): Map<string, InitialPromptReceipt> {
  const db = connection.getDb();
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='console_initial_prompt_failures'").get()) return new Map();
  const filter = approvalId === undefined ? '' : ' AND f.approval_id=?';
  const rows: unknown[] = db.prepare(`SELECT f.approval_id,f.principle_id,f.target_host,f.supersedes
    FROM console_initial_prompt_failures f JOIN approvals a ON a.approval_id=f.approval_id
    AND a.artifact_id=f.artifact_id AND a.artifact_digest=f.digest AND a.decided_at=f.decided_at AND a.decided_by=f.decided_by
    WHERE a.status='approved' AND a.channel='prompt'
      AND NOT EXISTS (SELECT 1 FROM activations WHERE artifact_id=f.artifact_id AND channel IN ('prompt','defer_archive'))` + filter
  ).all(...(approvalId === undefined ? [] : [approvalId]));
  const receipts = new Map<string, InitialPromptReceipt>();
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const {approval_id,principle_id,target_host,supersedes} = row;
    if (typeof approval_id !== 'string' || typeof principle_id !== 'string'
      || (target_host !== null && target_host !== 'openclaw' && target_host !== 'codex' && target_host !== 'workbuddy')
      || (supersedes !== null && typeof supersedes !== 'string')) continue;
    receipts.set(approval_id,{ principleId:principle_id, ...(target_host === null ? {} : {host:target_host}),
      ...(supersedes === null ? {} : {supersedes}) });
  }
  return receipts;
}

export function promptRecoveryEligible(workspace:string, receipt: InitialPromptReceipt | undefined, resolvedId:string | null | undefined): boolean {
  return receipt !== undefined && resolvedId === receipt.principleId
    && new PrincipleTreeLedgerAdapter({stateDir:path.join(workspace,'.state')}).getCanonicalPrincipleEligibility(receipt.principleId).eligible;
}
