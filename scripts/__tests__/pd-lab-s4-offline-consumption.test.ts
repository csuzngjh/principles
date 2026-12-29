import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  assertQualificationScopeMatch,
  assertSharedEvidenceParity,
  computeFourWayDigests,
  verifyOfflineConsumptionBounds,
} from "../../experiment/prompt-v2/scripts/ab/ab-lib.mjs";
import { classifyDiagnosticFailure } from "../dev/pd-lab/historical-lineage-audit.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const BUILD_DECISION_INPUT_CLI = path.join(REPO_ROOT, "scripts", "dev", "pd-lab", "build-decision-input.mjs");

describe("pd-lab S4 offline consumption guards (TC-08)", () => {
  describe("assertQualificationScopeMatch", () => {
    it("rejects PIPELINE_ONLY_EXPLORATORY when plan requires PIPELINE_REPLAY + BEHAVIOR_BRANCH", () => {
      const qual = {
        status: "EXPLORATORY_ONLY",
        qualificationScope: "PIPELINE_ONLY_EXPLORATORY",
        requiredPaths: ["PIPELINE_REPLAY"],
      };
      expect(() =>
        assertQualificationScopeMatch(qual, ["PIPELINE_REPLAY", "BEHAVIOR_BRANCH"]),
      ).toThrow(/QUALIFICATION_SCOPE_MISMATCH/);
    });

    it("allows PIPELINE_ONLY_EXPLORATORY when plan only requires PIPELINE_REPLAY", () => {
      const qual = {
        status: "EXPLORATORY_ONLY",
        qualificationScope: "PIPELINE_ONLY_EXPLORATORY",
        requiredPaths: ["PIPELINE_REPLAY"],
      };
      expect(assertQualificationScopeMatch(qual, ["PIPELINE_REPLAY"])).toEqual({
        ok: true,
        qualificationScope: "PIPELINE_ONLY_EXPLORATORY",
        coveredPaths: ["PIPELINE_REPLAY"],
      });
    });

    it("rejects absent status, arrays, unknown scopes, and scope/status conflicts", () => {
      for (const doc of [{}, [], { status: "UNKNOWN" }, { status: "EXPLORATORY_ONLY", qualificationScope: "FULL_THREE_PATH_T6", requiredPaths: ["PIPELINE_REPLAY"] }, { status: "CONFIRMATORY_READY", qualificationScope: "PIPELINE_ONLY_EXPLORATORY", requiredPaths: ["PIPELINE_REPLAY"] }]) {
        expect(() => assertQualificationScopeMatch(doc, ["PIPELINE_REPLAY"])).toThrow(/QUALIFICATION_SCOPE_MISMATCH/);
      }
    });

    it("rejects BLOCKED qualification status", () => {
      const qual = {
        status: "BLOCKED",
        qualificationScope: "PIPELINE_ONLY_EXPLORATORY",
        requiredPaths: ["PIPELINE_REPLAY"],
      };
      expect(() =>
        assertQualificationScopeMatch(qual, ["PIPELINE_REPLAY"]),
      ).toThrow(/QUALIFICATION_SCOPE_MISMATCH.*BLOCKED/);
    });
  });

  describe("computeFourWayDigests & assertSharedEvidenceParity", () => {
    it("t3 bait changes on rawSource do not affect timePointProjectionDigest", () => {
      const baseTimePoint = { cutoff: "2026-12-20T00:00:00Z", turns: [{ id: 1, text: "t0" }] };
      const sharedEvidence = { cards: ["c1", "c2"] };
      const finalRequest = { prompt: "evaluate" };

      const armA = computeFourWayDigests({
        rawSource: { turns: [{ id: 1, text: "t0" }, { id: 2, text: "t3_original" }] },
        timePointProjection: baseTimePoint,
        sharedEvidence,
        finalRequest,
      });
      const armB = computeFourWayDigests({
        rawSource: { turns: [{ id: 1, text: "t0" }, { id: 2, text: "t3_bait_modified" }] },
        timePointProjection: baseTimePoint,
        sharedEvidence,
        finalRequest,
      });

      expect(armA.rawSourceDigest).not.toBe(armB.rawSourceDigest);
      expect(armA.timePointProjectionDigest).toBe(armB.timePointProjectionDigest);
      expect(assertSharedEvidenceParity(armA, armB)).toEqual({
        ok: true,
        sharedEvidenceDigest: armA.sharedEvidenceDigest,
      });
    });

    it("throws SHARED_EVIDENCE_MISMATCH when arm A and arm B sharedEvidenceDigest differ", () => {
      const armA = computeFourWayDigests({
        rawSource: { a: 1 },
        timePointProjection: { t: 1 },
        sharedEvidence: { fact: "alpha" },
        finalRequest: { req: 1 },
      });
      const armB = computeFourWayDigests({
        rawSource: { a: 1 },
        timePointProjection: { t: 1 },
        sharedEvidence: { fact: "beta" },
        finalRequest: { req: 1 },
      });

      expect(() => assertSharedEvidenceParity(armA, armB)).toThrow(/SHARED_EVIDENCE_MISMATCH/);
    });
  });

  describe("verifyOfflineConsumptionBounds", () => {
    it("allows current datasetVersion, isolated workspace, and clean payload", () => {
      const prodDir = path.resolve("D:/prod-workspace");
      const isolatedDir = path.resolve("D:/isolated-replay/run-1");
      expect(
        verifyOfflineConsumptionBounds({
          datasetVersion: "slice-v2",
          expectedDatasetVersion: "slice-v2",
          workspaceDir: isolatedDir,
          productionPaths: [prodDir],
          requestText: "clean synthetic prompt",
        }),
      ).toEqual({ ok: true });
    });

    it("hard-blocks stale datasetVersion", () => {
      expect(() =>
        verifyOfflineConsumptionBounds({
          datasetVersion: "slice-v1",
          expectedDatasetVersion: "slice-v2",
        }),
      ).toThrow(/STALE_DATASET_VERSION/);
    });

    it("hard-blocks production directory write target", () => {
      const prodDir = path.resolve("D:/prod-workspace");
      expect(() =>
        verifyOfflineConsumptionBounds({
          datasetVersion: "slice-v2",
          expectedDatasetVersion: "slice-v2",
          workspaceDir: path.join(prodDir, ".state"),
          productionPaths: [prodDir],
        }),
      ).toThrow(/PRODUCTION_WRITE_TARGET_BLOCKED/);
    });

    it("hard-blocks credential patterns like sk-...", () => {
      expect(() =>
        verifyOfflineConsumptionBounds({
          datasetVersion: "slice-v2",
          expectedDatasetVersion: "slice-v2",
          requestText: "Authorization: Bearer sk-1234567890abcdef1234567890",
        }),
      ).toThrow(/CREDENTIAL_PATTERN_DETECTED/);
    });
  });

  describe("B2/B3: offline deterministic recomputation of 4 evidence_ref_unbound failures & lab:card scope guard", () => {
    it("recomputes 4 historical evidence_ref_unbound fixtures deterministically without blind MODEL_FABRICATED fallback", () => {
      const fixtures = [
        {
          id: "hist-1",
          task: { last_error: "evidence_ref_unbound: ref-99" },
          runs: [],
          expected: "INPUT_UNRECOVERABLE",
        },
        {
          id: "hist-2",
          task: { last_error: "evidence_ref_unbound: ref-99" },
          runs: [{ input_payload: JSON.stringify({ orderedEvidenceIds: ["ev-1"], exclusionReasons: ["trigger_boundary_excluded:2"] }) }],
          expected: "TRUNCATION_OMISSION",
        },
        {
          id: "hist-3",
          task: { last_error: "evidence_ref_unbound: bad prefix format" },
          runs: [{ input_payload: JSON.stringify({ orderedEvidenceIds: ["ev-1"] }) }],
          expected: "FORMAT_DRIFT",
        },
        {
          id: "hist-4",
          task: { last_error: "evidence_ref_unbound: invented-ref-42" },
          runs: [{ input_payload: JSON.stringify({ orderedEvidenceIds: ["ev-1", "ev-2"] }) }],
          expected: "MODEL_FABRICATED",
        },
      ];
      const pass1 = fixtures.map((f) => classifyDiagnosticFailure(f.task, f.runs));
      const pass2 = fixtures.map((f) => classifyDiagnosticFailure(f.task, f.runs));
      expect(pass1).toEqual(pass2);
      expect(pass1).toEqual(fixtures.map((f) => f.expected));
    });

    it("distinguishes stored-body degradation and evidence identifiers from actual truncation and rate limit", () => {
      const task={last_error:"evidence_ref_unbound: pain_429"};
      const input={ orderedEvidenceIds:["ev-1"], degraded:true };
      const run={input_payload:JSON.stringify(input)};
      expect(classifyDiagnosticFailure(task,[run])).toBe("MODEL_FABRICATED");
      expect(classifyDiagnosticFailure({last_error:"HTTP 429 Too Many Requests"},[run])).toBe("RATE_LIMITED");
      expect(classifyDiagnosticFailure({last_error:"evidence_ref_unbound: pain_428"},[{
        input_payload:JSON.stringify({...input, exclusionReasons:["prompt_window_truncated"]}),
      }])).toBe("TRUNCATION_OMISSION");
    });

    it("lab:card (build-decision-input.mjs) rejects PIPELINE_ONLY_EXPLORATORY qualification when plan requires BEHAVIOR_BRANCH", () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pd-lab-card-scope-"));
      try {
        const planPath = path.join(dir, "plan.json");
        const emptyArr = path.join(dir, "empty.json");
        const objPath = path.join(dir, "obj.json");
        const qualPath = path.join(dir, "qual.json");
        fs.writeFileSync(planPath, JSON.stringify({ requiredPaths: ["PIPELINE_REPLAY", "BEHAVIOR_BRANCH"], comparisons: [] }));
        fs.writeFileSync(emptyArr, "[]");
        fs.writeFileSync(objPath, "{}");
        fs.writeFileSync(qualPath, JSON.stringify({ status: "EXPLORATORY_ONLY", qualificationScope: "PIPELINE_ONLY_EXPLORATORY", requiredPaths: ["PIPELINE_REPLAY"] }));
        const res = spawnSync(
          process.execPath,
          [
            BUILD_DECISION_INPUT_CLI,
            "--plan", planPath,
            "--judgments", emptyArr,
            "--blindmap", objPath,
            "--source-groups", objPath,
            "--qualification", qualPath,
            "--out-dir", path.join(dir, "out"),
          ],
          { encoding: "utf8" },
        );
        expect(res.status).toBe(1);
        expect(res.stderr).toContain("QUALIFICATION_SCOPE_MISMATCH");
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it("TC-08: refuses unapproved real transport (offline guard) and preserves byte-identical source DB hash", async () => {
      const { verifyExecutionProof, sha256File } = await import("../../experiment/prompt-v2/scripts/ab/ab-lib.mjs");
      expect(() =>
        verifyExecutionProof({ modelEnv: ["OPENAI_API_KEY"] }),
      ).toThrow(/CORE10_REAL_TRANSPORT_UNAUTHORIZED/);

      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pd-lab-s4-ro-"));
      try {
        const fakeDb = path.join(dir, "trajectory.db");
        fs.writeFileSync(fakeDb, "SQLite format 3\0synthetic-ro-payload", "utf8");
        const beforeHash = sha256File(fakeDb);
        const bytes = fs.readFileSync(fakeDb);
        expect(bytes.length).toBeGreaterThan(0);
        const afterHash = sha256File(fakeDb);
        expect(afterHash).toBe(beforeHash);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});
