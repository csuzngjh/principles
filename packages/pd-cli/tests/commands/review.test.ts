import { describe, expect, it, vi } from 'vitest';
import type { ApprovalRecord, PIArtifactRecord } from '@principles/core/runtime';
import { buildPdProgram } from '../../src/program.js';
import { handleReview, type ReviewIO } from '../../src/commands/review.js';

function createFakeIO(answers: string[], isTTY = true): ReviewIO & {
  lines: string[];
  errors: string[];
  closed: boolean;
} {
  let idx = 0;
  const lines: string[] = [];
  const errors: string[] = [];
  const io = {
    isTTY,
    lines,
    errors,
    closed: false,
    async ask(): Promise<string> {
      const next = answers[idx];
      idx += 1;
      return next ?? 'q';
    },
    write(line: string): void {
      lines.push(line);
    },
    writeError(line: string): void {
      errors.push(line);
    },
    close(): void {
      io.closed = true;
    },
  };
  return io;
}

function makeApproval(overrides: Partial<ApprovalRecord> = {}): ApprovalRecord {
  return {
    approvalId: 'appr-001',
    artifactId: 'art-001',
    channel: 'prompt',
    riskLevel: 'low',
    status: 'pending',
    requestedAt: '2026-12-21T00:00:00.000Z',
    summary: 'Always run tests before declaring a fix complete.',
    triggerReason: 'Repeated skipped verification in recent sessions.',
    effectDescription: 'Adds a concise reminder to active guidance.',
    ...overrides,
  };
}

function makeArtifact(overrides: Partial<PIArtifactRecord> = {}): PIArtifactRecord {
  return {
    artifactId: 'art-001',
    artifactKind: 'prompt_rule',
    sourceTaskId: 'task-001',
    sourcePrincipleId: 'prin-001',
    lineageArtifactIds: [],
    validationStatus: 'passed',
    contentJson: JSON.stringify({ statement: 'Always run tests before declaring a fix complete.' }),
    createdAt: '2026-12-21T00:00:00.000Z',
    updatedAt: '2026-12-21T00:00:00.000Z',
    ...overrides,
  } as PIArtifactRecord;
}

describe('pd review command', () => {
  it('registers top-level review command with expected options on buildPdProgram()', () => {
    const program = buildPdProgram();
    const reviewCmd = program.commands.find((c) => c.name() === 'review');
    expect(reviewCmd).toBeDefined();
    const flags = (reviewCmd?.options ?? []).map((o) => o.long);
    expect(flags).toContain('--workspace');
    expect(flags).toContain('--list');
    expect(flags).toContain('--channel');
    expect(flags).toContain('--decided-by');
    expect(flags).toContain('--json');
  });

  it('rejects an unknown --channel with structured JSON and non-zero exitCode', async () => {
    const io = createFakeIO([], true);
    const prev = process.exitCode;
    process.exitCode = undefined;
    try {
      const summary = await handleReview({ workspace: '/tmp/ws', channel: 'bogus', json: true }, { io });
      expect(summary).toBeNull();
      expect(process.exitCode).toBe(1);
      const parsed = JSON.parse(io.lines.join('\n')) as { ok: boolean; reason: string };
      expect(parsed.ok).toBe(false);
      expect(parsed.reason).toBe('invalid_channel');
      expect(io.closed).toBe(true);
    } finally {
      process.exitCode = prev;
    }
  });

  it('outputs pending approvals as JSON in --json mode without prompting', async () => {
    const io = createFakeIO([], true);
    const items = [makeApproval()];
    const summary = await handleReview(
      { workspace: '/tmp/ws', json: true },
      {
        io,
        loadPending: async () => ({
          items,
          getArtifact: async () => makeArtifact(),
          reject: vi.fn(async () => ({ ok: true })),
          close: vi.fn(async () => {}),
        }),
      },
    );

    expect(summary).toMatchObject({ mode: 'json', totalPending: 1, remaining: 1 });
    const parsed = JSON.parse(io.lines.join('\n')) as { ok: boolean; pendingCount: number; items: Array<{ approvalId: string }> };
    expect(parsed.ok).toBe(true);
    expect(parsed.pendingCount).toBe(1);
    expect(parsed.items[0]?.approvalId).toBe('appr-001');
  });

  it('falls back to non-interactive listing when stdin is not a TTY', async () => {
    const io = createFakeIO([], false);
    const summary = await handleReview(
      { workspace: '/tmp/ws' },
      {
        io,
        loadPending: async () => ({
          items: [makeApproval()],
          getArtifact: async () => makeArtifact(),
          reject: vi.fn(async () => ({ ok: true })),
          close: vi.fn(async () => {}),
        }),
      },
    );

    expect(summary).toMatchObject({ mode: 'list', totalPending: 1, remaining: 1 });
    expect(io.lines.join('\n')).toContain('appr-001');
    expect(io.lines.join('\n')).toContain('pd console open');
  });

  it('supports interactive details, approve, reject with custom reason, skip, and quit', async () => {
    const io = createFakeIO(['d', 'a', 'r', 'Too broad for this repo', 's', 'q'], true);
    const approveApproval = vi.fn(async () => ({ ok: true }));
    const reject = vi.fn(async () => ({ ok: true }));
    const close = vi.fn(async () => {});

    const items = [
      makeApproval({ approvalId: 'appr-1', artifactId: 'art-1' }),
      makeApproval({ approvalId: 'appr-2', artifactId: 'art-2', channel: 'code_tool_hook', riskLevel: 'high' }),
      makeApproval({ approvalId: 'appr-3', artifactId: 'art-3' }),
      makeApproval({ approvalId: 'appr-4', artifactId: 'art-4' }),
    ];

    const summary = await handleReview(
      { workspace: '/tmp/ws', decidedBy: 'alice' },
      {
        io,
        approveApproval,
        loadPending: async () => ({
          items,
          getArtifact: async (id) => makeArtifact({ artifactId: id }),
          reject,
          close,
        }),
      },
    );

    expect(approveApproval).toHaveBeenCalledTimes(1);
    expect(approveApproval).toHaveBeenCalledWith({
      approvalId: 'appr-1',
      workspaceDir: '/tmp/ws',
      decidedBy: 'alice',
    });
    expect(reject).toHaveBeenCalledTimes(1);
    expect(reject).toHaveBeenCalledWith('appr-2', 'alice', 'Too broad for this repo');
    expect(close).toHaveBeenCalledTimes(1);
    expect(io.closed).toBe(true);
    expect(summary).toMatchObject({
      mode: 'interactive',
      totalPending: 4,
      approved: 1,
      rejected: 1,
      skipped: 1,
      failed: 0,
      remaining: 2,
    });
    expect(io.lines.join('\n')).toContain('Artifact ID: art-1');
    expect(io.lines.join('\n')).toContain('1 approved, 1 rejected, 1 skipped (2 remaining)');
  });
});
