/**
 * Size guard — truncates prompt injection to stay within budget.
 *
 * Architecture: this function receives the three prompt components separately
 * (matching how the plugin calls it — in-place modification of prependSystemContext,
 * prependContext, appendSystemContext). It returns an object with the stripped
 * components so the caller can reassemble.
 *
 * Priority stripping order (diagnosticianMode):
 *   1. project_context (always stripped first when over limit)
 *   1.5. intent_block (PRI-467: always stripped, sits between project_context and thinking_os)
 *   2. thinking_os (only in diag mode)
 *   3. reflection_log (only in diag mode)
 *   4. reason: line truncation (only in diag mode, when reason: line > 129 chars)
 *   5. fallback: only replaces appendSystemContext — prependSystemContext and
 *      prependContext are ALWAYS preserved (matching plugin behavior)
 *
 * Budget: `options.totalBudgetChars` when the caller resolved a model-aware
 * principle budget (PRI-1065: principle budget + background allowance), else
 * the legacy 9000 constant.
 *
 * Phase: PRI-75 Prompt Injection SDK Migration Phase 1
 */

import { PROMPT_TOTAL_INJECTION_FALLBACK_CHARS } from '../runtime/activation/prompt-budget-policy.js';
import type { SizeGuardOptions, TruncateResult } from './types.js';

/**
 * PRI-1065: legacy fallback ONLY. Production callers pass
 * `SizeGuardOptions.totalBudgetChars` (= model-aware principle budget +
 * background allowance) so the ceiling grows with the model window instead
 * of squeezing background blocks out of a fixed total.
 *
 * PRI-1066: derived from the ONE budget authority above instead of a frozen
 * 9000 — the fallback total moves with `PROMPT_BUDGET_FALLBACK_CHARS`, so a
 * policy recalibration cannot leave this call site behind.
 */
const DEFAULT_BUDGET = PROMPT_TOTAL_INJECTION_FALLBACK_CHARS;

/**
 * Replaces the first `<open>…<close>` block with `replacement`.
 *
 * Equivalent to `new RegExp('<open>[\\s\\S]*?<close>')`, but linear in the input
 * length: a lazy `[\s\S]*?` re-scans the remainder from every `<open>`
 * occurrence when no closing tag follows, which is quadratic on adversarial
 * prompt text built from repeated opening tags.
 */
function replaceFirstDelimitedBlock(
  text: string,
  block: { readonly open: string; readonly close: string; readonly replacement: string },
): string {
  const start = text.indexOf(block.open);
  if (start === -1) return text;
  const end = text.indexOf(block.close, start + block.open.length);
  if (end === -1) return text;
  return text.slice(0, start) + block.replacement + text.slice(end + block.close.length);
}

function stripLastDirectiveBlock(text: string): { next: string; removed: boolean } {
  const closeTag = '</directive>';
  const closeIdx = text.lastIndexOf(closeTag);
  if (closeIdx === -1) return { next: text, removed: false };
  const openIdx = text.lastIndexOf('<directive', closeIdx);
  if (openIdx === -1) return { next: text, removed: false };

  let removeStart = openIdx;
  if (removeStart > 0 && text[removeStart - 1] === '\n') {
    removeStart -= 1;
  }
  const removeEnd = closeIdx + closeTag.length;
  const remaining = text.slice(0, removeStart) + text.slice(removeEnd);
  if (!remaining.includes(closeTag)) {
    return { next: '', removed: true };
  }
  return { next: remaining, removed: true };
}

/**
 * Truncates the combined prompt injection to fit within budget.
 *
 * Receives the three prompt components separately (prependSystemContext,
 * prependContext, appendSystemContext) plus optional 4th slot `options.appendContext`
 * to allow exact-content replacement and proper fallback behavior (preserving
 * prependSystemContext + prependContext).
 *
 * @param prependSystemContext - Fixed system identity block
 * @param prependContext - Dynamic directives block
 * @param appendSystemContext - Principles + Thinking OS + reflection_log + project_context
 * @param options - Size guard options (diagnosticianMode, blocks, optional appendContext)
 * @returns Stripped prompt components + truncation log
 */
// eslint-disable-next-line @typescript-eslint/max-params
export function truncateInjectionToBudget(
  prependSystemContext: string,
  prependContext: string,
  appendSystemContext: string,
  options?: SizeGuardOptions,
): TruncateResult {
  const inDiagMode = options?.diagnosticianMode ?? false;
  const blocks = options?.blocks;
  const budget = options?.totalBudgetChars ?? DEFAULT_BUDGET;
  const hasAppendContext = options?.appendContext !== undefined;

  let ps = prependSystemContext;
  let pc = prependContext;
  let ac = appendSystemContext;
  let appCtx = options?.appendContext ?? '';
  const truncationLog: string[] = [];

  const computeTotal = () => ps.length + pc.length + ac.length + appCtx.length;
  const buildResult = (truncated: boolean): TruncateResult => ({
    prependSystemContext: ps,
    prependContext: pc,
    appendSystemContext: ac,
    ...(hasAppendContext ? { appendContext: appCtx } : {}),
    truncated,
    truncationLog,
  });

  let totalSize = computeTotal();

  if (totalSize <= budget) {
    return buildResult(false);
  }

  // Step 1 — strip project_context (largest, lowest priority)
  // Uses exact content replacement when block content is provided (matching plugin behavior)
  if (blocks?.projectContextContent && ac.includes('<project_context>')) {
    const marker = `<project_context>\n${blocks.projectContextContent}\n</project_context>`;
    if (ac.includes(marker)) {
      ac = ac.replace(marker, '<project_context>\n[stripped: project_context]\n</project_context>');
      truncationLog.push('project_context');
      totalSize = computeTotal();
    }
  } else if (ac.includes('<project_context>')) {
    // Fallback: locate the block markers when exact content not provided
    ac = replaceFirstDelimitedBlock(ac, {
      open: '<project_context>',
      close: '</project_context>',
      replacement: '<project_context>\n[stripped: project_context]\n</project_context>',
    });
    truncationLog.push('project_context');
    totalSize = computeTotal();
  }

  // Exit early if within budget
  if (totalSize <= budget) {
    return buildResult(true);
  }

  // Step 1.5 — strip intent_block (PRI-467 / INTENT-ACTIVATION-V2 §4.2: always
  // strippable, not gated on diag mode). Exact-match replacement when content
  // is provided; fallback spans <intent_anchor>…</intent_friction> (legacy) or
  // <intent_anchor>…</intent_doc> (compact) and records truncation only when
  // text was actually removed.
  if (blocks?.intentBlockContent && ac.includes('<intent_anchor>')) {
    if (ac.includes(blocks.intentBlockContent)) {
      ac = ac.replace(blocks.intentBlockContent, '[stripped: intent_block]');
      truncationLog.push('intent_block');
      totalSize = computeTotal();
    }
  } else if (ac.includes('<intent_anchor>')) {
    const closeTag = ac.includes('</intent_friction>') ? '</intent_friction>' : '</intent_doc>';
    const nextAc = replaceFirstDelimitedBlock(ac, {
      open: '<intent_anchor>',
      close: closeTag,
      replacement: '[stripped: intent_block]',
    });
    if (nextAc !== ac) {
      ac = nextAc;
      truncationLog.push('intent_block');
      totalSize = computeTotal();
    }
  }

  if (totalSize <= budget) {
    return buildResult(true);
  }

  // Step 1.75 — strip lowest-ranked dynamic directives from appendContext one whole block at a time
  // (SPEC-PD-OPENCLAW-DUAL-SLOT-CONTEXT-001 §4.3). Never leaves a partial directive.
  if (appCtx.length > 0 && totalSize > budget) {
    let strippedAnyDynamic = false;
    while (totalSize > budget && appCtx.includes('<directive')) {
      const stripped = stripLastDirectiveBlock(appCtx);
      if (!stripped.removed) break;
      appCtx = stripped.next;
      strippedAnyDynamic = true;
      totalSize = computeTotal();
    }
    if (strippedAnyDynamic) {
      truncationLog.push('append_context_dynamic');
    }
    if (totalSize > budget && appCtx.length > 0) {
      appCtx = '';
      truncationLog.push('append_context');
      totalSize = computeTotal();
    }
  }

  if (totalSize <= budget) {
    return buildResult(true);
  }

  // Steps 2-3: only in diagnostician priority mode
  if (inDiagMode) {
    // Step 2 — strip thinking_os
    if (blocks?.thinkingOsContent && ac.includes('<thinking_os>')) {
      const marker = `<thinking_os>\n${blocks.thinkingOsContent}\n</thinking_os>`;
      if (ac.includes(marker)) {
        ac = ac.replace(marker, '<thinking_os>\n[stripped: thinking_os]\n</thinking_os>');
        truncationLog.push('thinking_os');
        totalSize = computeTotal();
      }
    } else if (ac.includes('<thinking_os>')) {
      ac = replaceFirstDelimitedBlock(ac, {
        open: '<thinking_os>',
        close: '</thinking_os>',
        replacement: '<thinking_os>\n[stripped: thinking_os]\n</thinking_os>',
      });
      truncationLog.push('thinking_os');
      totalSize = computeTotal();
    }

    if (totalSize <= budget) {
      return buildResult(true);
    }

    // Step 3 — strip reflection_log
    if (ac.includes('<reflection_log>')) {
      ac = replaceFirstDelimitedBlock(ac, {
        open: '<reflection_log>',
        close: '</reflection_log>',
        replacement: '<reflection_log>\n[stripped: reflection_log]\n</reflection_log>',
      });
      truncationLog.push('reflection_log');
      totalSize = computeTotal();
    }

    if (totalSize <= budget) {
      return buildResult(true);
    }

    // Step 4 — truncate reason: lines to 129 chars (only in diag mode)
    if (totalSize > budget) {
      const lines = pc.split('\n');
      const truncatedLines = lines.map((line) => {
        if (line.startsWith('reason: ') && line.length > 129) {
          return line.slice(0, 129) + '...[truncated]';
        }
        return line;
      });
      const newPc = truncatedLines.join('\n');
      if (newPc !== pc) {
        pc = newPc;
        truncationLog.push('diagnostician_reason');
        totalSize = computeTotal();
      }
    }
  }

  // Step 5 — FAIL-CLOSED: if still over budget, replace only appendSystemContext.
  // prependSystemContext and prependContext are ALWAYS preserved (matching plugin behavior).
  if (totalSize > budget) {
    const fallbackContext = `
## 【CONTEXT SECTIONS】

[WARNING: Context sections stripped due to prompt size constraints.
Full context remains in the runtime state store.]
`.trim();
    ac = fallbackContext;
    truncationLog.push('fallback');
    // ps and pc are NOT modified — they are preserved
  }

  return buildResult(true);
}
