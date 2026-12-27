import { CORE_DISPLAY } from '../../../principles-core/dist/runtime/core-principles/core-display-policy.js';
import { CORE_PRINCIPLES } from '../../../principles-core/dist/runtime/core-principles/core-principle-registry.js';
import { RootCausePromptBuilder } from '../../../principles-core/dist/runtime/diagnostician/rootcause-prompt-builder.js';
import { DistillerPromptBuilder } from '../../../principles-core/dist/runtime/diagnostician/distiller-prompt-builder.js';
import { DreamerPromptBuilder } from '../../../principles-core/dist/runtime/internalization/dreamer-prompt-builder.js';
import { PhilosopherPromptBuilder } from '../../../principles-core/dist/runtime/internalization/philosopher-prompt-builder.js';
import { ScribePromptBuilder } from '../../../principles-core/dist/runtime/internalization/scribe-prompt-builder.js';
import { afterEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequestBudget } from '@principles/core/runtime/request-budget';
import { resolveRuntimeAdapterFromConfig } from '../../src/services/runtime-adapter-resolver.js';

const transport = vi.hoisted(() => vi.fn());
vi.mock('@principles/core/runtime', async importOriginal => ({
  ...await importOriginal<typeof import('@principles/core/runtime')>(),
  getPiAiFetchForApi: () => transport,
}));

afterEach(() => { vi.unstubAllEnvs(); transport.mockReset(); });

function world() {
  const workspace = mkdtempSync(join(tmpdir(), 'pd-send-'));
  const ledgerPath = join(workspace,'ledger.json');
  const budget = createRequestBudget({ledgerPath,requestCap:40,costCapMicros:80,roleCaps:{generation:40}});
  const step = budget.recordStep({purpose:'diagnose'});
  const file = join(workspace,'decision.json');
  const revocationRegistry = join(workspace,'registry.json');
  const registry = (entries:unknown[]) => writeFileSync(revocationRegistry,JSON.stringify({schemaVersion:'pd-lab-decision-revocations.v1',entries}));
  registry([]);
  const model = {provider:'lab-fixture',modelId:'synthetic',version:'1'};
  const endpoint = 'https://offline.invalid/v1/chat/completions';
  const window = {effectiveAt:'2000-01-01T00:00:00Z',expiresAt:'2099-01-01T00:00:00Z'};
  const decision = {kind:'owner-decision',scope:'d2',role:'generation',approved:true,withdrawn:false,purpose:'core10-generation',
    batchId:'batch',decisionId:'test-only',decidedAt:window.effectiveAt,expiresAt:window.expiresAt,endpoint,ledgerPath,
    ledgerCreatedAt:budget.snapshot().createdAt,costCapMicros:80,maxRequestMicros:2,parameters:{model,callBudget:40},roleCaps:{generation:40}};
  function bind() {
    const bytes=JSON.stringify(decision);
    writeFileSync(file,bytes);
    const proof = {version:'pd-lab-core10-execution-proof.v1',batchId:'batch',model,window,endpoint,revocationRegistry,
      d2Ref:{file,sha256:createHash('sha256').update(bytes).digest('hex')},decisionRefs:['test-only'],
      budget:{ledgerPath,requestCap:40},modelEnvNames:['PD_TEST_ONLY_KEY']};
    vi.stubEnv('PD_LAB_GENERATION',JSON.stringify({proof,workspace,stepId:step.stepId}));
  }
  bind();
  vi.stubEnv('PD_TEST_ONLY_KEY','synthetic');
  const resolve = (l2=false) => {
    if (l2) {
      mkdirSync(join(workspace,'.pd'));
      writeFileSync(join(workspace,'.pd','config.yaml'),JSON.stringify({version:1,
        features:{},
        runtimeProfiles:{fixture:{type:'pi-ai',provider:model.provider,model:model.modelId,apiKeyEnv:'PD_TEST_ONLY_KEY'}},
        internalAgents:{defaultRuntime:'fixture',agents:{}}}));
    }
    return resolveRuntimeAdapterFromConfig({workspaceDir:workspace,
    ...(l2 ? {runnerKind:'dreamer' as const,l2StateDir:join(workspace,'.state'),l2ArtifactReader:{getArtifactById:async()=>null,listBySourceTaskId:async()=>[]}} : {}),runtimeKind:'pi-ai',configOptional:true,
    piAiOverrides:{provider:model.provider,model:model.modelId,apiKeyEnv:'PD_TEST_ONLY_KEY',baseUrl:'https://offline.invalid/v1',maxRetries:0}});
  };
  return {budget,resolve,registry,file,decision,bind};
}

it('rejects calibration authority and budget drift before resolving a generator',()=>{
  const w=world();
  w.decision.role='calibration'; w.bind();
  expect(w.resolve).toThrow(/RESEARCH/);
  w.decision.role='generation'; w.decision.ledgerCreatedAt='changed'; w.bind();
  expect(w.resolve).toThrow(/RESEARCH/);
  expect(w.budget.spent()).toBe(0);
});

it('refuses an unreadable generation decision with a structured nextAction',()=>{
  const w=world();
  unlinkSync(w.file);
  expect(() => w.resolve()).toThrow(/RESEARCH_GENERATION_REFUSED: decision file unreadable \[nextAction:/);
  expect(w.budget.spent()).toBe(0);
});

function reply() {
  const frames=[{choices:[{index:0,delta:{role:'assistant',content:'{}'},finish_reason:null}]},
    {choices:[{index:0,delta:{},finish_reason:'stop'}],usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2}}];
  return new Response(frames.map(x=>'data: '+JSON.stringify(x)+'\n\n').join('')+'data: [DONE]\n\n',
    {status:200,headers:{'content-type':'text/event-stream'}});
}

it('charges actual SDK requests through the resolver and stops an already live adapter on withdrawal', async()=>{
  const w=world();
  transport.mockImplementation(reply);
  const adapter=w.resolve();
  const run=()=>adapter.startRun({agentSpec:{agentId:'diagnostician',schemaVersion:'v1'},taskRef:{taskId:'synthetic'},
    inputPayload:'synthetic input',contextItems:[],timeoutMs:3000});
  await run();
  expect(transport).toHaveBeenCalled();
  const after=w.budget.snapshot();
  expect(after.spent).toBe(transport.mock.calls.length);
  expect(after.reservedMicros).toBe(after.spent*2);
  expect(after.steps).toHaveLength(1);
  for(const claim of after.claims) expect(claim).toMatchObject({role:'generation',parentStepId:after.steps?.[0].stepId,outcome:{status:'sent'}});
  w.registry([{decisionId:'test-only',revokedAt:'invalid'}]);
  await expect(run()).rejects.toThrow(/invalid revocation entry/);
  w.registry([{decisionId:'test-only',revokedAt:new Date().toISOString()}]);
  await expect(run()).rejects.toThrow(/revoked/);
  expect(transport).toHaveBeenCalledTimes(after.spent);
  expect(w.budget.spent()).toBe(after.spent);
},20000);

const STAGES = ['rootcause', 'distiller', 'dreamer', 'philosopher', 'scribe'] as const;
type Stage = typeof STAGES[number];

const MOCK_ROOT_CAUSE_OUTPUT = {
  valid: true,
  diagnosisId: 'diag-t05',
  taskId: 'task-t05',
  summary: 'synthetic root cause summary',
  causalChain: [{ why: 1, statement: 'first why', evidenceRefs: ['ref-1'] }],
  rootCause: 'Design: synthetic',
  rootCauseCategory: 'Design',
  evidence: [{ sourceRef: 'src-1', note: 'synthetic note' }],
  confidence: 0.8,
};

/** The stage's system prompt and message exactly the way the real runner builds them under the arm build. */
function buildStage(stage: Stage, options: Record<string, unknown>): { systemPrompt: string; message: string } {
  switch (stage) {
    case 'rootcause':
      return new RootCausePromptBuilder(options as never).buildPrompt({
        contextId: 'ctx-t05',
        contextHash: 'hash-t05',
        taskId: 'task-t05',
        workspaceDir: 'D:/synthetic/ws',
        sourceRefs: ['ref-1'],
        diagnosisTarget: { painId: 'pain-t05' },
        conversationWindow: [],
      } as never, options as never);
    case 'distiller':
      return new DistillerPromptBuilder(options as never).buildPrompt({
        rootCauseArtifactId: 'artifact-t05',
        rootCauseOutput: MOCK_ROOT_CAUSE_OUTPUT,
      } as never, options as never);
    case 'dreamer':
      return new DreamerPromptBuilder(options as never).buildPrompt({
        contextId: 'ctx-t05', contextHash: 'hash-t05', taskId: 'task-t05', workspaceDir: 'D:/synthetic/ws',
        sourceRefs: ['ref-1'], diagnosisTarget: { painId: 'pain-t05' }, conversationWindow: [],
      } as never, options as never);
    case 'philosopher':
      return new PhilosopherPromptBuilder(options as never).buildPrompt({} as never, options as never);
    case 'scribe':
      return new ScribePromptBuilder(options as never).buildPrompt({} as never, options as never);
    default:
      throw new Error(`unknown stage ${stage}`);
  }
}


it.each([
  ['A',true,true],['B',false,true],['C',false,false],['D',true,false],
] as const)('V07: %s builder output reaches the pi-ai SDK with the registered display',async (_arm,early,late)=>{
  const w=world();
  transport.mockImplementation(reply);
  const adapter=w.resolve();
  for(const stage of STAGES){
    const shown=['rootcause','distiller','dreamer'].includes(stage)?early:late;
    const {systemPrompt,message}=buildStage(stage,{coreGrounding:shown});
    const before=transport.mock.calls.length;
    await adapter.startRun({agentSpec:{agentId:stage,schemaVersion:'v1'},taskRef:{taskId:stage},
      inputPayload:message,systemPrompt,contextItems:[],timeoutMs:3000});
    const attempts=transport.mock.calls.slice(before);
    expect(attempts.length).toBeGreaterThan(0);
    const wire=JSON.parse(attempts[0][1].body);
    expect(wire.messages.some((m:{content:string})=>m.content===systemPrompt)).toBe(true);
    expect(wire.messages.some((m:{content:string})=>m.content===message)).toBe(true);
    for(let id=1;id<=10;id++)expect(JSON.stringify(wire.messages).includes('T-'+String(id).padStart(2,'0')+':')).toBe(shown);
    expect(w.budget.spent()).toBe(transport.mock.calls.length);
  }
},30000);

it('keeps a lost response reserved and refuses to repeat the uncertain send', async()=>{
  const w=world();
  transport.mockRejectedValue(new Error('synthetic disconnect'));
  const adapter=w.resolve();
  const run=()=>adapter.startRun({agentSpec:{agentId:'diagnostician',schemaVersion:'v1'},taskRef:{taskId:'synthetic'},
    inputPayload:'synthetic input',contextItems:[],timeoutMs:3000});
  await expect(run()).rejects.toThrow();
  await expect(run()).rejects.toThrow(/unreconciled/);
  expect(transport).toHaveBeenCalledTimes(1);
  expect(w.budget.snapshot()).toMatchObject({spent:1,reservedMicros:2,claims:[{outcome:{status:'unknown'}}]});
},20000);

it('admits exactly one final attempt under contention through the CLI adapter', async()=>{
  const w=world();
  for(let i=0;i<39;i++) expect(w.budget.claim({purpose:'fixture',costMicros:2}).ok).toBe(true);
  transport.mockImplementation(reply);
  const adapters=Array.from({length:4},()=>w.resolve());
  const outcomes=await Promise.allSettled(adapters.map((adapter,i)=>adapter.startRun({
    agentSpec:{agentId:'diagnostician',schemaVersion:'v1'},taskRef:{taskId:String(i)},
    inputPayload:'synthetic input',contextItems:[],timeoutMs:3000})));
  expect(outcomes.filter(x=>x.status==='fulfilled')).toHaveLength(1);
  expect(transport).toHaveBeenCalledTimes(1);
  expect(w.budget.snapshot()).toMatchObject({spent:40,reservedMicros:80});
},20000);

it('charges both L2 turns and binds read_principles results to the next SDK request', async () => {
  const w = world();
  const candidate = {candidates:[{ candidateIndex:0, badDecision:'x',
    betterDecision:'y', rationale:'r', confidence:0.5, riskLevel:'low', strategicPerspective:'s' }],
    contextRefs:['ref-1']};
  function tool(name:string,args:unknown) {
    const delta = {role:'assistant', tool_calls:[{index:0,id:'call_'+name,type:'function',
      function:{name,arguments:JSON.stringify(args)}}]};
    const frames = [{choices:[{index:0,delta,finish_reason:null}]},
      {choices:[{index:0,delta:{},finish_reason:'tool_calls'}],usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2}}];
    return new Response(frames.map(x=>'data: '+JSON.stringify(x)+'\n\n').join('')+'data: [DONE]\n\n',
      {status:200,headers:{'content-type':'text/event-stream'}});
  }
  transport.mockImplementationOnce(()=>tool('read_principles',{}))
    .mockImplementationOnce(()=>tool('submit_output',candidate))
    .mockImplementation(()=>{throw new Error('unexpected extra send')});
  const adapter = w.resolve(true);
  expect(adapter.constructor.name).toBe('L2AgentLoopAdapter');
  const {systemPrompt} = new DreamerPromptBuilder().buildPrompt({
    taskId:'task-dreamer-1',contextHash:'fixture',contextRefs:['ref-1'],predecessorOutput:{},
  });
  const handle = await adapter.startRun({agentSpec:{agentId:'dreamer',schemaVersion:'v1'},taskRef:{taskId:'task-dreamer-1'},
    systemPrompt,inputPayload:'fixture',contextItems:[],outputSchemaRef:'dreamer-output',timeoutMs:10000});
  expect((await adapter.fetchOutput(handle.runId))?.payload).toEqual(candidate);
  expect(transport).toHaveBeenCalledTimes(2);
  const second=JSON.parse(transport.mock.calls[1][1].body);
  expect(second.messages).toContainEqual(expect.objectContaining({role:'tool',tool_call_id:'call_read_principles'}));
  expect(second.messages[0]?.content).toContain('MODEL OUTPUT CONTRACT (V2.2) — omit valid, taskId, generatedAt and sourcePainId (runner-owned):');
  expect(second.messages[0]?.content).toContain('submit your final candidates and contextRefs. The runner supplies the envelope.');
  expect(second.messages[0]?.content).not.toContain('submit your final DreamerOutputV1');
  const result = second.messages.find((m:{role:string}) => m.role === 'tool');
  expect(result.content).toContain('No internalized active principles yet.');
  for (const principle of CORE_PRINCIPLES) {
    expect(result.content.includes(principle.id + ': ' + principle.statement)).toBe(CORE_DISPLAY.early);
    if (!CORE_DISPLAY.early) expect(JSON.stringify(second)).not.toContain(principle.id);
  }
  expect(w.budget.spent()).toBe(2);
},20000);
