#!/usr/bin/env node
/**
 * Generate editable chapter-card / intro / outro / background sources.
 *
 * One template produces both the HTML and the SVG form of every card, so the
 * two forms cannot drift. Text is fixed product copy from the task brief and
 * the website; nothing is invented here.
 *
 * Usage: node build-chapter-cards.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PREPRODUCTION = path.resolve(HERE, '..', '..');
const OUT_HTML = path.join(PREPRODUCTION, '06-graphics', 'html');
const OUT_SVG = path.join(PREPRODUCTION, '06-graphics', 'svg');
// Chinese-only delivery set. Separate directory on purpose: the bilingual set
// stays archival, this one is the only set allowed into the Chinese main film.
const ZH_HTML = path.join(PREPRODUCTION, '06-graphics', 'zh', 'html');
const ZH_SVG = path.join(PREPRODUCTION, '06-graphics', 'zh', 'svg');

const FONT_PATH = '../../01-brand/typography';

const COLORS = {
  ink: '#111827',
  surface: '#1F2937',
  blue: '#243B53',
  cyan: '#7EB8DA',
  warm: '#FAFAF7',
  secondary: '#CBD5E1',
  muted: '#94A3B8',
  green: '#2F855A',
};

const CHAPTERS = [
  {
    id: 'problem',
    index: '01',
    eyebrowZh: '问题',
    eyebrowEn: 'The Problem',
    titleZh: '问题',
    titleEn: 'The Problem',
  },
  {
    id: 'product',
    index: '02',
    eyebrowZh: '产品定义',
    eyebrowEn: 'Definition',
    titleZh: 'PD 是什么',
    titleEn: 'What is PD',
  },
  {
    id: 'how',
    index: '03',
    eyebrowZh: '运行机制',
    eyebrowEn: 'Mechanism',
    titleZh: 'PD 如何工作',
    titleEn: 'How PD Works',
  },
  {
    id: 'tour',
    index: '04',
    eyebrowZh: '界面导览',
    eyebrowEn: 'Walkthrough',
    titleZh: '产品体验',
    titleEn: 'Product Tour',
  },
  {
    id: 'demo',
    index: '05',
    eyebrowZh: '真实录制',
    eyebrowEn: 'Recorded session',
    titleZh: '真实操作',
    titleEn: 'Real Demonstration',
  },
  {
    id: 'governance',
    index: '06',
    eyebrowZh: '运行治理',
    eyebrowEn: 'Runtime governance',
    titleZh: '行为治理',
    titleEn: 'Governance',
  },
  {
    id: 'getting-started',
    index: '07',
    eyebrowZh: '安装与启用',
    eyebrowEn: 'Setup',
    titleZh: '开始使用',
    titleEn: 'Getting Started',
  },
];

/**
 * Chinese-only delivery copy. Titles are the approved chapter list; no English
 * subtitle is rendered on this set. Product / technical names stay untouched.
 */
const ZH_CHAPTERS = [
  { id: 'why', index: '01', eyebrow: '问题与代价', title: '为什么需要 PD' },
  { id: 'what', index: '02', eyebrow: '产品定义', title: 'PD 是什么' },
  { id: 'how', index: '03', eyebrow: '运行机制', title: 'PD 如何工作' },
  { id: 'tour', index: '04', eyebrow: '功能导览', title: '产品功能导览' },
  { id: 'demo', index: '05', eyebrow: '真实录制', title: '真实操作演示' },
  { id: 'governance', index: '06', eyebrow: '治理与控制', title: '行为治理与控制' },
  { id: 'start', index: '07', eyebrow: '安装与启用', title: '如何开始使用' },
];

const ZH_FONT_STACK = '"Inter", "Noto Sans SC", "Microsoft YaHei", "PingFang SC", sans-serif';
const ZH_MONO_STACK = '"JetBrains Mono", "Noto Sans SC", "Microsoft YaHei", monospace';
const ZH_CATEGORY = 'AI Agent 行为治理系统';
// zh sources live one directory deeper than the bilingual set, so the @font-face
// URLs must be rebased or the renderer silently falls back to a system font.
const ZH_FONT_PATH = `../${FONT_PATH}`;

const escapeHtml = (value) =>
  String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');

const escapeXml = escapeHtml;

const baseStyles = `
    @font-face { font-family: "Inter"; src: url("${FONT_PATH}/inter-400.woff2") format("woff2"); font-weight: 400; font-style: normal; font-display: block; }
    @font-face { font-family: "Inter"; src: url("${FONT_PATH}/inter-700.woff2") format("woff2"); font-weight: 700; font-style: normal; font-display: block; }
    @font-face { font-family: "JetBrains Mono"; src: url("${FONT_PATH}/jetbrains-mono-latin-500-normal.woff2") format("woff2"); font-weight: 500; font-style: normal; font-display: block; }

    * { box-sizing: border-box; }
    html, body { margin: 0; width: 1920px; height: 1080px; overflow: hidden; }
    body {
      background: ${COLORS.ink};
      color: ${COLORS.warm};
      font-family: "Inter", "Noto Sans SC", "Segoe UI", sans-serif;
      -webkit-font-smoothing: antialiased;
    }
    .canvas { position: relative; width: 1920px; height: 1080px; overflow: hidden; background: ${COLORS.ink}; }
    .grid {
      position: absolute; inset: 0;
      background-image:
        linear-gradient(rgba(126,184,218,.06) 2px, rgba(126,184,218,0) 2px),
        linear-gradient(90deg, rgba(126,184,218,.06) 2px, rgba(126,184,218,0) 2px);
      background-size: 64px 64px; opacity: .3;
    }
    .glow {
      position: absolute; width: 780px; height: 780px; border-radius: 50%;
      background: radial-gradient(circle, rgba(126,184,218,.16) 0%, rgba(126,184,218,0) 70%);
    }
    .topbar {
      position: absolute; left: 96px; right: 96px; top: 58px;
      display: flex; align-items: center; justify-content: space-between;
    }
    .brand { display: flex; align-items: center; gap: 18px; }
    .mark {
      width: 62px; height: 62px; border-radius: 14px; background: ${COLORS.warm};
      color: ${COLORS.ink}; display: flex; align-items: center; justify-content: center;
      font-family: "JetBrains Mono", "Noto Sans SC", monospace; font-weight: 700; font-size: 26px; letter-spacing: -.04em;
    }
    .brand-name { font-size: 30px; font-weight: 700; letter-spacing: .01em; }
    .chapter-index {
      font-family: "JetBrains Mono", "Noto Sans SC", monospace; font-size: 24px;
      letter-spacing: .16em; color: ${COLORS.muted}; text-transform: uppercase;
    }
    .content { position: absolute; left: 140px; top: 300px; width: 1560px; }
    .eyebrow {
      font-family: "JetBrains Mono", "Noto Sans SC", monospace; font-size: 28px; font-weight: 500;
      letter-spacing: .16em; color: ${COLORS.cyan}; text-transform: uppercase; margin: 0 0 34px;
    }
    h1 {
      margin: 0; font-size: 118px; line-height: 1.06; letter-spacing: -.038em; font-weight: 700;
      color: ${COLORS.warm};
    }
    .translation { margin: 30px 0 0; font-size: 46px; line-height: 1.3; color: ${COLORS.muted}; font-weight: 400; }
    .rule { width: 190px; height: 3px; background: ${COLORS.cyan}; margin-top: 54px; }
    .footer {
      position: absolute; left: 96px; bottom: 58px;
      font-family: "JetBrains Mono", "Noto Sans SC", monospace; font-size: 21px;
      letter-spacing: .12em; color: ${COLORS.muted}; text-transform: uppercase;
    }
    .watermark {
      position: absolute; right: 70px; bottom: -70px;
      font-family: "Inter", "Noto Sans SC", sans-serif; font-size: 400px; font-weight: 700;
      letter-spacing: -.06em; color: rgba(126,184,218,.055); line-height: 1;
    }
    .source-note {
      position: absolute; right: 96px; bottom: 58px;
      font-family: "JetBrains Mono", "Noto Sans SC", monospace; font-size: 19px;
      letter-spacing: .1em; color: ${COLORS.muted};
    }
`;

function cardHtml(chapter, locale) {
  const isZh = locale === 'zh';
  const title = isZh ? chapter.titleZh : chapter.titleEn;
  const translation = isZh ? chapter.titleEn : chapter.titleZh;
  const eyebrow = isZh ? chapter.eyebrowZh : chapter.eyebrowEn;
  return `<!doctype html>
<html lang="${locale}">
<head>
<meta charset="utf-8" />
<title>PD chapter ${chapter.index} — ${escapeHtml(title)}</title>
<style>${baseStyles}</style>
</head>
<body>
<div class="canvas">
  <div class="grid"></div>
  <div class="glow" style="right:-180px; top:-220px;"></div>
  <div class="topbar">
    <div class="brand"><span class="mark">PD</span><span class="brand-name">Principles Disciple</span></div>
    <div class="chapter-index">Chapter ${chapter.index} / 07</div>
  </div>
  <div class="content">
    <p class="eyebrow">${escapeHtml(eyebrow)}</p>
    <h1>${escapeHtml(title)}</h1>
    <p class="translation">${escapeHtml(translation)}</p>
    <div class="rule"></div>
  </div>
  <div class="watermark">${chapter.index}</div>
  <div class="footer">AI Agent Governance System</div>
</div>
</body>
</html>
`;
}

function cardSvg(chapter, locale) {
  const isZh = locale === 'zh';
  const title = isZh ? chapter.titleZh : chapter.titleEn;
  const translation = isZh ? chapter.titleEn : chapter.titleZh;
  const eyebrow = isZh ? chapter.eyebrowZh : chapter.eyebrowEn;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1920" height="1080" viewBox="0 0 1920 1080" role="img" aria-label="Chapter ${chapter.index}: ${escapeXml(title)}">
  <title>Chapter ${chapter.index} — ${escapeXml(title)}</title>
  <defs>
    <radialGradient id="glow" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#7EB8DA" stop-opacity="0.16"/>
      <stop offset="70%" stop-color="#7EB8DA" stop-opacity="0"/>
    </radialGradient>
    <pattern id="grid" width="64" height="64" patternUnits="userSpaceOnUse">
      <path d="M64 0H0V64" fill="none" stroke="#7EB8DA" stroke-opacity="0.06" stroke-width="2"/>
    </pattern>
  </defs>
  <rect width="1920" height="1080" fill="#111827"/>
  <rect width="1920" height="1080" fill="url(#grid)" opacity="0.3"/>
  <circle cx="1740" cy="120" r="390" fill="url(#glow)"/>

  <!-- top bar -->
  <rect x="96" y="58" width="62" height="62" rx="14" fill="#FAFAF7"/>
  <text x="127" y="99" text-anchor="middle" font-family="JetBrains Mono, Noto Sans SC, monospace" font-size="26" font-weight="700" fill="#111827">PD</text>
  <text x="176" y="100" font-family="Inter, Noto Sans SC, sans-serif" font-size="30" font-weight="700" fill="#FAFAF7">Principles Disciple</text>
  <text x="1824" y="98" text-anchor="end" font-family="JetBrains Mono, Noto Sans SC, monospace" font-size="24" letter-spacing="4" fill="#94A3B8">CHAPTER ${chapter.index} / 07</text>

  <!-- content -->
  <text x="140" y="360" font-family="JetBrains Mono, Noto Sans SC, monospace" font-size="28" letter-spacing="4.5" fill="#7EB8DA">${escapeXml(eyebrow.toUpperCase())}</text>
  <text x="140" y="512" font-family="Inter, Noto Sans SC, sans-serif" font-size="118" font-weight="700" letter-spacing="-4" fill="#FAFAF7">${escapeXml(title)}</text>
  <text x="140" y="586" font-family="Inter, Noto Sans SC, sans-serif" font-size="46" fill="#94A3B8">${escapeXml(translation)}</text>
  <rect x="140" y="646" width="190" height="3" fill="#7EB8DA"/>

  <!-- chapter watermark + footer -->
  <text x="1850" y="1105" text-anchor="end" font-family="Inter, Noto Sans SC, sans-serif" font-size="400" font-weight="700" letter-spacing="-24" fill="#7EB8DA" fill-opacity="0.055">${chapter.index}</text>
  <text x="96" y="1028" font-family="JetBrains Mono, Noto Sans SC, monospace" font-size="21" letter-spacing="2.5" fill="#94A3B8">AI AGENT GOVERNANCE SYSTEM</text>
</svg>
`;
}

const INTRO = {
  zh: {
    title: 'Principles Disciple',
    category: 'AI Agent 行为治理系统',
    lines: ['少一点重复纠正。', '多一点确定性。'],
    footer: 'AI AGENT GOVERNANCE SYSTEM',
  },
  en: {
    title: 'Principles Disciple',
    category: 'AI Agent Governance System',
    lines: ['Fewer repeated corrections.', 'More certainty.'],
    footer: 'AI AGENT GOVERNANCE SYSTEM',
  },
};

function introHtml(locale) {
  const copy = INTRO[locale];
  return `<!doctype html>
<html lang="${locale}">
<head><meta charset="utf-8" /><title>PD intro — ${escapeHtml(copy.title)}</title>
<style>${baseStyles}
  .intro { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; text-align: center; }
  .intro .mark { width: 92px; height: 92px; border-radius: 22px; font-size: 36px; margin: 0 auto 34px; }
  .intro .name { font-size: 132px; font-weight: 700; letter-spacing: -.045em; line-height: 1; }
  .intro .category { margin-top: 30px; font-family: "JetBrains Mono", "Noto Sans SC", monospace; font-size: 30px; letter-spacing: .18em; color: ${COLORS.cyan}; text-transform: uppercase; }
  .intro .rule { width: 220px; margin: 54px auto; }
  .intro .line { font-size: 58px; line-height: 1.3; color: ${COLORS.secondary}; font-weight: 400; }
  .intro .line:last-child { color: ${COLORS.warm}; }
  .intro .footer { position: static; margin-top: 64px; }
</style></head>
<body>
<div class="canvas">
  <div class="grid"></div>
  <div class="glow" style="left:50%; top:46%; transform:translate(-50%,-50%);"></div>
  <div class="intro">
    <div class="mark">PD</div>
    <div class="name">${escapeHtml(copy.title)}</div>
    <div class="category">${escapeHtml(copy.category)}</div>
    <div class="rule"></div>
    ${copy.lines.map((line) => `<div class="line">${escapeHtml(line)}</div>`).join('\n    ')}
    <div class="footer">${escapeHtml(copy.footer)}</div>
  </div>
</div>
</body></html>
`;
}

function introSvg(locale) {
  const copy = INTRO[locale];
  const line1 = copy.lines[0];
  const line2 = copy.lines[1];
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1920" height="1080" viewBox="0 0 1920 1080" role="img" aria-label="Principles Disciple intro card">
  <title>Principles Disciple — intro</title>
  <defs>
    <radialGradient id="introGlow" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#7EB8DA" stop-opacity="0.16"/>
      <stop offset="70%" stop-color="#7EB8DA" stop-opacity="0"/>
    </radialGradient>
    <pattern id="introGrid" width="64" height="64" patternUnits="userSpaceOnUse">
      <path d="M64 0H0V64" fill="none" stroke="#7EB8DA" stroke-opacity="0.06" stroke-width="2"/>
    </pattern>
  </defs>
  <rect width="1920" height="1080" fill="#111827"/>
  <rect width="1920" height="1080" fill="url(#introGrid)" opacity="0.3"/>
  <circle cx="960" cy="500" r="400" fill="url(#introGlow)"/>

  <rect x="914" y="208" width="92" height="92" rx="22" fill="#FAFAF7"/>
  <text x="960" y="268" text-anchor="middle" font-family="JetBrains Mono, Noto Sans SC, monospace" font-size="36" font-weight="700" fill="#111827">PD</text>
  <text x="960" y="408" text-anchor="middle" font-family="Inter, Noto Sans SC, sans-serif" font-size="132" font-weight="700" letter-spacing="-6" fill="#FAFAF7">${escapeXml(copy.title)}</text>
  <text x="960" y="466" text-anchor="middle" font-family="JetBrains Mono, Noto Sans SC, monospace" font-size="30" letter-spacing="5" fill="#7EB8DA">${escapeXml(copy.category.toUpperCase())}</text>
  <rect x="850" y="522" width="220" height="3" fill="#7EB8DA"/>
  <text x="960" y="632" text-anchor="middle" font-family="Inter, Noto Sans SC, sans-serif" font-size="58" fill="#CBD5E1">${escapeXml(line1)}</text>
  <text x="960" y="704" text-anchor="middle" font-family="Inter, Noto Sans SC, sans-serif" font-size="58" fill="#FAFAF7">${escapeXml(line2)}</text>
  <text x="960" y="866" text-anchor="middle" font-family="JetBrains Mono, Noto Sans SC, monospace" font-size="21" letter-spacing="2.5" fill="#94A3B8">${escapeXml(copy.footer)}</text>
</svg>
`;
}

function outroHtml(locale) {
  const isZh = locale === 'zh';
  const lines = isZh
    ? ['少一点重复纠正。', '决定权仍在你。']
    : ['Fewer repeated corrections.', 'You stay in control.'];
  const sub = isZh ? '每条原则随时可撤回。' : 'Any principle can be withdrawn at any time.';
  return `<!doctype html>
<html lang="${locale}">
<head><meta charset="utf-8" /><title>PD outro</title>
<style>${baseStyles}
  .outro { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; text-align: center; }
  .outro .line { font-size: 74px; line-height: 1.28; font-weight: 700; letter-spacing: -.03em; }
  .outro .line:last-of-type { color: ${COLORS.cyan}; }
  .outro .rule { width: 220px; margin: 46px auto 40px; }
  .outro .sub { font-size: 38px; color: ${COLORS.secondary}; }
  .outro .lockup { margin-top: 76px; display: flex; align-items: center; gap: 16px; }
  .outro .name { font-size: 32px; font-weight: 700; }
</style></head>
<body>
<div class="canvas">
  <div class="grid"></div>
  <div class="glow" style="left:50%; top:44%; transform:translate(-50%,-50%);"></div>
  <div class="outro">
    <div class="line">${escapeHtml(lines[0])}</div>
    <div class="line">${escapeHtml(lines[1])}</div>
    <div class="rule"></div>
    <div class="sub">${escapeHtml(sub)}</div>
    <div class="lockup"><span class="mark">PD</span><span class="name">Principles Disciple</span></div>
  </div>
  <div class="footer">AI Agent Governance System</div>
</div>
</body></html>
`;
}

function outroSvg(locale) {
  const isZh = locale === 'zh';
  const lines = isZh
    ? ['少一点重复纠正。', '决定权仍在你。']
    : ['Fewer repeated corrections.', 'You stay in control.'];
  const sub = isZh ? '每条原则随时可撤回。' : 'Any principle can be withdrawn at any time.';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1920" height="1080" viewBox="0 0 1920 1080" role="img" aria-label="Principles Disciple outro card">
  <title>Principles Disciple — outro</title>
  <defs>
    <radialGradient id="outroGlow" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#7EB8DA" stop-opacity="0.16"/>
      <stop offset="70%" stop-color="#7EB8DA" stop-opacity="0"/>
    </radialGradient>
    <pattern id="outroGrid" width="64" height="64" patternUnits="userSpaceOnUse">
      <path d="M64 0H0V64" fill="none" stroke="#7EB8DA" stroke-opacity="0.06" stroke-width="2"/>
    </pattern>
  </defs>
  <rect width="1920" height="1080" fill="#111827"/>
  <rect width="1920" height="1080" fill="url(#outroGrid)" opacity="0.3"/>
  <circle cx="960" cy="470" r="400" fill="url(#outroGlow)"/>

  <text x="960" y="470" text-anchor="middle" font-family="Inter, Noto Sans SC, sans-serif" font-size="74" font-weight="700" letter-spacing="-2" fill="#FAFAF7">${escapeXml(lines[0])}</text>
  <text x="960" y="566" text-anchor="middle" font-family="Inter, Noto Sans SC, sans-serif" font-size="74" font-weight="700" letter-spacing="-2" fill="#7EB8DA">${escapeXml(lines[1])}</text>
  <rect x="850" y="632" width="220" height="3" fill="#7EB8DA"/>
  <text x="960" y="706" text-anchor="middle" font-family="Inter, Noto Sans SC, sans-serif" font-size="38" fill="#CBD5E1">${escapeXml(sub)}</text>

  <rect x="792" y="792" width="62" height="62" rx="14" fill="#FAFAF7"/>
  <text x="823" y="834" text-anchor="middle" font-family="JetBrains Mono, Noto Sans SC, monospace" font-size="26" font-weight="700" fill="#111827">PD</text>
  <text x="872" y="833" font-family="Inter, Noto Sans SC, sans-serif" font-size="32" font-weight="700" fill="#FAFAF7">Principles Disciple</text>
  <text x="96" y="1028" font-family="JetBrains Mono, Noto Sans SC, monospace" font-size="21" letter-spacing="2.5" fill="#94A3B8">AI AGENT GOVERNANCE SYSTEM</text>
</svg>
`;
}

function productNameHtml(locale) {
  const isZh = locale === 'zh';
  const category = isZh ? 'AI Agent 行为治理系统' : 'AI Agent Governance System';
  const proof = isZh ? '可审查 · 可撤回 · 可观察' : 'Reviewable · Reversible · Observable';
  return `<!doctype html>
<html lang="${locale}">
<head><meta charset="utf-8" /><title>PD product name card</title>
<style>${baseStyles}
  .namecard { position: absolute; inset: 0; display: flex; flex-direction: column; justify-content: center; padding-left: 140px; }
  .namecard .name { font-size: 128px; font-weight: 700; letter-spacing: -.05em; line-height: 1.05; }
  .namecard .category { margin-top: 30px; font-family: "JetBrains Mono", "Noto Sans SC", monospace; font-size: 30px; letter-spacing: .16em; color: ${COLORS.cyan}; text-transform: uppercase; }
  .namecard .proof { margin-top: 42px; font-size: 38px; color: ${COLORS.secondary}; }
  .namecard .rule { margin-top: 52px; }
</style></head>
<body><div class="canvas">
  <div class="grid"></div>
  <div class="glow" style="right:-160px; top:-160px;"></div>
  <div class="namecard">
    <div class="name">Principles<br />Disciple</div>
    <div class="category">${escapeHtml(category)}</div>
    <div class="rule"></div>
    <div class="proof">${escapeHtml(proof)}</div>
  </div>
  <div class="footer">PD · PRODUCT NAME CARD</div>
</div></body></html>
`;
}

function productNameSvg(locale) {
  const isZh = locale === 'zh';
  const category = isZh ? 'AI Agent 行为治理系统' : 'AI Agent Governance System';
  const proof = isZh ? '可审查 · 可撤回 · 可观察' : 'Reviewable · Reversible · Observable';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1920" height="1080" viewBox="0 0 1920 1080" role="img" aria-label="Principles Disciple product name card">
  <title>Principles Disciple — product name card</title>
  <defs>
    <radialGradient id="nameGlow" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#7EB8DA" stop-opacity="0.16"/>
      <stop offset="70%" stop-color="#7EB8DA" stop-opacity="0"/>
    </radialGradient>
    <pattern id="nameGrid" width="64" height="64" patternUnits="userSpaceOnUse">
      <path d="M64 0H0V64" fill="none" stroke="#7EB8DA" stroke-opacity="0.06" stroke-width="2"/>
    </pattern>
  </defs>
  <rect width="1920" height="1080" fill="#111827"/>
  <rect width="1920" height="1080" fill="url(#nameGrid)" opacity="0.3"/>
  <circle cx="1740" cy="120" r="390" fill="url(#nameGlow)"/>

  <text x="140" y="470" font-family="Inter, Noto Sans SC, sans-serif" font-size="128" font-weight="700" letter-spacing="-6" fill="#FAFAF7">Principles</text>
  <text x="140" y="604" font-family="Inter, Noto Sans SC, sans-serif" font-size="128" font-weight="700" letter-spacing="-6" fill="#FAFAF7">Disciple</text>
  <text x="140" y="690" font-family="JetBrains Mono, Noto Sans SC, monospace" font-size="30" letter-spacing="5" fill="#7EB8DA">${escapeXml(category.toUpperCase())}</text>
  <rect x="140" y="742" width="190" height="3" fill="#7EB8DA"/>
  <text x="140" y="822" font-family="Inter, Noto Sans SC, sans-serif" font-size="38" fill="#CBD5E1">${escapeXml(proof)}</text>
  <text x="96" y="1028" font-family="JetBrains Mono, Noto Sans SC, monospace" font-size="21" letter-spacing="2.5" fill="#94A3B8">PD · PRODUCT NAME CARD</text>
</svg>
`;
}

function backgroundHtml(theme) {
  const isLight = theme === 'light';
  const bg = isLight ? '#F7F6F2' : COLORS.ink;
  const grid = isLight ? 'rgba(36,59,83,.055)' : 'rgba(126,184,218,.06)';
  const glow = isLight ? 'rgba(36,59,83,.07)' : 'rgba(126,184,218,.16)';
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>PD ${theme} background</title>
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; width: 1920px; height: 1080px; overflow: hidden; background: ${bg}; }
  .bg { position: relative; width: 1920px; height: 1080px; background: ${bg}; overflow: hidden; }
  .grid { position: absolute; inset: 0;
    background-image: linear-gradient(${grid} 2px, transparent 2px), linear-gradient(90deg, ${grid} 2px, transparent 2px);
    background-size: 64px 64px; opacity: .35; }
  .glow { position: absolute; width: 900px; height: 900px; border-radius: 50%;
    background: radial-gradient(circle, ${glow} 0%, rgba(0,0,0,0) 70%); }
  .vignette { position: absolute; inset: 0; background: ${isLight ? 'rgba(255,255,255,0)' : 'radial-gradient(circle at 50% 45%, rgba(17,24,39,0) 40%, rgba(10,14,22,.55) 100%)'}; }
</style></head>
<body><div class="bg">
  <div class="grid"></div>
  <div class="glow" style="left:60%; top:-260px;"></div>
  <div class="vignette"></div>
</div></body></html>
`;
}

function backgroundSvg(theme) {
  const isLight = theme === 'light';
  const bg = isLight ? '#F7F6F2' : COLORS.ink;
  const grid = isLight ? '#243B53' : '#7EB8DA';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1920" height="1080" viewBox="0 0 1920 1080">
  <title>PD ${theme} background</title>
  <defs>
    <pattern id="${theme}Grid" width="64" height="64" patternUnits="userSpaceOnUse">
      <path d="M64 0H0V64" fill="none" stroke="${grid}" stroke-opacity="${isLight ? '0.055' : '0.06'}" stroke-width="2"/>
    </pattern>
    <radialGradient id="${theme}Glow" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="${grid}" stop-opacity="${isLight ? '0.07' : '0.16'}"/>
      <stop offset="70%" stop-color="${grid}" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="1920" height="1080" fill="${bg}"/>
  <rect width="1920" height="1080" fill="url(#${theme}Grid)" opacity="0.35"/>
  <circle cx="1350" cy="60" r="450" fill="url(#${theme}Glow)"/>
</svg>
`;
}

function subtitleHtml(locale) {
  const isZh = locale === 'zh';
  const sample = isZh
    ? 'PD 把重复出现的纠正整理为原则建议，等待你的审查。'
    : 'PD turns related corrections into a principle proposal, awaiting your review.';
  return `<!doctype html>
<html lang="${locale}">
<head><meta charset="utf-8" /><title>PD subtitle style</title>
<style>${baseStyles}
  .subtitle { position: absolute; left: 50%; bottom: 92px; transform: translateX(-50%); max-width: 1480px;
    padding: 18px 36px; border-radius: 12px; background: rgba(17,24,39,.84);
    border: 1px solid rgba(126,184,218,.35); font-size: 40px; line-height: 1.4; text-align: center; }
  .safe { position: absolute; left: 96px; right: 96px; bottom: 60px; height: 220px; border: 2px dashed rgba(126,184,218,.35); border-radius: 12px; }
  .safe-label { position: absolute; right: 104px; bottom: 268px; font-family: "JetBrains Mono", "Noto Sans SC", monospace; font-size: 18px; letter-spacing: .12em; color: ${COLORS.muted}; }
</style></head>
<body><div class="canvas">
  <div class="grid"></div>
  <div class="glow" style="left:50%; top:30%; transform:translate(-50%,-50%);"></div>
  <div class="safe"></div>
  <div class="safe-label">SUBTITLE SAFE AREA · 96PX / BOTTOM 220PX</div>
  <div class="subtitle">${escapeHtml(sample)}</div>
</div></body></html>
`;
}

function subtitleSvg(locale) {
  const isZh = locale === 'zh';
  const sample = isZh
    ? 'PD 把重复出现的纠正整理为原则建议，等待你的审查。'
    : 'PD turns related corrections into a principle proposal, awaiting your review.';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1920" height="1080" viewBox="0 0 1920 1080">
  <title>PD subtitle style (${locale})</title>
  <defs>
    <pattern id="subGrid" width="64" height="64" patternUnits="userSpaceOnUse">
      <path d="M64 0H0V64" fill="none" stroke="#7EB8DA" stroke-opacity="0.06" stroke-width="2"/>
    </pattern>
  </defs>
  <rect width="1920" height="1080" fill="#111827"/>
  <rect width="1920" height="1080" fill="url(#subGrid)" opacity="0.3"/>
  <rect x="96" y="800" width="1728" height="220" rx="12" fill="none" stroke="#7EB8DA" stroke-opacity="0.35" stroke-width="2" stroke-dasharray="10 8"/>
  <text x="1824" y="790" text-anchor="end" font-family="JetBrains Mono, Noto Sans SC, monospace" font-size="18" letter-spacing="2" fill="#94A3B8">SUBTITLE SAFE AREA · 96PX / BOTTOM 220PX</text>
  <rect x="300" y="892" width="1320" height="84" rx="12" fill="#111827" fill-opacity="0.84" stroke="#7EB8DA" stroke-opacity="0.35"/>
  <text x="960" y="947" text-anchor="middle" font-family="Inter, Noto Sans SC, sans-serif" font-size="40" fill="#FAFAF7">${escapeXml(sample)}</text>
</svg>
`;
}

/* ── Chinese-only delivery templates ─────────────────────────────────────── */

const zhOverrides = `
    body { font-family: ${ZH_FONT_STACK}; }
    h1 { letter-spacing: 0; }
    .chapter-index { letter-spacing: .08em; font-family: ${ZH_MONO_STACK}; }
    .eyebrow { letter-spacing: .12em; font-family: ${ZH_MONO_STACK}; text-transform: none; }
    .footer { letter-spacing: .12em; font-family: ${ZH_MONO_STACK}; text-transform: none; }
`;

const zhStyles = `${baseStyles}${zhOverrides}`.replaceAll(FONT_PATH, ZH_FONT_PATH);

function zhCardHtml(chapter) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>PD 第 ${chapter.index} 章 — ${escapeHtml(chapter.title)}</title>
<style>${zhStyles}</style>
</head>
<body>
<div class="canvas">
  <div class="grid"></div>
  <div class="glow" style="right:-180px; top:-220px;"></div>
  <div class="topbar">
    <div class="brand"><span class="mark">PD</span><span class="brand-name">Principles Disciple</span></div>
    <div class="chapter-index">第 ${chapter.index} 章 / 共 07 章</div>
  </div>
  <div class="content">
    <p class="eyebrow">${escapeHtml(chapter.eyebrow)}</p>
    <h1>${escapeHtml(chapter.title)}</h1>
    <div class="rule"></div>
  </div>
  <div class="watermark">${chapter.index}</div>
  <div class="footer">${ZH_CATEGORY}</div>
</div>
</body>
</html>
`;
}

function zhCardSvg(chapter) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1920" height="1080" viewBox="0 0 1920 1080" role="img" aria-label="第 ${chapter.index} 章：${escapeXml(chapter.title)}">
  <title>第 ${chapter.index} 章 — ${escapeXml(chapter.title)}</title>
  <defs>
    <radialGradient id="glow" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#7EB8DA" stop-opacity="0.16"/>
      <stop offset="70%" stop-color="#7EB8DA" stop-opacity="0"/>
    </radialGradient>
    <pattern id="grid" width="64" height="64" patternUnits="userSpaceOnUse">
      <path d="M64 0H0V64" fill="none" stroke="#7EB8DA" stroke-opacity="0.06" stroke-width="2"/>
    </pattern>
  </defs>
  <rect width="1920" height="1080" fill="#111827"/>
  <rect width="1920" height="1080" fill="url(#grid)" opacity="0.3"/>
  <circle cx="1740" cy="120" r="390" fill="url(#glow)"/>

  <rect x="96" y="58" width="62" height="62" rx="14" fill="#FAFAF7"/>
  <text x="127" y="99" text-anchor="middle" font-family="JetBrains Mono, Noto Sans SC, Microsoft YaHei, monospace" font-size="26" font-weight="700" fill="#111827">PD</text>
  <text x="176" y="100" font-family="Inter, Noto Sans SC, Microsoft YaHei, sans-serif" font-size="30" font-weight="700" fill="#FAFAF7">Principles Disciple</text>
  <text x="1824" y="98" text-anchor="end" font-family="Noto Sans SC, Microsoft YaHei, sans-serif" font-size="24" fill="#94A3B8">第 ${chapter.index} 章 / 共 07 章</text>

  <text x="140" y="360" font-family="Noto Sans SC, Microsoft YaHei, sans-serif" font-size="28" letter-spacing="3" fill="#7EB8DA">${escapeXml(chapter.eyebrow)}</text>
  <text x="140" y="512" font-family="Noto Sans SC, Microsoft YaHei, sans-serif" font-size="118" font-weight="700" fill="#FAFAF7">${escapeXml(chapter.title)}</text>
  <rect x="140" y="586" width="190" height="3" fill="#7EB8DA"/>

  <text x="1850" y="1105" text-anchor="end" font-family="Inter, Noto Sans SC, Microsoft YaHei, sans-serif" font-size="400" font-weight="700" letter-spacing="-24" fill="#7EB8DA" fill-opacity="0.055">${chapter.index}</text>
  <text x="96" y="1028" font-family="Noto Sans SC, Microsoft YaHei, sans-serif" font-size="21" letter-spacing="2" fill="#94A3B8">${ZH_CATEGORY}</text>
</svg>
`;
}

function zhIntroHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8" /><title>PD 片头</title>
<style>${zhStyles}
  .intro { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; text-align: center; }
  .intro .mark { width: 92px; height: 92px; border-radius: 22px; font-size: 36px; margin: 0 auto 34px; }
  .intro .name { font-size: 126px; font-weight: 700; letter-spacing: -.045em; line-height: 1; }
  .intro .category { margin-top: 30px; font-family: ${ZH_MONO_STACK}; font-size: 30px; letter-spacing: .1em; color: ${COLORS.cyan}; }
  .intro .rule { width: 220px; margin: 54px auto; }
  .intro .line { font-size: 62px; line-height: 1.32; color: ${COLORS.secondary}; font-weight: 400; }
  .intro .line:last-child { color: ${COLORS.warm}; }
  .intro .footer { position: static; margin-top: 64px; }
</style></head>
<body>
<div class="canvas">
  <div class="grid"></div>
  <div class="glow" style="left:50%; top:46%; transform:translate(-50%,-50%);"></div>
  <div class="intro">
    <div class="mark">PD</div>
    <div class="name">Principles Disciple</div>
    <div class="category">${ZH_CATEGORY}</div>
    <div class="rule"></div>
    <div class="line">让 AI Agent 的行为</div>
    <div class="line">持续对齐你的原则</div>
    <div class="footer">PRINCIPLES DISCIPLE</div>
  </div>
</div>
</body></html>
`;
}

function zhOutroHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8" /><title>PD 片尾</title>
<style>${zhStyles}
  .outro { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; text-align: center; }
  .outro .line { font-size: 66px; line-height: 1.34; font-weight: 700; color: ${COLORS.warm}; }
  .outro .rule { width: 220px; margin: 46px auto 40px; }
  .outro .sub { font-size: 44px; color: ${COLORS.cyan}; }
  .outro .lockup { margin-top: 72px; display: flex; align-items: center; gap: 16px; }
  .outro .name { font-size: 32px; font-weight: 700; }
</style></head>
<body>
<div class="canvas">
  <div class="grid"></div>
  <div class="glow" style="left:50%; top:44%; transform:translate(-50%,-50%);"></div>
  <div class="outro">
    <div class="line">让原则进入行动，让行为接受检验。</div>
    <div class="rule"></div>
    <div class="sub">决定权始终属于你。</div>
    <div class="lockup"><span class="mark">PD</span><span class="name">Principles Disciple</span></div>
  </div>
  <div class="footer">${ZH_CATEGORY}</div>
</div>
</body></html>
`;
}

function zhSubtitleHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8" /><title>中文字幕样式</title>
<style>${zhStyles}
  .subtitle { position: absolute; left: 50%; bottom: 92px; transform: translateX(-50%); max-width: 1480px;
    padding: 18px 36px; border-radius: 12px; background: rgba(17,24,39,.84);
    border: 1px solid rgba(126,184,218,.35); font-size: 42px; line-height: 1.42; text-align: center; }
  .safe { position: absolute; left: 96px; right: 96px; bottom: 60px; height: 220px; border: 2px dashed rgba(126,184,218,.35); border-radius: 12px; }
  .safe-label { position: absolute; right: 104px; bottom: 268px; font-family: ${ZH_MONO_STACK}; font-size: 18px; color: ${COLORS.muted}; }
</style></head>
<body><div class="canvas">
  <div class="grid"></div>
  <div class="glow" style="left:50%; top:30%; transform:translate(-50%,-50%);"></div>
  <div class="safe"></div>
  <div class="safe-label">字幕安全区 · 左右 96px / 底部 220px</div>
  <div class="subtitle">PD 把重复出现的纠正整理为原则建议，等待你的审查。</div>
</div></body></html>
`;
}

function zhIntroSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1920" height="1080" viewBox="0 0 1920 1080" role="img" aria-label="Principles Disciple 片头">
  <title>Principles Disciple — 片头</title>
  <defs>
    <radialGradient id="introGlow" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#7EB8DA" stop-opacity="0.16"/>
      <stop offset="70%" stop-color="#7EB8DA" stop-opacity="0"/>
    </radialGradient>
    <pattern id="introGrid" width="64" height="64" patternUnits="userSpaceOnUse">
      <path d="M64 0H0V64" fill="none" stroke="#7EB8DA" stroke-opacity="0.06" stroke-width="2"/>
    </pattern>
  </defs>
  <rect width="1920" height="1080" fill="#111827"/>
  <rect width="1920" height="1080" fill="url(#introGrid)" opacity="0.3"/>
  <circle cx="960" cy="500" r="400" fill="url(#introGlow)"/>

  <rect x="914" y="196" width="92" height="92" rx="22" fill="#FAFAF7"/>
  <text x="960" y="256" text-anchor="middle" font-family="JetBrains Mono, Noto Sans SC, Microsoft YaHei, monospace" font-size="36" font-weight="700" fill="#111827">PD</text>
  <text x="960" y="392" text-anchor="middle" font-family="Inter, Noto Sans SC, Microsoft YaHei, sans-serif" font-size="126" font-weight="700" letter-spacing="-6" fill="#FAFAF7">Principles Disciple</text>
  <text x="960" y="448" text-anchor="middle" font-family="Noto Sans SC, Microsoft YaHei, sans-serif" font-size="30" fill="#7EB8DA">${ZH_CATEGORY}</text>
  <rect x="850" y="504" width="220" height="3" fill="#7EB8DA"/>
  <text x="960" y="620" text-anchor="middle" font-family="Noto Sans SC, Microsoft YaHei, sans-serif" font-size="62" fill="#CBD5E1">让 AI Agent 的行为</text>
  <text x="960" y="700" text-anchor="middle" font-family="Noto Sans SC, Microsoft YaHei, sans-serif" font-size="62" fill="#FAFAF7">持续对齐你的原则</text>
  <text x="960" y="866" text-anchor="middle" font-family="JetBrains Mono, Noto Sans SC, Microsoft YaHei, monospace" font-size="21" letter-spacing="2.5" fill="#94A3B8">PRINCIPLES DISCIPLE</text>
</svg>
`;
}

function zhOutroSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1920" height="1080" viewBox="0 0 1920 1080" role="img" aria-label="Principles Disciple 片尾">
  <title>Principles Disciple — 片尾</title>
  <defs>
    <radialGradient id="outroGlow" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#7EB8DA" stop-opacity="0.16"/>
      <stop offset="70%" stop-color="#7EB8DA" stop-opacity="0"/>
    </radialGradient>
    <pattern id="outroGrid" width="64" height="64" patternUnits="userSpaceOnUse">
      <path d="M64 0H0V64" fill="none" stroke="#7EB8DA" stroke-opacity="0.06" stroke-width="2"/>
    </pattern>
  </defs>
  <rect width="1920" height="1080" fill="#111827"/>
  <rect width="1920" height="1080" fill="url(#outroGrid)" opacity="0.3"/>
  <circle cx="960" cy="470" r="400" fill="url(#outroGlow)"/>

  <text x="960" y="470" text-anchor="middle" font-family="Noto Sans SC, Microsoft YaHei, sans-serif" font-size="66" font-weight="700" fill="#FAFAF7">让原则进入行动，让行为接受检验。</text>
  <rect x="850" y="536" width="220" height="3" fill="#7EB8DA"/>
  <text x="960" y="614" text-anchor="middle" font-family="Noto Sans SC, Microsoft YaHei, sans-serif" font-size="44" fill="#7EB8DA">决定权始终属于你。</text>

  <rect x="792" y="760" width="62" height="62" rx="14" fill="#FAFAF7"/>
  <text x="823" y="802" text-anchor="middle" font-family="JetBrains Mono, Noto Sans SC, Microsoft YaHei, monospace" font-size="26" font-weight="700" fill="#111827">PD</text>
  <text x="872" y="801" font-family="Inter, Noto Sans SC, Microsoft YaHei, sans-serif" font-size="32" font-weight="700" fill="#FAFAF7">Principles Disciple</text>
  <text x="96" y="1028" font-family="Noto Sans SC, Microsoft YaHei, sans-serif" font-size="21" letter-spacing="2" fill="#94A3B8">${ZH_CATEGORY}</text>
</svg>
`;
}

function writeZh(fileName, content) {
  fs.writeFileSync(path.join(ZH_HTML, fileName), content, 'utf8');
}

function writeZhSvg(fileName, content) {
  const fontStyles = `  <style>
    @font-face { font-family: "Inter"; src: url("${ZH_FONT_PATH}/inter-400.woff2") format("woff2"); font-weight: 400; }
    @font-face { font-family: "Inter"; src: url("${ZH_FONT_PATH}/inter-700.woff2") format("woff2"); font-weight: 700; }
    @font-face { font-family: "JetBrains Mono"; src: url("${ZH_FONT_PATH}/jetbrains-mono-latin-500-normal.woff2") format("woff2"); font-weight: 500; }
  </style>
`;
  const withFonts = content.includes('@font-face')
    ? content
    : content.replace(/(<svg[^>]*>\s*\n)/, `$1${fontStyles}`);
  fs.writeFileSync(path.join(ZH_SVG, fileName), withFonts, 'utf8');
}

function write(fileName, content) {
  fs.writeFileSync(path.join(OUT_HTML, fileName), content, 'utf8');
}

function writeSvg(fileName, content) {
  const fontStyles = `  <style>
    @font-face { font-family: "Inter"; src: url("${FONT_PATH}/inter-400.woff2") format("woff2"); font-weight: 400; }
    @font-face { font-family: "Inter"; src: url("${FONT_PATH}/inter-700.woff2") format("woff2"); font-weight: 700; }
    @font-face { font-family: "JetBrains Mono"; src: url("${FONT_PATH}/jetbrains-mono-latin-500-normal.woff2") format("woff2"); font-weight: 500; }
  </style>
`;
  const withFonts = content.includes('@font-face')
    ? content
    : content.replace(/(<svg[^>]*>\s*\n)/, `$1${fontStyles}`);
  fs.writeFileSync(path.join(OUT_SVG, fileName), withFonts, 'utf8');
}

fs.mkdirSync(OUT_HTML, { recursive: true });
fs.mkdirSync(OUT_SVG, { recursive: true });

const written = [];
for (const chapter of CHAPTERS) {
  for (const locale of ['zh', 'en']) {
    const slug = `chapter-${chapter.index}-${chapter.id}-${locale}`;
    write(`${slug}.html`, cardHtml(chapter, locale));
    writeSvg(`${slug}.svg`, cardSvg(chapter, locale));
    written.push(slug);
  }
}

for (const locale of ['zh', 'en']) {
  write(`intro-${locale}.html`, introHtml(locale));
  writeSvg(`intro-${locale}.svg`, introSvg(locale));
  write(`outro-${locale}.html`, outroHtml(locale));
  writeSvg(`outro-${locale}.svg`, outroSvg(locale));
  write(`product-name-${locale}.html`, productNameHtml(locale));
  writeSvg(`product-name-${locale}.svg`, productNameSvg(locale));
  write(`subtitle-style-${locale}.html`, subtitleHtml(locale));
  writeSvg(`subtitle-style-${locale}.svg`, subtitleSvg(locale));
  written.push(`intro-${locale}`, `outro-${locale}`, `product-name-${locale}`, `subtitle-style-${locale}`);
}

for (const theme of ['dark', 'light']) {
  write(`background-${theme}.html`, backgroundHtml(theme));
  writeSvg(`background-${theme}.svg`, backgroundSvg(theme));
  written.push(`background-${theme}`);
}

console.log(`Generated ${written.length} card pairs (HTML + SVG).`);
console.log(`HTML: ${OUT_HTML}`);
console.log(`SVG : ${OUT_SVG}`);

fs.mkdirSync(ZH_HTML, { recursive: true });
fs.mkdirSync(ZH_SVG, { recursive: true });

const zhWritten = [];
for (const chapter of ZH_CHAPTERS) {
  const slug = `zh-chapter-${chapter.index}-${chapter.id}`;
  writeZh(`${slug}.html`, zhCardHtml(chapter));
  writeZhSvg(`${slug}.svg`, zhCardSvg(chapter));
  zhWritten.push(slug);
}
writeZh('zh-intro.html', zhIntroHtml());
writeZhSvg('zh-intro.svg', zhIntroSvg());
writeZh('zh-outro.html', zhOutroHtml());
writeZhSvg('zh-outro.svg', zhOutroSvg());
writeZh('zh-subtitle-style.html', zhSubtitleHtml());
zhWritten.push('zh-intro', 'zh-outro', 'zh-subtitle-style');

console.log(`Generated ${zhWritten.length} Chinese-only sources.`);
console.log(`ZH HTML: ${ZH_HTML}`);
console.log(`ZH SVG : ${ZH_SVG}`);

