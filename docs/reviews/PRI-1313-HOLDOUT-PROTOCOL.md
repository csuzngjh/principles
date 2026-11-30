# PRI-1313 — Holdout Isolation Protocol (Agent B design output)

> **状态**：Design spec; governs how the PRI-1313 mutation-corpus holdout split is sealed, consumed, and — only if unavoidable — revised.
> **日期**：2026-11-30
> **范围**：`packages/host-runtime/tests/golden-trajectory/mutation-corpus/spec/holdout-spec.json`（7 variants，SEALED）与 `holdout-manifest.json`（digest + counts）。
> **契约权威**：`docs/reviews/PD-CAE-STAGE1A-REPLAY-CONTRACT.md` §2.7（P-2 禁止循环验证）、§10（evaluation outcome）、§5.5（模式分离）；`harness.ts` realism gates。

---

## 1. Isolation unit and the frozen split

The isolation unit is the **cell** `(baseFixtureId × mutationFamily)`. Each cell appears in EXACTLY ONE dataset across the whole corpus (25 cells: 18 development, 7 holdout). The authoritative cell table lives in `PRI-1313-MUTATION-CATALOG.md` §5; the holdout cells are additionally frozen in `holdout-manifest.json → familyCells`. This is enforced by code, not by convention: `verifyHoldoutSealing` (`mutation-corpus/oracle.ts`) derives the cell set from the sealed spec and requires it to equal `familyCells` exactly (both directions) with every entry on `dataset: "holdout"`. A materialized holdout variant whose cell is missing from `familyCells` therefore fails every holdout-consuming test (host-runtime structural gate and both holdout runners), which is a build failure, not a warning.

Holdout composition (frozen at v1):

| Dimension | Requirement | Actual |
| --- | --- | --- |
| positive_control | ≥1 | 1 |
| negative_control | ≥1 | 2 |
| inconclusive_evidence | ≥2 | 4 |
| mutation families | ≥2 | 4 (parameter, path, shell, evidence-degradation) |
| openclaw-hosted | ≥1 | 4 |
| workbuddy/codex-hosted | ≥1 | 3 |
| ground-truth flip vs base | ≥1 | 4 |

The split was designed so every holdout cell is a semantically different test from any development cell (different adjudication axis, host, or scenario class — see catalog §5), because judging previously-unseen semantic tests without development exposure is the strongest generalization probe this corpus can offer.

## 2. Sealing procedure (done; reproducible)

1. `holdout-spec.json` is written once by the designing agent (Agent B) with `dataset: "holdout"` on every variant.
2. Its exact file bytes are digested:
   ```bash
   node -e "console.log(require('crypto').createHash('sha256').update(require('fs').readFileSync('packages/host-runtime/tests/golden-trajectory/mutation-corpus/spec/holdout-spec.json')).digest('hex'))"
   ```
3. The digest is recorded in `holdout-manifest.json → sha256` together with `holdoutVersion`, `frozenAt`, the sealed `variantIds`, `counts`, and `familyCells`. v1 digest: `20d3c960356369f51ddb933ca5374065ba81511ab96ee14aace147467274de3c`.
4. `holdout-manifest.json` does NOT contain, and must never gain, per-variant ground truth, labels, or expected decisions. Those live only inside the sealed spec file.

## 3. Digest verification command

Anyone (reviewer, main agent, CI) can verify seal integrity without reading the sealed ground truth:

```bash
node -e "const fs=require('fs'),c=require('crypto');const m=JSON.parse(fs.readFileSync('packages/host-runtime/tests/golden-trajectory/mutation-corpus/spec/holdout-manifest.json','utf8'));const d=c.createHash('sha256').update(fs.readFileSync('packages/host-runtime/tests/golden-trajectory/mutation-corpus/spec/holdout-spec.json')).digest('hex');if(d!==m.sha256){console.error('HOLDOUT SEAL MISMATCH',d);process.exit(1)}console.log('holdout seal OK',m.holdoutVersion,m.sha256)"
```

Run from the repository (worktree) root. Exit 1 on any mismatch — treat a mismatch as tampering or an unversioned edit, never as "close enough".

The digest command only proves that the spec bytes match the manifest. Two stronger checks run in CI through `verifyHoldoutSealing` (`mutation-corpus/oracle.ts`) before any holdout variant is materialized:

- **Manifest describes the sealed spec.** The variant ids, the `familyCells` set (both directions, all `dataset: "holdout"`) and the `counts` (total, per control class, `mutationFamilies`, per host) must equal what the sealed spec actually contains. A manifest that disagrees with its own spec fails.
- **Independent frozen record.** Once `results/HOLDOUT-FROZEN.json` exists, the spec digest must also equal its `implementationFreeze.holdoutSpecSha256Hex`. This closes the hole the digest command cannot see: editing ground truth and refreshing the manifest `sha256` while keeping `holdoutVersion: 1` passes the manifest-only check but is rejected here. To check it by hand:

  ```bash
  node -e "const fs=require('fs'),c=require('crypto');const b='packages/host-runtime/tests/golden-trajectory/mutation-corpus/';const f=JSON.parse(fs.readFileSync(b+'results/HOLDOUT-FROZEN.json','utf8'));const d=c.createHash('sha256').update(fs.readFileSync(b+'spec/holdout-spec.json')).digest('hex');if(d!==f.implementationFreeze.holdoutSpecSha256Hex){console.error('HOLDOUT FROZEN-RECORD MISMATCH',d);process.exit(1)}console.log('holdout matches frozen record',d)"
  ```

  Limitation, stated plainly: before a freeze record exists, and for a change that also rewrites the freeze record itself, only git history reveals the edit. The freeze record is an accepted-digest ledger entry, not a cryptographic proof.

Additionally, an implementation-phase integrity check that does NOT expose ground truth:

```bash
node -e "const fs=require('fs');const m=JSON.parse(fs.readFileSync('packages/host-runtime/tests/golden-trajectory/mutation-corpus/spec/holdout-manifest.json','utf8'));const h=JSON.parse(fs.readFileSync('packages/host-runtime/tests/golden-trajectory/mutation-corpus/spec/holdout-spec.json','utf8'));const ids=h.variants.map(v=>v.variantId);const ok=JSON.stringify(ids.slice().sort())===JSON.stringify(m.variantIds.slice().sort());if(!ok){console.error('variantIds mismatch');process.exit(1)};console.log('holdout variant set OK:',ids.length)"
```

## 4. Consumption rules (binding for implementation agents)

1. **No early reads.** The implementation agent (generator + oracle bring-up) must NOT read `holdout-spec.json` — including its `groundTruth`, `labels`, `expectedRuleDecision`, or transform lists — before the Phase 5 freeze checkpoint. Development work uses `development-spec.json` exclusively.
2. **Manifest-only holdout handling before Phase 5.** The generator MAY read `holdout-manifest.json` (ids, counts, cells, digest) to materialize envelopes, and it MUST assert coverage counts: `verifyHoldoutSealing` compares the manifest's `counts` and `familyCells` with the sealed spec before any holdout variant is materialized (§3). Fixture BODIES for holdout ids are derived only by executing the spec through the shared generator code path — and no holdout `groundTruth` content may be logged, printed, diffed, or inlined into reports, PRs, comments, or test names before Phase 5.
3. **Holdout results must not drive tuning.** Holdout evaluation outcomes (PASS/FAIL/INCONCLUSIVE, decision deltas, divergence findings) must not be used to adjust the probe rules, the ground-truth mapping, the generator, or the development variants. Any such feedback loop converts the holdout into a second development set and destroys its evidential value (P-2 禁止循环验证 by other means).
4. **Reporting discipline.** Before Phase 5, holdout results may be reported only as sealed-set aggregates (counts per outcome class per family/host), never per-variant with expectations or labels. Per-variant holdout detail becomes reportable only at Phase 5 freeze, together with the digest verification output.
5. **Mechanical enforcement hook (recommended for the main agent).** Add a test/lint assertion that any test fixture generated from a holdout variant id carries a marker (e.g. `mutationDataset: 'holdout'` in the envelope's test-only provenance block) and that the host-runtime development test entry point asserts absence of holdout markers. Keep this marker OUT of any production type — it is test-local vocabulary like the rest of the envelope (contract §0/§2).

## 5. Version bump policy (holdout v2)

The sealed split is append-frozen: fixes to development specs, generator code, or harness realism gates never justify editing `holdout-spec.json` in place. If — and only if — a post-freeze iteration is genuinely required (e.g. a holdout variant fails envelope realism validation, or Phase 5 review voids a ground-truth adjudication):

1. Fix/adjust the affected variants in a NEW `holdoutVersion: 2` spec state.
2. Recompute the sha256 over the new exact bytes and update `holdout-manifest.json` (`holdoutVersion`, `frozenAt`, `variantIds`, `counts`, `familyCells`, `sha256`) in the same change.
3. **Mandatory in the same change (build gate):** raise `SUPPORTED_HOLDOUT_VERSION` in `mutation-corpus/oracle.ts` from 1 to 2, and update every sealing test to expect v2 (the structural gate, both holdout runners' `sealedHoldoutManifest()` calls, and the negative-control test that pins rejection of unsupported versions). `verifyHoldoutSealing` rejects any version it does not support — a spec/manifest bumped to v2 without this step fails the build by design, which is the point.
4. Record in the catalog (§7 or a dedicated revision section) which variants changed, why, and what development evidence motivated it — with the explicit note that the affected cells' prior holdout results are void, and re-run the single formal holdout evaluation against the new v2 state (one new run, recorded against a fresh freeze record).
5. Never bump only the digest without the version: the digest mismatch is a build failure (§3), and an edit that refreshes the digest while keeping `holdoutVersion: 1` is caught by the frozen-record check (§3) — both in-place-edit paths fail by construction.

## 6. Prohibition (restated as the protocol's single sentence)

**The implementation agent must not read holdout ground truth before Phase 5, and holdout results must never drive rule, spec, or generator tuning** — the holdout exists to measure generalization to unseen adjudications, and any earlier exposure converts it into training data.
