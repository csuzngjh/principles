/**
 * Every child process the plugin or host-runtime RuleCode executor starts hides its console window.
 *
 * Same rule and same scanner as the installer, CLI and Companion guards
 * (scripts/lib/child-process-window-scan.mjs — its own sensitivity is proven by
 * the installer's test file). The live RuleCode subprocess executor lives in
 * @principles/host-runtime (rule-implementation-runtime.ts); scanning both
 * packages/openclaw-plugin/src and packages/host-runtime/src keeps the guard
 * non-vacuous after retiring the dead plugin copy.
 */
import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { scanTree } from '../../../../scripts/lib/child-process-window-scan.mjs';

const PLUGIN_SRC_ROOT = fileURLToPath(new URL('../../src', import.meta.url));
const HOST_RUNTIME_SRC_ROOT = fileURLToPath(new URL('../../../host-runtime/src', import.meta.url));

describe('the plugin and live RuleCode runtime hide every child console window', () => {
  const pluginScanned = scanTree(PLUGIN_SRC_ROOT);
  const hostRuntimeScanned = scanTree(HOST_RUNTIME_SRC_ROOT);

  it('every child_process call passes windowsHide: true', () => {
    expect(pluginScanned.findings.map((finding) => `${finding.file}:${finding.line} ${finding.fn} — ${finding.verdict}: ${finding.detail}`)).toEqual([]);
    expect(hostRuntimeScanned.findings.map((finding) => `${finding.file}:${finding.line} ${finding.fn} — ${finding.verdict}: ${finding.detail}`)).toEqual([]);
  });

  it('the scan reached the live RuleCode runtime in @principles/host-runtime (the guard is not vacuous)', () => {
    expect(hostRuntimeScanned.files).toEqual(expect.arrayContaining(['rule-implementation-runtime.ts']));
    expect(hostRuntimeScanned.callSites).toBeGreaterThanOrEqual(1);
  });
});
