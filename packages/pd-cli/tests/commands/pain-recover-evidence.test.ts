/**
 * `pd pain recover-evidence` — real registration + parser wiring, and the
 * operator output contract.
 *
 * cli-1: `--json` stdout is exactly one machine-readable JSON document.
 * cli-4: the command is a zero-mutation preview unless `--confirm` is given.
 * rc-9 / EP-03: a run that only inserted Owner turns the capture never even
 * skeletoned must say so — before 2026-12-14 those turns were counted by the
 * backfill and dropped from every operator-facing number, so a real recovery
 * read as "nothing happened".
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockRunPainEvidenceRecovery, mockResolveWorkspaceDir } = vi.hoisted(() => ({
  mockRunPainEvidenceRecovery: vi.fn(),
  mockResolveWorkspaceDir: vi.fn(),
}));

vi.mock('@principles/host-runtime', () => ({
  runPainEvidenceRecovery: mockRunPainEvidenceRecovery,
}));

vi.mock('../../src/resolve-workspace.js', () => ({
  resolveWorkspaceDir: mockResolveWorkspaceDir,
}));

import { Command } from 'commander';
import { registerPainRecoverEvidenceCommand } from '../../src/commands/pain-recover-evidence.js';

function createTestProgram(): Command {
  const program = new Command();
  program.exitOverride();
  registerPainRecoverEvidenceCommand(program.command('pain'));
  return program;
}

function captureStdout(): { output: () => string; stop: () => void } {
  const chunks: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  (process.stdout as { write: typeof process.stdout.write }).write = ((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  }) as typeof process.stdout.write;
  return {
    output: () => chunks.join(''),
    stop: () => { (process.stdout as { write: typeof process.stdout.write }).write = original; },
  };
}

const RECOVERED = {
  status: 'recovered',
  sessionId: 'sess-1',
  userTurnsFilled: 0,
  userTurnsInserted: 2,
  assistantTurnsInserted: 1,
  auditEntries: 3,
  reopened: true,
  alreadyRecovered: false,
  painSessionReanchor: { status: 'already_anchored' },
};

describe('pd pain recover-evidence', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveWorkspaceDir.mockImplementation((workspaceDir?: string) => workspaceDir ?? 'D:\\default\\workspace');
  });

  it('--confirm --json: exactly one JSON document that reports the uncaptured Owner turns among the mutations', async () => {
    mockRunPainEvidenceRecovery.mockResolvedValueOnce(RECOVERED);
    const stdout = captureStdout();
    try {
      await createTestProgram().parseAsync(['node', 'pd', 'pain', 'recover-evidence', '-p', 'pain-1', '-w', 'D:\\ws', '--confirm', '--json']);
    } finally {
      stdout.stop();
    }
    expect(mockRunPainEvidenceRecovery).toHaveBeenCalledWith({ workspaceDir: 'D:\\ws', painId: 'pain-1', mode: 'execute' });
    const lines = stdout.output().trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({
      status: 'recovered',
      painId: 'pain-1',
      mutations: { userTurnsFilled: 0, userTurnsInserted: 2, assistantTurnsInserted: 1, auditEntries: 3 },
      reopened: true,
      alreadyRecovered: false,
    });
  });

  it('human output names the uncaptured Owner turns instead of reporting only filled skeletons', async () => {
    mockRunPainEvidenceRecovery.mockResolvedValueOnce(RECOVERED);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    let humanOutput = '';
    try {
      await createTestProgram().parseAsync(['node', 'pd', 'pain', 'recover-evidence', '-p', 'pain-1', '-w', 'D:\\ws', '--confirm']);
      // read before restoring: mockRestore also clears the recorded calls
      humanOutput = log.mock.calls.map((args) => args.join(' ')).join('\n');
    } finally {
      log.mockRestore();
    }
    expect(humanOutput).toContain('Recovered 0 skeleton user turn(s) + 2 previously uncaptured user turn(s) + 1 assistant turn(s)');
  });

  it('is a zero-mutation preview by default: no --confirm means mode preview and a dry_run document', async () => {
    mockRunPainEvidenceRecovery.mockResolvedValueOnce({
      status: 'preview', sessionId: 'sess-1', recoverableUserTurns: 3, recoverableAssistantTurns: 7,
      skippedRows: 0, truncated: false, transcriptDb: 'D:\\ws\\transcript.db',
      painSessionReanchor: { status: 'already_anchored' },
    });
    const stdout = captureStdout();
    try {
      await createTestProgram().parseAsync(['node', 'pd', 'pain', 'recover-evidence', '-p', 'pain-1', '-w', 'D:\\ws', '--json']);
    } finally {
      stdout.stop();
    }
    expect(mockRunPainEvidenceRecovery).toHaveBeenCalledTimes(1);
    expect(mockRunPainEvidenceRecovery).toHaveBeenCalledWith({ workspaceDir: 'D:\\ws', painId: 'pain-1', mode: 'preview' });
    const lines = stdout.output().trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({ status: 'dry_run', recoverableUserTurns: 3, recoverableAssistantTurns: 7 });
  });

  // Review finding (PR #3065): recovery no longer writes evidence behind a
  // running diagnosis. The operator must see that nothing happened and why.
  it('--confirm while the diagnosis is running: one deferred JSON document, exit 1, nothing claimed recovered', async () => {
    mockRunPainEvidenceRecovery.mockResolvedValueOnce({
      status: 'deferred', reason: 'diagnosis_in_flight', sessionId: 'sess-1', leased: ['diagnosis_pain-1'],
      message: 'Nothing was mutated: the diagnosis of pain pain-1 is running right now.', nextAction: 'The worker patrol retries by itself next cycle.',
    });
    const stdout = captureStdout();
    let exitCode = 0;
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      exitCode = code ?? 0;
      return undefined as never;
    }) as typeof process.exit);
    try {
      await createTestProgram().parseAsync(['node', 'pd', 'pain', 'recover-evidence', '-p', 'pain-1', '-w', 'D:\\ws', '--confirm', '--json']);
    } finally {
      stdout.stop();
      exitSpy.mockRestore();
    }
    const lines = stdout.output().trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({
      status: 'deferred', painId: 'pain-1', reason: 'diagnosis_in_flight', leased: ['diagnosis_pain-1'],
    });
    expect(exitCode).toBe(1);
  });

  // Review finding (PR #3065, second pass): a diagnosis that leased the family
  // between the runner's in-flight check and its hand-off leaves recovered
  // evidence in the store. The operator is told that a durable reopen request
  // is recorded and the patrol fulfills it — not told to come back and re-run.
  it('--confirm losing the race for the family: one partial JSON document that reports the durable reopen request, exit 1', async () => {
    mockRunPainEvidenceRecovery.mockResolvedValueOnce({
      status: 'partial_lease_conflict', sessionId: 'sess-1', leased: ['diagnosis_pain-1'], reopenPending: true,
    });
    const stdout = captureStdout();
    let exitCode = 0;
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      exitCode = code ?? 0;
      return undefined as never;
    }) as typeof process.exit);
    try {
      await createTestProgram().parseAsync(['node', 'pd', 'pain', 'recover-evidence', '-p', 'pain-1', '-w', 'D:\\ws', '--confirm', '--json']);
    } finally {
      stdout.stop();
      exitSpy.mockRestore();
    }
    const lines = stdout.output().trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({
      status: 'partial',
      painId: 'pain-1',
      reason: 'recovery_lease_conflict',
      reopenPending: true,
      nextAction: expect.stringContaining('durable reopen request'),
    });
    expect(exitCode).toBe(1);
  });
});
