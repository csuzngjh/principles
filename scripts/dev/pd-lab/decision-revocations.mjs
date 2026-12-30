import { readFileSync } from 'node:fs';
const REVOCATION_SCHEMA = 'pd-lab-decision-revocations.v1';

/**
 * Fresh-read the decision revocation registry and refuse when any referenced
 * decision id has been revoked. Mirrors the gate's reader semantics (same
 * schema closed set); every send re-reads the file — a cached "not revoked"
 * is never acceptable between issuance and send.
 */
export function assertRevocationsFresh(registryPath, decisionRefs) {
  let raw;
  try {
    raw = readFileSync(registryPath, 'utf8');
  } catch (error) {
    throw new Error(`research-send-authorization: revocation registry ${registryPath} is unreadable: ${error.message} [nextAction: stop — never send against an unverifiable revocation state]`);
  }
  let registry;
  try {
    registry = JSON.parse(raw);
  } catch {
    throw new Error(`research-send-authorization: revocation registry ${registryPath} is not valid JSON [nextAction: stop and quarantine]`);
  }
  if (registry.schemaVersion !== REVOCATION_SCHEMA || !Array.isArray(registry.entries)) {
    throw new Error(`research-send-authorization: revocation registry ${registryPath} must be ${REVOCATION_SCHEMA} with an entries array [nextAction: stop]`);
  }
  const revoked = new Map();
  for (const entry of registry.entries) {
    if (entry && typeof entry.decisionId === 'string' && typeof entry.revokedAt === 'string' && !Number.isNaN(Date.parse(entry.revokedAt))) {
      revoked.set(entry.decisionId, entry);
    } else {
      throw new Error('invalid revocation entry [nextAction: stop and verify the registry]');
    }
  }
  for (const ref of decisionRefs) {
    const hit = revoked.get(ref);
    if (hit) {
      const err = new Error(`research-send-authorization: decision ${ref} was revoked at ${hit.revokedAt}${hit.reason ? ` (${hit.reason})` : ''} — zero sends; isolate the batch and notify the Owner [nextAction: stop]`);
      err.code = 'DECISION_REVOKED';
      err.decisionId = ref;
      err.revokedAt = hit.revokedAt;
      throw err;
    }
  }
}

export function isDecisionRevokedInRegistry(registryPath, decisionId) {
  try {
    assertRevocationsFresh(registryPath, [decisionId]);
    return false;
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'DECISION_REVOKED') return true;
    throw error;
  }
}
