# GenEdit — video editor with a real backend

Your original `GenvideoEdit.html` UI (unchanged look) + a Node backend: accounts, saved projects, media uploads, and server-side FFmpeg export.

## Run it
Requires **Node 22.5+** and **FFmpeg** (`ffmpeg`/`ffprobe` on PATH).
```bash
npm install
cp .env.example .env     # optional; a JWT secret is auto-generated otherwise
npm start                # http://localhost:3000
npm test                 # unit + API + real FFmpeg render tests
```
Docker: `docker build -t genedit . && docker run -p 3000:3000 -v genedit-data:/app/data genedit`

## What's real now
| Area | Behaviour |
|---|---|
| Auth | Email + password (bcrypt), JWT in an httpOnly cookie, per-user data, rate-limited login |
| Projects | Create / open / duplicate / delete; **autosave every 3s** (header shows Saving… / Saved); last 20 versions kept |
| Assets | Uploads validated (video/audio/image), probed with ffprobe (duration, size, audio), thumbnails, Range-request streaming |
| Export | `POST /api/projects/:id/render` → queued job → FFmpeg filter graph built from the timeline JSON (clip timing, PiP position, text box, audio mix with volume) → live progress over SSE → MP4 download (720p / 1080p / 4K) |

## Layout
```
public/index.html   your original editor (+ one <script> tag)
public/app.js       bridge: login, dashboard from API, autosave, uploads, server export
server/index.js     Express API + SQLite (node:sqlite) + render queue
server/render.js    timeline JSON -> FFmpeg command
test/               node:test suites
data/               created at runtime (db, uploads, renders)
```

## API (all under /api, cookie auth)
`POST auth/signup|login|logout` · `GET auth/me` · `GET/POST projects` · `GET/PUT/DELETE projects/:id` · `POST projects/:id/duplicate` · `GET projects/:id/versions`
`POST assets` (multipart `file`) · `GET assets`, `assets/:id/file|thumb` · `DELETE assets/:id`
`POST projects/:id/render {resolution}` · `GET renders/:id`, `renders/:id/events` (SSE), `renders/:id/download` · `POST renders/:id/cancel`

## Known limits (next steps)
- Each track still holds **one clip** (the original UI's model), and Split/Merge only resize it. Multi-clip tracks, real trimming, undo/redo and zoom need the timeline rewritten around the saved JSON (`startMs/durMs`) instead of DOM widths.
- Stickers / Effects / Transitions tabs are still placeholders.
- Export is MP4 only; one render at a time (in-process queue — swap for BullMQ + Redis to scale).
- Uploads are plain multipart, not chunked/resumable; storage is local disk behind `data/`.
- Tailwind and Lucide still load from CDNs, so the UI needs internet on first load.
