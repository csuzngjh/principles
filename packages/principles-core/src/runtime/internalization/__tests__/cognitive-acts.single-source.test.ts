/**
 * Single-source gate (Requirement 2.4): cognitive-act titles may only appear in
 * the Act_Registry. Any copy of a title in another production source fails here.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { COGNITIVE_ACTS } from '../rule-policy/cognitive-acts.js';

const REPO_ROOT = path.resolve(__dirname, '../../../../../..');
const PACKAGES = [
  'principles-core',
  'host-runtime',
  'pd-cli',
  'pd-console',
  'openclaw-plugin',
  'codex-adapter',
  'workbuddy-adapter',
];
const EXCLUDED_DIRS = new Set(['__tests__', 'tests', 'node_modules', 'dist']);
const REGISTRY_FILE = path.resolve(__dirname, '../rule-policy/cognitive-acts.ts');

function collect(dir: string, acc: string[]): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!EXCLUDED_DIRS.has(entry.name)) collect(path.join(dir, entry.name), acc);
      continue;
    }
    if (!entry.isFile() || !/\.tsx?$/.test(entry.name) || /\.test\./.test(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (full !== REGISTRY_FILE) acc.push(full);
  }
}

function scan(): Map<string, string[]> {
  const result = new Map<string, string[]>();
  for (const pkg of PACKAGES) {
    const srcDir = path.join(REPO_ROOT, 'packages', pkg, 'src');
    const files: string[] = [];
    if (fs.existsSync(srcDir)) collect(srcDir, files);
    result.set(pkg, files);
  }
  return result;
}

describe('cognitive act titles have a single source', () => {
  const scanned = scan();

  it('scan covers every listed package with at least one file', () => {
    const counts = Object.fromEntries([...scanned].map(([pkg, files]) => [pkg, files.length]));
    for (const pkg of PACKAGES) {
      expect(counts[pkg], `no source files scanned for ${pkg}`).toBeGreaterThan(0);
    }
  });

  it('no production source outside the registry contains an act title literal', () => {
    const titles = Object.values(COGNITIVE_ACTS).flatMap((act) => [act.text['zh-CN'].title, act.text.en.title]);
    expect(titles).toHaveLength(16);
    const offenders: string[] = [];
    for (const files of scanned.values()) {
      for (const file of files) {
        const content = fs.readFileSync(file, 'utf8');
        for (const title of titles) {
          if (content.includes(title)) offenders.push(`${path.relative(REPO_ROOT, file)}: ${title}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});