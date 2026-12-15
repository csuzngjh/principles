/**
 * PRI-1347 review item: a REFUSED pain submission must leave a durable,
 * queryable witness — before this module the only trace was a stderr line.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  readPainSubmissionRefusals,
  recordPainSubmissionRefusal,
} from '@principles/host-runtime';

let workspaceDir: string;

beforeEach(() => {
  workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'refusal-witness-'));
});

afterEach(() => {
  fs.rmSync(workspaceDir, { recursive: true, force: true });
});

describe('pain submission refusal witness', () => {
  it('persists a metadata-only record the reader returns newest-first', () => {
    recordPainSubmissionRefusal(workspaceDir, {
      refusedAt: '2026-12-15T13:00:00Z',
      reasonCode: 'receipt_status_not_recoverable',
      refusalCode: 'anchor_invalid',
      sessionId: 'session-a',
      toolCallId: 'call-1',
      runId: 'run-1',
      painId: 'pain-1',
    });
    recordPainSubmissionRefusal(workspaceDir, {
      refusedAt: '2026-12-15T13:05:00Z',
      reasonCode: 'envelope_parse_failed',
      sessionId: 'session-a',
    });
    const read = readPainSubmissionRefusals(workspaceDir);
    expect(read.status).toBe('ok');
    expect(read.total).toBe(2);
    expect(read.recent[0]).toMatchObject({ reasonCode: 'envelope_parse_failed' });
    expect(read.recent[0] !== undefined && 'refusalCode' in read.recent[0]).toBe(false);
    expect(read.recent[1]).toMatchObject({ refusalCode: 'anchor_invalid', painId: 'pain-1' });
  });

  it('an absent file reads as an empty ok surface, not an error', () => {
    const read = readPainSubmissionRefusals(workspaceDir);
    expect(read).toEqual({ status: 'ok', total: 0, recent: [] });
  });

  it('a torn trailing line is skipped without corrupting the rest (crash mid-append)', () => {
    recordPainSubmissionRefusal(workspaceDir, {
      refusedAt: '2026-12-15T13:00:00Z',
      reasonCode: 'receipt_status_not_recoverable',
      sessionId: 'session-a',
    });
    fs.appendFileSync(
      path.join(workspaceDir, '.state', 'pain-submission-refusals.jsonl'),
      '{"refusedAt":"2026-12-15T13:01:',
      'utf8',
    );
    const read = readPainSubmissionRefusals(workspaceDir);
    expect(read.status).toBe('ok');
    expect(read.recent).toHaveLength(1);
  });

  it('a shape-drifted line degrades to skipped instead of corrupting the surface (rc-1)', () => {
    fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
    fs.writeFileSync(
      path.join(workspaceDir, '.state', 'pain-submission-refusals.jsonl'),
      `${JSON.stringify({ refusedAt: 12345, reasonCode: 'x' })}\n`,
      'utf8',
    );
    const read = readPainSubmissionRefusals(workspaceDir);
    expect(read.recent).toHaveLength(0);
  });

  it('rotation bounds the file: oldest records drop past the cap', () => {
    for (let i = 0; i < 510; i += 1) {
      recordPainSubmissionRefusal(workspaceDir, {
        refusedAt: `2026-12-15T13:${String(i % 60).padStart(2, '0')}:00Z`,
        reasonCode: `r-${i}`,
        sessionId: 'session-a',
      });
    }
    const lines = fs.readFileSync(path.join(workspaceDir, '.state', 'pain-submission-refusals.jsonl'), 'utf8')
      .split('\n').filter((line) => line.length > 0);
    expect(lines.length).toBeLessThanOrEqual(500);
    // the NEWEST records survived rotation
    const read = readPainSubmissionRefusals(workspaceDir);
    expect(read.recent[0]?.reasonCode).toBe('r-509');
  });
});
