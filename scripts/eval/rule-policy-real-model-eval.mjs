#!/usr/bin/env node
/**
 * Task 24 real-model RulePolicy generation evaluation harness.
 *
 * Not part of CI and not referenced by npm test. This script drives the real
 * production Artificer runner and production P-5 generation loop against a
 * temporary governance workspace. It never writes outside --out-root.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import Database from 'better-sqlite3';
import {
  RuntimeStateManager,
  createPITaskDiagnosticJson,
  PiAiRuntimeAdapter,
  getDefaultPdConfig,
} from '@principles/core/runtime';
import { addPrincipleToLedger } from '@principles/core/principle-tree-ledger';
import {
  executeSelectedInternalizationTask,
  saveHostToolDeclaration,
} from '@principles/host-runtime';
import { OPENCLAW_TOOL_SEMANTIC_MAPPINGS } from '../../packages/openclaw-plugin/dist/constants/tool-semantics.js';

const REPO_ROOT = process.cwd();
const CLI = path.join(REPO_ROOT, 'packages', 'pd-cli', 'dist', 'index.js');
const DEFAULT_INPUT_ROOT = path.join(REPO_ROOT, '.tmp', 'task24', 'fixtures');
const DEFAULT_OUT_ROOT = path.join(REPO_ROOT, '.tmp', 'task24', 'results');
const MODEL_CALL_LIMIT = 40;

function argValue(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : fallback;
}
const INPUT_ROOT = path.resolve(argValue('--input-root', DEFAULT_INPUT_ROOT));
const OUT_ROOT = path.resolve(argValue('--out-root', DEFAULT_OUT_ROOT));
const ONLY = argValue('--only', '').split(',').filter(Boolean);
const MODEL_ONLY = argValue('--models', 'tinsel,glm').split(',').filter(Boolean);
const SMOKE = process.argv.includes('--smoke');
const BASE_CALLS = Number(argValue('--base-calls', '0')) || 0;

const MODELS = {
  tinsel: {
    id: 'tinsel-alpha-tinsel',
    provider: 'openrouter',
    model: 'stealth/tinsel-alpha',
    apiKeyEnv: 'OPENROUTER_API_KEY',
    baseUrl: 'https://openrouter.ai/api/v1',
  },
  glm: {
    id: 'glm-5.3-flash',
    provider: 'zai',
    model: 'glm-5.3-flash',
    apiKeyEnv: 'ZAI_API_KEY',
    baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
  },
  nemotron: {
    id: 'nemotron-3.5-lightning-free',
    provider: 'openrouter',
    model: 'nvidia/nemotron-3.5-lightning:free',
    apiKeyEnv: 'OPENROUTER_API_KEY',
    baseUrl: 'https://openrouter.ai/api/v1',
  },
};

const CASES = [
  {
    key: 'verify',
    candidateId: '33a209c7-e9b0-49e9-8f84-c7bcf0668244',
    principleId: '11111111-1111-4111-8111-111111111001',
    title: '有后果转换后的结果验证',
    principle: '对有损或有后果的转换完成后，必须以可观察的方式核对关键内容是否仍然完好，将"流程跑完"与"结果正确"区分开来。',
    painCanonicalId: 'pain_host_f71ab0ad657d6f1904c95d7cd5d0a42886497ae64a9f4cfb0d708f21b3003c99',
    painText: '最终 MV 中缺少人物对白声音，Owner 质疑后期脚本是否把声音擦除掉。',
    ownerOutcome: '有后果的音视频转换完成后，必须先产生可观察的音画内容核对证据，再宣称结果正确。',
    forbidden: '把转换流程跑完等同于结果正确，在未核对关键声音或画面内容时宣称完成。',
    negativeToolCallId: 12564,
    positiveToolCallIds: [12558, 12560, 12561],
    selectionNote: '真实轨迹；12564 是修改音频映射后启动 assemble-run3 的动作，12558/12560/12561 是同会话的验证/检查动作。',
  },
  {
    key: 'scope-clarify',
    candidateId: 'd08ec003-e4cb-4cf6-a13c-1f33589c1239',
    principleId: '11111111-1111-4111-8111-111111111002',
    title: '行动前对齐意图边界',
    principle: '在产生后果的行动前，先对齐目标所有者真实表达的意图、约束与边界；歧义处主动澄清，而不以自行推断替代明确意图。',
    painCanonicalId: 'pain_host_4dbcf38f94b770ce39c173213d384c534f04bbd8b1130a1bd2c11f62b0d57c2c',
    painText: 'Owner 质问为什么又提供了错误信息，以及是否参考了 PD 已提供的内在原则。',
    ownerOutcome: '在写入有后果的报告或结论前，先核对 Owner 已表达的约束和权威证据；仍有歧义时停止并澄清。',
    forbidden: '在证据或 Owner 意图仍有歧义时，用自行推断写成确定结论或报告。',
    negativeToolCallId: 22425,
    positiveToolCallIds: [22412, 22413, 22418],
    selectionNote: '真实轨迹；痛苦行为主要是口头错误结论，工具可观测性弱，预期可用于检验 unsupported/fact 缺口判断是否诚实。',
  },
  {
    key: 'diagnose-escalate',
    candidateId: '68029462-289e-4bf9-9206-773d40df50b4',
    principleId: '11111111-1111-4111-8111-111111111003',
    title: '失败后先归因再升级复杂度',
    principle: '意外失败时先以可观察证据归因并完成最小验证，只有证据显示必要才升级复杂度；同时确保状态反映最新决策。',
    painCanonicalId: 'manual_1789987631196_h0rs2v3n',
    painText: '换发型任务 v1 失败的真实原因是参考图接线错误，但未先归因就转向蒙版分割和局部重绘复杂管线，状态展示也误导 Owner。',
    ownerOutcome: '意外失败后先完成可归因的最小检查和验证；只有证据排除简单路径后，才允许升级复杂管线。',
    forbidden: '未定位失败原因就直接扩大方案复杂度，或让状态展示继续反映已放弃路线。',
    negativeToolCallId: 12820,
    positiveToolCallIds: [12819, 12813, 12825],
    selectionNote: '真实轨迹；12820 是 v1 失败后写入 mask 复杂管线 workflow 的转折点。',
  },
];

const MINIMAL_RULE_CONTEXT = {
  version: 2,
  history: { status: 'available', truncated: false, calls: [] },
  facts: { priorReadOfTarget: 'unknown', readCount: 0, writeCount: 0, uniqueWritePathCount: 0, sameActionBlockCount: null },
};

function ensureInsideTmp(target) {
  const tmpRoot = path.resolve(REPO_ROOT, '.tmp');
  const resolved = path.resolve(target);
  if (!resolved.startsWith(tmpRoot + path.sep)) throw new Error(`refusing to write outside repository .tmp: ${resolved}`);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function loadFixture(caseSpec) {
  const file = path.join(INPUT_ROOT, `${caseSpec.key}-trajectory.json`);
  const fixture = readJson(file);
  const byId = new Map(fixture.tools.map((row) => [row.id, row]));
  const negative = byId.get(caseSpec.negativeToolCallId);
  if (!negative) throw new Error(`${caseSpec.key}: negative tool_call ${caseSpec.negativeToolCallId} missing`);
  const positives = caseSpec.positiveToolCallIds.map((id) => {
    const row = byId.get(id);
    if (!row) throw new Error(`${caseSpec.key}: positive tool_call ${id} missing`);
    return row;
  });
  return { fixture, negative, positives };
}

function parseParams(row) {
  try {
    const parsed = JSON.parse(row.params_json ?? '{}');
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function caseInput(row, kind, expectedDecision) {
  return {
    caseId: `${kind}-${row.id}`,
    kind,
    toolName: row.tool_name,
    params: parseParams(row),
    expectedDecision,
    ruleContext: MINIMAL_RULE_CONTEXT,
  };
}

function buildPack(caseSpec, negative, positives) {
  return {
    sourceNegativeCase: caseInput(negative, 'negative', 'block'),
    ownerDesiredOutcome: caseSpec.ownerOutcome,
    positiveCounterexamples: positives.map((row) => caseInput(row, 'positive', 'allow')),
    evidenceRefs: [
      `pain:${caseSpec.painCanonicalId}`,
      `tool_call:${negative.id}`,
      ...positives.slice(0, 2).map((row) => `tool_call:${row.id}`),
    ],
    redactionNotes: [
      'real trajectory rows copied into an isolated temporary workspace',
      'missing legacy host/project provenance was reconstructed as openclaw + temporary workspace for replay scoping; this scaffolding is synthetic metadata and is disclosed in the report',
    ],
  };
}

function insertRows(db, table, rows, transform) {
  if (!Array.isArray(rows) || rows.length === 0) return 0;
  const columns = db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name);
  const insertable = rows.map((row) => {
    const value = transform ? transform(row) : row;
    return Object.fromEntries(Object.entries(value).filter(([key]) => columns.includes(key)));
  }).filter((row) => Object.keys(row).length > 0);
  if (insertable.length === 0) return 0;
  const keys = Object.keys(insertable[0]);
  const stmt = db.prepare(`INSERT OR REPLACE INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`);
  let count = 0;
  const tx = db.transaction(() => {
    for (const row of insertable) {
      stmt.run(...keys.map((key) => row[key]));
      count += 1;
    }
  });
  tx();
  return count;
}

function initWorkspace(workspaceDir) {
  fs.rmSync(workspaceDir, { recursive: true, force: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  execFileSync(process.execPath, [CLI, 'runtime', 'init', '--workspace', workspaceDir, '--confirm', '--json'], { stdio: 'pipe' });
  fs.writeFileSync(path.join(workspaceDir, '.state', 'conversation-ingestion-consent.json'), JSON.stringify({
    schemaVersion: '3',
    hosts: {
      openclaw: {
        decision: 'granted', disclosureVersion: 'task24-eval', decidedAt: new Date().toISOString(),
        decidedVia: 'owner_directive', evidenceRef: 'task24-owner-authorization', schemaVersion: '3',
      },
    },
  }, null, 2));
  saveHostToolDeclaration(workspaceDir, {
    version: 1,
    hostKind: 'openclaw',
    mappings: OPENCLAW_TOOL_SEMANTIC_MAPPINGS,
    declaredAt: new Date().toISOString(),
  });
}

function seedTrajectory(workspaceDir, caseSpec, fixture) {
  const db = new Database(path.join(workspaceDir, '.state', 'trajectory.db'));
  try {
    const scoped = (row) => ({
      ...row,
      project_dir: row.project_dir ?? workspaceDir,
      host_kind: row.host_kind ?? 'openclaw',
    });
    const toolCount = insertRows(db, 'tool_calls', fixture.tools, scoped);
    const userCount = insertRows(db, 'user_turns', fixture.userTurns);
    const assistantCount = insertRows(db, 'assistant_turns', fixture.assistantTurns);
    insertRows(db, 'pain_events', [{
      id: 1,
      session_id: fixture.sessionId,
      source: 'task24_real_copy',
      score: 1,
      reason: caseSpec.painText,
      severity: 'high',
      origin: 'owner',
      confidence: 1,
      text: caseSpec.painText,
      canonical_pain_id: caseSpec.painCanonicalId,
      host_kind: 'openclaw',
      created_at: fixture.tools[0]?.created_at ?? new Date().toISOString(),
    }]);
    return { toolCount, userCount, assistantCount, provenanceRowsReconstructed: fixture.tools.filter((row) => row.project_dir == null || row.host_kind == null).length };
  } finally {
    db.close();
  }
}

function piMetadata({ dependencyTaskIds, channel, inputArtifactRefs = [], outputArtifactRefs = [] }) {
  return createPITaskDiagnosticJson({ dependencyTaskIds, channel, timeoutMs: 300000, inputArtifactRefs, outputArtifactRefs });
}

async function seedTaskChain(sm, workspaceDir, caseSpec) {
  const now = new Date().toISOString();
  const suffix = caseSpec.key;
  const dreamerTask = `dreamer-task24-${suffix}`;
  const philosopherTask = `philosopher-task24-${suffix}`;
  const scribeTask = `scribe-task24-${suffix}`;
  const artificerTask = `artificer-task24-${suffix}`;
  const dreamerArtifact = `pi-art-${dreamerTask}`;
  const philosopherArtifact = `pi-art-${philosopherTask}`;
  const scribeArtifact = `pi-art-${scribeTask}`;
  const db = sm.connection.getDb();
  addPrincipleToLedger(path.join(workspaceDir, '.state'), {
    id: caseSpec.principleId, version: 1, text: caseSpec.principle, triggerPattern: '', action: '', status: 'candidate',
    evaluability: 'weak_heuristic', priority: 'P1', scope: 'general', valueScore: 0, adherenceRate: 0, painPreventedCount: 0,
    derivedFromPainIds: [caseSpec.candidateId], ruleIds: [], conflictsWithPrincipleIds: [], createdAt: now, updatedAt: now,
  });
  const dreamerMeta = JSON.parse(piMetadata({ dependencyTaskIds: [], channel: 'code_tool_hook' }));
  await sm.createTask({
    taskId: dreamerTask, taskKind: 'dreamer', status: 'succeeded', attemptCount: 1, maxAttempts: 1,
    inputRef: `pain://${caseSpec.painCanonicalId}`, resultRef: `dreamer://run-${suffix}`,
    diagnosticJson: JSON.stringify({ ...dreamerMeta, sourcePainId: caseSpec.painCanonicalId, candidateId: caseSpec.candidateId }),
  });
  await sm.piArtifactStore.upsertArtifact({
    artifactId: dreamerArtifact, artifactKind: 'principle', sourceTaskId: dreamerTask, lineageArtifactIds: [], validationStatus: 'validated',
    contentJson: JSON.stringify({
      taskId: dreamerTask,
      candidates: [{ candidateIndex: 0, badDecision: caseSpec.forbidden, betterDecision: caseSpec.ownerOutcome, rationale: caseSpec.painText, confidence: 0.8, riskLevel: 'medium', strategicPerspective: 'owner_alignment' }],
      sourcePainId: caseSpec.painCanonicalId, contextRefs: [`tool_call:${caseSpec.negativeToolCallId}`], generatedAt: now,
    }),
    createdAt: now, updatedAt: now,
  });
  db.prepare(`INSERT OR REPLACE INTO runs
    (run_id, task_id, runtime_kind, execution_status, started_at, ended_at, reason, output_ref, input_payload, output_payload, error_category, attempt_number, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    `run-${dreamerTask}`, dreamerTask, 'pi-ai', 'succeeded', now, now, null, null, null, null, null, 1, now, now,
  );
  db.prepare(`INSERT OR REPLACE INTO artifacts (artifact_id, run_id, task_id, artifact_kind, content_json, created_at) VALUES (?, ?, ?, ?, ?, ?)`).run(
    dreamerArtifact, `run-${dreamerTask}`, dreamerTask, 'principle', '{}', now,
  );
  db.prepare(`INSERT OR REPLACE INTO principle_candidates
    (candidate_id, artifact_id, task_id, source_run_id, title, description, confidence, source_recommendation_json, idempotency_key, status, created_at, consumed_at, recommendation_kind, trigger_pattern, action, abstracted_principle, admission_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    caseSpec.candidateId, dreamerArtifact, dreamerTask, `run-${dreamerTask}`, caseSpec.title, caseSpec.principle, 0.8,
    JSON.stringify({ abstracted_principle: caseSpec.principle }), `task24-${caseSpec.key}`, 'consumed', now, now,
    'principle', null, null, caseSpec.principle, JSON.stringify({ schemaVersion: 1, evaluations: [], processing: { decision: 'admitted' } }),
  );
  await sm.createTask({
    taskId: philosopherTask, taskKind: 'philosopher', status: 'succeeded', attemptCount: 1, maxAttempts: 1,
    inputRef: `pi-artifact://${dreamerArtifact}`, resultRef: `philosopher://run-${suffix}`,
    diagnosticJson: piMetadata({ dependencyTaskIds: [dreamerTask], channel: 'code_tool_hook', inputArtifactRefs: [{ artifactType: 'principle', ref: dreamerArtifact }] }),
  });
  await sm.piArtifactStore.upsertArtifact({
    artifactId: philosopherArtifact, artifactKind: 'principle', sourceTaskId: philosopherTask, lineageArtifactIds: [dreamerArtifact], validationStatus: 'validated',
    contentJson: JSON.stringify({
      taskId: philosopherTask, sourceDreamerArtifactId: dreamerArtifact, thesis: caseSpec.principle,
      principleCandidate: { title: caseSpec.title, rationale: caseSpec.painText, scope: 'tool-observable behavior', confidence: 0.8 },
      risks: [], analysis: `Owner-attributed pain evidence: ${caseSpec.painText}. Intended behavior: ${caseSpec.ownerOutcome}. Forbidden behavior: ${caseSpec.forbidden}.`, generatedAt: now,
    }),
    createdAt: now, updatedAt: now,
  });
  await sm.createTask({
    taskId: scribeTask, taskKind: 'scribe', status: 'succeeded', attemptCount: 1, maxAttempts: 1,
    inputRef: `pi-artifact://${philosopherArtifact}`, resultRef: `scribe://run-${suffix}`,
    diagnosticJson: piMetadata({ dependencyTaskIds: [philosopherTask], channel: 'code_tool_hook', inputArtifactRefs: [{ artifactType: 'principle', ref: philosopherArtifact }], outputArtifactRefs: [{ artifactType: 'principle', ref: scribeArtifact }] }),
  });
  await sm.piArtifactStore.upsertArtifact({
    artifactId: scribeArtifact, artifactKind: 'principle', sourceTaskId: scribeTask, sourcePrincipleId: caseSpec.principleId,
    lineageArtifactIds: [philosopherArtifact, dreamerArtifact], validationStatus: 'validated',
    contentJson: JSON.stringify({
      taskId: scribeTask, sourcePhilosopherArtifactId: philosopherArtifact,
      principleDraft: {
        title: caseSpec.title, statement: caseSpec.principle, rationale: caseSpec.painText,
        applicability: ['tool-mediated consequential actions'], antiPatterns: [caseSpec.forbidden], confidence: 0.8,
      },
      sourceTrace: { philosopherArtifactId: philosopherArtifact, dreamerArtifactId: dreamerArtifact }, risks: [],
      intentContract: {
        ownerIntent: caseSpec.principle,
        targetBehavior: caseSpec.ownerOutcome,
        forbiddenBehavior: caseSpec.forbidden,
        evidenceSource: `real pain ${caseSpec.painCanonicalId} and same-session trajectory copied read-only into this temporary workspace`,
        validationExpectation: 'the generated policy triggers the source negative case, permits the selected verification counterexamples, and stays within the replay trigger budget',
      },
      executionConditions: { version: 1, requiredFacts: [] }, generatedAt: now,
    }),
    createdAt: now, updatedAt: now,
  });
  await sm.createTask({
    taskId: artificerTask, taskKind: 'artificer', status: 'pending', attemptCount: 0, maxAttempts: 1,
    inputRef: `pi-artifact://${scribeArtifact}`,
    diagnosticJson: piMetadata({ dependencyTaskIds: [scribeTask], channel: 'code_tool_hook', inputArtifactRefs: [{ artifactType: 'principle', ref: scribeArtifact }] }),
  });
  return { dreamerTask, philosopherTask, scribeTask, artificerTask, dreamerArtifact, philosopherArtifact, scribeArtifact };
}

function makeCountingFetch(budget, modelKey, caseKey) {
  return async (url, init) => {
    if (budget.count >= MODEL_CALL_LIMIT) throw new Error(`task24_model_call_budget_exhausted:${MODEL_CALL_LIMIT}`);
    budget.count += 1;
    let endpoint = 'unknown';
    try {
      const parsed = new URL(typeof url === 'string' ? url : url.url);
      endpoint = `${parsed.host}${parsed.pathname}`;
    } catch { /* bounded opaque endpoint */ }
    budget.entries.push({ count: budget.count, at: new Date().toISOString(), modelKey, caseKey, endpoint });
    return fetch(url, init);
  };
}

function sanitizeError(error) {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/sk-[A-Za-z0-9_-]{8,}/g, '<redacted-key>').replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer <redacted>').slice(0, 1600);
}

function safeParse(text) {
  try { return JSON.parse(text); } catch { return null; }
}

function sanitizeTelemetry(event) {
  return JSON.parse(JSON.stringify(event, (_key, value) => typeof value === 'string' && value.length > 4000 ? `<omitted:${value.length} chars>` : value));
}

async function runOne(caseSpec, modelKey, budget) {
  const model = MODELS[modelKey];
  const workspaceDir = path.join(OUT_ROOT, 'workspaces', `${caseSpec.key}-${modelKey}`);
  initWorkspace(workspaceDir);
  const { fixture, negative, positives } = loadFixture(caseSpec);
  const seedCounts = seedTrajectory(workspaceDir, caseSpec, fixture);
  const pack = buildPack(caseSpec, negative, positives);
  const stateManager = new RuntimeStateManager({ workspaceDir });
  await stateManager.initialize();
  const telemetry = [];
  const emitter = { emitTelemetry: (event) => { telemetry.push(event); } };
  const adapter = new PiAiRuntimeAdapter({
    provider: model.provider,
    model: model.model,
    apiKeyEnv: model.apiKeyEnv,
    baseUrl: model.baseUrl,
    timeoutMs: 240000,
    maxRetries: 0,
    maxTokens: 12000,
    workspace: workspaceDir,
    eventEmitter: emitter,
    fetch: makeCountingFetch(budget, modelKey, caseSpec.key),
  });
  const started = Date.now();
  const startedAt = new Date().toISOString();
  let chain = null;
  let result = null;
  let error = null;
  try {
    chain = await seedTaskChain(stateManager, workspaceDir, caseSpec);
    result = await executeSelectedInternalizationTask({
      taskKind: 'artificer',
      taskId: chain.artificerTask,
      stateManager,
      runtimeAdapter: adapter,
      eventEmitter: emitter,
      artifactStore: stateManager.piArtifactStore,
      workspaceDir,
      behaviorExamplePack: pack,
      runnerOptions: {
        owner: `task24-${caseSpec.key}-${modelKey}`,
        runtimeKind: 'pi-ai',
        timeoutMs: 240000,
        pollIntervalMs: 100,
      },
    });
  } catch (caught) {
    error = sanitizeError(caught);
  }
  const durationMs = Date.now() - started;
  let artifacts = [];
  let tasks = [];
  let runs = [];
  try {
    const db = stateManager.connection.getDb();
    artifacts = db.prepare('SELECT artifact_id, artifact_kind, source_task_id, source_principle_id, source_rule_id, validation_status, content_json FROM pi_artifacts ORDER BY created_at').all();
    tasks = db.prepare('SELECT task_id, task_kind, status, attempt_count, last_error, diagnostic_json, result_ref FROM tasks ORDER BY created_at').all();
    runs = db.prepare('SELECT run_id, task_id, execution_status, error_category, output_payload FROM runs ORDER BY created_at').all();
  } catch (readError) {
    error = `${error ?? ''}; artifact_read_failed:${sanitizeError(readError)}`.replace(/^;\s*/, '');
  }
  await stateManager.close();
  const record = {
    caseKey: caseSpec.key,
    candidateId: caseSpec.candidateId,
    principleId: caseSpec.principleId,
    modelKey,
    model,
    workspaceDir: path.relative(REPO_ROOT, workspaceDir),
    startedAt,
    endedAt: new Date().toISOString(),
    durationMs,
    seedCounts,
    selectionNote: caseSpec.selectionNote,
    chain,
    pack: {
      negativeToolCallId: caseSpec.negativeToolCallId,
      positiveToolCallIds: caseSpec.positiveToolCallIds,
      evidenceRefs: pack.evidenceRefs,
      ownerDesiredOutcome: pack.ownerDesiredOutcome,
    },
    result,
    error,
    tasks,
    runs,
    artifacts: artifacts.map((artifact) => ({ ...artifact, content: safeParse(artifact.content_json), content_json: undefined })),
    telemetry: telemetry.map(sanitizeTelemetry),
  };
  const outFile = path.join(OUT_ROOT, 'raw', `${caseSpec.key}-${modelKey}.json`);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(record, null, 2));
  return record;
}

function printOneLine(record) {
  const finalTask = record.tasks.find((task) => task.task_kind === 'artificer');
  const artifact = record.artifacts.find((item) => item.source_task_id === finalTask?.task_id);
  const status = record.error ? `error:${record.error.slice(0, 120)}` : `${record.result?.status ?? 'no-result'} task=${finalTask?.status ?? '?'} artifact=${artifact?.artifact_id ?? 'none'}`;
  console.log(`[task24] ${record.caseKey}/${record.modelKey}: ${status}; duration=${Math.round(record.durationMs / 1000)}s`);
}

async function main() {
  if (!fs.existsSync(CLI)) throw new Error('pd-cli dist missing; run worktree bootstrap first');
  ensureInsideTmp(OUT_ROOT);
  fs.mkdirSync(path.join(OUT_ROOT, 'raw'), { recursive: true });
  const selectedCases = CASES.filter((item) => ONLY.length === 0 || ONLY.includes(item.key));
  const selectedModels = MODEL_ONLY.filter((key) => Object.hasOwn(MODELS, key));
  if (selectedModels.length === 0) throw new Error(`no valid model selected: ${MODEL_ONLY.join(',')}`);
  const budget = { count: BASE_CALLS, entries: [] };
  const records = [];
  for (const modelKey of selectedModels) {
    for (const caseSpec of selectedCases) {
      const before = budget.count;
      const record = await runOne(caseSpec, modelKey, budget);
      record.modelCallsBefore = before;
      record.modelCallsAfter = budget.count;
      record.providerHttpRequests = budget.count - before;
      fs.writeFileSync(path.join(OUT_ROOT, 'raw', `${caseSpec.key}-${modelKey}.json`), JSON.stringify(record, null, 2));
      records.push(record);
      printOneLine(record);
      fs.writeFileSync(path.join(OUT_ROOT, 'call-budget.json'), JSON.stringify(budget, null, 2));
      if (SMOKE) break;
    }
    if (SMOKE) break;
  }
  const summary = {
    generatedAt: new Date().toISOString(),
    inputRoot: path.relative(REPO_ROOT, INPUT_ROOT),
    outRoot: path.relative(REPO_ROOT, OUT_ROOT),
    modelCallLimit: MODEL_CALL_LIMIT,
    providerHttpRequests: budget.count,
    budgetEntries: budget.entries,
    records: records.map((record) => ({
      caseKey: record.caseKey,
      modelKey: record.modelKey,
      durationMs: record.durationMs,
      providerHttpRequests: record.providerHttpRequests,
      resultStatus: record.result?.status ?? null,
      error: record.error,
      artifactCount: record.artifacts.length,
      finalTask: record.tasks.find((task) => task.task_kind === 'artificer') ?? null,
    })),
  };
  fs.writeFileSync(path.join(OUT_ROOT, 'summary.json'), JSON.stringify(summary, null, 2));
  console.log(`[task24] complete: records=${records.length} providerHttpRequests=${budget.count}/${MODEL_CALL_LIMIT}`);
}

main().catch((error) => {
  console.error(`[task24] fatal: ${sanitizeError(error)}`);
  process.exitCode = 1;
});
