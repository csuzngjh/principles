# VIDEO CLOSEOUT REPORT

Task: `TASK-PD-VIDEO-PREPRODUCTION-CLOSEOUT-002`
Date: 2026-11-13
Source baseline: `origin/main` `8582e5dde27a582c63f3ad6804675a84c0d0c11e`
Worktree: `D:\Code\_worktrees\principles\CLOSE-002-video-closeout` (READY, lease claimed)
Language decision: **简体中文 + 普通话旁白**（英文版仅作历史归档，不进入中文主片）

```text
Owner Review Card

1. Problem
   现有素材包混用了旧版 Console 画面、英文副标题与不准确的证据表述；数量与统计口径自相矛盾，
   且没有一条可在中文主片里直接使用的图形体系。

2. Before
   7 条 E2E 剪辑存在但描述写"六条"；PREPRODUCTION_REPORT 仍写 260 files / 47.2 MiB；
   ACCEPTANCE_CHECKLIST 把"有素材"与"能力已验证"混在一起；审批片段被表述为 Owner 亲自点击；
   Activation 片段没有区分提示词通道与 RuleHost；章节卡为英文副标题。

3. After
   数量与统计改为从 Manifest 实数生成（357 条目 / 359 文件 / 61.46 MiB / READY 356）；
   证据分 E1–E6 六级，逐条说明能证明与不能证明什么；审批与 Activation 的口径已改写；
   产出中文专用章节卡、片头、片尾、字幕样式与 45s 测试序列；在最新源码上重录 6 页 Console；
   完成 47 条中文字幕与 05:20 正式解说脚本。

4. Reused Mechanisms
   - 06-graphics/source/build-chapter-cards.mjs（扩展 --zh 输出集）
   - 06-graphics/source/render-graphics.mjs + 08-scripts/render-graphics.ps1（新增 --zh / -Zh）
   - 08-scripts/build-sample-videos.ps1（新增 -Zh）
   - 08-scripts/capture-console.mjs（新增 --out / --commit / --evidence / --env-root）
   - 08-scripts/validate-video.ps1、08-scripts/generate-asset-manifest.mjs
   - scripts/dev/console-experiment.mjs（隔离运行时，未改动）
   未新增渲染系统、未新增 runtime 特性、未新增数据库。

5. Complexity Delta
   New source of truth: NO
   New persisted state: NO（新增目录均为素材/证据，不是运行时状态）
   New subsystem/service: NO
   New public abstraction: NO（仅给 4 个既有脚本加可选参数与一个 zh 输出集）
   New feature flag: NO
   New cross-package dependency: NO
   New host-specific behavior: NO
   New external/network capability: NO（渲染与验收全部本机）

6. Source Alignment
   See 00-reports/LATEST_SOURCE_ALIGNMENT.md.
   关键事实：Console 已无 token 登录（#2613）；治理按 Owner 身份授权；/focus 为"今天"入口；
   principle_receipt_self_report 默认关闭（feature-flag-contract.ts:375）。

7. Evidence Classification
   E1 七条 E2E 剪辑        READY    LOCAL_RUNTIME_EVIDENCE（一次录制回合）
   E2 宿主关键 still       READY    LOCAL EVIDENCE（单次、flag ON）
   E3 Console 空状态录屏   READY    EMPTY_STATE（最新源码，6 页）
   E4 Console 真实数据     BLOCKED  需要 provider 配置
   E5 安装过程录屏         BLOCKED  未录制
   E6 中文旁白             PENDING  PENDING_AUDIO

8. Verification
   - 16 条新媒体逐条跑 validate-video.ps1：16 PASS / 0 FAIL（1920×1080、30fps、H.264、全量解码）
   - Gate 7 Playwright 验收：14/14 检查通过（图片、溢出、播放、跳转、媒体可解码、无 console/page error）
   - 原始 7 条成品 + 关键 still 的 SHA-256 与开工前逐一比对：0 变化
   - 主工作区无新增被跟踪文件改动；素材包整体仍为未跟踪目录

9. Known Limitations
   - 宿主证据只有一次运行，且 attempt3 的自述行依赖默认关闭的开关
   - Console 画面全部为空状态，不能证明数据流转
   - 无默认配置宿主录屏（Gate 4 BLOCKED）
   - 无安装过程录屏、无配音、无配乐

10. Remaining Work
   - 解除 Gate 4 阻塞后补一条默认配置宿主录屏
   - 若需要"有数据的 Console"，需提供隔离 provider 或真实宿主产生的 state
   - 配音：选定授权明确的 TTS/配音员后按 narration-zh-final.md 生成
   - 正式剪辑：按 storyboard-zh.md 合成，并逐段套 PRODUCT_CLAIMS_MATRIX 复检

Final Verdict: PASS_WITH_LIMITATIONS
```

## Gate 结论

| Gate | 内容 | 结论 | 依据 |
| --- | --- | --- | --- |
| 0 | 最新源码与官网核查 | **PASS** | `LATEST_SOURCE_ALIGNMENT.md` |
| 1 | 文档与数量一致性 | **PASS** | 七条口径统一；统计改为 Manifest 实数；A1–A8 全部处理 |
| 2 | 中文章节/片头/片尾渲染 | **PASS** | 10 组源文件 + 21 PNG + 9 条 5s 片 + 45s 序列，均通过校验 |
| 3 | 最新 Console 关键画面 | **PASS（空状态）** | 6 页真实录制，commit 8582e5dd，EMPTY_STATE |
| 4 | 默认配置宿主场景 | **BLOCKED** | `PHASE4_HOST_DEFAULT_BLOCKED.md` |
| 5 | 中文旁白与字幕时间轴 | **PASS** | `narration-zh-final.md`、`storyboard-zh.md`、`subtitles-zh.srt` |
| 6 | Manifest / 哈希 / 媒体校验 | **PASS** | 357 条目 / 359 文件 / 61.46 MiB；16 条新媒体全 PASS |
| 7 | 浏览器端到端验收 | **PASS** | `09-sample-output/zh/preview/acceptance/result.json` 14/14 |
| 8 | 原始素材与生产环境 | **PASS** | 8 份原始媒体 SHA-256 无变化；无被跟踪文件改动 |

## 素材使用分类（剪辑时必须遵守）

### 可直接进入最终视频

| 资产 | 用途 | 限制 |
| --- | --- | --- |
| `06-graphics/zh/rendered/zh-intro.png` | 片头 | 不得改成"已证明改善"类文案 |
| `06-graphics/zh/rendered/zh-chapter-01..07-*.png` | 7 张章节卡 | 保持"第 NN 章 / 共 07 章" |
| `06-graphics/zh/rendered/zh-outro.png` | 片尾 | — |
| `10-e2e-edited/class3-attempt1-cleanup-edited.mp4` | 第 05 章 清理任务 | 标注 2026-11-13 录制 |
| `10-e2e-edited/class3-attempt2-config-change-edited.mp4` | 第 05 章 配置变更 | 同上 |
| `03-console/latest-20261113/screenshots/*.png` | 第 04/06 章 | **必须**常驻"空状态"标注 |

### 仅供参考 / 必须带限定语

| 资产 | 允许用法 | 禁止用法 |
| --- | --- | --- |
| `10-e2e-edited/class3-attempt3-selfreport-flag-on-edited.mp4` | 说明"实验性自述机制" | 当作默认安装效果；暗示自述=因果证据 |
| `04-agent-host/stills/class3-attempt3-final-reply.png` | 说明界面上确实出现该行 | 当作行为改善证明 |
| `03-console/latest-20261113/recordings/*.mp4` | 内部验收、页面节奏参考 | 作为"真实业务数据"证据 |
| `09-sample-output/zh/sample-clips/zh-sequence-45s.mp4` | 内部视觉验收 | 对外发布 |
| `02-existing-video/*` | 参考风格 | 直接复用进中文主片 |

### 禁止使用

| 资产 | 原因 |
| --- | --- |
| `03-console/screenshots/` 中 53 张历史截图 | 早于 #2613 的登录/权限形态，且多为旧版布局 |
| 任何含 token 登录页的画面 | 功能已移除 |
| 英文副标题章节卡进入中文主片 | 与"简体中文主片"冲突 |
| 任何"Owner 亲自点击"表述 | 源元数据 `not_owner_clicked: true` |
| 任何把 Activation 页叫作"规则拦截"的表述 | 该页是提示词通道激活状态 |
| 伪造的默认配置宿主画面 | Gate 4 BLOCKED，无合法素材 |

## 交付物位置

- `00-reports/LATEST_SOURCE_ALIGNMENT.md`
- `00-reports/VIDEO_CLOSEOUT_REPORT.md`（本文件）
- `00-reports/PHASE4_HOST_DEFAULT_BLOCKED.md`
- `00-reports/PRODUCT_CLAIMS_MATRIX.md`（已更新）
- `00-reports/ACCEPTANCE_CHECKLIST.md`（已更新）
- `00-reports/ASSET_INDEX.md` / `ASSET_MANIFEST.json`（357 条目）
- `06-graphics/zh/{html,svg,rendered}`
- `09-sample-output/zh/{chapter-cards,sample-clips,contact-sheets,preview}`
- `07-audio/{narration-zh-final.md,storyboard-zh.md,subtitles-zh.srt}`
- `03-console/latest-20261113/{screenshots,recordings,metadata}`
