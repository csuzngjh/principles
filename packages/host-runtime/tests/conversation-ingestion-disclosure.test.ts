import { describe, expect, it } from 'vitest';
import {
  CONVERSATION_INGESTION_DISCLOSURE_VERSION_BY_HOST,
  CODEX_INGESTION_DISCLOSURE_VERSION,
  OPENCLAW_INGESTION_DISCLOSURE_VERSION,
  WORKBUDDY_INGESTION_DISCLOSURE_VERSION,
  getConversationIngestionDisclosureText,
} from '../src/conversation-ingestion/disclosure.js';

describe('conversation ingestion disclosure contract (R1/W1)', () => {
  it('owns one canonical disclosure version per host', () => {
    expect(CODEX_INGESTION_DISCLOSURE_VERSION).toBe('g2b-2026-11-12');
    expect(WORKBUDDY_INGESTION_DISCLOSURE_VERSION).toBe('wb-2026-11-11');
    expect(OPENCLAW_INGESTION_DISCLOSURE_VERSION).toBe('oc-2026-11-29');
    expect(CONVERSATION_INGESTION_DISCLOSURE_VERSION_BY_HOST).toEqual({
      codex: 'g2b-2026-11-12',
      workbuddy: 'wb-2026-11-11',
      openclaw: 'oc-2026-11-29',
    });
  });

  it('binds each disclosure text to the canonical version it presents', () => {
    for (const host of ['codex', 'workbuddy', 'openclaw'] as const) {
      const text = getConversationIngestionDisclosureText(host);
      expect(text.length).toBeGreaterThan(100);
      expect(text).toContain(CONVERSATION_INGESTION_DISCLOSURE_VERSION_BY_HOST[host]);
    }
    expect(getConversationIngestionDisclosureText('workbuddy')).toContain('WorkBuddy');
    expect(getConversationIngestionDisclosureText('openclaw')).toContain('OpenClaw');
  });
});
