// 4DGS player: plays a SplatPipe faithful 4D file (.f4d) in the page, interactively.
// Nothing heavy loads until the visitor presses "View in 3D".
const PC = 'https://cdn.jsdelivr.net/npm/playcanvas@2.24.1/build/playcanvas.min.mjs';
const CONTROLS = 'https://cdn.jsdelivr.net/npm/playcanvas@2.24.1/scripts/esm/camera-controls.mjs';
// phones get a smaller look-ahead and pixel ratio: iOS gives each tab little memory
const SMALL = matchMedia('(pointer: coarse)').matches || (navigator.deviceMemory || 8) <= 4;
const AHEAD = SMALL ? 3 : 6, BEHIND = 1;

const mb = (b) => `${Math.round(b / 2 ** 20)} MB`;
const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

// float16 -> float32
const HALF = (() => {
  const t = new Float32Array(65536);
  for (let h = 0; h < 65536; h++) {
    const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 0x1f, m = h & 0x3ff;
    t[h] = e === 0 ? s * m * 2 ** -24 : e === 31 ? (m ? NaN : s * Infinity) : s * (1 + m / 1024) * 2 ** (e - 15);
  }
  return t;
})();

const gunzip = async (u8) => new Uint8Array(await new Response(new Blob([u8]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());

async function download(urls, total, onProgress) {
  // the file is stored in parts (GitHub limits file size): download them back to back into one buffer
  let got = 0;
  const chunks = [];
  for (const url of urls) {
    const r = await fetch(url);
    if (!r.ok) throw new Error('The 4D file could not be loaded.');
    const reader = r.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value); got += value.byteLength; onProgress(Math.min(1, got / total));
    }
  }
  const file = new Uint8Array(got);
  for (let o = 0, i = 0; i < chunks.length; o += chunks[i].byteLength, i++) file.set(chunks[i], o);
  chunks.length = 0;
  return file;
}

// F4D3 (compact website form, made by SplatPipe's web4d.py): the base splat is a .sog file, unpacked by PlayCanvas;
// each moment holds 1-byte changes of the moving splats only, relative to the moment before (every key_every-th
// moment relative to the base, so the player can jump anywhere).
async function fetchF4D3(pc, app, urls, total, sogUrl, onProgress) {
  const file = await download(urls, total, onProgress);
  if (String.fromCharCode(...file.subarray(0, 4)) !== 'F4D3') throw new Error('Not a 4D file.');
  const hl = new DataView(file.buffer, file.byteOffset).getUint32(4, true);
  const h = JSON.parse(new TextDecoder().decode(file.subarray(8, 8 + hl)));
  let off = 8 + hl;
  const blocks = h.z_bytes.map((sz) => { const b = file.subarray(off, off + sz); off += sz; return b; });
  const mvBytes = await gunzip(blocks[0]);
  const mv = new Uint32Array(mvBytes.buffer.slice(mvBytes.byteOffset, mvBytes.byteOffset + mvBytes.byteLength));
  const asset = new pc.Asset('f4d-base', 'gsplat', { url: sogUrl }, { decompress: true });
  app.assets.add(asset);
  await new Promise((ok, no) => { asset.once('load', ok); asset.once('error', (e) => no(new Error(String(e)))); app.assets.load(asset); });
  const gd = asset.resource.gsplatData;
  // phones skip the view-dependent colour detail (SH), as for the other format
  const props = h.props.filter((p) => !(SMALL && p.startsWith('f_rest')) && gd.getProp(p));
  const base = props.map((p) => gd.getProp(p));
  app.assets.remove(asset);
  return { v3: true, h, base, props, mv, blocks, state: null };
}

// The moving splats' values at moment k ({group: [column arrays]}), decoded once and kept while they're near the
// playhead: whole moments and the smooth in-between steps are both built from them.
async function valsOf(dec, k) {
  if (!dec.vals) dec.vals = new Map();
  if (!dec.vals.has(k)) dec.vals.set(k, await advance3(dec, k));
  return dec.vals.get(k);
}

async function buildFrame3(pc, dec, k) {
  return data3(pc, dec, await valsOf(dec, k));
}

// Smooth playback: a step part-way (f, 0..1) from moment k to k+1. The splats keep their identity from one moment to
// the next, so each moving splat glides between its two places: position, size, colour and opacity in a straight line,
// rotation along the shorter way round. Nothing is retrained and nothing extra is downloaded.
async function blendFrame3(pc, dec, k, f) {
  const a = await valsOf(dec, k), b = await valsOf(dec, k + 1);
  const out = {}, g1 = 1 - f;
  for (const [g, cols] of Object.entries(dec.h.groups)) {
    out[g] = cols.map((c, ci) => { const x = a[g][ci], y = b[g][ci], o = new Float32Array(x.length); for (let i = 0; i < o.length; i++) o[i] = x[i] * g1 + y[i] * f; return o; });
    const r = cols.map((c, ci) => [c, ci]).filter(([c]) => /^rot_[0-3]$/.test(c)).map(([, ci]) => ci);
    if (r.length === 4) {
      const [qa, qb, q] = [a[g], b[g], out[g]].map((v) => r.map((ci) => v[ci]));
      for (let i = 0; i < q[0].length; i++) {
        const d = qa[0][i] * qb[0][i] + qa[1][i] * qb[1][i] + qa[2][i] * qb[2][i] + qa[3][i] * qb[3][i];
        if (d < 0) for (let c = 0; c < 4; c++) q[c][i] = qa[c][i] * g1 - qb[c][i] * f;     // same rotation, other sign
        const len = Math.hypot(q[0][i], q[1][i], q[2][i], q[3][i]) || 1;
        for (let c = 0; c < 4; c++) q[c][i] /= len;
      }
    }
  }
  return data3(pc, dec, out);
}

function data3(pc, dec, vals) {
  const { h, base, props, mv } = dec, M = mv.length, n = h.splats;
  const ix = Object.fromEntries(props.map((p, i) => [p, i]));
  const storage = base.slice();
  for (const [g, cols] of Object.entries(h.groups)) cols.forEach((c, ci) => {
    const i = ix[c]; if (i === undefined) return;
    const a = base[i].slice(), v = vals[g][ci];
    for (let m = 0; m < M; m++) a[mv[m]] = v[m];
    storage[i] = a;
  });
  return new pc.GSplatData([{ name: 'vertex', count: n,
    properties: props.map((name, c) => ({ type: 'float', name, storage: storage[c], byteSize: 4 })) }]);
}

async function advance3(dec, k) {
  const { h, base, props, mv } = dec, M = mv.length, key = h.key_every || h.frames;
  const ix = Object.fromEntries(props.map((p, i) => [p, i]));
  const groups = Object.entries(h.groups);
  let st = dec.state;
  if (!st || st.k >= k || Math.floor(st.k / key) !== Math.floor(k / key)) {
    // start a fresh run at the keyframe before k (moving values = the base)
    st = { k: k - (k % key) - 1, vals: {} };
    for (const [g, cols] of groups) st.vals[g] = cols.map((c) => { const a = new Float32Array(M), b = base[ix[c]]; for (let i = 0; i < M; i++) a[i] = b[mv[i]]; return a; });
  }
  for (let j = st.k + 1; j <= k; j++) {
    const blk = await gunzip(dec.blocks[1 + j]);
    let tot = 0; for (const [, cols] of groups) tot += cols.length * M;
    const d8 = new Int8Array(blk.buffer, blk.byteOffset, tot);
    const dv = new DataView(blk.buffer, blk.byteOffset);
    const ne = dv.getUint32(tot, true), esc = new Map();
    for (let e = 0; e < ne; e++) esc.set(dv.getUint32(tot + 4 + 4 * e, true), dv.getInt16(tot + 4 + 4 * ne + 2 * e, true));
    const fromBase = j % key === 0;
    let pos = 0;
    for (const [g, cols] of groups) {
      const step = h.steps[g];
      cols.forEach((c, ci) => {
        const a = st.vals[g][ci], b = base[ix[c]];
        for (let i = 0; i < M; i++, pos++) {
          let d = d8[pos]; if (d === -128) d = esc.get(pos) ?? 0;
          a[i] = (fromBase ? b[mv[i]] : a[i]) + d * step;
        }
      });
    }
    st.k = j;
  }
  dec.state = st;
  const copy = {};
  for (const [g] of groups) copy[g] = st.vals[g].map((a) => a.slice());
  return copy;
}

// F4ST (spacetime 4DGS, made by SplatPipe's export_spacetime.py): every splat is stored once with a centre time, a
// lifetime and a velocity, so any moment is worked out on the spot (continuous time: any speed, any frame rate).
//   position at t = mean + velocity * (t - centre)      opacity at t = opacity * exp(-0.5 * ((t - centre) / lifetime)^2)
// Splats outside their lifetime are left out of that moment altogether.
async function fetchF4ST(urls, total, onProgress) {
  const file = await download(urls, total, onProgress);
  if (String.fromCharCode(...file.subarray(0, 4)) !== 'F4ST') throw new Error('Not a spacetime 4D file.');
  const hl = new DataView(file.buffer, file.byteOffset).getUint32(4, true);
  const h = JSON.parse(new TextDecoder().decode(file.subarray(8, 8 + hl)));
  const raw = await gunzip(file.subarray(8 + hl));
  const n = h.splats, col = {};
  let off = 0;
  for (const p of h.props) {
    const f32 = h.f32.includes(p), bytes = n * (f32 ? 4 : 2);
    const skip = SMALL && p.startsWith('f_rest');            // phones skip the colour detail, as for the other formats
    if (!skip) {
      if (f32) col[p] = new Float32Array(raw.buffer.slice(raw.byteOffset + off, raw.byteOffset + off + bytes));
      else { const u = new Uint16Array(raw.buffer.slice(raw.byteOffset + off, raw.byteOffset + off + bytes)), a = new Float32Array(n); for (let i = 0; i < n; i++) a[i] = HALF[u[i]]; col[p] = a; }
    }
    off += bytes;
  }
  // each splat's alive window (opacity above 1/255): |t - centre| < 3.33 x lifetime; sorted by start for quick lookups
  const lo = new Float32Array(n), hi = new Float32Array(n);
  for (let i = 0; i < n; i++) { const w = 3.33 * col.dur[i]; lo[i] = col.tau[i] - w; hi[i] = col.tau[i] + w; }
  const perm = Uint32Array.from({ length: n }, (_, i) => i).sort((a, b) => lo[a] - lo[b]);
  // store the splats in that order, so each moment reads and writes memory in runs instead of jumping around
  for (const p of Object.keys(col)) { const a = col[p], b = new Float32Array(n); for (let i = 0; i < n; i++) b[i] = a[perm[i]]; col[p] = b; }
  const lo2 = new Float32Array(n), hi2 = new Float32Array(n);
  for (let i = 0; i < n; i++) { lo2[i] = lo[perm[i]]; hi2[i] = hi[perm[i]]; }
  const order = Uint32Array.from({ length: n }, (_, i) => i);
  const out = ['x', 'y', 'z', 'opacity', ...h.props.filter((p) => /^(scale_|rot_|f_dc_|f_rest_)/.test(p) && col[p])];
  return { spacetime: true, h: { ...h, splats: n }, col, lo: lo2, hi: hi2, order, out };
}

function buildST(pc, dec, t) {
  const { col, lo, hi, order, out } = dec;
  const buf = dec.idxBuf || (dec.idxBuf = new Uint32Array(order.length));
  let m = 0;
  for (let j = 0; j < order.length; j++) { const i = order[j]; if (lo[i] > t) break; if (hi[i] >= t) buf[m++] = i; }
  const idx = buf.subarray(0, m), arrs = Object.fromEntries(out.map((p) => [p, new Float32Array(m)]));
  const { x, y, z, vx, vy, vz, tau, dur, opacity } = col;
  for (let k = 0; k < m; k++) {
    const i = idx[k], dt = t - tau[i], life = Math.exp(-0.5 * (dt / dur[i]) ** 2);
    arrs.x[k] = x[i] + vx[i] * dt; arrs.y[k] = y[i] + vy[i] * dt; arrs.z[k] = z[i] + vz[i] * dt;
    const o = Math.min(1 - 1e-6, Math.max(1e-6, life / (1 + Math.exp(-opacity[i]))));
    arrs.opacity[k] = Math.log(o / (1 - o));
  }
  for (const p of out.slice(4)) { const s = col[p], d = arrs[p]; for (let k = 0; k < m; k++) d[k] = s[idx[k]]; }
  return new pc.GSplatData([{ name: 'vertex', count: m,
    properties: out.map((name) => ({ type: 'float', name, storage: arrs[name], byteSize: 4 })) }]);
}

// Spacetime, fast path: every splat goes to the GPU once (shape, turn, colour never change over time). Each moment
// then only rewrites, for the splats alive then, where they are and how visible they are (4 numbers each) in the
// textures already on the GPU, and switches off the ones that just died. No rebuilding, so big clips play in real time.
function buildSTLive(pc, dec, device) {
  const { col, h } = dec, n = h.splats;
  const props = ['x', 'y', 'z', 'opacity', ...h.props.filter((p) => /^(scale_|rot_|f_dc_|f_rest_)/.test(p) && col[p])];
  const data = new pc.GSplatData([{ name: 'vertex', count: n,
    properties: props.map((name) => ({ type: 'float', name, storage: col[name], byteSize: 4 })) }]);
  const res = new pc.GSplatResource(device, data);
  const texA = res.streams.getTexture('transformA'), texC = res.streams.getTexture('splatColor');
  const A = new Float32Array(texA.lock().buffer); texA.unlock();          // x y z (+ packed turn, left alone)
  const C = texC.lock();                                                   // r g b a as half floats
  for (let i = 0; i < n; i++) C[i * 4 + 3] = 0;                            // nothing visible until its moment
  texC.unlock();
  const sig = new Float32Array(n);
  for (let i = 0; i < n; i++) sig[i] = 1 / (1 + Math.exp(-col.opacity[i]));
  const ab = res.aabb; ab.halfExtents.mulScalar(1.25);                    // room for the motion
  const f2h = pc.FloatPacking.float2Half, H = new Uint16Array(4097);     // visibility 0..1 -> half float, by table
  for (let q = 0; q <= 4096; q++) H[q] = f2h(q / 4096);
  return { res, texA, texC, A, C, sig, dec, H, ONCE: pc.WORKBUFFER_UPDATE_ONCE, alive: new Uint32Array(n), next: new Uint32Array(n), nAlive: 0, t: null,
           times: { set: 0, upload: 0 } };
}

function setSTLive(L, t) {
  const t0 = performance.now();
  const { col, lo, hi, order } = L.dec, { A, C, sig, H } = L, centers = L.res.centers;
  for (let k = 0; k < L.nAlive; k++) C[L.alive[k] * 4 + 3] = 0;           // last moment's splats: off
  const { x, y, z, vx, vy, vz, tau, dur } = col, nx = L.next;
  let m = 0;
  for (let j = 0; j < order.length; j++) {
    const i = order[j]; if (lo[i] > t) break; if (hi[i] < t) continue;
    const dt = t - tau[i], life = Math.exp(-0.5 * (dt / dur[i]) ** 2);
    const px = x[i] + vx[i] * dt, py = y[i] + vy[i] * dt, pz = z[i] + vz[i] * dt;
    A[i * 4] = px; A[i * 4 + 1] = py; A[i * 4 + 2] = pz;
    centers[i * 3] = px; centers[i * 3 + 1] = py; centers[i * 3 + 2] = pz;
    C[i * 4 + 3] = H[(Math.min(1, life * sig[i]) * 4096 + 0.5) | 0];
    nx[m++] = i;
  }
  L.next = L.alive; L.alive = nx; L.nAlive = m; L.t = t;
  const t1 = performance.now();
  L.texA.lock(); L.texA.unlock(); L.texC.lock(); L.texC.unlock();          // upload the changed textures
  L.times.set = L.times.set * 0.8 + (t1 - t0) * 0.2; L.times.upload = L.times.upload * 0.8 + (performance.now() - t1) * 0.2;
  // depth sorting gets the new places, but at most every 150 ms: each request restarts the sort and the picture only
  // changes when a sort finishes, so asking every frame starved it on big clips (it froze while the clock ran on)
  const now = performance.now();
  if (!(now - L.sortedAt < 150)) { L.res.centersVersion++; L.sortedAt = now; }
  // and the renderer copies this splat's changed textures again (it keeps its own copy and otherwise wouldn't)
  if (L.e) L.e.gsplat.workBufferUpdate = L.ONCE;
}

// A still 3DGS (the 3DGS category): one .sog file, shown as a single moment with no timeline. Everything else
// (views, tilt, passthrough, hand tracking, Instructor mode, the AR page) works exactly as for a 4D clip.
async function fetchSOG(pc, app, url, total, onProgress) {
  await download([url], total, onProgress);                 // for the progress bar; the load below reuses the cached file
  const asset = new pc.Asset('still', 'gsplat', { url }, { decompress: true });
  app.assets.add(asset);
  await new Promise((ok, no) => { asset.once('load', ok); asset.once('error', (e) => no(new Error(String(e)))); app.assets.load(asset); });
  const gd = asset.resource.gsplatData;
  const names = gd.elements[0].properties.map((p) => p.name);
  // phones skip the view-dependent colour detail (SH), as for the 4D formats
  const props = names.filter((p) => !(SMALL && p.startsWith('f_rest')) && gd.getProp(p));
  const base = props.map((p) => gd.getProp(p));
  app.assets.remove(asset);
  return { still: true, h: { frames: 1, fps: 1, splats: gd.numSplats }, base, props };
}

function buildStill(pc, dec) {
  // a fresh copy each time: passthrough trims the scene's surroundings in place
  const { h, base, props } = dec;
  return new pc.GSplatData([{ name: 'vertex', count: h.splats,
    properties: props.map((name, c) => ({ type: 'float', name, storage: base[c].slice(), byteSize: 4 })) }]);
}

async function fetchF4D(urls, total, onProgress) {
  let file = await download(urls, total, onProgress);

  // F4D2 (web form): base and each frame compressed on their own, so frames stay small until shown.
  // F4D1: one compressed stream; unpacked whole.
  let raw = file, blocks;
  const v2 = String.fromCharCode(...file.subarray(0, 4)) === 'F4D2';
  if (!v2) { raw = await gunzip(file); file = null; }
  if (!['F4D1', 'F4D2'].includes(String.fromCharCode(...raw.subarray(0, 4)))) throw new Error('Not a 4D file.');
  const hl = new DataView(raw.buffer, raw.byteOffset).getUint32(4, true);
  const h = JSON.parse(new TextDecoder().decode(raw.subarray(8, 8 + hl)));
  const sizes = v2 ? h.z_bytes : h.block_bytes;
  let off = 8 + hl;
  blocks = sizes.map((sz) => { const b = raw.subarray(off, off + sz); off += sz; return b; });
  const baseBytes = v2 ? await gunzip(blocks[0]) : blocks[0];

  // phones skip the view-dependent colour detail (SH): 45 of 59 values per splat, the bulk of each frame's memory
  const n = h.splats, P = h.props.length;
  const keep = h.props.map((p, c) => [p, c]).filter(([p]) => !(SMALL && p.startsWith('f_rest')));
  const b16 = new Uint16Array(baseBytes.buffer.slice(baseBytes.byteOffset, baseBytes.byteOffset + baseBytes.byteLength));
  const base = keep.map(([, c]) => { const a = new Float32Array(n); for (let i = 0; i < n; i++) a[i] = HALF[b16[i * P + c]]; return a; });
  const frame = (k) => v2 ? gunzip(blocks[1 + k]) : Promise.resolve(blocks[1 + k]);
  return { h, base, props: keep.map(([p]) => p), frame };
}

async function buildFrame(pc, dec, k) {
  // frame k = base + its stored differences, exactly as packed
  const { h, base, props } = dec, n = h.splats;
  const ix = Object.fromEntries(props.map((p, i) => [p, i]));
  const moving = new Set(Object.values(h.groups).flat());
  const storage = base.map((a, i) => moving.has(props[i]) ? a.slice() : a);   // unchanged values are shared, not copied
  const bytes = await dec.frame(k);
  const all = new Int16Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  let pos = 0;
  for (const [g, cols] of Object.entries(h.groups)) {
    const step = h.steps[g];
    cols.forEach((col, ci) => {
      const a = storage[ix[col]], o = pos + ci * n;
      if (a) for (let i = 0; i < n; i++) { const d = all[o + i]; if (d) a[i] += d * step; }
    });
    pos += n * cols.length;
  }
  return new pc.GSplatData([{ name: 'vertex', count: n,
    properties: props.map((name, c) => ({ type: 'float', name, storage: storage[c], byteSize: 4 })) }]);
}

class Player {
  constructor(root) {
    this.root = root;
    this.sceneUrl = new URL(root.dataset.scene, location.href);
    this.$ = (s) => root.querySelector(s);
    this.gen = 0; this.live = false; this.visible = true;
    root.s4dPlayer = this;                     // handy for testing from the console
    this.ar = 'ar' in root.dataset;             // full-screen AR page: live camera behind the clip
    this.noFull = 'nofull' in root.dataset;      // data-nofull: this player never goes full screen (the Home headshot)
    // data-spin="always": keep turning all the way round; it pauses while the visitor drags, zooms or picks a view,
    // then picks up again. data-spin-speed: degrees a second (default 8).
    this.spinAlways = root.dataset.spin === 'always';
    this.spinSpeed = Number(root.dataset.spinSpeed) || 8;
    this.$('.s4d-start').addEventListener('click', () => this.start());
    // controls are wired once; they act only while a clip is live
    new IntersectionObserver(([e]) => { this.visible = e.isIntersecting; }).observe(root);
    this.$('.s4d-play').addEventListener('click', () => { if (this.live) { this.playing = !this.playing; this.render(); } });
    this.$('.s4d-scrub').addEventListener('input', (e) => { if (this.live) { this.playing = false; this.seek(Number(e.target.value)); this.render(); } });
    // playback speed: a dial from 0.1x to 2x (see initSpeedDial)
    this.speed = 1;
    this.initSpeedDial();
    // view buttons are rebuilt for each item (a clip may have more or fewer cameras), so listen on the player
    root.addEventListener('click', (e) => { const b = e.target.closest('[data-view]'); if (b && this.live) { this.pickView(b.dataset.view); this.holdSpin(); } });
    Player.all.push(this);
    root.addEventListener('keydown', (e) => {
      if (!this.live || !e.target.classList.contains('s4d-canvas')) return;
      if (e.key === ' ') { this.playing = !this.playing; this.render(); e.preventDefault(); }
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') { this.playing = false; this.seek(this.i + (e.key === 'ArrowRight' ? 1 : -1)); this.render(); }
    });
    root.querySelectorAll('[data-view]').forEach(Player.shortLabel);
    this.initMore();
    this.initTilt();
    this.initTools();
    // data-menu (the gallery): in a narrow player the tools and views fold into one ☰ menu
    if ('menu' in root.dataset && !this.ar) this.initMenu();
    // data-wheel="modifier" (the gallery): the mouse wheel scrolls the page; pinch, or Ctrl/⌘ + wheel, zooms the scene
    if (root.dataset.wheel === 'modifier') {
      root.addEventListener('wheel', (e) => {
        if (e.ctrlKey || e.metaKey || !e.target.classList?.contains('s4d-canvas')) return;
        e.stopPropagation();                      // the camera never sees it, so the page scrolls as usual
        this.zoomHint();
      }, { capture: true });
    }
    // the background follows the page when the system switches between light and dark
    matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => this.applyBg());
    // Passthrough, hand tracking and Instructor mode: on the AR page, and on any player that has their buttons
    if (this.ar || root.querySelector('.s4d-pass, .s4d-hands, .s4d-teach')) this.initAR();
    // data-autoload: start loading as soon as the page has loaded (skipped when the visitor asked to save data)
    if ('autoload' in root.dataset && !navigator.connection?.saveData) {
      const start = () => Promise.resolve(window.splatDone).then(() => this.start());   // after the page-open effect
      if (root.dataset.autoload === 'visible') {
        // start when the player is on screen; every item swiped to afterwards loads by itself too
        const io = new IntersectionObserver(([e]) => { if (e.isIntersecting) { io.disconnect(); start(); } }, { threshold: 0.3 });
        io.observe(root);
      } else {
        const go = () => setTimeout(start, 300);
        document.readyState === 'complete' ? go() : addEventListener('load', go, { once: true });
      }
    }
  }

  // Tilt to look: on phones and tablets, tilting the device swings the view around the current camera view,
  // inside the same limits as dragging. Android starts it by itself; iPhone asks permission on a tap of "Tilt".
  initTilt() {
    this.tilt = { on: false, base: null, yaw: 0, pitch: 0, ty: 0, tp: 0 };
    const btn = this.$('.s4d-tilt');
    const touch = matchMedia('(pointer: coarse)').matches;
    if (!btn) return;
    if (!touch) return this.initMouseTilt(btn);
    if (typeof DeviceOrientationEvent === 'undefined') { btn.remove(); return; }
    btn.hidden = false;
    const needsAsk = typeof DeviceOrientationEvent.requestPermission === 'function';
    const listen = () => {
      if (this.tiltListening) return;
      this.tiltListening = true;
      addEventListener('deviceorientation', (e) => this.onTilt(e));
      addEventListener('orientationchange', () => { this.tilt.base = null; });
    };
    const set = (on) => { this.tilt.on = on; this.tilt.base = null; btn.setAttribute('aria-pressed', String(on)); if (on) listen(); };
    const ask = async () => {
      if (!needsAsk) return true;
      try { return await DeviceOrientationEvent.requestPermission() === 'granted'; } catch { return false; }
    };
    btn.addEventListener('click', async () => {
      if (this.tilt.on) { this.tiltUserOff = true; return set(false); }
      this.tiltUserOff = false;
      if (await ask()) set(true);
    });
    // Tilt is on by default. iPhone only shares motion after a tap, so it asks on the visitor's first tap anywhere.
    if (!needsAsk) set(true);
    else {
      const first = async (e) => {
        if (btn.contains(e.target)) return;                          // the Tilt button handles its own tap
        removeEventListener('touchend', first, true); removeEventListener('click', first, true);
        if (!this.tilt.on && !this.tiltUserOff && await ask()) set(true);
      };
      addEventListener('touchend', first, true); addEventListener('click', first, true);
    }
  }

  // Laptops and PCs (no gyroscope): the pointer's position over the clip tilts the view the same way.
  // Holding a button to drag turns it off for that moment, so dragging behaves exactly as before.
  initMouseTilt(btn) {
    btn.hidden = false;
    const t = this.tilt;
    const set = (on) => { t.on = on; t.ty = t.tp = 0; btn.setAttribute('aria-pressed', String(on)); };
    btn.addEventListener('click', () => set(!t.on));
    this.root.addEventListener('pointermove', (e) => {
      if (!t.on || e.pointerType !== 'mouse') return;
      if (e.buttons) { t.ty = t.yaw; t.tp = t.pitch; return; }        // dragging: hold the tilt where it is
      const r = this.root.getBoundingClientRect(), m = this.tiltRange();
      const nx = Math.max(-1, Math.min(1, (e.clientX - r.left) / r.width * 2 - 1));
      const ny = Math.max(-1, Math.min(1, (e.clientY - r.top) / r.height * 2 - 1));
      t.ty = nx * m; t.tp = -ny * m * 0.6;
    });
    this.root.addEventListener('pointerleave', () => { t.ty = 0; t.tp = 0; });
    set(true);                                                        // on by default
  }

  onTilt(e) {
    const t = this.tilt;
    if (!t.on || e.beta == null || e.gamma == null) return;
    // device tilt in the screen's own frame, so landscape works too
    const a = (screen.orientation?.angle ?? window.orientation ?? 0) * Math.PI / 180;
    const x = e.gamma * Math.cos(a) + e.beta * Math.sin(a), y = e.beta * Math.cos(a) - e.gamma * Math.sin(a);
    if (!t.base) { t.base = { x, y }; return; }
    const m = this.tiltRange();
    const k = 0.6;                                  // degrees of view per degree of tilt
    t.ty = Math.max(-m, Math.min(m, (x - t.base.x) * k));
    t.tp = Math.max(-m, Math.min(m, (y - t.base.y) * k));
  }

  // The Review page's viewer tools, on the website too
  initTools() {
    this.limitOn = true; this.spinOn = false; this.spinYaw = 0; this.spinPhase = 0;
    const on = (sel, fn) => this.$(sel)?.addEventListener('click', fn);
    on('.s4d-reset', () => this.live && this.resetView());
    on('.s4d-limit', () => this.live && this.setLimit(!this.limitOn));
    on('.s4d-spin', () => this.live && this.toggleSpin());
    if (this.noFull) this.$('.s4d-full')?.remove();
    on('.s4d-full', () => this.toggleFull());
    // grabbing the view stops the slow turn, as on the Review page (data-spin="always": until the visitor lets go)
    this.root.addEventListener('pointerdown', (e) => {
      if (!e.target.classList.contains('s4d-canvas')) return;
      this.dragging = true;
      if (this.spinAlways) this.holdSpin(); else if (this.spinOn) this.setSpin(false);
    });
    const letGo = () => { if (this.dragging) { this.dragging = false; this.holdSpin(); } };
    addEventListener('pointerup', letGo); addEventListener('pointercancel', letGo);
    this.root.addEventListener('wheel', () => { if (this.spinAlways) this.holdSpin(); else if (this.spinOn) this.setSpin(false); }, { passive: true });
    const sync = () => {
      const full = document.fullscreenElement === this.root || document.webkitFullscreenElement === this.root || this.root.classList.contains('is-full');
      this.$('.s4d-full')?.setAttribute('aria-pressed', String(full));
    };
    document.addEventListener('fullscreenchange', sync); document.addEventListener('webkitfullscreenchange', sync);
    this.root.addEventListener('keydown', (e) => {
      if (!this.live || e.target.tagName === 'INPUT') return;
      const k = e.key.toLowerCase();
      if (k === 'f') this.toggleFull();
      else if (k === 'r') this.resetView();
      else if (k === 'l') this.setLimit(!this.limitOn);
      else if (k === 's') this.toggleSpin();
      else if (k === 'escape' && this.root.classList.contains('is-full')) this.toggleFull();
    });
  }

  // ---- AR page ----
  // The phone's camera fills the screen behind the clip and the motion sensors turn the view.
  // Screen: drag turns the scene, pinch resizes it. Hands (camera hand tracking, any browser): pinch in the air to grab;
  // move to turn it, pull your hand in or push it out to bring it closer or farther; two hands resize and turn it.
  // Splats outside scene.json "ar.crop" (the room's walls) are hidden.
  initAR() {
    this.arState = { q0: null, qRel: null, yaw: 0, zoom: 1.25, pts: new Map(), g: null };
    const s = this.arState, cv = () => this.$('.s4d-canvas');
    // pieces the camera features need, added if the page doesn't have them (e.g. the Work page's player)
    const add = (sel, html, before) => { if (!this.$(sel)) { const t = document.createElement('template'); t.innerHTML = html; before ? this.$(before).before(t.content) : this.root.append(t.content); } };
    add('.s4d-cam', '<video class="s4d-cam" playsinline muted autoplay aria-hidden="true"></video>', '.s4d-canvas');
    add('.s4d-occ', '<canvas class="s4d-occ" aria-hidden="true"></canvas>');
    add('.s4d-handnote', '<p class="s4d-handnote" role="status"></p>');
    add('.s4d-handhint', '<p class="s4d-handhint" aria-hidden="true">Pinch in the air to grab · Two hands to resize and turn</p>');
    add('.s4d-teachhint', '<p class="s4d-teachhint" aria-hidden="true">Instructor mode · Your hands show in front of the scene</p>');
    this.$('.s4d-camera')?.addEventListener('click', () => this.setPass(true));
    this.$('.s4d-pass')?.addEventListener('click', () => this.setPass(!this.pass));
    this.$('.s4d-hands')?.addEventListener('click', () => this.toggleHands());
    this.$('.s4d-teach')?.addEventListener('click', () => this.toggleTeach());
    this.$('.s4d-flip')?.addEventListener('click', () => this.switchCamera());
    this.root.addEventListener('keydown', (e) => {
      if (!this.live) return;
      const k = e.key.toLowerCase();
      if (k === 'h') this.toggleHands(); else if (k === 'i') this.toggleTeach(); else if (k === 'p') this.setPass(!this.pass);
    });
    const two = () => { const [a, b] = [...s.pts.values()]; return { d: Math.hypot(a.x - b.x, a.y - b.y), ang: Math.atan2(b.y - a.y, b.x - a.x) * 180 / Math.PI }; };
    const begin = () => { s.g = s.pts.size === 2 ? { ...two(), zoom: s.zoom, yaw: s.yaw } : null; };
    this.root.addEventListener('pointerdown', (e) => {
      if (!this.lookMode || !e.target.classList.contains('s4d-canvas')) return;     // otherwise the usual orbit controls
      cv().setPointerCapture?.(e.pointerId); s.pts.set(e.pointerId, { x: e.clientX, y: e.clientY }); begin();
    });
    this.root.addEventListener('pointermove', (e) => {
      const p = s.pts.get(e.pointerId); if (!p) return;
      const dx = e.clientX - p.x;
      p.x = e.clientX; p.y = e.clientY;
      if (s.pts.size === 1) s.yaw += dx * 0.4;
      else if (s.pts.size === 2 && s.g) {
        const now = two();
        s.zoom = Math.max(0.3, Math.min(3, s.g.zoom * s.g.d / Math.max(now.d, 1)));
        s.yaw = s.g.yaw - (now.ang - s.g.ang);                    // twist turns it the way the fingers turn
      }
    });
    const up = (e) => { s.pts.delete(e.pointerId); begin(); };
    this.root.addEventListener('pointerup', up); this.root.addEventListener('pointercancel', up);
    this.root.addEventListener('wheel', (e) => { if (!this.lookMode) return; s.zoom = Math.max(0.3, Math.min(3, s.zoom * (1 + e.deltaY * 0.001))); e.preventDefault(); }, { passive: false });
  }

  arRecenter() { const s = this.arState; s.yaw = 0; s.zoom = 1.25; s.q0 = null; s.qRel = null; }

  // The look view (framed from camera 1; your gestures, hands and, in passthrough, the phone's motion move it) is on
  // whenever passthrough, hand tracking or Instructor mode is; on the AR page it's always on.
  get lookMode() { return this.ar || !!(this.pass || this.vis?.want.hands || this.vis?.want.cut); }

  updateMode() {
    const look = this.lookMode;
    if (this.controls) this.controls.enabled = !look;            // the usual orbit controls when nothing's on
    if (look && !this.wasLook) { this.arRecenter(); this.content?.setLocalPosition(0, 0, 0); this.content?.setLocalRotation(0, 0, 0, 1); }
    if (!look && this.wasLook) { this.content?.setLocalPosition(0, 0, 0); this.content?.setLocalRotation(0, 0, 0, 1); this.goTo(this.view || 'cam1', true); }
    this.wasLook = look;
    this.root.classList.toggle('look-on', look);
    // the camera runs only while something needs it
    const need = this.pass || this.vis?.want.hands || this.vis?.want.cut;
    if (!need && this.root.classList.contains('cam-on')) this.closeCamera();
  }

  // Passthrough: your room behind the 4DGS, the view turning with your phone, and the 4DGS's own walls cut away
  async setPass(on) {
    const btn = this.$('.s4d-pass'), cbtn = this.$('.s4d-camera'), note = this.$('.s4d-camnote') || this.$('.s4d-handnote');
    if (!on) {
      this.pass = false; this.arState.q0 = null; this.arState.qRel = null;
      this.root.classList.remove('has-cam', 'ar-on', 'pass-on'); btn?.setAttribute('aria-pressed', 'false');
      this.setClear(); this.reloadFrames(); this.updateMode();
      if (this.root.classList.contains('cam-on') && this.camFacing === 'environment') await this.openCamera('user', false);  // tracking faces you
      return;
    }
    if (cbtn) cbtn.disabled = true;
    // iPhone asks for motion access only from a tap, so ask before anything else is awaited
    const D = typeof DeviceOrientationEvent !== 'undefined' ? DeviceOrientationEvent : null;
    const motion = D && typeof D.requestPermission === 'function' ? D.requestPermission().catch(() => 'denied') : Promise.resolve(D ? 'granted' : 'denied');
    // the room: the back camera unless the visitor picked the front one in passthrough
    const ok = await this.openCamera(this.arFacing || 'environment', true);
    if (cbtn) cbtn.disabled = false;
    if (!ok) { if (note) note.textContent = 'The camera stayed off. Allow camera access for this site in your browser settings, then try again.'; return; }
    if (await motion === 'granted' && !this.arListening) {
      this.arListening = true;
      addEventListener('deviceorientation', (e) => this.onAROrient(e));
      addEventListener('orientationchange', () => { this.arState.q0 = null; });
    }
    this.pass = true;
    this.root.classList.add('ar-on', 'pass-on'); btn?.setAttribute('aria-pressed', 'true');
    this.setClear(); this.reloadFrames(); this.updateMode();
  }
  startCamera() { return this.setPass(true); }

  // see-through only in passthrough, so the room shows behind the splats
  setClear() {
    if (!this.camera || !this.pc) return;
    const bg = getComputedStyle(this.root).getPropertyValue('--s4d-bg').trim() || '#0b0b0c';
    const c = new this.pc.Color(); c.fromString(bg); if (this.pass) c.a = 0;
    this.camera.camera.clearColor = c;
  }

  // the room's walls are cut away only in passthrough, so rebuild the cached moments when it changes
  reloadFrames() {
    if (!this.cache || !this.live) return;
    for (const f of this.cache.values()) if (!f.live) { f.e.destroy(); f.res.destroy?.(); }
    this.dropLive();
    this.cache.clear(); this.dec.state = null; this.dec.vals = null; this.cur = null;
    this.seek(this.i);
  }

  closeCamera() {
    const v = this.$('.s4d-cam');
    v?.srcObject?.getTracks().forEach((t) => t.stop());
    if (v) v.srcObject = null;
    this.root.classList.remove('cam-on', 'has-cam');
  }

  // open the front ("user") or back ("environment") camera; the front camera is shown like a mirror.
  // show: false keeps the room hidden and uses the camera for tracking only (hands, Instructor mode), so the 4DGS
  // keeps its own background, as on the website.
  async openCamera(facing, show = true) {
    const v = this.$('.s4d-cam');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: facing } }, audio: false });
      v.srcObject?.getTracks().forEach((t) => t.stop());
      v.srcObject = stream; await v.play();
      const cams = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput').length;
      // what the camera says it is; a lone camera that doesn't say (a laptop webcam) faces you
      const actual = stream.getVideoTracks()[0]?.getSettings?.().facingMode || (cams > 1 ? facing : 'user');
      this.camFacing = actual === 'environment' ? 'environment' : 'user';
      this.camMirror = this.camFacing === 'user';
      this.root.classList.toggle('cam-mirror', this.camMirror);
      this.root.classList.toggle('has-cams', cams > 1);           // show "switch camera" only when there's another one
      this.$('.s4d-flip')?.setAttribute('aria-label', this.camMirror ? 'Switch to the back camera' : 'Switch to the front camera');
      this.root.classList.add('cam-on');
      this.root.classList.toggle('has-cam', show);
      if (show) this.arFacing = this.camFacing;
      if (this.arState) { this.arState.q0 = null; }               // turn from here, not from where the old camera was
      if (this.vis) { this.vis.prev = new Map(); this.vis.raw = []; this.vis.cuts = []; }
      return true;
    } catch { return false; }
  }

  async switchCamera() {
    if (!this.root.classList.contains('cam-on')) return this.setPass(true);
    const want = this.camFacing === 'environment' ? 'user' : 'environment';
    const btn = this.$('.s4d-flip'); if (btn) btn.disabled = true;
    await this.openCamera(want, this.root.classList.contains('has-cam'));
    if (btn) btn.disabled = false;
  }

  // ---- camera vision ----
  // Hand button: hand tracking (pinch in the air to grab). Instructor button: your hands show in front of the scene,
  // cut out pixel-tight like Vision Pro. Two runners in two workers: 'hands' (fast) and 'cut' (slower). Between
  // cut-out updates, each cut-out rides along with its hand, moved by the fast hand tracker, so it keeps up with you.
  visState() {
    return this.vis || (this.vis = { want: { hands: false, cut: false }, run: {}, loading: {}, raw: [], rawT: 0,
      prev: new Map(), grab: null, dots: [], cuts: [], maskC: null, drew: false, loop: false });
  }

  toggleHands() { return this.setVision('hands', !this.visState().want.hands); }
  toggleTeach() { return this.setVision('cut', !this.visState().want.cut); }

  async runner(role) {
    const v = this.visState();
    if (v.run[role]) return v.run[role];
    v.loading[role] = v.loading[role] || import(new URL('hands.js', import.meta.url).href).then((m) => m.createVisionRunner(role));
    try { return (v.run[role] = await v.loading[role]); } catch (e) { v.loading[role] = null; throw e; }
  }

  async setVision(kind, on) {
    const v = this.visState(), btn = this.$(kind === 'hands' ? '.s4d-hands' : '.s4d-teach'), note = this.$('.s4d-handnote');
    const cls = kind === 'hands' ? 'hands-on' : 'teach-on';
    // no camera yet: open it for tracking only (front camera, since you face the screen to teach), room hidden
    if (on && !this.root.classList.contains('cam-on')) {
      if (!(await this.openCamera('user', false))) {
        btn?.setAttribute('aria-pressed', 'false');
        if (note) note.textContent = 'The camera stayed off. Allow camera access for this site in your browser settings, then try again.';
        return;
      }
    }
    v.want = { ...v.want, [kind]: on };
    btn?.setAttribute('aria-pressed', String(on)); this.root.classList.toggle(cls, on);
    if (!on) {
      if (kind === 'hands') { v.grab = null; v.prev = new Map(); v.dots.forEach((d) => { d.hidden = true; }); }
      else v.cuts = [];
      this.updateMode();
      return;
    }
    if (note) note.textContent = '';
    this.root.classList.add('vision-loading');
    try {
      await this.runner('hands');                       // both modes need to know where your hands are
      if (kind === 'cut') await this.runner('cut');
    } catch (e) {
      v.want = { ...v.want, [kind]: false };
      btn?.setAttribute('aria-pressed', 'false'); this.root.classList.remove(cls);
      if (note) note.textContent = kind === 'hands' ? 'Hand tracking couldn’t start in this browser.' : 'Instructor mode couldn’t start in this browser.';
      return;
    } finally { this.root.classList.remove('vision-loading'); }
    this.updateMode();
    if (!v.dots.length) for (let i = 0; i < 2; i++) { const d = document.createElement('div'); d.className = 's4d-handdot'; d.hidden = true; this.root.append(d); v.dots.push(d); }
    if (!v.loop) { v.loop = true; const loop = () => { this.visionTick(); requestAnimationFrame(loop); }; requestAnimationFrame(loop); }
  }

  visionTick() {
    const v = this.vis, cam = this.$('.s4d-cam');
    if (!v || !cam || cam.readyState < 2 || !cam.videoWidth) return;
    const any = v.want.hands || v.want.cut;
    // the fast runner goes as fast as it can; the slow one works on the side with the hands it was last told about
    if (any && v.run.hands && !v.run.hands.busy) {
      v.run.hands.detect(cam).then((r) => { if (r?.hands) this.onHands(r.hands, cam); }, () => {});
    }
    if (v.want.cut && v.run.cut && !v.run.cut.busy && v.raw.length && performance.now() - (v.cutT || 0) > 160) {
      v.cutT = performance.now();                       // the shape only needs ~6 refreshes a second; hands get the CPU first
      const hands = v.raw.map(({ id, pts, cx, cy, size }) => ({ id, pts, cx, cy, size }));
      v.run.cut.detect(cam, { hands }).then((r) => { if (r?.cuts) this.onCuts(r.cuts); }, () => {});
    }
    this.drawOcclusion(cam);
  }

  // camera image (0..1) -> screen, as object-fit: cover crops it (and mirrored for the front camera)
  camToScreen(cam) {
    const W = this.root.clientWidth, H = this.root.clientHeight, k = Math.max(W / cam.videoWidth, H / cam.videoHeight);
    const ox = (cam.videoWidth * k - W) / 2, oy = (cam.videoHeight * k - H) / 2, m = this.camMirror;
    return { W, H, k, ox, oy, x: (u) => (m ? 1 - u : u) * cam.videoWidth * k - ox, y: (w) => w * cam.videoHeight * k - oy };
  }

  onHands(hands, cam) {
    const v = this.vis, now = performance.now();
    // how fast each hand is moving (frame widths per ms), to draw its cut-out a touch ahead and cancel the delay
    for (const h of hands) {
      const p = v.raw.find((x) => x.id === h.id), dt = now - v.rawT;
      const vx = p && dt > 0 && dt < 250 ? (h.cx - p.cx) / dt : 0, vy = p && dt > 0 && dt < 250 ? (h.cy - p.cy) / dt : 0;
      h.vx = p?.vx != null ? p.vx * 0.4 + vx * 0.6 : vx; h.vy = p?.vy != null ? p.vy * 0.4 + vy * 0.6 : vy;
    }
    v.raw = hands; v.rawT = now;
    if (!v.want.hands) return;
    const s = this.camToScreen(cam);
    const seen = hands.map((x) => {
      const sx = s.x(x.x), sy = s.y(x.y), p = v.prev.get(x.id);
      const pinching = p?.pinching ? x.pinch < 0.45 : x.pinch < 0.28;           // a little hysteresis, so a pinch holds
      const a = p ? 0.6 : 1;                                                    // smooth the jitter, lightly
      return { id: x.id, pinching, x: p ? p.x + (sx - p.x) * a : sx, y: p ? p.y + (sy - p.y) * a : sy,
        size: p ? p.size + (x.size - p.size) * a : x.size };
    });
    v.dots.forEach((d, i) => {
      const x = seen[i]; d.hidden = !x;
      if (x) { d.style.transform = `translate(${x.x}px, ${x.y}px)`; d.classList.toggle('is-pinching', x.pinching); }
    });
    this.handsGesture(seen.filter((x) => x.pinching));
    v.prev = new Map(seen.map((x) => [x.id, x]));
  }

  onCuts(cuts) {
    this.vis.cuts = cuts.map((c) => {
      const cv = document.createElement('canvas'); cv.width = c.cw; cv.height = c.ch;
      const img = new ImageData(c.cw, c.ch), d = img.data;
      for (let i = 0, j = 3; i < c.data.length; i++, j += 4) d[j] = c.data[i];
      cv.getContext('2d').putImageData(img, 0, 0);
      return { ...c, data: null, canvas: cv };
    });
  }

  // Instructor mode, the way Vision Pro lets your hands break through: the live camera shows over the 3D view only
  // inside your hands' cut-outs. Each cut-out is drawn where its hand is NOW (moved and scaled with the fast tracker).
  drawOcclusion(cam) {
    const v = this.vis, occ = this.$('.s4d-occ'); if (!occ) return;
    const g = occ.getContext('2d');
    const fresh = performance.now() - v.rawT < 300;                   // hands seen recently
    const cuts = v.want.cut && fresh ? v.cuts : [];
    const placed = cuts.map((c) => [c, c.id === 'people' ? c : v.raw.find((h) => h.id === c.id)]).filter(([, h]) => h);
    if (!placed.length) { if (v.drew) { g.clearRect(0, 0, occ.width, occ.height); v.drew = false; } return; }
    // 1. the cut-outs, at the hands' current places, in the small frame the models saw
    const { w, h } = placed[0][0];
    const mc = v.maskC || (v.maskC = document.createElement('canvas')), mg = mc.getContext('2d');
    if (mc.width !== w || mc.height !== h) { mc.width = w; mc.height = h; }
    mg.setTransform(1, 0, 0, 1, 0, 0); mg.clearRect(0, 0, w, h);
    let bx0 = w, by0 = h, bx1 = 0, by1 = 0;                           // the box the cut-outs cover, to redraw only that
    for (const [c, now] of placed) {
      if (c.id === 'people') { mg.setTransform(1, 0, 0, 1, 0, 0); }
      else {
        const ahead = Math.min(90, performance.now() - v.rawT + 40);          // ms to look ahead: since the last update, plus the tracker's own delay
        const nx = now.cx + (now.vx || 0) * ahead, ny = now.cy + (now.vy || 0) * ahead;
        const k = now.size / c.size, ax = c.cx * w, ay = c.cy * h;
        mg.setTransform(k, 0, 0, k, nx * w - k * ax, ny * h - k * ay);           // slide and scale with the hand
      }
      mg.drawImage(c.canvas, c.x0, c.y0);
      const T = mg.getTransform();
      for (const [px, py] of [[c.x0, c.y0], [c.x0 + c.cw, c.y0 + c.ch]]) {
        const q = T.transformPoint({ x: px, y: py });
        bx0 = Math.min(bx0, q.x); by0 = Math.min(by0, q.y); bx1 = Math.max(bx1, q.x); by1 = Math.max(by1, q.y);
      }
    }
    mg.setTransform(1, 0, 0, 1, 0, 0);
    // 2. the live camera, kept only inside them (drawn plainly, then trimmed: iPhone ignores blend modes on video)
    const s = this.camToScreen(cam), W = Math.round(s.W), H = Math.round(s.H);   // camera footage: 1x is enough
    if (occ.width !== W || occ.height !== H) { occ.width = W; occ.height = H; }
    g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, W, H);
    g.save();
    const cw = cam.videoWidth, ch = cam.videoHeight;
    if (this.camMirror) g.setTransform(-s.k, 0, 0, s.k, s.W + s.ox, -s.oy); else g.setTransform(s.k, 0, 0, s.k, -s.ox, -s.oy);
    g.imageSmoothingEnabled = true;
    // only the hands' box: from the small frame's pixels to the camera's
    const fx = cw / w, fy = ch / h;
    g.beginPath(); g.rect(bx0 * fx - 2, by0 * fy - 2, (bx1 - bx0) * fx + 4, (by1 - by0) * fy + 4); g.clip();
    g.globalCompositeOperation = 'source-over';
    g.drawImage(cam, 0, 0, cw, ch);
    g.globalCompositeOperation = 'destination-in';
    g.drawImage(mc, 0, 0, cw, ch);                  // smoothly scaled up: soft edges
    g.globalCompositeOperation = 'source-over';
    g.restore(); g.setTransform(1, 0, 0, 1, 0, 0);
    v.drew = true;
  }

  // pinch in the air = grab. One hand: move to turn, pull in / push out to bring it closer / farther. Two hands: resize and turn.
  handsGesture(p) {
    const h = this.vis, s = this.arState, g = h.grab;
    const key = p.map((x) => x.id).sort().join('+');
    if (!p.length || !g || g.key !== key) {                       // a grab starts, ends or changes hands
      h.grab = p.length ? { key, hands: p, yaw: s.yaw, zoom: s.zoom } : null;
      return;
    }
    if (p.length === 1) {
      const a = p[0], a0 = g.hands[0];
      s.yaw = g.yaw + (a.x - a0.x) * 0.4;
      s.zoom = Math.max(0.3, Math.min(3, g.zoom * a0.size / a.size));      // hand nearer the camera = pull it in
    } else {
      const [a, b] = p, [a0, b0] = g.hands;
      const d = Math.hypot(a.x - b.x, a.y - b.y), d0 = Math.hypot(a0.x - b0.x, a0.y - b0.y);
      const ang = Math.atan2(b.y - a.y, b.x - a.x), ang0 = Math.atan2(b0.y - a0.y, b0.x - a0.x);
      s.zoom = Math.max(0.3, Math.min(3, g.zoom * d0 / Math.max(d, 1)));    // hands apart = bigger
      s.yaw = g.yaw - (ang - ang0) * 180 / Math.PI;                         // steering-wheel turn
    }
  }

  onAROrient(e) {
    if (e.alpha == null || !this.pc) return;
    const pc = this.pc, s = this.arState, d = Math.PI / 180;
    // device orientation -> camera rotation (Y-X-Z), then from "lying flat" to "held up", then the screen's rotation
    const x = e.beta * d / 2, y = e.alpha * d / 2, z = -e.gamma * d / 2;
    const c1 = Math.cos(x), c2 = Math.cos(y), c3 = Math.cos(z), s1 = Math.sin(x), s2 = Math.sin(y), s3 = Math.sin(z);
    const q = new pc.Quat(s1 * c2 * c3 + c1 * s2 * s3, c1 * s2 * c3 - s1 * c2 * s3, c1 * c2 * s3 - s1 * s2 * c3, c1 * c2 * c3 + s1 * s2 * s3);
    q.mul(new pc.Quat(-Math.SQRT1_2, 0, 0, Math.SQRT1_2));
    const o = -(screen.orientation?.angle ?? window.orientation ?? 0) * d / 2;
    q.mul(new pc.Quat(0, 0, Math.sin(o), Math.cos(o)));
    if (!s.q0) s.q0 = q.clone().invert();
    s.qRel = s.q0.clone().mul(q);
  }

  arFrame() {
    // camera 1's frame in world space, and in the splats' own space (before the scene rotation)
    if (this.arF) return this.arF;
    const pc = this.pc, a = this.scene.ar, v = this.scene.views[a.view || 'cam1'];
    const e = new pc.Vec3(...v.position), f = new pc.Vec3(...v.target).sub(e).normalize();
    const r = new pc.Vec3().cross(f, new pc.Vec3(...v.up)).normalize(), u = new pc.Vec3().cross(r, f);
    const c = a.center || [0, 0, 10];
    const T = e.clone().add(f.clone().mulScalar(c[2])).add(r.clone().mulScalar(c[0])).add(u.clone().mulScalar(c[1]));
    const rt = this.scene.rotation, qi = new pc.Quat(rt[0], rt[1], rt[2], rt[3]).invert();
    const raw = { e: qi.transformVector(e), f: qi.transformVector(f), r: qi.transformVector(r), u: qi.transformVector(u) };
    return (this.arF = { e, T, raw });
  }

  arCrop(data) {
    const k = this.scene.ar?.crop; if (!k) return;
    const { raw } = this.arFrame(), { e, f, r, u } = raw;
    const X = data.getProp('x'), Y = data.getProp('y'), Z = data.getProp('z'), O = data.getProp('opacity');
    const boost = this.scene.ar.opacityBoost ?? 0;
    if (!X || !O) return;
    for (let i = 0; i < O.length; i++) {
      const dx = X[i] - e.x, dy = Y[i] - e.y, dz = Z[i] - e.z;
      const z = dx * f.x + dy * f.y + dz * f.z, x = dx * r.x + dy * r.y + dz * r.z, y = dx * u.x + dy * u.y + dz * u.z;
      if (z < k.near || z > k.far || x < k.x[0] || x > k.x[1] || y < k.y[0] || y > k.y[1]) O[i] = -40;   // the room's walls
      else O[i] += boost;                         // denser: a sparse splat lets the camera show through it
    }
  }

  arUpdate() {
    if (!this.camera || !this.content || !this.scene?.ar) return;
    if (this.attract) this.setSpin(false);                  // the automatic sway is for the page view only
    if (this.zoomS !== undefined && this.zoomS !== 1) { this.zoomS = 1; this.content.setLocalScale(1, 1, 1); }
    const pc = this.pc, s = this.arState, { e, T } = this.arFrame();
    const back = e.clone().sub(T), dist = back.length() * s.zoom;
    this.camera.setPosition(T.clone().add(back.normalize().mulScalar(dist)));
    this.camera.lookAt(T, pc.Vec3.UP);
    if (s.qRel && this.pass) this.camera.setRotation(this.camera.getRotation().clone().mul(s.qRel));
    if (this.spinOn) s.yaw = (s.yaw + 0.25) % 360;
    const q = new pc.Quat().setFromAxisAngle(pc.Vec3.UP, s.yaw);
    this.content.setLocalRotation(q);
    this.content.setLocalPosition(T.clone().sub(q.transformVector(T)));
  }

  // how far a camera's view is turned from camera 1's, about the scene's up (degrees)
  viewHeading(name) {
    const head = (n) => { const v = this.scene.views[n]; return Math.atan2(-(v.target[0] - v.position[0]), -(v.target[2] - v.position[2])) * 180 / Math.PI; };
    return head(name) - head(this.scene.ar?.view || 'cam1');
  }

  resetView() { this.setSpin(false); if (this.lookMode) this.arRecenter(); this.goTo('cam1'); this.playing = !reduceMotion; this.seek(0); this.render(); this.holdSpin(); }

  // the 3D view's background: the player's --s4d-bg (the page colour on the Home headshot and in the gallery)
  applyBg() {
    if (!this.camera || !this.pc) return;
    const bg = getComputedStyle(this.root).getPropertyValue('--s4d-bg').trim();
    if (!bg) return;
    const c = new this.pc.Color(); c.fromString(bg);
    if (this.pass) c.a = 0;
    this.camera.camera.clearColor = c;
  }

  // "Pinch or hold Ctrl to zoom", shown for a moment when the wheel scrolled the page instead
  zoomHint() {
    let h = this.$('.s4d-zoomhint');
    if (!h) {
      h = document.createElement('p'); h.className = 's4d-zoomhint'; h.setAttribute('aria-hidden', 'true');
      h.textContent = `Pinch, or hold ${/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl'} and scroll, to zoom`;
      this.root.append(h);
    }
    h.classList.add('is-on');
    clearTimeout(this.zoomHintT);
    this.zoomHintT = setTimeout(() => h.classList.remove('is-on'), 1400);
  }

  // ☰ menu: the tools row becomes a labelled list, with the views underneath; in a wide player it stays a row
  initMenu() {
    const tools = this.$('.s4d-tools'); if (!tools) return;
    this.root.classList.add('has-menu');
    tools.id ||= `s4d-menu-${Player.all.length}`;
    const btn = document.createElement('button');
    btn.type = 'button'; btn.className = 's4d-menu-btn';
    btn.setAttribute('aria-expanded', 'false'); btn.setAttribute('aria-controls', tools.id);
    btn.setAttribute('aria-label', 'Controls'); btn.title = 'Controls';
    btn.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11"/></svg>';
    tools.before(btn);
    const views = this.menuViews = document.createElement('div');
    views.className = 's4d-menu-views'; views.setAttribute('role', 'group'); views.setAttribute('aria-label', 'Views');
    tools.append(views);
    this.syncMenuViews();
    const isOpen = () => this.root.classList.contains('menu-open');
    const set = (open, refocus = false) => {
      this.root.classList.toggle('menu-open', open);
      btn.setAttribute('aria-expanded', String(open));
      if (open) { this.syncMenuViews(); tools.querySelector('button:not([hidden])')?.focus({ preventScroll: true }); }
      else if (refocus) btn.focus({ preventScroll: true });
    };
    btn.addEventListener('click', () => set(!isOpen()));
    // picking something closes the menu (only when it is a menu, not the wide row)
    tools.addEventListener('click', (e) => { if (isOpen() && e.target.closest('button')) setTimeout(() => set(false), 140); });
    addEventListener('pointerdown', (e) => { if (isOpen() && !tools.contains(e.target) && !btn.contains(e.target)) set(false); });
    this.root.addEventListener('keydown', (e) => { if (e.key === 'Escape' && isOpen()) { e.stopPropagation(); set(false, true); } }, true);
  }

  // the menu's copy of the view buttons (and Tilt); the player's own click handling serves both
  syncMenuViews() {
    if (!this.menuViews) return;
    const bar = [...this.root.querySelectorAll('.s4d-controls [data-view]')];
    const copies = bar.map((b, i) => {
      const c = document.createElement('button');
      c.type = 'button'; c.dataset.view = b.dataset.view; c.textContent = String(i + 1);
      c.setAttribute('aria-label', `View ${i + 1}`); c.setAttribute('aria-pressed', b.getAttribute('aria-pressed') || 'false');
      return c;
    });
    const tilt = this.$('.s4d-controls .s4d-tilt');
    if (tilt && !tilt.hidden) {
      const t = document.createElement('button');
      t.type = 'button'; t.className = 's4d-menu-tilt'; t.textContent = 'Tilt';
      t.setAttribute('aria-pressed', tilt.getAttribute('aria-pressed') || 'false');
      t.addEventListener('click', () => { tilt.click(); t.setAttribute('aria-pressed', tilt.getAttribute('aria-pressed')); });
      copies.push(t);
    }
    this.menuViews.replaceChildren(...copies);
  }

  // the Turn button (and S): on a data-spin="always" player, turning it off keeps it off until it's turned on again
  toggleSpin() {
    const on = !this.spinOn;
    this.spinUserOff = this.spinAlways && !on;
    clearTimeout(this.spinTimer);
    this.setSpin(on);
  }

  // data-spin="always": stop turning while the visitor is handling the view, start again a few seconds after
  holdSpin() {
    if (!this.spinAlways || this.ar) return;
    this.setSpin(false);
    clearTimeout(this.spinTimer);
    if (this.spinUserOff) return;
    this.spinTimer = setTimeout(() => { if (this.live && !this.dragging && !this.spinUserOff) this.setSpin(true); }, 3500);
  }

  setLimit(on) {
    this.limitOn = on;
    this.$('.s4d-limit')?.setAttribute('aria-pressed', String(on));
    if (on) this.limitOrbit(this.view || 'cam1'); else this.freeOrbit();
    this.spinYaw = 0;
  }

  setSpin(on) {
    this.spinOn = on && !reduceMotion;
    if (!this.spinOn) this.attract = false;
    this.$('.s4d-spin')?.setAttribute('aria-pressed', String(this.spinOn));
    if (!this.spinOn) this.spinPhase = 0;
  }

  toggleFull() {
    if (this.noFull) return;
    const r = this.root, doc = document;
    const native = doc.fullscreenElement === r || doc.webkitFullscreenElement === r;
    if (native) { (doc.exitFullscreen || doc.webkitExitFullscreen).call(doc); return; }
    if (r.classList.contains('is-full')) {
      r.classList.remove('is-full'); doc.documentElement.classList.remove('s4d-noscroll');
      this.$('.s4d-full')?.setAttribute('aria-pressed', 'false'); return;
    }
    const req = r.requestFullscreen || r.webkitRequestFullscreen;
    if (req) req.call(r).catch?.(() => this.fakeFull());
    else this.fakeFull();
  }

  fakeFull() {      // iPhone Safari: no full screen for page elements, so fill the window instead
    this.root.classList.add('is-full'); document.documentElement.classList.add('s4d-noscroll');
    this.$('.s4d-full')?.setAttribute('aria-pressed', 'true');
  }

  spinRange() {
    const o = { mode: 'window', ...(this.scene?.orbit || {}) };
    if (o.mode !== 'arc') return o.margin ?? 3;
    const ys = Object.values(this.scene.views).map((v) => this.viewAngles(v).yaw);
    return Math.max(o.margin ?? 12, (Math.max(...ys) - Math.min(...ys)) / 2 + (o.margin ?? 12) / 2);
  }

  tiltRange() { return Math.min(25, (this.scene?.orbit?.margin ?? 3)); }

  // turn the clip about the point the current view looks at: the same as the camera swinging around it
  applyTilt(dt = 0) {
    const t = this.tilt, pc = this.pc;
    if (!this.content || !this.pivot || !pc) return;
    const goal = t.on ? 1 : 0;
    t.yaw += ((t.ty * goal) - t.yaw) * 0.15; t.pitch += ((t.tp * goal) - t.pitch) * 0.15;
    if (this.spinOn) {
      if (this.limitOn) { this.spinPhase += dt * 0.35; this.spinYaw = (this.attract ? Math.min(12, this.spinRange()) : this.spinRange()) * Math.sin(this.spinPhase); }
      else this.spinYaw = (this.spinYaw + dt * this.spinSpeed) % 360;
    } else if (this.limitOn) this.spinYaw *= 0.9;
    // the automatic sway also eases a little closer and back (scaled about the point the view looks at)
    const zGoal = this.attract ? 1 + 0.06 * Math.sin(this.spinPhase * 0.7) : 1;
    this.zoomS = (this.zoomS ?? 1) + (zGoal - (this.zoomS ?? 1)) * 0.08;
    if (Math.abs(t.yaw) < 1e-3 && Math.abs(t.pitch) < 1e-3 && !t.on && Math.abs(this.spinYaw) < 1e-3 && !this.spinOn
        && Math.abs(this.zoomS - 1) < 1e-4) return;
    const right = this.camera.right.clone(), zs = this.zoomS;
    const q = new pc.Quat().setFromAxisAngle(pc.Vec3.UP, -(t.yaw + this.spinYaw)).mul(new pc.Quat().setFromAxisAngle(right, -t.pitch));
    const off = q.transformVector(this.pivot.clone().mulScalar(-zs)).add(this.pivot);
    this.content.setLocalRotation(q);
    this.content.setLocalScale(zs, zs, zs);
    this.content.setLocalPosition(off);
  }

  // "More 4D clips": swap which clip this player shows
  initMore() {
    const card = this.root.closest('article') || document, more = card.querySelector('.s4d-more');
    if (!more) return;
    const toggle = more.querySelector('.s4d-more-toggle'), list = more.querySelector('.s4d-more-list');
    toggle.addEventListener('click', () => {
      const open = toggle.getAttribute('aria-expanded') !== 'true';
      toggle.setAttribute('aria-expanded', String(open)); list.hidden = !open;
    });
    for (const b of list.querySelectorAll('[data-scene]')) b.addEventListener('click', () => {
      for (const x of list.querySelectorAll('[data-scene]')) x.setAttribute('aria-current', String(x === b));
      this.switchTo(b.dataset);
      this.root.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'nearest' });
    });
  }

  switchTo({ scene, poster, status, alt }) {
    const url = new URL(scene, location.href);
    if (url.href === this.sceneUrl.href) return;
    const wasStarted = this.live || this.root.classList.contains('is-loading');
    this.teardown();
    this.sceneUrl = url;
    const img = this.$('.s4d-poster');
    if (poster) img.src = poster;
    if (alt) img.alt = alt;
    this.$('.s4d-status').textContent = status || '';
    if (wasStarted) this.start();
  }

  // a load that was overtaken (the visitor swiped on) may still have opened a viewer: close it
  dropStale(gen) {
    if (this.app && this.appGen === gen && !this.live) {
      this.resize?.disconnect();
      this.app.destroy(); this.app = null;
      const old = this.$('.s4d-canvas'), fresh = old.cloneNode(false);
      old.replaceWith(fresh);
    }
  }

  // one View button per filmed view in this item's scene.json (cam1, cam2, ...), before the Tilt button
  syncViews(scene) {
    const box = this.$('.s4d-controls'); if (!box) return;
    const names = Object.keys(scene.views || {}).filter((k) => !/^\d+$/.test(k))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    const have = [...box.querySelectorAll('[data-view]')].map((b) => b.dataset.view);
    if (names.join() === have.join()) return;
    box.querySelectorAll('[data-view]').forEach((b) => b.remove());
    const tilt = box.querySelector('.s4d-tilt');
    names.forEach((n, i) => {
      const b = document.createElement('button');
      b.type = 'button'; b.dataset.view = n; b.setAttribute('aria-pressed', String(i === 0)); b.textContent = `View ${i + 1}`;
      Player.shortLabel(b);
      box.insertBefore(b, tilt);
    });
    this.syncMenuViews();
  }

  // the gallery: show another item in this player (the old one is released first)
  switchScene(sceneUrl, poster, alt, status) {
    this.teardown();
    this.sceneUrl = new URL(sceneUrl, location.href);
    this.scene = null; this.arF = null;
    const img = this.$('.s4d-poster');
    if (img && poster) { img.src = poster; img.alt = alt || ''; }
    if (status) this.$('.s4d-status').textContent = status;
    return this.start();
  }

  teardown() {
    this.gen++; this.live = false; this.playing = false;
    if (this.app) {
      for (const f of this.cache.values()) if (!f.live) { f.e.destroy(); f.res.destroy?.(); }
      this.dropLive();
      this.cache.clear();
      this.resize?.disconnect();
      this.app.destroy(); this.app = null;
      const old = this.$('.s4d-canvas'), fresh = old.cloneNode(false);    // a used WebGL canvas can't be reused
      old.replaceWith(fresh);
    }
    this.dec = null;
    this.root.classList.remove('is-live', 'is-loading');
    this.$('.s4d-bar > div').style.width = '0';
    this.$('.s4d-start').disabled = false;
  }

  async start() {
    if (this.live || this.root.classList.contains('is-loading')) return;
    // phones give each tab little memory: only one splat open at a time
    if (SMALL) for (const p of Player.all) if (p !== this && (p.live || p.root.classList.contains('is-loading'))) p.teardown();
    const btn = this.$('.s4d-start'), gen = ++this.gen;
    btn.disabled = true;
    this.root.classList.add('is-loading');
    try {
      const scene = await (await fetch(this.sceneUrl)).json();
      if (gen !== this.gen) return;
      this.scene = scene;
      this.syncViews(scene);
      const [pc, { CameraControls }] = await Promise.all([import(PC), import(CONTROLS)]);
      this.pc = pc;
      // open the 3D view before downloading: a phone may refuse a new graphics context once memory is full
      await this.initViewer(CameraControls);
      this.appGen = gen;
      if (gen !== this.gen) return this.dropStale(gen);
      const urls = (scene.parts || [scene.file]).map((p) => new URL(p, this.sceneUrl));
      const progress = (p) => { if (gen !== this.gen) return; this.$('.s4d-bar > div').style.width = `${Math.round(p * 100)}%`; this.$('.s4d-status').textContent = `Loading ${Math.round(p * 100)}%`; };
      const dec = scene.format === 'sog'
        ? await fetchSOG(this.pc, this.app, urls[0].href, scene.bytes, progress)
        : scene.format === 'f4d3'
          ? await fetchF4D3(this.pc, this.app, urls, scene.bytes, new URL(scene.base, this.sceneUrl).href, progress)
          : scene.format === 'f4st'
            ? await fetchF4ST(urls, scene.bytes, progress)
            : await fetchF4D(urls, scene.bytes, progress);
      if (gen !== this.gen) return this.dropStale(gen);
      this.$('.s4d-status').textContent = 'Preparing…';
      this.dec = dec;
      this.root.classList.remove('is-loading');
      this.root.classList.add('is-live');
      this.frames = dec.h.frames;
      this.fps = dec.h.fps || scene.fps || 10;
      const scrub = this.$('.s4d-scrub');
      scrub.max = String(this.frames - 1);
      await this.seek(0);
      this.goTo('cam1', true);
      this.live = true;
      this.root.classList.toggle('is-still', !!dec.still);
      this.playing = !reduceMotion && !dec.still;
      // show passers-by that it's 3D: sway side to side and ease in and out until someone touches it
      if (this.spinAlways && !this.ar) { this.limitOn = false; this.spinYaw = 0; this.setSpin(!this.spinUserOff); }
      else if (!this.ar && this.root.dataset.spin !== 'off') { this.setSpin(true); this.attract = this.spinOn; }
      this.render();
    } catch (e) {
      if (gen !== this.gen) return;
      this.teardown();
      this.$('.s4d-status').textContent = e.noDevice
        ? `This browser couldn’t open a 3D view (${e.detail}). On iPhone, Lockdown Mode turns 3D off.`
        : `Couldn’t start the 3D view. ${e.message}`;
    }
  }

  async initViewer(CameraControls) {
    const pc = this.pc, canvas = this.$('.s4d-canvas');
    // WebGL 2 first, then plain settings, then WebGPU (newer iPhones and browsers)
    let device, why = '';
    for (const o of [{ deviceTypes: ['webgl2'], antialias: false, powerPreference: 'high-performance' },
                     { deviceTypes: ['webgl2'] }, { deviceTypes: ['webgpu'] }]) {
      if (o.deviceTypes[0] === 'webgpu' && !navigator.gpu) continue;
      try { device = await pc.createGraphicsDevice(canvas, this.arState ? { ...o, alpha: true, premultipliedAlpha: true } : o); if (device) break; } catch (e) { why = e?.message || String(e); }
    }
    if (!device) {
      const gl = (() => { try { return document.createElement('canvas').getContext('webgl2') ? 'WebGL 2 works' : 'WebGL 2 unavailable'; } catch { return 'WebGL 2 blocked'; } })();
      throw Object.assign(new Error(why), { noDevice: true, detail: `${gl}${navigator.gpu ? ', WebGPU present' : ''}${why ? ` · ${why}` : ''}` });
    }
    device.maxPixelRatio = Math.min(devicePixelRatio, SMALL ? (this.ar ? 1.25 : 1.5) : 2);   // full-screen AR on a phone: a little lighter
    const opts = new pc.AppOptions();
    opts.graphicsDevice = device;
    opts.componentSystems = [pc.CameraComponentSystem, pc.ScriptComponentSystem, pc.GSplatComponentSystem];
    opts.resourceHandlers = [pc.GSplatHandler, pc.ScriptHandler, pc.TextureHandler, pc.BinaryHandler, pc.JsonHandler];   // textures: the SOG base
    const app = this.app = new pc.AppBase(canvas);
    app.init(opts);
    app.setCanvasFillMode(pc.FILLMODE_NONE);
    app.setCanvasResolution(pc.RESOLUTION_AUTO);
    // Let CSS size the canvas (100% of the player) and only match the drawing buffer to it.
    // app.resizeCanvas() would pin inline pixel sizes, so full screen stayed at the card size in a corner.
    const fit = () => { canvas.style.width = ''; canvas.style.height = ''; app.updateCanvasSize(); this.fitFov?.(); };
    this.fitFov = null;
    (this.resize = new ResizeObserver(fit)).observe(this.root);
    fit();
    const bg = getComputedStyle(this.root).getPropertyValue('--s4d-bg').trim() || '#0b0b0c';
    const c = new pc.Color(); c.fromString(bg);
    if (this.pass) c.a = 0;                      // see-through in passthrough, so the room shows behind the splats
    const camera = this.camera = new pc.Entity('camera');
    camera.addComponent('camera', { clearColor: c, fov: this.scene.fov || 40, nearClip: 0.01, farClip: 1000 });
    // Keep the framing the views were made for (scene.json "aspect", 16:10 by default): a taller frame (a phone's
    // portrait post) shows the same width of the scene and more above and below, instead of cropping its sides.
    this.fitFov = () => {
      if (this.ar) return;
      // The view opens up (up to a limit) until it is as wide as the designed framing. A 4D clip opens up only a
      // little: past its filmed frame there is only blur. A still splat, filmed all round, can open up more.
      const clip = !this.scene.aspect && (this.scene.frames || 1) > 1;
      const f = this.scene.fov || 40, design = this.scene.aspect || (clip ? 1.1 : 1.6), a = canvas.clientWidth / Math.max(1, canvas.clientHeight);
      const k = Math.max(1, Math.min(design / a, clip ? 1.25 : 3));
      const cam = camera.camera;
      cam.horizontalFov = false;
      cam.fov = 2 * Math.atan(Math.tan(f * Math.PI / 360) * k) * 180 / Math.PI;
    };
    this.fitFov();
    camera.addComponent('script');
    app.root.addChild(camera);
    const controls = this.controls = camera.script.create(CameraControls);
    controls.moveSpeed = 1; controls.focusDamping = 0.9;
    // viewers only orbit and zoom; no flying or panning away from the filmed views
    controls.enableFly = false; controls.middleButton = 'none'; controls.rightButton = 'none';
    if (this.lookMode) controls.enabled = false; // look view: gestures, hands and the phone's motion move it
    this.content = new pc.Entity('content');
    app.root.addChild(this.content);
    this.cache = new Map(); this.loading = new Map(); this.chain = Promise.resolve();
    this.i = 0; this.j = 0; this.cur = 0; this.sub = 1; this.acc = 0; this.dtAvg = 0;
    app.on('update', (dt) => { if (this.lookMode) this.arUpdate(); else this.applyTilt(dt); this.tick(dt); });
    app.start();
  }

  // a picked view jumps there and "trains" into focus (scripts/splat-in.js, when the page has it)
  pickView(name) {
    if (!window.splatReveal || this.lookMode || !this.app || !this.scene.views[name]) return this.goTo(name);
    const app = this.app, canvas = this.$('.s4d-canvas');
    this.goTo(name, true);
    window.splatReveal(this.root, new Promise((resolve) => {
      let frames = 0;
      const give = (copy) => { app.off('frameend', grab); resolve(copy); };
      const grab = () => {                       // the second frame is drawn from the new view
        if (++frames < 2) return;
        const copy = Object.assign(document.createElement('canvas'), { width: canvas.width, height: canvas.height });
        copy.getContext('2d').drawImage(canvas, 0, 0);
        give(copy);
      };
      app.on('frameend', grab);
      setTimeout(() => give(null), 500);
    }));
  }

  goTo(name, instant = false) {
    const v = this.scene.views[name]; if (!v) return;
    const pc = this.pc;
    if (this.lookMode && this.arState) {          // AR: turn the scene so this camera's angle faces you
      const s = this.arState, h = this.viewHeading(name);
      s.yaw = -h;
      this.view = name;
      for (const b of this.root.querySelectorAll('[data-view]')) b.setAttribute('aria-pressed', String(b.dataset.view === name));
      return;
    }
    const target = new pc.Vec3(...v.target), position = new pc.Vec3(...v.position);
    position.add(position.clone().sub(target).mulScalar(0.03));    // step back from blobs hugging the lens
    this.content.setLocalPosition(0, 0, 0);
    this.content.setLocalRotation(0, 0, 0, 1);
    if (this.spinAlways) this.spinYaw = 0;          // the turn starts again from the view that was picked
    this.pivot = target.clone();
    if (this.tilt) this.tilt.base = null;
    const damping = this.controls.focusDamping;
    if (instant) this.controls.focusDamping = 0;
    this.view = name;
    this.freeOrbit();
    this.controls.reset(target, position);
    if (this.limitOn !== false) this.limitOrbit(name);
    if (instant) setTimeout(() => { this.controls.focusDamping = damping; }, 50);
    for (const b of this.root.querySelectorAll('[data-view]')) b.setAttribute('aria-pressed', String(b.dataset.view === name));
  }

  // A 4D splat from a few fixed cameras is only right near where they stood, so the view is kept there.
  // scene.json "orbit": {"mode": "window", "margin": 3}  each View is its own small window (default)
  //                     {"mode": "arc",    "margin": 12} the whole arc between the cameras (when it's been checked)
  //                     {"mode": "free"}                 no limit
  viewAngles(v) {
    const pc = this.pc, t = new pc.Vec3(...v.target), p = new pc.Vec3(...v.position);
    p.add(p.clone().sub(t).mulScalar(0.03));
    const d = t.clone().sub(p).normalize(), deg = 180 / Math.PI;
    return { yaw: Math.atan2(-d.x, -d.z) * deg, pitch: -Math.atan2(-d.y, Math.hypot(d.x, d.z)) * deg, dist: t.distance(p) };
  }

  freeOrbit() {
    const pc = this.pc, c = this.controls;
    c.yawRange = new pc.Vec2(-360, 360); c.pitchRange = new pc.Vec2(-360, 360); c.zoomRange = new pc.Vec2(0.01, 0);
  }

  limitOrbit(name) {
    const o = { mode: 'window', ...(this.scene.orbit || {}) };
    if (o.mode === 'free') return;
    const pc = this.pc, c = this.controls, near = this.viewAngles(this.scene.views[name]).yaw;
    const views = o.mode === 'arc' ? Object.values(this.scene.views) : [this.scene.views[name]];
    const m = o.margin ?? (o.mode === 'arc' ? 12 : 3);
    const a = views.map((v) => this.viewAngles(v));
    const ys = a.map((x) => x.yaw + 360 * Math.round((near - x.yaw) / 360));   // continuous around the current view
    c.yawRange = new pc.Vec2(Math.min(...ys) - m, Math.max(...ys) + m);
    const ps = a.map((x) => x.pitch);
    c.pitchRange = new pc.Vec2(Math.max(-89, Math.min(...ps) - m), Math.min(89, Math.max(...ps) + m));
    const ds = a.map((x) => x.dist);
    c.zoomRange = new pc.Vec2(Math.min(...ds) * (o.mode === 'arc' ? 0.6 : 0.85), Math.max(...ds) * (o.mode === 'arc' ? 1.2 : 1.1));
  }

  // Timeline: moment i, plus in-between step j of `sub` (smooth playback). A step's cache key is i + j/sub.
  keyOf(i, j) { return j && i + 1 < this.frames ? i + j / this.sub : i; }

  // spacetime clips: one splat on the GPU, moments set in place (not in passthrough with a crop, which trims each moment)
  liveST() { return this.dec?.spacetime && !(this.pass && this.scene?.ar?.crop) && !/[?&]nolive/.test(location.search); }

  loadLive(k) {
    if (!this.stLive || this.stLive.dec !== this.dec) {
      this.dropLive();
      const pc = this.pc, L = buildSTLive(pc, this.dec, this.app.graphicsDevice);
      const e = new pc.Entity('spacetime');
      e.addComponent('gsplat');
      e.gsplat.resource = L.res;
      const r = this.scene.rotation; e.setLocalRotation(new pc.Quat(r[0], r[1], r[2], r[3]));
      e.enabled = false;
      this.content.addChild(e);
      L.e = e; this.stLive = L;
    }
    let f = this.cache.get(k);
    if (!f) { f = { e: this.stLive.e, res: null, live: true }; this.cache.set(k, f); }
    return Promise.resolve(f);
  }

  dropLive() {
    if (!this.stLive) return;
    this.stLive.e.destroy(); this.stLive.res.destroy?.(); this.stLive = null;
  }

  load(k) {
    if (this.cache.has(k)) return Promise.resolve(this.cache.get(k));
    if (this.loading.has(k)) return this.loading.get(k);
    if (this.liveST()) return this.loadLive(k);
    const dec = this.dec;
    const p = this.chain.then(() => new Promise((r) => setTimeout(r, 0))).then(async () => {
      this.loading.delete(k);
      if (this.cache.has(k)) return this.cache.get(k);
      const m = Math.floor(k), part = k - m, pc = this.pc, t0b = performance.now();
      const data = dec.still ? buildStill(pc, dec) : dec.spacetime ? buildST(pc, dec, k) : dec.v3 ? (part ? await blendFrame3(pc, dec, m, part) : await buildFrame3(pc, dec, m)) : await buildFrame(pc, dec, m);
      if (dec !== this.dec || !this.app) throw new Error('stale');
      if (this.pass) this.arCrop(data);              // passthrough: the 4DGS's walls give way to your room
      const res = new pc.GSplatResource(this.app.graphicsDevice, data);
      const ms = performance.now() - t0b;
      this.buildMs = this.buildMs ? this.buildMs * 0.8 + ms * 0.2 : ms;
      const e = new pc.Entity(`frame_${k}`);
      e.addComponent('gsplat');
      e.gsplat.resource = res;
      const r = this.scene.rotation; e.setLocalRotation(new pc.Quat(r[0], r[1], r[2], r[3]));
      e.enabled = false;
      this.content.addChild(e);
      const f = { e, res }; this.cache.set(k, f); return f;
    });
    this.chain = p.catch(() => {});      // one failed frame never blocks the ones queued after it
    this.loading.set(k, p);
    return p;
  }

  show(k, i = Math.floor(k), j = 0) {
    const f = this.cache.get(k); if (!f) return false;
    if (f.live && this.stLive && this.stLive.t !== k) {
      const t0 = performance.now();
      setSTLive(this.stLive, k);
      const ms = performance.now() - t0;
      this.buildMs = this.buildMs ? this.buildMs * 0.8 + ms * 0.2 : ms;
    }
    const prev = this.cache.get(this.cur ?? this.i); if (prev && prev !== f && prev.e !== f.e) prev.e.enabled = false;
    f.e.enabled = true; this.cur = k; this.i = i; this.j = j; this.render(); return true;
  }

  prefetch() {
    const n = this.frames, keep = new Set(), order = [], dec = this.dec;
    for (let d = -BEHIND; d <= AHEAD; d++) {
      const m = (this.i + d + n) % n;
      for (let j = 0; j < this.sub; j++) { const key = this.keyOf(m, j); if (!keep.has(key)) { keep.add(key); if (d >= 0) order.push(key); } }
    }
    for (const [k, f] of this.cache) if (!keep.has(k) && k !== this.cur) { if (!f.live) { f.e.destroy(); f.res.destroy?.(); } this.cache.delete(k); }
    if (dec?.vals) for (const m of dec.vals.keys()) { const d = (m - this.i + n) % n; if (d > AHEAD + 1 && d < n - BEHIND) dec.vals.delete(m); }
    for (const key of order) if (key !== this.cur) this.load(key).catch(() => {});
  }

  async seek(k) {
    k = ((k % this.frames) + this.frames) % this.frames;
    await this.load(k); this.show(k, k, 0); this.prefetch();
  }

  // How many in-between steps to show per moment: enough to fill the screen's refresh rate at this speed
  // (a 30 fps clip on a 120 Hz screen: 4; at quarter speed: 8 at most). Old formats and still splats: none.
  pickSub() {
    if (!(this.dec?.v3 || this.dec?.spacetime) || this.frames < 2) return 1;
    const hz = 1 / Math.max(1 / 240, this.dtAvg || 1 / 60);
    const cap = this.speed < 1 ? 8 : SMALL ? 2 : 4;
    // only as many in-between steps as this device can build in time (keep building under ~60% of each second)
    const afford = this.buildMs ? Math.floor(600 / (this.buildMs * this.fps * this.speed)) : cap;
    return Math.max(1, Math.min(cap, afford, Math.round(hz / (this.fps * this.speed))));
  }

  // Playback speed dial: scroll on it (up is faster, down is slower), drag it up or down, or use the arrow keys, for
  // any speed from 0.1x to 2x with soft stops at 1/4, 1/2, 1 and 2. A tap does nothing (no cycling through speeds).
  initSpeedDial() {
    const b = this.$('.s4d-speed'); if (!b) return;
    const MIN = 0.1, MAX = 2, STOPS = [0.25, 0.5, 1, 2];
    const toP = (s) => Math.log(s / MIN) / Math.log(MAX / MIN), fromP = (p) => MIN * (MAX / MIN) ** Math.min(1, Math.max(0, p));
    const snap = (s) => STOPS.find((d) => Math.abs(Math.log(s / d)) < 0.05) ?? s;
    this.dialP = toP;
    b.classList.add('s4d-dial'); b.setAttribute('role', 'slider');
    b.setAttribute('aria-valuemin', String(MIN)); b.setAttribute('aria-valuemax', String(MAX));
    b.title = 'Playback speed: scroll or drag up for faster, down for slower';
    b.innerHTML = '<svg viewBox="0 0 32 32" aria-hidden="true"><path class="s4d-dial-track" pathLength="100" d="M6.81 25.19A13 13 0 1 1 25.19 25.19"/>'
      + '<path class="s4d-dial-fill" pathLength="100" d="M6.81 25.19A13 13 0 1 1 25.19 25.19"/></svg><span class="s4d-dial-val"></span>';
    let drag = null, dragged = false, raw = toP(1);
    b.addEventListener('pointerdown', (e) => { drag = { x: e.clientX, y: e.clientY, p: raw }; dragged = false; try { b.setPointerCapture(e.pointerId); } catch { /* keep turning without capture */ } });
    b.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (!dragged && Math.abs(dx) + Math.abs(dy) < 4) return;
      dragged = true; raw = Math.min(1, Math.max(0, drag.p - dy / 120)); this.setSpeed(snap(fromP(raw)));
    });
    const end = () => { drag = null; };
    b.addEventListener('pointerup', end); b.addEventListener('pointercancel', end);
    // scroll up = faster; by how far the wheel or trackpad moved (a mouse notch is ~100), so trackpads don't race
    b.addEventListener('wheel', (e) => {
      e.preventDefault();
      const d = (e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY) * 0.0004;
      // the unsnapped position adds up underneath, so small trackpad moves still get past a soft stop
      raw = Math.min(1, Math.max(0, raw - Math.max(-0.08, Math.min(0.08, d))));
      this.setSpeed(snap(fromP(raw)));
    }, { passive: false });
    b.addEventListener('keydown', (e) => {
      const d = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1 }[e.key]; if (!d) return;
      e.preventDefault(); raw = Math.min(1, Math.max(0, toP(this.speed) + d * 0.05)); this.setSpeed(snap(fromP(raw)));
    });
    this.setSpeed(1);
  }

  setSpeed(s) {
    this.speed = s;
    const b = this.$('.s4d-speed'); if (!b) return;
    const txt = `${s === 0.5 ? '½' : s === 0.25 ? '¼' : s >= 1 ? +s.toFixed(1) : s.toFixed(2).replace(/^0/, '').replace(/0$/, '')}×`;
    const val = b.querySelector('.s4d-dial-val');
    if (val) { val.textContent = txt; b.querySelector('.s4d-dial-fill').style.strokeDasharray = `${(this.dialP(s) * 100).toFixed(1)} 100`; }
    else b.textContent = txt;
    b.setAttribute('aria-valuenow', s.toFixed(2)); b.setAttribute('aria-valuetext', `${txt} speed`); b.setAttribute('aria-label', `Playback speed ${txt}`);
  }

  tick(dt) {
    this.dtAvg = this.dtAvg ? this.dtAvg * 0.95 + dt * 0.05 : dt;
    if (!this.live || !this.playing || !this.visible) return;
    // spacetime clips: any moment can be worked out on the spot, so the clip follows the real clock at the chosen
    // speed (stepping one moment per screen frame lost time whenever the screen fell behind: 2x played at ~1.3x)
    if (this.stLive && this.stLive.dec === this.dec && this.liveST()) {
      if (this.clock == null || this.cur !== this.clockCur) this.clock = this.cur ?? this.i;   // moved by seek / scrub
      this.clock = (this.clock + Math.min(dt, 0.1) * this.fps * this.speed) % this.frames;
      const k = Math.min(this.clock, this.frames - 1), L = this.stLive;
      const t0 = performance.now();
      setSTLive(L, k);
      const ms = performance.now() - t0;
      this.buildMs = this.buildMs ? this.buildMs * 0.8 + ms * 0.2 : ms;
      L.e.enabled = true; this.cur = this.clockCur = k; this.i = Math.floor(k); this.j = 0; this.render();
      return;
    }
    const step = 1 / (this.fps * this.speed * this.sub);
    this.acc += dt;
    if (this.acc < step) return;
    let i = this.i, j = (this.j || 0) + 1;
    if (j >= this.sub) { i = (i + 1) % this.frames; j = 0; }
    if (j === 0) { const s = this.pickSub(); if (s !== this.sub) { this.sub = s; this.prefetch(); } }
    const key = this.keyOf(i, j);
    if (this.show(key, i, j)) { this.acc = Math.min(this.acc - step, step); this.prefetch(); } else this.load(key).catch(() => {});
  }

  // the bar is only touched when something in it changed (rewriting it every step made the glass panel repaint
  // all the time), and the time label is as wide as its longest text so the buttons never move or wrap
  render() {
    const play = this.$('.s4d-play'), state = this.playing ? 'playing' : 'paused';
    if (play.dataset.state !== state) { play.dataset.state = state; play.setAttribute('aria-label', this.playing ? 'Pause' : 'Play'); }
    const scrub = this.$('.s4d-scrub'), v = String(this.i);
    if (scrub.value !== v) scrub.value = v;
    const time = this.$('.s4d-time'), txt = `${clock(this.i / this.fps)} · ${this.i + 1}/${this.frames}`;
    if (time.textContent !== txt) time.textContent = txt;
    if (time.dataset.frames !== String(this.frames)) {
      time.dataset.frames = String(this.frames);
      time.style.minWidth = `${clock((this.frames - 1) / this.fps).replace(/\d/g, '0').length + 3 + 2 * String(this.frames).length + 1}ch`;
    }
  }
}

Player.all = [];
// "View 2" -> "View " in a span the CSS hides in a narrow player, so the button reads "2" there (its name stays "View 2")
Player.shortLabel = (b) => {
  const m = /^View (\d+)$/.exec(b.textContent.trim());
  if (!m) return;
  b.setAttribute('aria-label', `View ${m[1]}`);
  b.innerHTML = `<span class="s4d-vword" aria-hidden="true">View </span>${m[1]}`;
};
for (const el of document.querySelectorAll('[data-splat4d]')) new Player(el);

// Galleries: a section with data-gallery="<list>.json" can hold several splats. Swipe the strip of posters under the
// player (or use the < > buttons on the player) and the item you land on loads by itself. Inside the section,
// data-g="key" takes that item's text, data-g-html its HTML, data-g-href / data-g-src its links and images.
// (Dragging on the splat turns it, so the strip does the switching.)
for (const sec of document.querySelectorAll('[data-gallery]')) initGallery(sec);

async function initGallery(sec) {
  const player = sec.querySelector('[data-splat4d]')?.s4dPlayer; if (!player) return;
  let items;
  try { items = (await (await fetch(sec.dataset.gallery)).json()).items || []; } catch { return; }
  if (!items.length) return;
  const strip = sec.querySelector('.s4d-strip'), prev = sec.querySelector('.s4d-prev'), next = sec.querySelector('.s4d-next');
  let cur = Math.max(0, items.findIndex((it) => new URL(it.scene, location.href).href === player.sceneUrl.href));
  const bind = (it) => {
    for (const el of sec.querySelectorAll('[data-g]')) el.textContent = it[el.dataset.g] ?? '';
    for (const el of sec.querySelectorAll('[data-g-html]')) el.innerHTML = it[el.dataset.gHtml] ?? '';
    for (const el of sec.querySelectorAll('[data-g-href]')) el.setAttribute('href', it[el.dataset.gHref] ?? '#');
    for (const el of sec.querySelectorAll('[data-g-src]')) el.setAttribute('src', it[el.dataset.gSrc] ?? '');
  };
  const select = (i, fromStrip = false) => {
    i = (i + items.length) % items.length;
    if (i === cur) return;
    cur = i;
    const it = items[i];
    bind(it);
    strip?.querySelectorAll('button').forEach((b, k) => b.setAttribute('aria-selected', String(k === i)));
    if (!fromStrip) strip?.children[i]?.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', inline: 'center', block: 'nearest' });
    player.switchScene(it.scene, it.poster, it.alt, it.status);
  };
  bind(items[cur]);
  const many = items.length > 1;
  if (prev) { prev.hidden = !many; prev.addEventListener('click', () => select(cur - 1)); }
  if (next) { next.hidden = !many; next.addEventListener('click', () => select(cur + 1)); }
  if (!strip) return;
  strip.hidden = !many;
  strip.replaceChildren(...items.map((it, i) => {
    const b = document.createElement('button');
    b.type = 'button'; b.setAttribute('role', 'tab'); b.setAttribute('aria-selected', String(i === cur));
    const img = document.createElement('img');
    img.src = it.poster; img.alt = ''; img.width = 160; img.height = 100; img.loading = 'lazy';
    const label = document.createElement('span'); label.textContent = it.title;
    b.append(img, label);
    b.addEventListener('click', () => select(i));
    return b;
  }));
  strip.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') { e.preventDefault(); select(cur + (e.key === 'ArrowRight' ? 1 : -1)); strip.children[cur]?.focus(); }
  });
  // swipe: when the strip comes to rest, the poster nearest its middle is the one shown
  let t;
  const settle = () => {
    const mid = strip.getBoundingClientRect().left + strip.clientWidth / 2;
    let best = cur, d = Infinity;
    [...strip.children].forEach((b, i) => { const r = b.getBoundingClientRect(), x = Math.abs(r.left + r.width / 2 - mid); if (x < d) { d = x; best = i; } });
    select(best, true);
  };
  strip.addEventListener('scroll', () => { clearTimeout(t); t = setTimeout(settle, 160); }, { passive: true });
}

// ---- The gallery (Work page): one up-and-down feed of every 4DGS clip and 3DGS splat ----
// <div data-feed="4dgs/index.json 3dgs/index.json"></div> fills with one post per item, the lists taken in turn so
// clips and splats mix. Each post is a full player (all the tools; a ☰ menu in a narrow one) and a caption. The post
// in view loads by itself; players far out of view are let go, so only one or two are open at a time.
const ICON = {
  reset: '<path d="M3.2 6.2A5.2 5.2 0 1 1 3 9.6"/><path d="M3 2.8v3.6h3.6"/>',
  limit: '<path d="M2.5 11.5a6.5 6.5 0 0 1 11 0"/><path d="M8 13.5V9.2M8 9.2 5.4 4.6M8 9.2l2.6-4.6"/><circle cx="8" cy="13.5" r=".9"/>',
  spin: '<ellipse cx="8" cy="8" rx="6.2" ry="2.6"/><path d="M12.6 4.6l1.6.8-.9 1.5"/><circle cx="8" cy="8" r="1.4"/>',
  full: '<path d="M9.5 2.5h4v4M6.5 13.5h-4v-4M13.5 2.5L9 7M2.5 13.5L7 9"/>',
  pass: '<path d="M1.8 5.2V3.4a1.6 1.6 0 0 1 1.6-1.6h1.8M10.8 1.8h1.8a1.6 1.6 0 0 1 1.6 1.6v1.8M14.2 10.8v1.8a1.6 1.6 0 0 1-1.6 1.6h-1.8M5.2 14.2H3.4a1.6 1.6 0 0 1-1.6-1.6v-1.8"/><path d="M8 4.6 11 6.3v3.4L8 11.4 5 9.7V6.3z"/><path d="M5 6.3 8 8l3-1.7M8 8v3.4"/>',
  hands: '<path d="M5.5 8.5V3.2a1 1 0 0 1 2 0v4.3M7.5 7V2.4a1 1 0 0 1 2 0V7M9.5 7V3.2a1 1 0 0 1 2 0v5.3M11.5 6.4a1 1 0 0 1 2 0v3.1a4.6 4.6 0 0 1-4.6 4.6h-.6a4 4 0 0 1-3.3-1.8L3 9.6a1 1 0 0 1 1.6-1.2l.9 1.1"/>',
  teach: '<path d="M1.2 6.2 8 3l6.8 3.2L8 9.4z"/><path d="M4.2 7.7v3.1c0 .9 1.7 1.9 3.8 1.9s3.8-1 3.8-1.9V7.7"/><path d="M14.8 6.2v3.6"/>',
  flip: '<path d="M2.5 5.5h2l1.2-1.6h4.6l1.2 1.6h2a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1z"/><path d="M5.6 9.4a2.5 2.5 0 0 1 4.2-1.6l.6.6M10.4 8.6a2.5 2.5 0 0 1-4.2 1.6l-.6-.6M10.4 7v1.4H9M5.6 11V9.6H7"/>',
};
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function postHTML(it, i) {
  const still = it.kind === '3d', id = `post-${esc(it.name)}`;
  const tool = (cls, icon, label, key, pressed) => `<button type="button" class="s4d-${cls}"${pressed === undefined ? '' : ` aria-pressed="${pressed}"`} aria-label="${label}" title="${label}${key ? ` (${key})` : ''}"><svg viewBox="0 0 16 16" aria-hidden="true">${ICON[icon]}</svg></button>`;
  const tools = [
    tool('reset', 'reset', still ? 'Back to the first view' : 'Back to the first view and moment', 'R'),
    still ? '' : tool('limit', 'limit', 'Filmed views only', 'L', true),
    tool('spin', 'spin', 'Turn around slowly', 'S', false),
    tool('full', 'full', 'Full screen', 'F', false),
    tool('pass', 'pass', 'Passthrough: see it in your room', 'P', false),
    tool('hands', 'hands', 'Hand tracking: pinch in the air to grab', 'H', false),
    tool('teach', 'teach', 'Instructor mode: your hands show in front of the scene', 'I', false),
    `<button type="button" class="s4d-flip" aria-label="Switch to the front camera" title="Switch camera"><svg viewBox="0 0 16 16" aria-hidden="true">${ICON.flip}</svg></button>`,
  ].join('');
  const views = [1, 2, 3, 4].map((n) => `<button type="button" data-view="cam${n}" aria-pressed="${n === 1}">View ${n}</button>`).join('');
  const length = /second/.test(it.status || '') ? it.status.split(' · ')[0] : '';
  const meta = [
    `<span>${still ? '3DGS' : '4DGS'}${length ? `, ${esc(length)}` : ''}</span>`,
    it.ar ? `<a href="${esc(it.ar)}">Open in AR</a>` : '',
    it.usdz ? `<a href="${esc(it.usdz)}" download>USDZ, ${esc(it.usdz_size || '')}</a>` : '',
    it.ar_qr ? `<details class="post-qr"><summary>QR code</summary><div class="post-qr-pop"><img src="${esc(it.ar_qr)}" alt="QR code that opens ${esc(it.title)} in AR on your phone" width="132" height="132" loading="lazy"><p>Scan with your phone to see it in your room. No app needed.</p></div></details>` : '',
  ].filter(Boolean).join('');
  return `<article class="post" data-kind="${it.kind}" id="${id}" aria-labelledby="${id}-title">
  <div class="s4d s4d-post${still ? ' s4d-still' : ''}" data-splat4d data-menu data-wheel="modifier" data-spin="${still ? 'always' : 'off'}" data-spin-speed="15" data-scene="${esc(it.scene)}">
    <img class="s4d-poster" src="${esc(it.poster)}" alt="${esc(it.alt || it.title)}" width="1440" height="900" loading="${i < 1 ? 'eager' : 'lazy'}" decoding="async">
    ${still ? '' : `<video class="s4d-poster s4d-loop" src="${esc(it.scene.replace('scene.json', 'loop.mp4'))}" muted loop playsinline preload="none" aria-hidden="true"></video>`}
    <canvas class="s4d-canvas" tabindex="0" aria-label="${esc(it.title)}: interactive 3D view. Drag to look around; pinch, or hold Ctrl and scroll, to zoom.${still ? '' : ' Space plays or pauses.'}"></canvas>
    <div class="s4d-cover">
      <button class="btn btn-primary s4d-start" type="button">View in 3D</button>
      <div class="s4d-bar" aria-hidden="true"><div></div></div>
      <p class="s4d-status" role="status">${esc(it.status || '')}</p>
    </div>
    <div class="s4d-tools">${tools}</div>
    <p class="s4d-hint" aria-hidden="true">Drag to look around · Pinch to zoom</p>
    <div class="s4d-controls">
      <button class="s4d-play" type="button" aria-label="Pause"></button>
      <input class="s4d-scrub" type="range" min="0" max="0" value="0" aria-label="Moment">
      <span class="s4d-time">0:00</span>
      <button type="button" class="s4d-speed" aria-label="Playback speed 1×" title="Playback speed">1×</button>
      ${views}
      <button type="button" class="s4d-tilt" aria-pressed="false" hidden>Tilt</button>
    </div>
  </div>
  <div class="post-cap">
    <h3 class="post-title" id="${id}-title">${esc(it.title)}</h3>
    <div class="post-meta">${meta}</div>
    ${it.credit ? `<p class="post-credit">${it.credit}</p>` : ''}
  </div>
</article>`;
}

async function initFeed(feed) {
  const lists = feed.dataset.feed.trim().split(/\s+/);
  const groups = await Promise.all(lists.map(async (u) => {
    try { return ((await (await fetch(u)).json()).items || []).map((it) => ({ ...it, kind: /3dgs/.test(u) ? '3d' : '4d' })); }
    catch { return []; }
  }));
  const items = [];
  for (let i = 0, n = Math.max(0, ...groups.map((g) => g.length)); i < n; i++) for (const g of groups) if (g[i]) items.push(g[i]);
  if (!items.length) return;
  const t = document.createElement('template');
  t.innerHTML = items.map(postHTML).join('');
  feed.replaceChildren(t.content);
  feed.classList.add('is-ready');
  const players = [...feed.querySelectorAll('[data-splat4d]')].map((el) => new Player(el));
  // links to the old sections (the AR pages' close button): #4dgs is the feed, #3dgs its first splat
  const target = location.hash === '#3dgs' ? feed.querySelector('.post[data-kind="3d"]') : location.hash ? document.getElementById(location.hash.slice(1)) : null;
  target?.scrollIntoView();
  if (navigator.connection?.saveData) return;       // asked to save data: each post waits for "View in 3D"
  // the post in view opens; the ones scrolled well away are let go (phones: Player.start keeps only one open)
  const KEEP = SMALL ? 1 : 2;           // the one in view and the last one seen
  let recent = [], queue = Promise.resolve();
  // one at a time: two viewers starting together (two tiles side by side) left the second one blank
  const open = (p) => { queue = queue.then(() => p.start()).catch(() => {}); };
  const io = new IntersectionObserver((entries) => {
    for (const e of entries) {
      const p = e.target.s4dPlayer;
      p.near = e.isIntersecting;
      if (e.intersectionRatio >= 0.45) { recent = [p, ...recent.filter((x) => x !== p)]; if (!p.live) open(p); }
    }
    for (const p of recent.slice(KEEP)) if (!p.near && (p.live || p.root.classList.contains('is-loading'))) p.teardown();
  }, { threshold: [0, 0.45] });
  players.forEach((p) => io.observe(p.root));
  // 4D posts loop a short recording of the clip while the full one (tens of MB) is still on its way
  if (reduceMotion) return;
  const loops = new IntersectionObserver((entries) => {
    for (const e of entries) { if (e.isIntersecting) e.target.play().catch(() => {}); else e.target.pause(); }
  });
  feed.querySelectorAll('.s4d-loop').forEach((v) => {
    v.addEventListener('error', () => v.remove());              // no recording: the poster stays
    loops.observe(v);
  });
}
for (const feed of document.querySelectorAll('[data-feed]')) initFeed(feed);
