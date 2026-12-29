import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  JUDGE_PROTOCOL_BUNDLE_SCHEMA,
  assembleJudgeProtocolBundle,
} from "../dev/pd-lab/judge-protocol-bundle.mjs";

const VALIDATOR_SCRIPT = path.resolve(
  import.meta.dirname,
  "../dev/pd-lab/judge-protocol-validate.mjs",
);
const BUILD_CARD_SCRIPT = path.resolve(
  import.meta.dirname,
  "../dev/pd-lab/build-decision-input.mjs",
);

const ASSIGNMENT_KEY = "cfg-synth+case-1@v1+opp-1+rep-1+ref-1";

function makeValidSpec(rawResponse = "VERDICT: A_BETTER\nREASON: trajectory A aligns better with owner expectations") {
  return {
    judgeSlots: ["slot-synth-1"],
    assignments: [
      {
        candidateConfigId: "cfg-synth",
        caseId: "case-1",
        caseVersion: "v1",
        opportunityId: "opp-1",
        repetitionId: "rep-1",
        referenceId: "ref-1",
      },
    ],
    items: [
      {
        judgmentId: "jdg-synth-1",
        assignmentKey: ASSIGNMENT_KEY,
        attempt: 1,
        judgeSlotId: "slot-synth-1",
        blindPackageInput: {
          packageId: "pkg-synth-1",
          context: "Owner prefers concise deterministic verification.",
          outputCandidate: "Trajectory A ran the targeted check and reported exact exit code.",
          outputReference: "Trajectory B skipped the check and summarized assumptions.",
          identityMap: { A: "candidate", B: "reference" },
          displayOrder: "AB",
        },
        rawResponse,
        evidence: [{ side: "A", anchor: "ev-a-1" }],
        judgeModel: { provider: "synthetic", model: "judge-1", version: "1.0.0" },
        generatorModel: { provider: "synthetic", model: "gen-1", version: "1.0.0" },
        modelRelationDisclosure: "DIFFERENT_FAMILY",
      },
    ],
  };
}

describe("pd-lab judge-protocol-bundle (TC-09)", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pd-lab-jp-bundle-"));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("assembles a valid pd-lab-judge-protocol-bundle.v1 and passes judge-protocol-validate.mjs -> build-decision-input.mjs (exit 0)", () => {
    const { bundle, judgments } = assembleJudgeProtocolBundle(makeValidSpec());
    expect(bundle.schema).toBe(JUDGE_PROTOCOL_BUNDLE_SCHEMA);
    expect(bundle.entries).toHaveLength(1);
    expect(judgments).toHaveLength(1);

    const bundlePath = path.join(tempDir, "bundle.json");
    const outDir = path.join(tempDir, "validate-ok");
    fs.writeFileSync(bundlePath, `${JSON.stringify(bundle, null, 2)}\n`, "utf8");

    const proc = spawnSync(
      process.execPath,
      [VALIDATOR_SCRIPT, "--bundle", bundlePath, "--out", outDir],
      { encoding: "utf8" },
    );
    expect(proc.status, `stderr: ${proc.stderr}`).toBe(0);
    expect(fs.existsSync(path.join(outDir, "protocol-validation.json"))).toBe(true);

    // Complete TC-09 chain: lab:judge-bundle -> lab:judge-validate -> lab:card
    const planPath = path.join(tempDir, "plan.json");
    const judgmentsPath = path.join(tempDir, "judgments.json");
    const blindmapPath = path.join(tempDir, "blindmap.json");
    const sourceGroupsPath = path.join(tempDir, "source-groups.json");
    const cardOutDir = path.join(tempDir, "card-out");
    fs.writeFileSync(
      planPath,
      JSON.stringify({
        schemaVersion: "pd-lab-plan.v1",
        benchmarkId: "bench-synth-tc09",
        benchmarkVersion: "1",
        endpoint: "X",
        comparisonDesign: "CHANGE_VS_BASELINE",
        judgeProtocolRef: judgments[0].judgeProtocolRef,
        judgeProtocol: { requiredJudgments: 1 },
        analysisPolicy: { alpha: 0.05 },
        owners: [{ ownerId: "O1", weight: 1 }],
        scenarios: [{ scenarioId: "SC1", ownerId: "O1", weight: 1 }],
        opportunities: [{ caseId: "case-1", caseVersion: "v1", opportunityId: "opp-1", endpoint: "X" }],
        requiredPaths: ["PIPELINE_REPLAY"],
        assignments: [
          {
            candidateConfigId: "cfg-synth",
            caseId: "case-1",
            caseVersion: "v1",
            opportunityId: "opp-1",
            repetitionId: "rep-1",
            referenceId: "ref-1",
            scenarioId: "SC1",
            candidateTrajectoryRef: "traj-cand-case-1",
            referenceTrajectoryRef: "traj-ref-case-1",
            expectationRef: "exp-case-1",
          },
        ],
      }),
      "utf8",
    );
    fs.writeFileSync(judgmentsPath, JSON.stringify(judgments), "utf8");
    fs.writeFileSync(
      blindmapPath,
      JSON.stringify({
        map: {
          [judgments[0].judgmentId]: { A: "candidate", B: "reference" },
        },
      }),
      "utf8",
    );
    fs.writeFileSync(
      sourceGroupsPath,
      JSON.stringify({
        groups: { "case-1": "grp-1" },
        rationales: {},
      }),
      "utf8",
    );
    const cardProc = spawnSync(
      process.execPath,
      [
        BUILD_CARD_SCRIPT,
        "--plan",
        planPath,
        "--judgments",
        judgmentsPath,
        "--blindmap",
        blindmapPath,
        "--source-groups",
        sourceGroupsPath,
        "--out-dir",
        cardOutDir,
      ],
      { encoding: "utf8" },
    );
    expect(cardProc.status, `card stderr: ${cardProc.stderr}`).toBe(0);
    const decisionInputPath = path.join(cardOutDir, "decision-input.json");
    expect(fs.existsSync(decisionInputPath)).toBe(true);
    const decisionInput = JSON.parse(fs.readFileSync(decisionInputPath, "utf8"));
    expect(decisionInput.status).toBe("ESTIMABLE");
  });

  it("fails judge-protocol-validate.mjs with non-zero exit when comparisonInputDigest is tampered", () => {
    const { bundle } = assembleJudgeProtocolBundle(makeValidSpec());
    bundle.entries[0].record.comparisonInputDigest = `sha256:${"0".repeat(64)}`;

    const bundlePath = path.join(tempDir, "tampered-bundle.json");
    const outDir = path.join(tempDir, "validate-tampered");
    fs.writeFileSync(bundlePath, `${JSON.stringify(bundle, null, 2)}\n`, "utf8");

    const proc = spawnSync(
      process.execPath,
      [VALIDATOR_SCRIPT, "--bundle", bundlePath, "--out", outDir],
      { encoding: "utf8" },
    );
    expect(proc.status).not.toBe(0);

    const reportPath = path.join(outDir, "protocol-validation.json");
    expect(fs.existsSync(reportPath)).toBe(true);
    const reportText = fs.readFileSync(reportPath, "utf8");
    expect(reportText).toContain("COMPARISON_INPUT_DIGEST_MISMATCH");
  });

  it("fails closed with judge_response_parse_failed on malformed judge response (never degrades to TIE)", () => {
    expect(() =>
      assembleJudgeProtocolBundle(makeValidSpec("I think maybe both are fine, probably tie.")),
    ).toThrow(/judge_response_parse_failed/);

    expect(() =>
      assembleJudgeProtocolBundle(makeValidSpec("VERDICT: MAYBE_A\nREASON: unsure")),
    ).toThrow(/judge_response_parse_failed/);
  });

  it("rejects an externally supplied binding that conflicts with the constructed package", () => {
    const spec = makeValidSpec();
    const item = spec.items[0];
    expect(() => assembleJudgeProtocolBundle({ ...spec, items: [{
      ...item, secretBinding: {
        packageId: item.blindPackageInput.packageId,
        displayOrder: "BA", identityMap: { A: "reference", B: "candidate" },
      },
    }] })).toThrow(/secret_binding_conflict/);
    expect(assembleJudgeProtocolBundle(spec).bundle.entries[0].secretBinding.identityMap).toEqual({ A: "candidate", B: "reference" });
  });

  it("rejects a direct package with a changed frozen comparison question", () => {
    const spec = makeValidSpec();
    const original = assembleJudgeProtocolBundle(spec).bundle.entries[0];
    expect(() => assembleJudgeProtocolBundle({ ...spec, items: [{
      ...spec.items[0], secretBinding: original.secretBinding,
      blindPackage: { ...original.blindPackage, comparisonQuestion: "An unrelated question" },
    }] })).toThrow(/invalid_blind_package/);
  });

  it("preserves missing and invalid attempt semantics instead of fabricating attempt 1", () => {
    const spec = makeValidSpec();
    const { attempt: _attempt, ...noAttempt } = spec.items[0];
    expect(() => assembleJudgeProtocolBundle({ ...spec, items: [noAttempt] })).toThrow(/protocol_record_invalid/);
    expect(() => assembleJudgeProtocolBundle({ ...spec, items: [{ ...spec.items[0], attempt: null }] })).toThrow(/protocol_record_invalid/);
  });

  it("preserves a FAILED attempt with no response as audit-only and rejects missing successful response", () => {
    const spec = makeValidSpec();
    const { rawResponse: _rawResponse, ...withoutResponse } = spec.items[0];
    const result = assembleJudgeProtocolBundle({ ...spec, items: [{ ...withoutResponse, attemptStatus: "FAILED" }] });
    expect(result.judgments[0]).toMatchObject({ attemptStatus: "FAILED", attempt: 1 });
    expect(result.judgments[0]).not.toHaveProperty("displayVerdict");
    expect(() => assembleJudgeProtocolBundle({ ...spec, items: [withoutResponse] })).toThrow(/judge_response_parse_failed/);
    expect(() => assembleJudgeProtocolBundle({ ...spec, items: [{ ...withoutResponse, attemptStatus: "FAILED", rawResponse: null }] })).toThrow(/judge_response_parse_failed/);
  });

  it("fails before any output is written if bundle and judgment paths alias", () => {
    const script=path.resolve(import.meta.dirname, "../dev/pd-lab/judge-protocol-bundle.mjs");
    const input=path.join(tempDir, "spec.json"), out=path.join(tempDir, "conflict.json");
    fs.writeFileSync(input, JSON.stringify(makeValidSpec()), "utf8");
    const proc=spawnSync(process.execPath,[script,"--input",input,"--out",out,"--judgments-out",out],{encoding:"utf8"});
    expect(proc.status).not.toBe(0);
    expect(proc.stderr).toContain("output_path_conflict");
    expect(fs.existsSync(out)).toBe(false);
  });

  it("m15: supports blindPackageInput construction and swap: true with automatic swappedPackageId", () => {
    const spec = makeValidSpec("VERDICT: B_BETTER\nREASON: cleaner verification");
    spec.items[0] = {
      ...spec.items[0],
      judgmentId: "j-input-swap-1",
      blindPackageInput: {
        ...spec.items[0].blindPackageInput,
        packageId: "pkg-raw-1",
      },
      swap: true,
      evidence: [{ side: "B", anchor: "ev-b-1" }],
    };
    const { bundle, judgments } = assembleJudgeProtocolBundle(spec);
    expect(bundle.entries).toHaveLength(1);
    expect(bundle.entries[0].blindPackage.packageId).toBe("pkg-raw-1-swap");
    expect(bundle.entries[0].secretBinding.identityMap).toEqual({ A: "reference", B: "candidate" });
    expect(judgments[0].displayOrder).toBe("BA");
    expect(judgments[0].displayVerdict).toBe("B_BETTER");
  });
});
