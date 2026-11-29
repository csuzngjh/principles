# PD Phase 1.5 — Snapshot Fidelity Contract（pd-lab-snapshot.v1）

**版本：** v1.0
**日期：** 2026-11-29
**状态：** 已实现并通过正/负向测试（`scripts/__tests__/pd-lab-admission-probe.test.ts` Phase 1.5 describe「snapshot fidelity contract」+ 既有 pd-lab-snapshot* 套件）
**实现位置：** 校验器 `scripts/dev/pd-lab/admission-probe.mjs`（`loadSnapshotManifest`）；生产者 `experiment/prompt-v2/scripts/snapshot-and-discover.mjs`（Phase 8a，捕获时写出）。

## 1. 设计原则

1. **不造第二套 manifest 系统。** 顶层保真度声明复用既有生产者生态：blob 层契约仍是 `pd-lab-blob-manifest.v1`（既有校验器不变），snapshot manifest 只新增"快照级组件声明 + fidelity 模式"这一层。
2. **模式必须显式声明，缺失/非法/与文件不一致一律 fail-closed**（SPEC §R2）。不得从"哪些文件恰好存在"推断保真度。
3. **digest 是契约**：manifest 声明的每个组件 sha256 都与实际字节核验；声明 ≠ 字节 → 拒绝。
4. **降级必须可见**：FULL_FIDELITY 声明下 payload 校验失败不产生静默 READY——`integrityStatus=FAIL` + 全路径 BLOCKED + `admissionStatus=FAIL`，报告照写（证据级细节保留为 per-sample 码）。

## 2. Manifest Schema（示例 = 契约）

```json
{
  "schema": "pd-lab-snapshot.v1",
  "snapshotId": "t1-20261115T024525",
  "fidelityMode": "FULL_FIDELITY",
  "capturedAt": "2026-11-15T02:45:25.423Z",
  "consistencyStatus": "CONSISTENT_WITHIN_WINDOW",
  "components": {
    "stateDb":      { "status": "CAPTURED", "path": "state.db",      "sha256": "<64-hex>" },
    "trajectoryDb": { "status": "CAPTURED", "path": "trajectory.db", "sha256": "<64-hex>" },
    "blobStore": {
      "status": "CAPTURED",
      "manifestPath": "blob-manifest.json",
      "manifestSchema": "pd-lab-blob-manifest.v1",
      "manifestSha256": "<64-hex>"
    }
  },
  "scope": { "caseIds": null, "blobSelection": "REQUIRED_LINKED_TURNS_ONLY" },
  "capture": {
    "executor": "snapshot-and-discover.mjs",
    "toolVersion": "pd-lab-snapshot-capture/1.1 (Phase 1.5: + pd-lab-snapshot.v1 manifest)",
    "decisionRefs": { "d3": "D3-b-<id>", "d6": "D6-b-<id>" }
  }
}
```

DB_ONLY 变体（唯一允许的差异）：`fidelityMode: "DB_ONLY"` 且

```json
"blobStore": {
  "status": "NOT_CAPTURED",
  "reason": "<必须非空——无因缺失 fail-closed>",
  "affectedResearchPaths": ["PIPELINE_REPLAY", "EXPECTATION_LABELING", "BEHAVIOR_BRANCH"]
}
```

## 3. 校验规则（probe 侧，按执行顺序）

| # | 规则 | 失败原因码 |
|---|---|---|
| 1 | manifest 文件存在（默认 `<snapshot>/snapshot-manifest.json`，可 `--snapshot-manifest` 指定 sidecar） | `snapshot_manifest_missing` |
| 2 | `schema === "pd-lab-snapshot.v1"`；`snapshotId` 非空；`capturedAt` 为 ISO | `snapshot_manifest_invalid_schema/_structure` |
| 3 | `fidelityMode ∈ {FULL_FIDELITY, DB_ONLY}` | `snapshot_manifest_invalid_fidelity_mode` |
| 4 | `consistencyStatus ∈ {CONSISTENT_WITHIN_WINDOW, PARTIAL_CONSISTENCY, CONSISTENCY_UNPROVEN}` | `snapshot_manifest_invalid_consistency_status` |
| 5 | 双 DB 必须 `CAPTURED` + 64-hex sha256 + 文件存在 + 字节 digest 相等 | `snapshot_manifest_invalid_structure` / `snapshot_component_missing` / `snapshot_manifest_digest_mismatch` |
| 6 | blobStore 状态 ∈ {CAPTURED, NOT_CAPTURED}；NOT_CAPTURED 必须带 reason | `snapshot_manifest_invalid_structure` |
| 7 | FULL_FIDELITY ⇏ blobStore NOT_CAPTURED；DB_ONLY ⇏ blobStore CAPTURED | `snapshot_manifest_invalid_fidelity_mode` |
| 8 | CAPTURED ⇒ `manifestPath === "blob-manifest.json"`、`manifestSchema === "pd-lab-blob-manifest.v1"`、manifestSha256 与字节相等、`blobs/` 目录存在、blob-manifest 本体结构校验（既有 `loadBlobManifest`） | `snapshot_blob_manifest_missing` / `snapshot_manifest_digest_mismatch` / `snapshot_blobs_dir_missing` / `blob_manifest_invalid_*` |
| 9 | FULL_FIDELITY ⇒ `consistencyStatus === CONSISTENT_WITHIN_WINDOW`（PARTIAL / UNPROVEN 不得支撑全保真准入） | `snapshot_consistency_unverified` |
| 10 | FULL_FIDELITY ⇒ `capture.decisionRefs.d3 / .d6` 非空（记录性引用；其真伪由 Owner 对决策登记册的复核保证，probe 如实回显） | `snapshot_manifest_invalid_structure` |
| 11 | 全部声明 blob payload 经安全读路径（symlink/escape 防护）逐一验 digest；任一失败 → 运行降级（见 §4） | （报告内 `snapshot.blobPayloadIntegrity.failures`） |
| 12 | SQLite 实际打开的 trajectory.db 字节 === manifest 声明 digest（打开后二次绑定） | `snapshot_pin_mismatch` / `snapshot_manifest_digest_mismatch` |

## 4. 降级语义（FULL_FIDELITY payload 失败）

```
integrityStatus    = FAIL
admissionStatus    = FAIL
ok                 = false
pathResults[*]     = BLOCKED（每样本）
limitations[]     += "FULL_FIDELITY integrity FAILED: N declared blob payload(s) missing or digest-mismatched…"
perSample[*].problems 保留 TURN_BLOB_MISSING / DIGEST_MISMATCH 证据级细节
报告文件仍写出（审计痕迹），exit 0（完成 ≠ 准入）
```

## 5. DB_ONLY 语义

- 结构性审计（pain anchor、session 分析、tool-call 证据、source groups、授权/期望结构）完整执行。
- 引用 blob 的样本：三路径 `NOT_EVALUATED`，`notEvaluatedReason = "blob_store_not_captured_db_only_snapshot"`，`completeness = INCOMPLETE`；blob 维度**不得**被读作"零缺失"。
- 无 blob 引用的样本：正常评估（BEHAVIOR_BRANCH 仍被 ENVIRONMENT_UNAVAILABLE 阻断）。
- blob 证据引用（`evidenceRefs: ["blob:…"]`）：结构化 `REFERENCE_UNAVAILABLE`，理由点名 DB_ONLY。
- `integrityStatus = PASS_WITH_LIMITATIONS`（blob 完整性超出声明范围——是声明边界，不是验证结果）。

## 6. state.db 的地位（Phase 1.5 之前完全不被检查 → 现在被契约覆盖）

- 双模式下均为必需 `CAPTURED` 组件：存在性 + digest 均被验证。
- **已知盲区（明记，不静默宣称）**：state→trajectory 行级交叉核对（如 pain_events ↔ tasks 关联）尚未实现；快照契约只保证"声明在、字节符"。该项列为后续工单，不因本契约落地而宣称关闭。
- **已知边界（评审轮 1 澄清，如实披露）：活动 WAL 不在 manifest 绑定内。** manifest 声明并验证的是 trajectory.db 主文件字节；WAL 暂存读（P2-4 契约）复制并使用活动 -wal，其指纹边界只证明复制期间 WAL 稳定，不能证明其内容属于 manifest 声明的捕获时点——主文件相同而 WAL 不同时，两次运行可能报告同一 trajectory digest 却读到不同查询结果。彻底闭合需生产者在采集时冻结/记录 WAL 摘要并纳入 manifest（含活动库一致性窗口语义），列为后续工单；当前 honest 边界 = PARTIAL_CONSISTENCY 语义的既有延伸。

## 7. 生产者侧（snapshot-and-discover.mjs Phase 8a）

- 捕获时在同一 staging 目录写出 `snapshot/snapshot-manifest.json`（组件 digest 直接取自本次采集已验证的值，不做二次声明）。
- `--d3-ref <id>` / `--d6-ref <id>` / `--executor <label>` 可选参数进 manifest；缺省记录 `NOT_PROVIDED`（probe 对 FULL_FIDELITY 要求非空，因此**真实采集必须携带 decision refs**）。
- README 内容清单同步加入 snapshot-manifest.json。
- 既有测试（pd-lab-snapshot / -hardening / -fence）全绿——生产者既有行为零破坏。

## 8. 冻结 T1 快照的处理边界

现有 `artifacts/pri-1245-prompt-v2-fidelity-backup/prompt-v2-inventory/snapshot/` 只有双 DB（无 blob 亦无 manifest）。Phase 1.5 **不**为其伪造 sidecar manifest、**不**重采（无 D3-b）。在 D3-b/D6-b 批准后：用 `snapshot-and-discover.mjs` 做一次性 Blob-aware T1 重采（生产者现在直接产出合规 manifest），冻结原快照保持只读不动。
