/**
 * Codex hooks.json cleanup coverage — the event-list contract (2026-12-29).
 *
 * `CODEX_EVENTS` in codex-host-installer.ts serves only the migration /
 * uninstall / detect cleanup of the retired global-hook surface. The LIVE
 * registration is the Marketplace plugin's `plugins/principles-disciple/
 * hooks/hooks.json`. If the plugin registers an event the cleanup list does
 * not name, an uninstalled PD hook keeps firing on every turn — exactly the
 * Stop gap found on 2026-12-29: the plugin had registered Stop (the
 * G1-verified turn-complete event) while the cleanup list still carried the
 * four original events, so a PD-owned Stop group survived uninstall().
 *
 * Guard shape: the fixture is GENERATED from the real plugin manifest — a
 * PD-owned group plus a user group under EVERY event the plugin registers —
 * then the real uninstall() and detect() run against it. Any future plugin
 * event missing from the cleanup list turns this red by construction.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CodexHostInstaller } from '../src/installers/codex-host-installer.js';
import { pinInstallerSandboxTo, type HomePin } from './helpers/home-sandbox.js';

/** The real Marketplace plugin manifest — the authoritative registration list. */
const PLUGIN_HOOKS_JSON = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..', '..', '..', 'plugins', 'principles-disciple', 'hooks', 'hooks.json',
);

/** A PD-owned hooks.json group, as the retired global installer wrote them. */
const pdGroup = { __pd_marker: 'pd-owned', hooks: [{ type: 'command', command: 'node pd-hook-entry.cjs' }] };
/** A group the user authored — uninstall must NEVER touch it. */
const userGroup = { hooks: [{ type: 'command', command: 'echo user-own-hook' }] };

let sandbox: string;
let homePin: HomePin;
let hooksJsonPath: string;

/** Event names the plugin registers (rc-1/rc-4: validated, not trusted). */
function pluginEventNames(): string[] {
  const parsed: unknown = JSON.parse(fs.readFileSync(PLUGIN_HOOKS_JSON, 'utf-8'));
  if (typeof parsed !== 'object' || parsed === null) throw new Error('plugin hooks.json is not an object');
  const hooks = (parsed as Record<string, unknown>).hooks;
  if (typeof hooks !== 'object' || hooks === null) throw new Error('plugin hooks.json has no hooks object');
  const names = Object.keys(hooks as Record<string, unknown>);
  if (names.length === 0) throw new Error('plugin hooks.json registers no events');
  return names;
}

beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(process.env.TEMP ?? process.cwd(), 'pd-codex-uninstall-'));
  homePin = pinInstallerSandboxTo(sandbox);
  const codexDir = path.join(homePin.home, '.codex');
  fs.mkdirSync(codexDir, { recursive: true });
  hooksJsonPath = path.join(codexDir, 'hooks.json');
});

afterEach(() => {
  homePin.restore();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

describe('CodexHostInstaller — hooks.json cleanup covers every plugin-registered event', () => {
  it('uninstall() removes the PD-owned group of EVERY plugin event and keeps the user groups', async () => {
    // Fixture generated from the real manifest: PD group + user group per event.
    const fixture: Record<string, unknown[]> = {};
    for (const event of pluginEventNames()) fixture[event] = [{ ...pdGroup }, { ...userGroup }];
    fs.writeFileSync(hooksJsonPath, JSON.stringify(fixture, null, 2));

    const result = await new CodexHostInstaller().uninstall({ language: 'en', force: true });

    expect(result.success).toBe(true);
    expect(result.removedPaths).toContain(hooksJsonPath);
    const after: Record<string, unknown[]> = JSON.parse(fs.readFileSync(hooksJsonPath, 'utf-8'));
    for (const event of Object.keys(fixture)) {
      expect(after[event], `event ${event}`).toEqual([{ ...userGroup }]);
    }
    // No PD marker may survive anywhere in the file (Stop was the gap).
    expect(fs.readFileSync(hooksJsonPath, 'utf-8')).not.toContain('__pd_marker');
  });

  it('detect() sees a marker-less PD-owned Stop group as installed', async () => {
    // The retired global-hook surface left no marker file and no wrapper —
    // hooks.json is the only evidence. A Stop-only PD group must read as
    // installed so uninstall offers cleanup instead of reporting nothing.
    fs.writeFileSync(hooksJsonPath, JSON.stringify({ Stop: [{ ...pdGroup }] }, null, 2));

    const result = new CodexHostInstaller().detect();

    expect(result.installed).toBe(true);
  });
});
