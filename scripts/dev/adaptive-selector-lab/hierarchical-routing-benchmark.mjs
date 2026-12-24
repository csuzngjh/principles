#!/usr/bin/env node
/**
 * Reproducible 500–1000 Principle Hierarchical Routing Benchmark.
 *
 * Usage:
 *   node scripts/dev/adaptive-selector-lab/hierarchical-routing-benchmark.mjs --mode mock --count 500
 *   node scripts/dev/adaptive-selector-lab/hierarchical-routing-benchmark.mjs --mode local-llm --endpoint http://127.0.0.1:11434/v1/chat/completions --model qwen2.5:3b --count 500
 *
 * Zero keywords, zero embeddings. Default `--mode mock` makes zero network calls.
 */
import { performance } from 'node:perf_hooks';
import {
  buildPrincipleDomainCards,
  scoreCandidatesHierarchically,
  scoreCandidatesWithLocalLlm,
} from '../../../packages/host-runtime/dist/index.js';

function parseArgs(argv) {
  const args = { mode: 'mock', count: 500, endpoint: 'http://127.0.0.1:11434/v1/chat/completions', model: 'qwen2.5:3b' };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const val = argv[i + 1];
    if (key === '--mode' && val) args.mode = val;
    if (key === '--count' && val) args.count = Math.max(1, Number.parseInt(val, 10) || 500);
    if (key === '--endpoint' && val) args.endpoint = val;
    if (key === '--model' && val) args.model = val;
  }
  return args;
}

const DOMAINS = [
  'Git', 'Database', 'Security', 'Frontend', 'Testing',
  'Release', 'Performance', 'Billing', 'Auth', 'Observability',
  'Storage', 'Networking', 'API', 'CLI', 'Docs',
  'Build', 'Containers', 'Queues', 'Caching', 'Search',
];

function makeCorpus(count) {
  return Array.from({ length: count }, (_, i) => {
    const domain = DOMAINS[i % DOMAINS.length];
    const idx = i + 1;
    const padded = String(idx).padStart(4, '0');
    return {
      principleId: `p-${padded}`,
      identityKind: 'ledger_uuid',
      title: `${domain} Rule ${idx}`,
      text: `When working on ${domain} task #${idx}, verify invariant ${idx} before applying workspace changes.`,
      applicability: [`[${domain}] Scenario ${idx}`],
      artifactId: `art-${padded}`,
      activationId: `act-${padded}`,
      artifactContentSha256: `sha-${padded}`,
      authority: 'owner',
    };
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const corpus = makeCorpus(args.count);
  const cards = buildPrincipleDomainCards(corpus);
  const instruction = 'Check Database task #42 migration transaction isolation level before deploying.';

  let httpCalls = 0;
  const mockFetch = async (_url, init) => {
    httpCalls += 1;
    const req = JSON.parse(String(init?.body ?? '{}'));
    const userMsg = JSON.parse(req.messages[1].content);
    const scores = {};
    for (const c of userMsg.candidates) {
      if (c.text.startsWith('Domain "Database')) scores[c.ref] = 0.92;
      else if (c.text.startsWith('Domain "')) scores[c.ref] = 0.1;
      else if (c.text.includes('Database task #42')) scores[c.ref] = 0.96;
      else scores[c.ref] = 0.12;
    }
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ insufficient_context: false, scores }) } }],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };

  const fetchImpl = args.mode === 'mock'
    ? mockFetch
    : async (url, init) => {
      httpCalls += 1;
      return globalThis.fetch(url, init);
    };

  const started = performance.now();
  const outcome = await scoreCandidatesHierarchically({
    candidates: corpus,
    currentInstruction: instruction,
    model: { endpoint: args.endpoint, model: args.model, apiKeyEnv: '' },
    fetchImpl,
    maxConcurrency: 4,
    requestTimeoutMs: 15_000,
    scoreFlat: scoreCandidatesWithLocalLlm,
  });
  const elapsedMs = Math.round(performance.now() - started);

  const flatCallsBaseline = Math.ceil(args.count / 12);
  const report = {
    mode: args.mode,
    corpusCount: args.count,
    domainCards: cards.length,
    status: outcome.status,
    reason: outcome.reason,
    httpCalls,
    flatCallsBaseline,
    callReductionPct: Math.round((1 - httpCalls / flatCallsBaseline) * 100),
    elapsedMs,
    targetScore: outcome.scores.get('act-0042') ?? null,
    routing: outcome.routing ?? null,
  };
  console.log(JSON.stringify(report, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
