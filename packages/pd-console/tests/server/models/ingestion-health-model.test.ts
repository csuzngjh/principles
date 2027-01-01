/**
 * IngestionHealthModel contract (PRI-1171 ticket ⑦).
 *
 * The model executes `pd health --workspace <dir> --json` (CLI = the ONE
 * authority) and passes the `.ingestion` section through verbatim. A fixture
 * CLI entry (cliEntryOverride) emits controlled stdout/exit behavior so each
 * class is tested through the REAL subprocess boundary:
 *   - exit 0 with a report → ok (verbatim fields);
 *   - exit 1 WITH a parseable report → ok (the main report can exit 1 for
 *     OTHER degraded sections after printing the JSON — never misread);
 *   - killed/timeout → unknown (partial stdout is never a report);
 *   - empty / non-JSON / shape-invalid stdout → unknown with rc-9 fields;
 *   - entry resolution failure → unknown with the resolver's reason.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it, afterEach } from 'vitest';
import { IngestionHealthModel } from '../../../src/server/models/IngestionHealthModel.js';
import { validateIngestionHealth } from '../../../src/ui/utils/validators.js';

let tempDirs: string[] = [];

function tempDir(label: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pd-console-ingest-${label}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function validReport(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const hostRow = {
    status: 'monitored',
    hostFlag: { state: 'DISABLED', source: 'defaults' },
    ingestionFlag: { state: 'DISABLED', source: 'defaults' },
    consent: { state: 'not_present' },
    checkpoints: { total: 0, lastSuccessAt: null, checkpointOffset: null, lagBytes: null, lagUndetectable: false, incompleteTailCount: 0, lastDegradation: null, sessions: [], truncated: false },
    liveOnly: { sessions: [], truncated: false },
  };
  return {
    generatedAt: '2026-11-12T00:00:00.000Z',
    workspace: '/synthetic/workspace',
    ingestion: { codex: hostRow, workbuddy: hostRow, openclaw: { status: 'not_wired', reason: 'p3', nextAction: 'na' } },
    ...overrides,
  };
}

function writeFixtureCli(scriptBody: string): string {
  const dir = tempDir('cli');
  const entry = path.join(dir, 'fake-pd-cli.cjs');
  fs.writeFileSync(entry, scriptBody, 'utf8');
  return entry;
}

describe('IngestionHealthModel (CLI authority passthrough)', () => {
  it('passes observed audit execution metadata to the real client validator, never the legacy outcome count as effective judgments',async()=>{
    const idleAudit={readStatus:'ok',recordedOutcomes:32,effectiveJudgmentSessions:0,lastEffectiveJudgmentAt:null,budgetReservations:21,
      observedAdapterStarts:0,observedTransportAttempts:0,unknownAdapterSessions:32,unknownTransportSessions:32,completionUnconfirmed:0,legacyUnclassified:32,
      reasons:{llm_failed:15,timeout:6,no_finding:11}};
    const report=validReport({idleAudit});
    const result=await new IngestionHealthModel('/synthetic/workspace',writeFixtureCli(`process.stdout.write(JSON.stringify(${JSON.stringify(report)}));`)).collect();
    expect(result).toMatchObject({status:'ok',snapshot:{idleAudit}});
    expect(validateIngestionHealth(result)?.idleAudit).toEqual(idleAudit);
    const bad=validReport({idleAudit:{...idleAudit,observedTransportAttempts:-1}});
    const degraded=await new IngestionHealthModel('/synthetic/workspace',writeFixtureCli(`process.stdout.write(JSON.stringify(${JSON.stringify(bad)}));`)).collect();
    expect(validateIngestionHealth(degraded)?.idleAudit).toBeUndefined();
  });

  it('returns the section verbatim on exit 0', async () => {
    const report = validReport();
    const entry = writeFixtureCli(`process.stdout.write(JSON.stringify(${JSON.stringify(report)})); process.exit(0);`);
    const result = await new IngestionHealthModel('/synthetic/workspace', entry).collect();
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.snapshot.generatedAt).toBe('2026-11-12T00:00:00.000Z');
    expect(result.snapshot.ingestion.openclaw).toMatchObject({ status: 'not_wired', reason: 'p3' });
    expect(result.snapshot.ingestion.codex).toMatchObject({ status: 'monitored' });
  });

  it('accepts a parseable report on exit 1 (other sections may degrade the main report)', async () => {
    const report = validReport();
    const entry = writeFixtureCli(`process.stdout.write(JSON.stringify(${JSON.stringify(report)})); process.exit(1);`);
    const result = await new IngestionHealthModel('/synthetic/workspace', entry).collect();
    expect(result.status).toBe('ok');
  });

  it('degrades on killed/timeout subprocesses even when stdout carried bytes', async () => {
    const report = validReport();
    const entry = writeFixtureCli([
      `process.stdout.write(JSON.stringify(${JSON.stringify(report)}));`,
      'setTimeout(() => { process.exit(0); }, 5000);',
    ].join('\n'));
    const result = await new IngestionHealthModel('/synthetic/workspace', entry, { execTimeoutMs: 120 }).collect();
    expect(result.status).toBe('unknown');
    if (result.status !== 'unknown') return;
    expect(result.reason).toBe('health_collection_failed');
    expect(result.nextAction).toContain('pd health');
    expect(result.productClaim).toBe('degraded');
  });

  it('degrades on empty stdout and on non-JSON output (rc-9, never fake-healthy)', async () => {
    const empty = await new IngestionHealthModel('/synthetic/workspace', writeFixtureCli('process.exit(0);')).collect();
    expect(empty.status).toBe('unknown');
    const garbage = await new IngestionHealthModel('/synthetic/workspace', writeFixtureCli('process.stdout.write("not json"); process.exit(0);')).collect();
    expect(garbage.status).toBe('unknown');
    if (garbage.status === 'unknown') expect(garbage.reason).toBe('health_report_unparseable');
  });

  it('degrades when the report shape is invalid (missing host row / bad flag enum)', async () => {
    const missingHost = validReport();
    delete (missingHost.ingestion as Record<string, unknown>).workbuddy;
    const a = await new IngestionHealthModel('/synthetic/workspace', writeFixtureCli(`process.stdout.write(JSON.stringify(${JSON.stringify(missingHost)})); process.exit(0);`)).collect();
    expect(a.status).toBe('unknown');
    const badRow = validReport();
    (badRow.ingestion as Record<string, unknown>).codex = { status: 'monitoring' };
    const b = await new IngestionHealthModel('/synthetic/workspace', writeFixtureCli(`process.stdout.write(JSON.stringify(${JSON.stringify(badRow)})); process.exit(0);`)).collect();
    expect(b.status).toBe('unknown');
  });

  it('rejects a monitored row whose flag is an empty object (structured unknown, not client unreachable)', async () => {
    const report = validReport();
    const ingestion = report.ingestion as Record<string, unknown>;
    ingestion.codex = { ...(ingestion.codex as Record<string, unknown>), hostFlag: {} };
    const result = await new IngestionHealthModel('/synthetic/workspace', writeFixtureCli(`process.stdout.write(JSON.stringify(${JSON.stringify(report)})); process.exit(0);`)).collect();
    expect(result.status).toBe('unknown');
    if (result.status === 'unknown') expect(result.reason).toBe('health_report_unparseable');
  });

  it('preserves separately validated live recognition, but malformed new status degrades the report', async () => {
    const report = validReport();
    const ingestion = report.ingestion as Record<string, unknown>;
    ingestion.workbuddy = {
      ...(ingestion.workbuddy as Record<string, unknown>),
      ingestionFlag: { state: 'ENABLED', source: 'user_config' },
      liveKeywordFlag: { state: 'DISABLED', source: 'user_config' },
    };
    const result = await new IngestionHealthModel('/synthetic/workspace',
      writeFixtureCli(`process.stdout.write(JSON.stringify(${JSON.stringify(report)})); process.exit(0);`)).collect();
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('expected valid separate flag');
    expect(validateIngestionHealth(result)?.ingestion?.workbuddy).toMatchObject({
      ingestionFlag: { state: 'ENABLED' }, liveKeywordFlag: { state: 'DISABLED' },
    });
    ingestion.workbuddy = { ...(ingestion.workbuddy as Record<string, unknown>), liveKeywordFlag: { state: 'maybe' } };
    const malformed = await new IngestionHealthModel('/synthetic/workspace',
      writeFixtureCli(`process.stdout.write(JSON.stringify(${JSON.stringify(report)})); process.exit(0);`)).collect();
    expect(malformed).toMatchObject({ status: 'unknown', reason: 'health_report_unparseable' });
  });

  it('rejects a monitored row whose checkpoint summary is a bare object', async () => {
    const report = validReport();
    const ingestion = report.ingestion as Record<string, unknown>;
    ingestion.workbuddy = { ...(ingestion.workbuddy as Record<string, unknown>), checkpoints: {} };
    const result = await new IngestionHealthModel('/synthetic/workspace', writeFixtureCli(`process.stdout.write(JSON.stringify(${JSON.stringify(report)})); process.exit(0);`)).collect();
    expect(result.status).toBe('unknown');
  });

  it('does not duplicate the manual-run nextAction on an unparseable report', async () => {
    const garbage = await new IngestionHealthModel('/synthetic/workspace', writeFixtureCli('process.stdout.write("not json"); process.exit(0);')).collect();
    if (garbage.status !== 'unknown') throw new Error('expected unknown');
    expect(garbage.nextAction.split('Run `pd health').length - 1).toBe(1);
  });

  // PR #2563 re-review 4546270187 / 4546270811: the model must reject every
  // shape the CLIENT validator rejects, otherwise the page shows a bare
  // "unable to connect" instead of the structured unknown block.
  async function collectReport(report: Record<string, unknown>) {
    return new IngestionHealthModel('/synthetic/workspace', writeFixtureCli(`process.stdout.write(JSON.stringify(${JSON.stringify(report)})); process.exit(0);`)).collect();
  }

  it('rejects a liveOnly session element with no fields', async () => {
    const report = validReport();
    const ingestion = report.ingestion as Record<string, unknown>;
    ingestion.codex = { ...(ingestion.codex as Record<string, unknown>), liveOnly: { sessions: [{}], truncated: false } };
    expect((await collectReport(report)).status).toBe('unknown');
  });

  it('rejects a checkpoint summary missing lastSuccessAt', async () => {
    const report = validReport();
    const codex = (report.ingestion as Record<string, unknown>).codex as Record<string, unknown>;
    const checkpoints = { ...(codex.checkpoints as Record<string, unknown>) };
    delete checkpoints.lastSuccessAt;
    codex.checkpoints = checkpoints;
    expect((await collectReport(report)).status).toBe('unknown');
  });

  it('rejects a checkpoint summary whose session element is malformed', async () => {
    const report = validReport();
    const codex = (report.ingestion as Record<string, unknown>).codex as Record<string, unknown>;
    codex.checkpoints = { ...(codex.checkpoints as Record<string, unknown>), sessions: [{ rolloutIdentity: 'x' }] };
    expect((await collectReport(report)).status).toBe('unknown');
  });

  it('rejects a not_wired row missing reason OR nextAction (both fields are required)', async () => {
    for (const omitted of ['reason', 'nextAction'] as const) {
      const report = validReport();
      const row: Record<string, unknown> = { status: 'not_wired', reason: 'p3', nextAction: 'na' };
      delete row[omitted];
      (report.ingestion as Record<string, unknown>).openclaw = row;
      expect((await collectReport(report)).status).toBe('unknown');
    }
  });

  it('a report accepted by the model is ALSO accepted by the client validator', async () => {
    const result = await collectReport(validReport());
    expect(result.status).toBe('ok');
    // Cross-layer contract: no shape may be "ok" server-side but rejected by
    // the browser whitelist (the page would render "unable to connect").
    expect(validateIngestionHealth(result)).not.toBeNull();
  });
});
