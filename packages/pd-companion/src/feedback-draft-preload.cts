/// <reference lib="dom" />
import { ipcRenderer } from 'electron';

// Sandboxed preload for this one packaged page. No functions are exposed to
// page JavaScript, other frames, the Console, a URL, or a host.
if (process.isMainFrame) {
  window.addEventListener('DOMContentLoaded', async () => {
    const field = document.getElementById('draft') as HTMLTextAreaElement;
    const save = document.getElementById('save') as HTMLButtonElement;
    const status = document.getElementById('status');
    if (!field || !save || !status) return;
    let revision: string | null = null;
    try {
      const initial = await ipcRenderer.invoke('pd-feedback-draft-read');
      if (initial.state !== 'empty' && initial.state !== 'draft_saved_not_recorded') throw new Error();
      if (initial.state === 'draft_saved_not_recorded') {
        field.value = initial.text;
        revision = initial.revision;
      }
      field.disabled = false;
      save.disabled = false;
      status.textContent = revision === null ? '只保存在这台电脑，不会提交。' : '草稿已保留，尚未记录。';
    } catch {
      status.textContent = '暂时无法读取草稿。';
      return;
    }
    save.addEventListener('click', async event => {
      if (!event.isTrusted || save.disabled) return;
      if (!field.value.trim()) { status.textContent = '请先写下一点反馈。'; return; }
      const text = field.value;
      save.disabled = true;
      try {
        const result = await ipcRenderer.invoke('pd-feedback-draft-save', text, revision);
        if (result.state === 'draft_saved_not_recorded') {
          revision = result.revision;
          status.textContent = field.value === text ? '草稿已保留，尚未记录。' : '刚才的内容已保存；最新修改尚未保存。';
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
