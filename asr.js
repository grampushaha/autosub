// Client-side Multi-Clip Audio Extraction + RMS Sound Activity Detection (VAD)
// + Dual AI Whisper Engine (Groq API + On-Device Transformers.js)
// + Korean Meaning-Unit Subtitle Cue Splitter (Sound-Active-Only)

export const DEFAULT_CUE_STYLE = {
  font: 'Pretendard-ExtraBold.otf',
  size: 58,
  color: '#FFFFFF',
  stroke_color: '#000000',
  stroke_width: 0.08,
  bg_enabled: false,
  bg_color: '#000000',
  bg_alpha: 0.55,
  x: 0.5,
  y: 0.73,
};

const FILLER = new Set(['어', '음', '아', '흠', '호', '흐', '으', '엄', '어어', '음음', '으음']);
const NEVER = new Set([
  '잘', '좀', '더', '되게', '진짜', '너무', '다', '꽤', '조금', '가장', '아주', '정말', '막', '그냥',
  '이렇게', '저렇게', '그렇게', '이런', '그런', '저런', '이', '그', '저', '한', '두', '세', '네',
  '제', '내', '약간', '특히', '바로', '먼저', '자', '와', '아', '오', '야', '또', '역시', '이제',
  '일단', '여기', '거의', '훨씬', '확실히', '어떤', '무슨', '모든', '각', '몇', '첫', '다른', '같은',
]);
const ATTR_END = [
  '하는', '되는', '있는', '없는', '않는', '같은', '다른', '어떤', '이런', '그런', '저런', '던',
  '좋은', '많은', '작은', '높은', '낮은', '싶은', '받은', '만든', '만드는', '나오는', '보는',
  '주는', '가는', '오는', '쓰는', '먹는', '아는', '모르는', '하신', '되신',
];
const NOT_END = ['보다', '까지', '부터', '처럼', '만큼', '니까', '는데', '아까', '지금', '먼저'];
const HALLU_PART = ['시청해주셔서', '구독과좋아요', '배달의민족', '다음영상에서만나', '자막제공', 'MBC뉴스', '이덕영입니다', '한글자막'];

function normText(s) {
  return String(s || '').replace(/[^0-9A-Za-z가-힣]/g, '');
}
function isHallucination(s) {
  const n = normText(s);
  return n ? HALLU_PART.some((h) => n.includes(h)) : false;
}
function bare(t) {
  return t.replace(/[.,?!…~]+$/, '');
}
function isEnd(t) {
  if (/[.?!]$/.test(t)) return true;
  const b = bare(t);
  if (b.length < 2 || NEVER.has(b) || NOT_END.some((x) => b.endsWith(x))) return false;
  return /(요|다|죠|까|네)$/.test(b);
}
function breakScore(t) {
  const b = bare(t);
  if (NEVER.has(b) || b.length < 2 || ATTR_END.some((x) => b.endsWith(x))) return 0;
  if (t.endsWith(',')) return 3;
  if (['는데', '지만', '니까', '어서', '아서', '해서', '하고', '이고', '면서', '거든요', '는데요'].some((x) => b.endsWith(x))) return 3;
  if (/(고|며|면|서)$/.test(b)) return 2.5;
  if (['에서', '으로', '한테', '에게', '이랑', '보다'].some((x) => b.endsWith(x))) return 1.6;
  if (/(은|는|이|가|을|를|로|에|과|와|랑|도)$/.test(b)) return 1.5;
  return 0;
}
function clen(ws) {
  return ws.map((x) => x[2]).join(' ').length;
}
function splitLong(st, maxc, hard) {
  if (clen(st) <= maxc) return [st];
  let best = null;
  for (let k = 1; k < st.length; k++) {
    const l = clen(st.slice(0, k));
    const r = clen(st.slice(k));
    if (l < 4 || r < 4) continue;
    const sc = breakScore(st[k - 1][2]);
    if (sc <= 0) continue;
    const val = sc * 10 - Math.abs(l - r) * 0.35 - (Math.max(l, r) > hard ? 8 : 0);
    if (!best || val > best[0]) best = [val, k];
  }
  let k;
  if (!best) {
    if (clen(st) <= hard) return [st];
    const ks = [];
    for (let i = 1; i < st.length; i++) {
      const b = bare(st[i - 1][2]);
      if (!NEVER.has(b) && !ATTR_END.some((x) => b.endsWith(x)) && clen(st.slice(0, i)) >= 4 && clen(st.slice(i)) >= 4) {
        ks.push(i);
      }
    }
    if (!ks.length) return [st];
    k = ks.reduce((a, b) => (Math.abs(clen(st.slice(0, a)) - clen(st.slice(a))) <= Math.abs(clen(st.slice(0, b)) - clen(st.slice(b))) ? a : b));
  } else {
    k = best[1];
  }
  return [...splitLong(st.slice(0, k), maxc, hard), ...splitLong(st.slice(k), maxc, hard)];
}

// ── RMS SOUND ACTIVITY DETECTION (10ms FRAME VAD) ──
export function analyzeSoundActivity(pcmFloat, sampleRate = 16000) {
  const frameSec = 0.01; // 10ms per frame
  const hop = Math.max(1, Math.round(sampleRate * frameSec));
  const numFrames = Math.max(1, Math.floor((pcmFloat?.length || 0) / hop));
  const rms = new Float32Array(numFrames);

  let peak = 0;
  for (let f = 0; f < numFrames; f++) {
    const start = f * hop;
    const end = Math.min(pcmFloat.length, start + hop);
    let sumSq = 0;
    for (let i = start; i < end; i++) {
      const v = pcmFloat[i];
      sumSq += v * v;
    }
    const val = Math.sqrt(sumSq / Math.max(1, end - start));
    rms[f] = val;
    if (val > peak) peak = val;
  }

  // Compute adaptive noise floor (18th percentile of non-zero frames)
  const sampleStep = Math.max(1, Math.floor(numFrames / 4000));
  const sampled = [];
  for (let i = 0; i < numFrames; i += sampleStep) sampled.push(rms[i]);
  sampled.sort((a, b) => a - b);
  const p18 = sampled[Math.floor(sampled.length * 0.18)] || 0;
  const p85 = sampled[Math.floor(sampled.length * 0.85)] || peak;

  // Threshold sits cleanly above ambient noise floor while catching soft Korean syllables
  const threshold = Math.max(0.008, Math.min(p85 * 0.28, Math.max(p18 * 2.4 + 0.004, peak * 0.055)));
  const mask = new Uint8Array(numFrames);
  for (let i = 0; i < numFrames; i++) {
    mask[i] = rms[i] >= threshold ? 1 : 0;
  }

  // Bridge short consonant/plosive micro-gaps (<= 110ms) inside words
  const maxBridgeFrames = 11;
  let i = 0;
  while (i < numFrames) {
    if (mask[i] === 0) {
      let j = i;
      while (j < numFrames && mask[j] === 0) j++;
      if (i > 0 && j < numFrames && j - i <= maxBridgeFrames) {
        for (let k = i; k < j; k++) mask[k] = 1;
      }
      i = j;
    } else {
      i++;
    }
  }

  // Remove isolated tiny clicks/pops (<= 30ms)
  const minRunFrames = 3;
  i = 0;
  while (i < numFrames) {
    if (mask[i] === 1) {
      let j = i;
      while (j < numFrames && mask[j] === 1) j++;
      if (j - i < minRunFrames) {
        for (let k = i; k < j; k++) mask[k] = 0;
      }
      i = j;
    } else {
      i++;
    }
  }

  // Downsampled waveform peaks (20 bars/sec) for timeline visualization
  const barsPerSec = 20;
  const framesPerBar = Math.max(1, Math.round(1 / (frameSec * barsPerSec)));
  const numBars = Math.max(1, Math.ceil(numFrames / framesPerBar));
  const peaks = new Float32Array(numBars);
  const norm = peak > 0.001 ? peak : 1;
  for (let b = 0; b < numBars; b++) {
    let m = 0;
    const fs = b * framesPerBar;
    const fe = Math.min(numFrames, fs + framesPerBar);
    for (let f = fs; f < fe; f++) {
      if (rms[f] > m) m = rms[f];
    }
    peaks[b] = Math.min(1, m / norm);
  }

  return { mask, rms, frameSec, threshold, peak, peaks, barsPerSec };
}

// Tighten a [st, en] range to strictly match active sound frames; returns null if completely silent
function clampRangeToSound(st, en, soundInfo, duration) {
  if (!soundInfo || !soundInfo.mask || !soundInfo.mask.length || soundInfo.peak < 0.004) {
    return [st, en];
  }
  const { mask, frameSec } = soundInfo;
  const n = mask.length;
  // Search slightly wider (±40ms) around ASR boundaries to catch true onset/offset
  const sIdx = Math.max(0, Math.min(n - 1, Math.floor((st - 0.04) / frameSec)));
  const eIdx = Math.max(sIdx, Math.min(n - 1, Math.ceil((en + 0.04) / frameSec)));

  let first = -1;
  let last = -1;
  let activeCount = 0;
  for (let f = sIdx; f <= eIdx; f++) {
    if (mask[f]) {
      if (first < 0) first = f;
      last = f;
      activeCount++;
    }
  }
  // Drop hallucinated cues over pure silence (< 40ms of sound)
  if (first < 0 || activeCount < 4) return null;

  const trimmedStart = Math.max(0, first * frameSec - 0.02);
  const trimmedEnd = Math.min(duration || 9999, (last + 1) * frameSec + 0.04);
  if (trimmedEnd - trimmedStart < 0.08) return null;
  return [trimmedStart, trimmedEnd];
}

// Split a single cue if it spans an internal silent gap >= minGapSec
function splitRangeOnInternalSilence(st, en, text, soundInfo, minGapSec = 0.35) {
  if (!soundInfo || !soundInfo.mask || soundInfo.peak < 0.004) return [[st, en, text]];
  const { mask, frameSec } = soundInfo;
  const n = mask.length;
  const sIdx = Math.max(0, Math.min(n - 1, Math.floor(st / frameSec)));
  const eIdx = Math.max(sIdx, Math.min(n - 1, Math.ceil(en / frameSec)));
  const minGapFrames = Math.round(minGapSec / frameSec);

  // Collect contiguous sound runs inside [sIdx, eIdx] separated by >= minGapSec silence
  const runs = [];
  let curStart = -1;
  let curEnd = -1;
  let silentCount = 0;

  for (let f = sIdx; f <= eIdx; f++) {
    if (mask[f]) {
      if (curStart < 0) {
        curStart = f;
        curEnd = f;
      } else if (silentCount >= minGapFrames) {
        runs.push([curStart * frameSec, (curEnd + 1) * frameSec]);
        curStart = f;
        curEnd = f;
      } else {
        curEnd = f;
      }
      silentCount = 0;
    } else if (curStart >= 0) {
      silentCount++;
    }
  }
  if (curStart >= 0) {
    runs.push([curStart * frameSec, (curEnd + 1) * frameSec]);
  }

  const validRuns = runs.filter(([a, b]) => b - a >= 0.08);
  if (validRuns.length <= 1) {
    if (validRuns.length === 1) return [[validRuns[0][0], validRuns[0][1], text]];
    return [];
  }

  // Distribute words proportionally across active sound runs
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length < validRuns.length) {
    // Keep only the longest sound run if there's only 1 word
    const longest = validRuns.reduce((a, b) => (b[1] - b[0] > a[1] - a[0] ? b : a));
    return [[longest[0], longest[1], text]];
  }

  const totalRunDur = validRuns.reduce((acc, r) => acc + (r[1] - r[0]), 0);
  const out = [];
  let wCursor = 0;
  validRuns.forEach(([ra, rb], idx) => {
    const remainingRuns = validRuns.length - idx;
    let take;
    if (idx === validRuns.length - 1) {
      take = words.length - wCursor;
    } else {
      const share = Math.max(1, Math.round(((rb - ra) / totalRunDur) * words.length));
      take = Math.min(words.length - wCursor - (remainingRuns - 1), share);
    }
    const slice = words.slice(wCursor, wCursor + take).join(' ').trim();
    wCursor += take;
    if (slice) out.push([ra, rb, slice]);
  });
  return out;
}

// Re-tighten an existing cue list against soundInfo (also callable from UI button!)
export function trimCuesToSound(cues, soundInfo, duration) {
  if (!soundInfo || !soundInfo.mask || soundInfo.peak < 0.004) return cues;
  const out = [];
  for (const c of cues) {
    const clamped = clampRangeToSound(c.start, c.end, soundInfo, duration);
    if (!clamped) continue;
    const parts = splitRangeOnInternalSilence(clamped[0], clamped[1], c.text, soundInfo, 0.38);
    for (const [a, b, txt] of parts) {
      out.push({
        ...c,
        id: out.length === 0 || parts.length === 1 ? c.id : Math.random().toString(36).slice(2, 12),
        start: Number(a.toFixed(2)),
        end: Number(b.toFixed(2)),
        text: txt,
      });
    }
  }
  // Prevent overlaps cleanly without stretching into silence
  out.sort((a, b) => a.start - b.start);
  for (let i = 0; i < out.length; i++) {
    if (i + 1 < out.length && out[i].end > out[i + 1].start - 0.02) {
      out[i].end = Number(Math.max(out[i].start + 0.08, out[i + 1].start - 0.02).toFixed(2));
    }
    out[i].z = i;
  }
  return out;
}

export function buildCuesFromWords(words, duration, isPortrait = true, { soundInfo = null, soundOnly = true } = {}) {
  const maxc = isPortrait ? 15 : 26;
  const oneLine = maxc + 2;
  const hard = maxc + 6;

  const cleaned = words
    .map(([a, b, w]) => [Number(a) || 0, Number(b) || 0, String(w || '').trim()])
    .filter((x) => x[2] && !FILLER.has(x[2].replace(/[.,?!]+$/, '')));

  // When soundOnly is true, break sentences on shorter pauses (> 0.45s) so silent gaps never stay covered
  const pauseBreak = soundOnly ? 0.45 : 1.6;
  const sents = [];
  let cur = [];
  for (const w of cleaned) {
    if (cur.length && (isEnd(cur[cur.length - 1][2]) || w[0] - cur[cur.length - 1][1] > pauseBreak)) {
      sents.push(cur);
      cur = [];
    }
    cur.push(w);
  }
  if (cur.length) sents.push(cur);

  const chunks = [];
  for (const st of sents) {
    if (clen(st) <= oneLine) chunks.push(st);
    else chunks.push(...splitLong(st, maxc, hard));
  }

  const mergeGapMax = soundOnly ? 0.25 : 0.45;
  const merged = [];
  for (const c of chunks) {
    const prev = merged[merged.length - 1];
    if (prev && clen(c) <= 4 && c[0][0] - prev[prev.length - 1][1] < mergeGapMax && clen(prev) + clen(c) + 1 <= hard) {
      merged[merged.length - 1] = [...prev, ...c];
    } else {
      merged.push(c);
    }
  }

  const raw = [];
  for (const c of merged) {
    let txt = c.map((x) => x[2]).join(' ').trim().replace(/\s+([,.?!%])/g, '$1').replace(/[.,]+$/, '');
    if (!txt || isHallucination(txt)) continue;
    // Strict start/end without artificial padding when soundOnly is enabled
    let st = Math.max(0, c[0][0] + (soundOnly ? 0.0 : 0.05));
    let en = Math.min(duration || 9999, c[c.length - 1][1] + (soundOnly ? 0.04 : 0.18));

    if (soundOnly && soundInfo) {
      const clamped = clampRangeToSound(st, en, soundInfo, duration);
      if (!clamped) continue;
      const parts = splitRangeOnInternalSilence(clamped[0], clamped[1], txt, soundInfo, 0.35);
      for (const p of parts) raw.push(p);
    } else {
      raw.push([st, en, txt]);
    }
  }

  for (let i = 0; i < raw.length; i++) {
    if (i + 1 < raw.length) {
      const nxt = raw[i + 1][0];
      if (raw[i][1] > nxt - 0.02) {
        raw[i][1] = Math.max(raw[i][0] + 0.08, nxt - 0.02);
      }
    }
    // Only stretch minimum duration if soundOnly is OFF (never extend into silence when soundOnly is ON!)
    if (!soundOnly && raw[i][1] - raw[i][0] < 0.6) {
      const cap = i + 1 >= raw.length ? (duration || raw[i][0] + 1) : raw[i + 1][0] - 0.02;
      raw[i][1] = Math.min(cap, raw[i][0] + 0.6);
    }
  }

  const defaultY = isPortrait ? 0.73 : 0.84;
  return raw
    .filter((r) => r[1] - r[0] > 0.08)
    .map(([st, en, txt], idx) => ({
      ...DEFAULT_CUE_STYLE,
      id: Math.random().toString(36).slice(2, 12),
      start: Number(st.toFixed(2)),
      end: Number(en.toFixed(2)),
      text: txt,
      y: defaultY,
      z: idx,
    }));
}

export function buildCuesFromSegments(segments, duration, isPortrait = true, opts = {}) {
  const words = [];
  for (const seg of segments) {
    const st = Number(seg.start ?? seg.timestamp?.[0] ?? 0);
    const en = Number(seg.end ?? seg.timestamp?.[1] ?? (st + 2.0));
    const txt = String(seg.text || '').trim();
    if (!txt || isHallucination(txt)) continue;
    const toks = txt.split(/\s+/).filter(Boolean);
    const span = Math.max(0.15, en - st);
    toks.forEach((tok, i) => {
      words.push([st + (span * i) / toks.length, st + (span * (i + 1)) / toks.length, tok]);
    });
  }
  return buildCuesFromWords(words, duration, isPortrait, opts);
}

// ── Decode single blob safely (returns null if video has no audio track) ──
async function decodeBlobAudio(blob) {
  const arrBuf = await blob.arrayBuffer();
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  const ctx = new AudioCtx();
  try {
    const decoded = await ctx.decodeAudioData(arrBuf.slice(0));
    await ctx.close();
    return decoded;
  } catch {
    await ctx.close();
    return null;
  }
}

// ── Extract 16kHz Mono Audio across ALL merged clips (respecting srcStart..srcEnd & speed) ──
export async function extractTimelineAudio16k(clips, mediaMap, onProgress = () => {}) {
  onProgress('타임라인 영상에서 음성 트랙 합치는 중...');
  const targetRate = 16000;

  // Decode each unique media blob once
  const decodedCache = new Map();
  for (const clip of clips) {
    if (!decodedCache.has(clip.mediaId)) {
      const m = mediaMap.get(clip.mediaId);
      if (m?.blob) {
        decodedCache.set(clip.mediaId, await decodeBlobAudio(m.blob));
      } else {
        decodedCache.set(clip.mediaId, null);
      }
    }
  }

  let totalDur = 0;
  const plan = clips.map((clip) => {
    const spd = Math.max(0.5, Math.min(10, Number(clip.speed) || 1));
    const srcDur = Math.max(0.05, Number(clip.srcEnd) - Number(clip.srcStart));
    const outDur = srcDur / spd;
    const startAt = totalDur;
    totalDur += outDur;
    return { clip, spd, srcDur, outDur, startAt };
  });

  if (totalDur <= 0.05) {
    const empty = new Float32Array(targetRate);
    return { pcmFloat: empty, wavBlob: encodeWav16(empty, targetRate), duration: 1, soundInfo: analyzeSoundActivity(empty, targetRate), hasAudio: false };
  }

  const length = Math.max(1, Math.ceil(totalDur * targetRate));
  const offline = new OfflineAudioContext(1, length, targetRate);
  let hasAudio = false;

  for (const item of plan) {
    const buf = decodedCache.get(item.clip.mediaId);
    if (!buf) continue;
    const offset = Math.max(0, Math.min(buf.duration - 0.01, Number(item.clip.srcStart) || 0));
    const avail = Math.max(0.01, Math.min(buf.duration - offset, item.srcDur));
    if (avail <= 0.01) continue;
    const src = offline.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = item.spd;
    src.connect(offline.destination);
    src.start(item.startAt, offset, avail);
    hasAudio = true;
  }

  const rendered = await offline.startRendering();
  const pcmFloat = rendered.getChannelData(0);
  const soundInfo = analyzeSoundActivity(pcmFloat, targetRate);
  const wavBlob = encodeWav16(pcmFloat, targetRate);
  return { pcmFloat, wavBlob, duration: totalDur, soundInfo, hasAudio };
}

export async function extractAudio16k(file, onProgress = () => {}) {
  const decoded = await decodeBlobAudio(file);
  if (!decoded) {
    throw new Error('영상의 오디오를 디코딩하지 못했습니다. MP4/MOV 형식인지 확인해 주세요.');
  }
  const targetRate = 16000;
  const length = Math.max(1, Math.ceil(decoded.duration * targetRate));
  const offline = new OfflineAudioContext(1, length, targetRate);
  const src = offline.createBufferSource();
  src.buffer = decoded;
  src.connect(offline.destination);
  src.start(0);
  const rendered = await offline.startRendering();
  const pcmFloat = rendered.getChannelData(0);
  const soundInfo = analyzeSoundActivity(pcmFloat, targetRate);
  const wavBlob = encodeWav16(pcmFloat, targetRate);
  return { pcmFloat, wavBlob, duration: decoded.duration, soundInfo };
}

function encodeWav16(samples, sampleRate) {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buf);
  const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  let off = 44;
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    off += 2;
  }
  return new Blob([buf], { type: 'audio/wav' });
}

// ── Engine 1: Groq Free Whisper API (whisper-large-v3-turbo, ~1s!) ──
export async function transcribeWithGroq(
  wavBlob,
  { apiKey, prompt = '', duration, isPortrait, soundInfo = null, soundOnly = true },
  onProgress = () => {}
) {
  if (!apiKey || !apiKey.trim()) {
    throw new Error('Groq API 키가 필요합니다. 설정에서 무료 키를 입력하거나 기기 내 AI 모드를 선택하세요.');
  }
  if (wavBlob.size > 24.5 * 1024 * 1024) {
    throw new Error('오디오가 25MB(약 13분)를 초과합니다. 13분 이하 영상으로 나눠 작업해 주세요.');
  }
  onProgress('Groq Whisper (large-v3-turbo) 초고속 인식 중...');
  const fd = new FormData();
  fd.append('file', wavBlob, 'audio.wav');
  fd.append('model', 'whisper-large-v3-turbo');
  fd.append('language', 'ko');
  fd.append('response_format', 'verbose_json');
  fd.append('timestamp_granularities[]', 'word');
  fd.append('timestamp_granularities[]', 'segment');
  if (prompt.trim()) fd.append('prompt', prompt.trim());

  const res = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey.trim()}` },
    body: fd,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data?.error?.message || `Groq 오류 (${res.status})`;
    throw new Error(`Groq 인식 실패: ${msg}`);
  }
  if (Array.isArray(data.words) && data.words.length > 0) {
    const words = data.words.map((w) => [w.start, w.end, w.word]);
    return buildCuesFromWords(words, duration, isPortrait, { soundInfo, soundOnly });
  }
  if (Array.isArray(data.segments) && data.segments.length > 0) {
    return buildCuesFromSegments(data.segments, duration, isPortrait, { soundInfo, soundOnly });
  }
  return [];
}

// ── Engine 2: Zero-API-Key On-Device Browser Whisper (Transformers.js v3) ──
let _localPipelines = {};

export async function transcribeOnDevice(
  pcmFloat,
  { modelId = 'Xenova/whisper-base', duration, isPortrait, soundInfo = null, soundOnly = true },
  onProgress = () => {}
) {
  onProgress('기기 내 AI 엔진 불러오는 중 (최초 1회 다운로드)...');
  const { pipeline, env } = await import('https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.4.2');
  env.allowLocalModels = false;

  if (!_localPipelines[modelId]) {
    _localPipelines[modelId] = await pipeline('automatic-speech-recognition', modelId, {
      dtype: 'q8',
      progress_callback: (p) => {
        if (p?.status === 'progress' && typeof p.progress === 'number') {
          onProgress(`기기 내 AI 모델 다운로드 중... ${Math.round(p.progress)}%`);
        }
      },
    });
  }

  onProgress('기기 내 AI가 음성을 자막으로 변환 중...');
  const asr = _localPipelines[modelId];
  const out = await asr(pcmFloat, {
    language: 'korean',
    task: 'transcribe',
    return_timestamps: true,
    chunk_length_s: 30,
    stride_length_s: 5,
  });

  const chunks = Array.isArray(out?.chunks) ? out.chunks : [];
  if (chunks.length) {
    const segs = chunks.map((ch) => ({
      start: ch.timestamp?.[0] ?? 0,
      end: ch.timestamp?.[1] ?? duration,
      text: ch.text || '',
    }));
    return buildCuesFromSegments(segs, duration, isPortrait, { soundInfo, soundOnly });
  }
  if (out?.text?.trim()) {
    return buildCuesFromSegments([{ start: 0, end: duration, text: out.text.trim() }], duration, isPortrait, { soundInfo, soundOnly });
  }
  return [];
}
