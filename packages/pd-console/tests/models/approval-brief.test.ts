/**
 * Console brief read model and decision audit record (Owner decision record,
 * option C: best-effort, never claims completeness it does not have).
 *
 * approvalBrief turns the revision-bound projection into the wire response the
 * Owner reads: every line carries the original sentences it rests on, and the
 * receipt names the exact brief version shown. recordBrief is called on the
 * decision path only: it appends what was shown next to what was decided, and
 * any failure to do so is reported (`briefAuditFailed`), never silent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ownerBrief, type BriefSubjectRows } from '@principles/core/runtime';
import { approvalBrief, recordBrief } from '../../src/server/models/approval-brief.js';
import { validateApprovalRecordDirect as validateApprovalRecord } from '../../src/ui/utils/validators/approvals.js';

const STATEMENT = '修改配置前先备份。';
const EXPECTED = '助手修改配置前先备份。';
const RISK = '备份可能拖慢紧急修改。';
const INCIDENT = '助手直接覆盖了配置文件。服务随后无法启动。';

let tempDir: string;
let workspaceDir: string;
let auditPath: string;

function rows(overrides: Partial<BriefSubjectRows> = {}): BriefSubjectRows {
  return {
    approvalId: 'apr-1', artifactId: 'art-1', principleId: 'principle-1', channel: 'prompt', subjectState: 'pending',
    approvalArtifactContentJson: JSON.stringify({ statement: STATEMENT, intentContract: { targetBehavior: EXPECTED }, risks: [RISK] }),
    scribeContentJson: null, evaluatorDecisionContentJson: null,
    diagnosisSummary: INCIDENT, openMaterialGates: null, otherPrinciples: [],
    ...overrides,
  };
}

/** The host-runtime projection shape: what `readOwnerBrief` resolves for one approval. */
type Projection = ReturnType<ReturnType<typeof ownerBrief.prepare>['project']> & { artifactDigest: string };

/**
 * The projection host-runtime resolves for one approval. `ready` carries the
 * artifact the runner committed (here the templated brief a fallback leaves).
 */
function projection(subject: BriefSubjectRows, status: 'pending' | 'ready' | 'failed' | 'stale' = 'ready'): Projection {
  const prepared = ownerBrief.prepare(subject);
  const excerpts = prepared.project(null, 'pending');
  const stored = {
    kind: 'owner_brief', schemaVersion: 1, subject: excerpts.subject, brief: excerpts.brief,
    generation: { origin: 'templated', reviewVerdict: null, rewriteReviewVerdict: null, rewritten: false },
  };
  return { ...prepared.project(stored, status), artifactDigest: 'a'.repeat(64) };
}

function auditLines(): Record<string, unknown>[] {
  if (!fs.existsSync(auditPath)) return [];
  return fs.readFileSync(auditPath, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

const DECISION = { approvalId: 'apr-1', artifactId: 'art-1', channel: 'prompt', status: 'approved', decidedAt: '2026-12-18T04:00:00.000Z' };

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'approval-brief-'));
  workspaceDir = path.join(tempDir, 'workspace');
  fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
  auditPath = path.join(workspaceDir, '.state', 'owner-brief-decisions.jsonl');
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('approvalBrief', () => {
  it('passes the unavailable answers through unchanged (flag off, subject not resolvable)', async () => {
    const off = await approvalBrief(workspaceDir, 'apr-1', async () => ({ status: 'off' }));
    expect(off).toEqual({ status: 'off' });
    const unavailable = await approvalBrief(workspaceDir, 'apr-1', async () => ({ status: 'unavailable' }));
    expect(unavailable).toEqual({ status: 'unavailable' });
  });

  it('rests every line on the original sentence it cites and names the subject revision', async () => {
    const response = await approvalBrief(workspaceDir, 'apr-1', async () => projection(rows()));
    if (!('receipt' in response)) throw new Error('expected a brief');
    expect(response).toMatchObject({
      status: 'ready', origin: 'templated', recommendation: 'none', reason: '',
      approvalId: 'apr-1', artifactId: 'art-1', channel: 'prompt', principleId: 'principle-1', artifactDigest: 'a'.repeat(64),
    });
    // The templated claim is the statement's first clause; its source stays the full statement.
    expect(response.claim).toEqual({ text: '修改配置前先备份', sources: [STATEMENT] });
    expect(response.event.text).toBe('助手直接覆盖了配置文件。');
    expect(response.event.sources).toEqual(['助手直接覆盖了配置文件。', '服务随后无法启动。']);
    expect(response.points.map((point) => point.sources)).toEqual([['服务随后无法启动。']]);
    expect(response.risks).toEqual([{ text: RISK, high: false, sources: [RISK] }]);
    // The receipt names the brief version, its origin, status and read gate.
    const [version, origin, status, gate] = response.receipt.split('.');
    expect(version).toMatch(/^[0-9a-f]{64}$/);
    expect([origin, status]).toEqual(['templated', 'ready']);
    expect(['none', 'acknowledge_risks', 'read_full']).toContain(gate);
    expect(response.receipt).toMatch(/\.[0-9a-f]{64}$/);
  });

  it('refuses a citation that cannot be located instead of showing a line without a source', async () => {
    const subject = rows();
    const broken = projection(subject);
    broken.brief.whatHappened.points.push({ text: '没有出处的要点', ref: { label: '诊断记录', targets: [{ kind: 'incident_sentence', index: 9 }] } });
    await expect(approvalBrief(workspaceDir, 'apr-1', async () => broken)).rejects.toThrow('brief_source_unavailable');
  });

  it('a new brief version gets a new receipt; the same version keeps its receipt', async () => {
    const first = await approvalBrief(workspaceDir, 'apr-1', async () => projection(rows()));
    const again = await approvalBrief(workspaceDir, 'apr-1', async () => projection(rows()));
    const other = await approvalBrief(workspaceDir, 'apr-1', async () => projection(rows({ diagnosisSummary: '另一件事。' })));
    if (!('receipt' in first) || !('receipt' in again) || !('receipt' in other)) throw new Error('expected briefs');
    expect(again.receipt).toBe(first.receipt);
    expect(other.receipt).not.toBe(first.receipt);
  });
});

describe('recordBrief', () => {
  it('a decision made without a brief (flag off) writes nothing and reports nothing', () => {
    expect(recordBrief(workspaceDir, undefined, DECISION)).toEqual({});
    expect(auditLines()).toEqual([]);
  });

  it('records what was decided next to the brief version the Owner was shown', async () => {
    const response = await approvalBrief(workspaceDir, 'apr-1', async () => projection(rows()));
    if (!('receipt' in response)) throw new Error('expected a brief');
    expect(recordBrief(workspaceDir, response.receipt, DECISION)).toEqual({});
    const [version, origin, status, gate] = response.receipt.slice(0, -65).split('.');
    expect(auditLines()).toEqual([{ ...DECISION, decision: 'approved', version, origin, status, gate }]);
    // Operator-private by default: the record holds what was decided, for the Owner only.
    if (process.platform !== 'win32') expect(fs.statSync(auditPath).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(auditPath, 'utf8')).not.toContain(STATEMENT);
  });

  it('a receipt that does not belong to this approval and artifact is not archived, and says so', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const response = await approvalBrief(workspaceDir, 'apr-1', async () => projection(rows()));
    if (!('receipt' in response)) throw new Error('expected a brief');
    const elsewhere = recordBrief(workspaceDir, response.receipt, { ...DECISION, approvalId: 'apr-2' });
    expect(elsewhere).toEqual({ briefAuditFailed: true });
    const changedReceipt = response.receipt.slice(0, -1) + (response.receipt.endsWith('f') ? '0' : 'f');
    const tampered = recordBrief(workspaceDir, changedReceipt, DECISION);
    expect(tampered).toEqual({ briefAuditFailed: true });
    expect(recordBrief(workspaceDir, 'not-a-receipt', DECISION)).toEqual({ briefAuditFailed: true });
    expect(auditLines()).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(3);
  });

  it('an unwritable state directory never blocks or fails the decision, and is reported visibly', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const response = await approvalBrief(workspaceDir, 'apr-1', async () => projection(rows()));
    if (!('receipt' in response)) throw new Error('expected a brief');
    fs.rmSync(path.join(workspaceDir, '.state'), { recursive: true, force: true });
    fs.writeFileSync(path.join(workspaceDir, '.state'), 'not a directory');
    expect(() => recordBrief(workspaceDir, response.receipt, DECISION)).not.toThrow();
    expect(recordBrief(workspaceDir, response.receipt, DECISION)).toEqual({ briefAuditFailed: true });
    expect(warn).toHaveBeenCalled();
    expect(auditLines()).toEqual([]);
    // The flag survives the console response validator, so the UI can tell the
    // Owner; anything but a real `true` is dropped rather than guessed.
    const RECORD = { approvalId: 'apr-1', artifactId: 'art-1', channel: 'prompt', riskLevel: 'low', status: 'approved', requestedAt: '2026-12-18T03:00:00.000Z' };
    expect(validateApprovalRecord({ ...RECORD, briefAuditFailed: true })?.briefAuditFailed).toBe(true);
    expect(validateApprovalRecord({ ...RECORD, briefAuditFailed: 'yes' })?.briefAuditFailed).toBeUndefined();
    expect(validateApprovalRecord(RECORD)?.briefAuditFailed).toBeUndefined();
  });
});
