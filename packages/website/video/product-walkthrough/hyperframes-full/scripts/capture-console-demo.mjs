#!/usr/bin/env node
/**
 * Capture a real, current PD Console navigation session against an isolated demo
 * workspace, through the Chrome DevTools screencast, and cut it into segments.
 *
 * Read-only by design: it navigates, scrolls and hovers. It never clicks an
 * approve / activate / deactivate control and never submits a form.
 *
 * Each step gets its own screencast so a clip's duration is derived from its own
 * frames and never drifts against wall-clock marks.
 *
 * Usage:
 *   node scripts/capture-console-demo.mjs --base-url http://127.0.0.1:13200 \
 *     --principle-id <uuid> --out assets/console-demo
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROJECT = path.resolve(HERE, '..');
const FRAME_ROOT = path.join(PROJECT, '.tmp', 'screencast-frames');

const args = process.argv.slice(2);
const valueOf = (flag, fallback) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : fallback);
const baseUrl = valueOf('--base-url', 'http://127.0.0.1:13200').replace(/\/$/, '');
const principleId = valueOf('--principle-id', '');
const outDir = path.resolve(PROJECT, valueOf('--out', 'assets/console-demo'));
const stillDir = path.join(outDir, 'stills');
const clipDir = path.join(outDir, 'clips');
fs.mkdirSync(stillDir, { recursive: true });
fs.mkdirSync(clipDir, { recursive: true });
fs.rmSync(FRAME_ROOT, { recursive: true, force: true });
fs.mkdirSync(FRAME_ROOT, { recursive: true });

const STEPS = [
  { id: 'focus', route: '/#/focus', target: 4.6, plan: [[2200, 0], [1600, 520], [700, -520]] },
  { id: 'pain', route: '/#/pain', target: 4.4, plan: [[2400, 0], [1800, 420]] },
  { id: 'principles', route: '/#/principles', target: 3.0, plan: [[2600, 0]] },
  ...(principleId
    ? [{ id: 'principle-detail', route: `/#/principles/${principleId}`, target: 7.2, plan: [[2600, 0], [2000, 680], [1600, 680], [1200, 760]] }]
    : []),
  { id: 'activation', route: '/#/activation', target: 4.4, plan: [[2600, 0], [1400, 420]] },
  { id: 'control-center', route: '/#/control-center', target: 4.0, plan: [[2600, 0], [1400, 380]] },
];

const probe = (file) => {
  const raw = execFileSync('ffprobe', [
    '-v', 'error', '-show_entries', 'format=duration,size',
    '-show_entries', 'stream=codec_name,width,height,r_frame_rate', '-of', 'json', file,
  ], { encoding: 'utf8' });
  const p = JSON.parse(raw);
  const s = (p.streams ?? [])[0] ?? {};
  return {
    duration: Number(p.format?.duration ?? 0),
    bytes: Number(p.format?.size ?? 0),
    codec: s.codec_name ?? null,
    width: s.width ?? null,
    height: s.height ?? null,
    fps: s.r_frame_rate ?? null,
  };
};
const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

async function recordStep(context, page, step) {
  const frameDir = path.join(FRAME_ROOT, step.id);
  fs.mkdirSync(frameDir, { recursive: true });
  const client = await context.newCDPSession(page);
  const frames = [];
  const writes = [];
  let sequence = 0;
  client.on('Page.screencastFrame', (event) => {
    const file = path.join(frameDir, `frame-${String(sequence).padStart(6, '0')}.jpg`);
    sequence += 1;
    frames.push({ file, t: event.metadata?.timestamp ?? Date.now() / 1000 });
    writes.push(fs.promises.writeFile(file, Buffer.from(event.data, 'base64')));
    client.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => {});
  });
  await client.send('Page.startScreencast', {
    format: 'jpeg', quality: 90, maxWidth: 1920, maxHeight: 1080, everyNthFrame: 1,
  });

  const still = path.join(stillDir, `${step.id}.png`);
  await page.screenshot({ path: still, type: 'png' });
  for (const [wait, wheel] of step.plan) {
    if (wheel) await page.mouse.wheel(0, wheel);
    await page.waitForTimeout(wait);
  }

  await client.send('Page.stopScreencast');
  await client.detach();
  await Promise.allSettled(writes);
  if (frames.length === 0) throw new Error(`no screencast frames for ${step.id}`);

  frames.sort((a, b) => (a.file < b.file ? -1 : 1));
  const listPath = path.join(frameDir, 'frames.txt');
  const lines = [];
  let elapsed = 0;
  for (let i = 0; i < frames.length; i += 1) {
    const cur = frames[i];
    const next = frames[i + 1];
    // Frame display duration = its real on-screen time, capped so that a long
    // static pause cannot stall the clip; static pauses carry no information.
    const duration = next ? Math.max(0.03, Math.min(0.8, next.t - cur.t)) : 0.2;
    lines.push(`file '${cur.file.replaceAll('\\', '/')}'`);
    lines.push(`duration ${duration.toFixed(3)}`);
    elapsed += duration;
  }
  const last = frames[frames.length - 1].file.replaceAll('\\', '/');
  const tail = Math.max(0.2, step.target - elapsed);
  lines.push(`file '${last}'`);
  lines.push(`duration ${tail.toFixed(3)}`);
  lines.push(`file '${last}'`);
  fs.writeFileSync(listPath, `${lines.join('\n')}\n`);

  const target = path.join(clipDir, `${step.id}.mp4`);
  execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'concat', '-safe', '0', '-i', listPath,
    '-vf', 'fps=30,format=yuv420p',
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-movflags', '+faststart',
    target,
  ], { stdio: 'inherit' });
  fs.rmSync(frameDir, { recursive: true, force: true });

  return {
    id: step.id,
    route: step.route,
    clip: path.relative(PROJECT, target).replaceAll('\\', '/'),
    clip_duration: Number(probe(target).duration.toFixed(3)),
    clip_sha256: sha256(target),
    still: path.relative(PROJECT, still).replaceAll('\\', '/'),
    still_sha256: sha256(still),
    screencast_frames: frames.length,
  };
}

const browser = await chromium.launch({
  headless: true,
  args: ['--force-device-scale-factor=1', '--hide-scrollbars'],
});
const context = await browser.newContext({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });
const page = await context.newPage();
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(String(e)));
page.on('console', (m) => { if (m.type() === 'error') pageErrors.push(m.text()); });

const results = [];
for (const step of STEPS) {
  await page.goto(`${baseUrl}${step.route}`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForTimeout(900);
  const entry = await recordStep(context, page, step);
  console.log(`${step.id}: ${entry.clip_duration}s  ${page.url()}`);
  results.push(entry);
}

await browser.close();

const metadata = {
  captured_at: new Date().toISOString(),
  base_url: baseUrl,
  workspace: process.env.PD_DEMO_WORKSPACE ?? null,
  principle_id: principleId || null,
  viewport: '1920x1080',
  recording_method: 'CDP Page.startScreencast + FFmpeg concat (no cursor overlay, no clicks)',
  interaction: 'read-only: navigate + scroll; no approve/activate/deactivate control touched',
  segments: results,
  page_errors: pageErrors.slice(0, 10),
};
fs.writeFileSync(path.join(outDir, 'capture-session.json'), `${JSON.stringify(metadata, null, 2)}\n`);
fs.rmSync(FRAME_ROOT, { recursive: true, force: true });
console.log(`\n${results.length} clips -> ${path.relative(PROJECT, clipDir)}`);
