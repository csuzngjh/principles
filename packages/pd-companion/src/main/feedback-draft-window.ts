import { app, BrowserWindow, safeStorage, dialog, type IpcMainInvokeEvent } from 'electron';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { localFeedbackDraftStore, type LocalDraftScopeReader } from '../lib/local-feedback-draft.js';

const page = '<meta charset=utf-8><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; base-uri \'none\'; form-action \'none\'"><title>记一条反馈</title><h1>记一条反馈</h1><label for="draft">只写你想保留的反馈</label><p><textarea id="draft" maxlength="500" rows="8" cols="60" disabled></textarea></p><button id="save" type="button" disabled>保存草稿</button> <button id="submit" type="button" disabled>提交反馈</button><p id="status" role="status">正在打开草稿…</p><details id="previous" hidden><summary>查看上一条未确认反馈</summary><pre id="previous-text"></pre></details>';

type WireRequest = {kind:'prepare';text:string} | {kind:'send';plan:string};
type FeedbackWire = (request: WireRequest) => Promise<unknown>;

export function sendFeedbackPrivate(entry: string, workspace: string, request: WireRequest): Promise<unknown> {
  return new Promise((resolve) => {
    const child = spawn('node', [entry, '--companion-local-feedback-stdio'], {stdio:['pipe','pipe','ignore'], windowsHide:true});
    let size = 0;
    const chunks: Buffer[] = [];
    const timeout = setTimeout(() => { child.kill(); resolve(null); }, 10_000);
    const done = (result: unknown) => { clearTimeout(timeout); resolve(result); };
    child.once('error', () => done(null));
    child.stdin.on('error', () => done(null));
    child.stdout.on('data', (data: Buffer) => {
      size += data.length;
      if (size > 8192) { child.kill(); done(null); return; }
      chunks.push(data);
    });
    child.once('close', (code) => {
      if (code !== 0) { done(null); return; }
      try { done(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { done(null); }
    });
    child.stdin.end(JSON.stringify({...request,workspace}));
  });
}

function wireState(value: unknown): unknown {
  return typeof value === 'object' && value !== null ? Reflect.get(value,'state') : null;
}

/** This window has only a draft editor and one explicit managed manual action. */
export function createFeedbackDraftWindow(readScope: LocalDraftScopeReader, wire: FeedbackWire) {
  let current: BrowserWindow | undefined;
  let bindingStillCurrent: (() => boolean) | undefined;

  function hideIfBindingChanged(): boolean {
    if (!current || current.isDestroyed() || bindingStillCurrent?.() === true) return false;
    current.hide();
    return true;
  }

  let choosing = false;
  function makeStore() {
    return localFeedbackDraftStore(app.getPath('userData'), readScope, {
      available: () => process.platform === 'win32' && safeStorage.isEncryptionAvailable(),
      encrypt: (value) => safeStorage.encryptString(value),
      decrypt: (value) => safeStorage.decryptString(value),
    });
  }

  async function open() {
    if (choosing) return;
    let prechecked: ReturnType<typeof makeStore> | undefined;
    if (current && !current.isDestroyed()) {
      const old = current;
      if (hideIfBindingChanged()) {
        const incoming = makeStore();
        if (incoming.read().state === 'unavailable') {
          await dialog.showMessageBox({ type: 'info', message: '当前工作区暂时无法打开草稿',
            detail: '旧窗口已隐藏，未清除未保存的文字。切回原工作区后可继续。' });
          return;
        }
        choosing = true;
        let decision: number;
        try {
          const result = await dialog.showMessageBox({
            type: 'warning', message: '要打开当前工作区的草稿吗？',
            detail: '关闭旧窗口仅放弃其中尚未保存的修改，不会删除已保存的草稿。',
            buttons: ['保留旧窗口', '关闭旧窗口并打开当前'], defaultId: 0, cancelId: 0,
          });
          decision = result.response;
        } finally { choosing = false; }
        if (decision !== 1 || current !== old || old.isDestroyed()) return;
        if (incoming.read().state === 'unavailable') {
          await dialog.showMessageBox({ type: 'info', message: '当前工作区已变化',
            detail: '没有关闭旧窗口，也没有更改任何草稿。请重新打开再试。' });
          return;
        }
        old.destroy();
        prechecked = incoming;
      } else {
        old.show();
        old.focus();
        return;
      }
    }
    const store = prechecked ?? makeStore();
    if (store.read().state === 'unavailable') {
      await dialog.showMessageBox({ type: 'info', message: '暂时不能打开草稿', detail: '请确认 PD 已打开当前工作区，且本机可安全保存草稿。没有保存或提交任何内容。' });
      return;
    }
    const target = 'data:text/html;charset=utf-8,' + encodeURIComponent(page);
    const window = new BrowserWindow({
      width: 570, height: 440, show: false,
      webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true, partition: 'pd-feedback-draft',
        preload: fileURLToPath(new URL('../feedback-draft-preload.cjs', import.meta.url)) },
    });
    current = window;
    bindingStillCurrent = () => store.isCurrentBinding();
    window.on('focus', hideIfBindingChanged);
    const contents = window.webContents;
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', event => event.preventDefault());
    contents.on('will-frame-navigate', event => event.preventDefault());
    contents.on('will-redirect', event => event.preventDefault());
    contents.session.setPermissionRequestHandler((_request, _permission, callback) => callback(false));
    contents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*', 'ftp://*/*'] }, (_details, callback) => callback({ cancel: true }));
    const authorized = (event: IpcMainInvokeEvent) =>
      !window.isDestroyed() && current === window && event.sender === contents
      && event.senderFrame === contents.mainFrame && event.senderFrame?.url === target;
    contents.ipc.handle('pd-feedback-draft-read', (event, ...unexpected: unknown[]) =>
      authorized(event) && unexpected.length === 0 ? store.read() : { state: 'unavailable' });
    contents.ipc.handle('pd-feedback-draft-save', (event, ...args: unknown[]) => {
      const [text, revision] = args;
      return authorized(event) && window.isFocused() && args.length === 2 && typeof text === 'string'
        && (revision === null || (typeof revision === 'string' && revision.length === 36))
        ? store.saveExplicitText(text, revision) : { state: 'unavailable' };
    });
    let submitting = false;
    contents.ipc.handle('pd-feedback-draft-submit', async (event, ...args: unknown[]) => {
      const [text, revision] = args;
      if (submitting || !authorized(event) || !window.isFocused() || args.length !== 2
        || typeof text !== 'string' || !text.trim() || text.length > 500
        || (revision !== null && typeof revision !== 'string')) return {state:'unavailable'};
      submitting = true;
      try {
        let prior = store.readInternal();
        if (prior.state === 'unavailable' || (prior.state === 'empty' ? null : prior.revision) !== revision) return {state:'draft_changed'};
        if (prior.state === 'recorded') return store.read();
        if (prior.state === 'terminal') return store.archiveTerminal(prior.revision);
        if (prior.state !== 'unconfirmed') {
          const prepared = await wire({kind:'prepare',text});
          const plan: unknown = typeof prepared === 'object' && prepared !== null ? Reflect.get(prepared,'plan') : null;
          if (!authorized(event) || !window.isFocused() || wireState(prepared) !== 'prepared'
            || typeof plan !== 'string' || plan.length === 0 || plan.length > 4608) return {state:'unavailable'};
          const staged = store.stageSubmit(text,revision,plan);
          if (staged.state !== 'unconfirmed') return staged;
          prior = store.readInternal();
        }
        if (prior.state !== 'unconfirmed' || prior.submission?.stage !== 'unconfirmed') return {state:'unavailable'};
        const outcome = await wire({kind:'send',plan:prior.submission.plan});
        if (wireState(outcome) === 'recorded') store.markRecorded(prior.text,prior.revision);
        else if (wireState(outcome) === 'terminal') store.markTerminal(prior.text,prior.revision);
        return store.read();
      } catch { return {state:'unavailable'}; }
      finally { submitting = false; }
    });
    window.on('closed', () => { if (current === window) { current = undefined; bindingStillCurrent = undefined; } });
    try { await window.loadURL(target); if (!window.isDestroyed() && !hideIfBindingChanged()) window.show(); }
    catch { if (!window.isDestroyed()) window.destroy(); }
  }
  return { open, hideIfBindingChanged };
}
