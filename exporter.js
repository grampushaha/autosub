// Client-side Multi-Clip + Speed (0.5x~10x) + WYSIWYG Canvas 2D Subtitle Compositor
// + MediaRecorder MP4/WebM Exporter + SRT Generator

export function fontCssName(file) {
  return 'ASFont_' + String(file || '').replace(/[^a-zA-Z0-9]/g, '_');
}

function hexRgba(hex, alpha) {
  const h = String(hex || '#000000').replace('#', '');
  const r = parseInt(h.slice(0, 2), 16) || 0;
  const g = parseInt(h.slice(2, 4), 16) || 0;
  const b = parseInt(h.slice(4, 6), 16) || 0;
  return `rgba(${r},${g},${b},${alpha})`;
}

function wrapLine(ctx, text, maxW) {
  if (!maxW || ctx.measureText(text).width <= maxW) return [text];
  const words = text.split(' ');
  const out = [];
  let cur = '';
  for (const wd of words) {
    const cand = cur ? `${cur} ${wd}` : wd;
    if (cur && ctx.measureText(cand).width > maxW) {
      out.push(cur);
      cur = wd;
    } else {
      cur = cand;
    }
  }
  if (cur) out.push(cur);

  const final = [];
  for (const seg of out) {
    if (ctx.measureText(seg).width <= maxW) {
      final.push(seg);
    } else {
      let buf = '';
      for (const ch of seg) {
        if (buf && ctx.measureText(buf + ch).width > maxW) {
          final.push(buf);
          buf = ch;
        } else {
          buf += ch;
        }
      }
      if (buf) final.push(buf);
    }
  }
  return final.length ? final : [text];
}

function drawCueOnCanvas(ctx, cue, W, H) {
  const ref = Math.min(W, H);
  const px = Math.max(14, Math.round(Number(cue.size || 58) * (ref / 1080)));
  const maxW = Math.round(W * 0.88);

  ctx.save();
  ctx.font = `800 ${px}px '${fontCssName(cue.font)}', sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.miterLimit = 2;

  const lines = [];
  for (const rl of String(cue.text || '').split('\n')) {
    lines.push(...wrapLine(ctx, rl, maxW));
  }
  if (!lines.length) {
    ctx.restore();
    return;
  }

  const lineH = Math.round(px * 1.3);
  const blockH = lines.length * lineH;
  const blockW = Math.max(...lines.map((l) => ctx.measureText(l).width));
  const cx = Number(cue.x ?? 0.5) * W;
  const cy = Number(cue.y ?? 0.73) * H;

  if (cue.bg_enabled && Number(cue.bg_alpha ?? 0.55) > 0.01) {
    const padX = Math.max(12, Math.round(px * 0.44));
    const padY = Math.max(8, Math.round(px * 0.26));
    const rad = Math.max(8, Math.round(px * 0.28));
    const rx = cx - blockW / 2 - padX;
    const ry = cy - blockH / 2 - padY;
    const rw = blockW + padX * 2;
    const rh = blockH + padY * 2;
    ctx.fillStyle = hexRgba(cue.bg_color || '#000000', Number(cue.bg_alpha ?? 0.55));
    ctx.beginPath();
    if (ctx.roundRect) {
      ctx.roundRect(rx, ry, rw, rh, rad);
    } else {
      ctx.rect(rx, ry, rw, rh);
    }
    ctx.fill();
  }

  const swRatio = Number(cue.stroke_width ?? 0.08);
  const strokePx = swRatio > 0.001 ? Math.max(2, px * swRatio * 2.0) : 0;

  lines.forEach((line, idx) => {
    const ly = cy - blockH / 2 + lineH * (idx + 0.5);
    if (strokePx > 0) {
      ctx.strokeStyle = cue.stroke_color || '#000000';
      ctx.lineWidth = strokePx;
      ctx.strokeText(line, cx, ly);
    }
    ctx.fillStyle = cue.color || '#FFFFFF';
    ctx.fillText(line, cx, ly);
  });

  ctx.restore();
}

function drawVideoContain(ctx, vid, outW, outH) {
  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, outW, outH);
  const vw = vid.videoWidth || outW;
  const vh = vid.videoHeight || outH;
  if (!vw || !vh) return;
  const scale = Math.min(outW / vw, outH / vh);
  const dw = vw * scale;
  const dh = vh * scale;
  const dx = (outW - dw) / 2;
  const dy = (outH - dh) / 2;
  ctx.drawImage(vid, dx, dy, dw, dh);
}

function pickRecorderMime() {
  const cands = [
    { mime: 'video/mp4;codecs=avc1.42E01E,mp4a.40.2', ext: 'mp4' },
    { mime: 'video/mp4;codecs=avc1,mp4a.40.2', ext: 'mp4' },
    { mime: 'video/mp4', ext: 'mp4' },
    { mime: 'video/webm;codecs=vp9,opus', ext: 'webm' },
    { mime: 'video/webm;codecs=vp8,opus', ext: 'webm' },
    { mime: 'video/webm', ext: 'webm' },
  ];
  for (const c of cands) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(c.mime)) {
      return c;
    }
  }
  return { mime: '', ext: 'webm' };
}

async function decodeAudioSafe(blob) {
  try {
    const arrBuf = await blob.arrayBuffer();
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    const ctx = new AudioCtx();
    const decoded = await ctx.decodeAudioData(arrBuf.slice(0));
    await ctx.close();
    return decoded;
  } catch {
    return null;
  }
}

async function buildMasterAudioBuffer(plan, mediaMap, totalDur, { boostAudio = false, muteHighSpeed = true }) {
  const sr = 44100;
  const decodedCache = new Map();
  let anyAudio = false;

  for (const item of plan) {
    if (!decodedCache.has(item.clip.mediaId)) {
      const m = mediaMap.get(item.clip.mediaId);
      const buf = m?.blob ? await decodeAudioSafe(m.blob) : null;
      decodedCache.set(item.clip.mediaId, buf);
      if (buf) anyAudio = true;
    }
  }
  if (!anyAudio) return null;

  const length = Math.max(1, Math.ceil(totalDur * sr));
  const offline = new OfflineAudioContext(2, length, sr);
  const masterGain = offline.createGain();
  masterGain.gain.value = boostAudio ? 1.55 : 1.0;
  masterGain.connect(offline.destination);

  for (const item of plan) {
    if (muteHighSpeed && item.spd > 4.0) continue;
    const buf = decodedCache.get(item.clip.mediaId);
    if (!buf) continue;
    const offset = Math.max(0, Math.min(buf.duration - 0.01, item.srcStart));
    const avail = Math.max(0.01, Math.min(buf.duration - offset, item.srcEnd - item.srcStart));
    if (avail <= 0.01) continue;
    const src = offline.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = item.spd;
    src.connect(masterGain);
    src.start(item.tlStart, offset, avail);
  }

  return await offline.startRendering();
}

function loadVideoElement(url) {
  return new Promise((resolve, reject) => {
    const v = document.createElement('video');
    v.src = url;
    v.muted = true;
    v.playsInline = true;
    v.crossOrigin = 'anonymous';
    v.preload = 'auto';
    v.onloadeddata = () => resolve(v);
    v.onerror = () => reject(new Error('내보내기용 클립 영상을 불러올 수 없습니다.'));
    v.load();
  });
}

function seekVideoTo(v, sec) {
  return new Promise((resolve) => {
    const target = Math.max(0, Math.min(Math.max(0, (v.duration || 0) - 0.01), sec));
    if (Math.abs((v.currentTime || 0) - target) < 0.025 && v.readyState >= 2) {
      resolve();
      return;
    }
    let done = false;
    const fin = () => {
      if (done) return;
      done = true;
      v.removeEventListener('seeked', fin);
      clearTimeout(t);
      resolve();
    };
    const t = setTimeout(fin, 450);
    v.addEventListener('seeked', fin, { once: true });
    try {
      v.currentTime = target;
    } catch {
      fin();
    }
  });
}

export async function exportTimelineInBrowser(
  clips,
  mediaMap,
  cues,
  { width = 720, height = 1280, quality = 'original', boostAudio = false, muteHighSpeed = true },
  onProgress = () => {}
) {
  if (!clips || !clips.length) {
    throw new Error('내보낼 영상 클립이 없습니다.');
  }
  await document.fonts.ready;
  onProgress(2, 0, 1, '클립 및 오디오 준비 중...');

  // Build sequential timeline plan
  let totalDur = 0;
  const plan = clips.map((clip) => {
    const spd = Math.max(0.5, Math.min(10.0, Number(clip.speed) || 1));
    const srcStart = Math.max(0, Number(clip.srcStart) || 0);
    const srcEnd = Math.max(srcStart + 0.05, Number(clip.srcEnd) || srcStart + 1);
    const outDur = (srcEnd - srcStart) / spd;
    const tlStart = totalDur;
    const tlEnd = tlStart + outDur;
    totalDur = tlEnd;
    return { clip, spd, srcStart, srcEnd, outDur, tlStart, tlEnd };
  });

  // Output resolution
  let outW = width || 720;
  let outH = height || 1280;
  if (quality === '720p' && Math.min(outW, outH) > 720) {
    if (outH >= outW) {
      outW = 720;
      outH = Math.round((720 * height) / width / 2) * 2;
    } else {
      outH = 720;
      outW = Math.round((720 * width) / height / 2) * 2;
    }
  } else {
    outW = Math.floor(outW / 2) * 2;
    outH = Math.floor(outH / 2) * 2;
  }

  // Preload one hidden <video> per unique mediaId
  const videoEls = new Map();
  const tempUrls = [];
  try {
    for (const item of plan) {
      if (!videoEls.has(item.clip.mediaId)) {
        const m = mediaMap.get(item.clip.mediaId);
        if (!m?.blob) throw new Error('영상 원본 데이터를 찾을 수 없습니다.');
        const u = URL.createObjectURL(m.blob);
        tempUrls.push(u);
        const vel = await loadVideoElement(u);
        videoEls.set(item.clip.mediaId, vel);
      }
    }

    // Pre-render unified speed-adjusted master audio buffer
    onProgress(5, 0, totalDur, '통합 오디오 트랙 생성 중...');
    const masterAudioBuf = await buildMasterAudioBuffer(plan, mediaMap, totalDur, { boostAudio, muteHighSpeed });

    const canvas = document.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext('2d');

    const videoStream = canvas.captureStream(30);
    const tracks = [...videoStream.getVideoTracks()];

    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    let audioCtx = null;
    let audioSource = null;

    if (masterAudioBuf) {
      try {
        audioCtx = new AudioCtx();
        const dest = audioCtx.createMediaStreamDestination();
        audioSource = audioCtx.createBufferSource();
        audioSource.buffer = masterAudioBuf;
        audioSource.connect(dest);
        tracks.push(...dest.stream.getAudioTracks());
      } catch {
        audioCtx = null;
        audioSource = null;
      }
    }

    const combined = new MediaStream(tracks);
    const picked = pickRecorderMime();
    const recOpts = {
      videoBitsPerSecond: quality === '720p' ? 4_000_000 : 8_000_000,
      audioBitsPerSecond: 128_000,
    };
    if (picked.mime) recOpts.mimeType = picked.mime;

    const chunks = [];
    const recorder = new MediaRecorder(combined, recOpts);
    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) chunks.push(e.data);
    };

    const donePromise = new Promise((resolve, reject) => {
      recorder.onstop = () => {
        const mimeType = recorder.mimeType || picked.mime || 'video/mp4';
        const ext = mimeType.includes('mp4') ? 'mp4' : 'webm';
        const blob = new Blob(chunks, { type: mimeType });
        resolve({ blob, ext, mimeType, width: outW, height: outH, duration: totalDur });
      };
      recorder.onerror = (ev) => reject(new Error('영상 녹화 오류: ' + (ev.error?.message || '알 수 없음')));
    });

    const activeCues = cues
      .filter((c) => String(c.text || '').trim() && Number(c.end) > Number(c.start))
      .sort((a, b) => (a.z ?? 0) - (b.z ?? 0));

    // Seek first clip to its start before starting recorder
    const firstItem = plan[0];
    const firstVid = videoEls.get(firstItem.clip.mediaId);
    await seekVideoTo(firstVid, firstItem.srcStart);
    drawVideoContain(ctx, firstVid, outW, outH);

    recorder.start(250);
    if (audioCtx && audioCtx.state === 'suspended') {
      await audioCtx.resume().catch(() => {});
    }
    if (audioSource) audioSource.start(0);

    // Play each clip sequentially in exact timeline sync
    let clipIdx = 0;
    const exportStartPerf = performance.now();

    while (clipIdx < plan.length) {
      const item = plan[clipIdx];
      const vid = videoEls.get(item.clip.mediaId);

      // Pause all other videos
      for (const [mid, v] of videoEls.entries()) {
        if (mid !== item.clip.mediaId && !v.paused) v.pause();
      }

      await seekVideoTo(vid, item.srcStart);

      let nativeRateOk = true;
      try {
        vid.playbackRate = item.spd;
      } catch {
        nativeRateOk = false;
      }

      if (nativeRateOk) {
        await vid.play().catch(() => { nativeRateOk = false; });
      }

      await new Promise((resolve) => {
        let seeking = false;
        const step = () => {
          const nowTl = (performance.now() - exportStartPerf) / 1000;
          const localElapsed = nowTl - item.tlStart;
          const targetSrc = Math.min(item.srcEnd, item.srcStart + Math.max(0, localElapsed) * item.spd);

          if (!nativeRateOk) {
            if (!seeking) {
              seeking = true;
              seekVideoTo(vid, targetSrc).then(() => { seeking = false; });
            }
          } else if (!vid.seeking && Math.abs((vid.currentTime || 0) - targetSrc) > Math.max(0.35, 0.15 * item.spd)) {
            try { vid.currentTime = targetSrc; } catch { /* ignore */ }
          }

          drawVideoContain(ctx, vid, outW, outH);
          const drawT = Math.min(totalDur, Math.max(item.tlStart, nowTl));
          for (const c of activeCues) {
            if (drawT >= c.start - 0.01 && drawT <= c.end + 0.01) {
              drawCueOnCanvas(ctx, c, outW, outH);
            }
          }

          const pct = Math.min(99, Math.max(6, Math.round((drawT / totalDur) * 100)));
          onProgress(pct, drawT, totalDur, `합성 중 (${drawT.toFixed(1)}s / ${totalDur.toFixed(1)}s)`);

          if (nowTl >= item.tlEnd - 0.015 || (nativeRateOk && vid.ended)) {
            vid.pause();
            resolve();
            return;
          }
          requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      });

      clipIdx++;
    }

    if (recorder.state !== 'inactive') recorder.stop();
    const result = await donePromise;
    if (audioCtx) await audioCtx.close().catch(() => {});
    onProgress(100, totalDur, totalDur, '완료!');
    return result;
  } finally {
    for (const v of videoEls.values()) {
      v.pause();
      v.removeAttribute('src');
      v.load();
    }
    for (const u of tempUrls) URL.revokeObjectURL(u);
  }
}

function srtTs(sec) {
  const ms = Math.round(Math.max(0, sec) * 1000);
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const r = ms % 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(r).padStart(3, '0')}`;
}

export function buildSrtBlob(cues) {
  const ordered = cues
    .filter((c) => String(c.text || '').trim() && Number(c.end) > Number(c.start))
    .sort((a, b) => Number(a.start) - Number(b.start) || (a.z ?? 0) - (b.z ?? 0));
  const txt = ordered
    .map((c, i) => `${i + 1}\n${srtTs(Number(c.start))} --> ${srtTs(Number(c.end))}\n${String(c.text).trim()}\n`)
    .join('\n');
  return new Blob(['\ufeff' + txt], { type: 'application/x-subrip;charset=utf-8' });
}
