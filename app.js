import {
  DEFAULT_CUE_STYLE,
  extractTimelineAudio16k,
  transcribeWithGroq,
  transcribeOnDevice,
  trimCuesToSound,
} from './asr.js';
import {
  fontCssName,
  exportTimelineInBrowser,
  buildSrtBlob,
} from './exporter.js';

// ── BUNDLED KOREAN FONT CATALOG ──
const FONTS = [
  { file: 'Pretendard-ExtraBold.otf', label: '프리텐다드 (기본)' },
  { file: 'Jua-Regular.ttf', label: '배민 주아체' },
  { file: 'DoHyeon-Regular.ttf', label: '배민 도현체' },
  { file: 'BlackHanSans-Regular.ttf', label: '검은고딕 (강조)' },
  { file: 'NanumSquareRoundEB.ttf', label: '나눔스퀘어라운드' },
  { file: 'NanumSquare_acEB.ttf', label: '나눔스퀘어' },
  { file: 'NanumMyeongjoExtraBold.ttf', label: '나눔명조' },
  { file: 'NanumPen.ttf', label: '나눔손글씨 펜' },
];

// ── LOCAL STORAGE SETTINGS ──
const LS_GROQ_KEY = 'autosub_groq_key';
const LS_ENGINE = 'autosub_engine';
const LS_LOCAL_MODEL = 'autosub_local_model';
const LS_SOUND_ONLY = 'autosub_sound_only';

function getSavedGroqKey() {
  try { return (localStorage.getItem(LS_GROQ_KEY) || '').trim(); } catch { return ''; }
}
function getSavedEngine() {
  try {
    const v = localStorage.getItem(LS_ENGINE);
    if (v === 'groq' || v === 'local') return v;
  } catch { /* ignore */ }
  return getSavedGroqKey() ? 'groq' : 'local';
}
function getSavedLocalModel() {
  try { return localStorage.getItem(LS_LOCAL_MODEL) || 'Xenova/whisper-base'; } catch { return 'Xenova/whisper-base'; }
}
function getSavedSoundOnly() {
  try {
    const v = localStorage.getItem(LS_SOUND_ONLY);
    return v === null ? true : v === '1';
  } catch { return true; }
}

// ── INDEXEDDB LOCAL PROJECT STORE ──
const DB_NAME = 'autosub_static_db';
const DB_STORE = 'projects';
const memFallback = new Map();

function openDb() {
  return new Promise((resolve) => {
    if (!('indexedDB' in window)) {
      resolve(null);
      return;
    }
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(DB_STORE)) {
        db.createObjectStore(DB_STORE, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
  });
}

function calcTotalDurFromClips(clips) {
  if (!Array.isArray(clips) || !clips.length) return 0;
  return clips.reduce((acc, c) => {
    const spd = Math.max(0.5, Math.min(10, Number(c.speed) || 1));
    const sd = Math.max(0.05, (Number(c.srcEnd) || 1) - (Number(c.srcStart) || 0));
    return acc + sd / spd;
  }, 0);
}

function stripBlob(p) {
  const clipsCount = Array.isArray(p.clips) ? p.clips.length : (p.videoBlob ? 1 : 0);
  const dur = Array.isArray(p.clips) && p.clips.length ? calcTotalDurFromClips(p.clips) : (p.duration || 0);
  return {
    id: p.id,
    title: p.title,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
    width: p.width,
    height: p.height,
    duration: dur,
    isPortrait: p.isPortrait,
    clipsCount,
    cuesCount: Array.isArray(p.cues) ? p.cues.length : 0,
  };
}

async function dbGetAllMeta() {
  const db = await openDb();
  if (!db) {
    return Array.from(memFallback.values())
      .map(stripBlob)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }
  return new Promise((resolve) => {
    const tx = db.transaction(DB_STORE, 'readonly');
    const req = tx.objectStore(DB_STORE).getAll();
    req.onsuccess = () => {
      const items = (req.result || []).map(stripBlob);
      items.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      resolve(items);
    };
    req.onerror = () => resolve([]);
  });
}

async function dbGetProject(id) {
  const db = await openDb();
  if (!db) return memFallback.get(id) || null;
  return new Promise((resolve) => {
    const tx = db.transaction(DB_STORE, 'readonly');
    const req = tx.objectStore(DB_STORE).get(id);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => resolve(null);
  });
}

async function dbPutProject(proj) {
  const db = await openDb();
  if (!db) {
    memFallback.set(proj.id, proj);
    return;
  }
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, 'readwrite');
    tx.objectStore(DB_STORE).put(proj);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('로컬 저장에 실패했습니다.'));
  });
}

async function dbDeleteProject(id) {
  const db = await openDb();
  if (!db) {
    memFallback.delete(id);
    return;
  }
  return new Promise((resolve) => {
    const tx = db.transaction(DB_STORE, 'readwrite');
    tx.objectStore(DB_STORE).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
  });
}

// ── APP STATE ──
const state = {
  projects: [],
  projectId: null,
  project: null,
  mediaMap: new Map(),      // mediaId -> { id, name, blob, width, height, duration }
  mediaUrls: new Map(),     // mediaId -> blob: URL
  mediaThumbs: new Map(),   // mediaId -> string[] (data URLs)
  clips: [],                // ordered timeline clips
  cues: [],                 // timeline-time subtitle cues
  selectedClipId: null,
  selectedCueId: null,
  activeTool: 'sub',        // 'edit' | 'speed' | 'sub' | 'crop'
  pxPerSec: 68,
  currentTime: 0,
  isPlaying: false,
  loadedMediaId: null,
  userScrubbing: false,
  scrubEndTimer: null,
  soundInfo: null,          // latest RMS sound analysis & waveform peaks
  engine: getSavedEngine(),
  groqKey: getSavedGroqKey(),
  localModel: getSavedLocalModel(),
  soundOnly: getSavedSoundOnly(),
  exportQuality: 'original',
  exporting: false,
  exportDirty: false,
  lastExportVideoUrl: null,
  lastExportSrtUrl: null,
  lastExportFile: null,
  saveTimer: null,
  rafId: null,
  lastTickPerf: 0,
  nativePlayClipId: null,
  nativeRateOk: true,
  playToken: 0,
  clipSeeking: false,
  lastFallbackSeekPerf: 0,
  lastLiveSubKey: '',
  videoFrameSelected: false,
  undoStack: [],
  redoStack: [],
  lastGestureKey: '',
  lastGesturePerf: 0,
};

const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));

// Dual ping-pong video elements for 0ms stutter-free multi-clip / auto-crop preview!
const vidSlots = [$('#videoPlayer'), $('#videoPlayerB')];
const slotInfo = [
  { mediaId: null, preClipId: null, preSrcStart: -1, preReady: false, unlocked: false, unlocking: false },
  { mediaId: null, preClipId: null, preSrcStart: -1, preReady: false, unlocked: false, unlocking: false },
];
let activeSlotIdx = 0;
function activeVid() { return vidSlots[activeSlotIdx]; }
function standbySlotIdx() { return 1 - activeSlotIdx; }
function standbyVid() { return vidSlots[standbySlotIdx()]; }
function activeSlotMeta() { return slotInfo[activeSlotIdx]; }
function standbySlotMeta() { return slotInfo[standbySlotIdx()]; }

function resetVideoSlots() {
  vidSlots.forEach((v, i) => {
    try { v.pause(); } catch { /* ignore */ }
    v.removeAttribute('src');
    try { v.load(); } catch { /* ignore */ }
    v.classList.toggle('active', i === 0);
    slotInfo[i].mediaId = null;
    slotInfo[i].preClipId = null;
    slotInfo[i].preSrcStart = -1;
    slotInfo[i].preReady = false;
    slotInfo[i].unlocking = false;
  });
  activeSlotIdx = 0;
}

function invalidateStandbyPrebuffer() {
  slotInfo.forEach((m) => {
    m.preClipId = null;
    m.preSrcStart = -1;
    m.preReady = false;
  });
}

// ── UNDO / REDO HISTORY ENGINE (UP TO 40 STEPS) ──
const MAX_HISTORY = 40;

function captureSnapshot(label = '작업') {
  return {
    label,
    clips: state.clips.map((c) => ({ ...c })),
    cues: state.cues.map((c) => ({ ...c })),
    selectedClipId: state.selectedClipId,
    selectedCueId: state.selectedCueId,
    currentTime: state.currentTime,
    autoCropBackup: state.project?.autoCropBackup
      ? {
          clips: state.project.autoCropBackup.clips.map((c) => ({ ...c })),
          cues: state.project.autoCropBackup.cues.map((c) => ({ ...c })),
        }
      : null,
  };
}

function syncHistoryButtons() {
  const u = $('#undoBtn');
  const r = $('#redoBtn');
  if (u) u.disabled = state.undoStack.length === 0;
  if (r) r.disabled = state.redoStack.length === 0;
}

function clearHistory() {
  state.undoStack = [];
  state.redoStack = [];
  state.lastGestureKey = '';
  state.lastGesturePerf = 0;
  syncHistoryButtons();
}

function pushUndoSnapshot(label = '작업') {
  if (!state.project) return;
  state.lastGestureKey = '';
  state.undoStack.push(captureSnapshot(label));
  if (state.undoStack.length > MAX_HISTORY) state.undoStack.shift();
  state.redoStack = [];
  syncHistoryButtons();
}

function pushUndoGesture(gestureKey, label = '편집') {
  if (!state.project) return;
  const now = performance.now();
  if (state.lastGestureKey === gestureKey && now - state.lastGesturePerf < 900) {
    state.lastGesturePerf = now;
    return;
  }
  state.undoStack.push(captureSnapshot(label));
  if (state.undoStack.length > MAX_HISTORY) state.undoStack.shift();
  state.redoStack = [];
  state.lastGestureKey = gestureKey;
  state.lastGesturePerf = now;
  syncHistoryButtons();
}

function applySnapshot(snap) {
  pauseTimeline();
  state.clips = snap.clips.map((c) => ({ ...c }));
  state.cues = snap.cues.map((c) => ({ ...c }));
  state.selectedClipId = snap.selectedClipId && state.clips.some((c) => c.id === snap.selectedClipId)
    ? snap.selectedClipId
    : (state.clips[0]?.id || null);
  state.selectedCueId = snap.selectedCueId && state.cues.some((c) => c.id === snap.selectedCueId)
    ? snap.selectedCueId
    : (state.cues[0]?.id || null);
  if (state.project) {
    state.project.autoCropBackup = snap.autoCropBackup
      ? {
          clips: snap.autoCropBackup.clips.map((c) => ({ ...c })),
          cues: snap.autoCropBackup.cues.map((c) => ({ ...c })),
        }
      : null;
  }
  invalidateStandbyPrebuffer();
  const dur = totalTimelineDuration();
  setTimelineTime(Math.min(dur, snap.currentTime ?? state.currentTime), { syncScroll: true });
  renderAllEditorViews();
  refreshWaveformAsync();
  scheduleSave();
}

function performUndo() {
  if (!state.undoStack.length) {
    toast('실행 취소할 작업이 없습니다.');
    return;
  }
  const snap = state.undoStack.pop();
  state.redoStack.push(captureSnapshot(snap.label));
  state.lastGestureKey = '';
  applySnapshot(snap);
  syncHistoryButtons();
  toast(`실행 취소: ${snap.label}`);
}

function performRedo() {
  if (!state.redoStack.length) {
    toast('다시 실행할 작업이 없습니다.');
    return;
  }
  const snap = state.redoStack.pop();
  state.undoStack.push(captureSnapshot(snap.label));
  state.lastGestureKey = '';
  applySnapshot(snap);
  syncHistoryButtons();
  toast(`다시 실행: ${snap.label}`);
}

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

// ── UTILITIES ──
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add('hidden'), 2800);
}

function esc(s) {
  return String(s ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function fmt(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const m = Math.floor(s / 60);
  const r = (s % 60).toFixed(1).padStart(4, '0');
  return `${String(m).padStart(2, '0')}:${r}`;
}

function hexRgba(hex, alpha) {
  const h = String(hex || '#000000').replace('#', '');
  const r = parseInt(h.slice(0, 2), 16) || 0;
  const g = parseInt(h.slice(2, 4), 16) || 0;
  const b = parseInt(h.slice(4, 6), 16) || 0;
  return `rgba(${r},${g},${b},${alpha})`;
}

function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function safeFilename(title) {
  return String(title || 'velocut').replace(/[^0-9A-Za-z가-힣_-]+/g, '_').slice(0, 40) || 'velocut';
}

function setBusy(on, msg = '') {
  $('#busyBar').classList.toggle('hidden', !on);
  if (msg) $('#busyText').textContent = msg;
}

function selectedCue() {
  return state.cues.find((c) => c.id === state.selectedCueId) || null;
}

function selectedClip() {
  return state.clips.find((c) => c.id === state.selectedClipId) || state.clips[0] || null;
}

// ── MULTI-CLIP TIMELINE MATH ──
function getClipLayout() {
  let cursor = 0;
  const items = state.clips.map((clip, idx) => {
    const spd = Math.max(0.5, Math.min(10.0, Number(clip.speed) || 1));
    const srcStart = Math.max(0, Number(clip.srcStart) || 0);
    const srcEnd = Math.max(srcStart + 0.05, Number(clip.srcEnd) || srcStart + 1);
    const tlDur = (srcEnd - srcStart) / spd;
    const tlStart = cursor;
    const tlEnd = cursor + tlDur;
    cursor = tlEnd;
    return { clip, idx, spd, srcStart, srcEnd, tlStart, tlEnd, tlDur };
  });
  return { items, totalDur: Math.max(0.1, cursor) };
}

function totalTimelineDuration() {
  return getClipLayout().totalDur;
}

function locateTimelineTime(t) {
  const { items, totalDur } = getClipLayout();
  if (!items.length) return null;
  const clamped = Math.max(0, Math.min(totalDur, t));
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (clamped <= it.tlEnd + 0.0005 || i === items.length - 1) {
      const localTl = Math.max(0, Math.min(it.tlDur, clamped - it.tlStart));
      const srcTime = Math.min(it.srcEnd - 0.005, it.srcStart + localTl * it.spd);
      return { item: it, localTl, srcTime: Math.max(it.srcStart, srcTime) };
    }
  }
  return null;
}

// ── FONTS ──
function initFonts() {
  $('#dynamicFontStyles').textContent = FONTS.map(
    (f) => `@font-face { font-family: '${fontCssName(f.file)}'; src: url('./fonts/${f.file}'); font-display: swap; }`
  ).join('\n');
  renderFontStrip();
}

function renderFontStrip() {
  const cur = selectedCue()?.font || 'Pretendard-ExtraBold.otf';
  $('#fontStrip').innerHTML = FONTS.map((f) => `
    <button type="button" class="font-pill ${f.file === cur ? 'active' : ''}"
            data-font="${esc(f.file)}"
            style="font-family: '${fontCssName(f.file)}', var(--font)">
      ${esc(f.label)}
    </button>
  `).join('');
  $$('.font-pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      const c = selectedCue();
      if (!c || c.font === btn.dataset.font) return;
      pushUndoSnapshot('글꼴 변경');
      c.font = btn.dataset.font;
      renderFontStrip();
      renderLiveSubtitles();
      scheduleSave();
    });
  });
}

// ── AI ENGINE & SETTINGS UI ──
function syncEngineUi() {
  const hasKey = Boolean(state.groqKey);
  $('#aiDot').classList.toggle('on', hasKey || state.engine === 'local');
  $('#homeSoundOnlyToggle').checked = state.soundOnly;
  $('#settingsSoundOnlyToggle').checked = state.soundOnly;

  $$('#homeEnginePills .engine-btn, #settingsEnginePills .engine-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.engine === state.engine);
  });

  if (state.engine === 'groq') {
    if (hasKey) {
      $('#engineHintText').textContent = 'Groq 무료 키 연결됨 ✓ (1초 초고속 large-v3-turbo)';
      $('#quickKeyBtn').textContent = '키 변경';
    } else {
      $('#engineHintText').textContent = 'Groq 무료 키를 1회 입력하면 1초 만에 최고 정확도로 추출돼요.';
      $('#quickKeyBtn').textContent = '키 입력 →';
    }
  } else {
    const modelName = state.localModel.includes('small') ? 'whisper-small' : 'whisper-base';
    $('#engineHintText').textContent = `API 키 없이 내 기기(${modelName})에서 무료로 추출합니다.`;
    $('#quickKeyBtn').textContent = 'Groq 설정';
  }
}

function openSettingsModal() {
  $('#groqKeyInput').value = state.groqKey;
  $('#groqKeyInput').type = 'password';
  $('#toggleKeyVisBtn').textContent = '보기';
  $('#localModelSelect').value = state.localModel;
  $('#settingsSoundOnlyToggle').checked = state.soundOnly;
  syncEngineUi();
  $('#settingsModal').classList.remove('hidden');
}

function saveSettings() {
  state.groqKey = $('#groqKeyInput').value.trim();
  state.localModel = $('#localModelSelect').value;
  state.soundOnly = $('#settingsSoundOnlyToggle').checked;
  try {
    if (state.groqKey) localStorage.setItem(LS_GROQ_KEY, state.groqKey);
    else localStorage.removeItem(LS_GROQ_KEY);
    localStorage.setItem(LS_ENGINE, state.engine);
    localStorage.setItem(LS_LOCAL_MODEL, state.localModel);
    localStorage.setItem(LS_SOUND_ONLY, state.soundOnly ? '1' : '0');
  } catch { /* ignore */ }
  syncEngineUi();
  $('#settingsModal').classList.add('hidden');
  toast(state.engine === 'groq' && state.groqKey ? 'Groq 초고속 AI 설정이 저장되었습니다!' : 'AI 설정이 저장되었습니다.');
}

// ── SAVE PROJECT TO INDEXEDDB ──
function markEdited() {
  state.exportDirty = true;
  if (state.lastExportVideoUrl || state.lastExportSrtUrl) {
    clearExportOutputs();
  }
}

function scheduleSave() {
  if (!state.project) return;
  markEdited();
  const badge = $('#saveBadge');
  badge.textContent = '저장 중...';
  badge.classList.remove('saved');
  clearTimeout(state.saveTimer);
  state.saveTimer = setTimeout(() => saveNow(), 350);
}

async function saveNow(fromExport = false) {
  if (!state.project) return;
  if (!fromExport) markEdited();
  clearTimeout(state.saveTimer);
  state.project.media = Array.from(state.mediaMap.values());
  state.project.clips = state.clips;
  state.project.cues = state.cues;
  state.project.duration = totalTimelineDuration();
  state.project.updatedAt = Date.now();
  try {
    await dbPutProject(state.project);
    const badge = $('#saveBadge');
    badge.textContent = '기기 저장됨';
    badge.classList.add('saved');
  } catch (err) {
    toast(err.message || '로컬 저장 실패');
  }
}

// ── PROJECTS LIST ──
async function loadProjects() {
  state.projects = await dbGetAllMeta();
  renderProjectLists();
}

function renderProjectLists() {
  const html = state.projects.length
    ? state.projects.map((p) => `
        <div class="recent-card ${p.id === state.projectId ? 'active' : ''}" data-pid="${esc(p.id)}">
          <div>
            <strong>${esc(p.title)}</strong>
            <span>${fmt(p.duration)} · 영상 ${p.clipsCount}개 · 자막 ${p.cuesCount}줄</span>
          </div>
          <button type="button" class="chip-btn danger del-proj-btn" data-pid="${esc(p.id)}">삭제</button>
        </div>
      `).join('')
    : '<p class="empty-note">아직 프로젝트가 없습니다.</p>';

  $('#recentList').innerHTML = html;
  $('#drawerList').innerHTML = html;

  $$('.recent-card').forEach((card) => {
    card.addEventListener('click', (e) => {
      if (e.target.closest('.del-proj-btn')) return;
      $('#drawerModal').classList.add('hidden');
      openProject(card.dataset.pid);
    });
  });

  $$('.del-proj-btn').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const pid = btn.dataset.pid;
      await dbDeleteProject(pid);
      if (state.projectId === pid) {
        pauseTimeline();
        state.projectId = null;
        state.project = null;
        showHome();
      }
      await loadProjects();
      toast('삭제되었습니다.');
    });
  });
}

function showHome() {
  pauseTimeline();
  $('#homeScreen').classList.remove('hidden');
  $('#editorScreen').classList.add('hidden');
  $('#projectTitle').textContent = 'VeloCut';
  $('#saveBadge').textContent = '24시간 무료 · 로컬 저장';
  $('#saveBadge').classList.remove('saved');
  $('#openExportBtn').disabled = true;
  loadProjects();
}

function probeVideoBlob(blob) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob);
    const v = document.createElement('video');
    v.preload = 'metadata';
    v.muted = true;
    v.playsInline = true;
    const finish = () => {
      clearTimeout(timer);
      const width = v.videoWidth || 720;
      const height = v.videoHeight || 1280;
      const duration = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 6;
      URL.revokeObjectURL(url);
      resolve({ width, height, duration, isPortrait: height >= width });
    };
    const timer = setTimeout(finish, 4000);
    v.onloadedmetadata = finish;
    v.onerror = finish;
    v.src = url;
  });
}

// ── CAPCUT FILMSTRIP THUMBNAIL GENERATOR ──
async function generateThumbnailsForMedia(mediaItem) {
  if (!mediaItem?.blob || state.mediaThumbs.has(mediaItem.id)) return;
  state.mediaThumbs.set(mediaItem.id, []);
  const url = state.mediaUrls.get(mediaItem.id);
  if (!url) return;

  try {
    const v = document.createElement('video');
    v.src = url;
    v.muted = true;
    v.playsInline = true;
    v.preload = 'auto';
    await new Promise((res, rej) => {
      v.onloadeddata = res;
      v.onerror = rej;
      setTimeout(res, 2500);
    });
    const dur = Math.max(0.2, v.duration || mediaItem.duration || 3);
    const count = Math.min(6, Math.max(3, Math.ceil(dur / 2)));
    const cw = 64;
    const ch = 64;
    const canvas = document.createElement('canvas');
    canvas.width = cw;
    canvas.height = ch;
    const ctx = canvas.getContext('2d');
    const thumbs = [];

    for (let i = 0; i < count; i++) {
      const t = Math.min(dur - 0.05, (dur * (i + 0.5)) / count);
      await new Promise((res) => {
        const done = () => { v.removeEventListener('seeked', done); res(); };
        setTimeout(done, 450);
        v.addEventListener('seeked', done, { once: true });
        try { v.currentTime = Math.max(0, t); } catch { done(); }
      });
      const vw = v.videoWidth || cw;
      const vh = v.videoHeight || ch;
      const scale = Math.max(cw / vw, ch / vh);
      const dw = vw * scale;
      const dh = vh * scale;
      ctx.drawImage(v, (cw - dw) / 2, (ch - dh) / 2, dw, dh);
      thumbs.push(canvas.toDataURL('image/jpeg', 0.55));
    }
    v.removeAttribute('src');
    v.load();
    state.mediaThumbs.set(mediaItem.id, thumbs);
    renderTimeline();
  } catch {
    /* ignore thumbnail errors */
  }
}

// ── MIGRATE & OPEN PROJECT ──
function normalizeProject(proj) {
  if (!Array.isArray(proj.media) || !proj.media.length) {
    if (proj.videoBlob) {
      const mId = 'm_' + uid();
      proj.media = [{
        id: mId,
        name: proj.title || '내 영상',
        blob: proj.videoBlob,
        width: proj.width || 720,
        height: proj.height || 1280,
        duration: proj.duration || 6,
      }];
      proj.clips = [{
        id: 'c_' + uid(),
        mediaId: mId,
        name: proj.title || '내 영상',
        srcStart: 0,
        srcEnd: proj.duration || 6,
        speed: 1.0,
      }];
      delete proj.videoBlob;
    } else {
      proj.media = [];
      proj.clips = [];
    }
  }
  if (!Array.isArray(proj.clips) || !proj.clips.length) {
    proj.clips = proj.media.map((m) => ({
      id: 'c_' + uid(),
      mediaId: m.id,
      name: m.name,
      srcStart: 0,
      srcEnd: m.duration || 6,
      speed: 1.0,
    }));
  }
  if (!Array.isArray(proj.cues)) proj.cues = [];
  return proj;
}

function revokeAllMediaUrls() {
  resetVideoSlots();
  for (const u of state.mediaUrls.values()) URL.revokeObjectURL(u);
  state.mediaUrls.clear();
  state.mediaThumbs.clear();
  state.loadedMediaId = null;
}

async function openProject(pid) {
  const raw = await dbGetProject(pid);
  if (!raw) {
    toast('프로젝트를 찾을 수 없습니다.');
    return;
  }
  const proj = normalizeProject(raw);
  if (!proj.media.length || !proj.clips.length) {
    toast('프로젝트 영상 데이터를 찾을 수 없습니다.');
    return;
  }

  pauseTimeline();
  revokeAllMediaUrls();
  clearExportOutputs();
  clearHistory();
  setVideoFrameSelected(false);

  state.projectId = proj.id;
  state.project = proj;
  state.mediaMap = new Map(proj.media.map((m) => [m.id, m]));
  proj.media.forEach((m) => {
    if (m.blob) state.mediaUrls.set(m.id, URL.createObjectURL(m.blob));
  });
  state.clips = proj.clips;
  state.cues = proj.cues;
  state.selectedClipId = state.clips[0]?.id || null;
  state.selectedCueId = state.cues[0]?.id || null;
  state.soundInfo = null;

  $('#homeScreen').classList.add('hidden');
  $('#editorScreen').classList.remove('hidden');
  $('#projectTitle').textContent = proj.title;
  $('#saveBadge').textContent = '기기 저장됨';
  $('#saveBadge').classList.add('saved');
  $('#openExportBtn').disabled = false;

  const startT = state.cues.length > 0 ? Math.min(totalTimelineDuration(), state.cues[0].start + 0.05) : 0;
  setTimelineTime(startT, { syncScroll: true });

  renderAllEditorViews();
  requestAnimationFrame(() => {
    fitOverlayStage();
    renderLiveSubtitles();
    syncScrollToPlayhead();
  });

  // Extract thumbnails & audio waveform asynchronously in background
  proj.media.forEach((m) => generateThumbnailsForMedia(m));
  refreshWaveformAsync();
  loadProjects();
}

function renderAllEditorViews() {
  renderTimeline();
  renderClipList();
  renderSpeedPanel();
  renderOrderList();
  syncInspector();
  renderCropPreview();
  renderLiveSubtitles(true);
  updateTimeDisplay();
  const loc = locateTimelineTime(state.currentTime);
  if (loc) {
    updateStageSpeedPill(loc.item.spd);
    applyVideoFrameTransform(loc.item.clip);
  }
}

// ── CAPCUT VIDEO FRAME ZOOM & PAN (INSIDE FRAME BORDER) ──
function getActiveClipAtPlayhead() {
  const loc = locateTimelineTime(state.currentTime);
  return loc?.item?.clip || selectedClip();
}

function setVideoFrameSelected(on) {
  state.videoFrameSelected = Boolean(on);
  $('#videoSelectBox')?.classList.toggle('hidden', !state.videoFrameSelected);
  const btn = $('#toggleFrameSelectBtn');
  if (btn) {
    btn.classList.toggle('active', state.videoFrameSelected);
    btn.textContent = state.videoFrameSelected ? '테두리 선택 해제' : '프레임 테두리 선택';
  }
  if (state.videoFrameSelected) {
    const clip = getActiveClipAtPlayhead();
    if (clip) {
      state.selectedClipId = clip.id;
      applyVideoFrameTransform(clip);
    }
  }
}

function setSlotTransform(vEl, clip) {
  if (!vEl) return;
  const s = Math.max(0.5, Math.min(4.0, Number(clip?.scale) || 1));
  const px = Number(clip?.panX) || 0;
  const py = Number(clip?.panY) || 0;
  vEl.style.transform = `translate(${(px * 100).toFixed(2)}%, ${(py * 100).toFixed(2)}%) scale(${s.toFixed(4)})`;
}

function applyVideoFrameTransform(clip) {
  const s = Math.max(0.5, Math.min(4.0, Number(clip?.scale) || 1));
  setSlotTransform(activeVid(), clip);
  const pctText = `${Math.round(s * 100)}%`;
  const hudVal = $('#hudZoomVal');
  if (hudVal) hudVal.textContent = pctText;
  const editVal = $('#clipZoomVal');
  if (editVal) editVal.textContent = pctText;
  const slider = $('#clipZoomSlider');
  if (slider) slider.value = s.toFixed(2);
}

function setClipTransform(clip, { scale, panX, panY }) {
  if (!clip) return;
  pushUndoGesture('zoom_' + clip.id, '화면 확대/이동');
  const s = Number(Math.max(0.5, Math.min(4.0, Number(scale ?? clip.scale ?? 1))).toFixed(3));
  const maxPan = Math.max(0.45, (s - 1) * 0.55 + 0.35);
  const px = Number(Math.max(-maxPan, Math.min(maxPan, Number(panX ?? clip.panX ?? 0))).toFixed(4));
  const py = Number(Math.max(-maxPan, Math.min(maxPan, Number(panY ?? clip.panY ?? 0))).toFixed(4));
  clip.scale = s;
  clip.panX = px;
  clip.panY = py;
  applyVideoFrameTransform(clip);
  scheduleSave();
}

// ── WAVEFORM VISUALIZATION ──
let _waveJobSeq = 0;
async function refreshWaveformAsync() {
  const seq = ++_waveJobSeq;
  if (!state.clips.length) return;
  try {
    const res = await extractTimelineAudio16k(state.clips, state.mediaMap, () => {});
    if (seq !== _waveJobSeq) return;
    state.soundInfo = res.soundInfo;
    drawWaveformCanvas();
  } catch {
    /* ignore */
  }
}

function drawWaveformCanvas() {
  const canvas = $('#waveformCanvas');
  if (!canvas) return;
  const dur = totalTimelineDuration();
  const widthPx = Math.max(200, Math.ceil(dur * state.pxPerSec));
  canvas.width = widthPx;
  canvas.style.width = `${widthPx}px`;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, widthPx, canvas.height);

  const info = state.soundInfo;
  if (!info || !info.peaks || !info.peaks.length) return;

  const h = canvas.height;
  const peaks = info.peaks;
  const barsPerSec = info.barsPerSec || 20;
  const stepPx = state.pxPerSec / barsPerSec;

  ctx.fillStyle = 'rgba(0, 212, 229, 0.55)';
  for (let i = 0; i < peaks.length; i++) {
    const x = i * stepPx;
    if (x > widthPx) break;
    const p = peaks[i];
    const barH = Math.max(1, Math.round(p * (h - 2)));
    const y = Math.floor((h - barH) / 2);
    ctx.fillRect(x, y, Math.max(1, stepPx * 0.65), barH);
  }
}

// ── DUAL-BUFFER ZERO-STUTTER MULTI-CLIP PREVIEW PLAYER (0.5x ~ 10.0x) ──
function ensureSlotMedia(slotIdx, mediaId) {
  const v = vidSlots[slotIdx];
  const meta = slotInfo[slotIdx];
  if (meta.mediaId === mediaId && v.src) return false;
  const url = state.mediaUrls.get(mediaId);
  if (!url) return false;
  meta.mediaId = mediaId;
  meta.preClipId = null;
  meta.preReady = false;
  v.src = url;
  v.load();
  if (slotIdx === activeSlotIdx) state.loadedMediaId = mediaId;
  return true;
}

function clipsAreContiguous(prevItem, nextItem) {
  if (!prevItem || !nextItem) return false;
  return (
    prevItem.clip.mediaId === nextItem.clip.mediaId &&
    Math.abs(prevItem.srcEnd - nextItem.srcStart) < 0.08 &&
    Math.abs(prevItem.spd - nextItem.spd) < 0.04
  );
}

// Pre-decode & pre-seek the upcoming cut clip on the hidden standby <video> for 0ms cut swap!
function prebufferNextClip(startIdx) {
  const { items } = getClipLayout();
  let targetIdx = startIdx;
  while (targetIdx < items.length && targetIdx > 0 && clipsAreContiguous(items[targetIdx - 1], items[targetIdx])) {
    targetIdx++;
  }
  const nextItem = items[targetIdx];
  const sIdx = standbySlotIdx();
  const sVid = vidSlots[sIdx];
  const sMeta = slotInfo[sIdx];
  if (!nextItem || sMeta.unlocking) return;

  setSlotTransform(sVid, nextItem.clip);
  if (
    sMeta.preClipId === nextItem.clip.id &&
    sMeta.mediaId === nextItem.clip.mediaId &&
    Math.abs(sMeta.preSrcStart - nextItem.srcStart) < 0.03 &&
    sMeta.preReady &&
    sVid.readyState >= 2
  ) {
    return;
  }

  try { sVid.pause(); } catch { /* ignore */ }
  const switched = ensureSlotMedia(sIdx, nextItem.clip.mediaId);
  sMeta.preClipId = nextItem.clip.id;
  sMeta.preSrcStart = nextItem.srcStart;
  sMeta.preReady = false;

  const parkAtStart = () => {
    // Abort if this slot became active or target changed meanwhile
    if (sIdx === activeSlotIdx || sMeta.preClipId !== nextItem.clip.id) return;
    sVid.muted = nextItem.spd > 4.0;
    sVid.preservesPitch = true;
    try { sVid.playbackRate = nextItem.spd; } catch { /* ignore */ }
    setSlotTransform(sVid, nextItem.clip);

    const markReady = () => {
      if (sIdx !== activeSlotIdx && sMeta.preClipId === nextItem.clip.id) {
        sMeta.preReady = true;
      }
    };

    if (Math.abs((sVid.currentTime || 0) - nextItem.srcStart) <= 0.04 && sVid.readyState >= 2) {
      markReady();
    } else {
      sVid.addEventListener('seeked', markReady, { once: true });
      try { sVid.currentTime = nextItem.srcStart; } catch { markReady(); }
      setTimeout(() => {
        if (sIdx !== activeSlotIdx && sMeta.preClipId === nextItem.clip.id && sVid.readyState >= 2 && !sVid.seeking) {
          markReady();
        }
      }, 280);
    }
  };

  if (switched || sVid.readyState < 1) {
    sVid.addEventListener('loadedmetadata', parkAtStart, { once: true });
  } else {
    parkAtStart();
  }
}

// Unlock standby <video> inside user's Play tap so later clip swaps play with audio on mobile!
function unlockStandbyInsideGesture(curItemIdx) {
  const sIdx = standbySlotIdx();
  const sVid = vidSlots[sIdx];
  const sMeta = slotInfo[sIdx];
  if (sMeta.unlocked || sMeta.unlocking) {
    prebufferNextClip(curItemIdx + 1);
    return;
  }
  const { items } = getClipLayout();
  const seedItem = items[curItemIdx + 1] || items[curItemIdx];
  if (!seedItem) return;

  ensureSlotMedia(sIdx, seedItem.clip.mediaId);
  sMeta.unlocking = true;
  sVid.muted = true;
  const finishUnlock = () => {
    try { sVid.pause(); } catch { /* ignore */ }
    sMeta.unlocked = true;
    sMeta.unlocking = false;
    sMeta.preClipId = null;
    sMeta.preReady = false;
    prebufferNextClip(curItemIdx + 1);
  };
  try {
    const p = sVid.play();
    if (p && typeof p.then === 'function') {
      p.then(finishUnlock).catch(() => {
        sMeta.unlocking = false;
        prebufferNextClip(curItemIdx + 1);
      });
    } else {
      finishUnlock();
    }
  } catch {
    sMeta.unlocking = false;
    prebufferNextClip(curItemIdx + 1);
  }
}

function updateStageSpeedPill(spd) {
  const pill = $('#stageSpeedPill');
  if (Math.abs(spd - 1.0) > 0.04) {
    pill.textContent = `${spd.toFixed(1)}x`;
    pill.classList.remove('hidden');
  } else {
    pill.classList.add('hidden');
  }
}

function updateTimeDisplay() {
  const dur = totalTimelineDuration();
  $('#timeDisplay').innerHTML = `<b>${fmt(state.currentTime)}</b> / ${fmt(dur)}`;
}

function syncScrollToPlayhead() {
  const sc = $('#timelineScroll');
  if (!sc || state.userScrubbing) return;
  sc.scrollLeft = Math.max(0, state.currentTime * state.pxPerSec);
}

function setTimelineTime(t, { syncScroll = true } = {}) {
  const dur = totalTimelineDuration();
  state.currentTime = Math.max(0, Math.min(dur, Number(t) || 0));
  const loc = locateTimelineTime(state.currentTime);
  if (loc) {
    const v = activeVid();
    const switched = ensureSlotMedia(activeSlotIdx, loc.item.clip.mediaId);
    updateStageSpeedPill(loc.item.spd);
    applyVideoFrameTransform(loc.item.clip);
    const applySeek = () => {
      try {
        if (Math.abs((v.currentTime || 0) - loc.srcTime) > 0.025) {
          v.currentTime = loc.srcTime;
        }
      } catch { /* ignore */ }
    };
    if (switched) {
      v.addEventListener('loadedmetadata', () => {
        fitOverlayStage();
        applySeek();
      }, { once: true });
    } else if (v.readyState >= 1) {
      applySeek();
    }
    prebufferNextClip(loc.item.idx + 1);
  }
  updateTimeDisplay();
  if (syncScroll) syncScrollToPlayhead();
  renderLiveSubtitles(true);
}

function playElementGuarded(vEl, tok) {
  const p = vEl.play();
  if (p && typeof p.then === 'function') {
    p.then(() => {
      if (!state.isPlaying || tok !== state.playToken || vEl !== activeVid()) {
        try { vEl.pause(); } catch { /* ignore */ }
      }
    }).catch(() => {
      if (!state.isPlaying || tok !== state.playToken || vEl !== activeVid()) return;
      vEl.muted = true;
      const p2 = vEl.play();
      if (p2 && typeof p2.then === 'function') {
        p2.then(() => {
          if (!state.isPlaying || tok !== state.playToken || vEl !== activeVid()) {
            try { vEl.pause(); } catch { /* ignore */ }
          }
        }).catch(() => {
          if (tok === state.playToken) state.nativeRateOk = false;
        });
      }
    });
  }
}

// Instant 0ms ping-pong swap onto the already-decoded standby <video>!
function swapToStandbyForClip(nextItem) {
  const oldIdx = activeSlotIdx;
  const newIdx = standbySlotIdx();
  activeSlotIdx = newIdx;

  const newV = vidSlots[newIdx];
  const oldV = vidSlots[oldIdx];
  const tok = ++state.playToken;

  state.nativePlayClipId = nextItem.clip.id;
  state.nativeRateOk = true;
  state.clipSeeking = false;
  state.seekTargetSrc = nextItem.srcStart;
  state.seekStartedPerf = performance.now();
  state.loadedMediaId = slotInfo[newIdx].mediaId;

  newV.muted = nextItem.spd > 4.0;
  newV.preservesPitch = true;
  try {
    newV.playbackRate = nextItem.spd;
  } catch {
    state.nativeRateOk = false;
  }
  applyVideoFrameTransform(nextItem.clip);
  updateStageSpeedPill(nextItem.spd);

  // Flip GPU layer visibility atomically + start playing pre-buffered frame immediately!
  newV.classList.add('active');
  oldV.classList.remove('active');
  if (state.nativeRateOk) {
    playElementGuarded(newV, tok);
  }
  try { oldV.pause(); } catch { /* ignore */ }

  // Immediately pre-buffer the clip AFTER nextItem onto the now-standby oldV!
  slotInfo[oldIdx].preClipId = null;
  slotInfo[oldIdx].preReady = false;
  prebufferNextClip(nextItem.idx + 1);
}

function startClipNativePlay(loc) {
  const { item, srcTime } = loc;
  const v = activeVid();
  const tok = ++state.playToken;
  state.nativePlayClipId = item.clip.id;
  state.nativeRateOk = true;
  state.seekTargetSrc = srcTime;
  state.seekStartedPerf = performance.now();
  updateStageSpeedPill(item.spd);
  applyVideoFrameTransform(item.clip);

  const sameMedia = activeSlotMeta().mediaId === item.clip.mediaId && Boolean(v.src);
  const canContinueSeamlessly =
    sameMedia &&
    !v.paused &&
    !v.ended &&
    v.readyState >= 2 &&
    Math.abs((v.currentTime || 0) - srcTime) < 0.16;

  v.muted = item.spd > 4.0;
  v.preservesPitch = true;
  try {
    v.playbackRate = item.spd;
  } catch {
    state.nativeRateOk = false;
  }

  if (canContinueSeamlessly && state.nativeRateOk) {
    state.clipSeeking = false;
    prebufferNextClip(item.idx + 1);
    return;
  }

  const switched = ensureSlotMedia(activeSlotIdx, item.clip.mediaId);
  state.clipSeeking = true;

  const launch = () => {
    if (!state.isPlaying || tok !== state.playToken || v !== activeVid()) return;
    v.muted = item.spd > 4.0;
    v.preservesPitch = true;
    try {
      v.playbackRate = item.spd;
    } catch {
      state.nativeRateOk = false;
    }

    const needSeek = v.ended || Math.abs((v.currentTime || 0) - srcTime) > 0.04;
    if (needSeek) {
      state.seekStartedPerf = performance.now();
      try { v.currentTime = srcTime; } catch { /* ignore */ }
    }

    const finishSeek = () => {
      if (tok === state.playToken) {
        state.clipSeeking = false;
        state.lastTickPerf = performance.now();
      }
    };

    if (needSeek) {
      v.addEventListener('seeked', finishSeek, { once: true });
      setTimeout(() => {
        if (tok === state.playToken && state.clipSeeking && !v.seeking && Math.abs((v.currentTime || 0) - srcTime) < 0.35) {
          finishSeek();
        }
      }, 120);
      setTimeout(finishSeek, 900);
    } else {
      finishSeek();
    }

    if (state.nativeRateOk) playElementGuarded(v, tok);
    prebufferNextClip(item.idx + 1);
  };

  if (switched || v.readyState < 1) {
    v.addEventListener('loadedmetadata', launch, { once: true });
    setTimeout(() => {
      if (state.isPlaying && tok === state.playToken && state.clipSeeking && v.readyState >= 1) {
        launch();
      }
    }, 600);
  } else {
    launch();
  }
}

// Hard safety guard on BOTH video slots: neither can ever play out-of-turn!
vidSlots.forEach((vEl, idx) => {
  vEl.addEventListener('playing', () => {
    if (slotInfo[idx].unlocking) return;
    if (!state.isPlaying || idx !== activeSlotIdx) {
      try { vEl.pause(); } catch { /* ignore */ }
    }
  });
});

function playTimeline() {
  if (!state.clips.length) return;
  if (state.videoFrameSelected) setVideoFrameSelected(false);
  const dur = totalTimelineDuration();
  if (state.currentTime >= dur - 0.05) {
    state.currentTime = 0;
    syncScrollToPlayhead();
  }
  state.userScrubbing = false;
  state.isPlaying = true;
  $('#playPauseBtn').textContent = '⏸';
  state.lastTickPerf = performance.now();

  const loc = locateTimelineTime(state.currentTime);
  if (loc) {
    startClipNativePlay(loc);
    unlockStandbyInsideGesture(loc.item.idx);
  }

  cancelAnimationFrame(state.rafId);
  state.rafId = requestAnimationFrame(playbackTick);
}

function pauseTimeline() {
  state.isPlaying = false;
  state.playToken++;
  state.clipSeeking = false;
  state.nativePlayClipId = null;
  cancelAnimationFrame(state.rafId);
  vidSlots.forEach((vEl) => {
    try { vEl.pause(); } catch { /* ignore */ }
  });
  $('#playPauseBtn').textContent = '▶';
}

function playbackTick(now) {
  if (!state.isPlaying) return;
  const dt = Math.min(0.1, Math.max(0, (now - state.lastTickPerf) / 1000));
  state.lastTickPerf = now;

  const { items, totalDur } = getClipLayout();
  const loc = locateTimelineTime(state.currentTime);
  if (!loc) {
    pauseTimeline();
    return;
  }
  const { item } = loc;
  const v = activeVid();

  if (state.nativePlayClipId !== item.clip.id) {
    startClipNativePlay(loc);
    state.rafId = requestAnimationFrame(playbackTick);
    return;
  }

  // Wait cleanly while video decoder completes seek/load (never read stale pre-seek currentTime!)
  if (state.clipSeeking || v.seeking || v.readyState < 2) {
    if (
      state.clipSeeking &&
      !v.seeking &&
      v.readyState >= 2 &&
      Math.abs((v.currentTime || 0) - (state.seekTargetSrc ?? item.srcStart)) < 0.35
    ) {
      state.clipSeeking = false;
    } else {
      state.rafId = requestAnimationFrame(playbackTick);
      return;
    }
  }

  // Extra guard: ignore stale pre-seek end timestamp right after restarting from 0
  if (
    now - (state.seekStartedPerf || 0) < 600 &&
    state.currentTime < item.tlEnd - 0.4 &&
    (v.ended || (v.currentTime || 0) >= item.srcEnd - 0.1)
  ) {
    state.rafId = requestAnimationFrame(playbackTick);
    return;
  }

  if (state.nativeRateOk) {
    if (v.ended || (v.currentTime || 0) >= item.srcEnd - 0.02) {
      state.currentTime = item.tlEnd;
    } else if (!v.paused) {
      const mapped = item.tlStart + ((v.currentTime || item.srcStart) - item.srcStart) / item.spd;
      if (Number.isFinite(mapped)) {
        state.currentTime = Math.max(item.tlStart, Math.min(item.tlEnd, mapped));
      }
    } else if (now - (state.seekStartedPerf || 0) > 180) {
      state.seekStartedPerf = now;
      playElementGuarded(v, state.playToken);
    }
  } else {
    state.currentTime += dt;
    const nextLoc = locateTimelineTime(state.currentTime);
    if (nextLoc && !v.seeking && now - state.lastFallbackSeekPerf >= 80) {
      state.lastFallbackSeekPerf = now;
      try { v.currentTime = nextLoc.srcTime; } catch { /* ignore */ }
    }
  }

  if (state.currentTime >= totalDur - 0.02) {
    state.currentTime = totalDur;
    updateTimeDisplay();
    syncScrollToPlayhead();
    renderLiveSubtitles(false);
    pauseTimeline();
    return;
  }

  // Advance seamlessly to next clip when crossing clip boundary (0ms ping-pong swap!)
  if (state.currentTime >= item.tlEnd - 0.025) {
    const nextItem = items[item.idx + 1];
    if (nextItem) {
      state.currentTime = nextItem.tlStart + 0.005;
      const sMeta = standbySlotMeta();
      const sVid = standbyVid();
      if (clipsAreContiguous(item, nextItem) && state.nativeRateOk && !v.paused && !v.ended) {
        // Same media continuing cleanly — zero swap, zero seek!
        state.nativePlayClipId = nextItem.clip.id;
        applyVideoFrameTransform(nextItem.clip);
        updateStageSpeedPill(nextItem.spd);
        prebufferNextClip(nextItem.idx + 1);
      } else if (
        sMeta.preClipId === nextItem.clip.id &&
        sMeta.mediaId === nextItem.clip.mediaId &&
        sVid.readyState >= 2 &&
        !sVid.seeking &&
        Math.abs((sVid.currentTime || 0) - nextItem.srcStart) < 0.18
      ) {
        // Pre-buffered standby video is hot and ready — instant 0ms GPU swap!
        swapToStandbyForClip(nextItem);
      } else {
        startClipNativePlay({ item: nextItem, localTl: 0.005, srcTime: nextItem.srcStart });
      }
    } else {
      pauseTimeline();
      return;
    }
  }

  updateTimeDisplay();
  syncScrollToPlayhead();
  renderLiveSubtitles(false);
  state.rafId = requestAnimationFrame(playbackTick);
}

// ── TRANSCRIPTION (MULTI-CLIP + SOUND-ACTIVE-ONLY) ──
async function runTranscription(proj, hintPrompt = '') {
  let useGroq = state.engine === 'groq';
  if (useGroq && !state.groqKey) {
    useGroq = false;
    toast('Groq 키가 없어 기기 내 무료 AI로 자동 인식합니다.');
  }

  setBusy(true, '타임라인 영상에서 음성 추출 중...');
  try {
    const { pcmFloat, wavBlob, duration, soundInfo, hasAudio } = await extractTimelineAudio16k(
      state.clips,
      state.mediaMap,
      (m) => setBusy(true, m)
    );
    state.soundInfo = soundInfo;
    drawWaveformCanvas();

    if (!hasAudio) {
      setBusy(false);
      toast('영상에 음성 트랙이 없습니다. "+ 자막" 버튼으로 직접 추가해 보세요.');
      return;
    }

    const dur = totalTimelineDuration() || duration;
    let cues = [];
    if (useGroq) {
      cues = await transcribeWithGroq(
        wavBlob,
        { apiKey: state.groqKey, prompt: hintPrompt, duration: dur, isPortrait: proj.isPortrait, soundInfo, soundOnly: state.soundOnly },
        (m) => setBusy(true, m)
      );
    } else {
      cues = await transcribeOnDevice(
        pcmFloat,
        { modelId: state.localModel, duration: dur, isPortrait: proj.isPortrait, soundInfo, soundOnly: state.soundOnly },
        (m) => setBusy(true, m)
      );
    }

    setBusy(false);

    if (state.projectId !== proj.id) {
      proj.cues = cues;
      proj.updatedAt = Date.now();
      await dbPutProject(proj);
      await loadProjects();
      return;
    }

    if (state.cues.length) pushUndoSnapshot('AI 자막 추출');
    state.cues = cues;
    state.selectedCueId = cues[0]?.id || null;
    await saveNow();
    renderAllEditorViews();
    if (cues.length > 0) {
      setTimelineTime(cues[0].start + 0.05, { syncScroll: true });
    }
    await loadProjects();
    toast(
      cues.length
        ? `AI 자막 ${cues.length}줄 생성 완료!${state.soundOnly ? ' (소리 구간 정밀 맞춤)' : ''}`
        : '인식된 음성이 없습니다. "+ 자막"으로 직접 추가해 보세요.'
    );
  } catch (err) {
    setBusy(false);
    toast(err.message || 'AI 자막 인식 중 오류가 발생했습니다.');
  }
}

// ── EXACT VIDEO DISPLAY RECT (1:1 WYSIWYG PARITY) ──
function fitOverlayStage() {
  const vp = $('#videoViewport');
  const stage = $('#overlayStage');
  const vr = vp.getBoundingClientRect();
  if (!vr.width || !vr.height) return;

  const v = activeVid();
  const vw = state.project?.width || v.videoWidth || 720;
  const vh = state.project?.height || v.videoHeight || 1280;
  const scale = Math.min(vr.width / vw, vr.height / vh);
  const dw = vw * scale;
  const dh = vh * scale;
  const left = (vr.width - dw) / 2;
  const top = (vr.height - dh) / 2;

  stage.style.left = `${left}px`;
  stage.style.top = `${top}px`;
  stage.style.width = `${dw}px`;
  stage.style.height = `${dh}px`;
  renderLiveSubtitles();
}

// ── LIVE SUBTITLES + DIRECT TOUCH DRAG ON VIDEO ──
function renderLiveSubtitles(force = true) {
  const layer = $('#liveSubLayer');
  const stage = $('#overlayStage');
  const sr = stage.getBoundingClientRect();
  if (!sr.width || !sr.height) return;

  const now = state.currentTime || 0;
  const ref = Math.min(sr.width, sr.height);

  const active = state.cues
    .filter((c) => now >= c.start - 0.015 && now <= c.end + 0.015 && String(c.text || '').trim())
    .sort((a, b) => (a.z ?? 0) - (b.z ?? 0));

  const key = active.map((c) => `${c.id}:${c.id === state.selectedCueId ? 1 : 0}`).join('|') + `@${Math.round(ref)}`;
  if (!force && key === state.lastLiveSubKey) return;
  state.lastLiveSubKey = key;

  layer.innerHTML = '';
  for (const c of active) {
    const el = document.createElement('div');
    el.className = 'canvas-sub' + (c.id === state.selectedCueId ? ' selected' : '');
    el.dataset.id = c.id;
    el.textContent = c.text;

    const px = Math.max(10, Number(c.size || 58) * (ref / 1080));
    const swRatio = Number(c.stroke_width ?? 0.08);
    const sw = swRatio > 0.001 ? Math.max(1.5, px * swRatio * 2.0) : 0;

    el.style.left = `${(c.x ?? 0.5) * 100}%`;
    el.style.top = `${(c.y ?? 0.73) * 100}%`;
    el.style.fontFamily = `'${fontCssName(c.font)}', var(--font)`;
    el.style.fontSize = `${px.toFixed(1)}px`;
    el.style.color = c.color || '#FFFFFF';
    el.style.webkitTextStroke = sw > 0 ? `${sw.toFixed(1)}px ${c.stroke_color || '#000000'}` : '0px transparent';

    if (c.bg_enabled) {
      el.style.backgroundColor = hexRgba(c.bg_color, c.bg_alpha ?? 0.55);
      el.style.padding = `${(px * 0.26).toFixed(0)}px ${(px * 0.44).toFixed(0)}px`;
      el.style.borderRadius = `${(px * 0.28).toFixed(0)}px`;
    }

    attachCanvasDrag(el, c);
    layer.appendChild(el);
  }
}

function attachCanvasDrag(el, cue) {
  el.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    e.stopPropagation();
    pauseTimeline();
    if (state.videoFrameSelected) setVideoFrameSelected(false);
    switchTool('sub');
    state.selectedCueId = cue.id;
    $$('#liveSubLayer .canvas-sub').forEach((n) => n.classList.toggle('selected', n === el));
    syncInspector();

    const stageRect = $('#overlayStage').getBoundingClientRect();
    const startX = e.clientX;
    const startY = e.clientY;
    const origX = cue.x ?? 0.5;
    const origY = cue.y ?? 0.73;
    let pushedUndo = false;

    const onMove = (ev) => {
      if (!pushedUndo && Math.hypot(ev.clientX - startX, ev.clientY - startY) > 2) {
        pushUndoSnapshot('자막 위치 이동');
        pushedUndo = true;
      }
      let nx = origX + (ev.clientX - startX) / stageRect.width;
      let ny = origY + (ev.clientY - startY) / stageRect.height;
      nx = Math.max(0.08, Math.min(0.92, nx));
      ny = Math.max(0.08, Math.min(0.92, ny));

      const snapX = Math.abs(nx - 0.5) < 0.025;
      const snapY = Math.abs(ny - 0.5) < 0.025;
      if (snapX) nx = 0.5;
      if (snapY) ny = 0.5;
      $('#snapLineV').classList.toggle('hidden', !snapX);
      $('#snapLineH').classList.toggle('hidden', !snapY);

      cue.x = Number(nx.toFixed(4));
      cue.y = Number(ny.toFixed(4));
      el.style.left = `${cue.x * 100}%`;
      el.style.top = `${cue.y * 100}%`;
      syncPosSliders();
    };

    const onUp = () => {
      $('#snapLineV').classList.add('hidden');
      $('#snapLineH').classList.add('hidden');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      renderTimeline();
      renderOrderList();
      scheduleSave();
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  });
}

// ── CAPCUT MULTI-TRACK TIMELINE RENDER ──
function renderTimeline() {
  const { items, totalDur } = getClipLayout();
  const sc = $('#timelineScroll');
  const half = Math.max(120, Math.floor((sc?.clientWidth || window.innerWidth) / 2));
  const inner = $('#timelineInner');
  if (inner) {
    inner.style.paddingLeft = `${half}px`;
    inner.style.paddingRight = `${half}px`;
  }
  const contentW = Math.max(240, Math.ceil(totalDur * state.pxPerSec) + 56);
  $('#timelineContent').style.width = `${contentW}px`;

  // 1. Time ruler
  const step = state.pxPerSec >= 60 ? 1 : 2;
  let ticksHtml = '';
  for (let t = 0; t <= Math.ceil(totalDur); t += step) {
    ticksHtml += `<div class="ruler-tick" style="left:${t * state.pxPerSec}px">${fmt(t).slice(0, 5)}</div>`;
  }
  $('#timeRuler').innerHTML = ticksHtml;

  // 2. Video filmstrip track + CapCut "+" append button
  const clipTrack = $('#clipTrack');
  clipTrack.innerHTML = '';
  items.forEach((it) => {
    const left = it.tlStart * state.pxPerSec;
    const width = Math.max(26, it.tlDur * state.pxPerSec);
    const el = document.createElement('div');
    el.className = 'tl-clip' + (it.clip.id === state.selectedClipId ? ' selected' : '');
    el.style.left = `${left}px`;
    el.style.width = `${width}px`;

    const thumbs = state.mediaThumbs.get(it.clip.mediaId) || [];
    const thumbsHtml = thumbs.length
      ? `<div class="clip-thumbs">${thumbs.map((src) => `<img src="${src}" alt="">`).join('')}</div>`
      : '';
    const spdBadge = Math.abs(it.spd - 1.0) > 0.04 ? `<span class="clip-spd">${it.spd.toFixed(1)}x</span>` : '';

    el.innerHTML = `
      ${thumbsHtml}
      <span class="tl-clip-handle left" data-edge="left">‹</span>
      <div class="clip-overlay-info">
        <span class="clip-tag">#${it.idx + 1} ${esc(it.clip.name || '클립')}</span>
        ${spdBadge}
      </div>
      <span class="tl-clip-handle right" data-edge="right">›</span>
    `;
    attachClipInteract(el, it);
    clipTrack.appendChild(el);
  });

  // CapCut white "+" button right after the last clip
  const addBtn = document.createElement('button');
  addBtn.type = 'button';
  addBtn.id = 'addClipTimelineBtn';
  addBtn.className = 'tl-add-video';
  addBtn.title = '영상 추가해서 합치기';
  addBtn.textContent = '+';
  addBtn.style.left = `${totalDur * state.pxPerSec + 8}px`;
  addBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    $('#appendVideoInput').click();
  });
  clipTrack.appendChild(addBtn);

  // 3. Waveform canvas
  drawWaveformCanvas();

  // 4. Subtitle track
  const cueTrack = $('#cueTrack');
  cueTrack.innerHTML = '';
  state.cues.forEach((c, idx) => {
    const left = c.start * state.pxPerSec;
    const width = Math.max(26, (c.end - c.start) * state.pxPerSec);
    const blk = document.createElement('div');
    blk.className = 'tl-block' + (c.id === state.selectedCueId ? ' selected' : '');
    blk.style.left = `${left}px`;
    blk.style.width = `${width}px`;
    blk.innerHTML = `
      <span class="tl-handle left" data-edge="left">‹</span>
      <span class="tl-block-label">#${idx + 1} ${esc(c.text || '(빈 자막)')}</span>
      <span class="tl-handle right" data-edge="right">›</span>
    `;
    attachCueBlockInteract(blk, c);
    cueTrack.appendChild(blk);
  });
}

function updateClipTrackGeometryLive() {
  const { items, totalDur } = getClipLayout();
  const contentW = Math.max(240, Math.ceil(totalDur * state.pxPerSec) + 56);
  $('#timelineContent').style.width = `${contentW}px`;
  const clipEls = $$('#clipTrack .tl-clip');
  items.forEach((it, i) => {
    const cel = clipEls[i];
    if (!cel) return;
    cel.style.left = `${it.tlStart * state.pxPerSec}px`;
    cel.style.width = `${Math.max(28, it.tlDur * state.pxPerSec)}px`;
  });
  const addBtn = $('#addClipTimelineBtn');
  if (addBtn) addBtn.style.left = `${totalDur * state.pxPerSec + 8}px`;
}

function attachClipInteract(el, item) {
  el.addEventListener('pointerdown', (e) => {
    const handle = e.target.closest('.tl-clip-handle');
    const edge = handle?.dataset?.edge || null;
    if (!edge) {
      const inside = state.currentTime >= item.tlStart && state.currentTime <= item.tlEnd;
      selectClip(item.clip.id, !inside);
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    pauseTimeline();

    const sc = $('#timelineScroll');
    sc.classList.add('dragging-handle');
    const startX = e.clientX;
    const origSrcStart = item.srcStart;
    const origSrcEnd = item.srcEnd;
    const mediaDur = state.mediaMap.get(item.clip.mediaId)?.duration || origSrcEnd;
    let pushedUndo = false;

    const onMove = (ev) => {
      ev.preventDefault();
      if (!pushedUndo && Math.abs(ev.clientX - startX) > 2) {
        pushUndoSnapshot('클립 길이 조절');
        pushedUndo = true;
      }
      const dtTl = (ev.clientX - startX) / state.pxPerSec;
      const dtSrc = dtTl * item.spd;
      if (edge === 'left') {
        item.clip.srcStart = Number(Math.max(0, Math.min(origSrcEnd - 0.15, origSrcStart + dtSrc)).toFixed(2));
      } else if (edge === 'right') {
        item.clip.srcEnd = Number(Math.min(mediaDur, Math.max(origSrcStart + 0.15, origSrcEnd + dtSrc)).toFixed(2));
      }
      updateClipTrackGeometryLive();
      renderClipList();
      renderSpeedPanel();
      renderCropPreview();
      updateTimeDisplay();
    };

    const onUp = () => {
      sc.classList.remove('dragging-handle');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      invalidateStandbyPrebuffer();
      state.currentTime = Math.min(totalTimelineDuration(), state.currentTime);
      renderTimeline();
      renderClipList();
      renderSpeedPanel();
      renderCropPreview();
      updateTimeDisplay();
      refreshWaveformAsync();
      scheduleSave();
    };

    window.addEventListener('pointermove', onMove, { passive: false });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  });
}

function attachCueBlockInteract(blk, cue) {
  blk.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
    pauseTimeline();
    const handle = e.target.closest('.tl-handle');
    const edge = handle?.dataset?.edge || 'move';
    const wasSelected = state.selectedCueId === cue.id;
    switchTool('sub');

    // First tap on unselected block body selects it & reveals <> handles
    if (!wasSelected && edge === 'move') {
      selectCue(cue.id, true);
      return;
    }

    // Keep DOM element alive during handle trim or block slide!
    e.preventDefault();
    state.selectedCueId = cue.id;
    $$('#cueTrack .tl-block').forEach((n) => n.classList.toggle('selected', n === blk));
    syncInspector();

    const sc = $('#timelineScroll');
    sc.classList.add('dragging-handle');
    const startX = e.clientX;
    const origStart = cue.start;
    const origEnd = cue.end;
    const dur = totalTimelineDuration();
    let pushedUndo = false;

    const onMove = (ev) => {
      ev.preventDefault();
      if (!pushedUndo && Math.abs(ev.clientX - startX) > 2) {
        pushUndoSnapshot('자막 타이밍 조절');
        pushedUndo = true;
      }
      const dt = (ev.clientX - startX) / state.pxPerSec;
      if (edge === 'left') {
        cue.start = Number(Math.max(0, Math.min(origEnd - 0.1, origStart + dt)).toFixed(2));
      } else if (edge === 'right') {
        cue.end = Number(Math.min(dur, Math.max(origStart + 0.1, origEnd + dt)).toFixed(2));
      } else {
        const len = origEnd - origStart;
        const ns = Math.max(0, Math.min(dur - len, origStart + dt));
        cue.start = Number(ns.toFixed(2));
        cue.end = Number((ns + len).toFixed(2));
      }
      blk.style.left = `${cue.start * state.pxPerSec}px`;
      blk.style.width = `${Math.max(28, (cue.end - cue.start) * state.pxPerSec)}px`;
      syncTimingInputs();
      renderLiveSubtitles();
      renderCropPreview();
    };

    const onUp = () => {
      sc.classList.remove('dragging-handle');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      renderTimeline();
      renderOrderList();
      syncInspector();
      renderLiveSubtitles();
      scheduleSave();
    };

    window.addEventListener('pointermove', onMove, { passive: false });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  });
}

// ── TOOL NAVIGATION (CAPCUT BOTTOM BAR) ──
function switchTool(toolName) {
  state.activeTool = toolName;
  $$('.cc-nav-btn[data-tool]').forEach((b) => b.classList.toggle('active', b.dataset.tool === toolName));
  $$('.tool-panel').forEach((p) => p.classList.toggle('active', p.id === `tool-${toolName}`));
  if (toolName === 'edit') renderClipList();
  if (toolName === 'speed') renderSpeedPanel();
  if (toolName === 'crop') renderCropPreview();
}

function switchInspectorTab(panel) {
  $$('.ins-tab').forEach((t) => t.classList.toggle('active', t.dataset.panel === panel));
  $$('.ins-panel').forEach((p) => p.classList.toggle('active', p.id === `panel-${panel}`));
}

// ── CLIP SELECTION, MERGE, SPLIT, REORDER, DELETE ──
function selectClip(clipId, jumpPlayhead = false) {
  state.selectedClipId = clipId;
  const { items } = getClipLayout();
  const it = items.find((x) => x.clip.id === clipId);
  if (it && jumpPlayhead) {
    setTimelineTime(it.tlStart + 0.02, { syncScroll: true });
  }
  renderTimeline();
  renderClipList();
  renderSpeedPanel();
}

function renderClipList() {
  const { items, totalDur } = getClipLayout();
  const selIdx = items.findIndex((x) => x.clip.id === state.selectedClipId);
  const sel = items[selIdx] || items[0];
  $('#selClipLabel').textContent = sel ? `클립 #${sel.idx + 1} · ${sel.clip.name || '영상'}` : '클립 없음';
  $('#clipSummaryNote').textContent = `총 ${items.length}개 · ${fmt(totalDur)}`;
  $('#moveClipLeftBtn').disabled = !sel || sel.idx === 0;
  $('#moveClipRightBtn').disabled = !sel || sel.idx >= items.length - 1;
  $('#delClipBtn').disabled = items.length <= 1;

  $('#clipOrderList').innerHTML = items.map((it) => `
    <div class="clip-row ${it.clip.id === state.selectedClipId ? 'selected' : ''}" data-cid="${esc(it.clip.id)}">
      <div class="clip-row-main">
        <strong>#${it.idx + 1} ${esc(it.clip.name || '영상 클립')}</strong>
        <span>구간 ${it.srcStart.toFixed(1)}s~${it.srcEnd.toFixed(1)}s · 길이 ${it.tlDur.toFixed(1)}s · ${it.spd.toFixed(1)}x</span>
      </div>
      <div class="order-btns">
        <button type="button" class="order-btn clip-up" data-idx="${it.idx}" ${it.idx === 0 ? 'disabled' : ''}>▲</button>
        <button type="button" class="order-btn clip-dn" data-idx="${it.idx}" ${it.idx === items.length - 1 ? 'disabled' : ''}>▼</button>
      </div>
    </div>
  `).join('');

  $$('.clip-row').forEach((row) => {
    row.addEventListener('click', (e) => {
      if (e.target.closest('.order-btn')) return;
      selectClip(row.dataset.cid, true);
    });
  });
  $$('.clip-up').forEach((b) => b.addEventListener('click', (e) => {
    e.stopPropagation();
    moveClip(Number(b.dataset.idx), -1);
  }));
  $$('.clip-dn').forEach((b) => b.addEventListener('click', (e) => {
    e.stopPropagation();
    moveClip(Number(b.dataset.idx), 1);
  }));
}

function moveClip(idx, dir) {
  const target = idx + dir;
  if (target < 0 || target >= state.clips.length) return;
  pushUndoSnapshot('클립 순서 변경');
  invalidateStandbyPrebuffer();
  const tmp = state.clips[idx];
  state.clips[idx] = state.clips[target];
  state.clips[target] = tmp;
  state.selectedClipId = tmp.id;
  renderAllEditorViews();
  refreshWaveformAsync();
  scheduleSave();
  toast('영상 클립 순서를 변경했습니다.');
}

function splitClipAtPlayhead() {
  pauseTimeline();
  const { items } = getClipLayout();
  let loc = locateTimelineTime(state.currentTime);
  if (!loc) return;

  let { item, srcTime } = loc;
  let splitAtMid = false;

  // If playhead is right on an edge (<0.15s), split the selected clip cleanly at its midpoint
  if (srcTime - item.srcStart < 0.15 || item.srcEnd - srcTime < 0.15) {
    const selItem = items.find((x) => x.clip.id === state.selectedClipId) || item;
    if (selItem.srcEnd - selItem.srcStart < 0.35) {
      toast('클립이 너무 짧아 분할할 수 없습니다.');
      return;
    }
    item = selItem;
    srcTime = (selItem.srcStart + selItem.srcEnd) / 2;
    splitAtMid = true;
  }

  pushUndoSnapshot('클립 분할');
  invalidateStandbyPrebuffer();
  const splitPt = Number(srcTime.toFixed(2));
  const second = {
    ...item.clip,
    id: 'c_' + uid(),
    srcStart: splitPt,
    srcEnd: item.srcEnd,
  };
  item.clip.srcEnd = splitPt;
  state.clips.splice(item.idx + 1, 0, second);
  state.selectedClipId = second.id;
  renderAllEditorViews();
  scheduleSave();
  toast(
    splitAtMid
      ? '클립 가운데에서 분할했습니다! (타임라인을 원하는 위치로 밀고 누르면 그 위치에서 잘립니다)'
      : `클립을 ${fmt(state.currentTime)} 위치에서 분할했습니다.`
  );
}

function trimClipToPlayhead(side) {
  pauseTimeline();
  const loc = locateTimelineTime(state.currentTime);
  if (!loc) return;
  const { item, srcTime } = loc;
  if (side === 'start') {
    if (srcTime - item.srcStart < 0.08 || item.srcEnd - srcTime < 0.15) {
      toast('타임라인을 자를 위치(클립 안쪽)로 이동한 뒤 눌러 주세요.');
      return;
    }
    pushUndoSnapshot('클립 앞 자르기');
    invalidateStandbyPrebuffer();
    item.clip.srcStart = Number(srcTime.toFixed(2));
    state.selectedClipId = item.clip.id;
    setTimelineTime(item.tlStart, { syncScroll: true });
    toast('재생선 앞쪽 구간을 잘라냈습니다.');
  } else {
    if (srcTime - item.srcStart < 0.15 || item.srcEnd - srcTime < 0.08) {
      toast('타임라인을 자를 위치(클립 안쪽)로 이동한 뒤 눌러 주세요.');
      return;
    }
    pushUndoSnapshot('클립 뒤 자르기');
    invalidateStandbyPrebuffer();
    item.clip.srcEnd = Number(srcTime.toFixed(2));
    state.selectedClipId = item.clip.id;
    setTimelineTime(Math.min(state.currentTime, totalTimelineDuration()), { syncScroll: true });
    toast('재생선 뒤쪽 구간을 잘라냈습니다.');
  }
  renderAllEditorViews();
  refreshWaveformAsync();
  scheduleSave();
}

function deleteSelectedClip() {
  if (state.clips.length <= 1) {
    toast('최소 1개의 영상 클립은 남아있어야 합니다.');
    return;
  }
  const idx = state.clips.findIndex((c) => c.id === state.selectedClipId);
  if (idx < 0) return;
  pushUndoSnapshot('클립 삭제');
  invalidateStandbyPrebuffer();
  state.clips.splice(idx, 1);
  state.selectedClipId = state.clips[Math.min(idx, state.clips.length - 1)].id;
  setTimelineTime(Math.min(state.currentTime, totalTimelineDuration()), { syncScroll: true });
  renderAllEditorViews();
  refreshWaveformAsync();
  scheduleSave();
  toast('선택한 클립을 삭제했습니다.');
}

async function appendVideosToCurrentProject(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length || !state.project) return;
  pauseTimeline();
  setBusy(true, `영상 ${files.length}개 불러와 합치는 중...`);
  try {
    pushUndoSnapshot('영상 합치기');
    invalidateStandbyPrebuffer();
    let added = 0;
    for (const file of files) {
      const meta = await probeVideoBlob(file);
      const mId = 'm_' + uid();
      const name = file.name.replace(/\.[^.]+$/, '') || `영상 ${state.clips.length + 1}`;
      const mediaItem = {
        id: mId,
        name,
        blob: file,
        width: meta.width,
        height: meta.height,
        duration: meta.duration,
      };
      state.mediaMap.set(mId, mediaItem);
      state.mediaUrls.set(mId, URL.createObjectURL(file));
      const newClip = {
        id: 'c_' + uid(),
        mediaId: mId,
        name,
        srcStart: 0,
        srcEnd: Number(meta.duration.toFixed(2)),
        speed: 1.0,
      };
      state.clips.push(newClip);
      state.selectedClipId = newClip.id;
      generateThumbnailsForMedia(mediaItem);
      added++;
    }
    setBusy(false);
    await saveNow();
    renderAllEditorViews();
    refreshWaveformAsync();
    toast(`영상 ${added}개가 하나로 합쳐졌습니다! (총 ${state.clips.length}개 클립)`);
  } catch (err) {
    setBusy(false);
    toast(err.message || '영상 추가에 실패했습니다.');
  }
}

// ── SPEED CONTROL (0.5x ~ 10.0x) WITH AUTO CUE REMAPPING ──
function renderSpeedPanel() {
  const { items } = getClipLayout();
  const sel = items.find((x) => x.clip.id === state.selectedClipId) || items[0];
  if (!sel) return;
  const spd = sel.spd;
  $('#speedTargetLabel').textContent = `클립 #${sel.idx + 1} 배속 (${sel.clip.name || '영상'})`;
  $('#speedReadout').textContent = `${spd.toFixed(1)}x`;
  $('#speedDurPreview').textContent = `클립 길이 ${sel.tlDur.toFixed(1)}초 · 전체 ${fmt(totalTimelineDuration())}`;
  $('#speedSlider').value = spd;
  $$('#speedPresets .chip-btn').forEach((b) => {
    b.classList.toggle('active', Math.abs(Number(b.dataset.spd) - spd) < 0.04);
  });
}

function remapCuesForSpeedChange(oldLayout, newLayout) {
  if (!$('#speedSyncCues').checked) return;
  const mapTime = (oldT) => {
    for (let i = 0; i < oldLayout.items.length; i++) {
      const oi = oldLayout.items[i];
      const ni = newLayout.items[i];
      if (!ni) continue;
      if (oldT <= oi.tlEnd + 0.0005 || i === oldLayout.items.length - 1) {
        const frac = oi.tlDur > 0.001 ? Math.max(0, Math.min(1, (oldT - oi.tlStart) / oi.tlDur)) : 0;
        return ni.tlStart + frac * ni.tlDur;
      }
    }
    return newLayout.totalDur;
  };
  state.cues.forEach((c) => {
    const ns = mapTime(c.start);
    const ne = mapTime(c.end);
    c.start = Number(ns.toFixed(2));
    c.end = Number(Math.max(ns + 0.08, ne).toFixed(2));
  });
}

function applySpeedToSelected(newSpd) {
  const clip = selectedClip();
  if (!clip) return;
  const clamped = Number(Math.max(0.5, Math.min(10.0, Number(newSpd) || 1)).toFixed(1));
  if (Math.abs((clip.speed || 1) - clamped) < 0.01) return;

  pushUndoGesture('speed_' + clip.id, '배속 변경');
  invalidateStandbyPrebuffer();
  pauseTimeline();
  const oldLayout = getClipLayout();
  clip.speed = clamped;
  const newLayout = getClipLayout();
  remapCuesForSpeedChange(oldLayout, newLayout);

  state.currentTime = Math.min(newLayout.totalDur, state.currentTime);
  renderAllEditorViews();
  syncScrollToPlayhead();
  refreshWaveformAsync();
  scheduleSave();
}

function applySpeedToAll(newSpd) {
  const clamped = Number(Math.max(0.5, Math.min(10.0, Number(newSpd) || 1)).toFixed(1));
  pushUndoSnapshot('전체 배속 변경');
  invalidateStandbyPrebuffer();
  pauseTimeline();
  const oldLayout = getClipLayout();
  state.clips.forEach((c) => { c.speed = clamped; });
  const newLayout = getClipLayout();
  remapCuesForSpeedChange(oldLayout, newLayout);

  state.currentTime = Math.min(newLayout.totalDur, state.currentTime);
  renderAllEditorViews();
  syncScrollToPlayhead();
  refreshWaveformAsync();
  scheduleSave();
  toast(`모든 클립에 ${clamped.toFixed(1)}배속을 적용했습니다!`);
}

// ── AUTO-CROP (KEEP ONLY SUBTITLED VIDEO SEGMENTS) ──
function computeAutoCropIntervals(padSec, mergeGapSec) {
  const dur = totalTimelineDuration();
  const valid = state.cues
    .filter((c) => String(c.text || '').trim() && Number(c.end) > Number(c.start))
    .map((c) => [Math.max(0, Number(c.start) - padSec), Math.min(dur, Number(c.end) + padSec)])
    .sort((a, b) => a[0] - b[0]);

  const merged = [];
  for (const [s, e] of valid) {
    if (e - s < 0.04) continue;
    const prev = merged[merged.length - 1];
    if (prev && s <= prev[1] + mergeGapSec) {
      prev[1] = Math.max(prev[1], e);
    } else {
      merged.push([s, e]);
    }
  }
  const keptDur = merged.reduce((acc, [s, e]) => acc + (e - s), 0);
  return { intervals: merged, origDur: dur, keptDur, savedDur: Math.max(0, dur - keptDur) };
}

function renderCropPreview() {
  const pad = Number($('#cropPadRange').value || 0.08);
  const gap = Number($('#cropMergeRange').value || 0.15);
  $('#cropPadVal').textContent = `${pad.toFixed(2)}초`;
  $('#cropMergeVal').textContent = `${gap.toFixed(2)}초`;

  const hasBackup = Boolean(state.project?.autoCropBackup);
  $('#undoAutoCropBtn').disabled = !hasBackup;

  const plan = computeAutoCropIntervals(pad, gap);
  if (!plan.intervals.length) {
    $('#cropPreviewTitle').textContent = '크롭할 자막 구간이 없습니다';
    $('#cropPreviewDesc').textContent = '먼저 AI 자막을 추출하거나 "+ 자막"으로 자막을 추가해 주세요.';
    $('#runAutoCropBtn').disabled = true;
    return;
  }
  $('#runAutoCropBtn').disabled = false;
  $('#cropPreviewTitle').textContent =
    `${plan.origDur.toFixed(1)}초 → ${plan.keptDur.toFixed(1)}초 (빈 구간 ${plan.savedDur.toFixed(1)}초 자동 제거)`;
  $('#cropPreviewDesc').textContent =
    `자막이 있는 ${plan.intervals.length}개 구간만 남기고 무음/빈 구간을 깔끔하게 잘라 이어 붙입니다.`;
}

function runAutoCrop() {
  const pad = Number($('#cropPadRange').value || 0.08);
  const gap = Number($('#cropMergeRange').value || 0.15);
  const plan = computeAutoCropIntervals(pad, gap);
  if (!plan.intervals.length) {
    toast('자막이 없어 자동 크롭을 실행할 수 없습니다.');
    return;
  }
  if (plan.savedDur < 0.08) {
    toast('이미 자막이 있는 구간으로 꽉 차 있어 잘라낼 빈 구간이 없습니다.');
    return;
  }

  pauseTimeline();
  const { items } = getClipLayout();
  const newClips = [];

  for (const [kStart, kEnd] of plan.intervals) {
    for (const it of items) {
      const oStart = Math.max(kStart, it.tlStart);
      const oEnd = Math.min(kEnd, it.tlEnd);
      if (oEnd - oStart < 0.04) continue;
      const newSrcStart = Number((it.srcStart + (oStart - it.tlStart) * it.spd).toFixed(3));
      const newSrcEnd = Number((it.srcStart + (oEnd - it.tlStart) * it.spd).toFixed(3));
      if (newSrcEnd - newSrcStart < 0.03) continue;
      newClips.push({
        id: 'c_' + uid(),
        mediaId: it.clip.mediaId,
        name: it.clip.name,
        srcStart: newSrcStart,
        srcEnd: newSrcEnd,
        speed: it.spd,
        scale: it.clip.scale ?? 1,
        panX: it.clip.panX ?? 0,
        panY: it.clip.panY ?? 0,
      });
    }
  }

  if (!newClips.length) {
    toast('크롭할 유효 클립 구간이 없습니다.');
    return;
  }

  pushUndoSnapshot('자동 크롭');
  invalidateStandbyPrebuffer();

  // Save original uncropped clips & cues once so user can always restore
  if (!state.project.autoCropBackup) {
    state.project.autoCropBackup = {
      clips: state.clips.map((c) => ({ ...c })),
      cues: state.cues.map((c) => ({ ...c })),
    };
  }

  // Exact timestamp remapping from old timeline -> new compressed timeline
  const mapOldToNew = (oldT) => {
    let acc = 0;
    for (const [ks, ke] of plan.intervals) {
      if (oldT >= ke) {
        acc += ke - ks;
      } else if (oldT > ks) {
        return acc + (oldT - ks);
      } else {
        return acc;
      }
    }
    return acc;
  };

  const newCues = state.cues
    .filter((c) => String(c.text || '').trim() && Number(c.end) > Number(c.start))
    .map((c, idx) => {
      const ns = mapOldToNew(c.start);
      const ne = mapOldToNew(c.end);
      return {
        ...c,
        start: Number(ns.toFixed(2)),
        end: Number(Math.max(ns + 0.08, ne).toFixed(2)),
        z: idx,
      };
    });

  state.clips = newClips;
  state.cues = newCues;
  state.selectedClipId = newClips[0].id;
  state.selectedCueId = newCues[0]?.id || null;

  setTimelineTime(0, { syncScroll: true });
  renderAllEditorViews();
  refreshWaveformAsync();
  scheduleSave();
  toast(`자동 크롭 완료! ${plan.origDur.toFixed(1)}초 → ${plan.keptDur.toFixed(1)}초 (-${plan.savedDur.toFixed(1)}초)`);
}

function undoAutoCrop() {
  const bk = state.project?.autoCropBackup;
  if (!bk) return;
  pushUndoSnapshot('크롭 원본 복원');
  invalidateStandbyPrebuffer();
  pauseTimeline();
  state.clips = bk.clips.map((c) => ({ ...c }));
  state.cues = bk.cues.map((c) => ({ ...c }));
  state.project.autoCropBackup = null;
  state.selectedClipId = state.clips[0]?.id || null;
  state.selectedCueId = state.cues[0]?.id || null;
  setTimelineTime(0, { syncScroll: true });
  renderAllEditorViews();
  refreshWaveformAsync();
  scheduleSave();
  toast('크롭 이전 원본 타임라인으로 복원했습니다.');
}

// ── SUBTITLE SELECTION & INSPECTOR SYNC ──
function selectCue(id, jumpPlayhead = true) {
  state.selectedCueId = id;
  const c = selectedCue();
  if (c && jumpPlayhead) {
    setTimelineTime(Math.min(totalTimelineDuration(), c.start + 0.04), { syncScroll: true });
  }
  renderTimeline();
  renderOrderList();
  syncInspector();
  renderLiveSubtitles();
}

function syncInspector() {
  const c = selectedCue();
  const idx = state.cues.findIndex((x) => x.id === state.selectedCueId);
  $('#selCueLabel').textContent = c ? `자막 #${idx + 1} (${fmt(c.start)} ~ ${fmt(c.end)})` : '자막을 선택하세요';
  $('#cueTextInput').value = c ? c.text : '';
  $('#cueTextInput').disabled = !c;
  $('#dupCueBtn').disabled = !c;
  $('#delCueBtn').disabled = !c;

  if (!c) return;
  renderFontStrip();
  $('#cueSizeRange').value = c.size ?? 58;
  $('#cueSizeVal').textContent = Math.round(c.size ?? 58);
  $('#cueColorPicker').value = c.color || '#FFFFFF';
  $$('#colorSwatches .swatch').forEach((sw) => {
    sw.classList.toggle('active', sw.dataset.color.toLowerCase() === (c.color || '').toLowerCase());
  });
  $('#cueStrokeColor').value = c.stroke_color || '#000000';
  $('#cueStrokeRange').value = c.stroke_width ?? 0.08;
  $('#cueStrokeVal').textContent = Number(c.stroke_width ?? 0.08) <= 0 ? '없음' : Number(c.stroke_width).toFixed(2);
  $('#cueBgToggle').checked = !!c.bg_enabled;
  $('#cueBgControls').classList.toggle('hidden', !c.bg_enabled);
  $('#cueBgColor').value = c.bg_color || '#000000';
  $('#cueBgAlpha').value = c.bg_alpha ?? 0.55;
  $('#cueBgAlphaVal').textContent = `${Math.round((c.bg_alpha ?? 0.55) * 100)}%`;

  syncPosSliders();
  syncTimingInputs();
}

function syncPosSliders() {
  const c = selectedCue();
  if (!c) return;
  $('#cuePosX').value = c.x ?? 0.5;
  $('#cuePosY').value = c.y ?? 0.73;
  $('#cuePosXVal').textContent = `${Math.round((c.x ?? 0.5) * 100)}%`;
  $('#cuePosYVal').textContent = `${Math.round((c.y ?? 0.73) * 100)}%`;
}

function syncTimingInputs() {
  const c = selectedCue();
  if (!c) return;
  $('#cueStartInput').value = Number(c.start).toFixed(2);
  $('#cueEndInput').value = Number(c.end).toFixed(2);
  $('#cueDurLabel').textContent = `${Math.max(0, c.end - c.start).toFixed(2)}초`;
}

// ── ORDER LIST & REORDER (▲ / ▼) & DELETE (✕) ──
function renderOrderList() {
  const box = $('#cueOrderList');
  if (!state.cues.length) {
    box.innerHTML = '<p class="empty-note">자막이 없습니다. "+ 자막" 또는 "AI 다시 추출"을 눌러 주세요.</p>';
    return;
  }
  box.innerHTML = state.cues.map((c, idx) => `
    <div class="cue-row ${c.id === state.selectedCueId ? 'selected' : ''}" data-id="${esc(c.id)}">
      <div class="cue-row-main">
        <div class="cue-row-meta">#${idx + 1} · ${fmt(c.start)} ~ ${fmt(c.end)}</div>
        <div class="cue-row-text">${esc(c.text || '(빈 자막)')}</div>
      </div>
      <div class="order-btns">
        <button type="button" class="order-btn move-up" data-idx="${idx}" ${idx === 0 ? 'disabled' : ''} aria-label="위로 이동">▲</button>
        <button type="button" class="order-btn move-dn" data-idx="${idx}" ${idx === state.cues.length - 1 ? 'disabled' : ''} aria-label="아래로 이동">▼</button>
        <button type="button" class="order-btn danger delete-cue" data-id="${esc(c.id)}" aria-label="자막 삭제" title="자막 삭제">✕</button>
      </div>
    </div>
  `).join('');

  box.querySelectorAll('.cue-row').forEach((row) => {
    row.addEventListener('click', (e) => {
      if (e.target.closest('.order-btn')) return;
      selectCue(row.dataset.id, true);
    });
  });
  box.querySelectorAll('.move-up').forEach((btn) => btn.addEventListener('click', (e) => {
    e.stopPropagation();
    reorderCue(Number(btn.dataset.idx), -1);
  }));
  box.querySelectorAll('.move-dn').forEach((btn) => btn.addEventListener('click', (e) => {
    e.stopPropagation();
    reorderCue(Number(btn.dataset.idx), 1);
  }));
  box.querySelectorAll('.delete-cue').forEach((btn) => btn.addEventListener('click', (e) => {
    e.stopPropagation();
    deleteCueById(btn.dataset.id);
  }));
}

function deleteCueById(cueId) {
  const idx = state.cues.findIndex((c) => c.id === cueId);
  if (idx < 0) return;
  const wasSelected = state.selectedCueId === cueId;
  pushUndoSnapshot('자막 삭제');
  state.cues.splice(idx, 1);
  state.cues.forEach((c, i) => { c.z = i; });
  if (wasSelected) {
    state.selectedCueId = state.cues[Math.min(idx, state.cues.length - 1)]?.id || null;
  }
  renderAllEditorViews();
  scheduleSave();
  toast('자막을 삭제했습니다.');
}

function reorderCue(idx, dir) {
  const target = idx + dir;
  if (target < 0 || target >= state.cues.length) return;
  pushUndoSnapshot('자막 순서 변경');
  const a = state.cues[idx];
  const b = state.cues[target];

  const overlaps = Math.min(a.end, b.end) - Math.max(a.start, b.start) > 0.1;
  if (!overlaps) {
    const tmpS = a.start;
    const tmpE = a.end;
    a.start = b.start;
    a.end = b.end;
    b.start = tmpS;
    b.end = tmpE;
  }
  state.cues[idx] = b;
  state.cues[target] = a;
  state.cues.forEach((c, i) => { c.z = i; });

  selectCue(a.id, true);
  scheduleSave();
  toast(overlaps ? '겹침 표시 순서(레이어)를 바꿨습니다.' : '자막 순서와 시간 구간을 바꿨습니다.');
}

function addNewCueAtPlayhead() {
  pauseTimeline();
  pushUndoSnapshot('자막 추가');
  const dur = totalTimelineDuration();
  const now = Number((state.currentTime || 0).toFixed(2));
  const end = Number(Math.min(dur, now + 1.8).toFixed(2));
  const ref = selectedCue();
  const cue = {
    ...DEFAULT_CUE_STYLE,
    id: uid(),
    start: now,
    end: Math.max(now + 0.3, end),
    text: '새 자막을 입력하세요',
    font: ref?.font || DEFAULT_CUE_STYLE.font,
    size: ref?.size || DEFAULT_CUE_STYLE.size,
    color: ref?.color || DEFAULT_CUE_STYLE.color,
    stroke_color: ref?.stroke_color || DEFAULT_CUE_STYLE.stroke_color,
    stroke_width: ref?.stroke_width ?? DEFAULT_CUE_STYLE.stroke_width,
    bg_enabled: !!ref?.bg_enabled,
    bg_color: ref?.bg_color || DEFAULT_CUE_STYLE.bg_color,
    bg_alpha: ref?.bg_alpha ?? DEFAULT_CUE_STYLE.bg_alpha,
    x: ref?.x ?? 0.5,
    y: ref?.y ?? (state.project?.isPortrait ? 0.73 : 0.84),
    z: state.cues.length,
  };
  state.cues.push(cue);
  state.cues.sort((a, b) => a.start - b.start);
  state.cues.forEach((c, i) => { c.z = i; });
  switchTool('sub');
  switchInspectorTab('text');
  selectCue(cue.id, true);
  renderCropPreview();
  scheduleSave();
  $('#cueTextInput').focus();
  $('#cueTextInput').select();
}

// ── EXPORT HELPERS ──
function clearExportOutputs() {
  if (state.lastExportVideoUrl) URL.revokeObjectURL(state.lastExportVideoUrl);
  if (state.lastExportSrtUrl) URL.revokeObjectURL(state.lastExportSrtUrl);
  state.lastExportVideoUrl = null;
  state.lastExportSrtUrl = null;
  state.lastExportFile = null;
  $('#exportResultBox').classList.add('hidden');
  $('#exportProgressBox').classList.add('hidden');
  $('#shareVideoBtn').classList.add('hidden');
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

// ── HOME GALLERY MULTI-PICKER & SAMPLE ──
$('#galleryInput').addEventListener('change', async (e) => {
  const files = Array.from(e.target.files || []);
  if (!files.length) return;
  const promptText = $('#uploadPrompt').value.trim();
  state.soundOnly = $('#homeSoundOnlyToggle').checked;
  $('#pickerTitle').textContent = `영상 ${files.length}개 불러오는 중...`;
  setBusy(true, `영상 ${files.length}개 분석 및 합치는 중...`);
  try {
    const media = [];
    const clips = [];
    for (const file of files) {
      const meta = await probeVideoBlob(file);
      const mId = 'm_' + uid();
      const name = file.name.replace(/\.[^.]+$/, '') || '내 영상';
      media.push({
        id: mId,
        name,
        blob: file,
        width: meta.width,
        height: meta.height,
        duration: meta.duration,
      });
      clips.push({
        id: 'c_' + uid(),
        mediaId: mId,
        name,
        srcStart: 0,
        srcEnd: Number(meta.duration.toFixed(2)),
        speed: 1.0,
      });
    }

    const first = media[0];
    const title = files.length > 1 ? `${first.name} 외 ${files.length - 1}개` : first.name;
    const proj = {
      id: uid(),
      title,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      width: first.width,
      height: first.height,
      duration: calcTotalDurFromClips(clips),
      isPortrait: first.height >= first.width,
      media,
      clips,
      cues: [],
      autoCropBackup: null,
    };

    await dbPutProject(proj);
    e.target.value = '';
    $('#pickerTitle').textContent = '갤러리에서 영상 불러오기 (여러 개 선택 가능)';
    setBusy(false);
    await openProject(proj.id);
    await runTranscription(proj, promptText);
  } catch (err) {
    setBusy(false);
    $('#pickerTitle').textContent = '갤러리에서 영상 불러오기 (여러 개 선택 가능)';
    toast(err.message || '영상을 불러오지 못했습니다.');
  }
});

$('#appendVideoInput').addEventListener('change', async (e) => {
  const files = e.target.files;
  if (files && files.length) {
    await appendVideosToCurrentProject(files);
  }
  e.target.value = '';
});

$('#sampleBtn').addEventListener('click', async () => {
  setBusy(true, '6초 릴스 샘플 불러오는 중...');
  try {
    const res = await fetch('./sample.mp4');
    if (!res.ok) throw new Error('샘플 영상을 불러올 수 없습니다.');
    const blob = await res.blob();
    const meta = await probeVideoBlob(blob);
    const mId = 'm_' + uid();
    const media = [{
      id: mId,
      name: '6초 릴스 샘플',
      blob,
      width: meta.width,
      height: meta.height,
      duration: meta.duration,
    }];
    // Create 2 clips to immediately demonstrate CapCut multi-clip timeline & auto-crop gaps!
    const mid = Number((meta.duration / 2).toFixed(2));
    const clips = [
      { id: 'c_' + uid(), mediaId: mId, name: '클립 1', srcStart: 0, srcEnd: mid, speed: 1.0 },
      { id: 'c_' + uid(), mediaId: mId, name: '클립 2', srcStart: mid, srcEnd: Number(meta.duration.toFixed(2)), speed: 1.0 },
    ];
    const sampleCues = [
      {
        ...DEFAULT_CUE_STYLE,
        id: uid(),
        start: 0.4,
        end: 1.9,
        text: '캡컷 스타일로 영상 합치기\n배속·자동크롭까지!',
        font: 'Pretendard-ExtraBold.otf',
        size: 58,
        color: '#FFFFFF',
        x: 0.5,
        y: 0.73,
        z: 0,
      },
      {
        ...DEFAULT_CUE_STYLE,
        id: uid(),
        start: 2.5,
        end: 4.0,
        text: '소리나는 구간에만 자막 표시\n빈 구간은 자동 크롭!',
        font: 'Jua-Regular.ttf',
        size: 60,
        color: '#FFE84D',
        bg_enabled: true,
        bg_color: '#000000',
        bg_alpha: 0.6,
        x: 0.5,
        y: 0.5,
        z: 1,
      },
      {
        ...DEFAULT_CUE_STYLE,
        id: uid(),
        start: 4.6,
        end: 5.7,
        text: '0.5배속~10배속 조절 후\n바로 MP4 저장 끝!',
        font: 'DoHyeon-Regular.ttf',
        size: 56,
        color: '#34D399',
        x: 0.5,
        y: 0.73,
        z: 2,
      },
    ];
    const proj = {
      id: uid(),
      title: '캡컷 체험 샘플',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      width: meta.width,
      height: meta.height,
      duration: meta.duration,
      isPortrait: meta.isPortrait,
      media,
      clips,
      cues: sampleCues,
      autoCropBackup: null,
    };
    await dbPutProject(proj);
    setBusy(false);
    await openProject(proj.id);
    toast('샘플 프로젝트가 열렸습니다! 편집·속도·자막·자동크롭을 체험해 보세요.');
  } catch (err) {
    setBusy(false);
    toast(err.message || '샘플 로드 실패');
  }
});

// ── TIMELINE CENTER-PLAYHEAD SCROLL & RULER TAP ──
const tlScrollEl = $('#timelineScroll');
const beginUserScrub = () => {
  state.userScrubbing = true;
  clearTimeout(state.scrubEndTimer);
  if (state.isPlaying) pauseTimeline();
};
const endUserScrubSoon = () => {
  clearTimeout(state.scrubEndTimer);
  state.scrubEndTimer = setTimeout(() => { state.userScrubbing = false; }, 220);
};
tlScrollEl.addEventListener('pointerdown', beginUserScrub, { passive: true });
tlScrollEl.addEventListener('touchstart', beginUserScrub, { passive: true });
tlScrollEl.addEventListener('wheel', () => { beginUserScrub(); endUserScrubSoon(); }, { passive: true });
tlScrollEl.addEventListener('pointerup', endUserScrubSoon, { passive: true });
tlScrollEl.addEventListener('touchend', endUserScrubSoon, { passive: true });

tlScrollEl.addEventListener('scroll', () => {
  if (state.isPlaying || !state.userScrubbing) return;
  endUserScrubSoon();
  const t = tlScrollEl.scrollLeft / state.pxPerSec;
  setTimelineTime(t, { syncScroll: false });
});

$('#timeRuler').addEventListener('pointerdown', (e) => {
  pauseTimeline();
  const rect = $('#timelineContent').getBoundingClientRect();
  const x = Math.max(0, e.clientX - rect.left);
  setTimelineTime(x / state.pxPerSec, { syncScroll: true });
});

$('#zoomInBtn').addEventListener('click', () => {
  state.pxPerSec = Math.min(180, state.pxPerSec + 20);
  renderTimeline();
  syncScrollToPlayhead();
});
$('#zoomOutBtn').addEventListener('click', () => {
  state.pxPerSec = Math.max(28, state.pxPerSec - 20);
  renderTimeline();
  syncScrollToPlayhead();
});

// ── TRANSPORT CONTROLS ──
$('#undoBtn')?.addEventListener('click', performUndo);
$('#redoBtn')?.addEventListener('click', performRedo);
window.addEventListener('keydown', (e) => {
  if (!state.project) return;
  const tag = document.activeElement?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA') return;
  if ((e.metaKey || e.ctrlKey) && !e.altKey) {
    const k = e.key.toLowerCase();
    if (k === 'z' && !e.shiftKey) {
      e.preventDefault();
      performUndo();
    } else if ((k === 'z' && e.shiftKey) || k === 'y') {
      e.preventDefault();
      performRedo();
    }
  }
});
$('#playPauseBtn').addEventListener('click', () => {
  if (state.isPlaying) pauseTimeline();
  else playTimeline();
});
$('#stepBackBtn').addEventListener('click', () => {
  pauseTimeline();
  setTimelineTime(state.currentTime - 0.5, { syncScroll: true });
});
$('#stepFwdBtn').addEventListener('click', () => {
  pauseTimeline();
  setTimelineTime(state.currentTime + 0.5, { syncScroll: true });
});
$('#quickAddCueBtn').addEventListener('click', addNewCueAtPlayhead);
window.addEventListener('resize', fitOverlayStage);

// ── CAPCUT BOTTOM NAV & EDIT / SPEED / CROP EVENTS ──
$$('.cc-nav-btn[data-tool]').forEach((btn) => {
  btn.addEventListener('click', () => switchTool(btn.dataset.tool));
});
$('#bottomAiBtn').addEventListener('click', openSettingsModal);

$('#addMoreVideosBtn').addEventListener('click', () => $('#appendVideoInput').click());
$('#splitClipBtn').addEventListener('click', splitClipAtPlayhead);
$('#moveClipLeftBtn').addEventListener('click', () => {
  const idx = state.clips.findIndex((c) => c.id === state.selectedClipId);
  if (idx > 0) moveClip(idx, -1);
});
$('#moveClipRightBtn').addEventListener('click', () => {
  const idx = state.clips.findIndex((c) => c.id === state.selectedClipId);
  if (idx >= 0 && idx < state.clips.length - 1) moveClip(idx, 1);
});
$('#delClipBtn').addEventListener('click', deleteSelectedClip);
$('#trimClipStartBtn').addEventListener('click', () => trimClipToPlayhead('start'));
$('#trimClipEndBtn').addEventListener('click', () => trimClipToPlayhead('end'));

$('#retranscribeFromEditBtn').addEventListener('click', async () => {
  if (!state.project) return;
  const hint = prompt('고유명사 힌트 (없으면 확인):', '');
  if (hint === null) return;
  await runTranscription(state.project, hint);
});

$('#speedSlider').addEventListener('input', (e) => applySpeedToSelected(Number(e.target.value)));
$$('#speedPresets .chip-btn').forEach((btn) => {
  btn.addEventListener('click', () => applySpeedToSelected(Number(btn.dataset.spd)));
});
$('#applySpeedAllBtn').addEventListener('click', () => applySpeedToAll(Number($('#speedSlider').value)));
$('#resetSpeedBtn').addEventListener('click', () => applySpeedToSelected(1.0));

$('#cropPadRange').addEventListener('input', renderCropPreview);
$('#cropMergeRange').addEventListener('input', renderCropPreview);
$('#runAutoCropBtn').addEventListener('click', runAutoCrop);
$('#undoAutoCropBtn').addEventListener('click', undoAutoCrop);

// ── ENGINE & SETTINGS EVENTS ──
$('#homeSoundOnlyToggle').addEventListener('change', (e) => {
  state.soundOnly = e.target.checked;
  try { localStorage.setItem(LS_SOUND_ONLY, state.soundOnly ? '1' : '0'); } catch { /* ignore */ }
});

$$('#homeEnginePills .engine-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.engine = btn.dataset.engine;
    try { localStorage.setItem(LS_ENGINE, state.engine); } catch { /* ignore */ }
    syncEngineUi();
    if (state.engine === 'groq' && !state.groqKey) openSettingsModal();
  });
});

$$('#settingsEnginePills .engine-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.engine = btn.dataset.engine;
    syncEngineUi();
  });
});

$('#openSettingsBtn').addEventListener('click', openSettingsModal);
$('#quickKeyBtn').addEventListener('click', openSettingsModal);
$('#closeSettingsBtn').addEventListener('click', () => $('#settingsModal').classList.add('hidden'));
$('#settingsModal').addEventListener('click', (e) => {
  if (e.target === $('#settingsModal')) $('#settingsModal').classList.add('hidden');
});
$('#toggleKeyVisBtn').addEventListener('click', () => {
  const inp = $('#groqKeyInput');
  const next = inp.type === 'password' ? 'text' : 'password';
  inp.type = next;
  $('#toggleKeyVisBtn').textContent = next === 'text' ? '숨김' : '보기';
});
$('#saveSettingsBtn').addEventListener('click', saveSettings);
$('#clearKeyBtn').addEventListener('click', () => {
  $('#groqKeyInput').value = '';
  state.groqKey = '';
  state.engine = 'local';
  try {
    localStorage.removeItem(LS_GROQ_KEY);
    localStorage.setItem(LS_ENGINE, 'local');
  } catch { /* ignore */ }
  syncEngineUi();
  toast('Groq 키가 삭제되었고 기기 내 무료 AI로 전환되었습니다.');
});

// ── SUBTITLE INSPECTOR EVENTS ──
$$('.ins-tab').forEach((t) => t.addEventListener('click', () => switchInspectorTab(t.dataset.panel)));

$('#cueTextInput').addEventListener('input', (e) => {
  const c = selectedCue();
  if (!c) return;
  pushUndoGesture('text_' + c.id, '자막 문구 수정');
  c.text = e.target.value;
  renderLiveSubtitles();
  renderTimeline();
  renderOrderList();
  renderCropPreview();
  scheduleSave();
});

$('#dupCueBtn').addEventListener('click', () => {
  const c = selectedCue();
  if (!c) return;
  pushUndoSnapshot('자막 복제');
  const dur = totalTimelineDuration();
  const len = Math.max(0.4, c.end - c.start);
  const ns = Math.min(dur - 0.25, c.end + 0.08);
  const copy = {
    ...c,
    id: uid(),
    start: Number(ns.toFixed(2)),
    end: Number(Math.min(dur, ns + len).toFixed(2)),
    z: state.cues.length,
  };
  state.cues.push(copy);
  selectCue(copy.id, true);
  renderCropPreview();
  scheduleSave();
  toast('자막을 복제했습니다.');
});

$('#delCueBtn').addEventListener('click', () => {
  if (!state.selectedCueId) return;
  deleteCueById(state.selectedCueId);
});

$('#tightenSoundBtn').addEventListener('click', async () => {
  if (!state.cues.length) {
    toast('맞출 자막이 없습니다.');
    return;
  }
  if (!state.soundInfo) {
    setBusy(true, '소리 구간 분석 중...');
    try {
      const res = await extractTimelineAudio16k(state.clips, state.mediaMap, () => {});
      state.soundInfo = res.soundInfo;
      drawWaveformCanvas();
    } finally {
      setBusy(false);
    }
  }
  const before = state.cues.length;
  const tightened = trimCuesToSound(state.cues, state.soundInfo, totalTimelineDuration());
  if (!tightened.length) {
    toast('영상에서 충분한 소리 신호가 감지되지 않아 기존 자막을 유지했습니다.');
    return;
  }
  pushUndoSnapshot('소리 구간 맞춤');
  state.cues = tightened;
  state.selectedCueId = tightened[0]?.id || null;
  renderAllEditorViews();
  scheduleSave();
  toast(`소리나는 구간에만 자막이 보이도록 정밀 조정 완료! (${before} → ${tightened.length}줄)`);
});

$('#retranscribeBtn').addEventListener('click', async () => {
  if (!state.project) return;
  const hint = prompt('고유명사 힌트를 입력하면 정확도가 올라갑니다 (없으면 그냥 확인):', '');
  if (hint === null) return;
  await runTranscription(state.project, hint);
});

// Per-cue style
$('#cueSizeRange').addEventListener('input', (e) => {
  const c = selectedCue();
  if (!c) return;
  pushUndoGesture('size_' + c.id, '글자 크기');
  c.size = Number(e.target.value);
  $('#cueSizeVal').textContent = Math.round(c.size);
  renderLiveSubtitles();
  scheduleSave();
});

$$('#colorSwatches .swatch').forEach((sw) => {
  sw.addEventListener('click', () => {
    const c = selectedCue();
    if (!c) return;
    pushUndoSnapshot('글자 색상');
    c.color = sw.dataset.color;
    $('#cueColorPicker').value = c.color;
    $$('#colorSwatches .swatch').forEach((x) => x.classList.toggle('active', x === sw));
    renderLiveSubtitles();
    scheduleSave();
  });
});

$('#cueColorPicker').addEventListener('input', (e) => {
  const c = selectedCue();
  if (!c) return;
  pushUndoGesture('color_' + c.id, '글자 색상');
  c.color = e.target.value;
  $$('#colorSwatches .swatch').forEach((x) =>
    x.classList.toggle('active', x.dataset.color.toLowerCase() === c.color.toLowerCase())
  );
  renderLiveSubtitles();
  scheduleSave();
});

$('#cueStrokeColor').addEventListener('input', (e) => {
  const c = selectedCue();
  if (!c) return;
  pushUndoGesture('stroke_color_' + c.id, '외곽선 색상');
  c.stroke_color = e.target.value;
  renderLiveSubtitles();
  scheduleSave();
});

$('#cueStrokeRange').addEventListener('input', (e) => {
  const c = selectedCue();
  if (!c) return;
  pushUndoGesture('stroke_width_' + c.id, '외곽선 두께');
  c.stroke_width = Number(e.target.value);
  $('#cueStrokeVal').textContent = c.stroke_width <= 0 ? '없음' : c.stroke_width.toFixed(2);
  renderLiveSubtitles();
  scheduleSave();
});

$('#cueBgToggle').addEventListener('change', (e) => {
  const c = selectedCue();
  if (!c) return;
  pushUndoSnapshot('배경 박스');
  c.bg_enabled = e.target.checked;
  $('#cueBgControls').classList.toggle('hidden', !c.bg_enabled);
  renderLiveSubtitles();
  scheduleSave();
});

$('#cueBgColor').addEventListener('input', (e) => {
  const c = selectedCue();
  if (!c) return;
  pushUndoGesture('bg_color_' + c.id, '배경 색상');
  c.bg_color = e.target.value;
  renderLiveSubtitles();
  scheduleSave();
});

$('#cueBgAlpha').addEventListener('input', (e) => {
  const c = selectedCue();
  if (!c) return;
  pushUndoGesture('bg_alpha_' + c.id, '배경 투명도');
  c.bg_alpha = Number(e.target.value);
  $('#cueBgAlphaVal').textContent = `${Math.round(c.bg_alpha * 100)}%`;
  renderLiveSubtitles();
  scheduleSave();
});

$('#applyStyleAllBtn').addEventListener('click', () => {
  const cur = selectedCue();
  if (!cur) return;
  pushUndoSnapshot('전체 스타일 적용');
  state.cues.forEach((c) => {
    c.font = cur.font;
    c.size = cur.size;
    c.color = cur.color;
    c.stroke_color = cur.stroke_color;
    c.stroke_width = cur.stroke_width;
    c.bg_enabled = cur.bg_enabled;
    c.bg_color = cur.bg_color;
    c.bg_alpha = cur.bg_alpha;
  });
  renderLiveSubtitles();
  scheduleSave();
  toast('현재 자막 스타일을 전체 자막에 적용했습니다!');
});

// Per-cue position
$('#cuePosX').addEventListener('input', (e) => {
  const c = selectedCue();
  if (!c) return;
  pushUndoGesture('pos_x_' + c.id, '자막 위치');
  c.x = Number(e.target.value);
  syncPosSliders();
  renderLiveSubtitles();
  scheduleSave();
});
$('#cuePosY').addEventListener('input', (e) => {
  const c = selectedCue();
  if (!c) return;
  pushUndoGesture('pos_y_' + c.id, '자막 위치');
  c.y = Number(e.target.value);
  syncPosSliders();
  renderLiveSubtitles();
  scheduleSave();
});
$$('#posPresets .chip-btn[data-y]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const c = selectedCue();
    if (!c) return;
    pushUndoSnapshot('자막 위치');
    c.x = Number(btn.dataset.x);
    c.y = Number(btn.dataset.y);
    syncPosSliders();
    renderLiveSubtitles();
    scheduleSave();
  });
});
$('#centerXBtn').addEventListener('click', () => {
  const c = selectedCue();
  if (!c) return;
  pushUndoSnapshot('자막 가운데 정렬');
  c.x = 0.5;
  syncPosSliders();
  renderLiveSubtitles();
  scheduleSave();
});
$('#applyPosAllBtn').addEventListener('click', () => {
  const cur = selectedCue();
  if (!cur) return;
  pushUndoSnapshot('전체 위치 적용');
  state.cues.forEach((c) => { c.x = cur.x; c.y = cur.y; });
  renderLiveSubtitles();
  scheduleSave();
  toast('현재 위치를 전체 자막에 적용했습니다!');
});

// Per-cue timing
$('#cueStartInput').addEventListener('change', (e) => {
  const c = selectedCue();
  if (!c) return;
  pushUndoSnapshot('자막 시작 시간');
  c.start = Number(Math.max(0, Math.min(c.end - 0.1, Number(e.target.value || 0))).toFixed(2));
  syncTimingInputs();
  renderTimeline();
  renderOrderList();
  renderCropPreview();
  renderLiveSubtitles();
  scheduleSave();
});
$('#cueEndInput').addEventListener('change', (e) => {
  const c = selectedCue();
  if (!c) return;
  pushUndoSnapshot('자막 종료 시간');
  c.end = Number(Math.min(totalTimelineDuration(), Math.max(c.start + 0.1, Number(e.target.value || 0.5))).toFixed(2));
  syncTimingInputs();
  renderTimeline();
  renderOrderList();
  renderCropPreview();
  renderLiveSubtitles();
  scheduleSave();
});
$$('.nudge-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const c = selectedCue();
    if (!c) return;
    pushUndoSnapshot('자막 타이밍 미세조절');
    const field = btn.dataset.field;
    const delta = Number(btn.dataset.delta);
    const dur = totalTimelineDuration();
    if (field === 'start') {
      c.start = Number(Math.max(0, Math.min(c.end - 0.1, c.start + delta)).toFixed(2));
    } else {
      c.end = Number(Math.min(dur, Math.max(c.start + 0.1, c.end + delta)).toFixed(2));
    }
    syncTimingInputs();
    renderTimeline();
    renderOrderList();
    renderCropPreview();
    renderLiveSubtitles();
    scheduleSave();
  });
});
$('#setStartNowBtn').addEventListener('click', () => {
  const c = selectedCue();
  if (!c) return;
  pushUndoSnapshot('자막 시작 위치 맞춤');
  const t = Number((state.currentTime || 0).toFixed(2));
  c.start = Math.min(t, c.end - 0.1);
  if (c.end <= c.start + 0.1) c.end = Math.min(totalTimelineDuration(), c.start + 1.0);
  syncTimingInputs();
  renderTimeline();
  renderOrderList();
  renderCropPreview();
  renderLiveSubtitles();
  scheduleSave();
});
$('#setEndNowBtn').addEventListener('click', () => {
  const c = selectedCue();
  if (!c) return;
  pushUndoSnapshot('자막 종료 위치 맞춤');
  const t = Number((state.currentTime || 0).toFixed(2));
  c.end = Math.max(c.start + 0.1, Math.min(totalTimelineDuration(), t));
  syncTimingInputs();
  renderTimeline();
  renderOrderList();
  renderCropPreview();
  renderLiveSubtitles();
  scheduleSave();
});

function shiftAll(delta) {
  pushUndoSnapshot('전체 타이밍 이동');
  const dur = totalTimelineDuration();
  state.cues.forEach((c) => {
    const len = c.end - c.start;
    c.start = Number(Math.max(0, Math.min(dur - 0.1, c.start + delta)).toFixed(2));
    c.end = Number(Math.min(dur, c.start + len).toFixed(2));
  });
  syncTimingInputs();
  renderTimeline();
  renderOrderList();
  renderCropPreview();
  renderLiveSubtitles();
  scheduleSave();
  toast(`전체 자막을 ${delta > 0 ? '+' : ''}${delta}초 이동했습니다.`);
}
$('#shiftAllBackBtn').addEventListener('click', () => shiftAll(-0.1));
$('#shiftAllFwdBtn').addEventListener('click', () => shiftAll(0.1));

// ── SAFE ZONE, DRAWER & EXPORT SHEET ──
$('#safeZoneToggleBtn').addEventListener('click', () => {
  const btn = $('#safeZoneToggleBtn');
  const next = btn.getAttribute('aria-pressed') !== 'true';
  btn.setAttribute('aria-pressed', String(next));
  $('#reelsGuide').classList.toggle('hidden', !next);
});

$('#openDrawerBtn').addEventListener('click', () => {
  loadProjects();
  $('#drawerModal').classList.remove('hidden');
});
$('#closeDrawerBtn').addEventListener('click', () => $('#drawerModal').classList.add('hidden'));
$('#drawerModal').addEventListener('click', (e) => {
  if (e.target === $('#drawerModal')) $('#drawerModal').classList.add('hidden');
});
$('#newProjectBtn').addEventListener('click', () => {
  $('#drawerModal').classList.add('hidden');
  showHome();
});

$('#openExportBtn').addEventListener('click', async () => {
  pauseTimeline();
  await saveNow(true);
  if (state.exportDirty) {
    clearExportOutputs();
  }
  const dur = totalTimelineDuration();
  $('#exportMetaNote').textContent =
    `${state.project?.width || 0}×${state.project?.height || 0} · 클립 ${state.clips.length}개 · 총 ${fmt(dur)} · 자막 ${state.cues.length}줄`;
  $('#exportModal').classList.remove('hidden');
});
$('#closeExportBtn').addEventListener('click', () => {
  if (state.exporting) return;
  $('#exportModal').classList.add('hidden');
});
$('#exportModal').addEventListener('click', (e) => {
  if (e.target === $('#exportModal') && !state.exporting) $('#exportModal').classList.add('hidden');
});

$$('#qualityPresets .chip-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.exportQuality = btn.dataset.q;
    $$('#qualityPresets .chip-btn').forEach((b) => b.classList.toggle('active', b === btn));
    clearExportOutputs();
  });
});
$('#exportBoostAudio').addEventListener('change', clearExportOutputs);
$('#exportMuteHighSpeed').addEventListener('change', clearExportOutputs);

$('#quickSrtBtn').addEventListener('click', () => {
  if (!state.cues.length) {
    toast('내보낼 자막이 없습니다.');
    return;
  }
  const srtBlob = buildSrtBlob(state.cues);
  const ts = new Date().toTimeString().slice(0, 8).replace(/:/g, '');
  downloadBlob(srtBlob, `${safeFilename(state.project?.title)}_${ts}.srt`);
  toast('자막 파일(.srt)을 저장했습니다.');
});

$('#startExportBtn').addEventListener('click', async () => {
  if (!state.project || !state.clips.length || state.exporting) return;
  pauseTimeline();
  await saveNow(true);
  clearExportOutputs();

  state.exporting = true;
  $('#startExportBtn').disabled = true;
  $('#closeExportBtn').disabled = true;
  $('#exportProgressBox').classList.remove('hidden');
  $('#exportProgressFill').style.width = '0%';
  $('#exportProgressPct').textContent = '0%';
  $('#exportProgressLabel').textContent = '영상 합성 준비 중...';

  let wakeLock = null;
  try {
    if (navigator.wakeLock?.request) {
      wakeLock = await navigator.wakeLock.request('screen').catch(() => null);
    }
    const res = await exportTimelineInBrowser(
      state.clips,
      state.mediaMap,
      state.cues,
      {
        width: state.project.width,
        height: state.project.height,
        quality: state.exportQuality,
        boostAudio: $('#exportBoostAudio').checked,
        muteHighSpeed: $('#exportMuteHighSpeed').checked,
      },
      (pct, cur, dur, label) => {
        $('#exportProgressFill').style.width = `${pct}%`;
        $('#exportProgressPct').textContent = `${pct}%`;
        $('#exportProgressLabel').textContent = label || `합성 중 (${cur.toFixed(1)}s / ${dur.toFixed(1)}s)`;
      }
    );

    const base = safeFilename(state.project.title);
    const nowD = new Date();
    const ts = `${String(nowD.getHours()).padStart(2, '0')}${String(nowD.getMinutes()).padStart(2, '0')}${String(nowD.getSeconds()).padStart(2, '0')}`;
    const videoFilename = `${base}_${ts}.${res.ext}`;
    const srtFilename = `${base}_${ts}.srt`;
    const srtBlob = buildSrtBlob(state.cues);

    state.lastExportVideoUrl = URL.createObjectURL(res.blob);
    state.lastExportSrtUrl = URL.createObjectURL(srtBlob);
    state.lastExportFile = new File([res.blob], videoFilename, { type: res.mimeType });
    state.exportDirty = false;

    const mb = (res.blob.size / 1024 / 1024).toFixed(1);
    $('#exportDoneNote').textContent = `완성! (${res.width}×${res.height} · ${fmt(res.duration)} · ${res.ext.toUpperCase()} · ${mb} MB)`;
    $('#dlVideoBtn').href = state.lastExportVideoUrl;
    $('#dlVideoBtn').download = videoFilename;
    $('#dlVideoBtn').textContent = `영상 저장 (${res.ext.toUpperCase()})`;
    $('#dlSrtBtn').href = state.lastExportSrtUrl;
    $('#dlSrtBtn').download = srtFilename;

    const canNativeShare =
      typeof navigator.share === 'function' &&
      typeof navigator.canShare === 'function' &&
      navigator.canShare({ files: [state.lastExportFile] });
    $('#shareVideoBtn').classList.toggle('hidden', !canNativeShare);

    $('#exportProgressBox').classList.add('hidden');
    $('#exportResultBox').classList.remove('hidden');
    toast('완성 영상 내보내기가 완료되었습니다!');
  } catch (err) {
    $('#exportProgressBox').classList.add('hidden');
    toast(err.message || '영상 내보내기에 실패했습니다.');
  } finally {
    if (wakeLock) wakeLock.release().catch(() => {});
    state.exporting = false;
    $('#startExportBtn').disabled = false;
    $('#closeExportBtn').disabled = false;
  }
});

$('#shareVideoBtn').addEventListener('click', async () => {
  if (!state.lastExportFile || !navigator.share) return;
  try {
    await navigator.share({
      title: state.project?.title || 'VeloCut 완성 영상',
      files: [state.lastExportFile],
    });
  } catch (err) {
    if (err?.name !== 'AbortError') {
      toast('공유 창을 열 수 없어 아래 "영상 저장" 버튼을 이용해 주세요.');
    }
  }
});

// ── CAPCUT VIDEO FRAME TAP, PINCH-ZOOM, PAN & CORNER DRAG ──
(() => {
  const frameEl = $('#videoFrameClip');
  const vpEl = $('#videoViewport');
  const activePtrs = new Map(); // pointerId -> { x, y }
  let gestureMode = null; // 'tap' | 'pan' | 'pinch'
  let startScale = 1;
  let startPanX = 0;
  let startPanY = 0;
  let startMidX = 0;
  let startMidY = 0;
  let startDist = 1;
  let downX = 0;
  let downY = 0;
  let moved = false;

  const getDist = (a, b) => Math.hypot(b.x - a.x, b.y - a.y);
  const getMid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

  const beginPinch = () => {
    const pts = Array.from(activePtrs.values());
    if (pts.length < 2) return;
    const clip = getActiveClipAtPlayhead();
    if (!clip) return;
    pauseTimeline();
    setVideoFrameSelected(true);
    gestureMode = 'pinch';
    moved = true;
    startScale = Number(clip.scale) || 1;
    startPanX = Number(clip.panX) || 0;
    startPanY = Number(clip.panY) || 0;
    startDist = Math.max(10, getDist(pts[0], pts[1]));
    const mid = getMid(pts[0], pts[1]);
    startMidX = mid.x;
    startMidY = mid.y;
  };

  frameEl.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.vs-hud') || e.target.closest('.vs-corner')) return;
    e.preventDefault();
    e.stopPropagation();
    frameEl.setPointerCapture(e.pointerId);
    activePtrs.set(e.pointerId, { x: e.clientX, y: e.clientY });

    const clip = getActiveClipAtPlayhead();
    if (!clip) return;

    if (activePtrs.size === 1) {
      downX = e.clientX;
      downY = e.clientY;
      moved = false;
      startScale = Number(clip.scale) || 1;
      startPanX = Number(clip.panX) || 0;
      startPanY = Number(clip.panY) || 0;
      gestureMode = state.videoFrameSelected ? 'pan' : 'tap';
    } else if (activePtrs.size >= 2) {
      beginPinch();
    }
  });

  frameEl.addEventListener('pointermove', (e) => {
    if (!activePtrs.has(e.pointerId)) return;
    activePtrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const clip = getActiveClipAtPlayhead();
    if (!clip) return;
    const rect = $('#overlayStage').getBoundingClientRect();
    if (!rect.width || !rect.height) return;

    if (activePtrs.size >= 2) {
      if (gestureMode !== 'pinch') beginPinch();
      const pts = Array.from(activePtrs.values());
      const curDist = Math.max(10, getDist(pts[0], pts[1]));
      const mid = getMid(pts[0], pts[1]);
      const nextScale = startScale * (curDist / startDist);
      let nextPanX = startPanX + (mid.x - startMidX) / rect.width;
      let nextPanY = startPanY + (mid.y - startMidY) / rect.height;

      const snapX = Math.abs(nextPanX) < 0.02;
      const snapY = Math.abs(nextPanY) < 0.02;
      if (snapX) nextPanX = 0;
      if (snapY) nextPanY = 0;
      $('#snapLineV').classList.toggle('hidden', !snapX);
      $('#snapLineH').classList.toggle('hidden', !snapY);

      setClipTransform(clip, { scale: nextScale, panX: nextPanX, panY: nextPanY });
    } else if (activePtrs.size === 1) {
      const dx = e.clientX - downX;
      const dy = e.clientY - downY;
      if (Math.hypot(dx, dy) > 6) {
        moved = true;
        if (!state.videoFrameSelected) {
          pauseTimeline();
          setVideoFrameSelected(true);
        }
        gestureMode = 'pan';
      }
      if (gestureMode === 'pan' && moved) {
        let nextPanX = startPanX + dx / rect.width;
        let nextPanY = startPanY + dy / rect.height;
        const snapX = Math.abs(nextPanX) < 0.02;
        const snapY = Math.abs(nextPanY) < 0.02;
        if (snapX) nextPanX = 0;
        if (snapY) nextPanY = 0;
        $('#snapLineV').classList.toggle('hidden', !snapX);
        $('#snapLineH').classList.toggle('hidden', !snapY);
        setClipTransform(clip, { scale: startScale, panX: nextPanX, panY: nextPanY });
      }
    }
  });

  const endPtr = (e) => {
    if (!activePtrs.has(e.pointerId)) return;
    activePtrs.delete(e.pointerId);
    if (activePtrs.size === 0) {
      $('#snapLineV').classList.add('hidden');
      $('#snapLineH').classList.add('hidden');
      if (!moved && (gestureMode === 'tap' || gestureMode === 'pan')) {
        // Quick tap on video toggles CapCut white selection border
        if (!state.videoFrameSelected) pauseTimeline();
        setVideoFrameSelected(!state.videoFrameSelected);
      }
      gestureMode = null;
    }
  };
  frameEl.addEventListener('pointerup', endPtr);
  frameEl.addEventListener('pointercancel', endPtr);

  // Desktop mouse wheel zoom inside frame
  frameEl.addEventListener('wheel', (e) => {
    e.preventDefault();
    const clip = getActiveClipAtPlayhead();
    if (!clip) return;
    setVideoFrameSelected(true);
    const cur = Number(clip.scale) || 1;
    const step = e.deltaY < 0 ? 0.1 : -0.1;
    setClipTransform(clip, { scale: cur + step });
  }, { passive: false });

  // Tap on black sidebars outside video frame deselects border
  vpEl.addEventListener('pointerdown', (e) => {
    if (e.target === vpEl && state.videoFrameSelected) {
      setVideoFrameSelected(false);
    }
  });

  // 4 Corner Handles: drag outward = zoom in, inward = zoom out!
  $$('.vs-corner').forEach((corner) => {
    corner.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      pauseTimeline();
      const clip = getActiveClipAtPlayhead();
      if (!clip) return;
      const rect = $('#overlayStage').getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const startR = Math.max(16, Math.hypot(e.clientX - cx, e.clientY - cy));
      const origScale = Number(clip.scale) || 1;

      const onMove = (ev) => {
        ev.preventDefault();
        const curR = Math.max(12, Math.hypot(ev.clientX - cx, ev.clientY - cy));
        setClipTransform(clip, { scale: origScale * (curR / startR) });
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
      };
      window.addEventListener('pointermove', onMove, { passive: false });
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    });
  });

  // Floating HUD buttons
  $('#hudZoomIn').addEventListener('click', (e) => {
    e.stopPropagation();
    const clip = getActiveClipAtPlayhead();
    if (clip) setClipTransform(clip, { scale: (Number(clip.scale) || 1) + 0.15 });
  });
  $('#hudZoomOut').addEventListener('click', (e) => {
    e.stopPropagation();
    const clip = getActiveClipAtPlayhead();
    if (clip) setClipTransform(clip, { scale: (Number(clip.scale) || 1) - 0.15 });
  });
  $('#hudZoomReset').addEventListener('click', (e) => {
    e.stopPropagation();
    const clip = getActiveClipAtPlayhead();
    if (clip) {
      setClipTransform(clip, { scale: 1, panX: 0, panY: 0 });
      toast('화면을 100% 원본 크기로 초기화했습니다.');
    }
  });
  $('#hudZoomDone').addEventListener('click', (e) => {
    e.stopPropagation();
    setVideoFrameSelected(false);
  });

  // Edit panel zoom controls
  $('#clipZoomSlider').addEventListener('input', (e) => {
    const clip = getActiveClipAtPlayhead();
    if (!clip) return;
    setVideoFrameSelected(true);
    setClipTransform(clip, { scale: Number(e.target.value) });
  });
  $('#toggleFrameSelectBtn').addEventListener('click', () => {
    setVideoFrameSelected(!state.videoFrameSelected);
  });
  $('#resetClipZoomBtn').addEventListener('click', () => {
    const clip = getActiveClipAtPlayhead();
    if (!clip) return;
    setClipTransform(clip, { scale: 1, panX: 0, panY: 0 });
    toast('선택 클립 화면을 100%로 초기화했습니다.');
  });
  $('#applyZoomAllBtn').addEventListener('click', () => {
    const clip = getActiveClipAtPlayhead();
    if (!clip) return;
    pushUndoSnapshot('전체 화면 확대 적용');
    invalidateStandbyPrebuffer();
    const s = Number(clip.scale) || 1;
    const px = Number(clip.panX) || 0;
    const py = Number(clip.panY) || 0;
    state.clips.forEach((c) => {
      c.scale = s;
      c.panX = px;
      c.panY = py;
    });
    scheduleSave();
    toast(`전체 클립에 화면 확대(${Math.round(s * 100)}%)·위치를 적용했습니다!`);
  });
})();

// ── BOOT ──
initFonts();
syncEngineUi();
loadProjects();
