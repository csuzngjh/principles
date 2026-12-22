import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDefaultPdConfig, PainToPrincipleService, RuntimeStateManager } from '@principles/core/runtime';
import { resolveStateDbPath } from '@principles/core/runtime/storage-paths';
import { acquireBackgroundExecutionCasLock, getInstallLayoutPaths, withInstallManifestWriteLock, transitionWorkspaceBackgroundExecution } from '@principles/install-layout';
import { resolveCoordinatorInstallIdentity, type InstallIdentity } from '../../src/services/service-host/install-identity.js';
import { prepareManagedLocalPain, replayOneLocalCliPain, sendNewLocalCliPain, sendPreparedManagedLocalPain } from '../../src/services/local-pain-journal.js';
import * as reviewJournal from '../../src/services/local-pain-journal.js';
import { runCompanionFeedbackWire as reviewWire } from '../../src/services/companion-feedback-stdio.js';

let workspace: string;
let dir: string;
let earlier: number;
let manager: RuntimeStateManager;
let install: InstallIdentity;
const reason = 'Synthetic local report: a verification was missed.';
const grant = () => true;
const roots = () => manager.listTasks({taskKind:'diagnostician'});
const pending = () => fs.readdirSync(dir).filter((n)=>n.endsWith('.json'));
const exactAccept = PainToPrincipleService.acceptLocalCliPain;

beforeEach(async () => {
  earlier=Date.now()-30_000;
  workspace=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'pd-single-local-intent-')));
  const config = getDefaultPdConfig();
  fs.mkdirSync(path.join(workspace,'.pd'),{recursive:true,mode:0o700});
  fs.writeFileSync(path.join(workspace,'.pd','config.yaml'),JSON.stringify(config),{mode:0o600});
  manager=new RuntimeStateManager({workspaceDir:workspace});
  await manager.initialize();
  const trustedHomeDir = path.join(workspace, '.synthetic-install-home');
  const resolved = resolveCoordinatorInstallIdentity({}, { trustedHomeDir });
  if (!resolved.ok) throw new Error(resolved.reason);
  install = resolved.identity;
  fs.mkdirSync(install.pdHome, { recursive: true, mode: 0o700 });
  fs.writeFileSync(install.manifestPath, JSON.stringify({
    layoutVersion: 1, mode: 'canonical', hosts: ['codex'], workspaces: [workspace],
    backgroundExecutions: { [workspace]: { state: 'service_host_owned', effectiveOwner: 'service_host',
      generation: 1, operationId: null, previousOwner: null, targetOwner: null, updatedAt: '2026-12-17T01:00:00Z' } },
  }), { mode: 0o600 });
  dir=path.join(path.dirname(resolveStateDbPath(workspace)),'local-pain-journal-v2');
});
afterEach(async () => {
  vi.restoreAllMocks();
  await manager.close();
  fs.rmSync(workspace,{recursive:true,force:true});
});

async function keepOne():Promise<string> {
  vi.spyOn(PainToPrincipleService,'acceptLocalCliPain').mockResolvedValueOnce({status:'submit_unconfirmed'});
  expect(await sendNewLocalCliPain(workspace,{reason,score:80},install)).toEqual({state:'submit_unconfirmed'});
  return pending().at(-1)!;
}

async function replayState(workspaceDir: string, identity: InstallIdentity, authority: () => boolean, canBeginReceive?: () => boolean) {
  return (await replayOneLocalCliPain(workspaceDir,identity,{
    authority, ...(canBeginReceive !== undefined ? { canBeginReceive } : {}),
  })).state;
}

function olderKey(n:number):string {
  return (earlier-n)+'.00000000-0000-4000-8000-000000000000';
}

function reprovisionForFixture(): void {
  const changed = withInstallManifestWriteLock({ manifestPath: install.manifestPath,
    operation: 'fixture-withdrawal', context: workspace }, () => {
    const raw = JSON.parse(fs.readFileSync(install.manifestPath,'utf8'));
    const current = raw.backgroundExecutions[workspace];
    raw.backgroundExecutions[workspace] = { ...current, state: 'legacy_owned', effectiveOwner: 'legacy', generation: 2 };
    const temp = install.manifestPath + '.fixture-only';
    fs.writeFileSync(temp,JSON.stringify(raw),{ mode: 0o600, flag:'wx' });
    fs.renameSync(temp,install.manifestPath);
  });
  expect(changed.ok).toBe(true);
  const reprovision = transitionWorkspaceBackgroundExecution({
    manifestPath: install.manifestPath, workspaceDir: workspace, kind: 'provision_fresh_install',
    operationId: 'fixture-provision-generation-three', expectedGeneration: 2,
  });
  expect(reprovision).toMatchObject({ ok: true, changed: true, record: { generation: 3 } });
}

describe('local controlled PREPARED: bounded selection, independent receipt and revocation', () => {
  it('keeps installed files and the manifest unchanged while the workspace replays its receipt', async () => {
    const { runtimeDir } = getInstallLayoutPaths(install.homeDir, {});
    fs.mkdirSync(runtimeDir);
    const installed = path.join(runtimeDir, 'fixture-package.txt');
    fs.writeFileSync(installed, 'existing installed package');
    fs.writeFileSync(install.activeRecordPath, 'existing active release record');
    const manifest = fs.readFileSync(install.manifestPath, 'utf8');

    const original = await keepOne();
    expect(await replayState(workspace,install,grant)).toBe('settled');
    expect(await roots()).toHaveLength(1);
    expect(pending()).not.toContain(original);
    expect(fs.readdirSync(runtimeDir)).toEqual(['fixture-package.txt']);
    expect(fs.readFileSync(installed,'utf8')).toBe('existing installed package');
    expect(fs.readFileSync(install.activeRecordPath,'utf8')).toBe('existing active release record');
    expect(fs.readFileSync(install.manifestPath,'utf8')).toBe(manifest);
  });

  it('refuses the installer tree as a workspace journal destination before preparing or receiving a report', async () => {
    const { runtimeDir } = getInstallLayoutPaths(install.homeDir,{});
    const misplacedWorkspace = path.join(runtimeDir,'fixture-workspace');
    const db = resolveStateDbPath(misplacedWorkspace);
    const journal = path.join(path.dirname(db),'local-pain-journal-v2');
    fs.mkdirSync(path.dirname(db),{recursive:true,mode:0o700});
    fs.copyFileSync(resolveStateDbPath(workspace),db);
    fs.copyFileSync(path.join(workspace,'.pd','config.yaml'),path.join(path.dirname(db),'config.yaml'));

    const prepare = vi.spyOn(PainToPrincipleService,'prepareLocalCliPain').mockClear();
    const accept = vi.spyOn(PainToPrincipleService,'acceptLocalCliPain').mockClear();
    expect(await sendNewLocalCliPain(misplacedWorkspace,{reason,score:80},install)).toEqual({state:'not_prepared'});
    expect(fs.existsSync(journal)).toBe(false);
    fs.mkdirSync(journal,{mode:0o700}); // Existing fixture state must remain untouched.
    expect(await replayOneLocalCliPain(misplacedWorkspace,install,{authority:grant}))
      .toEqual({state:'invalid_journal', agedReportNeedsReview:false});
    expect(fs.readdirSync(journal)).toEqual([]);
    expect(prepare).not.toHaveBeenCalled();
    expect(accept).not.toHaveBeenCalled();
  });

  it('unexpired incomplete publications never hide the valid operation', async () => {
    const original=await keepOne();
    for(let i=0;i<72;i++){
      fs.writeFileSync(path.join(dir,'.tmp-'+olderKey(i)+'-10000000-0000-4000-8000-000000000000'),'incomplete',{mode:0o600});
    }
    expect(await replayState(workspace,install,grant)).toBe('settled');
    expect(pending()).not.toContain(original);
    expect(await roots()).toHaveLength(1);
    expect(fs.readdirSync(dir).filter((n)=>n.startsWith('.tmp-'))).toHaveLength(72);
  });

  it('rotates a durable bounded selection past more than 32 independent malformed records', async () => {
    const original=await keepOne();
    for(let i=0;i<39;i++){
      fs.writeFileSync(path.join(dir, olderKey(i)+'.json'),'not a prepared operation',{mode:0o600});
    }
    const first=await replayState(workspace,install,grant);
    expect(first).toBe('invalid_journal');
    expect(await roots()).toHaveLength(0);
    const cursor=fs.readFileSync(path.join(dir,'.selection-v1'),'utf8');
    expect(cursor).not.toContain(reason);
    if (process.platform!=='win32') expect(fs.statSync(path.join(dir,'.selection-v1')).mode&0o077).toBe(0);
    expect(await replayState(workspace,install,grant)).toBe('settled');
    expect(pending()).not.toContain(original);
    expect(pending()).toHaveLength(39);
    expect(await roots()).toHaveLength(1);
  });

  it('retains the first unconfirmed intent but permits another valid intent in the same bounded cycle', async () => {
    await keepOne();
    await keepOne();
    const [first,second]=pending().sort();
    const prior=fs.readFileSync(path.join(dir,first!), 'utf8');
    const seen: string[]=[];
    vi.spyOn(PainToPrincipleService,'acceptLocalCliPain').mockImplementation(async (input)=>{
      const {operationKey} = input.operation as {operationKey:string};
      seen.push(operationKey+'.json');
      return operationKey+'.json'===first ? {status:'submit_unconfirmed'} : exactAccept(input);
    });
    expect(await replayState(workspace,install,grant)).toBe('settled');
    expect(seen).toEqual([first,second]);
    expect(fs.readFileSync(path.join(dir,first!), 'utf8')).toBe(prior);
    expect(pending()).toEqual([first]);
    expect(await roots()).toHaveLength(1);
    vi.restoreAllMocks();
    expect(await replayState(workspace,install,grant)).toBe('settled');
    expect(await roots()).toHaveLength(2);
    expect(pending()).toEqual([]);
  });

  it('durably selects another intent next time if the cycle cannot afford a second admission', async () => {
    await keepOne();
    await keepOne();
    const [first]=pending().sort();
    vi.spyOn(PainToPrincipleService,'acceptLocalCliPain').mockResolvedValueOnce({status:'submit_unconfirmed'});
    let slots=1;
    expect(await replayState(workspace,install,grant,()=>slots-->0)).toBe('retry_later');
    expect(await roots()).toHaveLength(0);
    expect(await replayState(workspace,install,grant)).toBe('settled');
    expect(pending()).toEqual([first]);
    expect(await roots()).toHaveLength(1);
  });

  it('a clock step backwards retains the exact operation until it is current again', async () => {
    const name=await keepOne();
    const full=path.join(dir,name);
    const clock=Date.now()+60_000;
    const shiftedName=clock+name.slice(13);
    const bytes=fs.readFileSync(full,'utf8').replace(name.slice(0,13),String(clock));
    fs.renameSync(full,path.join(dir,shiftedName));
    fs.writeFileSync(path.join(dir,shiftedName),bytes);
    expect(await replayState(workspace,install,grant)).toBe('retry_later');
    expect(pending()).toEqual([shiftedName]);
    expect(await roots()).toHaveLength(0);
    vi.spyOn(Date,'now').mockReturnValue(clock+1);
    expect(await replayState(workspace,install,grant)).toBe('settled');
    expect(pending()).toEqual([]);
    expect(await roots()).toHaveLength(1);
  });

  it('admission denial stops the entire scoped walk without consuming or advancing a peer', async () => {
    await keepOne();
    await keepOne();
    const prior=pending().map(name=>[name,createHash('sha256').update(fs.readFileSync(path.join(dir,name))).digest('hex')]);
    const before=await roots();
    let authorized=true;
    const receive=vi.spyOn(PainToPrincipleService,'acceptLocalCliPain').mockImplementation(async (input)=>{
      authorized=false;
      expect(input.isAuthorized()).toBe(false);
      return {status:'refused',reason:'not_authorized'};
    }).mockClear();
    const authority=()=>authorized;
    const result=await replayState(workspace,install,authority);
    expect(result).toBe('awaiting_authority');
    expect(receive).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(path.join(dir,'.selection-v1'))).toBe(false);
    expect(await roots()).toEqual(before);
    expect(pending().map(name=>[name,createHash('sha256').update(fs.readFileSync(path.join(dir,name))).digest('hex')])).toEqual(prior);
  });

  it('preserves an older unproved journal without reading or replaying it', async () => {
    const unproved = path.join(path.dirname(dir), 'local-pain-journal-v1');
    fs.mkdirSync(unproved, { mode: 0o700 });
    const file = path.join(unproved, olderKey(1) + '.json');
    const original = JSON.stringify({ database: 'legacy', operation: { reason } });
    fs.writeFileSync(file, original, { mode: 0o600 });
    expect(await replayState(workspace, install, grant)).toBe('idle');
    const newName = await keepOne();
    expect(await replayState(workspace, install, grant)).toBe('settled');
    expect(pending()).not.toContain(newName);
    expect(fs.readFileSync(file,'utf8')).toBe(original);
    expect(await roots()).toHaveLength(1);
  });

  it('retains old-generation intent after reprovisioning and takes only a fresh intentional same-text operation', async () => {
    const oldName = await keepOne();
    const before = fs.readFileSync(path.join(dir,oldName),'utf8');
    reprovisionForFixture();
    const receive = vi.spyOn(PainToPrincipleService,'acceptLocalCliPain').mockClear();
    expect(await replayState(workspace,install,grant)).toBe('invalid_journal');
    expect(receive).not.toHaveBeenCalled();
    expect(await roots()).toHaveLength(0);
    expect(pending()).toEqual([oldName]);
    expect(fs.readFileSync(path.join(dir,oldName),'utf8')).toBe(before);
    const fresh = await sendNewLocalCliPain(workspace, { reason, score:80 }, install);
    expect(fresh.state).toBe('submitted');
    if (fresh.state === 'submitted') fresh.acknowledge();
    expect(await roots()).toHaveLength(1);
    expect(pending()).toEqual([oldName]);
  });

  it('does not write or remove an intent while the actual manifest writer holds the fence', async () => {
    const name = await keepOne();
    const lock = acquireBackgroundExecutionCasLock({manifestPath: install.manifestPath,
      operation:'fixture-active-manifest-writer',workspaceDir: workspace});
    if(!lock.ok) throw new Error(lock.reason);
    try {
      expect(await replayState(workspace,install,grant)).toBe('awaiting_authority');
      expect(pending()).toEqual([name]);
      expect(await roots()).toHaveLength(0);
    } finally { lock.handle.release(); }
    expect(await replayState(workspace,install,grant)).toBe('settled');
    expect(await roots()).toHaveLength(1);
    expect(pending()).toEqual([]);
  });

  it('refuses a regrant made after the last preflight but before the real task transaction obtains its fence', async () => {
    const name = await keepOne();
    const bytes = fs.readFileSync(path.join(dir,name),'utf8');
    const actual = RuntimeStateManager.prototype.withWriteTransaction;
    vi.spyOn(RuntimeStateManager.prototype,'withWriteTransaction').mockImplementationOnce(async function (
      this: RuntimeStateManager, body,
    ) {
      return actual.call(this, async () => {
        reprovisionForFixture();
        return body();
      });
    });
    expect(await replayState(workspace,install,grant)).toBe('awaiting_authority');
    expect(await roots()).toHaveLength(0);
    expect(fs.readFileSync(path.join(dir,name),'utf8')).toBe(bytes);
    expect(fs.existsSync(install.manifestPath + '.cas.lock')).toBe(false);
  });

  it('holds the actual ownership writer lock over the write and through SQLite COMMIT', async () => {
    await keepOne();
    const acquireWriter = () => acquireBackgroundExecutionCasLock({
      manifestPath: install.manifestPath, operation: 'fixture-ordinary-manifest-writer', workspaceDir: workspace,
    });
    const actual = RuntimeStateManager.prototype.withWriteTransaction;
    vi.spyOn(RuntimeStateManager.prototype,'withWriteTransaction').mockImplementationOnce(async function (
      this: RuntimeStateManager, body,
    ) {
      const result = await actual.call(this, async () => {
        const value = await body();
        const writer = acquireWriter();
        if (writer.ok) writer.handle.release();
        expect(writer).toMatchObject({ ok: false, reason: 'lock_busy' });
        return value;
      });
      const writer = acquireWriter();
      if (writer.ok) writer.handle.release();
      expect(writer).toMatchObject({ ok: false, reason: 'lock_busy' });
      return result;
    });
    expect(await replayState(workspace,install,grant)).toBe('settled');
    const writer = acquireWriter();
    if (writer.ok) writer.handle.release();
    expect(writer.ok).toBe(true);
    expect(await roots()).toHaveLength(1);
  });

  it('still permits the same valid pending operation one millisecond before the acceptance cutoff', async () => {
    const name = await keepOne();
    const before = Number(name.slice(0,13)) + 24*60*60*1000 - 1;
    vi.spyOn(Date,'now').mockReturnValue(before);
    expect(await replayOneLocalCliPain(workspace,install,{authority:grant})).toEqual({
      state:'settled', agedReportNeedsReview:false,
    });
    expect(await roots()).toHaveLength(1);
    expect(pending()).toEqual([]);
  });

  it('holds the exact original at the absolute cutoff and never replays it after a clock rollback or interrupted hold', async () => {
    const name = await keepOne();
    const prepared = path.join(dir,name);
    const bytes = fs.readFileSync(prepared);
    const sourceStat = fs.statSync(prepared,{bigint:true});
    const keyedAt = Number(name.slice(0,13));
    const wall = vi.spyOn(Date,'now').mockReturnValue(keyedAt+24*60*60*1000);
    const receive = vi.spyOn(PainToPrincipleService,'acceptLocalCliPain').mockClear();
    expect(await replayOneLocalCliPain(workspace,install,{authority:grant})).toEqual({
      state:'idle', agedReportNeedsReview:true,
    });
    const [aged] = pending().filter(x=>x.startsWith('.aged-'));
    expect(aged).toBeDefined();
    const saved=path.join(dir,aged!);
    expect(fs.readFileSync(saved)).toEqual(bytes);
    expect(fs.statSync(saved,{bigint:true}).ino).toBe(sourceStat.ino);
    expect(fs.existsSync(prepared)).toBe(false);
    // Simulate a crash after publishing the held link but before removal
    // of the original name. Both entries still name the original inode.
    fs.linkSync(saved,prepared);
    wall.mockReturnValue(keyedAt+1);
    expect(await replayOneLocalCliPain(workspace,install,{authority:grant})).toEqual({
      state:'idle', agedReportNeedsReview:true,
    });
    expect(await roots()).toHaveLength(0);
    expect(receive).not.toHaveBeenCalled();
    expect(fs.readFileSync(prepared)).toEqual(bytes);
  });

  it('keeps the hold visible when a genuinely newer same-text report settles, and never reports another generation’s hold as current', async () => {
    const oldName = await keepOne();
    const oldBytes = fs.readFileSync(path.join(dir,oldName));
    const keyedAt = Number(oldName.slice(0,13));
    const wall = vi.spyOn(Date,'now').mockReturnValue(keyedAt+2000);
    const newName = await keepOne();
    expect(newName).not.toBe(oldName);
    wall.mockReturnValue(keyedAt+24*60*60*1000);
    expect(await replayOneLocalCliPain(workspace,install,{authority:grant})).toEqual({
      state:'settled', agedReportNeedsReview:true,
    });
    expect(await roots()).toHaveLength(1);
    expect(pending()).toHaveLength(1);
    const holdFile=path.join(dir,pending()[0]!);
    expect(fs.readFileSync(holdFile)).toEqual(oldBytes);
    expect(await replayOneLocalCliPain(workspace,install,{authority:()=>false})).toEqual({
      state:'awaiting_authority', agedReportNeedsReview:false,
    });
    reprovisionForFixture();
    expect(await replayOneLocalCliPain(workspace,install,{authority:grant})).toEqual({
      state:'idle', agedReportNeedsReview:false,
    });
    expect(await roots()).toHaveLength(1);
    expect(fs.readFileSync(holdFile)).toEqual(oldBytes);
  });

  it('checks a terminal hold under the shared fence even after a foreground sender passed its earlier preflight', async () => {
    const startedAt=Date.now();
    const boundary=startedAt+24*60*60*1000;
    const wall=vi.spyOn(Date,'now').mockReturnValue(startedAt);
    const actual=RuntimeStateManager.prototype.withWriteTransaction;
    vi.spyOn(RuntimeStateManager.prototype,'withWriteTransaction').mockImplementationOnce(async function (
      this: RuntimeStateManager, body,
    ) {
      return actual.call(this, async () => {
        wall.mockReturnValue(boundary);
        // This is the actual service replay/park pathway, not a painted
        // marker. At age it requires no task DB write to publish the hold.
        expect(await replayOneLocalCliPain(workspace,install,{authority:grant})).toEqual({
          state:'idle', agedReportNeedsReview:true,
        });
        wall.mockReturnValue(boundary-1);
        return body();
      });
    });
    expect(await sendNewLocalCliPain(workspace,{reason,score:80},install)).toEqual({state:'submit_unconfirmed'});
    expect(await roots()).toHaveLength(0);
    expect(pending()).toHaveLength(1);
    expect(pending()[0]).toMatch(/^\.aged-/u);
  });
});

describe('reopen the same locally prepared manual feedback operation', () => {
  it('prepares without writing and a lost post-commit reply reopens the same task', async () => {
    const original = prepareManagedLocalPain(workspace, {reason,score:80}, install);
    if (original === null) throw new Error('expected a managed plan');
    expect(fs.existsSync(dir)).toBe(false);
    expect(await roots()).toHaveLength(0);
    vi.spyOn(PainToPrincipleService,'acceptLocalCliPain').mockImplementationOnce(async (input) => {
      expect((await exactAccept(input)).status).toBe('accepted');
      return {status:'submit_unconfirmed'};
    });
    expect(await sendPreparedManagedLocalPain(workspace,original,install)).toEqual({state:'submit_unconfirmed'});
    const saved = (await roots())[0];
    const resumed = await sendPreparedManagedLocalPain(workspace,structuredClone(original),install);
    expect(resumed).toMatchObject({state:'submitted',acceptance:{status:'already_accepted',taskId:saved?.taskId}});
    expect(await roots()).toEqual([saved]);
    if (resumed.state !== 'submitted') throw new Error('expected acknowledged receipt');
    resumed.acknowledge();
    expect(pending()).toEqual([]);
    expect(await sendPreparedManagedLocalPain(workspace,structuredClone(original),install))
      .toMatchObject({state:'submitted',acceptance:{status:'already_accepted',taskId:saved?.taskId}});
    expect(await roots()).toEqual([saved]);
    const second = prepareManagedLocalPain(workspace,{reason,score:80},install);
    if (second === null) throw new Error('expected another explicit plan');
    expect(await sendPreparedManagedLocalPain(workspace,second,install)).toMatchObject({state:'submitted'});
    expect(await roots()).toHaveLength(2);
  });

  it('refuses an old authorization generation without publishing its prepared intent', async () => {
    const original = prepareManagedLocalPain(workspace, {reason,score:80}, install);
    if (original === null) throw new Error('expected a managed plan');
    reprovisionForFixture();
    expect(await sendPreparedManagedLocalPain(workspace,original,install)).toEqual({state:'refused',reason:'not_authorized'});
    expect(fs.existsSync(dir)).toBe(false);
    expect(await roots()).toHaveLength(0);
  });
});

it('an exact repeated confirmation does not republish a report already held by the scheduler', async () => {
  const now = Date.now();
  const wall = vi.spyOn(Date, 'now').mockReturnValue(now);
  const plan = prepareManagedLocalPain(workspace, { reason, score: 80 }, install);
  if (plan === null) throw new Error('expected plan');
  const receive = vi.spyOn(PainToPrincipleService, 'acceptLocalCliPain').mockResolvedValueOnce({ status: 'submit_unconfirmed' });
  expect(await sendPreparedManagedLocalPain(workspace, plan, install)).toEqual({ state: 'submit_unconfirmed' });
  wall.mockReturnValue(now + 24 * 60 * 60 * 1000);
  expect(await replayOneLocalCliPain(workspace, install, { authority: grant })).toEqual({ state: 'idle', agedReportNeedsReview: true });
  const terminalEntries = pending();
  expect(terminalEntries).toHaveLength(1);
  expect(terminalEntries[0]).toMatch(/^\.aged-/u);
  const heldPath = path.join(dir, terminalEntries[0]!);
  const heldBytes = fs.readFileSync(heldPath);
  const heldIno = fs.statSync(heldPath).ino;
  wall.mockReturnValue(now + 1);
  expect(await sendPreparedManagedLocalPain(workspace, structuredClone(plan), install)).toEqual({ state: 'refused', reason: 'operation_expired' });
  expect(await roots()).toHaveLength(0);
  expect(fs.readFileSync(heldPath)).toEqual(heldBytes);
  expect(fs.statSync(heldPath).ino).toBe(heldIno);
  expect(pending()).toEqual(terminalEntries);
  expect(receive).toHaveBeenCalledTimes(1);
});

it('local clock rollback keeps a recoverable prepared feedback nonterminal', async () => {
  const now = Date.now();
  const wall = vi.spyOn(Date, 'now').mockReturnValue(now);
  const plan = prepareManagedLocalPain(workspace, { reason, score: 80 }, install);
  if (!plan) throw new Error('missing plan');
  vi.spyOn(PainToPrincipleService,'acceptLocalCliPain').mockResolvedValueOnce({status:'submit_unconfirmed'});
  expect(await sendPreparedManagedLocalPain(workspace, plan, install)).toEqual({state:'submit_unconfirmed'});
  vi.spyOn(reviewJournal, 'findManagedPainInstall').mockReturnValue(install);
  wall.mockReturnValue(now - 1000);
  async function* request() {
    yield Buffer.from(JSON.stringify({kind:'send',workspace,plan:JSON.stringify(plan)}));
  }
  const observed = await reviewWire(request());
  expect(await sendPreparedManagedLocalPain(workspace, plan, install)).toEqual({state:'submit_unconfirmed'});
  expect(await replayState(workspace, install, grant)).toBe('retry_later');
  expect(await roots()).toHaveLength(0);
  wall.mockReturnValue(now + 1000);
  expect(await replayState(workspace, install, grant)).toBe('settled');
  expect(await roots()).toHaveLength(1);
  expect(observed).toEqual({state:'unconfirmed'});
});

it('malformed .pd/config.yaml still denies local-pain-journal authority', async () => {
  fs.writeFileSync(path.join(workspace, '.pd', 'config.yaml'), 'not: [valid: yaml', { mode: 0o600 });
  expect(prepareManagedLocalPain(workspace, { reason, score: 80 }, install)).toBeNull();
  expect(await sendNewLocalCliPain(workspace, { reason, score: 80 }, install)).toEqual({
    state: 'refused',
    reason: 'not_authorized',
  });
  expect(await roots()).toHaveLength(0);
});
