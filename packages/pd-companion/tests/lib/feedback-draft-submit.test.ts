import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createFeedbackDraftWindow, sendFeedbackPrivate } from '../../src/main/feedback-draft-window.js';

const fixture = vi.hoisted(() => ({
  home: '', frame: { url: '' }, handlers: new Map<string, (...args: unknown[]) => unknown>(),
  context: {}, window: { close: () => {} },
}));
vi.mock('electron', () => ({
  app: { getPath: () => fixture.home },
  safeStorage: { isEncryptionAvailable: () => true, encryptString: (x: string) => Buffer.from(x), decryptString: (x: Buffer) => x.toString() },
  dialog: { showMessageBox: async () => ({ response: 0 }) },
  BrowserWindow: class extends EventEmitter {
    destroyed = false;
    webContents = {
      mainFrame: fixture.frame,
      ipc: { handle: (key: string, handler: (...args: unknown[]) => unknown) => fixture.handlers.set(key, handler) },
      session: { setPermissionRequestHandler() {}, webRequest: { onBeforeRequest() {} } },
      setWindowOpenHandler() {}, on() {},
    };
    constructor() {
      super();
      fixture.context = { sender: this.webContents, senderFrame: fixture.frame };
      fixture.window.close = () => this.destroy();
    }
    async loadURL(url: string) { fixture.frame.url = url; }
    isDestroyed() { return this.destroyed; }
    isFocused() { return !this.destroyed; }
    show() {}
    hide() {}
    focus() {}
    destroy() { this.destroyed = true; this.emit('closed'); }
  },
}));

it('only submits explicitly, saves the exact plan before dispatch, and reopens it after an unknown response', async () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  if (!platform) throw new Error('missing runtime platform');
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  fixture.home = mkdtempSync(join(tmpdir(),'pd-local-feedback-window-'));
  for (const name of ['a','b']) {
    mkdirSync(join(fixture.home,name));
    writeFileSync(join(fixture.home,name,'state.db'),'');
  }
  let name = 'a';
  const readScope = () => ({workspaceDir:join(fixture.home,name),stateDbPath:join(fixture.home,name,'state.db')});
  const text = 'Synthetic draft';
  let calls = 0;
  let storedBeforeDispatch = false;
  const wire = vi.fn(async (input: {kind: string}) => {
    if (input.kind === 'prepare') return {state:'prepared',plan:'same original plan'};
    const saved = await invoke('read');
    storedBeforeDispatch = typeof saved === 'object' && saved !== null && Reflect.get(saved,'state') === 'unconfirmed' && !Object.hasOwn(saved,'submission');
    return ++calls === 1 ? null : {state:'recorded'};
  });
  const invoke = (action: string, ...args: unknown[]) => fixture.handlers.get('pd-feedback-draft-'+action)?.(fixture.context,...args);
  try {
    await createFeedbackDraftWindow(readScope,wire).open();
    expect(await invoke('read')).toEqual({state:'empty'});
    await invoke('save',text,null);
    const draft = await invoke('read');
    expect(draft).toMatchObject({state:'draft_saved_not_recorded',text});
    expect(wire).not.toHaveBeenCalled();
    if (typeof draft !== 'object' || draft === null) throw new Error('draft absent');
    const revision: unknown = Reflect.get(draft,'revision');
    name = 'b';
    expect(await invoke('submit',text,revision)).toEqual({state:'draft_changed'});
    expect(wire).not.toHaveBeenCalled();
    name = 'a';
    const pending = await invoke('submit',text,revision);
    expect(pending).toMatchObject({state:'unconfirmed',text});
    expect(storedBeforeDispatch).toBe(true);
    fixture.window.close();
    await createFeedbackDraftWindow(readScope,wire).open();
    const reopened = await invoke('read');
    expect(reopened).toEqual(pending);
    if (typeof reopened !== 'object' || reopened === null) throw new Error('pending absent');
    const reopenedRevision: unknown = Reflect.get(reopened,'revision');
    expect(await invoke('submit',text,reopenedRevision)).toMatchObject({state:'recorded',text});
    expect(wire.mock.calls).toEqual([[{kind:'prepare',text}],[{kind:'send',plan:'same original plan'}],[{kind:'send',plan:'same original plan'}]]);
  } finally {
    fixture.window.close();
    rmSync(fixture.home,{recursive:true,force:true});
    Object.defineProperty(process,'platform',platform);
  }
});

it('decodes a real child stdout reply once across a multibyte boundary', async () => {
  const directory = mkdtempSync(join(tmpdir(),'pd-feedback-utf8-'));
  try {
    const file = join(directory,'fixture.cjs');
    writeFileSync(file,`process.stdin.resume();
process.stdin.on('end', () => {
  const json=Buffer.from(JSON.stringify({state:'prepared',plan:'中文反馈'}));
  const mark=json.indexOf(Buffer.from('中'))+1;
  process.stdout.write(json.subarray(0,mark));
  setTimeout(() => process.stdout.end(json.subarray(mark)),100);
});`);
    expect(await sendFeedbackPrivate(file,directory,{kind:'prepare',text:'中文反馈'}))
      .toEqual({state:'prepared',plan:'中文反馈'});
  } finally { rmSync(directory,{recursive:true,force:true}); }
});
