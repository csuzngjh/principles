/**
 * Canonical conversation-ingestion disclosure versions and Owner-facing text.
 *
 * Consent is valid only when it binds to the disclosure text the Owner was
 * actually shown. CLI and Console therefore must share this one module rather
 * than keeping independent version strings or paraphrased disclosure bodies.
 */
import {
  CODEX_INGESTION_DISCLOSURE_VERSION,
  getCodexIngestionDisclosureText,
} from '../codex-disclosure.js';
import type { ConversationConsentHostKind } from './consent.js';

export { CODEX_INGESTION_DISCLOSURE_VERSION };

export const WORKBUDDY_INGESTION_DISCLOSURE_VERSION = 'wb-2026-11-11';
export const OPENCLAW_INGESTION_DISCLOSURE_VERSION = 'oc-2026-11-29';

export const CONVERSATION_INGESTION_DISCLOSURE_VERSION_BY_HOST: Readonly<Record<ConversationConsentHostKind, string>> = {
  codex: CODEX_INGESTION_DISCLOSURE_VERSION,
  workbuddy: WORKBUDDY_INGESTION_DISCLOSURE_VERSION,
  openclaw: OPENCLAW_INGESTION_DISCLOSURE_VERSION,
};

export function getWorkbuddyIngestionDisclosureText(): string {
  return [
    'PD · WorkBuddy 会话采集授权（' + WORKBUDDY_INGESTION_DISCLOSURE_VERSION + '）',
    '',
    '开启后，PD 会在每次会话结束时读取 WorkBuddy 在本机写下的会话转录',
    '(~/.workbuddy/projects/<项目>/<会话ID>.jsonl)，并把以下内容写入本工作区的',
    'trajectory.db（governance_observations 表），供 Pain 诊断与原则内化的数据管道使用：',
    '  - 您本人输入的话语（仅 <user_query> 内的文本）',
    '  - 助手的可见回复、推理记录、工具调用名称与结果状态',
    '不会采集：宿主注入的 system-reminder 上下文（系统提示、身份文件、工具声明、',
    '连接器状态等）。解码器只从 <user_query> 结构化边界投影 Owner 原话；',
    '无法确认该边界时，该条记录标记为 partial 且不写入原文（fail-closed，宁缺毋滥）。',
    '',
    '采集受三道门约束：host.workbuddy + workbuddy_conversation_ingestion + 本同意记录',
    '(decision=granted)。默认关闭；任一门关闭时 PD 不会打开任何转录文件（零读取）。',
    '',
    '随时可用 `pd workbuddy setup --decline` 撤销；撤销只影响后续采集，',
    '已入库数据按既有的保留策略处理。',
  ].join('\n');
}

export function getOpenclawIngestionDisclosureText(): string {
  return [
    'PD · OpenClaw 会话采集授权（' + OPENCLAW_INGESTION_DISCLOSURE_VERSION + '）',
    '',
    '开启后，PD 只在 OpenClaw 主动投递的 hook 事件里接收当前会话内容，',
    '并把以下内容写入本工作区的 trajectory.db，供 Pain 诊断与原则内化使用：',
    '  - 您本人输入的话语（user_turns）',
    '  - 助手的可见回复（assistant_turns）',
    '',
    '采集受两道门约束，缺一不可（fail-closed）：',
    '  1. 宿主配置 plugins.entries.principles-disciple.hooks.allowConversationAccess = true',
    '  2. 本同意记录 decision=granted（pd openclaw setup --accept）',
    '',
    '任一门不满足时，PD 只保留会话轮次事实（不含任何正文），不写入、不读取任何对话正文。',
    '',
    '随时可用 `pd openclaw setup --decline` 撤销；撤销会立即清退已入库正文',
    '（trajectory 轮次、blob、治理观察、signal_confirmations 摘录与 pain 链中的宿主正文），并阻止后续采集。',
    '',
    '共享工作区例外：若同一 workspace 还有其他宿主（如 WorkBuddy）保持授权，',
    '宿主不可归属的轮次/摘录表会被保留（见 sweep 报告 skipped 列表），仅清退可归属部分。',
  ].join('\n');
}

/**
 * Owner-facing disclosure text for one host. The returned text always carries
 * the exact version it represents so the persisted consent record can be
 * audited against what was displayed.
 */
export function getConversationIngestionDisclosureText(hostKind: ConversationConsentHostKind): string {
  if (hostKind === 'workbuddy') return getWorkbuddyIngestionDisclosureText();
  if (hostKind === 'openclaw') return getOpenclawIngestionDisclosureText();
  return [
    `PD · Codex 会话采集授权（${CODEX_INGESTION_DISCLOSURE_VERSION}）`,
    '',
    getCodexIngestionDisclosureText('zh'),
  ].join('\n');
}
