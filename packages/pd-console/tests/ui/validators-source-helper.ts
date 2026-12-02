import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Source of the whole runtime-validators module, for source-contract tests.
 *
 * `utils/validators.ts` is a thin barrel; the declarations live in one module per
 * business domain under `utils/validators/`. Tests that assert on validator source
 * concatenate every part, so their coverage is the same as it was over the former
 * single-file module.
 *
 * @param uiSrcDir Absolute path of `src/ui`.
 */
export function readValidatorsSource(uiSrcDir: string): string {
  const parts = [readFileSync(join(uiSrcDir, 'utils', 'validators.ts'), 'utf-8')];
  const moduleDir = join(uiSrcDir, 'utils', 'validators');
  for (const name of readdirSync(moduleDir).sort()) {
    if (name.endsWith('.ts')) parts.push(readFileSync(join(moduleDir, name), 'utf-8'));
  }
  return parts.join('\n');
}
