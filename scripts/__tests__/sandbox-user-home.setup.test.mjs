// Regression oracle for the shared vitest user-home sandbox (2026-12-15
// owner-machine OpenClaw config overwrite). The expected key list is duplicated
// here deliberately: importing the production list would make the test tautological.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SETUP_FILE = path.join(REPO_ROOT, 'scripts', 'test', 'sandbox-user-home.setup.mjs');
const VITEST_ENTRY = path.join(REPO_ROOT, 'node_modules', 'vitest', 'vitest.mjs');

// Keys that can redirect PD/OpenClaw/Codex/WorkBuddy state or host behavior.
// XDG_CACHE_HOME is intentionally absent: the sandbox must PIN it inside the
// sandbox home rather than merely delete it and let Windows fall back to the
// real LOCALAPPDATA tree.
const EXPECTED_STRIPPED_KEYS = [
  'PD_WORKSPACE_DIR',
  'OPENCLAW_WORKSPACE',
  'OPENCLAW_WORKSPACE_DIR',
  'PD_STATE_DIR',
  'PD_AA_ADMISSION_FILE',
  'PD_AA_EXPERIMENT_ROOT',
  'PD_MCP_LOG_DIR',
  'PD_MCP_WORKSPACE_DIR',
  'PD_SERVICE_PD_HOME',
  'PD_INSTALL_PLUGIN_DIR',
  'OPENCLAW_STATE_DIR',
  'OPENCLAW_CONFIG_PATH',
  'OPENCLAW_PROFILE',
  'OPENCLAW_HOME',
  'OPENCLAW_CONFIG',
  'OPENCLAW_BUNDLED_PLUGINS_DIR',
  'OPENCLAW_DISABLE_BUNDLED_PLUGINS',
  'OPENCLAW_DISABLE_BUNDLED_SOURCE_OVERLAYS',
  'OPENCLAW_DEV_SOURCE_ROOT',
  'OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR',
  'OPENCLAW_PLUGIN_CATALOG_PATHS',
  'OPENCLAW_MPM_CATALOG_PATHS',
  'OPENCLAW_INCLUDE_ROOTS',
  'OPENCLAW_OAUTH_DIR',
  'OPENCLAW_AGENT_DIR',
  'PI_CODING_AGENT_DIR',
  'OPENCLAW_PACKAGE_DIR',
  'OPENCLAW_RAW_STREAM_PATH',
  'OPENCLAW_GATEWAY_PORT',
  'OPENCLAW_GATEWAY_TOKEN',
  'OPENCLAW_GATEWAY_PASSWORD',
  'NODE_OPTIONS',
  'NODE_PATH',
  'CODEX_HOME',
  'WORKBUDDY_CONFIG_DIR',
  'CODEBUDDY_CONFIG_DIR',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
];

const fixtures = [];
afterEach(() => {
  for (const dir of fixtures.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), label));
  fixtures.push(dir);
  return dir;
}

function hostileEnv(baseDir) {
  const env = { ...process.env };
  for (const key of EXPECTED_STRIPPED_KEYS) env[key] = path.join(baseDir, 'hostile', key);
  env.XDG_CACHE_HOME = path.join(baseDir, 'hostile', 'XDG_CACHE_HOME');
  return env;
}

function runSetupInChild(env) {
  const setupUrl = pathToFileURL(SETUP_FILE).href;
  const script = `
    await import(${JSON.stringify(setupUrl)});
    const keys = ${JSON.stringify(EXPECTED_STRIPPED_KEYS)};
    process.stdout.write(JSON.stringify({
      home: process.env.HOME ?? null,
      userprofile: process.env.USERPROFILE ?? null,
      xdgCacheHome: process.env.XDG_CACHE_HOME ?? null,
      values: Object.fromEntries(keys.map((key) => [key, process.env[key] ?? null])),
    }));
  `;
  return spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
    env: { ...env, VITEST: '1' },
    encoding: 'utf8',
  });
}

describe('sandbox-user-home setup', () => {
  it('strips host override keys and pins home/cache roots in a hostile inherited environment', () => {
    const tempRoot = tempDir('pd-sandbox-setup-temp-');
    const hostileRoot = path.join(tempRoot, 'outside');
    const env = hostileEnv(hostileRoot);
    env.TMPDIR = tempRoot;
    env.TEMP = tempRoot;
    env.TMP = tempRoot;
    env.HOME = path.join(hostileRoot, 'HOME');
    env.USERPROFILE = path.join(hostileRoot, 'USERPROFILE');

    const result = runSetupInChild(env);
    expect(result.stderr).toBe('');
    expect(result.status, result.error?.message).toBe(0);
    const observed = JSON.parse(result.stdout);
    const expectedHome = path.join(tempRoot, 'pd-sandbox-user-home');
    expect(observed.home).toBe(expectedHome);
    expect(observed.userprofile).toBe(expectedHome);
    expect(observed.xdgCacheHome).toBe(path.join(expectedHome, '.cache'));
    for (const key of EXPECTED_STRIPPED_KEYS) {
      expect(observed.values[key], `${key} must not survive the sandbox setup`).toBeNull();
    }
    expect(fs.existsSync(expectedHome)).toBe(true);
    expect(fs.existsSync(path.join(hostileRoot, 'OPENCLAW_CONFIG_PATH'))).toBe(false);
  });

  it('root-level vitest invocation loads the same prevention layer', () => {
    const fixtureParent = path.join(REPO_ROOT, '.tmp');
    fs.mkdirSync(fixtureParent, { recursive: true });
    const fixtureDir = fs.mkdtempSync(path.join(fixtureParent, 'root-vitest-'));
    fixtures.push(fixtureDir);
    const hostileHome = path.join(fixtureDir, 'real-home-outside-sandbox');
    const testFile = path.join(fixtureDir, 'root-invocation.test.mjs');
    fs.writeFileSync(testFile, `
      import { expect, it } from 'vitest';
      it('root invocation cannot inherit the real host environment', () => {
        expect(process.env.HOME).not.toBe(${JSON.stringify(hostileHome)});
        expect(process.env.USERPROFILE).not.toBe(${JSON.stringify(hostileHome)});
        expect(process.env.HOME).toContain('pd-sandbox-user-home');
        expect(process.env.USERPROFILE).toContain('pd-sandbox-user-home');
        expect(process.env.OPENCLAW_CONFIG_PATH).toBeUndefined();
        expect(process.env.OPENCLAW_WORKSPACE_DIR).toBeUndefined();
        expect(process.env.PD_STATE_DIR).toBeUndefined();
        expect(process.env.PD_MCP_WORKSPACE_DIR).toBeUndefined();
      });
    `);

    const env = hostileEnv(fixtureDir);
    env.HOME = hostileHome;
    env.USERPROFILE = hostileHome;
    const result = spawnSync(process.execPath, [VITEST_ENTRY, 'run', testFile, '--reporter=dot'], {
      cwd: REPO_ROOT,
      env,
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(`${result.stdout}\n${result.stderr}`).toContain('1 passed');
  }, 90_000);
});
