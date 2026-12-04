import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ReleaseManager, ReleaseManagerError } from '../src/update/release-manager.js';
import {
  BootstrapProtocolError,
  handleBootstrapRequest,
  parseBootstrapRequest,
  serializeBootstrapResponse,
} from '../src/update/bootstrap-protocol.js';
import { ensurePdHomeLayout, mergeIntoInstallJson, resolvePdHomePaths } from '../src/update/install-layout.js';
import { pinInstallerSandboxTo } from './helpers/home-sandbox.js';
import { readTransactionJournal, writeActiveRecord } from '../src/update/transaction-journal.js';
import { createShadowFixture, disposeShadowFixtures, trackTempDir } from './helpers/shadow-release-fixture.js';

afterEach(async () => {
  await disposeShadowFixtures();
});

// Full shadow-mode integration: a local signed TUF repository serves the
// channel metadata chain plus the channel payload target; the ReleaseManager
// resolves it against ~/.pd and compares its decision with a legacy updater.
// The fixture itself lives in tests/helpers/shadow-release-fixture.ts.

describe('ReleaseManager shadow mode', () => {
  it('inspects an empty installation as layout none with safe defaults', () => {
    const pdHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-shadow-empty-'));
    trackTempDir(pdHome);
    const manager = new ReleaseManager({
      pdHome: path.join(pdHome, '.pd'),
      metadataBaseUrl: 'http://127.0.0.1:1',
      openclawHome: path.join(pdHome, 'no-openclaw'),
    });
    const status = manager.inspect();
    expect(status).toMatchObject({
      layout: 'none',
      productVersion: null,
      releaseId: null,
      generation: null,
      bootstrapVersion: null,
      channel: 'stable',
    });
  });

  it('inspects a dual-slot installation with bootstrap and active record', () => {
    const pdHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-shadow-dual-'));
    trackTempDir(pdHome);
    const paths = resolvePdHomePaths(path.join(pdHome, '.pd'));
    ensurePdHomeLayout(paths);
    fs.writeFileSync(paths.bootstrapManifestPath, `${JSON.stringify({ bootstrapVersion: '1.2.0', installedAt: '2026-08-25T00:00:00Z' })}\n`);
    writeActiveRecord(paths.activeRecordPath, {
      generation: 3,
      releaseId: 'c'.repeat(64),
      releaseMetadataDigest: 'd'.repeat(64),
      previousReleaseId: null,
      transactionId: 'txn-fixture-inspect',
      productVersion: '1.222.0',
    });
    const manager = new ReleaseManager({ pdHome: paths.home, metadataBaseUrl: 'http://127.0.0.1:1' , openclawHome: path.join(os.tmpdir(), 'pd-test-no-openclaw-')});
    expect(manager.inspect()).toMatchObject({
      layout: 'dual-slot',
      productVersion: '1.222.0',
      releaseId: 'c'.repeat(64),
      generation: 3,
      bootstrapVersion: '1.2.0',
    });
  });

  it('refuses a corrupt active record with a recovery next action instead of guessing', () => {
    const pdHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-shadow-corrupt-'));
    trackTempDir(pdHome);
    const paths = resolvePdHomePaths(path.join(pdHome, '.pd'));
    ensurePdHomeLayout(paths);
    fs.writeFileSync(paths.activeRecordPath, JSON.stringify({ generation: 'three' }));
    const manager = new ReleaseManager({ pdHome: paths.home, metadataBaseUrl: 'http://127.0.0.1:1' , openclawHome: path.join(os.tmpdir(), 'pd-test-no-openclaw-')});
    expect(() => manager.inspect()).toThrow(ReleaseManagerError);
    try {
      manager.inspect();
    } catch (error) {
      const refusal = error as ReleaseManagerError;
      expect(refusal.reason).toBe('active_record_corrupt');
      expect(refusal.nextAction).toMatch(/journal-confirmed/i);
    }
  });

  it('maps a non-JSON active record to active_record_corrupt, never a bare SyntaxError', () => {
    const pdHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-shadow-syntax-'));
    trackTempDir(pdHome);
    const paths = resolvePdHomePaths(path.join(pdHome, '.pd'));
    ensurePdHomeLayout(paths);
    fs.writeFileSync(paths.activeRecordPath, '{"generation": 3, "releaseId":'); // torn write
    const manager = new ReleaseManager({ pdHome: paths.home, metadataBaseUrl: 'http://127.0.0.1:1', openclawHome: path.join(os.tmpdir(), 'pd-test-no-openclaw-') });
    try {
      manager.inspect();
      throw new Error('expected inspect() to refuse a torn active record');
    } catch (error) {
      const refusal = error as ReleaseManagerError;
      expect(refusal).toBeInstanceOf(ReleaseManagerError);
      expect(refusal.reason).toBe('active_record_corrupt');
      expect(refusal.nextAction).toMatch(/journal-confirmed/i);
    }
  });

  it('checks signed release metadata from a cold cache without a registry oracle', async () => {
    const fixture = await createShadowFixture();
    const metadataPath = path.join(fixture.pdHome, 'releases', fixture.releaseId, 'metadata.json');
    fs.unlinkSync(metadataPath);
    const manager = new ReleaseManager({ pdHome: fixture.pdHome, metadataBaseUrl: fixture.repository.baseUrl });
    const check = await manager.check('stable');
    expect(check.candidate).toMatchObject({ productVersion: '1.223.0', publicationSequence: 9 });
    expect(check.decision).toEqual({ allowed: true, direction: 'update' });
    expect(fs.existsSync(metadataPath)).toBe(true);
  });

  it('does not offer a same-version bundled installation as a new update', async () => {
    const fixture = await createShadowFixture({ productVersion: '1.222.0' });
    const paths = resolvePdHomePaths(fixture.pdHome);
    writeActiveRecord(paths.activeRecordPath, {
      generation: 1, releaseId: 'bundled-1.222.0', releaseMetadataDigest: 'a'.repeat(64),
      previousReleaseId: null, transactionId: 'bundled-fixture', productVersion: '1.222.0',
    });
    const manager = new ReleaseManager({ pdHome: fixture.pdHome, metadataBaseUrl: fixture.repository.baseUrl });
    expect((await manager.check('stable')).decision.allowed).toBe(false);
  });

  it('apply refuses legacy-overlay and journals terminal failed when acquisition fails', async () => {
    const fixture = await createShadowFixture({
      candidateAsset: { platform: process.platform, arch: process.arch, nodeAbi: process.versions.modules },
    });
    // PRI-698 Phase 1: apply() refuses non-dual-slot layouts BEFORE any write.
    const overlayHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-shadow-overlay-'));
    trackTempDir(overlayHome);
    const overlayManager = new ReleaseManager({
      pdHome: path.join(overlayHome, '.pd'),
      metadataBaseUrl: 'http://127.0.0.1:1',
      openclawHome: overlayHome,
    });
    fs.mkdirSync(path.join(overlayHome, 'extensions', 'principles-disciple'), { recursive: true });
    await expect(overlayManager.apply({ workspaceDir: overlayHome })).rejects.toMatchObject({
      reason: 'legacy_layout_not_supported',
    });
    expect(fs.existsSync(path.join(overlayHome, '.pd', 'transactions'))).toBe(false);

    // On a dual-slot install whose repository publishes no ARTIFACT target,
    // apply() proceeds past policy, opens the transaction (planned), fails
    // acquisition, and closes the journal at a terminal `failed` — a strict
    // reader must see a complete chain and no success claim.
    const dualManager = new ReleaseManager({
      pdHome: fixture.pdHome,
      metadataBaseUrl: fixture.repository.baseUrl,
      openclawHome: path.join(os.tmpdir(), 'pd-test-no-openclaw-'),
    });
    // Fail-closed update workspace resolution (round-2 spec): apply() must
    // prove WHICH directory is the OpenClaw workspace before opening a
    // transaction. An installed system carries that proof in its manifest
    // record + a materialized workspace identity; pin the OS home so a real
    // ~/.openclaw can never leak into the verdict.
    const homePin = pinInstallerSandboxTo(trackTempDir(fs.mkdtempSync(path.join(os.tmpdir(), 'pd-apply-home-'))));
    fs.writeFileSync(path.join(fixture.pdHome, 'config.yaml'), '# fixture PD workspace identity\n');
    mergeIntoInstallJson(path.join(fixture.pdHome, 'install.json'), {
      layoutVersion: 1,
      mode: 'canonical',
      hosts: ['openclaw'],
      workspaces: [fixture.pdHome],
    });
    let applyError: ReleaseManagerError;
    try {
      applyError = await dualManager
        .apply({ workspaceDir: fixture.pdHome })
        .then(
          () => { throw new Error('apply should have refused'); },
          (error: unknown) => error as ReleaseManagerError,
        );
    } finally {
      homePin.restore();
    }
    expect(applyError.reason).toBe('metadata_refresh_failed');
    const transactionsDir = path.join(fixture.pdHome, 'transactions');
    const journalFiles = fs.readdirSync(transactionsDir).filter((name) => name.startsWith('update-'));
    expect(journalFiles).toHaveLength(1);
    const transitions = readTransactionJournal(path.join(transactionsDir, journalFiles[0]!));
    expect(transitions.map((t) => t.to)).toEqual(['planned', 'failed']);
  });
});

describe('bootstrap protocol', () => {
  it('accepts exactly one well-formed JSON object per request', () => {
    expect(parseBootstrapRequest('{"op":"inspect"}')).toEqual({ op: 'inspect' });
    expect(parseBootstrapRequest('{"op":"check","channel":"candidate"}')).toEqual({ op: 'check', channel: 'candidate' });
    // PRI-850: apply carries the deployment context (workspaceDir) and an
    // optional caller-pinned transaction id over the wire.
    expect(parseBootstrapRequest('{"op":"apply","workspaceDir":"D:/ws"}')).toEqual({ op: 'apply', workspaceDir: 'D:/ws' });
    expect(parseBootstrapRequest('{"op":"apply","workspaceDir":"D:/ws","transactionId":"update-1-abcabcab"}')).toMatchObject({ op: 'apply', transactionId: 'update-1-abcabcab' });
    for (const bad of [
      '',
      '{} {}',
      '{"op":"inspect"} {"op":"inspect"}',
      '[]',
      'null',
      '"inspect"',
      '{"op":"restart"}',
      '{"op":"check"}',
      '{"op":"check","channel":"beta"}',
      '{"op":"apply","releaseId":"a"}',
      '{"op":"apply"}',
      '{"op":"apply","workspaceDir":""}',
      '{"op":"apply","workspaceDir":"D:/ws","transactionId":"nope"}',
      '{"op":"inspect","extra":1}',
      '{"op":"check","channel":"stable","extra":1}',
      '{"op":"apply","workspaceDir":"D:/ws","extra":1}',
    ]) {
      let captured: unknown;
      try {
        parseBootstrapRequest(bad);
      } catch (error) {
        captured = error;
      }
      expect(captured, bad).toBeInstanceOf(BootstrapProtocolError);
      const reason = (captured as { reason?: unknown }).reason;
      expect(typeof reason).toBe('string');
      expect((reason as string).startsWith('protocol_')).toBe(true);
    }
  });

  it('emits exactly one JSON object per response', () => {
    const line = serializeBootstrapResponse({ ok: true, result: { layout: 'none' } });
    expect(line.endsWith('\n')).toBe(true);
    expect(() => JSON.parse(line)).not.toThrow();
    const parsed: unknown = JSON.parse(line);
    expect(typeof parsed).toBe('object');
  });

  it('dispatches inspect and surfaces manager refusals as structured failures', async () => {
    const pdHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-shadow-proto-'));
    trackTempDir(pdHome);
    const manager = new ReleaseManager({ pdHome: path.join(pdHome, '.pd'), metadataBaseUrl: 'http://127.0.0.1:1', openclawHome: path.join(pdHome, 'no-openclaw') });

    const inspect = await handleBootstrapRequest({ op: 'inspect' }, manager);
    expect(inspect).toMatchObject({ ok: true, result: { layout: 'none' } });

    // PRI-850: apply over the protocol is now the production path — it calls
    // ReleaseManager.apply with the carried deployment context. On an empty
    // layout the manager refuses with its own stable reason (rc-9).
    const apply = await handleBootstrapRequest({ op: 'apply', workspaceDir: pdHome }, manager);
    expect(apply).toMatchObject({
      ok: false,
      reason: 'bootstrap_not_installed',
    });
    if (!apply.ok) {
      expect(apply.nextAction.length).toBeGreaterThan(10);
    }

    expect(() => parseBootstrapRequest('{"op":"rollback"}')).toThrow(/Unknown bootstrap op/);
  });
});
