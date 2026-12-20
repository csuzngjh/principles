/// <reference lib="dom" />
import { ipcRenderer } from 'electron';

// Sandboxed preload for this one packaged page. No functions are exposed to
// page JavaScript, other frames, the Console, a URL, or a host.
if (process.isMainFrame) {
  window.addEventListener('DOMContentLoaded', async () => {
    const field = document.getElementById('draft') as HTMLTextAreaElement;
    const save = document.getElementById('save') as HTMLButtonElement;
    const status = document.getElementById('status');
    const submit = document.getElementById('submit') as HTMLButtonElement;
    const previous = document.getElementById('previous');
    const previousText = document.getElementById('previous-text');
    if (!field || !save || !submit || !status || !previous || !previousText) return;
    let revision: string | null = null;
    let mode = 'empty';
    function apply(view: {state:string;text?:string;revision?:string;previous?:string}): boolean {
      if (!['empty','draft_saved_not_recorded','unconfirmed','recorded','terminal'].includes(view.state)) return false;
      mode = view.state;
      revision = view.revision ?? null;
      field.value = view.text ?? '';
      previous!.hidden = view.previous === undefined;
      previousText!.textContent = view.previous ?? '';
      field.disabled = mode === 'unconfirmed' || mode === 'terminal';
      save.disabled = mode === 'unconfirmed' || mode === 'terminal';
      submit.disabled = mode === 'recorded';
      submit.textContent = mode === 'terminal' ? '另写一条' : mode === 'unconfirmed' ? '继续原提交' : '提交反馈';
      status!.textContent = mode === 'recorded' ? '反馈已记录。若想另记一条，请编辑并保存新草稿。'
        : mode === 'terminal' ? '无法继续确认这条反馈，原文已保留。可以另写一条，不要重报这条。'
        : mode === 'unconfirmed' ? '还不能确认是否记录。可以继续原提交，不用重新填写。'
        : revision === null ? '可以只保存在本机，也可以提交给 PD 记录。' : '草稿已保留，尚未记录。';
      return true;
    }
    try {
      if (!apply(await ipcRenderer.invoke('pd-feedback-draft-read'))) throw new Error();
    } catch {
      status.textContent = '暂时无法读取草稿。';
      return;
    }
    submit.addEventListener('click', async event => {
      if (!event.isTrusted || submit.disabled || !field.value.trim()) return;
      submit.disabled = true;
      save.disabled = true;
      field.disabled = true;
      try {
        const result = await ipcRenderer.invoke('pd-feedback-draft-submit', field.value, revision);
        if (apply(result)) return;
        // If transport failed after stage, reread the same private file, not a fresh plan.
        const latest = await ipcRenderer.invoke('pd-feedback-draft-read');
        if (latest.state === 'unconfirmed' || latest.state === 'recorded' || latest.state === 'terminal') { apply(latest); return; }
      } catch { /* Do not claim success; reopening reads the durable state. */ }
      status.textContent = '未能确认结果。请重新打开此窗口查看，别另报一条。';
    });
    save.addEventListener('click', async event => {
      if (!event.isTrusted || save.disabled || mode === 'unconfirmed') return;
      if (!field.value.trim()) { status.textContent = '请先写下一点反馈。'; return; }
      const text = field.value;
      save.disabled = true;
      try {
        const result = await ipcRenderer.invoke('pd-feedback-draft-save', text, revision);
        if (result.state === 'draft_saved_not_recorded') {
          const current = field.value;
          apply(result);
          if (current !== text) {
            field.value = current;
            status.textContent = '刚才的内容已保存；最新修改尚未保存。';
          }
        } else if (result.state === 'draft_changed') {
          status.textContent = '草稿已变化，未覆盖。请重新打开草稿查看。';
          return;
        } else { status.textContent = '没能保存。当前修改没有提交。'; }
      } catch {
        status.textContent = '无法确认草稿已保存。没有提交反馈。';
      }
      save.disabled = false;
    });
  }, { once: true });
}
