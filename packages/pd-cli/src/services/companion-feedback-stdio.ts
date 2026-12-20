import { isAbsolute } from 'node:path';
import { DEFAULT_PAIN_SCORE } from '@principles/core/runtime';
import { findManagedPainInstall, preparedLocalPainClock, prepareManagedLocalPain, sendPreparedManagedLocalPain, type PreparedManagedLocalPain } from './local-pain-journal.js';

const MAX_WIRE_BYTES = 8192;
const unavailable = { state: 'unavailable' } as const;
type WireReply = typeof unavailable | { state: 'prepared'; plan: string } | { state: 'recorded' } | { state: 'unconfirmed' } | { state: 'terminal' };

function parsePlan(value: unknown): value is PreparedManagedLocalPain {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || Object.keys(value).length !== 3) return false;
  const database: unknown = Reflect.get(value, 'database');
  const grant: unknown = Reflect.get(value, 'grant');
  const operation: unknown = Reflect.get(value, 'operation');
  if (typeof database !== 'string' || !/^[0-9a-f]{64}$/u.test(database)
    || typeof grant !== 'string' || !/^[0-9a-f]{64}$/u.test(grant)
    || typeof operation !== 'object' || operation === null || Array.isArray(operation) || Object.keys(operation).length !== 5) return false;
  const key: unknown = Reflect.get(operation, 'operationKey');
  const scope: unknown = Reflect.get(operation, 'scope');
  const reason: unknown = Reflect.get(operation, 'reason');
  const score: unknown = Reflect.get(operation, 'score');
  return Reflect.get(operation, 'version') === 'pd.local-cli-pain.v1' && typeof key === 'string'
    && /^[1-9][0-9]{12}\.[a-f0-9-]{36}$/u.test(key) && typeof scope === 'string' && /^[0-9a-f]{64}$/u.test(scope)
    && typeof reason === 'string' && reason.trim().length > 0 && reason.length <= 500
    && typeof score === 'number' && Number.isInteger(score) && score >= 0 && score <= 100;
}

/** One bounded private stdio request. Like ordinary manual CLI this has no
 * Owner, host, approval or rule activation identity. Never logs raw input. */
export async function runCompanionFeedbackWire(source: AsyncIterable<Buffer>): Promise<WireReply> {
  try {
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of source) {
      if (!Buffer.isBuffer(chunk)) return unavailable;
      size += chunk.length;
      if (size > MAX_WIRE_BYTES) return unavailable;
      chunks.push(chunk);
    }
    const request: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (typeof request !== 'object' || request === null || Array.isArray(request) || Object.keys(request).length !== 3) return unavailable;
    const workspace: unknown = Reflect.get(request, 'workspace');
    if (typeof workspace !== 'string' || !isAbsolute(workspace)) return unavailable;
    const install = findManagedPainInstall(workspace);
    const kind: unknown = Reflect.get(request, 'kind');
    if (kind === 'prepare') {
      const text: unknown = Reflect.get(request, 'text');
      if (!install || typeof text !== 'string') return unavailable;
      const result = prepareManagedLocalPain(workspace, {reason:text,score:DEFAULT_PAIN_SCORE}, install);
      return result ? { state:'prepared', plan:JSON.stringify(result) } : unavailable;
    }
    if (kind === 'send') {
      const raw: unknown = Reflect.get(request, 'plan');
      if (typeof raw !== 'string' || raw.length > 4608) return unavailable;
      const plan: unknown = JSON.parse(raw);
      if (!parsePlan(plan)) return unavailable;
      const clock = preparedLocalPainClock(plan.operation.operationKey);
      if (clock === 'ahead') return { state:'unconfirmed' };
      if (clock === 'expired') return { state:'terminal' };
      if (!install) return { state:'unconfirmed' };
      const result = await sendPreparedManagedLocalPain(workspace, plan, install);
      if (result.state === 'submitted') return { state:'recorded' };
      return result.state === 'refused' ? { state:'terminal' } : { state:'unconfirmed' };
    }
    return unavailable;
  } catch { return unavailable; }
}
