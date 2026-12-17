/* GenEdit backend bridge: auth, projects, uploads, autosave, server-side export.
   Loaded after the original editor script, so it wraps the editor's global functions. */
(() => {
  const $ = (id) => document.getElementById(id);
  const PX_PER_SEC = 6, LANE_LEFT = 140;
  const S = { user: null, projectId: null, ratio: '16:9', assets: {}, assetLib: {}, pending: [], lastSaved: '', saving: false, ready: false, undo: [], redo: [], restoring: false };

  const api = async (url, opts = {}) => {
    const o = { credentials: 'same-origin', ...opts };
    if (o.body && !(o.body instanceof FormData)) { o.headers = { 'Content-Type': 'application/json' }; o.body = JSON.stringify(o.body); }
    const r = await fetch(url, o);
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { if (r.status === 401 && S.user) { S.user = null; showAuth(); } throw new Error(j.error || 'Request failed'); }
    return j;
  };

  /* ---------- auth overlay ---------- */
  const auth = document.createElement('div');
  auth.className = 'fixed inset-0 z-[200] bg-[#0f0e12] hidden items-center justify-center';
  auth.innerHTML = `
    <form id="geAuthForm" class="bg-[#17161c] border border-[#2d2d34] rounded-3xl p-8 w-[360px] text-white shadow-2xl space-y-3">
      <h2 class="text-2xl font-bold">Gen<span class="text-[#22d3ee]">Edit</span></h2>
      <p id="geAuthSub" class="text-xs text-slate-400">Sign in to open your projects.</p>
      <input id="geName" placeholder="Your name" class="hidden w-full bg-[#121214] border border-[#2d2d34] rounded-xl px-4 py-2.5 text-sm outline-none" />
      <input id="geEmail" type="email" required placeholder="Email" class="w-full bg-[#121214] border border-[#2d2d34] rounded-xl px-4 py-2.5 text-sm outline-none" />
      <input id="gePass" type="password" required minlength="8" placeholder="Password (8+ characters)" class="w-full bg-[#121214] border border-[#2d2d34] rounded-xl px-4 py-2.5 text-sm outline-none" />
      <p id="geAuthErr" class="text-xs text-rose-400 min-h-[1rem]"></p>
      <button class="w-full bg-purple-600 hover:bg-purple-700 rounded-full py-2.5 text-sm font-semibold" id="geAuthBtn">Sign in</button>
      <button type="button" id="geAuthToggle" class="w-full text-xs text-slate-400 hover:text-white">New here? Create an account</button>
    </form>`;
  document.body.appendChild(auth);
  let signup = false;
  const setMode = (m) => {
    signup = m;
    $('geName').classList.toggle('hidden', !m);
    $('geAuthBtn').textContent = m ? 'Create account' : 'Sign in';
    $('geAuthToggle').textContent = m ? 'Have an account? Sign in' : 'New here? Create an account';
    $('geAuthSub').textContent = m ? 'Create an account to save your projects.' : 'Sign in to open your projects.';
  };
  $('geAuthToggle').onclick = () => setMode(!signup);
  $('geAuthForm').onsubmit = async (e) => {
    e.preventDefault(); $('geAuthErr').textContent = '';
    try {
      const u = await api(`/api/auth/${signup ? 'signup' : 'login'}`, { method: 'POST', body: { email: $('geEmail').value, password: $('gePass').value, name: $('geName').value } });
      $('gePass').value = ''; auth.style.display = 'none'; start(u);
    } catch (err) { $('geAuthErr').textContent = err.message; }
  };
  function showAuth() { auth.style.display = 'flex'; }

  /* ---------- dashboard ---------- */
  const fmtDur = (ms) => { const s = Math.round(ms / 1000); return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const icons = ['clapperboard', 'graduation-cap', 'layout-grid', 'user'];

  async function refreshDashboard() {
    const grid = document.querySelector('#dashboardView .grid.grid-cols-4');
    const list = await api('/api/projects');
    grid.innerHTML = list.length ? list.map((p, i) => `
      <div class="glass-card-${(i % 4) + 1} relative h-44 rounded-3xl p-5 text-white flex flex-col justify-between shadow-lg cursor-pointer hover:scale-[1.02] transition-transform" data-open="${p.id}">
        <div class="flex justify-between"><div class="w-8 h-8 bg-white/20 backdrop-blur-md rounded-xl flex items-center justify-center"><i data-lucide="${icons[i % 4]}" class="w-4 h-4"></i></div>
        <button data-del="${p.id}" title="Delete" class="w-7 h-7 rounded-full bg-black/20 hover:bg-black/40 text-xs">✕</button></div>
        <div><h3 class="font-bold text-sm truncate">${esc(p.name)}</h3><p class="text-[10px] text-white/80 mt-1">${fmtDur(p.durationMs)} • ${p.ratio} • ${new Date(p.updated).toLocaleDateString(undefined, { month: 'short', day: '2-digit' })}</p></div>
      </div>`).join('') : '<p class="text-sm text-slate-500 col-span-4">No projects yet — click “New project” to start.</p>';
    grid.onclick = async (e) => {
      const del = e.target.closest('[data-del]');
      if (del) { e.stopPropagation(); if (confirm('Delete this project?')) { await api(`/api/projects/${del.dataset.del}`, { method: 'DELETE' }); refreshDashboard(); } return; }
      const card = e.target.closest('[data-open]'); if (card) openProject(card.dataset.open).catch((err) => alert(err.message));
    };
    window.lucide?.createIcons();
  }

  /* ---------- timeline <-> DOM ---------- */
  const clipEl = (t) => $('trackClip-' + t);
  const shown = (el) => el && !el.classList.contains('hidden');
  const trackClips = (t) => [...document.querySelectorAll(`.timeline-clip[data-track="${t}"]`)].filter(shown).sort((a, b) => a.offsetLeft - b.offsetLeft);

  function snapshot() {
    const cv = $('videoCanvasPlayer'), clips = [];
    const timing = (el, t) => ({
      track: t,
      startMs: Math.max(0, Math.round(((el.offsetLeft - LANE_LEFT) / PX_PER_SEC) * 1000)),
      durMs: Math.round((el.offsetWidth / PX_PER_SEC) * 1000),
      inMs: Math.max(0, Math.round(Number(el.dataset.inMs) || 0)),
    });
    for (const t of ['main', 'layer', 'audio']) {
      for (const el of trackClips(t)) {
        const assetId = el.dataset.assetId || S.assets[t];
        if (!assetId) continue;
        const c = { ...timing(el, t), assetId };
        if (t === 'layer') { const w = $('nodePipLayerWrapper'); Object.assign(c, { x: w.offsetLeft, y: w.offsetTop, w: w.offsetWidth, h: w.offsetHeight }); }
        clips.push(c);
      }
    }
    const text = $('txtInputDisplayString').value;
    if (text.trim()) {
      const o = $('canvasTextGraphicsOverlay');
      for (const el of trackClips('text')) {
        clips.push({ ...timing(el, 'text'), text, font: $('txtInputFontSelect').value, color: $('txtInputFillColor').value, bg: $('txtInputBgColor').value, fontSize: 12, x: o.offsetLeft, y: o.offsetTop, w: o.offsetWidth, h: o.offsetHeight });
      }
    }
    return { v: 1, preview: { w: cv.offsetWidth, h: cv.offsetHeight }, volume: $('sliderVolumeControl').value / 100, clips };
  }

  function setClip(target, startMs, durMs, inMs = 0, assetId, maxDurMs) {
    const el = typeof target === 'string' ? clipEl(target) : target;
    el.classList.remove('hidden');
    el.style.left = `${LANE_LEFT + (startMs / 1000) * PX_PER_SEC}px`; el.style.width = `${(durMs / 1000) * PX_PER_SEC}px`;
    el.dataset.inMs = String(Math.max(0, Math.round(inMs || 0)));
    if (assetId) el.dataset.assetId = assetId;
    if (maxDurMs > 0) el.dataset.maxDurMs = String(maxDurMs);
    else if (maxDurMs === 0) delete el.dataset.maxDurMs;
    synchronizeTrackSecondsDurationMetrics(el);
  }
  function showMedia(target, url, asset) { // mirrors what the original importer does to the DOM
    $('boxCanvasPlaceholderMsg').style.display = 'none';
    if (target === 'audio') {
      const a = $('nodeNativeAudioBackingTrack');
      if (a.getAttribute('src') !== url) a.src = url;
      $('lblTrackTitleAudio').innerText = asset.name; return;
    }
    const cap = target === 'main' ? 'Main' : 'Layer', vid = $('nodeNativeVideo' + cap), img = $('nodeNativeImg' + cap), isVid = asset.type === 'video';
    if (target === 'layer') { const w = $('nodePipLayerWrapper'); w.style.display = 'block'; w.style.visibility = 'visible'; w.style.pointerEvents = ''; }
    vid.style.display = isVid ? 'block' : 'none'; img.style.display = isVid ? 'none' : 'block';
    const mediaEl = isVid ? vid : img;
    if (mediaEl.getAttribute('src') !== url) mediaEl.src = url;
    $('lblTrackTitle' + cap).innerText = asset.name;
  }

  async function applyTimeline(tl) {
    S.restoring = true;
    try {
      const clips = tl.clips || [];
      if (clips.some((c) => c.assetId && !S.assetLib[c.assetId])) {
        S.assetLib = Object.fromEntries((await api('/api/assets')).map((a) => [a.id, a]));
      }
      const lib = S.assetLib;
      document.querySelectorAll('.timeline-clip[data-clone]').forEach((el) => el.remove());
      for (const t of ['main', 'layer', 'text', 'audio']) {
        const el = clipEl(t); el.classList.add('hidden'); el.dataset.inMs = '0'; delete el.dataset.assetId; delete el.dataset.maxDurMs;
      }
      const tracksIn = new Set(clips.map((c) => c.track));
      if (!tracksIn.has('main')) {
        const v = $('nodeNativeVideoMain'), im = $('nodeNativeImgMain');
        v.removeAttribute('src'); v.load(); v.style.display = 'none'; im.removeAttribute('src'); im.style.display = 'none';
        $('lblTrackTitleMain').innerText = 'Main Asset'; delete S.assets.main;
      }
      if (!tracksIn.has('layer')) {
        const v = $('nodeNativeVideoLayer'), im = $('nodeNativeImgLayer');
        v.removeAttribute('src'); v.load(); v.style.display = 'none'; im.removeAttribute('src'); im.style.display = 'none';
        $('nodePipLayerWrapper').style.display = 'none'; $('lblTrackTitleLayer').innerText = 'Layer Asset'; delete S.assets.layer;
      }
      if (!tracksIn.has('audio')) {
        $('nodeNativeAudioBackingTrack').removeAttribute('src'); $('lblTrackTitleAudio').innerText = 'Audio Track'; delete S.assets.audio;
      }
      if (!tracksIn.has('text')) {
        $('txtInputDisplayString').value = ''; $('canvasTextInsideSpan').innerText = '';
        $('canvasTextGraphicsOverlay').style.display = 'none'; $('lblTrackTitleText').innerText = 'Text Track';
      }
      if (!tracksIn.has('main') && !tracksIn.has('layer')) $('boxCanvasPlaceholderMsg').style.display = 'block';

      const used = {};
      for (const c of clips) {
        let maxDurMs = 0;
        if (c.track === 'text') {
          $('txtInputDisplayString').value = c.text; $('txtInputFontSelect').value = c.font; $('txtInputFillColor').value = c.color; $('txtInputBgColor').value = c.bg;
          applyRealtimeCanvasTextGraphics();
          Object.assign($('canvasTextGraphicsOverlay').style, { left: c.x + 'px', top: c.y + 'px', width: c.w + 'px', height: c.h + 'px' });
        } else if (lib[c.assetId]) {
          const a = lib[c.assetId]; S.assets[c.track] = a.id; showMedia(c.track, a.url, a);
          if ((a.type === 'video' || a.type === 'audio') && a.durationMs > 0) maxDurMs = a.durationMs;
          if (c.track === 'layer') Object.assign($('nodePipLayerWrapper').style, { left: c.x + 'px', top: c.y + 'px', width: c.w + 'px', height: c.h + 'px' });
        } else continue;
        let el = clipEl(c.track);
        if (used[c.track]) {
          el = el.cloneNode(true);
          el.removeAttribute('id');
          el.querySelectorAll('[id]').forEach((n) => n.removeAttribute('id'));
          el.setAttribute('data-clone', '1');
          el.classList.remove('clip-active-focus');
          clipEl(c.track).parentElement.appendChild(el);
        }
        used[c.track] = true;
        setClip(el, c.startMs, c.durMs, c.inMs || 0, c.assetId, maxDurMs);
      }
      if (tl.volume != null) { $('sliderVolumeControl').value = tl.volume * 100; adjustGlobalMediaVolumeSystem(tl.volume * 100); }
      const first = clips[0]; if (first) applySelectionFocusHighlightFrame(first.track);
      window.syncTimelineAtPlayhead?.();
    } finally {
      S.restoring = false;
    }
  }

  /* ---------- undo / redo & shortcuts ---------- */
  let textTimer = null;
  function pushHistory() {
    if (S.restoring || !S.ready || !S.projectId) return;
    const cur = JSON.stringify(snapshot());
    if (S.undo.length && S.undo[S.undo.length - 1] === cur) return;
    S.undo.push(cur);
    if (S.undo.length > 30) S.undo.shift();
    S.redo = [];
  }
  async function undo() {
    if (textTimer) { clearTimeout(textTimer); textTimer = null; pushHistory(); }
    if (S.undo.length <= 1 || S.restoring) return;
    S.redo.push(S.undo.pop());
    await applyTimeline(JSON.parse(S.undo[S.undo.length - 1]));
  }
  async function redo() {
    if (!S.redo.length || S.restoring) return;
    const next = S.redo.pop();
    S.undo.push(next);
    if (S.undo.length > 30) S.undo.shift();
    await applyTimeline(JSON.parse(next));
  }

  /* ---------- project lifecycle ---------- */
  const origCreate = window.createNewProject, origBack = window.backToDashboard,
    origImport = window.handleLiveAssetFileImportStream, origAudio = window.handleLiveAudioAssetImportStream,
    origSplit = window.performSplitActiveTrackBlockSlice, origMerge = window.performMergeActiveTrackBlockRestoration,
    origDelete = window.deleteActiveSelectedTimelineBlockItem, origText = window.applyRealtimeCanvasTextGraphics;

  function resetState(id, ratio) { clearTimeout(textTimer); textTimer = null; S.projectId = id; S.ratio = ratio; S.assets = {}; S.assetLib = {}; S.pending = []; S.lastSaved = ''; S.undo = []; S.redo = []; S.restoring = false; }

  window.createNewProject = async function () {
    const name = $('newProjectName').value || 'Untitled Project', ratio = document.querySelector('input[name="ratio"]:checked').value;
    origCreate();
    resetState(null, ratio);
    try { const p = await api('/api/projects', { method: 'POST', body: { name, ratio } }); S.projectId = p.id; S.lastSaved = JSON.stringify(snapshot()); S.undo = [S.lastSaved]; }
    catch (e) { alert(e.message); }
  };

  async function openProject(id) {
    const p = await api(`/api/projects/${id}`);
    $('newProjectName').value = p.name;
    const radio = document.querySelector(`input[name="ratio"][value="${p.ratio}"]`); if (radio) radio.checked = true;
    origCreate(); resetState(p.id, p.ratio);
    await applyTimeline(p.timeline || {});
    S.lastSaved = JSON.stringify(snapshot());
    S.undo = [S.lastSaved];
  }

  async function saveNow() {
    if (!S.projectId) return false;
    if (S.saving && S.savePromise) await S.savePromise;
    const tl = snapshot(), json = JSON.stringify(tl);
    if (json === S.lastSaved) return true;
    S.saving = true; status('Saving…');
    let ok = false;
    S.savePromise = (async () => {
      try { await api(`/api/projects/${S.projectId}`, { method: 'PUT', body: { name: $('lblDisplayProjHeaderName').innerText, timeline: tl } }); S.lastSaved = json; status('Saved'); ok = true; }
      catch { status('Save failed'); }
      S.saving = false; S.savePromise = null;
    })();
    await S.savePromise;
    return ok;
  }
  const badge = document.createElement('span'); badge.className = 'ml-3 text-[10px] text-slate-400';
  $('lblDisplayProjHeaderName').after(badge);
  const status = (t) => { badge.textContent = t; };
  setInterval(() => { if (S.ready && S.projectId) saveNow(); }, 3000);

  window.backToDashboard = async function () { await Promise.all(S.pending); await saveNow(); origBack(); S.projectId = null; refreshDashboard(); };

  /* ---------- uploads ---------- */
  function wrapImport(orig, target) {
    return function (event) {
      const file = event.target.files[0]; if (!file) return;
      const t = target || currentImportModeTarget;
      orig(event); // instant local preview via blob URL, like before
      const fd = new FormData(); fd.append('file', file);
      status('Uploading…');
      const job = api('/api/assets', { method: 'POST', body: fd }).then((a) => {
        S.assets[t] = a.id; S.assetLib[a.id] = a;
        clipEl(t).dataset.assetId = a.id;
        clipEl(t).dataset.inMs = '0';
        const isTimed = (a.type === 'video' || a.type === 'audio') && a.durationMs > 0;
        if (isTimed) setClip(t, Math.max(0, Math.round(((clipEl(t).offsetLeft - LANE_LEFT) / PX_PER_SEC) * 1000)), Math.min(a.durationMs, 100000), 0, a.id, a.durationMs);
        else delete clipEl(t).dataset.maxDurMs;
        window.syncTimelineAtPlayhead?.();
        pushHistory();
        status('Uploaded');
      }).catch((e) => { alert(`Upload failed: ${e.message}`); status('Upload failed'); });
      S.pending.push(job); event.target.value = '';
    };
  }
  window.handleLiveAssetFileImportStream = wrapImport(origImport);
  window.handleLiveAudioAssetImportStream = wrapImport(origAudio, 'audio');
  window.performSplitActiveTrackBlockSlice = function () { origSplit(); pushHistory(); };
  window.performMergeActiveTrackBlockRestoration = function () { origMerge(); pushHistory(); };
  window.deleteActiveSelectedTimelineBlockItem = function () { origDelete(); pushHistory(); };
  window.applyRealtimeCanvasTextGraphics = function () {
    origText();
    if (!S.restoring && S.ready && S.projectId) { clearTimeout(textTimer); textTimer = setTimeout(pushHistory, 300); }
  };
  window.addEventListener('mouseup', () => { if (S.ready && S.projectId && !S.restoring) pushHistory(); });
  window.addEventListener('keydown', (e) => {
    if (!S.ready || !S.projectId || $('editorView').style.display === 'none') return;
    const tag = e.target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable) return;
    const k = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && k === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.code === 'Space') { e.preventDefault(); toggleGlobalTimelinePlaybackExecution(); }
    else if (k === 's') { e.preventDefault(); performSplitActiveTrackBlockSlice(); }
    else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); deleteActiveSelectedTimelineBlockItem(); }
  });

  /* ---------- server-side export ---------- */
  window.startVideoExportCompilation = async function () {
    const setup = $('exportSetupState'), prog = $('exportProgressState'), bar = $('exportProgressBar'), pct = $('exportProgressPercent'), label = $('exportProgressLabel');
    setup.style.display = 'none'; prog.style.display = 'block'; bar.style.width = '0%'; pct.innerText = '0%';
    const fail = (m) => { alert(m); prog.style.display = 'none'; setup.style.display = 'block'; };
    try {
      label.innerText = 'Saving your project…';
      await Promise.all(S.pending);
      if (!S.projectId) return fail('Open or create a project before exporting.');
      if (!snapshot().clips.length) return fail('Add some media to the timeline before exporting.');
      S.lastSaved = '';
      if (!(await saveNow())) return fail('Failed to save project before export.');
      const { id } = await api(`/api/projects/${S.projectId}/render`, { method: 'POST', body: { resolution: $('exportResolution').value } });
      const es = new EventSource(`/api/renders/${id}/events`);
      es.onmessage = (m) => {
        const r = JSON.parse(m.data), p = Math.round(r.progress * 100);
        bar.style.width = p + '%'; pct.innerText = p + '%';
        label.innerText = r.status === 'queued' ? 'Waiting in the render queue…' : 'Rendering on the server with FFmpeg…';
        if (r.status === 'done') { es.close(); const a = Object.assign(document.createElement('a'), { href: r.downloadUrl, download: 'GenEdit_Export.mp4' }); document.body.appendChild(a); a.click(); a.remove(); closeExportModal(); prog.style.display = 'none'; setup.style.display = 'block'; }
        if (r.status === 'error' || r.status === 'canceled') { es.close(); fail(r.error || 'Render was canceled.'); }
      };
      es.onerror = () => { if (es.readyState === 2) { es.close(); fail('Lost connection to the server.'); } };
    } catch (e) { fail(e.message); }
  };

  /* ---------- boot ---------- */
  const logout = document.createElement('button');
logout.className = 'bg-white border border-[#e5dfe5] hover:bg-purple-50 text-slate-700 font-medium px-5 py-2.5 rounded-full text-sm flex items-center gap-2 shadow-sm transition';
logout.textContent = 'Sign out';
logout.onclick = async () => { await api('/api/auth/logout', { method: 'POST' }); S.user = null; location.reload(); };
const newBtn = document.querySelector('#dashboardView button[onclick="openRatioModal()"]');
newBtn.parentElement.insertBefore(logout, newBtn);
newBtn.parentElement.classList.add('gap-3');

  function start(u) {
    S.user = u; S.ready = true;
    document.querySelector('#dashboardView h1').innerHTML = `Welcome back, ${esc(u.name)} 👋`;
    refreshDashboard().catch(() => {});
  }
  api('/api/auth/me').then(start).catch(showAuth);
})();
