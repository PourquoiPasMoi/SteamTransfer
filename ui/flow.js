'use strict';
/* Flow: the speed of a transfer over the last minute, drawn on a canvas (no libraries).
   The technique is DownLite's flow chart (IDM - Light/ui/flow.js): a monotone cubic through the samples so
   the line never dips below the axis, a soft glow and a faint fill, a scale that eases toward the visible peak,
   a window that slides continuously between samples, and a dot at "now". Here it is generic: one rate above
   the axis and, for torrents, the upload rate mirrored below it. Colours come from tokens.css. */

const Flow = (() => {
  const WINDOW_MS = 60_000;
  const KEEP = 240;                       // samples kept per key (about 4 per second for a minute)
  /** key -> { samples: [{ t, down, up }] }; up is null when the key has no second line */
  const history = new Map();
  const charts = new Set();
  let looping = false;
  let slowTimer = 0;

  const reduced = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  /** Add a reading. Readings closer than 120 ms replace each other. */
  function record(key, down, up = null) {
    const now = performance.now();
    let h = history.get(key);
    if (!h) history.set(key, (h = { samples: [] }));
    const last = h.samples.at(-1);
    // engines report in bursts, so blend with the previous reading
    const blend = (prev, v) => (prev == null ? v : prev * 0.5 + v * 0.5);
    const sample = { t: now, down: Math.max(0, blend(last?.down, down || 0)), up: up == null ? null : Math.max(0, blend(last?.up, up)) };
    if (last && now - last.t < 120) h.samples[h.samples.length - 1] = sample;
    else h.samples.push(sample);
    if (h.samples.length > KEEP) h.samples.shift();
    if (history.size > 24) prune(now);
    wake();
  }

  /** The transfer stopped: one zero reading, so the line falls to the axis and slides out to the left. */
  function stop(key) {
    const h = history.get(key);
    const last = h?.samples.at(-1);
    if (!last || (last.down === 0 && !last.up)) return;
    h.samples.push({ t: performance.now(), down: 0, up: last.up == null ? null : 0 });
    wake();
  }

  function forget(key) { history.delete(key); }

  function prune(now) {
    for (const [k, h] of history) if (!h.samples.length || now - h.samples.at(-1).t > WINDOW_MS + 5000) history.delete(k);
  }

  /** Something of this key is still inside the window. */
  const alive = (key) => {
    const last = history.get(key)?.samples.at(-1);
    return !!last && performance.now() - last.t < WINDOW_MS + 3000;
  };

  // ---------- one loop for every chart on screen: every frame while something moves, paused when hidden ----------
  function wake() {
    if (reduced()) {
      if (!slowTimer) slowTimer = setInterval(drawAll, 1000);
      return;
    }
    if (looping || document.hidden) return;
    looping = true;
    requestAnimationFrame(frame);
  }

  function frame() {
    let moving = false;
    for (const c of charts) {
      if (!c.canvas.isConnected) { c.destroy(); continue; }
      c.draw();
      if (alive(c.key) || c.settling()) moving = true;
    }
    if (moving && !document.hidden) requestAnimationFrame(frame);
    else looping = false;
  }

  function drawAll() {
    for (const c of charts) {
      if (!c.canvas.isConnected) { c.destroy(); continue; }
      c.draw();
    }
    if (!charts.size) { clearInterval(slowTimer); slowTimer = 0; }
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { wake(); drawAll(); } });

  // ---------- drawing helpers ----------
  const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

  /** A round step in 1024-based units, about `lines` gridlines over `max`. With fewer than three, the step rounds
   *  down so that at least one line still fits. */
  function niceStep(max, lines = 3) {
    let unit = 1;
    while (max / unit >= 1024 && unit < 1024 ** 3) unit *= 1024;
    const raw = max / unit / lines;
    const p = 10 ** Math.floor(Math.log10(raw || 1));
    const n = raw / p;
    const nice = lines >= 3 ? (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) : (n >= 5 ? 5 : n >= 2 ? 2 : 1);
    return nice * p * unit;
  }

  function fmtRate(b) {
    if (b <= 0) return '0';
    const u = ['B', 'K', 'M', 'G'];
    let i = 0;
    while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
    return `${Number.isInteger(b) ? b : b.toFixed(1)}${u[i]}`;
  }

  class Chart {
    constructor(canvas) {
      for (const c of charts) if (!c.canvas.isConnected) c.destroy();   // a closed details panel leaves its chart behind
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.key = null;
      this.mirror = false;
      this.scaleMax = 1;
      this.upMax = 1;
      this.lastFrame = 0;
      this.colors = null;
      this.colorAge = 0;
      this.ro = new ResizeObserver(() => this.resize());
      this.ro.observe(canvas);
      charts.add(this);
      this.resize();
    }

    /** Show the history of `key`. `mirror` adds the upload half below the axis. */
    setKey(key, { mirror = false } = {}) {
      if (key !== this.key) { this.scaleMax = 1; this.upMax = 1; }
      this.key = key;
      this.mirror = mirror;
      this.draw();
      wake();
    }

    destroy() { this.ro.disconnect(); charts.delete(this); }

    settling() { return false; }

    resize() {
      const r = this.canvas.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      const w = Math.max(1, Math.round(r.width * dpr)), h = Math.max(1, Math.round(r.height * dpr));
      if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h; }
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      this.colors = null;
      this.draw();
    }

    palette() {
      if (!this.colors || ++this.colorAge > 120) {
        this.colorAge = 0;
        this.colors = {
          muted: css('--st-text-faint'), line: css('--st-border'), down: css('--st-citron'), up: css('--st-flow-up'),
          mono: css('--st-mono'),
        };
      }
      return this.colors;
    }

    /** Monotone cubic through the points: smooth, and it never overshoots below the axis. */
    path(points) {
      const ctx = this.ctx, n = points.length;
      if (n === 0) return;
      ctx.moveTo(points[0][0], points[0][1]);
      if (n === 1) return;
      const dx = [], m = [], t = [];
      for (let i = 0; i < n - 1; i++) {
        dx[i] = points[i + 1][0] - points[i][0] || 1e-6;
        m[i] = (points[i + 1][1] - points[i][1]) / dx[i];
      }
      t[0] = m[0];
      t[n - 1] = m[n - 2];
      for (let i = 1; i < n - 1; i++) t[i] = m[i - 1] * m[i] <= 0 ? 0 : (m[i - 1] + m[i]) / 2;
      for (let i = 0; i < n - 1; i++) {
        const [x0, y0] = points[i];
        const [x1, y1] = points[i + 1];
        const hh = dx[i] / 3;
        ctx.bezierCurveTo(x0 + hh, y0 + t[i] * hh, x1 - hh, y1 - t[i + 1] * hh, x1, y1);
      }
    }

    stroke(points, color, width, glow) {
      const ctx = this.ctx;
      ctx.beginPath();
      this.path(points);
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.shadowColor = glow ? color : 'transparent';
      ctx.shadowBlur = glow ? 8 : 0;
      ctx.stroke();
      ctx.shadowBlur = 0;
    }

    draw() {
      const ctx = this.ctx, canvas = this.canvas;
      const W = canvas.clientWidth, H = canvas.clientHeight;
      if (!W || !H) return;
      ctx.clearRect(0, 0, W, H);
      const c = this.palette();
      ctx.font = `11px ${c.mono}`;

      const left = 54, right = 10, top = 10, bottom = 4;
      const axisH = 20;                                   // the time labels
      const plotW = W - left - right;
      let upH, downH, yZero, yMirror;
      if (this.mirror) {
        const total = H - top - bottom - axisH;
        upH = total * 0.62;
        downH = total - upH;
        yZero = top + upH;                                 // download baseline
        yMirror = yZero + axisH;                           // upload baseline
      } else {
        upH = H - top - bottom - axisH;
        downH = 0;
        yZero = top + upH;
        yMirror = yZero;
      }
      const now = performance.now();
      const xOf = (t) => left + plotW * (1 - (now - t) / WINDOW_MS);
      const samples = (history.get(this.key)?.samples ?? []).filter((s) => now - s.t <= WINDOW_MS + 1000);

      // the scale eases toward the visible peak (time based) and never sits below it
      const peak = Math.max(1, ...samples.map((s) => s.down)) * 1.12;
      const dt = Math.min(0.25, (now - (this.lastFrame || now)) / 1000);
      this.lastFrame = now;
      this.scaleMax += (peak - this.scaleMax) * Math.min(1, dt * (peak > this.scaleMax ? 6 : 1.2));
      if (this.scaleMax < peak / 1.12) this.scaleMax = peak / 1.12;
      const step = niceStep(this.scaleMax, Math.max(1, Math.min(3, Math.floor(upH / 36))));

      ctx.textBaseline = 'middle';
      ctx.textAlign = 'right';
      ctx.lineWidth = 1;
      const hline = (y) => {
        ctx.strokeStyle = c.line;
        ctx.beginPath(); ctx.moveTo(left, Math.round(y) + 0.5); ctx.lineTo(W - right, Math.round(y) + 0.5); ctx.stroke();
      };
      for (let v = 0; v <= this.scaleMax * 1.001; v += step) {
        const y = yZero - (v / this.scaleMax) * upH;
        hline(y);
        ctx.fillStyle = c.muted;
        ctx.fillText(v === 0 ? '0' : `${fmtRate(v)}/s`, left - 8, y);
      }
      let upScale = 1;
      if (this.mirror) {
        const upPeak = Math.max(1, ...samples.map((s) => s.up || 0)) * 1.12;
        this.upMax += (upPeak - this.upMax) * Math.min(1, dt * (upPeak > this.upMax ? 6 : 1.2));
        if (this.upMax < upPeak / 1.12) this.upMax = upPeak / 1.12;
        upScale = this.upMax;
        const upStep = niceStep(this.upMax, Math.max(1, Math.min(3, Math.floor(downH / 34))));
        for (let v = upStep; v <= upScale * 1.001; v += upStep) {
          const y = yMirror + (v / upScale) * downH;
          hline(y);
          ctx.fillStyle = c.muted;
          ctx.fillText(`${fmtRate(v)}/s`, left - 8, y);
        }
        hline(yMirror);
      }
      ctx.fillStyle = c.muted;
      const labelY = this.mirror ? yZero + axisH / 2 : yZero + axisH / 2 + 2;
      for (const sec of [60, 45, 30, 15, 0]) {
        ctx.textAlign = sec === 60 ? 'left' : sec === 0 ? 'right' : 'center';
        ctx.fillText(sec === 0 ? 'now' : `−${sec}s`, left + plotW * (1 - sec / 60), labelY);
      }

      if (samples.length === 0) {
        ctx.textAlign = 'center';
        ctx.fillText('Speed appears here while it runs', left + plotW / 2, top + upH / 2);
        return;
      }

      ctx.save();
      ctx.beginPath();
      ctx.rect(left, 0, plotW, H);
      ctx.clip();

      const series = (pick, base, scale, span, dir) => {
        const pts = [[xOf(samples[0].t - 2500), base]];            // rise gently from the axis
        for (const s of samples) pts.push([xOf(s.t), base - dir * ((pick(s) / scale) * span)]);
        pts.push([xOf(now), pts.at(-1)[1]]);                        // carry to "now": no jump at the edge
        return pts;
      };

      if (this.mirror) this.stroke(series((s) => s.up || 0, yMirror, upScale, downH, -1), c.up, 1.5, true);

      const down = series((s) => s.down, yZero, this.scaleMax, upH, 1);
      const grad = ctx.createLinearGradient(0, yZero - upH, 0, yZero);
      grad.addColorStop(0, `${c.down}2e`);
      grad.addColorStop(1, `${c.down}00`);
      ctx.beginPath();
      this.path(down);
      ctx.lineTo(down.at(-1)[0], yZero);
      ctx.lineTo(down[0][0], yZero);
      ctx.closePath();
      ctx.fillStyle = grad;
      ctx.fill();
      this.stroke(down, c.down, 2, true);

      if (now - samples.at(-1).t < 2500) {
        const [hx, hy] = down.at(-1);
        ctx.beginPath();
        ctx.arc(hx - 2, hy, 3, 0, Math.PI * 2);
        ctx.fillStyle = c.down;
        ctx.shadowColor = c.down;
        ctx.shadowBlur = 10;
        ctx.fill();
        ctx.shadowBlur = 0;
      }
      ctx.restore();
    }
  }

  return { record, stop, forget, alive, Chart, fmtRate };
})();
