export interface BriefLine { text: string; sources: string[]; high?: boolean }
export interface ApprovalBrief {
  status:'pending'|'ready'|'failed'|'stale';
  origin:'generated'|'templated';
  approvalId:string; artifactId:string; channel:string; principleId:string; artifactDigest:string;
  receipt:string;
  claim:BriefLine; event:BriefLine; points:BriefLine[]; risks:BriefLine[]; execution:string;
  unknowns:string[]; gate:'read_full'|'acknowledge_risks'|'none';
  recommendation:'none'|'adopt'|'decline'|'defer'; reason:string;
}
export type BriefResponse = ApprovalBrief | {status:'off'|'unavailable'};
function record(v: unknown): v is Record<string,unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}
function strings(v:unknown): v is string[] {
  return Array.isArray(v) && v.every((entry:unknown) => typeof entry === 'string');
}
function line(v:unknown): v is BriefLine {
  return record(v) && typeof v.text === 'string' && strings(v.sources) && (v.high === undefined || typeof v.high === 'boolean');
}
function valid(v:Record<string,unknown>): v is ApprovalBrief & Record<string,unknown> {
  return (v.status === 'pending' || v.status === 'failed' || v.status === 'stale' || v.status === 'ready')
    && (v.origin === 'generated' || v.origin === 'templated') && (v.gate === 'read_full' || v.gate === 'acknowledge_risks' || v.gate === 'none')
    && (v.recommendation === 'none' || v.recommendation === 'adopt' || v.recommendation === 'decline' || v.recommendation === 'defer')
    && ['approvalId','artifactId','channel','principleId','artifactDigest','receipt','execution','reason'].every(k => Object.hasOwn(v,k) && typeof v[k] === 'string')
    && line(v.claim) && line(v.event) && strings(v.unknowns)
    && Array.isArray(v.points) && v.points.every(line) && Array.isArray(v.risks) && v.risks.every(line);
}
export function validateBrief(v:unknown):BriefResponse|null {
  if (!record(v)) return null;
  if (v.status === 'off' || v.status === 'unavailable') return { status:v.status };
  return valid(v) ? v : null;
}
