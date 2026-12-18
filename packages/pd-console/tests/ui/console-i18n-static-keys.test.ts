/**
 * D-02: a literal i18n key that exists in code but not in the locale files
 * reaches the Owner as a raw key (i18next echoes it). The scan itself lives in
 * scripts/check-console-i18n.mjs so CI and this test share one implementation.
 * It reads every `t(...)` first argument in src/ui, including keys chosen by a
 * ternary (FocusPage's approve-queue badge); template/`+` keys are listed as
 * dynamic and skipped.
 */
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import en from '../../src/ui/i18n/en.json';
import zhCN from '../../src/ui/i18n/zh-CN.json';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * Known-missing keys reported to the Owner but intentionally not given copy yet.
 * Empty today: the scan found no other missing key.
 * TODO: add `key: 'where it is used'` here only with an Owner-approved reason.
 */
const KNOWN_MISSING = new Map<string, string>();

interface ScanReport {
  ok: boolean;
  errors: { type: string; key: string; file?: string; message: string }[];
  dynamicKeys: { file: string; expression: string }[];
}

function runScan(): ScanReport {
  const result = spawnSync(process.execPath, [join(ROOT, 'scripts', 'check-console-i18n.mjs'), '--json'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  if (result.error) throw result.error;
  return JSON.parse(result.stdout) as ScanReport;
}

function flattenKeys(value: unknown, prefix = '', out = new Set<string>()): Set<string> {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    for (const [key, child] of Object.entries(value)) flattenKeys(child, prefix === '' ? key : `${prefix}.${key}`, out);
  } else {
    out.add(prefix);
  }
  return out;
}

describe('console i18n static keys (D-02)', () => {
  const report = runScan();

  it('every literal t() key in src/ui exists in zh-CN and en', () => {
    const unexpected = report.errors.filter((error) => error.type === 'missing-key' && !KNOWN_MISSING.has(error.key));
    expect(unexpected.map((error) => `${error.key} (${error.file ?? '?'}) ${error.message}`)).toEqual([]);
  });

  it('keeps the zh-CN and en key sets identical', () => {
    const zh = flattenKeys(zhCN);
    const english = flattenKeys(en);
    expect([...zh].filter((key) => !english.has(key))).toEqual([]);
    expect([...english].filter((key) => !zh.has(key))).toEqual([]);
  });

  it('defines the rotation-model-dependent badge copy that FocusPage references', () => {
    const key = 'pages.focus.approveQueueBadgeRotationModelDependent';
    expect(flattenKeys(zhCN).has(key)).toBe(true);
    expect(flattenKeys(en).has(key)).toBe(true);
    const zhText = (zhCN as unknown as { pages: { focus: Record<string, string> } }).pages.focus.approveQueueBadgeRotationModelDependent;
    expect(zhText).toContain('您');
    expect(zhText).not.toContain('会拦截');
  });

  it('reports dynamic keys instead of failing on them', () => {
    expect(Array.isArray(report.dynamicKeys)).toBe(true);
    expect(report.dynamicKeys.length).toBeGreaterThan(0);
  });
});
