// glossary.ts — 术语表常量(由 glossary.json 逐字复制;运行时不读文件)
//
// 单一术语来源。简报生成提示词、模板兜底、校验器、界面术语替换、可见文本 lint 都应读这一份。
// mode: rewrite=必须改写成 to;tech=技术标识,正文禁止、界面用等宽样式显示;watch=不自动禁止,只提示评审员核对是否用大白话解释过。
import type { GlossaryEntry } from './ownerbrief.js';

export interface OwnerBriefGlossary {
  version: number;
  note: string;
  entries: GlossaryEntry[];
}

export const OWNER_BRIEF_GLOSSARY: OwnerBriefGlossary = {
  version: 1,
  note: '单一术语来源。简报生成提示词、模板兜底、校验器、界面术语替换、可见文本 lint 都应读这一份。mode: rewrite=必须改写成 to;tech=技术标识,正文禁止、界面用等宽样式显示;watch=不自动禁止,只提示评审员核对是否用大白话解释过。',
  entries: [
    { id: 'core-axiom-paren', mode: 'rewrite', pattern: '[（(]\\s*T-\\d+(?:\\s*[/、,，]\\s*T-\\d+)*\\s*[）)]', flags: 'g', to: '', why: '括号里的核心原则编号(T-01 之类)对拥有者没有信息量', evidence: '18 条真实原则里 T-nn 共出现 71 次', from: '括号里的核心原则编号,如(T-01/T-02)' },
    { id: 'core-axiom-list', mode: 'rewrite', pattern: '(?:核心公理\\s*)?T-\\d+(?:\\s*[/、,，]\\s*T-\\d+)*', flags: 'g', to: 'PD 的核心原则', why: '不写编号,写它是什么', evidence: '同上', from: 'T-01、T-02 这类核心原则编号(含前面的“核心公理”)' },
    { id: 'core-axiom-word', mode: 'rewrite', pattern: '核心公理', flags: 'g', to: 'PD 核心原则', why: '侧栏的叫法是“PD 核心原则”', evidence: '控制台侧栏文案', from: '核心公理' },
    { id: 'owner', mode: 'rewrite', pattern: '\\bOwners?\\b', flags: 'gi', to: '拥有者', why: '角色名统一为“拥有者”', evidence: '11 月方案 §4.2;18 条真实原则里 Owner 出现 113 次', from: 'Owner' },
    { id: 'project-lead', mode: 'rewrite', pattern: '项目负责人', flags: 'g', to: '拥有者', why: '控制台现有的替换词与侧栏、设置页不一致', evidence: '审阅卡片实测:Owner 被替换成“项目负责人”,侧栏用“拥有者”', from: '项目负责人' },
    { id: 'you', mode: 'rewrite', pattern: '你(?!们)', flags: 'g', to: '您', why: '对读者统一用“您”', evidence: '11 月方案 §4.2 的决定;zh-CN.json 里“您”99 次、“你”23 次;控制台文案“会先提醒你”', from: '你' },
    { id: 'agent', mode: 'rewrite', pattern: '\\bagents?\\b', flags: 'gi', to: '助手', why: '指拥有者使用的 AI 助手。PD 自己的内部角色另行命名,不在此替换', evidence: '18 条真实原则里 agent/Agent 出现 22 次;审阅卡片现有文案用“助手”', from: 'agent / Agent' },
    { id: 'degraded', mode: 'rewrite', pattern: '\\bdegraded\\b', flags: 'gi', to: '部分功能暂时不可用', why: '11 月方案 §4.2', evidence: '11 月方案', from: 'degraded' },
    { id: 'deferred', mode: 'rewrite', pattern: '\\bdeferred\\b', flags: 'gi', to: '暂缓', why: '11 月方案 §4.2', evidence: '11 月方案', from: 'deferred' },
    { id: 'candidate', mode: 'rewrite', pattern: '\\bcandidates?\\b', flags: 'gi', to: '候选原则', why: '11 月方案 §4.2', evidence: '11 月方案', from: 'candidate' },
    { id: 'pipeline-stage', mode: 'watch', pattern: '\\s*\\bStage\\s+[A-Z]\\b\\s*', flags: 'g', to: '', why: 'PD 内部流水线阶段的标签(Stage A / Stage B),对拥有者没有信息量', evidence: '18 条真实原则里共出现 4 次(Stage B 3 次,Stage A 1 次)', from: 'Stage A / Stage B 之类的流水线阶段标签' },
    { id: 'tech-url', mode: 'tech', pattern: 'https?://[^\\s，。；）)（(]+', flags: 'g', why: '网址。仅当它逐字出现在来源材料里时,才可作为白名单域名保留' },
    { id: 'tech-uuid', mode: 'tech', pattern: '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', flags: 'gi', why: '内部 ID' },
    { id: 'tech-shortid', mode: 'tech', pattern: '\\b(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\\d)[0-9a-f]{8}\\b', flags: 'g', why: '内部 ID 的短写' },
    { id: 'tech-file', mode: 'tech', pattern: '[\\w./\\\\-]+\\.(?:py|ts|tsx|js|mjs|md|json|ya?ml)(?::\\d+(?:[–-]\\d+)?)?', flags: 'g', why: '文件名/行号' },
    { id: 'tech-snake', mode: 'tech', pattern: '\\b[a-z]+(?:_[a-z0-9]+)+\\b', flags: 'g', why: 'snake_case 标识符' },
    { id: 'tech-camel', mode: 'tech', pattern: '\\b[a-z]+[A-Z][A-Za-z]+\\b', flags: 'g', why: 'camelCase 字段名' },
    { id: 'tech-kv', mode: 'tech', pattern: '\\b\\w+=\\w+\\b', flags: 'g', why: 'key=value' },
    { id: 'tech-hash', mode: 'tech', pattern: '#\\d+', flags: 'g', why: 'PR/工单号' },
    { id: 'tech-ruleid', mode: 'tech', pattern: '\\brule-\\d+\\b', flags: 'g', why: '内部规则编号' },
    { id: 'tech-pri', mode: 'tech', pattern: 'PRI-\\d+', flags: 'g', why: '内部工单号' },
    { id: 'w-menjin', mode: 'watch', pattern: '门禁', flags: 'g', hint: '若必须出现,用一句话说明“它拦的是什么”。注意:它也可能是原则本身的主题,不是内部词', evidence: '18 条里出现 24 次,多数是原则内容本身' },
    { id: 'w-gongli', mode: 'watch', pattern: '公理', flags: 'g', hint: '改用“PD 核心原则”并说明是哪一类' },
    { id: 'w-qiyuemian', mode: 'watch', pattern: '契约面', flags: 'g', hint: '改为具体说“哪些约定”(例如“校验顺序、状态含义、字段、编码”)' },
    { id: 'w-tongdao', mode: 'watch', pattern: '通道', flags: 'g', hint: '改为说“以什么方式起作用”(提醒助手 / 检查代码修改 / 仅存档)' },
    { id: 'w-jiangji', mode: 'watch', pattern: '降级', flags: 'g', hint: '改为“部分功能暂时不可用”,并确认含义没变' },
    { id: 'w-bihuan', mode: 'watch', pattern: '闭环', flags: 'g', hint: '改为具体描述' },
    { id: 'w-zhixin', mode: 'watch', pattern: '置信度', flags: 'g', hint: '改为“把握有多大”,并说明依据' },
    { id: 'w-yinguo', mode: 'watch', pattern: '因果链', flags: 'g', hint: '改为“前因后果”' },
    { id: 'w-trace', mode: 'watch', pattern: '\\btrace\\b', flags: 'gi', hint: '改为“行为记录”' },
    { id: 'w-luodi', mode: 'watch', pattern: '落地载体', flags: 'g', hint: '改为“它最终放在哪里起作用”' },
    { id: 'w-guanlian', mode: 'watch', pattern: '原则关联', flags: 'g', hint: '改为“这条规则对应的是哪条原则”' },
  ],
};
