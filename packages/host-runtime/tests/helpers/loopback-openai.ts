import { createServer, type Server } from 'node:http';

const MODEL = 'pd-test-model';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface FakeOpenAi {
  readonly baseUrl: string;
  readonly requests: Array<Record<string, unknown>>;
  close(): Promise<void>;
}

type FakeOpenAiResponse = string | { status: number; body: string } | { disconnect: true };

export function startFakeOpenAi(responsePayloads: FakeOpenAiResponse[]): Promise<FakeOpenAi> {
  return new Promise((resolve, reject) => {
    const requests: Array<Record<string, unknown>> = [];
    let index = 0;
    const server: Server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        try {
          const parsed: unknown = JSON.parse(raw);
          requests.push(isRecord(parsed) ? parsed : { raw });
        } catch {
          requests.push({ raw });
        }
        const content = responsePayloads[Math.min(index, responsePayloads.length - 1)] ?? '{}';
        index += 1;
        if (typeof content !== 'string') {
          if ('disconnect' in content) {
            req.socket.destroy();
          } else {
            res.writeHead(content.status, { 'content-type': 'application/json' });
            res.end(content.body);
          }
          return;
        }
        // pi-ai's completeSimple consumes the provider's SSE stream, so the
        // fake endpoint answers with the canonical chat.completion.chunk frames
        // (content delta, then a finish_reason=stop frame, then [DONE]).
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const base = {
          id: 'chatcmpl-pd-test',
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: MODEL,
        };
        res.write(`data: ${JSON.stringify({
          ...base,
          choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }],
        })}\n\n`);
        res.write(`data: ${JSON.stringify({
          ...base,
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        })}\n\n`);
        res.end('data: [DONE]\n\n');
      });
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('fake OpenAI endpoint did not bind a TCP port'));
        return;
      }
      resolve({
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        requests,
        close: () => new Promise<void>((done, fail) => {
          server.closeAllConnections?.();
          server.close((error) => (error ? fail(error) : done()));
        }),
      });
    });
  });
}

