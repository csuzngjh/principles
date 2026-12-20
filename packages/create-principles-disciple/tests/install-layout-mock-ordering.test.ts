/**
 * Regression for the package-wide sentinel's module-load hygiene.
 *
 * The sentinel runs before test files. It must not preload
 * `@principles/install-layout`, because installer tests legitimately mock
 * `node:os` to make home-resolution fallback paths deterministic. If the
 * sentinel loads install-layout first, the package keeps the real os binding
 * and those tests silently resolve the real runner home instead of the mock
 * home (CI failure: release-manager-install-smoke USERPROFILE fallback).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { resolvePdHome } from '@principles/install-layout';

const { homeRef } = vi.hoisted(() => ({ homeRef: { value: '' } }));
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const realHomedir = actual.homedir.bind(actual);
  return { ...actual, homedir: () => (homeRef.value === '' ? realHomedir() : homeRef.value) };
});

describe('install-layout module mock ordering', () => {
  let tempHome = '';
  let savedHome: string | undefined;
  let savedUserProfile: string | undefined;

  beforeEach(() => {
    savedHome = process.env.HOME;
    savedUserProfile = process.env.USERPROFILE;
  });

  afterEach(() => {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = savedUserProfile;
    savedHome = undefined;
    savedUserProfile = undefined;
    homeRef.value = '';
    if (tempHome !== '') {
      fs.rmSync(tempHome, { recursive: true, force: true });
      tempHome = '';
    }
  });

  it('keeps install-layout home fallback mockable after package setup files ran', () => {
    tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-install-layout-mock-ordering-'));
    delete process.env.HOME;
    delete process.env.USERPROFILE;
    homeRef.value = tempHome;

    const resolution = resolvePdHome();
    expect(resolution.ok).toBe(true);
    if (resolution.ok) {
      expect(resolution.pdHome).toBe(path.join(tempHome, '.pd'));
    }
  });
});
