import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { PrincipleTreeLedgerAdapter, type ApprovalRecord, type SqliteConnection } from '@principles/core/runtime';

type PromptHost = 'openclaw' | 'codex' | 'workbuddy';
export interface InitialPromptReceipt { principleId: string; host?: PromptHost; supersedes?: string }
function isRecord(value:unknown):value is Record<string,unknown> { return value !== null && typeof value === 'object'; }
function directory(workspace:string) { return path.join(workspace,'.state','console-initial-prompt-failures'); }
function key(record:ApprovalRecord) {
  return createHash('sha256').update(JSON.stringify([record.approvalId,record.artifactId,record.channel,
    record.artifactDigest,record.decidedBy,record.decidedAt])).digest('hex')+'.json';
}
// The activation database may still be write-locked. A private, atomic receipt records
// only this failed dispatch, never authority, prompt text, or additional work to run.
export function recordInitialPromptFailure(workspace:string,record:ApprovalRecord,receipt:InitialPromptReceipt):boolean {
  if (record.channel !== 'prompt' || record.status !== 'approved' || !record.artifactDigest || !record.decidedAt || !record.decidedBy) return false;
  const dir=directory(workspace), tmp=path.join(dir,randomUUID()+'.tmp');
  try {
    fs.mkdirSync(dir,{recursive:true,mode:0o700});
    fs.writeFileSync(tmp,JSON.stringify(receipt),{flag:'wx',mode:0o600,flush:true});
    fs.renameSync(tmp,path.join(dir,key(record)));
    return true;
  } catch { try {fs.unlinkSync(tmp);} catch { /* never mask the original activation failure */ } return false; }
}
export function clearInitialPromptReceipt(workspace:string,record:ApprovalRecord):void {
  try {fs.unlinkSync(path.join(directory(workspace),key(record)));} catch { /* history already makes any stale receipt inert */ }
}
export function listInitialPromptReceiptKeys(workspace:string):Set<string> {
  try {return new Set(fs.readdirSync(directory(workspace)));} catch {return new Set();}
}
export function readInitialPromptReceipt({ workspace, keys }: { workspace: string; keys?: Set<string> }, connection: SqliteConnection, record: ApprovalRecord):InitialPromptReceipt|undefined {
  if (record.channel!=='prompt'||record.status!=='approved'||!record.artifactDigest||!record.decidedAt||!record.decidedBy) return;
  const filename=key(record);
  if (keys && !keys.has(filename)) return;
  let raw:unknown;
  try { raw=JSON.parse(fs.readFileSync(path.join(directory(workspace),filename),'utf8')); } catch {return;}
  if (!isRecord(raw) || typeof raw.principleId!=='string' || !raw.principleId
    || (raw.host!==undefined && raw.host!=='openclaw' && raw.host!=='codex' && raw.host!=='workbuddy')
    || (raw.supersedes!==undefined && typeof raw.supersedes!=='string')) return;
  const current=connection.getDb().prepare(`SELECT 1 FROM approvals a WHERE approval_id=? AND artifact_id=?
    AND channel='prompt' AND status='approved' AND artifact_digest=? AND decided_at=? AND decided_by=?
    AND NOT EXISTS (SELECT 1 FROM activations WHERE artifact_id=a.artifact_id AND channel IN ('prompt','defer_archive'))`
  ).get(record.approvalId,record.artifactId,record.artifactDigest,record.decidedAt,record.decidedBy);
  return current ? {principleId:raw.principleId,...(raw.host ? {host:raw.host} : {}),
    ...(raw.supersedes ? {supersedes:raw.supersedes} : {})} : undefined;
}
export function promptRecoveryEligible(workspace:string,receipt:InitialPromptReceipt|undefined,resolvedId:string|null|undefined):boolean {
  return receipt!==undefined && resolvedId===receipt.principleId
    && new PrincipleTreeLedgerAdapter({stateDir:path.join(workspace,'.state')}).getCanonicalPrincipleEligibility(receipt.principleId).eligible;
}
