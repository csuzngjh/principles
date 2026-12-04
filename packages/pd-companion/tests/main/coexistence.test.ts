// The Electron entry point must not reintroduce Console credential plumbing.
import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const MAIN_SRC = fileURLToPath(new URL('../../src/main/main.ts', import.meta.url));

function src(): string {
  return fs.readFileSync(MAIN_SRC, 'utf8');
}

describe('Companion main.ts: credential-free Console control plane', () => {
  it('has removed every Console credential path', () => {
    const source = src();
    for (const gone of [
      'PD_CONSOLE_TOKEN',
      'encryptedConsoleToken',
      'configureConsoleToken',
      'getConsoleToken',
      'clearConsoleToken',
      'console_authentication_mode_mismatch',
      'Authorization: `Bearer',
    ]) {
      expect(source, `main.ts must not contain ${gone}`).not.toContain(gone);
    }
  });
});
