/** Only a transcript-backed, session-bound correction can select a native replay host. */
export function nativeHostArgs(pain) {
  const link = pain?.nativeLineage;
  const sid = pain?.session_id;
  const kind = pain?.host_kind;
  if (!link || ![sid, link.rollout, link.key, link.turn, pain.canonical_pain_id]
      .every(s => typeof s === 'string' && s.trim() && !s.includes('\0'))
      || link.session !== sid || link.host !== kind || link.pain !== pain.canonical_pain_id) return null;
  if (kind === 'codex' && link.key === `codex|${link.rollout}|${link.turn}|user`) {
    return ['--host', kind, '--rollout-id', link.rollout, '--host-turn-id', link.turn, '--logical-key', link.key];
  }
  const prefix = `wb|${sid}|`;
  if (kind === 'workbuddy' && link.rollout === sid && link.key.startsWith(prefix) && link.key.slice(prefix.length).trim()) {
    return ['--host', kind, '--logical-key', link.key];
  }
  return null;
}
