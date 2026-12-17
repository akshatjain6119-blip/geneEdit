import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genedit-'));
process.env.NODE_ENV = 'test'; process.env.DATA_DIR = dir; process.env.DB_FILE = path.join(dir, 't.db');
const { app } = await import('../server/index.js');
const server = app.listen(0);
const base = `http://127.0.0.1:${server.address().port}`;
let cookie = '';
const call = async (url, o = {}) => {
  const r = await fetch(base + url, { ...o, headers: { ...(o.json ? { 'Content-Type': 'application/json' } : {}), cookie }, body: o.json ? JSON.stringify(o.json) : o.body });
  const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  return r;
};
test.after(() => server.close());

test('auth: protected routes need login, signup works, wrong password fails', async () => {
  assert.equal((await call('/api/projects')).status, 401);
  assert.equal((await call('/api/auth/signup', { method: 'POST', json: { email: 'a@b.co', password: 'short' } })).status, 400);
  assert.equal((await call('/api/auth/signup', { method: 'POST', json: { email: 'a@b.co', password: 'longenough1', name: 'Ann' } })).status, 201);
  assert.equal((await call('/api/auth/login', { method: 'POST', json: { email: 'a@b.co', password: 'wrong-pass' } })).status, 401);
  assert.equal((await call('/api/auth/me')).status, 200);
});

test('upload -> save timeline -> render mp4 with audio', async () => {
  const vid = path.join(dir, 'in.mp4'), aud = path.join(dir, 'in.mp3'), img = path.join(dir, 'in.png');
  const ff = (...a) => execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...a]);
  ff('-f', 'lavfi', '-i', 'testsrc=s=640x360:d=2:r=30', '-f', 'lavfi', '-i', 'sine=d=2', '-shortest', '-pix_fmt', 'yuv420p', vid);
  ff('-f', 'lavfi', '-i', 'sine=frequency=880:d=3', aud);
  ff('-f', 'lavfi', '-i', 'color=c=red:s=200x100', '-frames:v', '1', img);

  const up = async (f, type) => {
    const fd = new FormData(); fd.append('file', new Blob([fs.readFileSync(f)], { type }), path.basename(f));
    const r = await call('/api/assets', { method: 'POST', body: fd }); assert.equal(r.status, 201); return r.json();
  };
  const [v, a, i] = [await up(vid, 'video/mp4'), await up(aud, 'audio/mpeg'), await up(img, 'image/png')];
  assert.ok(v.durationMs > 1800 && v.hasAudio && v.thumbUrl);
  assert.equal((await call(v.url, { headers: { Range: 'bytes=0-99' } })).status, 200); // auth cookie, file served

  const bad = new FormData(); bad.append('file', new Blob(['hi'], { type: 'text/plain' }), 'x.txt');
  assert.equal((await call('/api/assets', { method: 'POST', body: bad })).status, 400);

  const p = await (await call('/api/projects', { method: 'POST', json: { name: 'T', ratio: '16:9' } })).json();
  const timeline = { preview: { w: 480, h: 270 }, volume: 1, clips: [
    { track: 'main', assetId: v.id, startMs: 0, durMs: 3000 },
    { track: 'layer', assetId: i.id, startMs: 500, durMs: 1500, x: 20, y: 20, w: 120, h: 60 },
    { track: 'text', startMs: 0, durMs: 2000, text: "Hello: it's GenEdit", color: '#ffffff', bg: '#7c3aed', fontSize: 12, x: 100, y: 200, w: 200, h: 30 },
    { track: 'audio', assetId: a.id, startMs: 0, durMs: 3000 },
  ] };
  assert.equal((await call(`/api/projects/${p.id}`, { method: 'PUT', json: { timeline } })).status, 200);
  assert.equal((await call(`/api/projects/${p.id}`)).status, 200);

  const { id } = await (await call(`/api/projects/${p.id}/render`, { method: 'POST', json: { resolution: '720p' } })).json();
  let r; for (let n = 0; n < 120; n++) { r = await (await call(`/api/renders/${id}`)).json(); if (['done', 'error'].includes(r.status)) break; await new Promise((s) => setTimeout(s, 500)); }
  assert.equal(r.status, 'done', r.error);
  const out = path.join(dir, 'out.mp4');
  fs.writeFileSync(out, Buffer.from(await (await call(r.downloadUrl)).arrayBuffer()));
  const info = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', out]));
  const vs = info.streams.find((s) => s.codec_type === 'video');
  assert.equal(vs.width, 1280); assert.equal(vs.height, 720);
  assert.ok(info.streams.some((s) => s.codec_type === 'audio'), 'audio stream present');
  assert.ok(Math.abs(parseFloat(info.format.duration) - 3) < 0.3, 'duration ~3s');
  fs.copyFileSync(out, '/tmp/genedit_test_out.mp4');

  const other = await call('/api/auth/signup', { method: 'POST', json: { email: 'c@d.co', password: 'longenough1' } }); assert.equal(other.status, 201);
  assert.equal((await call(`/api/projects/${p.id}`)).status, 404); // other users can't see it
});
