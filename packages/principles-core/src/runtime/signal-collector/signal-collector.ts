import { scanKeywords } from './keyword-stage.js';
import type {
  UnifiedKeywordStore, SignalCollectorConfig, SignalCollectorOutput,
  LlmClassificationResult, SignalEvidence,
} from './types.js';

const MAX_EXCERPT = 200;

export function buildEvidence(text: string, detectedAt: string): SignalEvidence {
  const excerpt = text.length > MAX_EXCERPT ? text.slice(0, MAX_EXCERPT) : text;
  return { excerpt, detectedAt };
}

/**
 * 同步阶段(prompt hook 内调用,绝不阻塞):Stage1 关键词快扫。
 *
 * SPEC-PD-ADAPTIVE-CUE-ENGINE-001 §6.2.2 切换：每个命中都是候选——高精度
 * 直达 STRONG 分支已移除；宿主既有的 Stage 2 / 批量确认是唯一的裁决路径
 * （由 plugin 层异步调 mapLlmResultToOutput 完成）。`needsLlmConfirmation`
 * 跟随宿主配置。只在引号内出现的命中仍不产生候选（零命中 discovery 保留）。
 *
 * 注意:这个函数不调 LLM。LLM 在 plugin 层。
 *
 * 扫描携带同一次匹配的 §3.1 `candidates` 与 `storeRevision`。它们只是匹配
 * 结果,不改变分流——绑定到具体观测(detectionId)由宿主在保存观测后完成,
 * 这里不写任何东西。
 */
// eslint-disable-next-line @typescript-eslint/max-params -- positional API for plugin-layer call sites (text, sessionId, store, config)
export function collectSync(
  text: string,
  sessionId: string,
  store: UnifiedKeywordStore,
  config: SignalCollectorConfig,
  detectedAt: string,
): SignalCollectorOutput {
  void sessionId;
  const scan = scanKeywords(text, store);
  const evidence = buildEvidence(text, detectedAt);

  // CodeRabbit #12: LLM 阶段关闭时,needsLlmConfirmation 应为 false(不会发生二阶段确认)
  // §6.2.2 切换：Stage1 不再产生 STRONG/high 直达输出（上方分支已移除）。
  return {
    isSignal: false,
    type: null,
    strength: null,
    matchedTerms: scan.matchedTerms,
    matchedPrecision: scan.matchedPrecision,
    detectionSource: 'none',
    needsLlmConfirmation: config.enableLlmStage,
    evidence,
    candidates: scan.candidates,
    storeRevision: scan.storeRevision,
  };
}

/**
 * Stage2(异步,plugin 层拿到 LLM 结果后调用):把 LLM 分类映射成 final output。
 */
// eslint-disable-next-line @typescript-eslint/max-params -- positional API: (llm, text, sessionId, config)
export function mapLlmResultToOutput(
  llm: LlmClassificationResult,
  text: string,
  _sessionId: string,
  _config: SignalCollectorConfig,
  detectedAt: string,
): SignalCollectorOutput {
  void _sessionId;
  void _config;
  const evidence = buildEvidence(text, detectedAt);

  if (!llm.is_feedback || llm.type === 'none') {
    return {
      isSignal: false, type: null, strength: null, matchedTerms: [],
      matchedPrecision: null, detectionSource: 'llm', needsLlmConfirmation: false,
      llmReason: llm.reason, evidence,
    };
  }

  return {
    isSignal: true,
    type: 'correction',
    strength: 'STRONG',
    matchedTerms: [],
    matchedPrecision: null,
    detectionSource: 'llm',
    needsLlmConfirmation: false,
    llmReason: llm.reason,
    evidence,
  };
}

/** Facts at the ORIGINAL scan, not a semantic verdict. A missing target/revision
 * is unknown; an empty matches array is a measured zero-hit opportunity. */
export function correctionCueDetectionFacts(output: Pick<SignalCollectorOutput, 'candidates' | 'storeRevision'>) {
  const matches = output.candidates?.find(candidate => candidate.targetId === 'correction')?.matches;
  if (matches === undefined || output.storeRevision === undefined) return null;
  return { storeRevision: output.storeRevision, recalled: matches.length !== 0, attribution: matches };
}
