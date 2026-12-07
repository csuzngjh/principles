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
export const OPENCLAW_INGESTION_DISCLOSURE_VERSION = 'oc-2026-12-07';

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
    'PD · OpenClaw 会话学习采集（' + OPENCLAW_INGESTION_DISCLOSURE_VERSION + '）',
    '',
    'PD 是一个行为学习工具：安装它即代表授权它从您的工作方式中学习',
    '（SPEC-PD-ZERO-CONFIG-LEARNING-001，Owner 产品决策 2026-12-07）。',
    '因此会话采集默认开启，无需任何设置。',
    '',
    'PD 只在 OpenClaw 主动投递的 hook 事件里接收当前会话内容，',
    '并把以下内容写入本工作区本机的 trajectory.db，供 Pain 诊断与原则内化使用：',
    '  - 您本人输入的话语（user_turns）',
    '  - 助手的可见回复（assistant_turns）',
    '',
    '数据只存放在您本机的工作区内，用于 PD 的诊断与学习管道。',
    '',
    '随时可以一键撤销：`pd openclaw setup --decline`。撤销会立即清退已入库正文',
    '（trajectory 轮次、blob、治理观察、signal_confirmations 摘录与 pain 链中的宿主正文），并阻止后续采集。',
    '撤销决定会被永久尊重——任何自动机制都不会重新开启采集。',
    '同样地，若您在宿主配置中显式设置 allowConversationAccess=false，该选择也会被永久尊重。',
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
