#!/usr/bin/env node
/**
 * Capture real PD Console pages with Playwright.
 *
 * Read-only by design: the script navigates, waits, scrolls and hovers. It never
 * clicks an approval/activation/write control, submits a form, or mutates state.
 *
 * Per page it writes:
 *   - a 1920x1080 viewport screenshot
 *   - a full-page screenshot (evidence, not for playback)
 *   - a 15 s MP4 assembled from CDP screencast frames
 *   - metadata: url, final url, title, timestamp, commit SHA, SHA-256
 *
 * Why CDP screencast instead of BrowserContext.recordVideo: on this machine
 * Playwright 1.64.1 + Chromium 1248 finalizes no video file at all (verified
 * with a minimal repro, headed and headless). The screencast path records the
 * real rendered page and is assembled with FFmpeg, which is already required.
 *
 * Usage:
 *   node capture-console.mjs --base-url http://127.0.0.1:13100
 *   node capture-console.mjs --base-url http://127.0.0.1:3100 --no-video
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PREPRODUCTION = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(PREPRODUCTION, '..', '..', '..', '..', '..');
const FRAME_ROOT = path.join(REPO_ROOT, '.tmp', 'pd-video-frames');

const args = process.argv.slice(2);
const valueOf = (flag, fallback) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : fallback);
const baseUrl = valueOf('--base-url', 'http://127.0.0.1:13100').replace(/\/$/, '');
const noVideo = args.includes('--no-video');
const holdSeconds = Number.parseInt(valueOf('--hold', '15'), 10);
// Evidence labelling: an empty-state UI capture must never be read as proof of
// a real data flow. Default is the weakest honest label.
const evidenceLevel = valueOf('--evidence', 'EMPTY_STATE');
const environmentRoot = valueOf('--env-root', null);
const dataState = valueOf('--data-state', 'empty (no Owner records in this workspace)');
const CONSOLE_BASE = valueOf('--out', null)
  ? path.join(PREPRODUCTION, '03-console', valueOf('--out', null))
  : path.join(PREPRODUCTION, '03-console');
const SCREENSHOT_DIR = path.join(CONSOLE_BASE, 'screenshots');
const RECORDING_DIR = path.join(CONSOLE_BASE, 'recordings');
const METADATA_DIR = path.join(CONSOLE_BASE, 'metadata');

// The console UI uses HashRouter: paths live after `#/`, so `/focus` alone is
// a 404 by design and must not be treated as a product defect.
const PAGES = [
  { id: 'focus', route: '/#/focus' },
  { id: 'pain', route: '/#/pain' },
  { id: 'principles', route: '/#/principles' },
  { id: 'activation', route: '/#/activation' },
  { id: 'control-center', route: '/#/control-center' },
  { id: 'examiner', route: '/#/examiner' },
];

fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
fs.mkdirSync(RECORDING_DIR, { recursive: true });
fs.mkdirSync(METADATA_DIR, { recursive: true });

let commitSha = valueOf('--commit', 'unknown');
if (commitSha === 'unknown') {
  try {
    commitSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
  } catch {
    // git is optional; metadata records the unknown value explicitly.
  }
}

function probeVideo(filePath) {
  try {
    const raw = execFileSync('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=duration,size',
      '-show_entries', 'stream=codec_name,width,height,r_frame_rate',
      '-of', 'json',
      filePath,
    ], { encoding: 'utf8' });
    const parsed = JSON.parse(raw);
    const stream = (parsed.streams ?? [])[0] ?? {};
    return {
      duration: Number(parsed.format?.duration ?? 0),
      bytes: Number(parsed.format?.size ?? 0),
      codec: stream.codec_name ?? null,
      width: stream.width ?? null,
      height: stream.height ?? null,
      fps: stream.r_frame_rate ?? null,
    };
  } catch (error) {
    return { error: String(error) };
  }
}

/**
 * Record the real rendered page through the Chrome DevTools screencast, then
 * assemble the frames with FFmpeg at their actual timestamps.
 */
async function recordScreencast(context, page, id, stillImagePath) {
  const frameDir = path.join(FRAME_ROOT, id);
  fs.rmSync(frameDir, { recursive: true, force: true });
  fs.mkdirSync(frameDir, { recursive: true });

  const client = await context.newCDPSession(page);
  const frames = [];
  const writes = [];
  let sequence = 0;

  client.on('Page.screencastFrame', (event) => {
    const index = sequence;
    sequence += 1;
    const file = path.join(frameDir, `frame-${String(index).padStart(6, '0')}.jpg`);
    frames.push({ file, t: event.metadata?.timestamp ?? Date.now() / 1000 });
    writes.push(fs.promises.writeFile(file, Buffer.from(event.data, 'base64')));
    client.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => {});
  });

  await client.send('Page.startScreencast', {
    format: 'jpeg',
    quality: 85,
    maxWidth: 1920,
    maxHeight: 1080,
    everyNthFrame: 1,
  });

  // Read-only interaction window: read, scroll, read further, return to top.
  await page.waitForTimeout(1200);
  await page.mouse.wheel(0, 620);
  await page.waitForTimeout(2500);
  await page.mouse.wheel(0, 620);
  await page.waitForTimeout(2500);
  await page.mouse.wheel(0, -1240);
  const used = 6200;
  const remaining = Math.max(0, holdSeconds * 1000 - used);
  if (remaining > 0) await page.waitForTimeout(remaining);

  await client.send('Page.stopScreencast');
  await client.detach();
  await Promise.allSettled(writes);

  const target = path.join(RECORDING_DIR, `${id}.mp4`);
  let mode = 'screencast_sequence';

  if (frames.length < 5) {
    // A short page produces almost no compositor frames (nothing changes).
    // Record it honestly as a static hold of the real screenshot.
    mode = 'static_hold';
    execFileSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-loop', '1', '-framerate', '30', '-i', stillImagePath,
      '-t', String(holdSeconds),
      '-vf', 'fps=30,format=yuv420p',
      '-c:v', 'libx264', '-preset', 'medium', '-crf', '20',
      '-movflags', '+faststart',
      target,
    ], { stdio: 'pipe' });
  } else {
    frames.sort((a, b) => (a.file < b.file ? -1 : 1));
    const listPath = path.join(frameDir, 'frames.txt');
    const lines = [];
    let elapsed = 0;
    for (let index = 0; index < frames.length; index += 1) {
      const current = frames[index];
      const next = frames[index + 1];
      const duration = next ? Math.max(0.02, Math.min(0.5, next.t - current.t)) : 0.3;
      lines.push(`file '${current.file.replaceAll('\\', '/')}'`);
      lines.push(`duration ${duration.toFixed(3)}`);
      elapsed += duration;
    }
    // Hold the final frame until the requested duration; `-t` alone is an
    // upper bound and would otherwise cut a short screencast early.
    const tail = Math.max(0.3, holdSeconds - elapsed);
    lines.push(`file '${frames[frames.length - 1].file.replaceAll('\\', '/')}'`);
    lines.push(`duration ${tail.toFixed(3)}`);
    lines.push(`file '${frames[frames.length - 1].file.replaceAll('\\', '/')}'`);
    fs.writeFileSync(listPath, `${lines.join('\n')}\n`);

    execFileSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'concat', '-safe', '0', '-i', listPath,
      '-t', String(holdSeconds),
      '-vf', 'fps=30,format=yuv420p',
      '-c:v', 'libx264', '-preset', 'medium', '-crf', '20',
      '-movflags', '+faststart',
      target,
    ], { stdio: 'pipe' });
  }

  fs.rmSync(frameDir, { recursive: true, force: true });

  const probe = probeVideo(target);
  return {
    recording: path.relative(PREPRODUCTION, target).replaceAll('\\', '/'),
    recording_mode: mode,
    recording_sha256: crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex'),
    recording_bytes: fs.statSync(target).size,
    recording_duration: probe.duration,
    recording_codec: probe.codec,
    recording_resolution: probe.width && probe.height ? `${probe.width}x${probe.height}` : null,
    recording_fps: probe.fps,
    screencast_frames: frames.length,
  };
}

const browser = await chromium.launch({ headless: true });
const results = [];
const startedAt = new Date().toISOString();

for (const pageSpec of PAGES) {
  const url = `${baseUrl}${pageSpec.route}`;
  const context = await browser.newContext({
    viewport: { width: 1920, height: 1080 },
    deviceScaleFactor: 1,
  });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  page.on('console', (message) => {
    if (message.type() === 'error') pageErrors.push(message.text());
  });

  const entry = {
    id: pageSpec.id,
    requested_url: url,
    captured_at: new Date().toISOString(),
    commit_sha: commitSha,
    viewport: '1920x1080',
    evidence_level: evidenceLevel,
    data_state: dataState,
    status: 'unknown',
  };

  try {
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    entry.http_status = response ? response.status() : null;
    await page.waitForTimeout(2000);
    entry.final_url = page.url();
    entry.title = await page.title();

    if (!response || response.status() >= 400) {
      entry.status = 'http_error';
      entry.error = `HTTP ${entry.http_status ?? 'no response'}`;
    } else if (/404|not found/i.test(entry.title)) {
      entry.status = 'not_found_page';
      entry.error = `Page title suggests not found: ${entry.title}`;
    } else {
      entry.status = 'ok';
      const shotPath = path.join(SCREENSHOT_DIR, `live-${pageSpec.id}.png`);
      await page.screenshot({ path: shotPath, type: 'png' });
      entry.screenshot = path.relative(PREPRODUCTION, shotPath).replaceAll('\\', '/');
      entry.screenshot_sha256 = crypto.createHash('sha256').update(fs.readFileSync(shotPath)).digest('hex');

      const fullPath = path.join(SCREENSHOT_DIR, `live-${pageSpec.id}-full.png`);
      await page.screenshot({ path: fullPath, type: 'png', fullPage: true });
      entry.full_page_screenshot = path.relative(PREPRODUCTION, fullPath).replaceAll('\\', '/');
      entry.full_page_sha256 = crypto.createHash('sha256').update(fs.readFileSync(fullPath)).digest('hex');

      if (!noVideo) {
        const recording = await recordScreencast(context, page, pageSpec.id, shotPath);
        Object.assign(entry, recording);
      }
    }
  } catch (error) {
    entry.status = 'error';
    entry.error = String(error);
  }

  if (pageErrors.length > 0) entry.page_errors = pageErrors.slice(0, 10);

  await context.close();
  results.push(entry);
  console.log(`${pageSpec.id}: ${entry.status}${entry.error ? ` — ${entry.error}` : ''}${entry.recording ? ` [${entry.recording_duration?.toFixed?.(2)}s]` : ''}`);
}

await browser.close();

const session = {
  started_at: startedAt,
  finished_at: new Date().toISOString(),
  base_url: baseUrl,
  commit_sha: commitSha,
  environment_root: environmentRoot,
  evidence_level: evidenceLevel,
  data_state: dataState,
  mode: 'read-only (no clicks, no forms, no approvals)',
  recording_method: noVideo ? 'disabled' : 'CDP Page.startScreencast + FFmpeg concat',
  hold_seconds: holdSeconds,
  pages: results,
};
const sessionPath = path.join(METADATA_DIR, 'capture-session.json');
fs.writeFileSync(sessionPath, JSON.stringify(session, null, 2));
console.log(`\nMetadata: ${sessionPath}`);

const failed = results.filter((entry) => entry.status !== 'ok');
if (failed.length === results.length) {
  console.error('All pages failed; no console screenshots were produced.');
  process.exit(1);
}
