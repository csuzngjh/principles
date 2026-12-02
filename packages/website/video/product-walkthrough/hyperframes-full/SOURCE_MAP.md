# SOURCE_MAP — 素材、证据与授权

本工程的每一条产品事实都能追到文件、命令或录屏。下表是本片的全部素材来源。

---

## 一、真实运行素材（录屏）

| 工程内文件 | 原始来源 | 时长 | 用途 | 证据等级 |
| --- | --- | --- | --- | --- |
| `assets/video/host-selfreport.mp4` | `preproduction/10-e2e-edited/class3-attempt3-selfreport-flag-on-edited.mp4` | 24.8 s | 源素材；派生出下面两条 | LOCAL RUNTIME（单次真实宿主回合，隔离工作区，`principle_receipt_self_report` 开启） |
| `assets/video/host-case-52s.mp4` | 上条 13.6–24.8 s + 末帧补时 | 52.5 s | CH02（任务 → 变更提案） | LOCAL RUNTIME（派生；不含自述行） |
| `assets/video/host-selfreport-tail.mp4` | 上条 13.6–24.8 s + 末帧补时 | 37.6 s | CH07（📌 自述行） | LOCAL RUNTIME（派生） |
| `assets/video/owner-approved.mp4` | `preproduction/10-e2e-edited/class2-owner-approved-edited.mp4` | 2.6 s | 源素材；CH05 取 0.4 s 静帧 | LOCAL RUNTIME（`not_owner_clicked: true`，由 Owner 授权的执行器完成） |
| `assets/video/owner-approval-still.png` | 上条 0.4 s 静帧 | 静帧 | CH05 真实审批条目（整段推近） | LOCAL RUNTIME（静帧） |
| `assets/video/principle-detail-case.mp4` | `preproduction/10-e2e-edited/class2-principle-detail-active-edited.mp4` | 3.867 s | CH05 结尾（已批准，尚未生效） | LOCAL RUNTIME（原则详情 · 已批准） |
| `assets/video/activation-live.mp4` | `preproduction/10-e2e-edited/class2-activation-live-edited.mp4` | 7.0 s | CH06 生效情况页 | LOCAL RUNTIME（提示词通道 · 已激活） |
| `assets/video/host-config-change.mp4` | `preproduction/10-e2e-edited/class3-attempt2-config-change-edited.mp4` | 23.8 s | 备用，未入片 | LOCAL RUNTIME |
| `assets/video/control-center-top.png` | 本工程现场录屏 0 s 静帧 | 静帧 | CH08 控制中心顶部（避开与本段无关的 Codex 观测警告） | LOCAL RUNTIME（静帧） |
| `assets/video/focus.mp4` `pain.mp4` `principles.mp4` `principle-detail.mp4` `activation.mp4` `control-center.mp4` | **本工程现场录制**（见下） | 4.8–8.6 s | CH03 / CH08 | LOCAL RUNTIME（当前 HEAD 的 Console，隔离演示工作区） |

### 1.1 现场录制的 Console 导航

```powershell
# 1) 在独立演示工作区跑产品自带的完整链路演示
pd demo story-a --workspace d:\Code\principles\artifacts\pd-video-demo-full

# 2) 用该工作区启动 Console（不接触生产状态）
pd console --workspace d:\Code\principles\artifacts\pd-video-demo-full --port 13200

# 3) CDP 录屏 + 切片（只导航与滚动，不点审批/激活/停用）
node scripts/capture-console-demo.mjs --base-url http://127.0.0.1:13200 `
  --principle-id 8af1ec8e-7c4c-412d-b482-f5b1aec0fd61
```

- 录制时间：2026-11-13
- 视口：1920×1080，`Page.startScreencast`，不叠加光标，不做任何点击
- 元数据：`assets/console-demo/capture-session.json`（含每段 clip 的 SHA-256 与页面错误列表）
- 该工作区状态库：`artifacts/pd-video-demo-full/.pd/`（本地，gitignored）
- **诚实标注**：`pd demo story-a` 的审批阶段是脚本化演示（输出中明确标注 `OWNER REVIEW [SIMULATED]`），
  因此本片**没有**用它承载审批镜头，审批镜头使用真实执行器录屏，并在画面与旁白中双重说明。

---

## 二、概念动画（非产品界面）

以下画面是 HTML/SVG 实时绘制，**不对应任何真实界面**，画面内均有“概念示意”或来源标注：

| 画面 | 位置 | 标注 |
| --- | --- | --- |
| `settings.yaml` 变更窗口 | CH01 | 窗口内「概念示意 · 演示工作区中的配置文件」 |
| 三份错位窗口 / 空会话框 | CH01 | 无界面元素，纯几何 |
| 变更片段 + 行为证据条目 | CH02 | 「行为证据」为解释性卡片，不是 Console 组件；卡片明确写「变更提案（待确认）· 未写入」 |
| 四个字段令牌 | CH03 | 与页面真实字段同名（TRIGGER/CONCLUSION/CONFIDENCE/SOURCE），是解释层，非页面数据 |
| 三条信号线 | CH03 | 概念示意（偶发 / 同类 / 待确认）；页面原文写明「自动相似度检测功能暂未上线」 |
| 原则候选卡 | CH04 | 「原则摘要」「待审查」；原文只摘录可读的三行，完整 145 字在 Console 展开 |
| 三决策选项 | CH05 | 采用 / 修改 / 拒绝（标签：概念示意 · 非产品界面） |
| 两条通道 + 三种决策结果 | CH06 | 文字取自运行时决策语义（block / require approval / auto correct） |
| 四组计数 | CH08 | 数据来自案例原则详情页（投放 4 / 应用 0 / 行为 0 / 效果 0 / 结果 0） |

---

## 三、品牌与字体

| 文件 | 来源 | 说明 |
| --- | --- | --- |
| `assets/logo/logo.svg` | `preproduction/01-brand/logo/logo.svg` | 官方标记，未重绘 |
| `assets/fonts/NotoSansSC-VF.ttf` | `C:\Windows\Fonts\NotoSansSC-VF.ttf` | SIL OFL 1.1 |
| `assets/fonts/inter-400.woff2` `inter-700.woff2` | `preproduction/01-brand/typography/` | |
| `assets/fonts/jetbrains-mono-500.woff2` | `preproduction/01-brand/typography/` | |
| `assets/vendor/gsap.min.js` | HyperFrames 0.9.41 内置 `gsap@3.15.0` | 本地引入，渲染不联网 |

---

## 四、音频

| 文件 | 来源 | 规格 | 授权 |
| --- | --- | --- | --- |
| `assets/audio/bgm/bgm-bed-340s.wav` | 由 `preproduction/07-audio/bgm-owner-suno-shuzi-nuanliu-998e73d0.wav` 循环拼接 | 340 s / 48 kHz / 16-bit / 立体声 | Owner 本人用 Suno 生成（《数字暖流》）；**公开发布前须由 Owner 确认商用授权** |
| `assets/audio/vo/ch01–ch08.wav` | Windows SAPI 5 合成（Microsoft Kangkang） | 48 kHz / 16-bit / 单声道 | 本机离线合成；公开发布前确认合成音频使用条款 |

### 4.1 BGM 母带拼接（源文件不被修改）

```powershell
ffmpeg -i <source>.wav -filter_complex `
 "[0:a]asplit=4[a][b][c][d];[a]atrim=0:90,asetpts=N/SR/TB[a1];...;[abcd]atrim=0:340,afade=t=in:st=0:d=1.5,afade=t=out:st=334:d=6[out]" `
 -map "[out]" -c:a pcm_s16le -ar 48000 -ac 2 assets\audio\bgm\bgm-bed-340s.wav
```

- 4 段各取 0–90 s，相邻段 1.6 s 三角交叉淡化，尾部 6 s 淡出。
- 原始 WAV 未被改写、未被重编码；派生文件单独存放并在此记录。
- 为什么需要派生：原曲 90 s，成片 324 s，必须循环；交叉淡化避免接缝爆音。

---

## 五、未使用及原因

| 素材 | 原因 |
| --- | --- |
| `class3-attempt2-config-change-edited.mp4` | 与 CH02/CH07 的会话不同，混用会造成“同一次会话”的错觉 |
| `class1-host-ui-turn-edited.mp4` | 没有「变更提案（待确认）」画面 |
| 旧版 Console 5 段 15 s 录屏（`03-console/recordings/`） | 版本落后于当前 HEAD（token 认证已移除），会显示过期界面 |
| `06-graphics/zh/rendered/` 片头片尾 PNG | 设计语言已复用（配色/字阶/留白），画面改为实时动画 |
| 任何第三方音效 | 授权不明确；本片只保留 BGM 与旁白 |

---

## 六、可追溯性检查

```powershell
# 每段录屏与其原始文件一致（复制未重编码）
ffprobe -v error -show_entries stream=codec_name,width,height,r_frame_rate assets\video\host-selfreport.mp4

# 现场录制的 Console 片段哈希
Get-Content assets\console-demo\capture-session.json -Raw | ConvertFrom-Json | Select-Object -ExpandProperty segments

# 成片哈希
Get-FileHash renders\pd-full-zh-5min.mp4 -Algorithm SHA256
```
