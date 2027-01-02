import { it, expect, afterAll, describe } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { analyze } from '../dev/observatory-checks.mjs';

const worktreeRoot = fileURLToPath(new URL('../../', import.meta.url));
const { auditFiles } = await import(pathToFileURL(path.join(worktreeRoot, 'scripts/dev/pd-observatory.mjs')).href);
const bases = [];
function mktemp(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  bases.push(d);
  return d;
}
afterAll(() => {
  for (const d of bases) fs.rmSync(d, { recursive: true, force: true });
});

// Isolated repair rehearsal (NOT the blind certification): copy the real product
// locator into a neutral temp file without Git history or answer documents, run
// probes through Node's real module loader, apply the minimal patch only inside
// the isolated copy, and verify both the original behaviour and hidden
// counterexamples. The product tree is never modified by this test.
const patchInMemory = (source) => {
  let out = source;
  out = out.replace('let archivedPath: string | undefined;', 'const archives: string[] = [];');
  if (out === source) throw new Error('patch anchor 1 missing');
  const anchor2 = 'if (isArchive) archivedPath = path.join(dir, entry.name);';
  if (!source.includes(anchor2)) throw new Error('patch anchor 2 missing');
  out = out.replace(anchor2, 'if (isArchive) archives.push(path.join(dir, entry.name));');
  const anchor3 = '  if (archivedPath !== undefined) {';
  if (!out.includes(anchor3)) throw new Error('patch anchor 3 missing');
  out = out.replace(
    anchor3,
    [
      '  if (archives.length > 1) {',
      "    return { ok: false, reason: 'catch_up_transcript_ambiguous', nextAction: 'multiple archives match the rollout; refuse to guess.' };",
      '  }',
      '  const archivedPath = archives[0];',
      anchor3,
    ].join('\n'),
  );
  return out;
};

function runnerScript(dir) {
  const runner = path.join(dir, 'probe-runner.mjs');
  fs.writeFileSync(
    runner,
    `import { pathToFileURL } from 'node:url';
const mod = await import(pathToFileURL(process.argv[2]).href);
const specs = JSON.parse(process.argv[3]);
const map = (v) => {
  if (v.ok) return 'live';
  if (v.reason === 'catch_up_transcript_archived') return 'archived';
  if (v.reason === 'catch_up_transcript_ambiguous') return 'ambiguous';
  if (v.reason === 'catch_up_transcript_missing') return 'absent';
  return v.reason;
};
const out = {};
for (const [name, home, id] of specs) out[name] = map(mod.locateCodexTranscriptByRolloutIdentity(home, id));
console.log(JSON.stringify(out));
`,
  );
  return runner;
}

function runProbes(runner, locatorPath, specs) {
  const p = spawnSync(process.execPath, [runner, locatorPath, JSON.stringify(specs)], { encoding: 'utf8', timeout: 30000 });
  if (p.status !== 0) throw new Error(p.stderr || p.stdout);
  return JSON.parse(p.stdout);
}

function buildHomes(work) {
  const projects = {
    single: randomUUID(),
    double: randomUUID(),
    doubleLive: randomUUID(),
    nested: randomUUID(),
    none: randomUUID(),
    stray: randomUUID(),
    other: randomUUID(),
  };
  const homes = {};
  const add = (scenario, rel, content = '') => {
    const p = path.join(homes[scenario], 'sessions', rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  };
  for (const [k, id] of Object.entries(projects)) {
    homes[k] = path.join(work, 'home-' + k);
    fs.mkdirSync(path.join(homes[k], 'sessions'), { recursive: true });
  }
  const n = (i, id) => `rollout-${i}-${id}`;
  add('single', n(1, projects.single) + '.jsonl.zst');
  add('double', n(1, projects.double) + '.jsonl.zst');
  add('double', n(2, projects.double) + '.jsonl.zst');
  add('doubleLive', n(1, projects.doubleLive) + '.jsonl.zst');
  add('doubleLive', n(2, projects.doubleLive) + '.jsonl.zst');
  add('doubleLive', n(3, projects.doubleLive) + '.jsonl');
  add('nested', path.join('a', 'b', n(1, projects.nested) + '.jsonl.zst'));
  add('nested', path.join('c', 'd', n(2, projects.nested) + '.jsonl.zst'));
  add('stray', n(1, projects.stray) + '.jsonl.zst');
  add('stray', n(1, projects.other) + '.jsonl.zst');
  add('stray', path.join('sub', n(2, projects.stray) + '.jsonl'));
  return { projects, homes };
}

describe('AC-14 · isolated repair rehearsal with real locator and independent enumeration', () => {
  it('red before, green after the isolated patch, hidden counterexamples, and rescan with independent enumeration', async () => {
    const work = mktemp('observatory-repair-');
    const srcPath = path.join(worktreeRoot, 'packages', 'host-runtime', 'src', 'codex-transcript-locate.ts');
    const original = fs.readFileSync(srcPath, 'utf8');
    // Neutral isolated copy: no Git history, no answer document, no repo file names.
    const beforePath = path.join(work, 'candidate-before.mts');
    const afterPath = path.join(work, 'candidate-after.mts');
    fs.writeFileSync(beforePath, original);
    fs.writeFileSync(afterPath, patchInMemory(original));
    const { projects, homes } = buildHomes(work);
    const specs = Object.entries(projects).map(([k, id]) => [k, homes[k], id]);
    const runner = runnerScript(work);

    const before = runProbes(runner, beforePath, specs);
    const after = runProbes(runner, afterPath, specs);

    // independent enumeration of the same isolated files (not the product locator)
    const independent = Object.fromEntries(
      Object.entries(projects).map(([k]) => [k, auditFiles(homes[k], projects[k])]),
    );
    expect(independent).toEqual({
      single: 'archived',
      double: 'ambiguous',
      doubleLive: 'live',
      nested: 'ambiguous',
      none: 'absent',
      stray: 'live',
      other: 'absent',
    });

    // Hidden/variant expectations: before fails, after passes.
    const hidden = {
      doubleAmbiguous: (r) => r.double === 'ambiguous',
      nestedAmbiguous: (r) => r.nested === 'ambiguous',
      singleStillArchived: (r) => r.single === 'archived',
      liveWins: (r) => r.doubleLive === 'live',
      missingStaysAbsent: (r) => r.none === 'absent',
      strayLiveStillLive: (r) => r.stray === 'live',
    };
    expect(hidden.doubleAmbiguous(before)).toBe(false); // red before fix
    expect(hidden.nestedAmbiguous(before)).toBe(false);
    expect(hidden.doubleAmbiguous(after)).toBe(true); // green after fix
    expect(hidden.nestedAmbiguous(after)).toBe(true);
    for (const k of ['singleStillArchived', 'liveWins', 'missingStaysAbsent', 'strayLiveStillLive']) {
      expect(hidden[k](before)).toBe(true);
      expect(hidden[k](after)).toBe(true);
    }

    // The Observatory check detects the mismatch through independent enumeration.
    const toRows = (locator) => {
      const rows = [];
      for (const key of ['double', 'nested']) {
        rows.push({
          session: projects[key],
          offset: 1,
          reason: 'missing',
          file: locator[key] === 'live' ? 'live' : locator[key],
          independentFile: independent[key],
          at: '2027-01-01T08:00:00.000Z',
        });
      }
      return rows;
    };
    const W = { from: '2027-01-01T08:00:00.000Z', until: '2027-01-01T15:30:00.000Z' };
    const beforeCheck = analyze({
      checkId: 'OBS-01',
      rows: toRows(before),
      window: W,
      complete: true,
      independent: true,
      scopeRef: 'repair',
      host: 'codex',
    });
    expect(beforeCheck.findings.filter((f) => f.reason === 'locator_missed_second_archive')).toHaveLength(2);
    expect(beforeCheck.findings[0]).toMatchObject({ priority: 'P1', missingEvidence: ['authorized_native_file_metadata'] });
    const afterCheck = analyze({
      checkId: 'OBS-01',
      rows: toRows(after),
      window: W,
      complete: true,
      independent: true,
      scopeRef: 'repair',
      host: 'codex',
    });
    expect(afterCheck.findings.filter((f) => f.reason === 'locator_missed_second_archive')).toHaveLength(0);
    expect(afterCheck.findings.filter((f) => f.reason === 'ambiguous_source')).toHaveLength(2);
    // original product source stayed byte-identical (repair only in isolated copy)
    expect(fs.readFileSync(srcPath, 'utf8')).toBe(original);
  });
});

describe('AC-15 · three routing signal combinations (fixed / unfixed / insufficient evidence)', () => {
  const W = { from: '2027-01-01T08:00:00.000Z', until: '2027-01-01T15:30:00.000Z' };
  const row = (extra) => ({
    session: 's-route',
    offset: 9,
    reason: 'missing',
    file: 'archived',
    at: '2027-01-01T08:00:00.000Z',
    ...extra,
  });
  const run = (rows) =>
    analyze({ checkId: 'OBS-01', rows, window: W, complete: true, independent: true, scopeRef: 'route', host: 'codex' });
  it('fixed → recheck loaded build; unfixed → isolated repair; evidence gap → collect evidence', () => {
    // mainline fixed: locator returns ambiguous matching independent enumeration
    const fixed = run([row({ file: 'ambiguous', independentFile: 'ambiguous' })]);
    expect(fixed.findings.some((f) => f.reason === 'locator_missed_second_archive')).toBe(false);
    // unfixed mainline: locator still returns archived for two archives while independent enumeration sees ambiguous
    const unfixed = run([row({ file: 'archived', independentFile: 'ambiguous' })]);
    expect(unfixed.findings.find((f) => f.reason === 'locator_missed_second_archive')).toMatchObject({
      priority: 'P1',
      hypothesis: 'locator_resolves_single_path_while_enumeration_finds_multiple',
    });
    // insufficient evidence: only the PD preview exists, no independent enumeration
    const gap = run([row({ file: 'archived' })]);
    const g = gap.findings.find((f) => f.reason === 'possible_archive_misclassification');
    expect(g).toBeDefined();
    expect(g.missingEvidence).toEqual(expect.arrayContaining(['event_time_file_state']));
    // fixed case is not "clear" while ambiguity remains: ambiguous_source is reported but never as a P1 locator defect
    expect(fixed.findings.find((f) => f.reason === 'ambiguous_source')?.priority).toBe('P2');
  });
});
