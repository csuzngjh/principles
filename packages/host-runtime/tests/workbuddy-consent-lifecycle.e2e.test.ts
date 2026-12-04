import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { ingestWorkbuddyConversation } from '../../workbuddy-adapter/src/ingestion/ingestion.js';
import { recordConversationIngestionConsent, readConversationIngestionConsent } from '../src/conversation-ingestion/consent.js';
import { getWorkbuddyIngestionDisclosureText, WORKBUDDY_INGESTION_DISCLOSURE_VERSION } from '../src/conversation-ingestion/disclosure.js';
import { createNodeTranscriptPort } from '../src/conversation-ingestion/source.js';
import { runSourceRevocationSweep } from '../src/source-revocation-sweep.js';
import { readGovernanceCheckpoint } from '../src/governance-observation-store.js';
import { detectAndAdmitTrajectoryStall } from '../src/trajectory-stall-detector.js';
import { createGoldenPainWorkspace } from './helpers/golden-pain-workspace.js';

it('WorkBuddy disclosure → explicit grant → real transcript ingest → revocation, sweep and zero reads', async () => {
  const world = createGoldenPainWorkspace();
  const { workspaceDir, withTrajectory } = world;
  try {
    const now = new Date('2026-12-04T08:00:00.000Z');
    const home = path.join(workspaceDir, 'home');
    const dir = path.join(home, '.workbuddy', 'projects', 'd-Synth-wb');
    const sessionId = '33333333-4444-4555-8666-777777777777';
    const transcript = path.join(dir, `${sessionId}.jsonl`);
    const append = (n: number, text: string) => fs.appendFileSync(transcript, JSON.stringify({
      id: `00000000-0000-4000-8000-00000000000${n}`,
      type: 'message', role: 'user', sessionId, timestamp: now.getTime() + n,
      content: [{ type: 'input_text', text: `<system-reminder>host injected</system-reminder><user_query>${text}</user_query>` }],
    }) + '\n');
    fs.mkdirSync(dir, { recursive: true });
    append(1, 'Golden owner text');
    const realPort = createNodeTranscriptPort();
    let reads = 0;
    const ingest = () => ingestWorkbuddyConversation({
      workspaceDir, sessionId, home, now, rawPayload: { hook_event_name: 'Stop', transcript_path: transcript },
      ingestionEnabled: true, port: { read: (...args) => { reads += 1; return realPort.read(...args); } },
    });
    const observations = () => withTrajectory((db) => db.prepare(
      "SELECT visible_text, retention_class FROM governance_observations WHERE host_kind='workbuddy'",
    ).all());
    const checkpoint = () => readGovernanceCheckpoint({ workspaceDir, hostKind: 'workbuddy', rolloutIdentity: sessionId });
    const painCount = () => withTrajectory((db) => (db.prepare('SELECT COUNT(*) AS n FROM pain_events').get() as { n: number }).n);
    const attemptAutomaticPain = () => detectAndAdmitTrajectoryStall({ workspaceDir, hostKind: 'workbuddy', sessionId, now });
    const decision = (value: 'granted' | 'revoked', timestamp: string) => recordConversationIngestionConsent(workspaceDir, 'workbuddy', {
      decision: value, decidedVia: 'pd_console', disclosureVersion: WORKBUDDY_INGESTION_DISCLOSURE_VERSION, decidedAt: timestamp,
    });

    expect(getWorkbuddyIngestionDisclosureText()).toContain(WORKBUDDY_INGESTION_DISCLOSURE_VERSION);
    expect(readConversationIngestionConsent(workspaceDir, 'workbuddy')).toMatchObject({ ok: true, record: null });
    expect(ingest()).toMatchObject({ status: 'skipped', reason: 'consent_not_granted:not_present' });
    expect(attemptAutomaticPain()).toMatchObject({ disposition: 'unauthorized', reason: 'consent_missing' });
    expect(reads).toBe(0);
    expect(checkpoint()).toBeNull();
    expect(painCount()).toBe(0);

    expect(decision('granted', now.toISOString())).toMatchObject({ ok: true });
    expect(readConversationIngestionConsent(workspaceDir, 'workbuddy')).toMatchObject({
      ok: true, record: { decision: 'granted', disclosureVersion: WORKBUDDY_INGESTION_DISCLOSURE_VERSION },
    });
    expect(ingest()).toMatchObject({ status: 'ingested', inserted: 1 });
    expect(reads).toBeGreaterThan(0);
    expect(observations()).toEqual([expect.objectContaining({ visible_text: 'Golden owner text' })]);
    expect(checkpoint()).toMatchObject({ byteOffset: fs.statSync(transcript).size });

    expect(decision('revoked', '2026-12-04T08:10:00.000Z')).toMatchObject({ ok: true });
    const readCount = reads;
    append(2, 'Must never be ingested after revocation');
    expect(ingest()).toMatchObject({ status: 'skipped', reason: 'consent_not_granted:revoked' });
    expect(attemptAutomaticPain()).toMatchObject({ disposition: 'unauthorized', reason: 'consent_revoked' });
    const sweep = await runSourceRevocationSweep({ workspaceDir, apply: true });
    expect(sweep).toMatchObject({ outcome: 'completed', hosts: [expect.objectContaining({
      hostKind: 'workbuddy', purged: expect.objectContaining({ governanceObservations: 1 }),
    })] });
    expect(observations()).toEqual([{ visible_text: null, retention_class: 'expired' }]);
    expect(ingest()).toMatchObject({ status: 'skipped', reason: 'consent_not_granted:revoked' });
    expect(reads).toBe(readCount);
    expect(painCount()).toBe(0);
  } finally {
    await world.close();
  }
});
