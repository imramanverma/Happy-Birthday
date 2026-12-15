(() => {
  'use strict';

  const DATA = window.PORTRAIT_DATA;
  if (!DATA || !DATA.cells) {
    console.error('Portrait data missing.');
    return;
  }

  // Region identifiers matching portrait-data.js
  const R_HAIR  = 1;
  const R_FACE  = 2;
  const R_EYE_L = 3;
  const R_EYE_R = 4;
  const R_BINDI = 5;
  const R_HAND  = 6;
  const R_BODY  = 7;

  const COLS = DATA.cols;
  const ROWS = DATA.rows;
  const SRC_W = DATA.srcW;
  const SRC_H = DATA.srcH;
  const CELL_W = SRC_W / COLS;
  const CELL_H = SRC_H / ROWS;
  const RAMP = DATA.ramp;
  const RAMP_LEN = RAMP.length;
  const FALL_GLYPHS = ['.', ':', ',', ';', '-', '~', '+', '*', '!', '?'];
  const LID_SKIN_RAMP = [4, 6, 7, 8, 9, 12, 13, 14, 15]; // smooth skin texture chars: ;-~=+*#%@0

  const FACE_CX = DATA.faceCenter[0] * SRC_W;
  const FACE_CY = DATA.faceCenter[1] * SRC_H;
  const EYE_MID_X = ((DATA.eyes.left.cx + DATA.eyes.right.cx) * 0.5) * SRC_W;
  const EYE_MID_Y = ((DATA.eyes.left.cy + DATA.eyes.right.cy) * 0.5) * SRC_H;

  // Timeline constants (seconds)
  const CIRCLE_END = 2.2;     // 0–2.2s: rotating ASCII circle vortex
  const PHASE1_END = 5.2;     // 2.2–5.2s: circle scatters outward & assembles the image
  const REVEAL_END = 7.0;     // 5.2–7.0s: full image reveal hold
  const ZOOM_END   = 10.6;    // 7.0–10.6s: subtle cinematic breathing zoom
  const FACE_ZOOM_FACTOR = 1.15; // Subtle zoom keeping the full group framed

  // Canvas setup
  const canvas = document.getElementById('wallpaper');
  const ctx = canvas ? canvas.getContext('2d', { alpha: false, desynchronized: true }) : null;
  if (!canvas || !ctx) {
    console.error('Wallpaper canvas missing or 2D context unavailable.');
    return;
  }

  // Offscreen lightweight bloom canvas (1/4 resolution) for subtle highlight glow
  const glowCanvas = document.createElement('canvas');
  const glowCtx = glowCanvas.getContext('2d', { alpha: true });

  // Pre-rendered 4-frame 35mm analog film grain tiles (zero per-frame GC)
  const GRAIN_SIZE = 160;
  const grainPatterns = [];
  if (typeof glowCtx.createImageData === 'function' && typeof ctx.createPattern === 'function') {
    for (let f = 0; f < 4; f++) {
      const gc = document.createElement('canvas');
      gc.width = GRAIN_SIZE;
      gc.height = GRAIN_SIZE;
      const gctx = gc.getContext('2d');
      const imgData = gctx.createImageData(GRAIN_SIZE, GRAIN_SIZE);
      const d = imgData.data;
      for (let p = 0; p < d.length; p += 4) {
        const idx = (p >> 2) + f * 31337;
        const n1 = Math.sin(idx * 12.9898 + 78.233) * 43758.5453;
        const n2 = Math.sin(idx * 39.3468 + 11.135) * 24634.6345;
        const u1 = n1 - Math.floor(n1);
        const u2 = n2 - Math.floor(n2);
        const v = Math.max(0, Math.min(255, Math.round(128 + (u1 + u2 - 1.0) * 68)));
        d[p] = v;
        d[p + 1] = v;
        d[p + 2] = v;
        d[p + 3] = 255;
      }
      gctx.putImageData(imgData, 0, 0);
      const pat = ctx.createPattern(gc, 'repeat');
      if (pat) grainPatterns.push(pat);
    }
  }

  // Optional underlying photo reveal synced with settled ASCII grid
  let sourceImg = null;
  let sourceImgReady = false;
  if (DATA.imageSrc) {
    sourceImg = new Image();
    sourceImg.onload = () => { sourceImgReady = true; };
    sourceImg.src = DATA.imageSrc;
  }

  // Palette buckets: use DATA.palette when available, else 16-level cool-silver monochrome
  const HAS_COLOR_PALETTE = Array.isArray(DATA.palette) && DATA.palette.length > 0;
  const PALETTE = HAS_COLOR_PALETTE ? DATA.palette : new Array(16);
  const BUCKETS = PALETTE.length;
  if (!HAS_COLOR_PALETTE) {
    for (let i = 0; i < BUCKETS; i++) {
      const t = i / (BUCKETS - 1);
      const v = Math.round(32 + t * 223);
      const r = Math.min(255, Math.round(v * (0.97 + 0.03 * t)));
      const g = Math.min(255, Math.round(v * (0.985 + 0.015 * t)));
      const b = Math.min(255, Math.round(v + (t > 0.65 ? (t - 0.65) * 10 : 0)));
      PALETTE[i] = `rgb(${r},${g},${b})`;
    }
  }

  // Deterministic pseudo-random helper
  function hash01(n) {
    const s = Math.sin(n * 127.1 + 311.7) * 43758.5453123;
    return s - Math.floor(s);
  }

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function smoothstep(edge0, edge1, x) {
    const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
    return t * t * (3 - 2 * t);
  }

  function smootherstep(edge0, edge1, x) {
    const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
    return t * t * t * (t * (t * 6 - 15) + 10);
  }

  // =========================================================================
  // CELL STORAGE (Typed arrays for zero-GC 60 FPS performance)
  // =========================================================================
  const rawCells = DATA.cells;
  const N = rawCells.length;

  const baseX       = new Float32Array(N);
  const baseY       = new Float32Array(N);
  const baseIdx     = new Uint8Array(N);
  const baseLum     = new Uint8Array(N);
  const colorIdxArr = new Uint16Array(N);
  const regionArr   = new Uint8Array(N);
  const hairWeight  = new Float32Array(N);
  const hairStrand  = new Uint8Array(N);
  const hairZone    = new Uint8Array(N);
  const eyeU        = new Float32Array(N);
  const eyeV        = new Float32Array(N);
  const isHairEdge  = new Uint8Array(N);

  // Per-cell deterministic animation seeds
  const seedA       = new Float32Array(N);
  const seedB       = new Float32Array(N);
  const seedC       = new Float32Array(N);

  // Phase 1 rotating-circle & scatter-reveal trajectory per cell
  const ringAngle0   = new Float32Array(N);
  const ringRadius   = new Float32Array(N);
  const ringSpeed    = new Float32Array(N);
  const scatterStart = new Float32Array(N);
  const lockTime     = new Float32Array(N);
  const scatterP0X   = new Float32Array(N);
  const scatterP0Y   = new Float32Array(N);
  const scatterP1X   = new Float32Array(N);
  const scatterP1Y   = new Float32Array(N);

  // Interactive cursor spring-damper state per cell
  const curOffX     = new Float32Array(N);
  const curOffY     = new Float32Array(N);
  const curVelX     = new Float32Array(N);
  const curVelY     = new Float32Array(N);

  // Outer hair edge indices for stray drifting hair characters
  const hairEdgeIndices = [];

  const CIRCLE_CX = SRC_W * 0.5;
  const CIRCLE_CY = SRC_H * 0.5;
  const CIRCLE_R = Math.min(SRC_W, SRC_H) * 0.25;

  let minCellX = SRC_W;
  let maxCellX = 0;

  for (let i = 0; i < N; i++) {
    const cell = rawCells[i];
    const col = cell[0];
    const row = cell[1];
    const idx = cell[2];
    const lum = cell[3];
    const reg = cell[4];
    const hw  = cell[5] / 100;
    const hs  = cell[6];
    const hz  = cell[7];
    const uOrEdge = cell[8];
    const vInt    = cell[9];
    const cIdx    = cell.length > 10 ? clamp(cell[10], 0, BUCKETS - 1) : 0;

    const bx = (col + 0.5) * CELL_W;
    const by = (row + 0.5) * CELL_H;
    baseX[i]      = bx;
    baseY[i]      = by;
    if (bx < minCellX) minCellX = bx;
    if (bx > maxCellX) maxCellX = bx;
    baseIdx[i]    = idx;
    baseLum[i]    = lum;
    colorIdxArr[i] = cIdx;
    regionArr[i]  = reg;
    hairWeight[i] = hw;
    hairStrand[i] = hs;
    hairZone[i]   = hz;

    if (reg === R_EYE_L || reg === R_EYE_R) {
      eyeU[i] = uOrEdge / 100;
      eyeV[i] = vInt / 100;
    } else if (reg === R_HAIR && uOrEdge === 1) {
      isHairEdge[i] = 1;
      hairEdgeIndices.push(i);
    }

    const r1 = hash01(i * 1.13 + row * 7.3 + col * 3.1);
    const r2 = hash01(i * 2.71 + col * 11.9 + row * 1.7);
    const r3 = hash01(i * 4.37 + row * 5.9 + col * 13.3);
    seedA[i] = r1;
    seedB[i] = r2;
    seedC[i] = r3;

    // Golden-angle ring distribution so the rotating circle is smooth & balanced
    const a0 = i * 2.3999632 + (r1 - 0.5) * 0.25;
    const rad = r3 > 0.85
      ? CIRCLE_R * (0.48 + r2 * 0.72)
      : CIRCLE_R * (0.76 + r2 * 0.34);
    const spd = 2.45 + (1.0 - rad / Math.max(1, CIRCLE_R)) * 1.15 + (r3 - 0.5) * 0.4;

    // Staggered scatter release from rotating circle -> burst outward -> settle into image
    const t0 = CIRCLE_END - 0.15 + r1 * 0.72;
    const dur = 1.65 + r2 * 0.75;
    const tEnd = clamp(t0 + dur, CIRCLE_END + 0.5, PHASE1_END - 0.05);

    const theta0 = a0 + spd * t0;
    // Relative offsets from the dynamic screen-centered ring center
    const p0x = Math.cos(theta0) * rad;
    const p0y = Math.sin(theta0) * rad;

    // Outward radial + tangential fling peak for dramatic scatter
    const burstR = CIRCLE_R * (1.45 + r3 * 1.35);
    const burstTheta = theta0 + 0.85 + r1 * 0.8;
    const p1x = Math.cos(burstTheta) * burstR;
    const p1y = Math.sin(burstTheta) * burstR;

    ringAngle0[i]   = a0;
    ringRadius[i]   = rad;
    ringSpeed[i]    = spd;
    scatterStart[i] = t0;
    lockTime[i]     = tEnd;
    scatterP0X[i]   = p0x;
    scatterP0Y[i]   = p0y;
    scatterP1X[i]   = p1x;
    scatterP1Y[i]   = p1y;
  }

  const MIN_X = N > 0 ? minCellX : 0;
  const MAX_X = N > 0 ? maxCellX : SRC_W;
  const ACTIVE_W = Math.max(CELL_W, MAX_X - MIN_X);

  const INTRO_PARTICLES = 150;
  const STRAY_COUNT = 54;
  const BUCKET_CAP = N + INTRO_PARTICLES + STRAY_COUNT;

  // Pre-allocated bucket draw buffers for main pass (zero per-frame GC)
  const bucketChar = Array.from({ length: BUCKETS }, () => new Uint8Array(BUCKET_CAP));
  const bucketX    = Array.from({ length: BUCKETS }, () => new Float32Array(BUCKET_CAP));
  const bucketY    = Array.from({ length: BUCKETS }, () => new Float32Array(BUCKET_CAP));
  const bucketCnt  = new Int32Array(BUCKETS);

  // Pre-allocated glow pass buffer (rotating ring, scatter sparks & bright highlights)
  const glowChar = new Uint8Array(N);
  const glowX    = new Float32Array(N);
  const glowY    = new Float32Array(N);
  const glowAlpha = new Float32Array(N);
  let glowCnt = 0;

  // =========================================================================
  // 1. VIEWPORT & CAMERA SYSTEM (Centered Full-Image Framing + Subtle Zoom)
  // =========================================================================
  let vw = window.innerWidth;
  let vh = window.innerHeight;
  let dpr = Math.min(window.devicePixelRatio || 1, 2);

  const camera = {
    scale: 1,
    offsetX: 0,
    offsetY: 0,
    baseScale: 1,
    baseOffsetX: 0,
    baseOffsetY: 0,
    ringCX: CIRCLE_CX,
    ringCY: CIRCLE_CY,
    zoomProgress: 0,

    resize() {
      vw = window.innerWidth;
      vh = (window.visualViewport && window.visualViewport.height) ? Math.round(window.visualViewport.height) : window.innerHeight;
      dpr = Math.min(window.devicePixelRatio || 1, 2);

      canvas.width = Math.round(vw * dpr);
      canvas.height = Math.round(vh * dpr);
      canvas.style.width = vw + 'px';
      canvas.style.height = vh + 'px';

      glowCanvas.width = Math.max(1, Math.round(vw * 0.28));
      glowCanvas.height = Math.max(1, Math.round(vh * 0.28));

      if (vw < vh) {
        // Mobile / portrait viewports: cover the entire screen edge-to-edge with zero black bars
        this.baseScale = Math.max(vw / SRC_W, vh / SRC_H);
        const focusMobileX = SRC_W * 0.33;
        const rawOX = vw * 0.5 - focusMobileX * this.baseScale;
        const rawOY = (vh - SRC_H * this.baseScale) * 0.5;
        this.baseOffsetX = clamp(rawOX, vw - SRC_W * this.baseScale, 0);
        this.baseOffsetY = clamp(rawOY, vh - SRC_H * this.baseScale, 0);
      } else {
        // Desktop / landscape viewports: fit full portrait cleanly centered
        this.baseScale = Math.min((vw * 0.96) / ACTIVE_W, (vh * 0.96) / SRC_H);
        this.baseOffsetX = (vw - (MIN_X + MAX_X) * this.baseScale) * 0.5;
        this.baseOffsetY = (vh - SRC_H * this.baseScale) * 0.5;
      }

      // Always keep the initial rotating circle dead-center in the viewport
      this.ringCX = (vw * 0.5 - this.baseOffsetX) / Math.max(0.0001, this.baseScale);
      this.ringCY = (vh * 0.5 - this.baseOffsetY) / Math.max(0.0001, this.baseScale);
    },

    update(elapsed) {
      // Subtle living zoom after full image reveal
      const zp = smootherstep(REVEAL_END, ZOOM_END, elapsed);
      this.zoomProgress = zp;

      const targetScale = this.baseScale * FACE_ZOOM_FACTOR;

      // Gentle living micro-breathing drift after zoom settles
      const postZoom = smoothstep(ZOOM_END, ZOOM_END + 2.5, elapsed);
      const breathZoom = postZoom * (Math.sin((elapsed - ZOOM_END) * 0.34) * 0.018);
      const breathPanX = postZoom * (Math.sin((elapsed - ZOOM_END) * 0.23) * 4.0);
      const breathPanY = postZoom * (Math.cos((elapsed - ZOOM_END) * 0.29) * 3.0);

      const isPortraitScreen = vw < vh;
      const focusX = (isPortraitScreen ? SRC_W * 0.32 : FACE_CX) + breathPanX;
      const focusY = FACE_CY + breathPanY;

      const curScale = this.baseScale + (targetScale - this.baseScale) * zp;
      const finalScale = curScale * (1 + breathZoom);

      const closeOffsetX = vw * 0.5 - focusX * finalScale;
      const closeOffsetY = vh * 0.5 - focusY * finalScale;

      const startOX = this.baseOffsetX;
      const startOY = this.baseOffsetY;

      let nextOX = startOX + (closeOffsetX - startOX) * zp;
      let nextOY = startOY + (closeOffsetY - startOY) * zp;

      // On mobile/portrait, clamp offsets so edges never pull away from viewport bounds
      if (isPortraitScreen) {
        if (SRC_W * finalScale >= vw) nextOX = clamp(nextOX, vw - SRC_W * finalScale, 0);
        if (SRC_H * finalScale >= vh) nextOY = clamp(nextOY, vh - SRC_H * finalScale, 0);
      }

      this.scale = finalScale;
      this.offsetX = nextOX;
      this.offsetY = nextOY;
    },

    screenToPortraitX(sx) {
      return (sx - this.offsetX) / this.scale;
    },

    screenToPortraitY(sy) {
      return (sy - this.offsetY) / this.scale;
    }
  };

  // =========================================================================
  // 2. ORBITING & SCATTERING SPARK PARTICLES (Phase 1 Ring -> Scatter Burst)
  // =========================================================================
  const introP = Array.from({ length: INTRO_PARTICLES }, (_, k) => ({
    angle0: hash01(k * 9.1) * Math.PI * 2,
    radius: CIRCLE_R * (0.68 + hash01(k * 5.7) * 0.48),
    speed: 2.2 + hash01(k * 3.3) * 1.9,
    burstSpeed: 180 + hash01(k * 7.9) * 260,
    scatterAt: CIRCLE_END - 0.1 + hash01(k * 2.1) * 0.5,
    glyphIdx: 1 + Math.floor(hash01(k * 17.3) * 8),
    bucketIdx: Math.floor(hash01(k * 13.7) * BUCKETS),
  }));

  // =========================================================================
  // 3. INDEPENDENT LAYER 1: CONTINUOUS FLOWING HAIR + STRAY DRIFT PARTICLES
  // =========================================================================
  const strayParticles = [];
  if (hairEdgeIndices.length > 0) {
    for (let k = 0; k < STRAY_COUNT; k++) {
      const homeIdx = hairEdgeIndices[Math.floor(hash01(k * 11.7 + 3.1) * hairEdgeIndices.length)];
      strayParticles.push({
        homeIdx,
        phase: hash01(k * 6.3 + 1.9) * 14.0,
        period: 4.8 + hash01(k * 8.9) * 4.4,
        driftX: (baseX[homeIdx] < FACE_CX ? -1 : 1) * (16 + hash01(k * 4.7) * 38),
        driftY: -8 + hash01(k * 15.1) * 34,
        curlFreq: 1.4 + hash01(k * 3.9) * 1.6,
        glyphIdx: 1 + Math.floor(hash01(k * 19.3) * 6),
      });
    }
  }

  // Smooth organic invisible-breeze gust envelope (runs continuously forever)
  function computeWindState(t) {
    // Layered slow harmonic gusts so wind swells & softens organically, never mechanical
    const gust = 0.72
      + 0.28 * Math.sin(t * 0.41)
      + 0.18 * Math.sin(t * 0.73 + 1.4)
      + 0.12 * Math.cos(t * 0.19 - 0.8);
    const crossDraft = Math.sin(t * 0.33 + 0.6) * 0.55 + Math.cos(t * 0.58) * 0.3;
    return { gust, crossDraft };
  }

  // =========================================================================
  // 4. INDEPENDENT LAYER 2: REALISTIC ASCII EYES (BLINKING + GAZE TRACKING)
  // =========================================================================
  const eyeSystem = {
    blink: 0,               // 0 = fully open, 1 = fully closed
    blinkState: 'idle',     // 'idle' | 'closing' | 'hold' | 'opening'
    blinkTimer: 0,
    nextBlinkIn: 6.25,      // First natural blink right near end of 2-second reveal!
    doubleBlinkPending: false,
    forcedBlink: null,      // Optional inspection override

    gazeX: 0,               // Normalized horizontal iris shift [-0.28 .. 0.28]
    gazeY: 0,               // Normalized vertical iris shift [-0.18 .. 0.18]
    targetGazeX: 0,
    targetGazeY: 0,
    idleSaccadeTimer: 2.2,
    idleTargetX: 0,
    idleTargetY: 0,
    shimmerPulse: 0,

    update(dt, elapsed, cursor) {
      // 1) Irregular natural blinking state machine
      if (this.forcedBlink !== null) {
        this.blink = this.forcedBlink;
      } else if (elapsed > 4.6) {
        if (this.blinkState === 'idle') {
          this.nextBlinkIn -= dt;
          if (this.nextBlinkIn <= 0) {
            this.blinkState = 'closing';
            this.blinkTimer = 0;
          }
        } else if (this.blinkState === 'closing') {
          const closeDur = 0.078;
          this.blinkTimer += dt;
          const p = clamp(this.blinkTimer / closeDur, 0, 1);
          // Natural smooth ease-in acceleration of upper eyelid
          this.blink = p * p * (2.2 - 1.2 * p);
          if (p >= 1) {
            this.blink = 1;
            this.blinkState = 'hold';
            this.blinkTimer = 0;
          }
        } else if (this.blinkState === 'hold') {
          const holdDur = 0.036;
          this.blinkTimer += dt;
          this.blink = 1;
          if (this.blinkTimer >= holdDur) {
            this.blinkState = 'opening';
            this.blinkTimer = 0;
          }
        } else if (this.blinkState === 'opening') {
          const openDur = 0.145;
          this.blinkTimer += dt;
          const p = clamp(this.blinkTimer / openDur, 0, 1);
          // Smooth silky reopen ease-out
          const inv = 1 - p;
          this.blink = inv * inv * inv;
          if (p >= 1) {
            this.blink = 0;
            this.blinkState = 'idle';
            if (this.doubleBlinkPending) {
              this.doubleBlinkPending = false;
              this.nextBlinkIn = 0.19 + Math.random() * 0.11;
            } else {
              // Natural irregular human blink interval (2.7s – 6.4s)
              this.nextBlinkIn = 2.7 + Math.random() * 3.7;
              this.doubleBlinkPending = Math.random() < 0.17;
            }
          }
        }
      }

      // 2) Subtle eye tracking (follows cursor naturally, plus calm micro-movements when idle)
      this.idleSaccadeTimer -= dt;
      if (this.idleSaccadeTimer <= 0) {
        this.idleSaccadeTimer = 2.2 + Math.random() * 3.6;
        // Very subtle contemplative idle glance
        this.idleTargetX = (Math.random() - 0.5) * 0.14;
        this.idleTargetY = (Math.random() - 0.5) * 0.08;
      }

      const cursorActiveWeight = cursor.active ? clamp(1 - cursor.idleTime / 4.5, 0, 1) : 0;
      if (cursorActiveWeight > 0.02 && elapsed > 4.2) {
        const dx = cursor.px - EYE_MID_X;
        const dy = cursor.py - EYE_MID_Y;
        // Soft atan curve so nearby cursor tracking feels fluid and distant cursor stays natural
        const cx = Math.atan(dx / 155) * (2 / Math.PI) * 0.27;
        const cy = Math.atan(dy / 135) * (2 / Math.PI) * 0.17;
        this.targetGazeX = cx * cursorActiveWeight + this.idleTargetX * (1 - cursorActiveWeight);
        this.targetGazeY = cy * cursorActiveWeight + this.idleTargetY * (1 - cursorActiveWeight);
      } else {
        this.targetGazeX = this.idleTargetX;
        this.targetGazeY = this.idleTargetY;
      }

      // Smooth organic eye-muscle damping
      const lerpRate = 1 - Math.exp(-dt * 5.8);
      this.gazeX += (this.targetGazeX - this.gazeX) * lerpRate;
      this.gazeY += (this.targetGazeY - this.gazeY) * lerpRate;

      // Delicate white shimmer around the eyes
      this.shimmerPulse = 0.5 + 0.5 * Math.sin(elapsed * 2.15) * Math.cos(elapsed * 0.87 + 0.5);
    },

    // Compute live ASCII luminance & glyph index for an eye cell purely via ASCII structure
    evaluateEyeCell(i, origLum) {
      const u = eyeU[i];
      const v = eyeV[i];
      const b = this.blink;

      // Curved almond eyelid sweep boundaries (gently curved downward crescent at closed)
      const lidTop = -1.06 + b * 1.76; // sweeps smoothly top -> lower-middle crescent
      const lidBot =  1.06 - b * 0.18; // subtle natural lower-lid rise

      // Smooth rounded eyelid dome shading: brighter at center-lower dome, softly shaded at corners & upper crease
      const dome = Math.cos(u * 1.25) * 34 + Math.sin((v + 0.55) * 1.25) * 24;
      const creaseShadow = smoothstep(-0.35, -1.0, v) * 36;
      const microTex = (seedA[i] - 0.5) * 14;
      const lidSkinLum = clamp(154 + dome - creaseShadow + microTex, 68, 212);

      // 1) Covered by descending upper eyelid
      if (v < lidTop - 0.19) {
        return { lum: lidSkinLum, shimmer: 0, isLidSkin: true };
      }

      // 2) Graceful dark eyelash crescent along the moving eyelid edge
      if (b > 0.05 && v <= lidTop + 0.18) {
        const edgeDist = Math.abs(v - lidTop) / 0.185;
        // Crisp dark lash arc that preserves the natural almond eye curve when closed
        const lashLum = 8 + edgeDist * edgeDist * 42;
        return { lum: lashLum, shimmer: 0, isLidSkin: false };
      }

      // 3) Subtle lower lid rise during full blink
      if (b > 0.18 && v > lidBot) {
        return { lum: clamp(lidSkinLum * 0.90, 58, 185), shimmer: 0, isLidSkin: true };
      }

      // 4) Open eye region: original eye ASCII + smooth cursor-tracked iris/catchlight shift
      let lum = origLum;
      const gx = this.gazeX;
      const gy = this.gazeY;

      // Resting iris center in normalized almond coords
      const restU = -0.05;
      const restV = -0.04;
      const irisRU = 0.42;
      const irisRV = 0.66;

      const dRest = Math.hypot((u - restU) / irisRU, (v - restV) / irisRV);
      const dNew  = Math.hypot((u - (restU + gx)) / irisRU, (v - (restV + gy)) / irisRV);

      const mRest = 1 - smoothstep(0.55, 1.15, dRest);
      const mNew  = 1 - smoothstep(0.55, 1.15, dNew);

      // Transfer iris darkness cleanly from resting position to live gaze position
      // (At gx=0, gy=0 -> mRest === mNew, preserving the reference eye 100% identically!)
      const deltaIris = mNew - mRest;
      lum -= deltaIris * 128;

      // Subtle sclera luminance balance where iris vacated
      if (deltaIris < -0.08) {
        lum = Math.max(lum, 138 + (-deltaIris) * 58);
      }

      // Delicate specular white catchlight moving softly with her iris
      const catchU = restU + gx + 0.18;
      const catchV = restV + gy - 0.22;
      const dCatch = Math.hypot((u - catchU) / 0.25, (v - catchV) / 0.36);
      const catchAmt = (1 - smoothstep(0.0, 1.0, dCatch)) * (1 - b);

      // Delicate white shimmer along eye catchlight & inner eye highlight
      const shimmerStrength = catchAmt * (0.72 + 0.28 * this.shimmerPulse);
      lum += catchAmt * (64 + 28 * this.shimmerPulse);

      // Soft upper-lid ambient shadow when eyelid is partially closing
      if (b > 0.05) {
        const shadowNearLid = 1 - smoothstep(0.18, 0.56, v - lidTop);
        lum *= (1 - shadowNearLid * 0.35 * b);
      }

      return { lum: clamp(lum, 0, 255), shimmer: shimmerStrength, isLidSkin: false };
    }
  };

  // =========================================================================
  // 5. INDEPENDENT LAYER 5: INTERACTIVE CURSOR + RIPPLE WAVES
  // =========================================================================
  const MAX_RIPPLES = 8;
  const ripples = [];

  const cursor = {
    sx: -9999,
    sy: -9999,
    px: -9999,
    py: -9999,
    prevPx: -9999,
    prevPy: -9999,
    vx: 0,
    vy: 0,
    speed: 0,
    active: false,
    idleTime: 10,
    rippleCooldown: 0,

    onMove(clientX, clientY) {
      this.sx = clientX;
      this.sy = clientY;
      this.active = true;
      this.idleTime = 0;
    },

    onLeave() {
      this.active = false;
      this.vx = 0;
      this.vy = 0;
      this.speed = 0;
    },

    update(dt) {
      this.idleTime += dt;
      this.rippleCooldown = Math.max(0, this.rippleCooldown - dt);

      if (this.active) {
        const newPx = camera.screenToPortraitX(this.sx);
        const newPy = camera.screenToPortraitY(this.sy);
        if (this.prevPx < -5000) {
          this.prevPx = newPx;
          this.prevPy = newPy;
        }
        const rawVx = (newPx - this.prevPx) / Math.max(dt, 0.008);
        const rawVy = (newPy - this.prevPy) / Math.max(dt, 0.008);
        const damp = 1 - Math.exp(-dt * 12);
        this.vx += (clamp(rawVx, -900, 900) - this.vx) * damp;
        this.vy += (clamp(rawVy, -900, 900) - this.vy) * damp;
        this.speed = Math.hypot(this.vx, this.vy);
        this.px = newPx;
        this.py = newPy;
        this.prevPx = newPx;
        this.prevPy = newPy;

        // Spawn soft concentric ASCII ripple when cursor glides across portrait
        if (this.speed > 55 && this.rippleCooldown <= 0) {
          if (ripples.length >= MAX_RIPPLES) ripples.shift();
          ripples.push({
            x: newPx,
            y: newPy,
            radius: 10,
            maxRadius: 95 + Math.min(85, this.speed * 0.14),
            strength: Math.min(1.0, 0.35 + this.speed / 480),
            age: 0,
            life: 0.95,
          });
          this.rippleCooldown = 0.11;
        }
      } else {
        const decay = Math.exp(-dt * 7);
        this.vx *= decay;
        this.vy *= decay;
        this.speed *= decay;
        this.prevPx = -9999;
        this.prevPy = -9999;
      }

      // Advance active expanding ripple rings
      for (let r = ripples.length - 1; r >= 0; r--) {
        const rp = ripples[r];
        rp.age += dt;
        const p = rp.age / rp.life;
        if (p >= 1) {
          ripples.splice(r, 1);
        } else {
          // Ease-out expansion
          rp.radius = 10 + (rp.maxRadius - 10) * (1 - (1 - p) * (1 - p));
        }
      }
    }
  };

  // =========================================================================
  // 6. HAPPY BIRTHDAY MUSIC-BOX AUDIO (Web Audio API, clean single-stream)
  // =========================================================================
  const soundBtn = document.getElementById('sound-toggle');
  const birthdayAudio = (() => {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return { unlock() {}, isPlaying: false };

    // F major "Happy Birthday to You" in 3/4 waltz time: [freqHz, durationSec, bassFreqHz|0]
    // Bass notes land cleanly on beat 1 (not on the two-note pickup).
    const MELODY = [
      [261.63, 0.28, 0], [261.63, 0.18, 0], [293.66, 0.50, 174.61], [261.63, 0.50, 0], [349.23, 0.50, 0], [329.63, 0.95, 130.81],
      [261.63, 0.28, 0], [261.63, 0.18, 0], [293.66, 0.50, 130.81], [261.63, 0.50, 0], [392.00, 0.50, 0], [349.23, 0.95, 174.61],
      [261.63, 0.28, 0], [261.63, 0.18, 0], [523.25, 0.50, 174.61], [440.00, 0.50, 0], [349.23, 0.50, 116.54], [329.63, 0.50, 0], [293.66, 0.90, 0],
      [466.16, 0.28, 0], [466.16, 0.18, 0], [440.00, 0.50, 174.61], [349.23, 0.50, 0], [392.00, 0.50, 130.81], [349.23, 1.25, 174.61],
    ];

    let actx = null;
    let master = null;
    let sessionGain = null;
    let activeNodes = [];
    let loopTimer = null;
    let enabled = true;
    let playing = false;
    let sessionId = 0;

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
      if (actx && actx.state === 'closed') {
        actx = null;
      }
      if (actx) return;
      actx = new AudioCtx();
      master = actx.createGain();
      master.gain.value = 0.28;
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
      if (loopTimer) {
        clearTimeout(loopTimer);
        loopTimer = null;
      }
      for (let i = 0; i < activeNodes.length; i++) {
        try { activeNodes[i].stop(); } catch (_) {}
        try { activeNodes[i].disconnect(); } catch (_) {}
      }
      activeNodes = [];
      if (sessionGain) {
        try { sessionGain.disconnect(); } catch (_) {}
        sessionGain = null;
      }
    }

    function triggerNote(dest, freq, when, dur, gainPeak, isBass) {
      if (!actx || !dest) return;
      const osc = actx.createOscillator();
      const g = actx.createGain();

      osc.type = isBass ? 'sine' : 'triangle';
      osc.frequency.setValueAtTime(freq, when);

      const rel = isBass ? Math.min(0.85, dur * 1.15) : dur + 0.16;
      g.gain.setValueAtTime(0.0001, when);
      g.gain.linearRampToValueAtTime(gainPeak, when + 0.015);
      g.gain.exponentialRampToValueAtTime(Math.max(0.0001, gainPeak * 0.25), when + rel * 0.65);
      g.gain.exponentialRampToValueAtTime(0.0001, when + rel);

      osc.connect(g);
      g.connect(dest);

      osc.start(when);
      osc.stop(when + rel + 0.03);
      activeNodes.push(osc);

      if (!isBass) {
        const bell = actx.createOscillator();
        const bg = actx.createGain();
        bell.type = 'sine';
        bell.frequency.setValueAtTime(freq * 2, when);
        bg.gain.setValueAtTime(0.0001, when);
        bg.gain.linearRampToValueAtTime(gainPeak * 0.16, when + 0.01);
        bg.gain.exponentialRampToValueAtTime(0.0001, when + Math.min(0.32, dur * 0.65));
        bell.connect(bg);
        bg.connect(dest);
        bell.start(when);
        bell.stop(when + Math.min(0.36, dur * 0.7));
        activeNodes.push(bell);
      }
    }

    function schedulePhrase(mySession) {
      if (!actx || !enabled || !playing || mySession !== sessionId || actx.state !== 'running') return;

      // Recreate clean session gain and prune completed nodes
      if (sessionGain) {
        try { sessionGain.disconnect(); } catch (_) {}
      }
      activeNodes = [];
      sessionGain = actx.createGain();
      sessionGain.gain.value = 1.0;
      sessionGain.connect(master);

      let t = actx.currentTime + 0.06;
      for (let i = 0; i < MELODY.length; i++) {
        const [freq, dur, bass] = MELODY[i];
        triggerNote(sessionGain, freq, t, dur, 0.34, false);
        if (bass > 0) {
          triggerNote(sessionGain, bass, t, dur, 0.14, true);
        }
        t += dur;
      }

      const waitMs = (t - actx.currentTime + 1.3) * 1000;
      loopTimer = setTimeout(() => schedulePhrase(mySession), Math.max(1000, waitMs));
    }

    function startPlayback(fromUserGesture) {
      if (!enabled) return;
      if (fromUserGesture && actx && actx.state === 'suspended') {
        // Recreate inside the user gesture so Chrome enters 'running' synchronously
        try { actx.close().catch(() => {}); } catch (_) {}
        actx = null;
        master = null;
      }
      ensureContext();
      if (actx.state === 'running') {
        if (!playing) {
          clearScheduled();
          playing = true;
          updateUi();
          schedulePhrase(sessionId);
        }
        return;
      }
      if (actx.state === 'suspended') {
        actx.resume().then(() => {
          if (enabled && !playing && actx && actx.state === 'running') {
            clearScheduled();
            playing = true;
            updateUi();
            schedulePhrase(sessionId);
          }
        }).catch(() => {});
      }
    }

    function stopPlayback() {
      playing = false;
      clearScheduled();
      if (actx && actx.state === 'running') {
        actx.suspend().catch(() => {});
      }
      updateUi();
    }

    if (soundBtn) {
      soundBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!playing || !actx || actx.state !== 'running') {
          enabled = true;
          startPlayback(true);
        } else {
          enabled = false;
          stopPlayback();
        }
      });
    }

    // Only auto-start on load if the browser already permits running AudioContext
    try { startPlayback(false); } catch (_) {}
    updateUi();

    return {
      unlock(target) {
        if (soundBtn && target && (target === soundBtn || soundBtn.contains(target))) return;
        if (enabled && (!playing || !actx || actx.state !== 'running')) {
          startPlayback(true);
        }
      },
      get isPlaying() { return playing; },
    };
  })();

  window.addEventListener('pointermove', (e) => cursor.onMove(e.clientX, e.clientY), { passive: true });
  window.addEventListener('pointerdown', (e) => {
    birthdayAudio.unlock(e.target);
    cursor.onMove(e.clientX, e.clientY);
    if (ripples.length >= MAX_RIPPLES) ripples.shift();
    ripples.push({
      x: camera.screenToPortraitX(e.clientX),
      y: camera.screenToPortraitY(e.clientY),
      radius: 8,
      maxRadius: 155,
      strength: 1.0,
      age: 0,
      life: 1.1,
    });
  }, { capture: true, passive: true });
  window.addEventListener('touchstart', (e) => birthdayAudio.unlock(e.target), { capture: true, passive: true });
  window.addEventListener('keydown', () => birthdayAudio.unlock(null), { capture: true, passive: true });
  window.addEventListener('pointerleave', () => cursor.onLeave(), { passive: true });
  window.addEventListener('blur', () => cursor.onLeave(), { passive: true });

  // =========================================================================
  // MAIN SIMULATION & RENDER LOOP (60 FPS)
  // =========================================================================
  camera.resize();
  window.addEventListener('resize', () => camera.resize());
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', () => camera.resize());
  }

  let startTime = performance.now();
  let lastTime = startTime;
  let manualElapsed = null;

  function renderFrame(now) {
    const rawDt = (now - lastTime) * 0.001;
    const dt = clamp(rawDt, 0.001, 0.05);
    lastTime = now;

    const elapsed = manualElapsed !== null ? manualElapsed : (now - startTime) * 0.001;

    // Update independent top-level systems
    camera.update(elapsed);
    cursor.update(dt);
    eyeSystem.update(dt, elapsed, cursor);

    const wind = computeWindState(elapsed);
    // Smoothly ramp hair breeze from gentle whisper during assembly to full continuous flow
    const hairFlowStrength = smoothstep(0.6, 5.4, elapsed);
    // Subtle living breathing cycle (Layer 3: Face / Hand / Body)
    const liveRamp = smoothstep(3.8, 6.2, elapsed);
    const breathPhase = elapsed * 1.15; // ~5.46s calm human breath
    const bodyBreathY = Math.sin(breathPhase) * 0.72 * liveRamp;
    const handBreathY = Math.sin(breathPhase - 0.35) * 0.44 * liveRamp;
    const faceBreathY = Math.sin(breathPhase - 0.55) * 0.28 * liveRamp;
    const faceBreathX = Math.sin(elapsed * 0.42) * 0.16 * liveRamp;

    // Reset per-frame draw buckets
    bucketCnt.fill(0);
    glowCnt = 0;

    const scale = camera.scale;
    const offX = camera.offsetX;
    const offY = camera.offsetY;
    const interactRamp = smoothstep(2.5, 5.2, elapsed);
    const curRadius = 96;
    const curRadiusSq = curRadius * curRadius;

    // Spring constants for smooth character scatter & return
    const springK = 28.0;
    const damping = Math.exp(-dt * 7.8);

    // -----------------------------------------------------------------------
    // PER-CELL INDEPENDENT LAYER EVALUATION
    // -----------------------------------------------------------------------
    const ringScale = 0.72 + 0.28 * smoothstep(0.0, 0.45, elapsed);
    const ringCX = camera.ringCX;
    const ringCY = camera.ringCY;

    for (let i = 0; i < N; i++) {
      const reg = regionArr[i];
      const bx = baseX[i];
      const by = baseY[i];
      const tScatter = scatterStart[i];
      const tLock = lockTime[i];

      let px = bx;
      let py = by;
      let lum = baseLum[i];
      let charIdx = baseIdx[i];
      let extraGlow = 0;

      // ---- PHASE 1: ROTATING CIRCLE -> SCATTER OUTWARD -> IMAGE REVEAL ----
      if (elapsed < tScatter) {
        const theta = ringAngle0[i] + ringSpeed[i] * elapsed;
        const rad = ringRadius[i] * ringScale;
        px = ringCX + Math.cos(theta) * rad;
        py = ringCY + Math.sin(theta) * rad;

        const gStep = Math.floor(elapsed * 12 + seedB[i] * 10) % FALL_GLYPHS.length;
        charIdx = Math.min(RAMP_LEN - 1, Math.max(1, Math.round(1 + (gStep / FALL_GLYPHS.length) * Math.max(3, charIdx))));
        if (seedC[i] > 0.76) {
          lum = Math.max(lum, 200);
          extraGlow += 0.42 * smoothstep(0.0, 0.5, elapsed);
        } else {
          lum = Math.min(lum, 178);
        }
      } else if (elapsed < tLock) {
        const dur = Math.max(0.01, tLock - tScatter);
        const p = clamp((elapsed - tScatter) / dur, 0, 1);
        const u = smootherstep(0, 1, p);
        const inv = 1 - u;

        // Quadratic Bezier: circle edge -> radial/tangential scatter burst -> image cell
        const p0x = ringCX + scatterP0X[i];
        const p0y = ringCY + scatterP0Y[i];
        const p1x = ringCX + scatterP1X[i];
        const p1y = ringCY + scatterP1Y[i];
        px = inv * inv * p0x + 2 * inv * u * p1x + u * u * bx;
        py = inv * inv * p0y + 2 * inv * u * p1y + u * u * by;

        if (p < 0.78) {
          const gStep = Math.floor(elapsed * 14 + seedB[i] * 10) % FALL_GLYPHS.length;
          charIdx = Math.min(RAMP_LEN - 1, Math.max(1, Math.round(1 + (gStep / FALL_GLYPHS.length) * Math.max(2, charIdx))));
        }
        if (seedC[i] > 0.68) {
          lum = Math.max(lum, 195);
          extraGlow += (1 - p) * 0.48;
        } else {
          lum = Math.min(lum, 178);
        }
      } else {
        // Brief gleam right as the scattered character locks into the image
        const sinceLock = elapsed - tLock;
        if (sinceLock < 0.42) {
          const gleam = (1 - sinceLock / 0.42);
          const g2 = gleam * gleam;
          lum = Math.min(255, lum + g2 * 65);
          extraGlow += g2 * 0.45;
        }
      }

      if (elapsed >= tLock) {
        // ---- INDEPENDENT LAYER 1: CONTINUOUS FLOWING HAIR / FOLIAGE ----
        if (reg === R_HAIR) {
          const hw = hairWeight[i] * hairFlowStrength;
          const hs = hairStrand[i];
          const hz = hairZone[i];
          const strandPhase = hs * 0.78 + seedA[i] * 0.35;

          let waveX = 0;
          let waveY = 0;
          let waveCrest = 0;

          if (hz === 0) {
            const w1 = Math.sin(by * 0.022 - elapsed * 1.45 + strandPhase);
            waveX = w1 * 3.6 * hw * wind.gust;
            waveY = Math.cos(by * 0.022 - elapsed * 1.45 + strandPhase) * 1.2 * hw;
            waveCrest = w1;
          } else if (hz === 1) {
            const w1 = Math.sin(by * 0.0175 - elapsed * 1.85 + strandPhase);
            const w2 = Math.sin(by * 0.036  - elapsed * 2.95 + strandPhase * 1.65);
            const w3 = Math.sin(by * 0.0105 - elapsed * 1.02 + hs * 0.42);
            waveX = (w1 * 9.8 + w2 * 3.6 + w3 * 5.8 * wind.gust + wind.crossDraft * 3.2) * hw;
            waveY = (Math.cos(by * 0.0175 - elapsed * 1.85 + strandPhase) * 2.5 + w2 * 1.1) * hw;
            waveCrest = 0.65 * w1 + 0.35 * w2;
          } else if (hz === 2) {
            const w1 = Math.sin(by * 0.0195 - elapsed * 1.62 + strandPhase + 1.9);
            const w2 = Math.sin(by * 0.039  - elapsed * 2.68 + strandPhase * 1.4);
            waveX = (w1 * 7.2 + w2 * 2.9 + wind.crossDraft * 2.4) * hw * wind.gust;
            waveY = Math.cos(by * 0.0195 - elapsed * 1.62 + strandPhase + 1.9) * 2.1 * hw;
            waveCrest = 0.65 * w1 + 0.35 * w2;
          } else {
            const dirSign = hz === 3 ? -1 : 1;
            const w1 = Math.sin(by * 0.027 - elapsed * 2.28 + strandPhase * 1.25 + dirSign * 0.9);
            const w2 = Math.cos(by * 0.048 - elapsed * 3.35 + seedB[i] * 6.28);
            waveX = (w1 * 6.6 + w2 * 2.6) * hw * wind.gust;
            waveY = (Math.cos(by * 0.027 - elapsed * 2.28 + strandPhase) * 2.4) * hw;
            waveCrest = 0.6 * w1 + 0.4 * w2;
          }

          px += waveX;
          py += waveY;

          if (charIdx > 0) {
            const lumRipple = waveCrest * 26 * hw;
            lum = clamp(lum + lumRipple, 28, 255);
            const idxShift = Math.round(waveCrest * 1.65 * hw);
            charIdx = clamp(charIdx + idxShift, 1, RAMP_LEN - 1);
            if (waveCrest > 0.62 && lum > 155) {
              extraGlow += (waveCrest - 0.62) * 0.45 * hw;
            }
          }

        // ---- INDEPENDENT LAYER 2: REALISTIC ASCII EYES ----
        } else if (reg === R_EYE_L || reg === R_EYE_R) {
          px += faceBreathX;
          py += faceBreathY;
          const res = eyeSystem.evaluateEyeCell(i, lum);
          lum = res.lum;
          if (lum < 14) {
            charIdx = 0;
          } else if (res.isLidSkin) {
            const lidStep = clamp(Math.floor(((lum - 48) / 172) * (LID_SKIN_RAMP.length - 1)), 0, LID_SKIN_RAMP.length - 1);
            charIdx = LID_SKIN_RAMP[lidStep];
          } else {
            charIdx = clamp(Math.floor(Math.pow(lum / 255, 0.92) * (RAMP_LEN - 1)), 1, RAMP_LEN - 1);
          }
          extraGlow += res.shimmer * 0.78;

        // ---- INDEPENDENT LAYER 3: SUBTLE LIVING FACE / HAND / BODY ----
        } else if (reg === R_FACE || reg === R_BINDI) {
          px += faceBreathX;
          py += faceBreathY;
        } else if (reg === R_HAND) {
          px += faceBreathX * 0.55;
          py += handBreathY;
        } else if (reg === R_BODY) {
          py += bodyBreathY;
        }
      }

      // ---- INDEPENDENT LAYER 4: GENTLE ASCII FLICKER & HIGHLIGHT SHIMMER ----
      if (elapsed >= tLock && charIdx > 0 && reg !== R_BINDI && reg !== R_EYE_L && reg !== R_EYE_R) {
        const flicker = Math.sin(elapsed * (1.8 + seedA[i] * 2.9) + seedB[i] * 62.8);
        // Subtle silver shimmer strongest on bright highlights
        const hiWeight = lum > 155 ? 1.0 : 0.42;
        lum = clamp(lum + flicker * 11 * hiWeight, 22, 255);
        // Occasional delicate 1-step ASCII glyph micro-shimmer on ~14% of highlight cells
        if (seedC[i] > 0.86 && lum > 135 && flicker > 0.82) {
          charIdx = clamp(charIdx + (seedA[i] > 0.5 ? 1 : -1), 1, RAMP_LEN - 1);
        }
      }

      // ---- INDEPENDENT LAYER 5: INTERACTIVE CURSOR DISPLACEMENT & RIPPLES ----
      let forceX = 0;
      let forceY = 0;
      let rippleGlint = 0;

      if (interactRamp > 0.01 && elapsed >= tLock) {
        // Region responsiveness: hair flows generously; core face/eyes stay gentle & recognizable
        const resp = reg === R_HAIR ? 1.72
          : (reg === R_EYE_L || reg === R_EYE_R || reg === R_BINDI) ? 0.24
          : reg === R_FACE ? 0.42
          : 0.92;

        // 1) Localized smooth repulsion + soft directional wake around cursor
        if (cursor.active) {
          const dx = px - cursor.px;
          const dy = py - cursor.py;
          const d2 = dx * dx + dy * dy;
          if (d2 < curRadiusSq && d2 > 0.001) {
            const dist = Math.sqrt(d2);
            const falloff = 1 - dist / curRadius;
            const smoothF = falloff * falloff * (3 - 2 * falloff);
            const nx = dx / dist;
            const ny = dy / dist;

            // Gentle radial parting + soft tangential swirl
            const push = 310 * smoothF * resp * interactRamp;
            forceX += nx * push - ny * push * 0.16;
            forceY += ny * push + nx * push * 0.16;

            // Hair catches subtle directional air-current from cursor velocity
            if (reg === R_HAIR && cursor.speed > 12) {
              const drag = smoothF * 0.52 * hairWeight[i] * interactRamp;
              forceX += cursor.vx * drag;
              forceY += cursor.vy * drag;
            }

            rippleGlint += smoothF * 28 * resp;
          }
        }

        // 2) Expanding concentric ripple rings
        for (let r = 0; r < ripples.length; r++) {
          const rp = ripples[r];
          const dx = px - rp.x;
          const dy = py - rp.y;
          const dist = Math.hypot(dx, dy);
          const band = Math.abs(dist - rp.radius);
          if (band < 26 && dist > 1) {
            const wave = Math.cos((band / 26) * Math.PI * 0.5);
            const env = (1 - rp.age / rp.life) * rp.strength * wave * wave;
            const nx = dx / dist;
            const ny = dy / dist;
            const rPush = 240 * env * resp * interactRamp;
            forceX += nx * rPush;
            forceY += ny * rPush;
            rippleGlint += env * 34;
          }
        }
      }

      // Spring-damper integration (always pulls characters smoothly back to 0,0)
      let vx = (curVelX[i] + (forceX - curOffX[i] * springK) * dt) * damping;
      let vy = (curVelY[i] + (forceY - curOffY[i] * springK) * dt) * damping;
      let ox = curOffX[i] + vx * dt;
      let oy = curOffY[i] + vy * dt;

      // Safety clamp so face identity is never distorted
      const maxDisp = reg === R_HAIR ? 34 : (reg === R_FACE || reg === R_EYE_L || reg === R_EYE_R || reg === R_BINDI) ? 7.5 : 20;
      const dMag = Math.hypot(ox, oy);
      if (dMag > maxDisp) {
        const s = maxDisp / dMag;
        ox *= s;
        oy *= s;
      }

      curVelX[i] = vx;
      curVelY[i] = vy;
      curOffX[i] = ox;
      curOffY[i] = oy;

      px += ox;
      py += oy;

      if (rippleGlint > 0.5 && charIdx > 0) {
        lum = clamp(lum + rippleGlint, 0, 255);
        extraGlow += Math.min(0.45, rippleGlint / 90);
      }

      if (charIdx <= 0 || lum < 16) continue;

      // Project to screen space
      const sx = offX + px * scale;
      const sy = offY + py * scale;

      // Frustum cull (vital for crisp 60 FPS during close-up zoom!)
      if (sx < -24 || sx > vw + 24 || sy < -24 || sy > vh + 24) continue;

      // Assign into color/luminance bucket
      const bIdx = HAS_COLOR_PALETTE
        ? colorIdxArr[i]
        : clamp(Math.floor(((lum - 16) / 239) * (BUCKETS - 1)), 0, BUCKETS - 1);
      const pos = bucketCnt[bIdx]++;
      bucketChar[bIdx][pos] = charIdx;
      bucketX[bIdx][pos] = sx;
      bucketY[bIdx][pos] = sy;

      // Subtle glow contribution for rotating circle, scatter burst, highlights & ripples
      if (lum > 186 || extraGlow > 0.14) {
        const gStrength = clamp(((lum - 180) / 75) * 0.55 + extraGlow, 0.1, 1.0);
        glowChar[glowCnt] = charIdx;
        glowX[glowCnt] = sx;
        glowY[glowCnt] = sy;
        glowAlpha[glowCnt] = gStrength;
        glowCnt++;
      }
    }

    // -----------------------------------------------------------------------
    // PHASE 1 ORBITING & SCATTERING SPARKS (rotates with circle, bursts & fades)
    // -----------------------------------------------------------------------
    if (elapsed < PHASE1_END + 0.35) {
      const sparkFade = smoothstep(0.0, 0.35, elapsed) * (1 - smoothstep(PHASE1_END - 1.1, PHASE1_END + 0.25, elapsed));
      if (sparkFade > 0.03) {
        for (let k = 0; k < INTRO_PARTICLES; k++) {
          const p = introP[k];
          let theta;
          let rad;
          if (elapsed < p.scatterAt) {
            theta = p.angle0 + elapsed * p.speed;
            rad = p.radius * ringScale;
          } else {
            const bt = elapsed - p.scatterAt;
            theta = p.angle0 + p.scatterAt * p.speed + bt * 0.95;
            rad = p.radius + bt * p.burstSpeed;
          }

          const px = ringCX + Math.cos(theta) * rad;
          const py = ringCY + Math.sin(theta) * rad;
          const sx = offX + px * scale;
          const sy = offY + py * scale;
          if (sx < -20 || sx > vw + 20 || sy < -20 || sy > vh + 20) continue;

          const bIdx = clamp(p.bucketIdx, 0, BUCKETS - 1);
          const pos = bucketCnt[bIdx]++;
          bucketChar[bIdx][pos] = p.glyphIdx;
          bucketX[bIdx][pos] = sx;
          bucketY[bIdx][pos] = sy;
        }
      }
    }

    // -----------------------------------------------------------------------
    // STRAY DRIFTING HAIR ASCII PARTICLES (detach gently & return naturally)
    // -----------------------------------------------------------------------
    if (elapsed > 3.2 && strayParticles.length > 0) {
      const strayRamp = smoothstep(3.2, 6.2, elapsed);
      for (let k = 0; k < strayParticles.length; k++) {
        const sp = strayParticles[k];
        const hi = sp.homeIdx;
        if (elapsed < lockTime[hi]) continue;

        const cycle = ((elapsed + sp.phase) % sp.period) / sp.period; // 0..1
        // Active drift loop occupies 0..0.68 of cycle, then rests back in hair
        if (cycle > 0.68) continue;
        const p = cycle / 0.68;
        // Smooth out-and-back excursion: sin(pi * p) peaks smoothly then returns to home strand
        const arc = Math.sin(p * Math.PI);
        const arcSmooth = arc * arc;

        const px = baseX[hi] + sp.driftX * arcSmooth * wind.gust
          + Math.sin(p * Math.PI * 2 * sp.curlFreq + sp.phase) * 5.5 * arc;
        const py = baseY[hi] + sp.driftY * arcSmooth
          + Math.cos(p * Math.PI * 2 + sp.phase) * 4.5 * arc;

        const sx = offX + px * scale;
        const sy = offY + py * scale;
        if (sx < -20 || sx > vw + 20 || sy < -20 || sy > vh + 20) continue;

        const lum = (92 + 78 * arc) * strayRamp;
        if (lum < 22) continue;

        const bIdx = HAS_COLOR_PALETTE
          ? colorIdxArr[hi]
          : clamp(Math.floor(((lum - 16) / 239) * (BUCKETS - 1)), 0, BUCKETS - 1);
        const pos = bucketCnt[bIdx]++;
        bucketChar[bIdx][pos] = sp.glyphIdx;
        bucketX[bIdx][pos] = sx;
        bucketY[bIdx][pos] = sy;
      }
    }

    // =======================================================================
    // RENDER PASS 1: PURE #000000 BACKGROUND + IMAGE REVEAL + ASCII CHARACTERS
    // =======================================================================
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, vw, vh);

    const revealBlend = smootherstep(4.2, 6.2, elapsed);
    if (sourceImgReady && sourceImg && revealBlend > 0.005) {
      ctx.save();
      ctx.globalAlpha = revealBlend * 0.44;
      ctx.drawImage(sourceImg, offX, offY, SRC_W * scale, SRC_H * scale);
      ctx.restore();
    }

    // Font size scales dynamically with camera zoom so characters stay razor-sharp
    const fontSize = Math.max(5.5, CELL_H * scale * 1.13);
    ctx.font = `500 ${fontSize.toFixed(2)}px "SF Mono", "Menlo", "Consolas", "Liberation Mono", "Courier New", monospace`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.globalAlpha = (sourceImgReady && sourceImg) ? (1.0 - 0.16 * revealBlend) : 1.0;

    for (let b = 0; b < BUCKETS; b++) {
      const cnt = bucketCnt[b];
      if (cnt === 0) continue;
      ctx.fillStyle = PALETTE[b];
      const chars = bucketChar[b];
      const xs = bucketX[b];
      const ys = bucketY[b];
      for (let j = 0; j < cnt; j++) {
        ctx.fillText(RAMP[chars[j]], xs[j], ys[j]);
      }
    }
    ctx.globalAlpha = 1.0;

    // =======================================================================
    // RENDER PASS 2: SUBTLE SILVER-WHITE BLOOM ON BRIGHTEST CHARACTERS & EYES
    // =======================================================================
    if (glowCnt > 0) {
      const gw = glowCanvas.width;
      const gh = glowCanvas.height;
      const gsx = gw / vw;
      const gsy = gh / vh;

      glowCtx.clearRect(0, 0, gw, gh);
      const gFontSize = Math.max(2.5, fontSize * gsy * 1.18);
      glowCtx.font = `600 ${gFontSize.toFixed(2)}px "SF Mono", "Menlo", "Consolas", monospace`;
      glowCtx.textAlign = 'center';
      glowCtx.textBaseline = 'middle';
      glowCtx.fillStyle = 'rgba(236, 244, 255, 0.85)';

      for (let j = 0; j < glowCnt; j++) {
        if (glowAlpha[j] > 0.22) {
          glowCtx.fillText(RAMP[glowChar[j]], glowX[j] * gsx, glowY[j] * gsy);
        }
      }

      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      ctx.globalAlpha = 0.28;
      if ('filter' in ctx) {
        ctx.filter = 'blur(3.5px)';
      }
      ctx.drawImage(glowCanvas, 0, 0, vw, vh);
      ctx.restore();
    }

    // =======================================================================
    // RENDER PASS 3: ANALOG 35MM FILM GRAIN + SOFT AESTHETIC VIGNETTE
    // =======================================================================
    if (grainPatterns.length > 0) {
      ctx.save();
      ctx.globalCompositeOperation = 'overlay';
      ctx.globalAlpha = 0.22;
      ctx.fillStyle = grainPatterns[Math.floor(elapsed * 12) % grainPatterns.length];
      ctx.fillRect(0, 0, vw, vh);
      ctx.restore();
    }

    if (revealBlend > 0.02 && typeof ctx.createRadialGradient === 'function') {
      ctx.save();
      const radMax = Math.hypot(vw * 0.5, vh * 0.5);
      const vig = ctx.createRadialGradient(vw * 0.5, vh * 0.48, radMax * 0.42, vw * 0.5, vh * 0.5, radMax * 1.05);
      vig.addColorStop(0, 'rgba(0,0,0,0)');
      vig.addColorStop(1, `rgba(0,0,0,${(0.46 * revealBlend).toFixed(3)})`);
      ctx.fillStyle = vig;
      ctx.fillRect(0, 0, vw, vh);
      ctx.restore();
    }

    // =======================================================================
    // RENDER PASS 4: ANIMATED "Happy Birthday" LETTER-BY-LETTER REVEAL
    // =======================================================================
    const TITLE_START = 4.65;
    if (elapsed > TITLE_START) {
      const titleFade = smoothstep(TITLE_START, TITLE_START + 0.85, elapsed);
      const titleY = vh * 0.865;

      // Subtle soft bottom scrim so typography remains crisp & dreamy
      if (typeof ctx.createLinearGradient === 'function') {
        ctx.save();
        const scrim = ctx.createLinearGradient(0, vh * 0.70, 0, vh);
        scrim.addColorStop(0, 'rgba(0,0,0,0)');
        scrim.addColorStop(1, `rgba(0,0,0,${(0.62 * titleFade).toFixed(3)})`);
        ctx.fillStyle = scrim;
        ctx.fillRect(0, vh * 0.70, vw, vh * 0.30);
        ctx.restore();
      }

      const TITLE_TEXT = 'Happy Birthday Nirmal';
      const titleFontSize = clamp(Math.min(vw * 0.064, vh * 0.062), 22, 58);
      ctx.save();
      ctx.font = `italic 500 ${titleFontSize.toFixed(1)}px "Georgia", "Palatino Linotype", "Times New Roman", serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';

      // Pre-measure character advances so per-letter animation stays centered cleanly
      const widths = new Array(TITLE_TEXT.length);
      let totalW = 0;
      const track = titleFontSize * 0.04;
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

        const charStart = TITLE_START + k * 0.065;
        const cp = clamp((elapsed - charStart) / 0.65, 0, 1);
        if (cp <= 0) continue;

        const ease = smootherstep(0, 1, cp);
        const wave = Math.sin(elapsed * 2.1 - k * 0.42) * 0.5 + 0.5;
        const floatY = (1 - ease) * 18 + Math.sin(elapsed * 1.8 + k * 0.5) * 1.8 * ease;
        const driftX = (1 - ease) * ((k - (TITLE_TEXT.length - 1) * 0.5) * 3.0);
        const alpha = ease * (0.86 + 0.14 * wave);

        ctx.shadowColor = `rgba(255, 190, 210, ${(0.55 * ease).toFixed(3)})`;
        ctx.shadowBlur = 14 + 6 * wave;
        ctx.fillStyle = `rgba(255, ${Math.round(236 + 12 * wave)}, ${Math.round(242 + 10 * wave)}, ${alpha.toFixed(3)})`;
        ctx.fillText(ch, cx + driftX, titleY + floatY);

        // Brief ASCII sparkle burst as each letter lands
        if (cp > 0.12 && cp < 0.88) {
          const spAlpha = Math.sin(((cp - 0.12) / 0.76) * Math.PI) * 0.85;
          ctx.shadowBlur = 6;
          ctx.font = `500 ${Math.max(10, titleFontSize * 0.28).toFixed(1)}px "SF Mono", "Consolas", monospace`;
          ctx.fillStyle = `rgba(255, 224, 236, ${spAlpha.toFixed(3)})`;
          ctx.fillText(k % 2 === 0 ? '*' : '+', cx + (1 - cp) * 10, titleY - titleFontSize * 0.52 * (0.6 + cp * 0.6));
          ctx.font = `italic 500 ${titleFontSize.toFixed(1)}px "Georgia", "Palatino Linotype", "Times New Roman", serif`;
        }
      }

      // Delicate subtle ornament rule above "Happy Birthday"
      const ruleAlpha = smoothstep(TITLE_START + 0.9, TITLE_START + 1.9, elapsed) * 0.72;
      if (ruleAlpha > 0.01) {
        ctx.shadowBlur = 8;
        ctx.font = `500 ${Math.max(10, titleFontSize * 0.24).toFixed(1)}px "SF Mono", "Consolas", monospace`;
        ctx.fillStyle = `rgba(255, 216, 228, ${ruleAlpha.toFixed(3)})`;
        ctx.fillText('✦   ·   ✦', vw * 0.5, titleY - titleFontSize * 0.72);
      }

      ctx.restore();
    }

    requestAnimationFrame(renderFrame);
  }

  // Non-intrusive inspection hook (invisible to users, useful for automated frame verification)
  window.__WALLPAPER__ = {
    setElapsed(t) { manualElapsed = t; },
    clearElapsed() { manualElapsed = null; startTime = performance.now(); },
    setBlink(b) { eyeSystem.forcedBlink = b; },
    setCursor(x, y) { cursor.onMove(x, y); },
    clearCursor() { cursor.onLeave(); },
    getStats() {
      return {
        cells: N,
        scale: camera.scale,
        zoomProgress: camera.zoomProgress,
        blink: eyeSystem.blink,
        gazeX: eyeSystem.gazeX,
        gazeY: eyeSystem.gazeY,
      };
    }
  };

  // Optional URL query inspection overrides (inactive during normal wallpaper viewing)
  const params = new URLSearchParams(window.location.search);
  if (params.has('_t')) {
    manualElapsed = parseFloat(params.get('_t')) || 0;
  }
  if (params.has('_blink')) {
    eyeSystem.forcedBlink = clamp(parseFloat(params.get('_blink')) || 0, 0, 1);
  }
  if (params.has('_cx') && params.has('_cy')) {
    const cx = parseFloat(params.get('_cx')) * window.innerWidth;
    const cy = parseFloat(params.get('_cy')) * window.innerHeight;
    cursor.onMove(cx, cy);
  }

  requestAnimationFrame(renderFrame);
})();
