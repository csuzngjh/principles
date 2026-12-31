import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  PiAiRuntimeAdapter,
  RUNTIME_CONTRACT_SCHEMA_VERSION,
  isRecord,
  redactTelemetryString,
  type IntentDocSections,
  type IntentLang,
  type PDRuntimeAdapter,
} from '@principles/core/runtime';
import { resolveStateDbPath, resolveTrajectoryDbPath } from '@principles/core/runtime/storage-paths';
import {
  createConsentLedgerSourceMaterialAuthorization,
  createSignalClassifierForWorkspace,
} from '@principles/host-runtime';
import { openSqliteDatabase, safeCloseSqliteDatabase } from '@principles/host-runtime/workspace-database';
import { READ_BUSY_TIMEOUT_MS } from '../read-busy-timeout.js';

export interface IntentDraftResult {
  ok: boolean;
  sections?: IntentDocSections;
  source?: 'llm' | 'template_fallback';
  usedActivePrincipleCount?: number;
  usedPainSummaryCount?: number;
  warnings?: string[];
  reason?: string;
  nextAction?: string;
}

const INTENT_SECTION_KEYS = [
  'why',
  'desiredOutcome',
  'nonNegotiables',
  'stopEscalation',
  'currentStrategicFocus',
] as const;

const DRAFT_IN_FLIGHT = new Set<string>();
const DRAFT_LLM_TIMEOUT_MS = 25_000;
const DRAFT_PROMPT_MAX_CHARS = 6_000;
const DRAFT_MAX_PRINCIPLES = 20;
const DRAFT_MAX_PAINS = 15;

function buildDeterministicDraftFallback(args: {
  lang: IntentLang;
  principles: readonly string[];
  pains: readonly string[];
}): IntentDocSections {
  const isEn = args.lang === 'en';
  const topPrinciples = args.principles.slice(0, 5);
  const topPains = args.pains.slice(0, 5);
  return {
    why: isEn
      ? 'Keep AI agent behavior aligned with Owner expectations and prevent recurring mistakes.'
      : '确保 AI Agent 行为持续对齐 Owner 预期，减少重复纠偏与失控风险。',
    desiredOutcome: topPrinciples.length > 0
      ? (isEn
          ? `Consistently follow active principles including: ${topPrinciples.slice(0, 2).join('; ')}.`
          : `持续稳定遵守已激活原则，例如：${topPrinciples.slice(0, 2).join('；')}。`)
      : (isEn
          ? 'Deliver verifiable, minimal changes with honest reporting.'
          : '产出可验证、最小范围的变更并如实汇报风险与结果。'),
    nonNegotiables: topPrinciples.length > 0
      ? topPrinciples.map((p) => `- ${p}`).join('\n')
      : (isEn
          ? '- Never silently swallow errors or bypass Owner approval gates.'
          : '- 严禁静默吞错或绕过 Owner 审批门禁。'),
    stopEscalation: isEn
      ? '- Stop and ask the Owner before destructive data changes or repeated failures.'
      : '- 涉及破坏性数据操作或连续失败时，立即停止并向 Owner 升级确认。',
    currentStrategicFocus: topPains.length > 0
      ? (isEn
          ? `Address recent recurring issues: ${topPains.slice(0, 3).join('; ')}.`
          : `优先收敛近期高频问题：${topPains.slice(0, 3).join('；')}。`)
      : (isEn
          ? 'Focus on the active milestone with full verification.'
          : '聚焦当前核心里程碑并完成充分验证。'),
  };
}

function readActivePrinciplesForDraft(workspaceDir: string): string[] {
  const stateDbPath = resolveStateDbPath(workspaceDir);
  if (!fs.existsSync(stateDbPath)) return [];
  let db: ReturnType<typeof openSqliteDatabase> | undefined;
  try {
    db = openSqliteDatabase(stateDbPath, { readonly: true, busyTimeoutMs: READ_BUSY_TIMEOUT_MS });
    const hasActivations = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'activations'")
      .get();
    const hasArtifacts = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'artifacts'")
      .get();
    if (!hasActivations || !hasArtifacts) return [];
    const rows: unknown[] = db.prepare(`
      SELECT ar.content_json AS content_json
      FROM activations ac
      JOIN artifacts ar ON ar.artifact_id = ac.artifact_id
      WHERE ac.deactivated_at IS NULL
      ORDER BY ac.activated_at DESC
      LIMIT ?
    `).all(DRAFT_MAX_PRINCIPLES);
    const titles: string[] = [];
    for (const raw of rows) {
      if (!isRecord(raw)) continue;
      const contentJson = raw.content_json;
      if (typeof contentJson !== 'string') continue;
      try {
        const parsed: unknown = JSON.parse(contentJson);
        if (!isRecord(parsed)) continue;
        const text = typeof parsed.title === 'string' && parsed.title.trim().length > 0
          ? parsed.title.trim()
          : (typeof parsed.statement === 'string' && parsed.statement.trim().length > 0 ? parsed.statement.trim() : '');
        if (text.length > 0) titles.push(text.slice(0, 160));
      } catch {
        // skip unparseable artifact
      }
    }
    return titles;
  } catch (err) {
    console.warn(`[IntentDraftService] failed to read active principles for draft: ${String(err).slice(0, 200)}`);
    return [];
  } finally {
    safeCloseSqliteDatabase(db);
  }
}

function readRecentPainsForDraft(args: {
  workspaceDir: string;
  days: number;
  authorizedHosts: ReadonlySet<string>;
}): string[] {
  const { workspaceDir, days, authorizedHosts } = args;
  if (authorizedHosts.size === 0) return [];
  const labels: string[] = [];
  const cutoffIso = new Date(Date.now() - days * 86_400_000).toISOString();
  const hostList = [...authorizedHosts];
  const placeholders = hostList.map(() => '?').join(', ');

  const trajectoryPath = resolveTrajectoryDbPath(workspaceDir);
  if (fs.existsSync(trajectoryPath)) {
    let db: ReturnType<typeof openSqliteDatabase> | undefined;
    try {
      db = openSqliteDatabase(trajectoryPath, { readonly: true, busyTimeoutMs: READ_BUSY_TIMEOUT_MS });
      const hasPainEvents = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pain_events'")
        .get();
      if (hasPainEvents) {
        const rows: unknown[] = db.prepare(`
          SELECT reason, text
          FROM pain_events
          WHERE created_at >= ? AND host_kind IN (${placeholders})
          ORDER BY created_at DESC
          LIMIT ?
        `).all(cutoffIso, ...hostList, DRAFT_MAX_PAINS);
        for (const raw of rows) {
          if (!isRecord(raw)) continue;
          const label = typeof raw.reason === 'string' && raw.reason.trim().length > 0
            ? raw.reason.trim()
            : (typeof raw.text === 'string' && raw.text.trim().length > 0 ? raw.text.trim() : '');
          if (label.length > 0) labels.push(label.slice(0, 140));
        }
      }
    } catch (err) {
      console.warn(`[IntentDraftService] failed to read pain_events for draft: ${String(err).slice(0, 200)}`);
    } finally {
      safeCloseSqliteDatabase(db);
    }
  }

  if (labels.length < DRAFT_MAX_PAINS) {
    const stateDbPath = resolveStateDbPath(workspaceDir);
    if (fs.existsSync(stateDbPath)) {
      let db: ReturnType<typeof openSqliteDatabase> | undefined;
      try {
        db = openSqliteDatabase(stateDbPath, { readonly: true, busyTimeoutMs: READ_BUSY_TIMEOUT_MS });
        const hasDiagnoses = db
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pain_diagnoses'")
          .get();
        if (hasDiagnoses) {
          const remaining = DRAFT_MAX_PAINS - labels.length;
          const rows: unknown[] = db.prepare(`
            SELECT root_cause
            FROM pain_diagnoses
            WHERE created_at >= ?
            ORDER BY created_at DESC
            LIMIT ?
          `).all(cutoffIso, remaining);
          for (const raw of rows) {
            if (!isRecord(raw)) continue;
            const rootCause = raw.root_cause;
            if (typeof rootCause === 'string' && rootCause.trim().length > 0) {
              labels.push(rootCause.trim().slice(0, 140));
            }
          }
        }
      } catch (err) {
        console.warn(`[IntentDraftService] failed to read pain_diagnoses for draft: ${String(err).slice(0, 200)}`);
      } finally {
        safeCloseSqliteDatabase(db);
      }
    }
  }

  return labels;
}

function parseDraftJsonResponse(raw: unknown): IntentDocSections | null {
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
    const candidate = fence?.[1]?.trim() ?? trimmed;
    try {
      obj = JSON.parse(candidate);
    } catch {
      const first = candidate.indexOf('{');
      const last = candidate.lastIndexOf('}');
      if (first >= 0 && last > first) {
        try { obj = JSON.parse(candidate.slice(first, last + 1)); } catch { return null; }
      } else {
        return null;
      }
    }
  }
  if (!isRecord(obj)) return null;
  const root = isRecord(obj.sections) ? obj.sections : obj;
  const sections: IntentDocSections = {};
  for (const key of INTENT_SECTION_KEYS) {
    const val = Object.hasOwn(root, key) ? root[key] : undefined;
    if (typeof val === 'string' && val.trim().length > 0) {
      sections[key] = val.trim();
    }
  }
  return Object.keys(sections).length >= 3 ? sections : null;
}

/** SPEC-PD-INTENT-ACTIVATION-V2-001 §5.1 — draft-assisted authoring (never writes disk). */
export async function generateIntentDraftForWorkspace(args: {
  workspaceDir: string;
  lang: IntentLang;
  includeRecentPainDays?: number;
  adapter?: Pick<PDRuntimeAdapter, 'startRun' | 'pollRun' | 'fetchOutput'>;
  timeoutMs?: number;
}): Promise<IntentDraftResult> {
  const { workspaceDir, lang, includeRecentPainDays = 30 } = args;
  const lockKey = path.resolve(workspaceDir);
  if (DRAFT_IN_FLIGHT.has(lockKey)) {
    return {
      ok: false,
      reason: 'draft_in_flight',
      nextAction: 'Wait for the current intent draft generation request to finish.',
    };
  }
  DRAFT_IN_FLIGHT.add(lockKey);
  const days = Math.max(1, Math.min(30, Math.trunc(includeRecentPainDays)));
  let principles: string[] = [];
  let pains: string[] = [];
  try {
    const auth = createConsentLedgerSourceMaterialAuthorization(workspaceDir);
    const hosts = ['openclaw', 'codex', 'workbuddy'] as const;
    const authorizedHosts = new Set<string>(
      hosts.filter((host) => auth.isHostSourceMaterialAuthorized(host).authorized),
    );
    principles = readActivePrinciplesForDraft(workspaceDir)
      .map((p) => redactTelemetryString(p));
    pains = readRecentPainsForDraft({ workspaceDir, days, authorizedHosts })
      .map((p) => redactTelemetryString(p));
    const warnings: string[] = [];

    if (authorizedHosts.size === 0 && !args.adapter) {
      warnings.push('consent_not_granted');
      return {
        ok: true,
        sections: buildDeterministicDraftFallback({ lang, principles, pains: [] }),
        source: 'template_fallback',
        usedActivePrincipleCount: principles.length,
        usedPainSummaryCount: 0,
        warnings,
      };
    }

    const timeoutMs = Math.max(1_000, Math.min(DRAFT_LLM_TIMEOUT_MS, args.timeoutMs ?? DRAFT_LLM_TIMEOUT_MS));
    let { adapter } = args;
    if (!adapter) {
      const resolved = createSignalClassifierForWorkspace(workspaceDir, { timeoutMs });
      if (!resolved.ok) {
        warnings.push(resolved.readiness === 'needs_setup' ? 'llm_needs_setup' : 'llm_unavailable');
        return {
          ok: true,
          sections: buildDeterministicDraftFallback({ lang, principles, pains }),
          source: 'template_fallback',
          usedActivePrincipleCount: principles.length,
          usedPainSummaryCount: pains.length,
          warnings,
        };
      }
      const { profile } = resolved;
      adapter = new PiAiRuntimeAdapter({
        provider: profile.provider,
        model: profile.model,
        apiKeyEnv: profile.apiKeyEnv,
        timeoutMs,
        maxTokens: Math.min(profile.maxTokens ?? 1_600, 1_600),
        baseUrl: profile.baseUrl,
        workspace: workspaceDir,
        outputPathStrategy: 'json_mode_first',
        maxRepairAttempts: 1,
      });
    }

    const rawPrompt = JSON.stringify({
      task: lang === 'en'
        ? 'Draft a concise 5-section INTENT.en.md in JSON with keys: why, desiredOutcome, nonNegotiables, stopEscalation, currentStrategicFocus.'
        : '用中文生成简洁的 5 段 INTENT.zh-CN.md 草稿 JSON，字段为：why, desiredOutcome, nonNegotiables, stopEscalation, currentStrategicFocus。',
      activePrinciples: principles,
      recentPains: pains,
    }).slice(0, DRAFT_PROMPT_MAX_CHARS);

    const handle = await adapter.startRun({
      agentSpec: { agentId: 'intent-drafter', schemaVersion: RUNTIME_CONTRACT_SCHEMA_VERSION },
      inputPayload: { prompt: rawPrompt },
      contextItems: [],
      timeoutMs,
      maxTokens: 1_600,
      systemPrompt: 'Return exactly one JSON object with keys: why, desiredOutcome, nonNegotiables, stopEscalation, currentStrategicFocus.',
    });
    const deadline = Date.now() + timeoutMs;
    let polled = await adapter.pollRun(handle.runId);
    while (polled.status === 'running' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      polled = await adapter.pollRun(handle.runId);
    }
    if (polled.status !== 'succeeded') {
      warnings.push(polled.status === 'running' ? 'llm_timeout' : 'llm_failed');
      return {
        ok: true,
        sections: buildDeterministicDraftFallback({ lang, principles, pains }),
        source: 'template_fallback',
        usedActivePrincipleCount: principles.length,
        usedPainSummaryCount: pains.length,
        warnings,
      };
    }
    const output = await adapter.fetchOutput(handle.runId);
    const parsedSections = parseDraftJsonResponse(output?.payload);
    if (!parsedSections) {
      warnings.push('llm_invalid_output');
      return {
        ok: true,
        sections: buildDeterministicDraftFallback({ lang, principles, pains }),
        source: 'template_fallback',
        usedActivePrincipleCount: principles.length,
        usedPainSummaryCount: pains.length,
        warnings,
      };
    }
    return {
      ok: true,
      sections: parsedSections,
      source: 'llm',
      usedActivePrincipleCount: principles.length,
      usedPainSummaryCount: pains.length,
      warnings,
    };
  } catch (err) {
    console.warn(`[IntentDraftService] draft generation failed (fallback): ${String(err).slice(0, 200)}`);
    return {
      ok: true,
      sections: buildDeterministicDraftFallback({ lang, principles, pains }),
      source: 'template_fallback',
      usedActivePrincipleCount: principles.length,
      usedPainSummaryCount: pains.length,
      warnings: ['llm_error'],
    };
  } finally {
    DRAFT_IN_FLIGHT.delete(lockKey);
  }
}
