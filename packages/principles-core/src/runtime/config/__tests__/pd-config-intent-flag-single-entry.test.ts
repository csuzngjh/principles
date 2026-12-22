/**
 * Batch 2 Graduation Guard — `intent_engineering` and `isIntentAnchoringEnabled`
 * are retired; zero production source files may read the removed flag.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import * as configFlags from '../pd-config-feature-flags.js';

const SRC_ROOT = join(__dirname, '..', '..', '..');
const FLAG = 'intent_engineering';

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return entry === '__tests__' ? [] : sourceFiles(full);
    return full.endsWith('.ts') ? [full] : [];
  });
}

describe('intent_engineering retirement — zero residual reads', () => {
  it('removed isIntentAnchoringEnabled from pd-config-feature-flags', () => {
    expect('isIntentAnchoringEnabled' in configFlags).toBe(false);
  });

  it('has zero runtime references to intent_engineering in core src', () => {
    const offenders = sourceFiles(SRC_ROOT)
      .filter((file) => readFileSync(file, 'utf8').includes(`'${FLAG}'`) || readFileSync(file, 'utf8').includes(`"${FLAG}"`))
      .map((file) => file.slice(SRC_ROOT.length + 1).split('\\').join('/'));
    expect(offenders).toEqual([]);
  });
});
