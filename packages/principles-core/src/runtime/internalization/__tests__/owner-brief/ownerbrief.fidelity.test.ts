/**
 * 提示词与术语表常量的逐字保真检查。
 *
 * prompts.ts / glossary.ts 是从 artifacts 下的 prompts/*.md 与 glossary.json 复制成的 TS 常量(运行时不读文件)。
 * 本文件校验:
 *   - 无需外部文件(始终运行):占位符与 renderPrompt 的约定一致,渲染后无残留;
 *   - 需要源文件(未设置则 skip):TS 常量与源 .md / .json 去掉转义后逐字相同。
 *
 * 源文件目录由环境变量给出,二选一:
 *   OWNER_BRIEF_SRC      含 glossary.json 与 prompts/ 的目录(优先);
 *   OWNER_BRIEF_FIXTURE  principles.json 的路径,取其上两级目录(…/fixtures/principles.json → …/)作为源目录。
 * PowerShell:  $env:OWNER_BRIEF_SRC = 'D:\path\to\artifacts\owner-brief'
 * bash:        OWNER_BRIEF_SRC=/path/to/artifacts/owner-brief npx vitest run <本目录>
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { compileGlossary, renderPrompt } from '../../owner-brief/ownerbrief.js';
import { OWNER_BRIEF_GLOSSARY } from '../../owner-brief/glossary.js';
import { BRIEFER_SYSTEM_PROMPT, BRIEF_REVIEWER_SYSTEM_PROMPT } from '../../owner-brief/prompts.js';

const srcDir = process.env.OWNER_BRIEF_SRC
  ?? (process.env.OWNER_BRIEF_FIXTURE ? path.resolve(path.dirname(process.env.OWNER_BRIEF_FIXTURE), '..') : undefined);

/** renderPrompt 认识的占位符(见其实现)。提示词里出现别的占位符,说明复制或模板有问题。 */
const KNOWN_PLACEHOLDERS = new Set([
  'TERM_TABLE', 'WATCH_LIST', 'LIMITS', 'L_CLAIM', 'L_LEAD', 'L_POINT', 'L_AFTER', 'L_RISK', 'L_REASON',
  'L_POINTS', 'L_ORD', 'L_TOTAL', 'L_FIRST', 'L_FIRST_HARD',
]);

describe('提示词常量(无需外部文件)', () => {
  it('占位符都是 renderPrompt 认识的,渲染后没有残留', () => {
    const used = new Set([...BRIEFER_SYSTEM_PROMPT.matchAll(/\{\{([A-Z_]+)\}\}/g)].map((m) => m[1]));
    expect(used.size).toBeGreaterThan(0);
    for (const name of used) expect(KNOWN_PLACEHOLDERS.has(name ?? ''), `未知占位符 {{${name}}}`).toBe(true);
    const rendered = renderPrompt(BRIEFER_SYSTEM_PROMPT, compileGlossary(OWNER_BRIEF_GLOSSARY));
    expect(rendered).not.toMatch(/\{\{[A-Z_]+\}\}/);
  });
  it('评审员提示词不含占位符(原样使用,不经 renderPrompt)', () => {
    expect((/\{\{[A-Z_]+\}\}/.exec(BRIEF_REVIEWER_SYSTEM_PROMPT))?.[0]).toBeUndefined();
  });
  it('常量里没有被转义漏掉的痕迹:反引号按字面保留,没有残留的转义反斜杠或回车', () => {
    expect(BRIEFER_SYSTEM_PROMPT).toContain('`facts.enforcement`');
    expect(BRIEF_REVIEWER_SYSTEM_PROMPT).toContain('`verdict`');
    for (const prompt of [BRIEFER_SYSTEM_PROMPT, BRIEF_REVIEWER_SYSTEM_PROMPT]) {
      expect(prompt).not.toContain('\\`');
      expect(prompt).not.toContain('\r');
    }
  });
});

const fidelity = srcDir ? describe : describe.skip;
fidelity('提示词与术语表保真(需 OWNER_BRIEF_SRC 或 OWNER_BRIEF_FIXTURE)', () => {
  const dir = srcDir ?? '';
  it.each([
    ['BRIEFER_SYSTEM_PROMPT', 'briefer.system.md', BRIEFER_SYSTEM_PROMPT],
    ['BRIEF_REVIEWER_SYSTEM_PROMPT', 'brief-reviewer.system.md', BRIEF_REVIEWER_SYSTEM_PROMPT],
  ])('%s 与 prompts/%s 逐字相同(字符串与字节)', (_constName, fileName, constant) => {
    const bytes = fs.readFileSync(path.join(dir, 'prompts', fileName));
    expect(constant).toBe(bytes.toString('utf8'));
    expect(Buffer.compare(Buffer.from(constant, 'utf8'), bytes)).toBe(0);
  });
  it('OWNER_BRIEF_GLOSSARY 与 glossary.json 完全一致(含键顺序以外的全部内容)', () => {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(dir, 'glossary.json'), 'utf8'));
    expect(OWNER_BRIEF_GLOSSARY).toStrictEqual(parsed);
  });
});
