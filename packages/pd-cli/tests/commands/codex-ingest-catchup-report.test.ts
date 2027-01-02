/**
 * PRI-1377 — `pd codex ingest catch-up` report contract, through the real
 * Commander registration (cli-7) and the real handler:
 *
 * - an unresolved lineage conflict is reported with the exact kept row and a
 *   ready-to-run quarantine command (cli-6), exit code 1;
 * - a rollout Codex archived is reported on the success path and is not a
 *   degradation (rc-9), exit code 0;
 * - neither field appears when there is nothing to report (cli-1: exactly one
 *   parseable JSON object, no ceremonial keys).
 *
 * The adapter pass is stubbed at the package boundary so the report shape is
 * asserted independently of transcript files.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Command } from 'commander';
import { getDefaultPdConfig } from '@principles/core/runtime';
import { catchUpCodexIngestion, type CodexCatchUpResult } from '@principles/codex-adapter';

vi.mock('@principles/codex-adapter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@principles/codex-adapter')>();
  return { ...actual, catchUpCodexIngestion: vi.fn() };
});

const ROLLOUT = 'bbbb0000-0000-4000-8000-000000000003';
const LOGICAL_KEY = `codex|${ROLLOUT}|01a2c4de-9c0c-7c42-b55d-9a1ecad993c8|user`;

/** Mirrors the `pd codex ingest catch-up` registration in src/program.ts. */
function buildProgram(): Command {
  const program = new Command();
  program.command('codex').command('ingest')
    .command('catch-up')
    .option('-w, --workspace <path>', 'Workspace directory')
    .option('--max-rollouts <n>', 'Maximum rollouts to catch up per pass (1-32, default 8)')
    .option('--json', 'Output raw JSON')
    .action(async (options: { workspace?: string; json?: boolean; maxRollouts?: string }) => {
      const { handleCodexIngestCatchUp } = await import('../../src/commands/codex-ingest-catchup.js');
      await handleCodexIngestCatchUp(options);
    });
  return program;
}

function pass(overrides: Partial<Extract<CodexCatchUpResult, { status: 'ok' | 'degraded' }>>): CodexCatchUpResult {
  return { status: 'ok', rollouts: [], remainingLagRollouts: [], unexaminedRollouts: [], ...overrides };
}

describe('pd codex ingest catch-up report (PRI-1377)', () => {
  let workspaceDir: string;
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-cli-catchup-report-'));
    fs.mkdirSync(path.join(workspaceDir, '.pd'), { recursive: true });
    fs.mkdirSync(path.join(workspaceDir, '.state'), { recursive: true });
    const config = getDefaultPdConfig();
    config.features['host.codex'].enabled = true;
    fs.writeFileSync(path.join(workspaceDir, '.pd', 'config.yaml'), JSON.stringify(config));
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    process.exitCode = 0;
  });

  afterEach(() => {
    logSpy.mockRestore();
    vi.mocked(catchUpCodexIngestion).mockReset();
    process.exitCode = 0;
    fs.rmSync(workspaceDir, { recursive: true, force: true });
  });

  it('--json names the kept record of an unresolved conflict and the command that resolves it; exit 1', async () => {
    vi.mocked(catchUpCodexIngestion).mockResolvedValue(pass({
      status: 'degraded',
      remainingLagRollouts: [ROLLOUT],
      rollouts: [{
        rolloutIdentity: ROLLOUT,
        admissionDegradations: [],
        outcome: {
          status: 'degraded', reason: 'logical_key_content_conflict', warnings: [], nextAction: 'store pointer',
          conflict: { logicalKey: LOGICAL_KEY, existingRecordId: 1508, ordinal: 5229, recordByteStart: 16355812 },
        },
      }],
    }));
    await buildProgram().parseAsync(['node', 'pd', 'codex', 'ingest', 'catch-up', '--json', '--workspace', workspaceDir]);

    expect(logSpy).toHaveBeenCalledTimes(1);
    const report = JSON.parse(logSpy.mock.calls[0]?.[0] as string) as Record<string, unknown>;
    expect(report.status).toBe('degraded');
    expect(report.conflicts).toEqual([{ rolloutIdentity: ROLLOUT, recordId: 1508, logicalKey: LOGICAL_KEY, ordinal: 5229, recordByteStart: 16355812 }]);
    expect(report.degradations).toEqual([`${ROLLOUT}:logical_key_content_conflict`]);
    expect(String(report.nextAction)).toContain(`--rollout ${ROLLOUT} --record 1508`);
    expect(JSON.stringify(report)).not.toContain('store pointer');
    expect(process.exitCode).toBe(1);
  });

  it('reports successful from-zero work separately from routine resume and archived scans in JSON and text', async () => {
    const successful = { status:'ok' as const, inserted:2, enriched:0, duplicates:0, warnings:['transcript_initial_ingest'],
      lagBytes:0, admissionCandidates:[], rolloutIdentity:ROLLOUT };
    const initial = pass({ rollouts:[
      { rolloutIdentity:ROLLOUT, initial:true, outcome:successful, admissionDegradations:[] },
      { rolloutIdentity:'bbbb0000-0000-4000-8000-000000000004', initial:true,
        outcome:{...successful, warnings:['transcript_archived'], inserted:0}, admissionDegradations:[] },
      { rolloutIdentity:'bbbb0000-0000-4000-8000-000000000005', outcome:{...successful, warnings:[], inserted:0}, admissionDegradations:[] },
    ] });
    vi.mocked(catchUpCodexIngestion).mockResolvedValue(initial);
    await buildProgram().parseAsync(['node','pd','codex','ingest','catch-up','--json','--workspace',workspaceDir]);
    expect(JSON.parse(String(logSpy.mock.calls[0]?.[0]))).toMatchObject({status:'ok',initialIngests:1,degradations:[]});
    expect(process.exitCode).toBe(0);
    logSpy.mockClear();
    await buildProgram().parseAsync(['node','pd','codex','ingest','catch-up','--workspace',workspaceDir]);
    expect(String(logSpy.mock.calls[0]?.[0])).toContain('initial ingests:    1');
    logSpy.mockClear();
    vi.mocked(catchUpCodexIngestion).mockResolvedValue(pass({rollouts:[
      {rolloutIdentity:ROLLOUT,outcome:{...successful, warnings:[], inserted:0},admissionDegradations:[]},
    ]}));
    await buildProgram().parseAsync(['node','pd','codex','ingest','catch-up','--json','--workspace',workspaceDir]);
    expect(JSON.parse(String(logSpy.mock.calls[0]?.[0]))).toMatchObject({status:'ok',initialIngests:0,degradations:[]});
  });

  it('--json reports an archived rollout on the success path without degrading; exit 0', async () => {
    vi.mocked(catchUpCodexIngestion).mockResolvedValue(pass({
      archivedRollouts: [ROLLOUT],
      rollouts: [{
        rolloutIdentity: ROLLOUT,
        admissionDegradations: [],
        outcome: { status: 'ok', inserted: 0, enriched: 0, duplicates: 0, warnings: ['transcript_archived'], lagBytes: 0, admissionCandidates: [], rolloutIdentity: ROLLOUT },
      }],
    }));
    await buildProgram().parseAsync(['node', 'pd', 'codex', 'ingest', 'catch-up', '--json', '--workspace', workspaceDir]);

    expect(logSpy).toHaveBeenCalledTimes(1);
    const report = JSON.parse(logSpy.mock.calls[0]?.[0] as string) as Record<string, unknown>;
    expect(report.status).toBe('ok');
    expect(report.archivedRollouts).toEqual([ROLLOUT]);
    expect(report.degradations).toEqual([]);
    expect(report.remainingLagRollouts).toEqual([]);
    expect(report).not.toHaveProperty('conflicts');
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('--json adds neither field when there is nothing to report', async () => {
    vi.mocked(catchUpCodexIngestion).mockResolvedValue(pass({}));
    await buildProgram().parseAsync(['node', 'pd', 'codex', 'ingest', 'catch-up', '--json', '--workspace', workspaceDir]);

    const report = JSON.parse(logSpy.mock.calls[0]?.[0] as string) as Record<string, unknown>;
    expect(report.status).toBe('ok');
    expect(report).not.toHaveProperty('conflicts');
    expect(report).not.toHaveProperty('archivedRollouts');
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('the human-readable report shows the conflict row and the archived count', async () => {
    vi.mocked(catchUpCodexIngestion).mockResolvedValue(pass({
      status: 'degraded',
      archivedRollouts: ['aaaa0000-0000-4000-8000-000000000001'],
      rollouts: [{
        rolloutIdentity: ROLLOUT,
        admissionDegradations: [],
        outcome: {
          status: 'degraded', reason: 'logical_key_content_conflict', warnings: [], nextAction: 'store pointer',
          conflict: { logicalKey: LOGICAL_KEY, existingRecordId: 1508, ordinal: 5229, recordByteStart: 16355812 },
        },
      }],
    }));
    await buildProgram().parseAsync(['node', 'pd', 'codex', 'ingest', 'catch-up', '--workspace', workspaceDir]);

    const text = String(logSpy.mock.calls[0]?.[0]);
    expect(text).toContain(`conflict: ${ROLLOUT} keeps record 1508 (transcript record 5229 at byte 16355812)`);
    expect(text).toContain('archived by Codex: 1');
    expect(text).toContain('--rollout bbbb0000-0000-4000-8000-000000000003 --record 1508');
    expect(process.exitCode).toBe(1);
  });
});
