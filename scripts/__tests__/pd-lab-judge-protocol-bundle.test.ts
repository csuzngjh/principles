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

  it("assembles a valid pd-lab-judge-protocol-bundle.v1 and passes judge-protocol-validate.mjs (exit 0)", () => {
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
