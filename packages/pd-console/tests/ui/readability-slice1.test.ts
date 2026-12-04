// SPEC-PD-CONSOLE-READABILITY-002: copy and presentation cases not covered by the browser journey.
import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as nodePath from "node:path";

function readSource(relative: string): string {
  return fs.readFileSync(nodePath.join(__dirname, relative), "utf-8");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getOwnRecord(obj: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
  return Object.hasOwn(obj, key) && isRecord(obj[key]) ? obj[key] : undefined;
}

function getOwnString(obj: Record<string, unknown>, key: string): string | undefined {
  return Object.hasOwn(obj, key) && typeof obj[key] === "string" ? (obj[key] as string) : undefined;
}

function loadLocale(file: string): {
  focus: Record<string, unknown>;
  ownerDecision: Record<string, unknown>;
  principlesDetail: Record<string, unknown>;
} {
  const root: unknown = JSON.parse(fs.readFileSync(nodePath.join(__dirname, "../../src/ui/i18n", file), "utf-8"));
  if (!isRecord(root)) throw new Error(`Expected JSON object: ${file}`);
  const pages = getOwnRecord(root, "pages");
  const focus = pages ? getOwnRecord(pages, "focus") ?? {} : {};
  const ownerDecision = getOwnRecord(focus, "ownerDecision") ?? {};
  const principles = pages ? getOwnRecord(pages, "principles") ?? {} : {};
  const principlesDetail = getOwnRecord(principles, "detail") ?? {};
  return { focus, ownerDecision, principlesDetail };
}

const en = loadLocale("en.json");
const zh = loadLocale("zh-CN.json");

// ── R5：审批数量标签口径 ────────────────────────────────────────────────────

describe("切片1 R5 — 审批记录数不得称为行为证据", () => {
  it("zh evidenceSummary 称「审批记录」且不称「证据」", () => {
    const value = getOwnString(zh.focus, "evidenceSummary");
    expect(value).toBeDefined();
    expect(value).toContain("审批记录");
    expect(value).not.toContain("证据");
    expect((value ?? "").match(/\{\{count\}\}/g)).toHaveLength(1);
  });

  it("en evidenceSummary 称「Approval records」且不称「Evidence」", () => {
    const value = getOwnString(en.focus, "evidenceSummary");
    expect(value).toBeDefined();
    expect(value).toContain("Approval records");
    expect(value).not.toContain("Evidence");
    expect((value ?? "").match(/\{\{count\}\}/g)).toHaveLength(1);
  });

});

// ── R6：操作名称（旧「编辑」→「替换待审版本」） ─────────────────────────────

describe("切片1 R6 — 「编辑」称谓改为「替换待审版本」", () => {
  const editKeys = ["editAction", "confirmEdit", "editReasonLabel", "editSucceeded", "editFailed"] as const;

  it("zh focus 编辑族 key 不再出现「编辑」称谓且动作名为「替换待审版本」", () => {
    expect(getOwnString(zh.focus, "editAction")).toBe("替换待审版本");
    expect(getOwnString(zh.focus, "confirmEdit")).toBe("确认替换");
    for (const key of editKeys) {
      const value = getOwnString(zh.focus, key);
      expect(value, `zh.pages.focus.${key}`).toBeDefined();
      expect(value, `zh.pages.focus.${key} 不得再称「编辑」`).not.toContain("编辑");
    }
  });

  it("en focus 编辑族 key 改为 replacement 语义", () => {
    expect(getOwnString(en.focus, "editAction")).toBe("Replace pending version");
    expect(getOwnString(en.focus, "confirmEdit")).toBe("Confirm replacement");
    for (const key of editKeys) {
      const value = getOwnString(en.focus, key);
      expect(value, `en.pages.focus.${key}`).toBeDefined();
      expect(value, `en.pages.focus.${key} 不得再称 Edit`).not.toMatch(/\bEdit\b/);
    }
  });

  it("zh/en principle detail 编辑族 key 同步替换语义", () => {
    expect(getOwnString(zh.principlesDetail, "editAction")).toBe("替换待审版本");
    expect(getOwnString(en.principlesDetail, "editAction")).toBe("Replace pending version");
    for (const key of ["confirmEdit", "editReasonLabel", "editSucceeded", "editFailed"] as const) {
      expect(getOwnString(zh.principlesDetail, key), `zh.detail.${key}`).not.toContain("编辑");
      expect(getOwnString(en.principlesDetail, key), `en.detail.${key}`).not.toMatch(/\bEdit\b/);
    }
  });

  it("artifactUnavailableNote 指引用「替换待审版本」入口", () => {
    const zhValue = getOwnString(zh.focus, "artifactUnavailableNote");
    expect(zhValue).toContain("替换待审版本");
    expect(zhValue).not.toContain("「编辑」");
    const enValue = getOwnString(en.focus, "artifactUnavailableNote");
    expect(enValue).not.toMatch(/\bedit section\b/i);
  });

  it("unlinkedCandidateNote 引导按「审批记录」判断（与重命名后的标签一致）", () => {
    const zhValue = getOwnString(zh.focus, "unlinkedCandidateNote");
    expect(zhValue).toContain("审批记录");
    expect(zhValue).not.toContain("证据摘要");
    const enValue = getOwnString(en.focus, "unlinkedCandidateNote");
    expect(enValue).not.toMatch(/evidence summary/i);
  });
});

// ── R2/R3：标题/正文分层与换行保留 ─────────────────────────────────────────

describe("切片1 R2/R3 — 标题/正文分层与换行保留", () => {
  it("正文/标题预览按码点截断，不使用 UTF-16 slice（避免孤立代理项显示为替换字符）", () => {
    const detail = readSource("../../src/ui/pages/principles/PrincipleDetailPage.tsx");
    expect(detail).toContain("truncateByCodePoints(learnedText, 240)");
    expect(detail).not.toContain("learnedText.slice(0, 240)");

    const reading = readSource("../../src/ui/pages/focus/ApprovalSubjectReading.tsx");
    expect(reading).toContain("truncateByCodePoints(bodyText, 240)");
    expect(reading).not.toContain("bodyText.slice(0, 240)");

    const list = readSource("../../src/ui/pages/principles/PrinciplesPage.tsx");
    expect(list).toContain("truncateByCodePoints(p.text, 80)");
    expect(list).not.toContain("p.text.slice(0, 80)");
  });
});

// ── R7：去重 ────────────────────────────────────────────────────────────────

describe("切片1 R7 — 去除重复展示", () => {
  it("Principles 列表「形成依据」不再粘贴候选描述（ag?.candidateDescription）", () => {
    const src = readSource("../../src/ui/pages/principles/PrinciplesPage.tsx");
    expect(src).not.toContain("ag?.candidateDescription");
    expect(src).not.toContain('t("principles.blockBasisFallback")');
  });

});

// ── R4：检查码渐进披露 ──────────────────────────────────────────────────────

describe("切片1 R4 — OwnerDecisionCard 检查码渐进披露", () => {
  it("deterministicChecks 裸 chip 进入折叠 details，标签走 i18n（双语）", () => {
    const src = readSource("../../src/ui/pages/focus/OwnerDecisionCard.tsx");
    expect(src).toMatch(/<details[^>]*>/);
    const around = src.slice(src.indexOf("deterministicChecks") - 600, src.indexOf("deterministicChecks") + 600);
    expect(around).toContain("<details");
    expect(around).toContain("checksDisclosure");

    const zhLabel = getOwnString(zh.ownerDecision, "checksDisclosure");
    const enLabel = getOwnString(en.ownerDecision, "checksDisclosure");
    expect(typeof zhLabel).toBe("string");
    expect((zhLabel ?? "").length).toBeGreaterThan(2);
    expect(typeof enLabel).toBe("string");
    expect((enLabel ?? "").length).toBeGreaterThan(2);
  });
});

// ── R1：模型源码字符串字面量无 U+FFFD ─────────────────────────────────────

describe("切片1 R1 — 模型源码字符串字面量不再注入替换字符", () => {
});
