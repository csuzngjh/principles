import { createHash } from 'node:crypto';
import type { ConversationConsentHostKind } from './conversation-ingestion/consent.js';

/** Word-independent 1/8 measurement cohort. Unmeasured turns are not negatives.
 * OpenClaw retains its additional live discovery path outside this cohort. */
export function isCorrectionDiscoverySample(host: ConversationConsentHostKind, key: string): boolean {
  return (createHash('sha256').update(JSON.stringify([host, key])).digest().readUInt8(0) & 7) === 0;
}
