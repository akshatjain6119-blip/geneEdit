import express from 'express';
import multer from 'multer';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { DatabaseSync } from 'node:sqlite';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildFfmpeg, runFfmpeg } from './render.js';

const run = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = process.env.DATA_DIR || path.join(ROOT, 'data');
for (const d of ['uploads', 'thumbs', 'renders', 'tmp']) fs.mkdirSync(path.join(DATA, d), { recursive: true });

// ---------- config & db ----------
const secretFile = path.join(DATA, '.secret');
if (!process.env.JWT_SECRET && !fs.existsSync(secretFile)) fs.writeFileSync(secretFile, crypto.randomBytes(32).toString('hex'));
const SECRET = process.env.JWT_SECRET || fs.readFileSync(secretFile, 'utf8');

const db = new DatabaseSync(process.env.DB_FILE || path.join(DATA, 'genedit.db'));
db.exec(`
  PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
  CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL, pass TEXT NOT NULL, created INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL, ratio TEXT NOT NULL, timeline TEXT NOT NULL DEFAULT '{}', duration_ms INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, updated INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS versions (id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, timeline TEXT NOT NULL, created INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS assets (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, name TEXT NOT NULL, type TEXT NOT NULL,
    mime TEXT, size INTEGER, duration_ms INTEGER DEFAULT 0, width INTEGER, height INTEGER, has_audio INTEGER DEFAULT 0, file TEXT NOT NULL, thumb TEXT, created INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS renders (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, user_id TEXT NOT NULL,
    resolution TEXT, status TEXT NOT NULL, progress REAL DEFAULT 0, file TEXT, error TEXT, created INTEGER NOT NULL);
`);
const one = (sql, ...p) => db.prepare(sql).get(...p);
const all = (sql, ...p) => db.prepare(sql).all(...p);
const exec = (sql, ...p) => db.prepare(sql).run(...p);
const uid = () => crypto.randomUUID();
const now = () => Date.now();
const MAX_VERSIONS = 20;

// ---------- app helpers ----------
const app = express();
app.use(express.json({ limit: '2mb' }));

const hits = new Map();
const limit = (max, windowMs) => (req, res, next) => {
  const key = req.ip + req.path, t = now();
  const arr = (hits.get(key) || []).filter((x) => t - x < windowMs);
  if (arr.length >= max) return res.status(429).json({ error: 'Too many requests, slow down.' });
  arr.push(t); hits.set(key, arr); next();
};

const cookie = (req, k) => (req.headers.cookie || '').split(';').map((s) => s.trim().split('=')).find(([n]) => n === k)?.[1];
const setAuth = (res, user) =>
  res.setHeader('Set-Cookie', `token=${jwt.sign({ sub: user.id }, SECRET, { expiresIn: '7d' })}; HttpOnly; SameSite=Lax; Path=/; Max-Age=604800`);
const auth = (req, res, next) => {
  try {
    const { sub } = jwt.verify(cookie(req, 'token') || '', SECRET);
    req.user = one('SELECT id,email,name FROM users WHERE id=?', sub);
    if (!req.user) throw new Error();
    next();
  } catch { res.status(401).json({ error: 'Not signed in' }); }
};
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const clean = (s, n) => String(s ?? '').trim().slice(0, n);

// ---------- auth ----------
app.post('/api/auth/signup', limit(10, 60_000), wrap(async (req, res) => {
  const email = clean(req.body.email, 120).toLowerCase(), name = clean(req.body.name, 60) || email.split('@')[0];
  const pass = String(req.body.password || '');
  if (!/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ error: 'Enter a valid email.' });
  if (pass.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters.' });
  if (one('SELECT 1 FROM users WHERE email=?', email)) return res.status(409).json({ error: 'Email already registered.' });
  const user = { id: uid(), email, name };
  exec('INSERT INTO users VALUES (?,?,?,?,?)', user.id, email, name, await bcrypt.hash(pass, 10), now());
  setAuth(res, user); res.status(201).json(user);
}));
app.post('/api/auth/login', limit(10, 60_000), wrap(async (req, res) => {
  const u = one('SELECT * FROM users WHERE email=?', clean(req.body.email, 120).toLowerCase());
  if (!u || !(await bcrypt.compare(String(req.body.password || ''), u.pass))) return res.status(401).json({ error: 'Wrong email or password.' });
  setAuth(res, u); res.json({ id: u.id, email: u.email, name: u.name });
}));
app.post('/api/auth/logout', (_req, res) => { res.setHeader('Set-Cookie', 'token=; HttpOnly; Path=/; Max-Age=0'); res.json({ ok: true }); });
app.get('/api/auth/me', auth, (req, res) => res.json(req.user));

// ---------- projects ----------
const pubProject = (p, full) => ({ id: p.id, name: p.name, ratio: p.ratio, durationMs: p.duration_ms, created: p.created, updated: p.updated, ...(full && { timeline: JSON.parse(p.timeline) }) });
const ownProject = (req, res) => {
  const p = one('SELECT * FROM projects WHERE id=? AND user_id=?', req.params.id, req.user.id);
  if (!p) res.status(404).json({ error: 'Project not found' });
  return p;
};
const RATIOS = ['16:9', '9:16', '1:1'];

app.get('/api/projects', auth, (req, res) => res.json(all('SELECT * FROM projects WHERE user_id=? ORDER BY updated DESC', req.user.id).map((p) => pubProject(p))));
app.post('/api/projects', auth, (req, res) => {
  const id = uid(), t = now(), ratio = RATIOS.includes(req.body.ratio) ? req.body.ratio : '16:9';
  exec('INSERT INTO projects (id,user_id,name,ratio,created,updated) VALUES (?,?,?,?,?,?)', id, req.user.id, clean(req.body.name, 80) || 'Untitled Project', ratio, t, t);
  res.status(201).json(pubProject(one('SELECT * FROM projects WHERE id=?', id), true));
});
app.get('/api/projects/:id', auth, (req, res) => { const p = ownProject(req, res); if (p) res.json(pubProject(p, true)); });
app.put('/api/projects/:id', auth, (req, res) => {
  const p = ownProject(req, res); if (!p) return;
  const { name, timeline } = req.body;
  const tl = timeline && typeof timeline === 'object' ? JSON.stringify(timeline) : p.timeline;
  const dur = timeline ? Math.max(0, ...((timeline.clips || []).map((c) => (+c.startMs || 0) + (+c.durMs || 0)))) : p.duration_ms;
  if (tl !== p.timeline && tl !== '{}') {
    exec('INSERT INTO versions (project_id,timeline,created) VALUES (?,?,?)', p.id, p.timeline, now());
    exec('DELETE FROM versions WHERE project_id=? AND id NOT IN (SELECT id FROM versions WHERE project_id=? ORDER BY id DESC LIMIT ?)', p.id, p.id, MAX_VERSIONS);
  }
  exec('UPDATE projects SET name=?, timeline=?, duration_ms=?, updated=? WHERE id=?', clean(name, 80) || p.name, tl, Math.round(dur), now(), p.id);
  res.json({ ok: true });
});
app.post('/api/projects/:id/duplicate', auth, (req, res) => {
  const p = ownProject(req, res); if (!p) return;
  const id = uid(), t = now();
  exec('INSERT INTO projects (id,user_id,name,ratio,timeline,duration_ms,created,updated) VALUES (?,?,?,?,?,?,?,?)', id, req.user.id, `${p.name} (copy)`, p.ratio, p.timeline, p.duration_ms, t, t);
  res.status(201).json(pubProject(one('SELECT * FROM projects WHERE id=?', id)));
});
app.get('/api/projects/:id/versions', auth, (req, res) => { if (ownProject(req, res)) res.json(all('SELECT id,created FROM versions WHERE project_id=? ORDER BY id DESC', req.params.id)); });
app.delete('/api/projects/:id', auth, (req, res) => { if (ownProject(req, res)) { exec('DELETE FROM projects WHERE id=?', req.params.id); res.json({ ok: true }); } });

// ---------- assets ----------
const ALLOWED = /^(video|audio|image)\//;
const upload = multer({
  storage: multer.diskStorage({
    destination: path.join(DATA, 'uploads'),
    filename: (_r, f, cb) => cb(null, uid() + path.extname(f.originalname).toLowerCase().replace(/[^.a-z0-9]/g, '')),
  }),
  limits: { fileSize: 1024 ** 3 },
  fileFilter: (_r, f, cb) => cb(ALLOWED.test(f.mimetype) ? null : new Error('Only video, audio and image files are allowed.'), ALLOWED.test(f.mimetype)),
});
const pubAsset = (a) => ({ id: a.id, name: a.name, type: a.type, durationMs: a.duration_ms, width: a.width, height: a.height, hasAudio: !!a.has_audio, url: `/api/assets/${a.id}/file`, thumbUrl: a.thumb ? `/api/assets/${a.id}/thumb` : null });

app.post('/api/assets', auth, (req, res, next) => upload.single('file')(req, res, (e) => (e ? res.status(400).json({ error: e.message }) : next())), wrap(async (req, res) => {
  const f = req.file; if (!f) return res.status(400).json({ error: 'No file uploaded.' });
  const type = f.mimetype.split('/')[0], id = uid();
  try {
    const probe = JSON.parse((await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', f.path])).stdout);
    const v = probe.streams.find((s) => s.codec_type === 'video'), hasAudio = probe.streams.some((s) => s.codec_type === 'audio');
    if (type !== 'image' && !v && type === 'video') throw new Error('no video stream');
    const dur = type === 'image' ? 0 : Math.round((parseFloat(probe.format.duration) || 0) * 1000);
    let thumb = null;
    if (v) {
      thumb = `${id}.jpg`;
      await run('ffmpeg', ['-y', '-ss', type === 'video' ? '0.5' : '0', '-i', f.path, '-frames:v', '1', '-vf', 'scale=320:-2', path.join(DATA, 'thumbs', thumb)]).catch(async () => {
        await run('ffmpeg', ['-y', '-i', f.path, '-frames:v', '1', '-vf', 'scale=320:-2', path.join(DATA, 'thumbs', thumb)]);
      });
    }
    exec('INSERT INTO assets VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)', id, req.user.id, clean(f.originalname, 200), type, f.mimetype, f.size, dur, v?.width ?? null, v?.height ?? null, hasAudio ? 1 : 0, f.filename, thumb, now());
    res.status(201).json(pubAsset(one('SELECT * FROM assets WHERE id=?', id)));
  } catch {
    fs.rm(f.path, () => {});
    res.status(400).json({ error: 'That file could not be read as media.' });
  }
}));
app.get('/api/assets', auth, (req, res) => res.json(all('SELECT * FROM assets WHERE user_id=? ORDER BY created DESC', req.user.id).map(pubAsset)));
const ownAsset = (req, res) => { const a = one('SELECT * FROM assets WHERE id=? AND user_id=?', req.params.id, req.user.id); if (!a) res.status(404).json({ error: 'Asset not found' }); return a; };
app.get('/api/assets/:id/file', auth, (req, res) => { const a = ownAsset(req, res); if (a) res.type(a.mime).sendFile(path.join(DATA, 'uploads', a.file)); }); // sendFile handles Range
app.get('/api/assets/:id/thumb', auth, (req, res) => { const a = ownAsset(req, res); if (a?.thumb) res.sendFile(path.join(DATA, 'thumbs', a.thumb)); });
app.delete('/api/assets/:id', auth, (req, res) => {
  const a = ownAsset(req, res); if (!a) return;
  exec('DELETE FROM assets WHERE id=?', a.id);
  fs.rm(path.join(DATA, 'uploads', a.file), () => {}); if (a.thumb) fs.rm(path.join(DATA, 'thumbs', a.thumb), () => {});
  res.json({ ok: true });
});

// ---------- render queue (in-process, one job at a time) ----------
const queue = [], running = new Map();
let busy = false;

async function processQueue() {
  if (busy) return; busy = true;
  while (queue.length) {
    const id = queue.shift(), r = one('SELECT * FROM renders WHERE id=?', id);
    if (!r || r.status === 'canceled') continue;
    const tmp = fs.mkdtempSync(path.join(DATA, 'tmp', 'r-'));
    try {
      exec("UPDATE renders SET status='running' WHERE id=?", id);
      const p = one('SELECT * FROM projects WHERE id=?', r.project_id), tl = JSON.parse(p.timeline);
      tl.ratio = p.ratio;
      const assets = {};
      for (const c of tl.clips || []) {
        const a = c.assetId && one('SELECT * FROM assets WHERE id=? AND user_id=?', c.assetId, r.user_id);
        if (a) assets[a.id] = { path: path.join(DATA, 'uploads', a.file), type: a.type, hasAudio: !!a.has_audio };
      }
      const out = `${id}.mp4`;
      const { args, duration } = buildFfmpeg(tl, assets, r.resolution, path.join(DATA, 'renders', out), tmp);
      const job = runFfmpeg(args, duration, (pr) => exec('UPDATE renders SET progress=? WHERE id=?', pr, id));
      running.set(id, job.kill);
      await job.promise;
      exec("UPDATE renders SET status='done', progress=1, file=? WHERE id=?", out, id);
    } catch (e) {
      const canceled = one('SELECT status FROM renders WHERE id=?', id)?.status === 'canceled';
      if (!canceled) exec("UPDATE renders SET status='error', error=? WHERE id=?", String(e.message).slice(0, 1000), id);
    } finally { running.delete(id); fs.rm(tmp, { recursive: true, force: true }, () => {}); }
  }
  busy = false;
}

app.post('/api/projects/:id/render', auth, (req, res) => {
  const p = ownProject(req, res); if (!p) return;
  const resolution = ['720p', '1080p', '4K'].includes(req.body.resolution) ? req.body.resolution : '1080p', id = uid();
  exec("INSERT INTO renders (id,project_id,user_id,resolution,status,created) VALUES (?,?,?,?,'queued',?)", id, p.id, req.user.id, resolution, now());
  queue.push(id); processQueue();
  res.status(202).json({ id });
});
const ownRender = (req, res) => { const r = one('SELECT * FROM renders WHERE id=? AND user_id=?', req.params.id, req.user.id); if (!r) res.status(404).json({ error: 'Render not found' }); return r; };
const pubRender = (r) => ({ id: r.id, status: r.status, progress: r.progress, error: r.error, resolution: r.resolution, downloadUrl: r.status === 'done' ? `/api/renders/${r.id}/download` : null });
app.get('/api/renders/:id', auth, (req, res) => { const r = ownRender(req, res); if (r) res.json(pubRender(r)); });
app.get('/api/projects/:id/renders', auth, (req, res) => { if (ownProject(req, res)) res.json(all('SELECT * FROM renders WHERE project_id=? ORDER BY created DESC LIMIT 20', req.params.id).map(pubRender)); });
app.post('/api/renders/:id/cancel', auth, (req, res) => {
  const r = ownRender(req, res); if (!r) return;
  if (['queued', 'running'].includes(r.status)) { exec("UPDATE renders SET status='canceled' WHERE id=?", r.id); running.get(r.id)?.(); }
  res.json({ ok: true });
});
app.get('/api/renders/:id/events', auth, (req, res) => { // Server-Sent Events progress stream
  const r0 = ownRender(req, res); if (!r0) return;
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' }); res.flushHeaders();
  const send = () => {
    const r = one('SELECT * FROM renders WHERE id=?', r0.id);
    res.write(`data: ${JSON.stringify(pubRender(r))}\n\n`);
    if (['done', 'error', 'canceled'].includes(r.status)) { clearInterval(t); res.end(); }
  };
  const t = setInterval(send, 500); send(); req.on('close', () => clearInterval(t));
});
app.get('/api/renders/:id/download', auth, (req, res) => {
  const r = ownRender(req, res); if (!r) return;
  if (r.status !== 'done') return res.status(409).json({ error: 'Render not finished' });
  res.download(path.join(DATA, 'renders', r.file), 'GenEdit_Export.mp4');
});

// ---------- static + errors ----------
app.use(express.static(path.join(ROOT, 'public')));
app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));
app.use((err, _req, res, _next) => { console.error(err); res.status(500).json({ error: 'Server error' }); });

// anything left "running" from a crashed process is failed on boot
exec("UPDATE renders SET status='error', error='Server restarted' WHERE status IN ('queued','running')");

const PORT = process.env.PORT || 3000;
if (process.env.NODE_ENV !== 'test') app.listen(PORT, () => console.log(`GenEdit running at http://localhost:${PORT}`));
export { app };
