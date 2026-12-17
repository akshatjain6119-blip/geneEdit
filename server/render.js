// Builds an FFmpeg command from a GenEdit timeline JSON and runs it.
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const SHORT_SIDE = { '720p': 720, '1080p': 1080, '4K': 2160 };
const FONTS = [
  process.env.FONT_FILE,
  '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
  '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
  '/Library/Fonts/Arial Bold.ttf',
  'C:/Windows/Fonts/arialbd.ttf',
].filter(Boolean);
const FONT = FONTS.find((f) => fs.existsSync(f));

const even = (n) => Math.max(2, Math.round(n / 2) * 2);
const num = (v, d = 0) => (Number.isFinite(+v) ? +v : d);
const hex = (c, d) => '0x' + (/^#[0-9a-f]{6}$/i.test(c) ? c.slice(1) : d);
const ffPath = (p) => String(p).replace(/\\/g, '/').replace(/:/g, '\\:');

export function outputSize(ratio, resolution) {
  const s = SHORT_SIDE[resolution] || 720;
  if (ratio === '9:16') return [even(s), even((s * 16) / 9)];
  if (ratio === '1:1') return [even(s), even(s)];
  return [even((s * 16) / 9), even(s)];
}

/**
 * @param tl   timeline: { ratio, preview:{w,h}, volume, clips:[{track,assetId,startMs,durMs,x,y,w,h,text,...}] }
 * @param assets map assetId -> { path, type, hasAudio }
 * @returns { args, duration, textFiles }
 */
export function buildFfmpeg(tl, assets, resolution, outPath, tmpDir) {
  const [W, H] = outputSize(tl.ratio, resolution);
  const pw = Math.max(1, num(tl.preview?.w, 480));
  const k = W / pw; // preview px -> output px
  const vol = Math.min(1, Math.max(0, num(tl.volume, 1)));
  const order = { main: 0, layer: 1, text: 2, audio: 3 };
  const clips = (tl.clips || [])
    .filter((c) => order[c.track] !== undefined && num(c.durMs) > 0)
    .map((c) => ({ ...c, S: Math.max(0, num(c.startMs)) / 1000, D: num(c.durMs) / 1000 }))
    .filter((c) => c.track === 'text' ? !!String(c.text || '').trim() : !!assets[c.assetId])
    .sort((a, b) => order[a.track] - order[b.track]);
  if (!clips.length) throw new Error('Timeline is empty');

  // Length follows the media; text can't extend the video, so it is trimmed to fit.
  const media = clips.filter((c) => c.track !== 'text');
  const T = Math.max(...(media.length ? media : clips).map((c) => c.S + c.D));
  for (const c of clips) if (c.track === 'text') c.D = Math.min(c.D, T - c.S);
  for (let i = clips.length - 1; i >= 0; i--) if (clips[i].D <= 0) clips.splice(i, 1);
  const args = ['-y', '-f', 'lavfi', '-i', `color=c=black:s=${W}x${H}:r=30:d=${T.toFixed(3)}`];
  const filters = [];
  const audioLabels = [];
  const textFiles = [];
  let last = '0:v';
  let n = 1;
  let step = 0;

  for (const c of clips) {
    const end = (c.S + c.D).toFixed(3);
    const en = `enable='between(t,${c.S.toFixed(3)},${end})'`;

    if (c.track === 'text') {
      const f = `${tmpDir}/text-${step}.txt`;
      fs.writeFileSync(f, String(c.text).slice(0, 300));
      textFiles.push(f);
      const x = Math.round(num(c.x) * k), y = Math.round(num(c.y) * k);
      const w = Math.max(2, Math.round(num(c.w || 100, 100) * k)), h = Math.max(2, Math.round(num(c.h || 30, 30) * k));
      const fs_ = Math.max(8, Math.round(num(c.fontSize, 12) * k));
      const font = FONT ? `fontfile='${ffPath(FONT)}':` : '';
      const out = `t${step++}`;
      filters.push(
        `[${last}]drawbox=x=${x}:y=${y}:w=${w}:h=${h}:color=${hex(c.bg, '7c3aed')}@1:t=fill:${en},` +
          `drawtext=${font}textfile='${ffPath(f)}':fontsize=${fs_}:fontcolor=${hex(c.color, 'ffffff')}:` +
          `x=${x + Math.round(10 * k)}:y=${y}+(${h}-text_h)/2:${en}[${out}]`
      );
      last = out;
      continue;
    }

    const a = assets[c.assetId];
    const isImg = a.type === 'image';
    const ss = Math.max(0, num(c.inMs)) / 1000;
    if (c.track === 'audio') {
      if (ss > 0) args.push('-ss', ss.toFixed(3));
      args.push('-t', c.D.toFixed(3), '-i', a.path);
      const lab = `a${step++}`;
      const ms = Math.round(c.S * 1000);
      filters.push(`[${n}:a]atrim=0:${c.D.toFixed(3)},asetpts=PTS-STARTPTS,volume=${vol},adelay=${ms}|${ms}[${lab}]`);
      audioLabels.push(lab);
      n++;
      continue;
    }

    if (isImg) args.push('-loop', '1', '-t', c.D.toFixed(3), '-i', a.path);
    else {
      if (ss > 0) args.push('-ss', ss.toFixed(3));
      args.push('-stream_loop', '-1', '-t', c.D.toFixed(3), '-i', a.path);
    }

    const lab = `v${step++}`;
    let scale, pos;
    if (c.track === 'main') {
      scale = `scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:black`;
      pos = 'x=0:y=0';
    } else {
      const lw = even(num(c.w || 120, 120) * k), lh = even(num(c.h || 70, 70) * k);
      scale = `scale=${lw}:${lh}:force_original_aspect_ratio=decrease`;
      pos = `x=${Math.round(num(c.x) * k)}:y=${Math.round(num(c.y) * k)}`;
    }
    filters.push(`[${n}:v]${scale},setsar=1,fps=30,setpts=PTS-STARTPTS+${c.S.toFixed(3)}/TB[${lab}]`);
    const ov = `o${step++}`;
    filters.push(`[${last}][${lab}]overlay=${pos}:${en}:eof_action=pass[${ov}]`);
    last = ov;

    if (!isImg && a.hasAudio) {
      const al = `a${step++}`;
      const ms = Math.round(c.S * 1000);
      filters.push(`[${n}:a]atrim=0:${c.D.toFixed(3)},asetpts=PTS-STARTPTS,volume=${vol},adelay=${ms}|${ms}[${al}]`);
      audioLabels.push(al);
    }
    n++;
  }

  filters.push(`[${last}]format=yuv420p[vout]`);
  if (audioLabels.length > 1) {
    filters.push(`${audioLabels.map((l) => `[${l}]`).join('')}amix=inputs=${audioLabels.length}:duration=longest:normalize=0[aout]`);
  } else if (audioLabels.length === 1) {
    filters.push(`[${audioLabels[0]}]anull[aout]`);
  }

  args.push('-filter_complex', filters.join(';'), '-map', '[vout]');
  if (audioLabels.length) args.push('-map', '[aout]', '-c:a', 'aac', '-b:a', '160k');
  args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-t', T.toFixed(3),
    '-movflags', '+faststart', '-progress', 'pipe:1', '-nostats', outPath);
  return { args, duration: T, textFiles };
}

/** Runs ffmpeg; onProgress(0..1). Returns { promise, kill }. */
export function runFfmpeg(args, duration, onProgress) {
  const p = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  p.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
  p.stdout.on('data', (d) => {
    const m = String(d).match(/out_time_us=(\d+)/g);
    if (m) onProgress(Math.min(0.99, parseInt(m.at(-1).split('=')[1], 10) / 1e6 / duration));
  });
  const promise = new Promise((resolve, reject) => {
    p.on('error', reject);
    p.on('close', (code, sig) => (code === 0 ? resolve() : reject(new Error(sig ? 'canceled' : `ffmpeg exited ${code}: ${err.split('\n').slice(-6).join('\n')}`))));
  });
  return { promise, kill: () => p.kill('SIGKILL') };
}
