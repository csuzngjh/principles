#!/usr/bin/env node
/**
 * Build the authoritative asset manifest + human-readable index for the PD
 * product-video preproduction pack.
 *
 * Reads every file under preproduction/, computes SHA-256, probes media with
 * ffprobe when available, classifies provenance/status, and writes:
 *   00-reports/ASSET_MANIFEST.json
 *   00-reports/ASSET_INDEX.md
 *
 * Usage: node generate-asset-manifest.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PREPRODUCTION = path.resolve(HERE, '..');
const REPORTS = path.join(PREPRODUCTION, '00-reports');

const MEDIA_EXTENSIONS = new Set(['.mp4', '.webm', '.mkv', '.wav', '.png', '.jpg', '.jpeg', '.webp', '.svg']);
const SKIP_NAMES = new Set(['ASSET_MANIFEST.json', 'ASSET_INDEX.md']);

/**
 * Evidence-bearing assets get a structured record: what the artifact is, where
 * it came from, what it can be used to claim, and what it must NOT be used to
 * claim. Anything not listed here has no evidence record.
 */
const EVIDENCE = {
  '04-agent-host/stills/class3-attempt3-final-reply.png': {
    role: '关键 still：宿主最终回复同屏出现「变更提案（待确认）」与 📌 原则自述行',
    captured_from: 'OpenClaw Control UI 2026.11.1（隔离工作区 workspace-20261113），真实 CDP 抓帧截屏',
    source_artifact:
      'D:/Code/_worktrees/principles/adhoc-20261113-openclaw-e2e-remediation-99e472/artifacts/e2e-20261113/host/class3-attempt3-final-reply.png',
    paired_clip: '10-e2e-edited/class3-attempt3-selfreport-flag-on-edited.mp4',
    proves: [
      '宿主界面确实把「变更提案（待确认）」与 `📌 应用了你的原则「210e7dba-1af5-4590-9313-9b776195723a」：…` 显示在同一屏',
      '该回合 Agent 没有直接改配置，而是输出变更依据与影响后暂停等待 Owner 确认（回复正文与自述行一致）',
      '`principle_receipt_self_report` 打开时，自述行会出现在宿主最终回复中，且带原则 id',
    ],
    does_not_prove: [
      '不证明原则导致了该行为（自述行是 agent 自述，账本记为 agent_claimed / self_reported，不是因果证据）',
      '不证明模型内部状态、不证明行为改善或长期内化',
      '不证明默认安装会显示该行：`principle_receipt_self_report` 默认关闭（见 Known limitations）',
      '不证明该行内容可信：原则未注入时同样的自述行也可能出现（PRI-755 场景）',
    ],
    limitations: ['self-report-flag-default-off', 'agent-claimed-not-causal'],
  },
};

const KNOWN_LIMITATIONS = {
  'self-report-flag-default-off': {
    title: '`principle_receipt_self_report` 默认关闭',
    detail:
      'flag 定义在 `packages/principles-core/src/runtime/feature-flags/feature-flag-contract.ts`：`enabled: false`（since 2026-08-16，quiet）。'
      + '默认安装不注入自述指令、不捕获自述行。本 still 与 attempt3 成品是在**打开该 flag 的实验环境**中录制的，不代表默认安装的界面表现。',
  },
  'agent-claimed-not-causal': {
    title: '自述行是 `agent_claimed`，不是因果证据',
    detail:
      '`packages/openclaw-plugin/src/core/principle-application-ledger.ts` 把自述行写为 `proofMethod: agent_claimed` / `action: self_reported`（effect 二级语义）。'
      + '它只能说明 Agent 声称自己这样做，不能说明原则改变了模型行为。',
  },
};

/**
 * E2E acceptance clips: source recording, source duration and the exact cut
 * list used to produce each delivery. Keeps cut traceability next to the index
 * without duplicating the long-form notes in 10-e2e-edited/INDEX.md.
 */
const E2E_CLIPS = {
  '10-e2e-edited/class1-host-ui-turn-edited.mp4': {
    source: 'host/class1-host-ui-turn.mp4', source_duration: '56.133s',
    cuts: '10.5–15.0 / 23.5–29.5 / 36.5–45.0',
  },
  '10-e2e-edited/class3-attempt1-cleanup-edited.mp4': {
    source: 'host/class3-attempt1-new-plus-cleanup.mp4', source_duration: '75.367s',
    cuts: '0.8–2.6 / 12.5–17.5 / 22–28 / 64–70.5',
  },
  '10-e2e-edited/class3-attempt2-config-change-edited.mp4': {
    source: 'host/class3-attempt2-new-plus-config-change.mp4', source_duration: '129.867s',
    cuts: '0.5–2.8 / 6.5–11.5 / 84–92 / 100–108.5',
  },
  '10-e2e-edited/class3-attempt3-selfreport-flag-on-edited.mp4': {
    source: 'host/class3-attempt3-selfreport-flag-on.mp4', source_duration: '101.600s',
    cuts: '3.2–5.0 / 5.0–9.5 / 38–42.5 / 46–49.5 / 52–62.5',
  },
  '10-e2e-edited/class2-owner-approved-edited.mp4': {
    source: 'console/class2-owner-approved.mp4', source_duration: '2.600s',
    cuts: '0–2.6（整段）',
  },
  '10-e2e-edited/class2-activation-live-edited.mp4': {
    source: 'console/class2-activation-live.mp4', source_duration: '12.000s',
    cuts: '2.0–9.0',
  },
  '10-e2e-edited/class2-principle-detail-active-edited.mp4': {
    source: 'console/class2-principle-detail-active.mp4', source_duration: '5.867s',
    cuts: '0.2–4.7（名义；源片 4.033s 后无新帧，实际取到 4.067s）',
  },
};

function walk(dir) {
  const output = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) output.push(...walk(full));
    else if (entry.isFile()) output.push(full);
  }
  return output;
}

function probe(filePath) {
  try {
    const raw = execFileSync('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=duration,size,format_name',
      '-show_entries', 'stream=codec_type,codec_name,width,height,r_frame_rate,sample_rate,channels',
      '-of', 'json',
      filePath,
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const parsed = JSON.parse(raw);
    const streams = parsed.streams ?? [];
    const video = streams.find((stream) => stream.codec_type === 'video');
    const audio = streams.find((stream) => stream.codec_type === 'audio');
    return {
      duration_sec: parsed.format?.duration ? Number(parsed.format.duration) : null,
      format: parsed.format?.format_name ?? null,
      video: video ? {
        codec: video.codec_name,
        width: video.width,
        height: video.height,
        fps: video.r_frame_rate,
      } : null,
      audio: audio ? {
        codec: audio.codec_name,
        sample_rate: Number(audio.sample_rate),
        channels: audio.channels,
      } : null,
    };
  } catch {
    return null;
  }
}

function classify(rel) {
  const normalized = rel.replaceAll('\\', '/');
  let type = 'GENERATED';
  let status = 'READY';
  let provenance = '08-scripts (this pack)';
  let note = '';

  if (normalized.startsWith('01-brand/logo/logo.svg')) {
    type = 'ORIGINAL'; provenance = 'packages/website/public/images/logo.svg'; note = '站点 Logo 原文件，未修改';
  } else if (normalized.startsWith('01-brand/favicon/')) {
    type = 'ORIGINAL'; provenance = 'packages/website/public/images/favicon.svg'; note = '站点 favicon 原文件';
  } else if (normalized.startsWith('01-brand/typography/')) {
    type = 'ORIGINAL'; provenance = 'packages/website/video/homepage-demo/capture/assets/fonts + @fontsource/jetbrains-mono'; note = 'OFL 字体文件；渲染时本地加载，不分发为产品资产';
  } else if (normalized.startsWith('01-brand/references/')) {
    type = 'ORIGINAL'; provenance = 'packages/website/video/homepage-demo/*.md + packages/website/.vitepress/theme/custom.css'; note = '现有视觉规范参考副本';
  } else if (normalized.startsWith('01-brand/colors/')) {
    type = 'GENERATED'; provenance = 'design.md + website custom.css + logo.svg'; note = '从既有规范整理的 token，不引入新配色';
  } else if (normalized.startsWith('02-existing-video/')) {
    type = 'ORIGINAL';
    provenance = 'packages/website/public/homepage-demo-zh.mp4 / homepage-demo-en.mp4';
    note = '从现有 30 秒视频提取的派生资产（原片未修改）';
  } else if (normalized.startsWith('03-console/latest-20261113/')) {
    type = 'PREVIEW';
    provenance = 'scripts/dev/console-experiment.mjs（隔离根 D:/pd-video-demo）+ capture-console.mjs';
    note = `最新源码 ${'8582e5dd'} 上的只读采集；EMPTY_STATE，无业务数据；Owner 身份为 demo`;
  } else if (normalized.startsWith('03-console/screenshots/live-')) {
    type = 'PREVIEW';
    provenance = '本机隔离 Console（scripts/dev/console-experiment.mjs，--no-auth，空工作区）';
    note = '本次真实采集的空状态页面；未写入任何业务数据';
  } else if (normalized.startsWith('03-console/screenshots/')) {
    type = 'PREVIEW';
    provenance = 'docs/reviews/assets/2026-11-11-pd-console-uiux/';
    note = '2026-11-11 真实 Console 审查截图；仅作样式参考，不代表当前构建状态';
  } else if (normalized.startsWith('03-console/recordings/')) {
    type = 'PREVIEW';
    provenance = 'CDP Page.startScreencast + FFmpeg（本机隔离 Console）';
    note = '只读采集（滚动/停留），无点击审批或启用操作';
  } else if (normalized.startsWith('03-console/metadata/')) {
    type = 'PREVIEW'; provenance = '08-scripts/capture-console.mjs'; note = '采集会话元数据（含 commit、哈希、HTTP 状态）';
  } else if (normalized.startsWith('04-agent-host/stills/')) {
    type = 'PREVIEW';
    provenance = '本机真实宿主会话（OpenClaw Control UI，工作区 workspace-20261113）CDP 抓帧';
    note = '关键证据 still；能与不能证明的范围见 ASSET_INDEX「Key evidence」一节';
  } else if (normalized.startsWith('04-agent-host/metadata/')) {
    type = 'GENERATED'; provenance = '本机 codex / openclaw / pd 只读 --version 输出'; note = '宿主环境证据；未执行任何任务'; status = 'READY';
  } else if (normalized.startsWith('05-installation/screenshots/')) {
    type = 'PREVIEW'; provenance = 'https://principles-website.pages.dev/install'; note = '官方安装页真实截图（只读访问）';
  } else if (normalized.startsWith('05-installation/commands/')) {
    type = 'GENERATED'; provenance = 'packages/website/.vitepress/theme/components/InstallGuide.vue'; note = '命令逐字取自官网安装组件';
  } else if (normalized.startsWith('06-graphics/rendered/svg-verify/')) {
    type = 'GENERATED'; provenance = '06-graphics/svg（Playwright 渲染）'; note = 'SVG 与 HTML 同源校验渲染，非独立交付物';
  } else if (normalized.startsWith('06-graphics/rendered/')) {
    type = 'GENERATED'; provenance = '06-graphics/html（Playwright 渲染，1920×1080）'; note = '章节卡/片头片尾/背景的 PNG 成品';
  } else if (normalized.startsWith('06-graphics/html/') || normalized.startsWith('06-graphics/svg/')) {
    type = 'GENERATED'; provenance = '06-graphics/source/build-chapter-cards.mjs 或手工可编辑 SVG'; note = '可编辑图形源文件';
  } else if (normalized.startsWith('06-graphics/css/')) {
    type = 'GENERATED'; provenance = 'design.md'; note = '视频图形设计变量';
  } else if (normalized.startsWith('06-graphics/zh/')) {
    type = 'GENERATED'; provenance = '06-graphics/source/build-chapter-cards.mjs（中文专用集）';
    note = '简体中文专用：章节卡/片头/片尾/字幕样式，无英文副标题';
  } else if (normalized.startsWith('07-audio/voiceover-placeholder/')) {
    type = 'PLACEHOLDER'; provenance = '本包'; note = '占位说明，不含合成语音'; status = 'PENDING';
  } else if (normalized.endsWith('.wav')) {
    type = 'GENERATED'; provenance = '08-scripts/build-audio-tests.ps1'; note = '音频链路/计时测试素材，不得进入成片';
  } else if (normalized.startsWith('07-audio/')) {
    type = 'GENERATED'; provenance = '本包规范'; note = '音频规范与术语';
  } else if (normalized.startsWith('08-scripts/')) {
    type = 'GENERATED'; provenance = '本包工具链'; note = '可重复执行脚本';
  } else if (normalized.startsWith('09-sample-output/zh/')) {
    type = 'PREVIEW'; provenance = '08-scripts/build-sample-videos.ps1 -Zh + FFmpeg';
    note = '中文专用测试片与 45s 测试序列；仅作视觉验收，不是正式成片';
  } else if (normalized.startsWith('09-sample-output/')) {
    type = 'PREVIEW'; provenance = '08-scripts/build-sample-videos.ps1 + FFmpeg'; note = '测试性章节片/样片，不是最终剪辑';
  } else if (normalized.startsWith('10-e2e-edited/')) {
    type = 'PREVIEW';
    provenance = 'artifacts/e2e-20261113/edited（cut-segments.ps1 纯时间裁剪）';
    note = 'E2E 验收录屏成品剪辑；剪点与 sha256 见 10-e2e-edited/INDEX.md';
  } else if (normalized.startsWith('00-reports/')) {
    type = 'GENERATED'; provenance = '本包交付文档'; note = '验收与说明文档';
  }

  if (normalized.endsWith('.md') && normalized.startsWith('00-reports/')) status = 'READY';
  return { type, status, provenance, note };
}

function purposeOf(rel) {
  const n = rel.replaceAll('\\', '/');
  if (n.startsWith('01-brand/logo')) return '品牌标识';
  if (n.startsWith('01-brand/favicon')) return '站点图标';
  if (n.startsWith('01-brand/typography')) return '字体';
  if (n.startsWith('01-brand/colors')) return '配色规范';
  if (n.startsWith('01-brand/references')) return '视觉与影片规范参考';
  if (n.startsWith('02-existing-video/metadata')) return '原片技术元数据';
  if (n.startsWith('02-existing-video/thumbnails')) return '原片联系表';
  if (n.startsWith('02-existing-video/extracted-frames')) return '原片关键帧';
  if (n.startsWith('02-existing-video/audio')) return '原片音轨';
  if (n.startsWith('02-existing-video/reusable-assets')) return '可复用海报';
  if (n.startsWith('03-console/latest-20261113')) return '最新 Console 录屏';
  if (n.startsWith('03-console/screenshots')) return 'Console 截图';
  if (n.startsWith('03-console/recordings')) return 'Console 只读录屏';
  if (n.startsWith('03-console/metadata')) return 'Console 采集元数据';
  if (n.startsWith('04-agent-host/stills')) return '宿主关键证据截图';
  if (n.startsWith('04-agent-host')) return '宿主环境素材';
  if (n.startsWith('10-e2e-edited')) return 'E2E 验收成品剪辑';
  if (n.startsWith('05-installation/screenshots')) return '安装页截图';
  if (n.startsWith('05-installation/commands')) return '安装命令';
  if (n.startsWith('06-graphics/zh')) return '中文专用图形';
  if (n.startsWith('06-graphics/source')) return '图形生成脚本';
  if (n.startsWith('06-graphics/svg')) return '可编辑 SVG';
  if (n.startsWith('06-graphics/html')) return '可编辑 HTML 卡片';
  if (n.startsWith('06-graphics/css')) return '设计变量';
  if (n.startsWith('06-graphics/rendered/svg-verify')) return 'SVG 渲染校验';
  if (n.startsWith('06-graphics/rendered')) return '图形 PNG 成品';
  if (n.startsWith('07-audio')) return '音频规范/测试';
  if (n.startsWith('08-scripts')) return '工具链脚本';
  if (n.startsWith('09-sample-output/zh/preview')) return '浏览器验收证据';
  if (n.startsWith('09-sample-output/zh/chapter-cards')) return '中文测试章节片';
  if (n.startsWith('09-sample-output/zh/sample-clips')) return '中文测试序列';
  if (n.startsWith('09-sample-output/zh/contact-sheets')) return '中文测试序列联系表';
  if (n.startsWith('09-sample-output/chapter-cards')) return '测试章节片';
  if (n.startsWith('09-sample-output/sample-clips')) return '测试规范化样片';
  if (n.startsWith('09-sample-output/contact-sheets')) return '测试样片联系表';
  if (n.startsWith('00-reports')) return '报告与清单';
  return '未分类';
}

fs.mkdirSync(REPORTS, { recursive: true });

const files = walk(PREPRODUCTION)
  .filter((file) => !SKIP_NAMES.has(path.basename(file)))
  .sort();

const assets = files.map((file) => {
  const rel = path.relative(PREPRODUCTION, file).replaceAll('\\', '/');
  const stat = fs.statSync(file);
  const ext = path.extname(file).toLowerCase();
  const meta = classify(rel);
  const media = MEDIA_EXTENSIONS.has(ext) ? probe(file) : null;
  return {
    path: rel,
    purpose: purposeOf(rel),
    type: meta.type,
    status: meta.status,
    bytes: stat.size,
    sha256: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
    modified_at: stat.mtime.toISOString(),
    provenance: meta.provenance,
    note: meta.note,
    evidence: EVIDENCE[rel] ?? null,
    e2e_clip: E2E_CLIPS[rel] ?? null,
    media,
  };
});

const summary = {
  generated_at: new Date().toISOString(),
  root: 'packages/website/video/product-walkthrough/preproduction',
  total_files: assets.length,
  total_bytes: assets.reduce((sum, asset) => sum + asset.bytes, 0),
  by_type: assets.reduce((acc, asset) => {
    acc[asset.type] = (acc[asset.type] ?? 0) + 1;
    return acc;
  }, {}),
  by_status: assets.reduce((acc, asset) => {
    acc[asset.status] = (acc[asset.status] ?? 0) + 1;
    return acc;
  }, {}),
  known_limitations: KNOWN_LIMITATIONS,
  assets,
};

fs.writeFileSync(path.join(REPORTS, 'ASSET_MANIFEST.json'), JSON.stringify(summary, null, 2));

const formatBytes = (bytes) => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
};

const groups = new Map();
for (const asset of assets) {
  const segments = asset.path.split('/');
  let top = segments[0];
  if (segments.length > 1) {
    const secondPath = path.join(PREPRODUCTION, segments[0], segments[1]);
    const secondIsDir = segments.length > 2 || (fs.existsSync(secondPath) && fs.statSync(secondPath).isDirectory());
    if (secondIsDir && segments[0] !== '00-reports') top = `${segments[0]}/${segments[1]}`;
  }
  if (!groups.has(top)) groups.set(top, []);
  groups.get(top).push(asset);
}

const lines = [];
lines.push('# PD Product Video — Asset Index');
lines.push('');
lines.push(`Generated at: ${summary.generated_at}`);
lines.push('');
lines.push(`- Total files: **${summary.total_files}**`);
lines.push(`- Total size: **${formatBytes(summary.total_bytes)}**`);
lines.push(`- By type: ${Object.entries(summary.by_type).map(([key, value]) => `${key} ${value}`).join(' · ')}`);
lines.push(`- By status: ${Object.entries(summary.by_status).map(([key, value]) => `${key} ${value}`).join(' · ')}`);
lines.push('');
lines.push('Status meanings: `ORIGINAL` = copied verbatim from the repository; `GENERATED` = produced by a script in this pack; `PREVIEW` = real capture/test material that is not a final deliverable; `PLACEHOLDER` = intentionally not real content yet.');
lines.push('');
lines.push('> The machine-readable manifest with full SHA-256 hashes and media metadata is `ASSET_MANIFEST.json`.');
lines.push('');

const evidenceAssets = assets.filter((asset) => asset.evidence);
if (evidenceAssets.length > 0) {
  lines.push('## Key evidence');
  lines.push('');
  for (const asset of evidenceAssets) {
    lines.push(`### \`${asset.path}\``);
    lines.push('');
    lines.push(`- Role: ${asset.evidence.role}`);
    lines.push(`- Source: ${asset.evidence.captured_from}`);
    lines.push(`- Upstream artifact: \`${asset.evidence.source_artifact}\``);
    if (asset.evidence.paired_clip) lines.push(`- Paired clip: \`${asset.evidence.paired_clip}\``);
    lines.push(`- SHA-256: \`${asset.sha256}\``);
    lines.push('- **Can prove**');
    for (const item of asset.evidence.proves) lines.push(`  - ${item}`);
    lines.push('- **Cannot prove**');
    for (const item of asset.evidence.does_not_prove) lines.push(`  - ${item}`);
    lines.push('');
  }
}

lines.push('## Known limitations (must stay visible)');
lines.push('');
for (const [key, limitation] of Object.entries(KNOWN_LIMITATIONS)) {
  lines.push(`### \`${key}\` — ${limitation.title}`);
  lines.push('');
  lines.push(limitation.detail);
  lines.push('');
}

const e2eAssets = assets.filter((asset) => asset.e2e_clip);
if (e2eAssets.length > 0) {
  lines.push('## E2E 成品剪辑（纯时间裁剪，无缩放/调色/补帧/字幕）');
  lines.push('');
  lines.push('| 成品 | 时长 | 分辨率 | 源片（`artifacts/e2e-20261113/`） | 源片时长 | 剪点（源片时间轴） |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const asset of e2eAssets) {
    const video = asset.media?.video;
    const resolution = video ? `${video.width}×${video.height}` : '—';
    const duration = asset.media?.duration_sec ? `${asset.media.duration_sec.toFixed(3)}s` : '—';
    lines.push(`| \`${asset.path.split('/').pop()}\` | ${duration} | ${resolution} | \`${asset.e2e_clip.source}\` | ${asset.e2e_clip.source_duration} | ${asset.e2e_clip.cuts} |`);
  }
  lines.push('');
  lines.push('逐段内容说明、sha256 与复现命令见 `10-e2e-edited/INDEX.md`。');
  lines.push('');
}

for (const [group, groupAssets] of [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))) {
  lines.push(`## ${group}/`);
  lines.push('');
  lines.push('| Relative path | Purpose | Type | Status | Size | SHA-256 (12) | Provenance / note |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- |');
  for (const asset of groupAssets) {
    const mediaBits = [];
    if (asset.media?.video) mediaBits.push(`${asset.media.video.width}×${asset.media.video.height}`);
    if (asset.media?.duration_sec) mediaBits.push(`${asset.media.duration_sec.toFixed(2)}s`);
    const mediaText = mediaBits.length > 0 ? ` (${mediaBits.join(', ')})` : '';
    lines.push(`| \`${asset.path}\`${mediaText} | ${asset.purpose} | ${asset.type} | ${asset.status} | ${formatBytes(asset.bytes)} | \`${asset.sha256.slice(0, 12)}\` | ${asset.provenance}${asset.note ? ` — ${asset.note}` : ''} |`);
  }
  lines.push('');
}

fs.writeFileSync(path.join(REPORTS, 'ASSET_INDEX.md'), `${lines.join('\n')}\n`);

console.log(`Manifest: ${assets.length} files, ${formatBytes(summary.total_bytes)}`);
console.log(`  ${path.join(REPORTS, 'ASSET_MANIFEST.json')}`);
console.log(`  ${path.join(REPORTS, 'ASSET_INDEX.md')}`);
