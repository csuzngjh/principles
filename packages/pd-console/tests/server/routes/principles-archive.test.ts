import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { handlePrinciplesRoute, disposePrinciplesModels } from "../../../src/server/routes/principles.js";
import { PrinciplesConsoleModel } from "../../../src/server/models/PrinciplesConsoleModel.js";
import { SqliteConnection } from '@principles/core/runtime';
import { validateSubmissionAnchor } from '@principles/core/runtime/pain-submit-capability';

// ── Test utilities ───────────────────────────────────────────────────────────

function createMockRequest(
  method: string,
  options?: { body?: unknown; subPath?: string },
): IncomingMessage {
  const req = {
    method,
    url: `/api/principles${options?.subPath ?? ""}`,
  } as unknown as IncomingMessage;
  return req;
}

function createMockResponse(): ServerResponse & { _body: string; statusCode: number } {
  const res = {
    headersSent: false,
    statusCode: 200,
    _headers: {} as Record<string, string>,
    _body: "",
    writeHead: vi.fn(function (this: unknown, statusCode: number, headers?: Record<string, string>) {
      (this as { statusCode: number }).statusCode = statusCode;
      if (headers) {
        Object.assign((this as { _headers: Record<string, string> })._headers, headers);
      }
      return this;
    }),
    end: vi.fn(function (this: unknown, data?: string) {
      if (data !== undefined) {
        (this as { _body: string })._body = data;
      }
      return this;
    }),
  } as unknown as ServerResponse & { _body: string; statusCode: number };
  return res;
}

function writeLedger(workspaceDir: string, tree: Record<string, unknown>): void {
  const stateDir = path.join(workspaceDir, ".state");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, "principle_training_state.json"),
    JSON.stringify({ _tree: tree }, null, 2),
    "utf8",
  );
}

function readLedger(workspaceDir: string): Record<string, unknown> | null {
  const ledgerPath = path.join(workspaceDir, ".state", "principle_training_state.json");
  if (!fs.existsSync(ledgerPath)) return null;
  const content = fs.readFileSync(ledgerPath, "utf8");
  const parsed = JSON.parse(content) as Record<string, unknown>;
  return (parsed._tree ?? parsed.tree) as Record<string, unknown>;
}

// Runtime type narrowing helper (rc-2-no-as-bypass: no `as any` on untrusted
// parsed JSON). Narrows unknown → Record for nested ledger field access.
function asRecord(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe("Principles archive and unarchive routes", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pd-principles-test-"));
  });

  afterEach(() => {
    disposePrinciplesModels();
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it("POST /api/principles/:id/archive changes status to archived", async () => {
    writeLedger(tempDir, {
      principles: {
        p1: {
          id: "p1",
          status: "active",
          text: "Test Rule",
          triggerPattern: "t1",
          action: "a1",
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
      },
      rules: {},
      implementations: {},
      metrics: {},
      lastUpdated: "2026-05-01T00:00:00Z",
    });

    const req = createMockRequest("POST", { subPath: "/p1/archive" });
    const res = createMockResponse();

    await handlePrinciplesRoute({
      req,
      res,
      workspaceDir: tempDir,
      subPath: "/p1/archive",
    });

    expect(res.statusCode).toBe(200);
    const parsed = JSON.parse(res._body);
    expect(parsed.success).toBe(true);
    expect(parsed.data.principleId).toBe("p1");

    // Verify DB state
    const ledger = readLedger(tempDir);
    expect(ledger).not.toBeNull();
    if (!ledger) throw new Error("ledger should not be null");
    const principles = asRecord(ledger.principles);
    const p = asRecord(principles.p1);
    expect(p.status).toBe("archived");
  });

  it("POST /api/principles/:id/undo restores the just-archived active principle", async () => {
    writeLedger(tempDir, {
      principles: {
        p1: {
          id: "p1",
          status: "active",
          text: "Test Rule",
          triggerPattern: "t1",
          action: "a1",
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
      },
      rules: {},
      implementations: {},
      metrics: {},
      lastUpdated: "2026-05-01T00:00:00Z",
    });

    const archived = createMockResponse();
    await handlePrinciplesRoute({ req: createMockRequest("POST", { subPath: "/p1/archive" }), res: archived, workspaceDir: tempDir, subPath: "/p1/archive" });
    expect(archived.statusCode).toBe(200);
    const req = createMockRequest("POST", { subPath: "/p1/unarchive" });
    const res = createMockResponse();

    await handlePrinciplesRoute({
      req,
      res,
      workspaceDir: tempDir,
      subPath: "/p1/unarchive",
    });

    expect(res.statusCode).toBe(200);
    const parsed = JSON.parse(res._body);
    expect(parsed.success).toBe(true);
    expect(parsed.data.principleId).toBe("p1");

    // Verify DB state
    const ledger = readLedger(tempDir);
    expect(ledger).not.toBeNull();
    if (!ledger) throw new Error("ledger should not be null");
    const principles = asRecord(ledger.principles);
    const p = asRecord(principles.p1);
    expect(p.status).toBe("active");
  });


  it("refuses to archive or undo a pending candidate; the real SQLite approval and anchor remain unchanged", async () => {
    const id = '11111111-1111-4111-8111-111111111111';
    writeLedger(tempDir, {
      principles: { [id]: { id, version: 1, status: 'candidate', text: 'Finish the current task before switching.', triggerPattern: 'current task', action: 'finish', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' } },
      rules: {}, implementations: {}, metrics: {}, lastUpdated: '2026-01-01T00:00:00Z',
    });
    const conn = new SqliteConnection({ workspaceDir: tempDir });
    try {
      const db = conn.getDb();
      db.prepare("INSERT INTO pi_artifacts (artifact_id, artifact_kind, source_task_id, source_principle_id, content_json, created_at, updated_at) VALUES ('a1','test','t1',?,'{}','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')").run(id);
      db.prepare("INSERT INTO approvals (approval_id, artifact_id, channel, risk_level, status, requested_at) VALUES ('apr-1','a1','prompt','low','pending','2026-01-01T00:00:00Z')").run();
      const before = fs.readFileSync(path.join(tempDir, '.state', 'principle_training_state.json'), 'utf8');
      for (const op of ['archive', 'unarchive']) {
        const subPath = `/${id}/${op}`;
        const res = createMockResponse();
        await handlePrinciplesRoute({ req: createMockRequest('POST', { subPath }), res, workspaceDir: tempDir, subPath });
        expect(res.statusCode).toBe(409);
      }
      expect(fs.readFileSync(path.join(tempDir, '.state', 'principle_training_state.json'), 'utf8')).toBe(before);
      expect(db.prepare("SELECT status FROM approvals WHERE approval_id = 'apr-1'").get()).toEqual({ status: 'pending' });
      expect(db.prepare('SELECT COUNT(*) AS count FROM activations').get()).toEqual({ count: 0 });
      expect(validateSubmissionAnchor({ stateDir: path.join(tempDir, '.state'), anchorType: 'established_principle', anchorRef: id + '@1' })).toMatchObject({ ok: false, code: 'anchor_not_currently_valid' });
    } finally { conn.close(); }
  });

  it("refuses to guess the status of an already archived historical principle", async () => {
    writeLedger(tempDir, {
      principles: { p1: { id: 'p1', version: 1, status: 'archived', text: 'Historical principle', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z' } },
      rules: {}, implementations: {}, metrics: {}, lastUpdated: '2026-01-02T00:00:00Z',
    });
    const file = path.join(tempDir, '.state', 'principle_training_state.json');
    const before = fs.readFileSync(file, 'utf8');
    const subPath = '/p1/unarchive';
    const res = createMockResponse();
    await handlePrinciplesRoute({ req: createMockRequest('POST', { subPath }), res, workspaceDir: tempDir, subPath });
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res._body).error).toBe('undo_not_available');
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  it.each(['expired', 'changed'] as const)("refuses a %s undo without modifying the current ledger", async (kind) => {
    writeLedger(tempDir, {
      principles: { p1: { id: 'p1', version: 1, status: 'active', text: 'Current principle', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' } },
      rules: {}, implementations: {}, metrics: {}, lastUpdated: '2026-01-01T00:00:00Z',
    });
    const file = path.join(tempDir, '.state', 'principle_training_state.json');
    const archived = createMockResponse();
    await handlePrinciplesRoute({ req: createMockRequest('POST', { subPath: '/p1/archive' }), res: archived, workspaceDir: tempDir, subPath: '/p1/archive' });
    expect(archived.statusCode).toBe(200);
    const now = Date.now();
    const time = kind === 'expired' ? vi.spyOn(Date, 'now').mockReturnValue(now + 61_000) : undefined;
    try {
      if (kind === 'changed') {
        const ledger = JSON.parse(fs.readFileSync(file, 'utf8'));
        ledger._tree.principles.p1.updatedAt = '2026-01-02T00:00:00Z';
        fs.writeFileSync(file, JSON.stringify(ledger), 'utf8');
      }
      const before = fs.readFileSync(file, 'utf8');
      const subPath = '/p1/unarchive';
      const res = createMockResponse();
      await handlePrinciplesRoute({ req: createMockRequest('POST', { subPath }), res, workspaceDir: tempDir, subPath });
      expect(res.statusCode).toBe(409);
      expect(fs.readFileSync(file, 'utf8')).toBe(before);
    } finally { time?.mockRestore(); }
  });

  it("model archive/unarchive returns false when file system fails", async () => {
    // Passing null/empty/invalid directory to trigger fs error
    const badModel = new PrinciplesConsoleModel("\0");
    const archiveResult = await badModel.archivePrinciple("p1");
    expect(archiveResult).toBe(false);

    const unarchiveResult = await badModel.unarchivePrinciple("p1");
    expect(unarchiveResult).toBe(false);
  });

  it("POST /api/principles//archive returns 400 when ID is missing", async () => {
    const req = createMockRequest("POST", { subPath: "//archive" });
    const res = createMockResponse();

    await handlePrinciplesRoute({
      req,
      res,
      workspaceDir: tempDir,
      subPath: "//archive",
    });

    expect(res.statusCode).toBe(400);
    const parsed = JSON.parse(res._body);
    expect(parsed.success).toBe(false);
    expect(parsed.error).toBe("invalid_principle_id");
  });

  it("POST /api/principles/:id/archive returns 400 when ID is invalid URL encoded", async () => {
    const req = createMockRequest("POST", { subPath: "/%E0%A0/archive" });
    const res = createMockResponse();

    await handlePrinciplesRoute({
      req,
      res,
      workspaceDir: tempDir,
      subPath: "/%E0%A0/archive",
    });

    expect(res.statusCode).toBe(400);
    const parsed = JSON.parse(res._body);
    expect(parsed.success).toBe(false);
    expect(parsed.error).toBe("invalid_principle_id");
  });

  it("POST /api/principles/:id/archive returns 500 when model returns false", async () => {
    const req = createMockRequest("POST", { subPath: "/p1/archive" });
    const res = createMockResponse();

    // Use bad workspace directory to trigger model failure (returns false)
    await handlePrinciplesRoute({
      req,
      res,
      workspaceDir: "\0",
      subPath: "/p1/archive",
    });

    expect(res.statusCode).toBe(500);
    const parsed = JSON.parse(res._body);
    expect(parsed.success).toBe(false);
    expect(parsed.error).toBe("archive_failed");
  });

  it("POST /api/principles/:id/unarchive returns 500 when model returns false", async () => {
    const req = createMockRequest("POST", { subPath: "/p1/unarchive" });
    const res = createMockResponse();

    // Use bad workspace directory to trigger model failure (returns false)
    await handlePrinciplesRoute({
      req,
      res,
      workspaceDir: "\0",
      subPath: "/p1/unarchive",
    });

    expect(res.statusCode).toBe(500);
    const parsed = JSON.parse(res._body);
    expect(parsed.success).toBe(false);
    expect(parsed.error).toBe("unarchive_failed");
  });

  it("POST /api/principles/:id/archive returns 500 when model throws error", async () => {
    const req = createMockRequest("POST", { subPath: "/p1/archive" });
    const res = createMockResponse();

    const spy = vi.spyOn(PrinciplesConsoleModel.prototype, "archivePrinciple")
      .mockRejectedValue(new Error("forced archive error"));

    try {
      await handlePrinciplesRoute({
        req,
        res,
        workspaceDir: tempDir,
        subPath: "/p1/archive",
      });

      expect(res.statusCode).toBe(500);
      const parsed = JSON.parse(res._body);
      expect(parsed.success).toBe(false);
      expect(parsed.message).toBe("forced archive error");
    } finally {
      spy.mockRestore();
    }
  });

  it("POST /api/principles/:id/unarchive returns 500 when model throws error", async () => {
    const req = createMockRequest("POST", { subPath: "/p1/unarchive" });
    const res = createMockResponse();

    const spy = vi.spyOn(PrinciplesConsoleModel.prototype, "unarchivePrinciple")
      .mockRejectedValue(new Error("forced unarchive error"));

    try {
      await handlePrinciplesRoute({
        req,
        res,
        workspaceDir: tempDir,
        subPath: "/p1/unarchive",
      });

      expect(res.statusCode).toBe(500);
      const parsed = JSON.parse(res._body);
      expect(parsed.success).toBe(false);
      expect(parsed.message).toBe("forced unarchive error");
    } finally {
      spy.mockRestore();
    }
  });
});
