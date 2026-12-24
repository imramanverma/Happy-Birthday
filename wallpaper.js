(() => {
  'use strict';

  const SCENES = Array.isArray(window.PORTRAIT_SCENES) && window.PORTRAIT_SCENES.length > 0
    ? window.PORTRAIT_SCENES
    : (window.PORTRAIT_DATA ? [window.PORTRAIT_DATA] : []);

  if (SCENES.length === 0) {
    console.error('Portrait scene data missing.');
    return;
  }

  // Region identifiers matching build_3_scenes.py
  const R_BG     = 0;
  const R_HAIR   = 1;
  const R_FACE   = 2;
  const R_LIGHTS = 3;
  const R_BODY   = 4;

  const S_COUNT = SCENES.length;
  const BASE = SCENES[0];
  const COLS = BASE.cols;
  const ROWS = BASE.rows;
  const SRC_W = BASE.srcW;
  const SRC_H = BASE.srcH;
  const CELL_W = SRC_W / COLS;
  const CELL_H = SRC_H / ROWS;
  const RAMP = BASE.ramp;
  const RAMP_LEN = RAMP.length;
  const N = COLS * ROWS;
  const FALL_GLYPHS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]; // .,:;-~=+*!

  // Timeline (seconds) — crisp intro + exact <= 5s per photo loop
  const CIRCLE_END = 1.35;
  const PHASE1_END = 2.95;
  const TITLE_START = 2.6;
  const NAV_SHOW_AT = 3.0;
  const AUTO_INTERVAL = 3.2;
  const MORPH_DUR = 0.8;
  const TITLE_TEXT = 'Happy Birthday Bestie';

  // Canvas & contexts
  const canvas = document.getElementById('wallpaper');
  const ctx = canvas ? canvas.getContext('2d', { alpha: false, desynchronized: true }) : null;
  if (!canvas || !ctx) {
    console.error('Wallpaper canvas unavailable.');
    return;
  }

  const glowCanvas = document.createElement('canvas');
  const glowCtx = glowCanvas.getContext('2d', { alpha: true });

  // Film grain tiles (4-frame loop, zero per-frame GC)
  const GRAIN_SIZE = 160;
  const grainPatterns = [];
  if (glowCtx && typeof glowCtx.createImageData === 'function' && typeof ctx.createPattern === 'function') {
    for (let f = 0; f < 4; f++) {
      const gc = document.createElement('canvas');
      gc.width = GRAIN_SIZE;
      gc.height = GRAIN_SIZE;
      const gctx = gc.getContext('2d');
      if (!gctx) break;
      const imgData = gctx.createImageData(GRAIN_SIZE, GRAIN_SIZE);
      const d = imgData.data;
      for (let p = 0; p < d.length; p += 4) {
        const idx = (p >> 2) + f * 31337;
        const n1 = Math.sin(idx * 12.9898 + 78.233) * 43758.5453;
        const n2 = Math.sin(idx * 39.3468 + 11.135) * 24634.6345;
        const u = (n1 - Math.floor(n1)) + (n2 - Math.floor(n2)) - 1.0;
        const v = Math.max(0, Math.min(255, Math.round(128 + u * 64)));
        d[p] = v; d[p + 1] = v; d[p + 2] = v; d[p + 3] = 255;
      }
      gctx.putImageData(imgData, 0, 0);
      const pat = ctx.createPattern(gc, 'repeat');
      if (pat) grainPatterns.push(pat);
    }
  }

  function hash01(n) {
    const s = Math.sin(n * 127.1 + 311.7) * 43758.5453123;
    return s - Math.floor(s);
  }
  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
  function smoothstep(e0, e1, x) {
    const t = clamp((x - e0) / (e1 - e0), 0, 1);
    return t * t * (3 - 2 * t);
  }
  function smootherstep(e0, e1, x) {
    const t = clamp((x - e0) / (e1 - e0), 0, 1);
    return t * t * t * (t * (t * 6 - 15) + 10);
  }
  function lerp(a, b, t) { return a + (b - a) * t; }

  // =========================================================================
  // PRE-UNPACK SCENES + LOAD HD UNDERLYING PHOTOS
  // =========================================================================
  const sceneStates = SCENES.map((s) => {
    const stride = s.stride || 8;
    const d = s.data;
    const charIdx = new Uint8Array(N);
    const lum = new Uint8Array(N);
    const reg = new Uint8Array(N);
    const hw = new Float32Array(N);
    const hs = new Uint8Array(N);
    const hz = new Uint8Array(N);
    const isEdge = new Uint8Array(N);
    const cIdx = new Uint16Array(N);
    const hairEdges = [];

    for (let i = 0; i < N; i++) {
      const o = i * stride;
      charIdx[i] = d[o];
      lum[i] = d[o + 1];
      reg[i] = d[o + 2];
      hw[i] = d[o + 3] / 100;
      hs[i] = d[o + 4];
      hz[i] = d[o + 5];
      isEdge[i] = d[o + 6];
      cIdx[i] = clamp(d[o + 7], 0, s.palette.length - 1);
      if (d[o + 6] === 1) hairEdges.push(i);
    }

    const img = new Image();
    const state = {
      meta: s,
      palette: s.palette,
      charIdx,
      lum,
      reg,
      hw,
      hs,
      hz,
      isEdge,
      cIdx,
      hairEdges,
      img,
      imgReady: false,
      accentRgb: s.accentRgb || [255, 182, 207],
      auraRgb: parseRgbaRgb(s.auraColor) || s.accentRgb || [255, 182, 207],
      glowRgb: parseRgbaRgb(s.glowColor) || [255, 240, 245],
    };

    img.onload = () => { state.imgReady = true; };
    img.onerror = () => {
      state.imgReady = false;
      console.warn('Could not load image:', s.imageSrc);
    };
    img.src = s.imageSrc;
    return state;
  });

  function parseRgbaRgb(str) {
    if (!str) return null;
    const m = str.match(/(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
    return m ? [parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10)] : null;
  }

  // Max palette bucket count across all scenes
  const MAX_BUCKETS = sceneStates.reduce((mx, s) => Math.max(mx, s.palette.length), 1);

  // Grid cell base coordinates & deterministic seeds
  const baseX = new Float32Array(N);
  const baseY = new Float32Array(N);
  const seedA = new Float32Array(N);
  const seedB = new Float32Array(N);
  const seedC = new Float32Array(N);
  const normDiag = new Float32Array(N);

  const ringAngle0 = new Float32Array(N);
  const ringRadius = new Float32Array(N);
  const ringSpeed = new Float32Array(N);
  const scatterStart = new Float32Array(N);
  const lockTime = new Float32Array(N);
  const scatterP0X = new Float32Array(N);
  const scatterP0Y = new Float32Array(N);
  const scatterP1X = new Float32Array(N);
  const scatterP1Y = new Float32Array(N);

  const curOffX = new Float32Array(N);
  const curOffY = new Float32Array(N);
  const curVelX = new Float32Array(N);
  const curVelY = new Float32Array(N);

  const CIRCLE_R = Math.min(SRC_W, SRC_H) * 0.25;

  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      const i = r * COLS + c;
      const bx = (c + 0.5) * CELL_W;
      const by = (r + 0.5) * CELL_H;
      baseX[i] = bx;
      baseY[i] = by;
      normDiag[i] = (c / COLS) * 0.62 + (r / ROWS) * 0.38;

      const r1 = hash01(i * 1.13 + r * 7.3 + c * 3.1);
      const r2 = hash01(i * 2.71 + c * 11.9 + r * 1.7);
      const r3 = hash01(i * 4.37 + r * 5.9 + c * 13.3);
      seedA[i] = r1;
      seedB[i] = r2;
      seedC[i] = r3;

      const a0 = i * 2.3999632 + (r1 - 0.5) * 0.25;
      const rad = r3 > 0.85 ? CIRCLE_R * (0.48 + r2 * 0.72) : CIRCLE_R * (0.76 + r2 * 0.34);
      const spd = 2.4 + (1.0 - rad / Math.max(1, CIRCLE_R)) * 1.15 + (r3 - 0.5) * 0.4;
      const t0 = CIRCLE_END - 0.16 + r1 * 0.68;
      const dur = 1.55 + r2 * 0.68;
      const tEnd = clamp(t0 + dur, CIRCLE_END + 0.45, PHASE1_END - 0.05);
      const theta0 = a0 + spd * t0;
      const burstR = CIRCLE_R * (1.42 + r3 * 1.3);
      const burstTheta = theta0 + 0.85 + r1 * 0.78;

      ringAngle0[i] = a0;
      ringRadius[i] = rad;
      ringSpeed[i] = spd;
      scatterStart[i] = t0;
      lockTime[i] = tEnd;
      scatterP0X[i] = Math.cos(theta0) * rad;
      scatterP0Y[i] = Math.sin(theta0) * rad;
      scatterP1X[i] = Math.cos(burstTheta) * burstR;
      scatterP1Y[i] = Math.sin(burstTheta) * burstR;
    }
  }

  // Draw buckets (dual scene buffer for crisp morph crossfade)
  const INTRO_SPARKS = 140;
  const BUCKET_CAP = N + INTRO_SPARKS;
  const bucketCharA = Array.from({ length: MAX_BUCKETS }, () => new Uint8Array(BUCKET_CAP));
  const bucketXA = Array.from({ length: MAX_BUCKETS }, () => new Float32Array(BUCKET_CAP));
  const bucketYA = Array.from({ length: MAX_BUCKETS }, () => new Float32Array(BUCKET_CAP));
  const bucketCntA = new Int32Array(MAX_BUCKETS);

  const bucketCharB = Array.from({ length: MAX_BUCKETS }, () => new Uint8Array(N));
  const bucketXB = Array.from({ length: MAX_BUCKETS }, () => new Float32Array(N));
  const bucketYB = Array.from({ length: MAX_BUCKETS }, () => new Float32Array(N));
  const bucketCntB = new Int32Array(MAX_BUCKETS);

  const glowChar = new Uint8Array(N);
  const glowX = new Float32Array(N);
  const glowY = new Float32Array(N);
  let glowCnt = 0;

  // Ambient bokeh dust floating softly around the canvas
  const BOKEH_COUNT = 34;
  const bokeh = Array.from({ length: BOKEH_COUNT }, (_, k) => ({
    x: hash01(k * 7.1 + 1.3),
    y: hash01(k * 13.7 + 2.9),
    r: 1.6 + hash01(k * 5.3) * 4.8,
    vx: (hash01(k * 17.9) - 0.5) * 0.012,
    vy: -0.008 - hash01(k * 3.7) * 0.014,
    phase: hash01(k * 11.1) * Math.PI * 2,
    speed: 0.6 + hash01(k * 2.9) * 1.1,
    colorIdx: k % 3,
    alpha: 0.16 + hash01(k * 19.3) * 0.28,
  }));

  const introP = Array.from({ length: INTRO_SPARKS }, (_, k) => ({
    angle0: hash01(k * 9.1) * Math.PI * 2,
    radius: CIRCLE_R * (0.68 + hash01(k * 5.7) * 0.48),
    speed: 2.2 + hash01(k * 3.3) * 1.9,
    burstSpeed: 180 + hash01(k * 7.9) * 240,
    scatterAt: CIRCLE_END - 0.1 + hash01(k * 2.1) * 0.5,
    glyphIdx: 1 + Math.floor(hash01(k * 17.3) * 8),
    bucketIdx: Math.floor(hash01(k * 13.7) * Math.max(1, BASE.palette.length)),
  }));

  // =========================================================================
  // SCENE GALLERY STATE & UI CONTROLS
  // =========================================================================
  let currentIdx = 0;
  let targetIdx = 0;
  let morphing = false;
  let morphStart = 0;
  let manualMorph = null;
  let autoPaused = false;
  let sceneEnteredAt = null;
  let activeAccent = sceneStates[0].accentRgb.slice();

  const navEl = document.getElementById('scene-nav');
  const dotsWrap = document.getElementById('scene-dots');
  const prevBtn = document.getElementById('prev-scene');
  const nextBtn = document.getElementById('next-scene');
  const dotEls = [];
  const dotFills = [];

  if (dotsWrap) {
    dotsWrap.innerHTML = '';
    for (let s = 0; s < S_COUNT; s++) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'scene-dot' + (s === 0 ? ' is-active' : '');
      btn.setAttribute('aria-label', `Scene ${SCENES[s].numeral}: ${SCENES[s].label}`);
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', s === 0 ? 'true' : 'false');
      const fill = document.createElement('span');
      fill.className = 'scene-dot-fill';
      btn.appendChild(fill);
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        goToScene(s);
      });
      dotsWrap.appendChild(btn);
      dotEls.push(btn);
      dotFills.push(fill);
    }
  }

  function syncNavUi(activeIndex) {
    const sc = sceneStates[activeIndex];
    document.documentElement.style.setProperty('--accent', sc.meta.accent);
    const [r, g, b] = sc.accentRgb;
    document.documentElement.style.setProperty('--accent-soft', `rgba(${r},${g},${b},0.34)`);
    for (let s = 0; s < dotEls.length; s++) {
      const isAct = s === activeIndex;
      dotEls[s].classList.toggle('is-active', isAct);
      dotEls[s].setAttribute('aria-selected', isAct ? 'true' : 'false');
      if (!isAct && dotFills[s]) dotFills[s].style.width = '0%';
    }
  }
  syncNavUi(0);

  function goToScene(nextIndex, instant = false) {
    const idx = ((nextIndex % S_COUNT) + S_COUNT) % S_COUNT;
    if (instant) {
      currentIdx = idx;
      targetIdx = idx;
      morphing = false;
      manualMorph = null;
      sceneEnteredAt = lastElapsed >= PHASE1_END ? lastElapsed : null;
      syncNavUi(idx);
      return;
    }
    if (morphing && idx === targetIdx) return;
    if (!morphing && idx === currentIdx) {
      sceneEnteredAt = lastElapsed;
      return;
    }
    if (morphing) {
      currentIdx = targetIdx;
    }
    targetIdx = idx;
    morphing = true;
    morphStart = lastElapsed;
    sceneEnteredAt = null;
    syncNavUi(idx);
  }

  if (prevBtn) prevBtn.addEventListener('click', (e) => { e.stopPropagation(); goToScene(targetIdx - 1); });
  if (nextBtn) nextBtn.addEventListener('click', (e) => { e.stopPropagation(); goToScene(targetIdx + 1); });

  // =========================================================================
  // VIEWPORT & RESPONSIVE EDITORIAL FRAMING
  // =========================================================================
  let vw = window.innerWidth;
  let vh = window.innerHeight;
  let dpr = Math.min(window.devicePixelRatio || 1, 2);

  const camera = {
    scale: 1,
    offsetX: 0,
    offsetY: 0,
    cardX: 0,
    cardY: 0,
    cardW: 0,
    cardH: 0,
    cardR: 22,
    isMobile: false,
    ringCX: SRC_W * 0.5,
    ringCY: SRC_H * 0.5,

    resize() {
      vw = window.innerWidth;
      vh = (window.visualViewport && window.visualViewport.height)
        ? Math.round(window.visualViewport.height)
        : window.innerHeight;
      dpr = Math.min(window.devicePixelRatio || 1, 2);

      canvas.width = Math.round(vw * dpr);
      canvas.height = Math.round(vh * dpr);
      canvas.style.width = vw + 'px';
      canvas.style.height = vh + 'px';

      glowCanvas.width = Math.max(1, Math.round(vw * 0.28));
      glowCanvas.height = Math.max(1, Math.round(vh * 0.28));

      this.isMobile = vw < vh;
      this.update(sceneStates[0].meta.focusX);
    },

    update(focusX) {
      if (this.isMobile) {
        this.scale = Math.max(vw / SRC_W, vh / SRC_H);
        const fx = focusX * SRC_W;
        this.offsetX = clamp(vw * 0.5 - fx * this.scale, vw - SRC_W * this.scale, 0);
        this.offsetY = clamp((vh - SRC_H * this.scale) * 0.5, vh - SRC_H * this.scale, 0);
        this.cardX = 0; this.cardY = 0; this.cardW = vw; this.cardH = vh; this.cardR = 0;
      } else {
        // Editorial centered 3:4 portrait frame leaving balanced breathing room for aura & title
        const maxH = vh * 0.87;
        const maxW = vw * 0.88;
        this.scale = Math.min(maxW / SRC_W, maxH / SRC_H);
        this.cardW = SRC_W * this.scale;
        this.cardH = SRC_H * this.scale;
        this.cardX = (vw - this.cardW) * 0.5;
        this.cardY = (vh - this.cardH) * 0.5 - vh * 0.015;
        this.cardR = clamp(this.cardW * 0.042, 16, 26);
        this.offsetX = this.cardX;
        this.offsetY = this.cardY;
      }
      this.ringCX = (vw * 0.5 - this.offsetX) / Math.max(0.0001, this.scale);
      this.ringCY = (vh * 0.5 - this.offsetY) / Math.max(0.0001, this.scale);
    },

    screenToPortraitX(sx) { return (sx - this.offsetX) / this.scale; },
    screenToPortraitY(sy) { return (sy - this.offsetY) / this.scale; },
  };

  function traceRoundedRect(c, x, y, w, h, r) {
    if (r <= 0) {
      c.rect(x, y, w, h);
      return;
    }
    const rr = Math.min(r, w * 0.5, h * 0.5);
    c.beginPath();
    c.moveTo(x + rr, y);
    c.arcTo(x + w, y, x + w, y + h, rr);
    c.arcTo(x + w, y + h, x, y + h, rr);
    c.arcTo(x, y + h, x, y, rr);
    c.arcTo(x, y, x + w, y, rr);
    c.closePath();
  }

  // =========================================================================
  // INTERACTIVE CURSOR, SWIPE & RIPPLES
  // =========================================================================
  const MAX_RIPPLES = 7;
  const ripples = [];
  let swipeStartX = null;
  let swipeStartY = null;

  const cursor = {
    sx: -9999, sy: -9999, px: -9999, py: -9999, prevPx: -9999, prevPy: -9999,
    vx: 0, vy: 0, speed: 0, active: false, idleTime: 10, rippleCooldown: 0,
    onMove(cx, cy) { this.sx = cx; this.sy = cy; this.active = true; this.idleTime = 0; },
    onLeave() { this.active = false; this.vx = 0; this.vy = 0; this.speed = 0; },
    update(dt) {
      this.idleTime += dt;
      this.rippleCooldown = Math.max(0, this.rippleCooldown - dt);
      if (this.active) {
        const npx = camera.screenToPortraitX(this.sx);
        const npy = camera.screenToPortraitY(this.sy);
        if (this.prevPx < -5000) { this.prevPx = npx; this.prevPy = npy; }
        const damp = 1 - Math.exp(-dt * 12);
        this.vx += (clamp((npx - this.prevPx) / Math.max(dt, 0.008), -900, 900) - this.vx) * damp;
        this.vy += (clamp((npy - this.prevPy) / Math.max(dt, 0.008), -900, 900) - this.vy) * damp;
        this.speed = Math.hypot(this.vx, this.vy);
        this.px = npx; this.py = npy; this.prevPx = npx; this.prevPy = npy;

        if (this.speed > 65 && this.rippleCooldown <= 0) {
          if (ripples.length >= MAX_RIPPLES) ripples.shift();
          ripples.push({
            x: npx, y: npy, radius: 10, maxRadius: 88 + Math.min(72, this.speed * 0.12),
            strength: Math.min(1.0, 0.32 + this.speed / 500), age: 0, life: 0.9,
          });
          this.rippleCooldown = 0.12;
        }
      } else {
        const decay = Math.exp(-dt * 7);
        this.vx *= decay; this.vy *= decay; this.speed *= decay;
        this.prevPx = -9999; this.prevPy = -9999;
      }
      for (let r = ripples.length - 1; r >= 0; r--) {
        const rp = ripples[r];
        rp.age += dt;
        const p = rp.age / rp.life;
        if (p >= 1) ripples.splice(r, 1);
        else rp.radius = 10 + (rp.maxRadius - 10) * (1 - (1 - p) * (1 - p));
      }
    },
  };

  // =========================================================================
  // HAPPY BIRTHDAY MUSIC BOX (clean single AudioContext, mobile-safe unlock)
  // =========================================================================
  const soundBtn = document.getElementById('sound-toggle');
  const birthdayAudio = (() => {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return { unlock() {}, toggle() {}, isPlaying: false };

    const MELODY = [
      [261.63, 0.28, 0], [261.63, 0.18, 0], [293.66, 0.50, 174.61], [261.63, 0.50, 0], [349.23, 0.50, 0], [329.63, 0.95, 130.81],
      [261.63, 0.28, 0], [261.63, 0.18, 0], [293.66, 0.50, 130.81], [261.63, 0.50, 0], [392.00, 0.50, 0], [349.23, 0.95, 174.61],
      [261.63, 0.28, 0], [261.63, 0.18, 0], [523.25, 0.50, 174.61], [440.00, 0.50, 0], [349.23, 0.50, 116.54], [329.63, 0.50, 0], [293.66, 0.90, 0],
      [466.16, 0.28, 0], [466.16, 0.18, 0], [440.00, 0.50, 174.61], [349.23, 0.50, 0], [392.00, 0.50, 130.81], [349.23, 1.25, 174.61],
    ];

    let actx = null, master = null, sessionGain = null, activeNodes = [], loopTimer = null;
    let enabled = true, playing = false, sessionId = 0, resuming = false, lastUnlockAt = 0;

    function updateUi() {
      if (!soundBtn) return;
      if (playing && enabled && actx && actx.state === 'running') {
        soundBtn.textContent = '♪ Music On';
        soundBtn.classList.add('is-playing');
        soundBtn.classList.remove('needs-gesture');
      } else if (enabled) {
        soundBtn.textContent = '♪ Tap for Music';
        soundBtn.classList.remove('is-playing');
        soundBtn.classList.add('needs-gesture');
      } else {
        soundBtn.textContent = '♪ Music Off';
        soundBtn.classList.remove('is-playing');
        soundBtn.classList.remove('needs-gesture');
      }
    }

    function ensureContext() {
      if (actx && actx.state === 'closed') actx = null;
      if (actx) return;
      actx = new AudioCtx();
      master = actx.createGain();
      master.gain.value = 0.26;
      const lp = actx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 3200;
      master.connect(lp);
      lp.connect(actx.destination);
      actx.onstatechange = () => {
        if (actx && actx.state === 'running' && enabled && !playing) {
          clearScheduled();
          playing = true;
          updateUi();
          schedulePhrase(sessionId);
        } else {
          updateUi();
        }
      };
    }

    function clearScheduled() {
      sessionId++;
      if (loopTimer) { clearTimeout(loopTimer); loopTimer = null; }
      for (let i = 0; i < activeNodes.length; i++) {
        try { activeNodes[i].stop(); } catch (_) {}
        try { activeNodes[i].disconnect(); } catch (_) {}
      }
      activeNodes = [];
      if (sessionGain) { try { sessionGain.disconnect(); } catch (_) {} sessionGain = null; }
    }

    function triggerNote(dest, freq, when, dur, peak, isBass) {
      if (!actx || !dest) return;
      const osc = actx.createOscillator();
      const g = actx.createGain();
      osc.type = isBass ? 'sine' : 'triangle';
      osc.frequency.setValueAtTime(freq, when);
      const rel = isBass ? Math.min(0.85, dur * 1.15) : dur + 0.16;
      g.gain.setValueAtTime(0.0001, when);
      g.gain.linearRampToValueAtTime(peak, when + 0.015);
      g.gain.exponentialRampToValueAtTime(Math.max(0.0001, peak * 0.25), when + rel * 0.65);
      g.gain.exponentialRampToValueAtTime(0.0001, when + rel);
      osc.connect(g); g.connect(dest);
      osc.start(when); osc.stop(when + rel + 0.03);
      activeNodes.push(osc);
      if (!isBass) {
        const bell = actx.createOscillator();
        const bg = actx.createGain();
        bell.type = 'sine';
        bell.frequency.setValueAtTime(freq * 2, when);
        bg.gain.setValueAtTime(0.0001, when);
        bg.gain.linearRampToValueAtTime(peak * 0.16, when + 0.01);
        bg.gain.exponentialRampToValueAtTime(0.0001, when + Math.min(0.32, dur * 0.65));
        bell.connect(bg); bg.connect(dest);
        bell.start(when); bell.stop(when + Math.min(0.36, dur * 0.7));
        activeNodes.push(bell);
      }
    }

    function schedulePhrase(mySession) {
      if (!actx || !enabled || !playing || mySession !== sessionId || actx.state !== 'running') return;
      if (sessionGain) { try { sessionGain.disconnect(); } catch (_) {} }
      activeNodes = [];
      sessionGain = actx.createGain();
      sessionGain.gain.value = 1.0;
      sessionGain.connect(master);
      let t = actx.currentTime + 0.06;
      for (let i = 0; i < MELODY.length; i++) {
        const [freq, dur, bass] = MELODY[i];
        triggerNote(sessionGain, freq, t, dur, 0.34, false);
        if (bass > 0) triggerNote(sessionGain, bass, t, dur, 0.14, true);
        t += dur;
      }
      const waitMs = (t - actx.currentTime + 1.3) * 1000;
      loopTimer = setTimeout(() => schedulePhrase(mySession), Math.max(1000, waitMs));
    }

    function startPlayback(fromGesture) {
      if (!enabled) return;
      ensureContext();
      if (actx.state === 'running') {
        resuming = false;
        if (!playing) { clearScheduled(); playing = true; updateUi(); schedulePhrase(sessionId); }
        return;
      }
      if (actx.state === 'suspended') {
        if (resuming && !fromGesture) return;
        resuming = true;
        actx.resume().then(() => {
          resuming = false;
          if (enabled && !playing && actx && actx.state === 'running') {
            clearScheduled(); playing = true; updateUi(); schedulePhrase(sessionId);
          }
        }).catch(() => { resuming = false; updateUi(); });
      }
    }

    function stopPlayback() {
      playing = false;
      clearScheduled();
      if (actx && actx.state === 'running') actx.suspend().catch(() => {});
      updateUi();
    }

    function toggle() {
      if (!playing || !actx || actx.state !== 'running') {
        enabled = true;
        startPlayback(true);
      } else {
        enabled = false;
        stopPlayback();
      }
    }

    if (soundBtn) {
      soundBtn.addEventListener('click', (e) => { e.stopPropagation(); toggle(); });
    }

    try { startPlayback(false); } catch (_) {}
    updateUi();

    return {
      unlock(target) {
        if (soundBtn && target && (target === soundBtn || soundBtn.contains(target))) return;
        if (navEl && target && (target === navEl || navEl.contains(target))) return;
        const now = performance.now();
        if (now - lastUnlockAt < 180) return;
        lastUnlockAt = now;
        if (enabled && (!playing || !actx || actx.state !== 'running')) startPlayback(true);
      },
      toggle,
      get isPlaying() { return playing; },
    };
  })();

  // Input listeners
  window.addEventListener('pointermove', (e) => cursor.onMove(e.clientX, e.clientY), { passive: true });
  window.addEventListener('pointerdown', (e) => {
    birthdayAudio.unlock(e.target);
    cursor.onMove(e.clientX, e.clientY);
    if (navEl && navEl.contains(e.target)) return;
    if (soundBtn && soundBtn.contains(e.target)) return;
    swipeStartX = e.clientX;
    swipeStartY = e.clientY;
    if (ripples.length >= MAX_RIPPLES) ripples.shift();
    ripples.push({
      x: camera.screenToPortraitX(e.clientX),
      y: camera.screenToPortraitY(e.clientY),
      radius: 8, maxRadius: 145, strength: 0.95, age: 0, life: 1.05,
    });
  }, { capture: true, passive: true });
  window.addEventListener('pointerup', (e) => {
    if (swipeStartX !== null && swipeStartY !== null) {
      const dx = e.clientX - swipeStartX;
      const dy = e.clientY - swipeStartY;
      if (Math.abs(dx) > 54 && Math.abs(dx) > Math.abs(dy) * 1.4 && lastElapsed > PHASE1_END) {
        goToScene(targetIdx + (dx < 0 ? 1 : -1));
      }
    }
    swipeStartX = null; swipeStartY = null;
  }, { passive: true });
  window.addEventListener('touchstart', (e) => birthdayAudio.unlock(e.target), { capture: true, passive: true });
  window.addEventListener('click', (e) => birthdayAudio.unlock(e.target), { capture: true, passive: true });
  window.addEventListener('keydown', (e) => {
    birthdayAudio.unlock(null);
    if (e.key === 'ArrowRight') goToScene(targetIdx + 1);
    else if (e.key === 'ArrowLeft') goToScene(targetIdx - 1);
    else if (e.key === ' ') { e.preventDefault(); autoPaused = !autoPaused; }
    else if (e.key === 'm' || e.key === 'M') birthdayAudio.toggle();
  });
  window.addEventListener('pointerleave', () => cursor.onLeave(), { passive: true });
  window.addEventListener('blur', () => cursor.onLeave(), { passive: true });

  camera.resize();
  window.addEventListener('resize', () => camera.resize());
  if (window.visualViewport) window.visualViewport.addEventListener('resize', () => camera.resize());

  // =========================================================================
  // MAIN 60 FPS RENDER LOOP
  // =========================================================================
  let startTime = performance.now();
  let lastTime = startTime;
  let manualElapsed = null;
  let lastElapsed = 0;

  function evalCellMotion(sc, i, elapsed, windGust, crossDraft, hairRamp, liveRamp, breathPhase) {
    const reg = sc.reg[i];
    const bx = baseX[i];
    const by = baseY[i];
    let dx = 0;
    let dy = 0;
    let dLum = 0;
    let glow = 0;

    if (reg === R_HAIR) {
      const hw = sc.hw[i] * hairRamp;
      const hs = sc.hs[i];
      const phase = hs * 0.78 + seedA[i] * 0.35;
      const w1 = Math.sin(by * 0.019 - elapsed * 1.68 + phase);
      const w2 = Math.sin(by * 0.036 - elapsed * 2.55 + phase * 1.5);
      dx = (w1 * 5.8 + w2 * 2.3 + crossDraft * 2.1) * hw * windGust;
      dy = Math.cos(by * 0.019 - elapsed * 1.68 + phase) * 1.5 * hw;
      dLum = (w1 * 0.65 + w2 * 0.35) * 20 * hw;
    } else if (reg === R_LIGHTS) {
      const style = sc.meta.lightStyle;
      const hz = sc.hz[i];
      if (style === 'silk') {
        // Gentle floating pink dupatta silk ripple
        const hw = sc.hw[i] * hairRamp;
        const w = Math.sin(bx * 0.016 + by * 0.011 - elapsed * 1.5 + seedA[i] * 0.8);
        dx = w * 3.8 * hw * windGust;
        dy = Math.cos(bx * 0.014 - elapsed * 1.25) * 2.2 * hw;
        dLum = w * 18 * hw;
        if (w > 0.55) glow = (w - 0.55) * 0.55 * hw;
      } else if (style === 'stars') {
        // Twinkling Regent Street golden angel lights
        const tw = Math.sin(elapsed * (2.4 + seedA[i] * 3.4) + seedB[i] * 62.8);
        const pulse = tw > 0.35 ? (tw - 0.35) / 0.65 : 0;
        dLum = tw * 26 + pulse * 38;
        glow = pulse * 0.95;
      } else {
        // London Eye wheel pulse & Thames water shimmer
        if (hz === 3) {
          const rw = Math.sin(by * 0.08 - elapsed * 2.8 + bx * 0.025 + seedA[i] * 1.8);
          dx = rw * 2.6 * hairRamp;
          dLum = rw * 22;
          if (rw > 0.45) glow = (rw - 0.45) * 0.72;
        } else {
          const tw = Math.sin(elapsed * (2.0 + seedA[i] * 2.6) + seedB[i] * 45.0);
          dLum = tw * 24;
          if (tw > 0.25) glow = (tw - 0.25) * 0.88;
        }
      }
    } else if (reg === R_FACE) {
      dx = Math.sin(elapsed * 0.45) * 0.16 * liveRamp;
      dy = Math.sin(breathPhase - 0.5) * 0.28 * liveRamp;
    } else if (reg === R_BODY) {
      dy = Math.sin(breathPhase) * 0.55 * liveRamp;
    }

    return { dx, dy, dLum, glow };
  }

  function renderFrame(now) {
    const dt = clamp((now - lastTime) * 0.001, 0.001, 0.05);
    lastTime = now;
    const elapsed = manualElapsed !== null ? manualElapsed : (now - startTime) * 0.001;
    lastElapsed = elapsed;

    // Auto-advance scenes smoothly after intro reveal
    let morphP = 0;
    if (manualMorph !== null) {
      morphing = true;
      morphP = clamp(manualMorph, 0, 1);
    } else if (morphing) {
      morphP = clamp((elapsed - morphStart) / MORPH_DUR, 0, 1);
      if (morphP >= 1) {
        currentIdx = targetIdx;
        morphing = false;
        morphP = 0;
        sceneEnteredAt = elapsed;
      }
    } else if (elapsed >= PHASE1_END && !autoPaused && manualElapsed === null) {
      // Use real wall-clock time so slow devices never stretch the 4-5s interval
      if (sceneEnteredAt === null) sceneEnteredAt = elapsed;
      const held = Math.max(0, elapsed - sceneEnteredAt);
      if (dotFills[currentIdx]) {
        dotFills[currentIdx].style.width = clamp((held / AUTO_INTERVAL) * 100, 0, 100).toFixed(1) + '%';
      }
      if (held >= AUTO_INTERVAL) {
        goToScene(currentIdx + 1);
      }
    }

    // Show floating scene nav once intro finishes
    if (navEl) {
      navEl.classList.toggle('is-visible', elapsed > NAV_SHOW_AT);
    }

    const scA = sceneStates[currentIdx];
    const scB = sceneStates[morphing ? targetIdx : currentIdx];
    const easeMorph = smootherstep(0, 1, morphP);
    const focusX = morphing ? lerp(scA.meta.focusX, scB.meta.focusX, easeMorph) : scA.meta.focusX;

    // Smooth ambient accent color blend
    const colorLerp = manualMorph !== null ? easeMorph : (1 - Math.exp(-dt * 3.5));
    const goalRgb = scB.accentRgb;
    activeAccent[0] = lerp(activeAccent[0], goalRgb[0], colorLerp);
    activeAccent[1] = lerp(activeAccent[1], goalRgb[1], colorLerp);
    activeAccent[2] = lerp(activeAccent[2], goalRgb[2], colorLerp);
    const ar = Math.round(activeAccent[0]);
    const ag = Math.round(activeAccent[1]);
    const ab = Math.round(activeAccent[2]);

    camera.update(focusX);
    cursor.update(dt);

    const scale = camera.scale;
    const offX = camera.offsetX;
    const offY = camera.offsetY;
    const windGust = 0.78 + 0.24 * Math.sin(elapsed * 0.42) + 0.14 * Math.sin(elapsed * 0.78 + 1.3);
    const crossDraft = Math.sin(elapsed * 0.34 + 0.6) * 0.55;
    const hairRamp = smoothstep(0.6, 3.2, elapsed);
    const liveRamp = smoothstep(2.2, 3.6, elapsed);
    const breathPhase = elapsed * 1.15;
    const interactRamp = smoothstep(1.8, 3.2, elapsed);
    const curRadius = 92;
    const curRadiusSq = curRadius * curRadius;
    const springK = 28.0;
    const damping = Math.exp(-dt * 7.8);
    const ringScale = 0.72 + 0.28 * smoothstep(0.0, 0.45, elapsed);
    const ringCX = camera.ringCX;
    const ringCY = camera.ringCY;

    // Clear buckets
    bucketCntA.fill(0);
    bucketCntB.fill(0);
    glowCnt = 0;

    // -----------------------------------------------------------------------
    // 1) DEEP OBSIDIAN BACKGROUND + BREATHING AMBIENT AURA
    // -----------------------------------------------------------------------
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#050408';
    ctx.fillRect(0, 0, vw, vh);

    if (typeof ctx.createRadialGradient === 'function') {
      const auraBreath = 0.85 + 0.15 * Math.sin(elapsed * 0.7);
      const auraR = Math.max(vw, vh) * 0.72;
      const aura = ctx.createRadialGradient(
        vw * 0.5, vh * 0.46, Math.min(vw, vh) * 0.08,
        vw * 0.5, vh * 0.46, auraR
      );
      aura.addColorStop(0, `rgba(${ar},${ag},${ab},${(0.18 * auraBreath).toFixed(3)})`);
      aura.addColorStop(0.5, `rgba(${ar},${ag},${ab},${(0.06 * auraBreath).toFixed(3)})`);
      aura.addColorStop(1, 'rgba(5,4,8,0)');
      ctx.fillStyle = aura;
      ctx.fillRect(0, 0, vw, vh);
    }

    // Subtle background bokeh dust (outside the card on desktop, atmospheric everywhere)
    const bokehFade = smoothstep(1.2, 4.0, elapsed);
    if (bokehFade > 0.02) {
      const pal = scB.meta.bokeh || ['rgba(255,210,230,0.5)'];
      ctx.save();
      for (let k = 0; k < BOKEH_COUNT; k++) {
        const b = bokeh[k];
        const bx = ((b.x + b.vx * elapsed) % 1 + 1) % 1;
        const by = ((b.y + b.vy * elapsed) % 1 + 1) % 1;
        const tw = 0.45 + 0.55 * Math.sin(elapsed * b.speed + b.phase);
        ctx.globalAlpha = b.alpha * tw * bokehFade;
        ctx.fillStyle = pal[b.colorIdx % pal.length];
        ctx.beginPath();
        ctx.arc(bx * vw, by * vh, b.r * (0.85 + 0.25 * tw), 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    // Soft editorial halo behind the framed portrait on desktop
    const revealBlend = smootherstep(2.3, 3.4, elapsed);
    if (!camera.isMobile && revealBlend > 0.02) {
      ctx.save();
      ctx.shadowColor = `rgba(${ar},${ag},${ab},${(0.28 * revealBlend).toFixed(3)})`;
      ctx.shadowBlur = 46;
      ctx.fillStyle = '#08070c';
      traceRoundedRect(ctx, camera.cardX, camera.cardY, camera.cardW, camera.cardH, camera.cardR);
      ctx.fill();
      ctx.restore();
    }

    // -----------------------------------------------------------------------
    // 2) CLIP TO PORTRAIT STAGE + BLEND HD PHOTO UNDERNEATH
    // -----------------------------------------------------------------------
    ctx.save();
    if (!camera.isMobile && revealBlend > 0.05) {
      traceRoundedRect(ctx, camera.cardX, camera.cardY, camera.cardW, camera.cardH, camera.cardR);
      ctx.clip();
      ctx.fillStyle = '#07060b';
      ctx.fillRect(camera.cardX, camera.cardY, camera.cardW, camera.cardH);
    }

    if (revealBlend > 0.01) {
      const photoBaseAlpha = 0.58 * revealBlend;
      if (morphing) {
        if (scA.imgReady) {
          ctx.globalAlpha = photoBaseAlpha * (1 - easeMorph);
          ctx.drawImage(scA.img, offX, offY, SRC_W * scale, SRC_H * scale);
        }
        if (scB.imgReady) {
          ctx.globalAlpha = photoBaseAlpha * easeMorph;
          ctx.drawImage(scB.img, offX, offY, SRC_W * scale, SRC_H * scale);
        }
      } else if (scA.imgReady) {
        ctx.globalAlpha = photoBaseAlpha;
        ctx.drawImage(scA.img, offX, offY, SRC_W * scale, SRC_H * scale);
      }
      ctx.globalAlpha = 1.0;
    }

    // -----------------------------------------------------------------------
    // 3) EVALUATE ALL 15,232 ASCII CELLS (VORTEX -> REVEAL -> LIVE / MORPH)
    // -----------------------------------------------------------------------
    for (let i = 0; i < N; i++) {
      const bx = baseX[i];
      const by = baseY[i];
      const tScatter = scatterStart[i];
      const tLock = lockTime[i];

      let px = bx;
      let py = by;
      let cIdxA = scA.cIdx[i];
      let cIdxB = scB.cIdx[i];
      let chA = scA.charIdx[i];
      let chB = scB.charIdx[i];
      let lumA = scA.lum[i];
      let lumB = scB.lum[i];
      let extraGlow = 0;
      let reg = scB.reg[i];

      if (elapsed < tScatter) {
        // Rotating golden-angle ASCII vortex
        const theta = ringAngle0[i] + ringSpeed[i] * elapsed;
        const rad = ringRadius[i] * ringScale;
        px = ringCX + Math.cos(theta) * rad;
        py = ringCY + Math.sin(theta) * rad;
        const gStep = Math.floor(elapsed * 12 + seedB[i] * 10) % FALL_GLYPHS.length;
        chA = Math.min(RAMP_LEN - 1, Math.max(1, Math.round(1 + (gStep / FALL_GLYPHS.length) * Math.max(3, chA))));
        if (seedC[i] > 0.78) extraGlow = 0.5 * smoothstep(0.0, 0.5, elapsed);
      } else if (elapsed < tLock) {
        // Curved Bezier burst & assemble into Scene I
        const p = clamp((elapsed - tScatter) / Math.max(0.01, tLock - tScatter), 0, 1);
        const u = smootherstep(0, 1, p);
        const inv = 1 - u;
        px = inv * inv * (ringCX + scatterP0X[i]) + 2 * inv * u * (ringCX + scatterP1X[i]) + u * u * bx;
        py = inv * inv * (ringCY + scatterP0Y[i]) + 2 * inv * u * (ringCY + scatterP1Y[i]) + u * u * by;
        if (p < 0.75) {
          const gStep = Math.floor(elapsed * 14 + seedB[i] * 10) % FALL_GLYPHS.length;
          chA = Math.min(RAMP_LEN - 1, Math.max(1, Math.round(1 + (gStep / FALL_GLYPHS.length) * Math.max(2, chA))));
        }
        if (seedC[i] > 0.68) extraGlow = (1 - p) * 0.55;
      } else {
        // Live scene motion
        const mA = evalCellMotion(scA, i, elapsed, windGust, crossDraft, hairRamp, liveRamp, breathPhase);
        if (morphing) {
          const mB = evalCellMotion(scB, i, elapsed, windGust, crossDraft, hairRamp, liveRamp, breathPhase);
          // Staggered diagonal wave morph for cinematic silk transition
          const waveStart = normDiag[i] * 0.36;
          const localP = clamp((morphP - waveStart) / 0.64, 0, 1);
          const localU = smootherstep(0, 1, localP);
          const arc = Math.sin(localP * Math.PI);

          px = bx + lerp(mA.dx, mB.dx, localU) + Math.sin(seedA[i] * 6.28 + localP * 3.14) * arc * 18;
          py = by + lerp(mA.dy, mB.dy, localU) - arc * (10 + seedB[i] * 16);
          lumA += mA.dLum;
          lumB += mB.dLum;
          extraGlow = lerp(mA.glow, mB.glow, localU) + arc * 0.58 * (seedC[i] > 0.55 ? 1 : 0);

          if (localP > 0.14 && localP < 0.86 && seedC[i] > 0.45) {
            const gStep = FALL_GLYPHS[Math.floor(elapsed * 18 + seedB[i] * 10) % FALL_GLYPHS.length];
            chA = gStep;
            chB = gStep;
          }

          // Interactive spring-damper
          const sx = offX + (px + curOffX[i]) * scale;
          const sy = offY + (py + curOffY[i]) * scale;
          if (sx >= -20 && sx <= vw + 20 && sy >= -20 && sy <= vh + 20) {
            if (localP < 0.56 && chA > 0) {
              const posA = bucketCntA[cIdxA]++;
              bucketCharA[cIdxA][posA] = chA;
              bucketXA[cIdxA][posA] = sx;
              bucketYA[cIdxA][posA] = sy;
            } else if (chB > 0) {
              const posB = bucketCntB[cIdxB]++;
              bucketCharB[cIdxB][posB] = chB;
              bucketXB[cIdxB][posB] = sx;
              bucketYB[cIdxB][posB] = sy;
            }
            if (extraGlow > 0.25 && glowCnt < N) {
              glowChar[glowCnt] = localP < 0.5 ? chA : chB;
              glowX[glowCnt] = sx;
              glowY[glowCnt] = sy;
              glowCnt++;
            }
          }
          continue;
        }

        px += mA.dx;
        py += mA.dy;
        lumA += mA.dLum;
        extraGlow += mA.glow;
        reg = scA.reg[i];

        // Subtle landing gleam
        const sinceLock = elapsed - tLock;
        if (sinceLock < 0.38) {
          const g = 1 - sinceLock / 0.38;
          extraGlow += g * g * 0.42;
        }
      }

      // Interactive cursor parting & concentric ripples
      let forceX = 0;
      let forceY = 0;
      if (interactRamp > 0.01 && elapsed >= tLock) {
        const resp = reg === R_HAIR ? 1.55 : reg === R_FACE ? 0.36 : 0.85;
        if (cursor.active) {
          const dx = px - cursor.px;
          const dy = py - cursor.py;
          const d2 = dx * dx + dy * dy;
          if (d2 < curRadiusSq && d2 > 0.001) {
            const dist = Math.sqrt(d2);
            const f = 1 - dist / curRadius;
            const sf = f * f * (3 - 2 * f);
            const push = 260 * sf * resp * interactRamp;
            forceX += (dx / dist) * push - (dy / dist) * push * 0.14;
            forceY += (dy / dist) * push + (dx / dist) * push * 0.14;
            extraGlow += sf * 0.32;
          }
        }
        for (let r = 0; r < ripples.length; r++) {
          const rp = ripples[r];
          const dx = px - rp.x;
          const dy = py - rp.y;
          const dist = Math.hypot(dx, dy);
          const band = Math.abs(dist - rp.radius);
          if (band < 24 && dist > 1) {
            const w = Math.cos((band / 24) * Math.PI * 0.5);
            const env = (1 - rp.age / rp.life) * rp.strength * w * w;
            forceX += (dx / dist) * 210 * env * resp * interactRamp;
            forceY += (dy / dist) * 210 * env * resp * interactRamp;
            extraGlow += env * 0.38;
          }
        }
      }

      let vx = (curVelX[i] + (forceX - curOffX[i] * springK) * dt) * damping;
      let vy = (curVelY[i] + (forceY - curOffY[i] * springK) * dt) * damping;
      let ox = curOffX[i] + vx * dt;
      let oy = curOffY[i] + vy * dt;
      const maxDisp = reg === R_HAIR ? 28 : reg === R_FACE ? 6.5 : 18;
      const dMag = Math.hypot(ox, oy);
      if (dMag > maxDisp) { ox *= maxDisp / dMag; oy *= maxDisp / dMag; }
      curVelX[i] = vx; curVelY[i] = vy; curOffX[i] = ox; curOffY[i] = oy;

      if (chA <= 0 || lumA < 10) continue;

      const sx = offX + (px + ox) * scale;
      const sy = offY + (py + oy) * scale;
      if (sx < -20 || sx > vw + 20 || sy < -20 || sy > vh + 20) continue;

      const pos = bucketCntA[cIdxA]++;
      bucketCharA[cIdxA][pos] = chA;
      bucketXA[cIdxA][pos] = sx;
      bucketYA[cIdxA][pos] = sy;

      if ((lumA > 192 || extraGlow > 0.22) && glowCnt < N) {
        glowChar[glowCnt] = chA;
        glowX[glowCnt] = sx;
        glowY[glowCnt] = sy;
        glowCnt++;
      }
    }

    // Intro orbiting sparks
    if (elapsed < PHASE1_END + 0.3) {
      const sparkFade = smoothstep(0, 0.35, elapsed) * (1 - smoothstep(PHASE1_END - 1.0, PHASE1_END + 0.25, elapsed));
      if (sparkFade > 0.03) {
        for (let k = 0; k < INTRO_SPARKS; k++) {
          const p = introP[k];
          const theta = elapsed < p.scatterAt
            ? p.angle0 + elapsed * p.speed
            : p.angle0 + p.scatterAt * p.speed + (elapsed - p.scatterAt) * 0.95;
          const rad = elapsed < p.scatterAt
            ? p.radius * ringScale
            : p.radius + (elapsed - p.scatterAt) * p.burstSpeed;
          const sx = offX + (ringCX + Math.cos(theta) * rad) * scale;
          const sy = offY + (ringCY + Math.sin(theta) * rad) * scale;
          if (sx < -16 || sx > vw + 16 || sy < -16 || sy > vh + 16) continue;
          const bIdx = clamp(p.bucketIdx, 0, scA.palette.length - 1);
          const pos = bucketCntA[bIdx]++;
          bucketCharA[bIdx][pos] = p.glyphIdx;
          bucketXA[bIdx][pos] = sx;
          bucketYA[bIdx][pos] = sy;
        }
      }
    }

    // Render ASCII characters (crisp colorized texture layered smoothly over HD photo)
    const fontSize = Math.max(5.5, CELL_H * scale * 1.12);
    ctx.font = `600 ${fontSize.toFixed(2)}px "SF Mono", "Menlo", "Consolas", "Liberation Mono", "Courier New", monospace`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const asciiAlpha = 1.0 - 0.34 * revealBlend;
    ctx.globalAlpha = asciiAlpha;

    for (let b = 0; b < scA.palette.length; b++) {
      const cnt = bucketCntA[b];
      if (cnt === 0) continue;
      ctx.fillStyle = scA.palette[b];
      const chars = bucketCharA[b], xs = bucketXA[b], ys = bucketYA[b];
      for (let j = 0; j < cnt; j++) ctx.fillText(RAMP[chars[j]], xs[j], ys[j]);
    }
    if (morphing) {
      for (let b = 0; b < scB.palette.length; b++) {
        const cnt = bucketCntB[b];
        if (cnt === 0) continue;
        ctx.fillStyle = scB.palette[b];
        const chars = bucketCharB[b], xs = bucketXB[b], ys = bucketYB[b];
        for (let j = 0; j < cnt; j++) ctx.fillText(RAMP[chars[j]], xs[j], ys[j]);
      }
    }
    ctx.globalAlpha = 1.0;

    // Soft bloom pass tinted subtly to active scene's glow color
    if (glowCtx && glowCnt > 0) {
      const gw = glowCanvas.width, gh = glowCanvas.height;
      const gsx = gw / vw, gsy = gh / vh;
      glowCtx.clearRect(0, 0, gw, gh);
      const gFontSize = Math.max(2.5, fontSize * gsy * 1.18);
      glowCtx.font = `600 ${gFontSize.toFixed(2)}px "SF Mono", "Menlo", "Consolas", monospace`;
      glowCtx.textAlign = 'center';
      glowCtx.textBaseline = 'middle';
      glowCtx.fillStyle = scB.meta.glowColor || 'rgba(255,240,248,0.88)';
      for (let j = 0; j < glowCnt; j++) {
        glowCtx.fillText(RAMP[glowChar[j]], glowX[j] * gsx, glowY[j] * gsy);
      }
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      ctx.globalAlpha = 0.25;
      if ('filter' in ctx) ctx.filter = 'blur(3.6px)';
      ctx.drawImage(glowCanvas, 0, 0, vw, vh);
      ctx.restore();
    }

    // Soft bottom scrim + vignette inside portrait frame
    if (revealBlend > 0.02 && typeof ctx.createRadialGradient === 'function') {
      const rMax = Math.hypot(camera.cardW * 0.5, camera.cardH * 0.5);
      const vig = ctx.createRadialGradient(
        camera.cardX + camera.cardW * 0.5, camera.cardY + camera.cardH * 0.46, rMax * 0.48,
        camera.cardX + camera.cardW * 0.5, camera.cardY + camera.cardH * 0.5, rMax * 1.08
      );
      vig.addColorStop(0, 'rgba(0,0,0,0)');
      vig.addColorStop(1, `rgba(0,0,0,${(0.38 * revealBlend).toFixed(3)})`);
      ctx.fillStyle = vig;
      ctx.fillRect(camera.cardX, camera.cardY, camera.cardW, camera.cardH);
    }

    // Bottom gradient scrim for razor-legible serif title
    if (elapsed > TITLE_START && typeof ctx.createLinearGradient === 'function') {
      const tf = smoothstep(TITLE_START, TITLE_START + 0.85, elapsed);
      const syTop = camera.cardY + camera.cardH * 0.64;
      const scrim = ctx.createLinearGradient(0, syTop, 0, camera.cardY + camera.cardH);
      scrim.addColorStop(0, 'rgba(0,0,0,0)');
      scrim.addColorStop(1, `rgba(0,0,0,${(0.70 * tf).toFixed(3)})`);
      ctx.fillStyle = scrim;
      ctx.fillRect(camera.cardX, syTop, camera.cardW, camera.cardY + camera.cardH - syTop);
    }

    // Subtle 35mm film grain inside portrait
    if (grainPatterns.length > 0) {
      ctx.save();
      ctx.globalCompositeOperation = 'overlay';
      ctx.globalAlpha = 0.16;
      ctx.fillStyle = grainPatterns[Math.floor(elapsed * 10) % grainPatterns.length];
      ctx.fillRect(camera.cardX, camera.cardY, camera.cardW, camera.cardH);
      ctx.restore();
    }

    ctx.restore(); // End card clip

    // Crisp hairline glass border around desktop portrait frame
    if (!camera.isMobile && revealBlend > 0.05) {
      ctx.save();
      traceRoundedRect(ctx, camera.cardX, camera.cardY, camera.cardW, camera.cardH, camera.cardR);
      ctx.strokeStyle = `rgba(255, 255, 255, ${(0.14 * revealBlend).toFixed(3)})`;
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.restore();
    }

    // -----------------------------------------------------------------------
    // 4) ELEGANT TITLE + SUBTLE SCENE CAPTION
    // -----------------------------------------------------------------------
    if (elapsed > TITLE_START) {
      const titleY = camera.isMobile
        ? vh * 0.845
        : camera.cardY + camera.cardH * 0.875;
      let titleFontSize = clamp(Math.min(camera.cardW * 0.082, vh * 0.052), 20, 42);

      ctx.save();
      ctx.font = `italic 500 ${titleFontSize.toFixed(1)}px "Georgia", "Palatino Linotype", "Times New Roman", serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';

      // Auto-fit so generous margins always breathe inside the portrait card on every screen
      const maxTitleW = camera.cardW * 0.80;
      const trackRatio = 0.032;
      const measureTotal = (fSize) => {
        ctx.font = `italic 500 ${fSize.toFixed(1)}px "Georgia", "Palatino Linotype", "Times New Roman", serif`;
        const tr = fSize * trackRatio;
        let sum = 0;
        for (let k = 0; k < TITLE_TEXT.length; k++) {
          const w = typeof ctx.measureText === 'function' ? ctx.measureText(TITLE_TEXT[k]).width : fSize * 0.55;
          sum += w + tr;
        }
        return sum;
      };
      let totalW = measureTotal(titleFontSize);
      if (totalW > maxTitleW && totalW > 0) {
        titleFontSize = Math.max(16, titleFontSize * (maxTitleW / totalW));
        totalW = measureTotal(titleFontSize);
      }

      const widths = new Array(TITLE_TEXT.length);
      const track = titleFontSize * trackRatio;
      totalW = 0;
      for (let k = 0; k < TITLE_TEXT.length; k++) {
        const w = typeof ctx.measureText === 'function' ? ctx.measureText(TITLE_TEXT[k]).width : titleFontSize * 0.55;
        widths[k] = w + track;
        totalW += widths[k];
      }

      let cursorX = vw * 0.5 - totalW * 0.5;
      for (let k = 0; k < TITLE_TEXT.length; k++) {
        const ch = TITLE_TEXT[k];
        const cw = widths[k];
        const cx = cursorX + cw * 0.5;
        cursorX += cw;
        if (ch === ' ') continue;

        const cp = clamp((elapsed - (TITLE_START + k * 0.06)) / 0.62, 0, 1);
        if (cp <= 0) continue;
        const ease = smootherstep(0, 1, cp);
        const wave = Math.sin(elapsed * 2.0 - k * 0.42) * 0.5 + 0.5;
        const floatY = (1 - ease) * 16 + Math.sin(elapsed * 1.7 + k * 0.5) * 1.6 * ease;
        const driftX = (1 - ease) * ((k - (TITLE_TEXT.length - 1) * 0.5) * 2.6);

        ctx.shadowColor = `rgba(${ar},${ag},${ab},${(0.62 * ease).toFixed(3)})`;
        ctx.shadowBlur = 14 + 6 * wave;
        ctx.fillStyle = `rgba(255, ${Math.round(244 + 8 * wave)}, ${Math.round(247 + 6 * wave)}, ${(ease * (0.9 + 0.1 * wave)).toFixed(3)})`;
        ctx.fillText(ch, cx + driftX, titleY + floatY);

        if (cp > 0.12 && cp < 0.88) {
          const spA = Math.sin(((cp - 0.12) / 0.76) * Math.PI) * 0.82;
          ctx.shadowBlur = 6;
          ctx.font = `500 ${Math.max(10, titleFontSize * 0.27).toFixed(1)}px "SF Mono", "Consolas", monospace`;
          ctx.fillStyle = `rgba(${ar},${ag},${ab},${spA.toFixed(3)})`;
          ctx.fillText(k % 2 === 0 ? '*' : '+', cx + (1 - cp) * 9, titleY - titleFontSize * 0.5 * (0.6 + cp * 0.55));
          ctx.font = `italic 500 ${titleFontSize.toFixed(1)}px "Georgia", "Palatino Linotype", "Times New Roman", serif`;
        }
      }

      // Delicate scene ornament & caption above title
      const capFade = smoothstep(TITLE_START + 0.85, TITLE_START + 1.65, elapsed);
      if (capFade > 0.01) {
        const capSize = clamp(titleFontSize * 0.30, 10, 12.5);
        ctx.shadowBlur = 12;
        ctx.shadowColor = 'rgba(0,0,0,0.88)';
        ctx.font = `500 ${capSize.toFixed(1)}px "SF Mono", "Consolas", monospace`;
        const activeMeta = morphing ? scB.meta : scA.meta;
        const captionAlpha = (morphing ? 0.72 : 0.92) * capFade;
        ctx.fillStyle = `rgba(255, 246, 250, ${captionAlpha.toFixed(3)})`;
        ctx.fillText(`✦   ${activeMeta.numeral} · ${activeMeta.label.toUpperCase()}   ✦`, vw * 0.5, titleY - titleFontSize * 0.88);

        const subAlpha = captionAlpha * 0.82;
        ctx.font = `400 ${(capSize * 0.95).toFixed(1)}px "Georgia", "Times New Roman", serif`;
        ctx.fillStyle = `rgba(255, 246, 250, ${subAlpha.toFixed(3)})`;
        ctx.fillText(activeMeta.subtitle, vw * 0.5, titleY + titleFontSize * 0.76);
      }

      ctx.restore();
    }

    requestAnimationFrame(renderFrame);
  }

  // Inspection hooks (used for automated visual verification)
  window.__WALLPAPER__ = {
    setElapsed(t) { manualElapsed = t; },
    clearElapsed() { manualElapsed = null; startTime = performance.now(); },
    setScene(idx, instant = true) { goToScene(idx, instant); },
    setMorph(fromIdx, toIdx, p) {
      currentIdx = clamp(fromIdx, 0, S_COUNT - 1);
      targetIdx = clamp(toIdx, 0, S_COUNT - 1);
      manualMorph = clamp(p, 0, 1);
      morphing = true;
      syncNavUi(targetIdx);
    },
    clearMorph() { manualMorph = null; morphing = false; },
    getState() {
      return {
        scenes: S_COUNT,
        currentIdx,
        targetIdx,
        morphing,
        scale: camera.scale,
        isMobile: camera.isMobile,
        imagesReady: sceneStates.map((s) => s.imgReady),
      };
    },
  };

  // Optional URL query params for instant previewing
  const params = new URLSearchParams(window.location.search);
  if (params.has('_t')) manualElapsed = parseFloat(params.get('_t')) || 0;
  if (params.has('_s')) goToScene(parseInt(params.get('_s'), 10) || 0, true);
  if (params.has('_m')) {
    const mp = parseFloat(params.get('_m'));
    if (!Number.isNaN(mp)) {
      const from = parseInt(params.get('_from'), 10) || 0;
      const to = parseInt(params.get('_to'), 10) || 1;
      window.__WALLPAPER__.setMorph(from, to, mp);
    }
  }

  requestAnimationFrame(renderFrame);
})();
