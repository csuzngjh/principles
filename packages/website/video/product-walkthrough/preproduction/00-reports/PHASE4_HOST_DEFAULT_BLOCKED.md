# Gate 4 — 默认配置宿主录屏：BLOCKED（已核实，非推测）

Task: `TASK-PD-VIDEO-PREPRODUCTION-CLOSEOUT-002`
Date: 2026-11-13
Source baseline: `8582e5dde27a582c63f3ad6804675a84c0d0c11e`

## 结论

**BLOCKED**。无法在不干扰机器上正在运行的真实 OpenClaw Gateway、且不把生产凭据写入新目录的前提下，完成"默认配置 + 隔离工作区"的真实宿主录屏。

因此 Phase 4 的第 6 步（"如有可靠证据，展示 PD 的原则激活或运行时注入状态"）也一并不成立——没有本次宿主回合，就没有可展示的注入状态。

## 已做的核查

| 步骤 | 结果 |
| --- | --- |
| `openclaw --version` | `OpenClaw 2026.11.1 (4ffdd20)`，可用 |
| 机器上的 Gateway | 已在 `127.0.0.1:19789` 运行（pid 122456，`openclaw gateway run --port 19789`，全局安装） |
| 隔离启动入口 | `scripts/dev/console-experiment.mjs --gateway` |
| 首次尝试 `--root D:\pd-video-demo-2 --port 13200 --gateway` | 失败：`Experiment gateway port 19789 is already in use (EADDRINUSE)` |
| 第二次尝试 `--port 13201 --gateway` | 同样失败，端口仍固定为 19789 |
| 隔离根产物 | `.openclaw/` 为空，未生成任何 provider 配置 |

## 为什么不能绕过

1. **启动器把实验 Gateway 端口固定为 19789**，不随 `--port` 变化（`console-experiment.mjs` 的 `EXPERIMENT_GATEWAY_PORT`）。真实 Gateway 正占用该端口。
2. **停掉真实 Gateway 不可接受**：那是机器上正在运行的产品实例，直接影响 Owner 当前环境，超出本任务"不修改生产环境"的边界。
3. **复用真实 Gateway 不可接受**：会话、日志、工作区状态都会写入生产 state dir，正是任务书明令禁止的"实验进程进入生产 Workspace"。
4. **给隔离根配 provider 需要写入凭据**：隔离 `.openclaw` 为空，Agent 无法运行；把 `%USERPROFILE%\.openclaw\openclaw.json`（含 provider 凭据）复制到 `D:\pd-video-demo-2` 会把密钥落到新位置，属于任务书要求"无法安全完成即记 BLOCKED"的情形。

## 仍然成立的事实（不是录屏证据）

- `principle_receipt_self_report` 在 `8582e5dd` 上默认关闭：
  `packages/principles-core/src/runtime/feature-flags/feature-flag-contract.ts:375` → `enabled: false`，`since: '2026-08-16'`。
- 因此默认配置下**不存在** `📌 应用了你的原则` 自述行的注入指令；已有 attempt3 素材必须继续标注为"实验性自述（flag 开启）"。
- 上述两点是**代码事实**，不能替代一条真实宿主录屏。

## 解除阻塞所需（交给 Owner 决策）

任选其一：

1. 在录制窗口内由 Owner 停止全局 Gateway（`openclaw gateway stop` 或结束 pid 122456），让实验 Gateway 绑定 19789；录制完成后恢复。
2. 由 Owner 提供一个**专供实验**的 OpenClaw 配置（不含生产凭据的独立 provider key）与专用状态目录，供隔离根使用。
3. 修改 `console-experiment.mjs` 支持 `--gateway-port`（属于产品/工具改动，不在本素材任务范围，需另开 issue）。

## 对视频的影响

- 默认配置宿主画面：**禁止使用**任何替代素材。
- `class3-attempt3-selfreport-flag-on-edited.mp4` 与关键 still：**仅供说明实验性自述机制**，不得作为默认安装效果。
- 中文主片中不得出现"默认安装后宿主会显示原则自述"的表述。
