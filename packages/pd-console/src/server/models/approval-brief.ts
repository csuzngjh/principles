import { createHash, createHmac, randomBytes } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { readOwnerBrief } from '@principles/host-runtime';
import type { BriefResponse } from '../../shared/owner-brief.js';

// Per-process key. A receipt is presentation evidence for the decision made in
// this Console session, not a durable credential: after a Console restart an
// older receipt no longer verifies and recordBrief reports that visibly.
const key = randomBytes(32);
function sign(parts:readonly string[]) {
  return createHmac('sha256',key).update(JSON.stringify(parts)).digest('hex');
}
// Discriminating on `status` (a user type guard, because the unavailable
// member's `status` is itself a literal union that `===` does not split) keeps
// this an rc-5 shape: no `in` test and no cast on a value that came over IPC.
type BriefRead = Awaited<ReturnType<typeof readOwnerBrief>>;
const unavailable = (data: BriefRead): data is { status: 'off' | 'unavailable' } =>
  data.status === 'off' || data.status === 'unavailable';
export async function approvalBrief(workspace:string, id:string, read:typeof readOwnerBrief = readOwnerBrief): Promise<BriefResponse> {
  const data = await read(workspace,id);
  if (unavailable(data)) return data;
  const { brief, subject, digest, artifactDigest, status, events, risks, execution, statement, gate } = data;
  const { origin } = brief;
  const version = createHash('sha256').update(JSON.stringify([digest,brief])).digest('hex');
  const facts = [version,origin,status,gate.level].join('.');
  const receipt = facts + '.' + sign([workspace,id,subject.artifactId,facts]);
  function cited(list:string[], index:number) {
    const source = list[index];
    if (source === undefined) throw new Error('brief_source_unavailable');
    return source;
  }
  return {
    ...subject, status, artifactDigest, receipt, origin, execution, gate:gate.level,
    claim:{text:brief.claim,sources:[statement]},
    event:{text:brief.whatHappened.lead,sources:events},
    points:brief.whatHappened.points.map(p => ({ text:p.text,sources:p.ref.targets.map(t => cited(events,t.index)) })),
    risks:brief.costAndRisk.map(r => ({ text:r.text, high:r.severity === 'high', sources:r.sources.map(src => cited(risks,Number(src.handle?.slice(1))-1)) })),
    recommendation:brief.recommendation.action, reason:brief.recommendation.reason, unknowns:brief.unknowns,
  };
}

// A receipt is presentation evidence only. Never consult a mutable brief during a decision.
export function recordBrief(workspace:string, receipt:unknown, decision:{approvalId:string;artifactId:string;channel:string;status:string;decidedAt?:string}) {
  if (receipt === undefined) return {};
  try {
    if (typeof receipt !== 'string' || receipt.length > 256) throw new Error('receipt_invalid');
    const facts = receipt.slice(0,-65);
    const [version,origin,status,gate] = facts.split('.');
    const {approvalId,artifactId,channel,decidedAt} = decision;
    if (receipt !== facts + '.' + sign([workspace,approvalId,artifactId,facts])) throw new Error('receipt_unverified');
    appendFileSync(join(workspace,'.state','owner-brief-decisions.jsonl'), JSON.stringify({
      approvalId, artifactId, channel, decidedAt, decision:decision.status, version, origin, status, gate,
    }) + '\n',{encoding:'utf8',mode:0o600});
    return {};
  } catch {
    console.warn('[PD] Decision recorded, brief receipt unavailable. Check .state permissions or Console restart.');
    return { briefAuditFailed:true };
  }
}
