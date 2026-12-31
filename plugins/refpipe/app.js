/* The refpipe plugin's page: a drafting editor around refpipe.js, and the messages to and from LENS
 * (laconic/static/plugins.js). Every change is saved into the plugin's block: the drawing as its `#@ state`
 * line, and the network and settings as the lines the sheet sizes it with. The sheet's `!pluginvar` values
 * come back and are drawn as the run labels.
 *
 * The drawing is in page points over the reference drawing (a PDF or SVG plan, rendered here with pdf.js or
 * shown as it is), which LENS keeps in this browser (lens:keep, lens:recall); the sheet holds only its name,
 * page size and the drawing scale. The tools work as in CAD: object snap (F3), ortho (F8), polar tracking
 * (F10), and typed input on the command line (a length along the pointer's direction, @dx,dy or @L<angle). */
(function () {
  'use strict';
  const P = window.RefPipe;
  const $ = (s) => document.querySelector(s);
  const view = $('#view'), stage = $('#stage'), drawing = $('#drawing'), bgImg = $('#bg'), pageEl = $('#page');

  let state = P.blank(), net = P.analyze(state), inputs = [], res = P.results([], net), overridden = [], drift = null;
  let tool = 'select', selected = {}, zoom = 1, theme = {};
  let past = [], future = [], writeTimer = 0, previewTimer = 0, posted = 0, heard = false, drag = null, pan = null, space = false;
  const aids = { osnap: true, ortho: false, polar: true, track: true, route: true, inc: 45, base: 0 };
  let flip = false, fitted = false, lastP = null, shift = false;
  // the tool's work in progress: a run being laid ({pts, start, z}), a measure or a scale's first point,
  // a riser's node waiting for its rise
  let draft = null, hover = null, cursor = null, lastLabels = {}, labels = [];
  // the reference's picture: {key, data} once recalled or imported (data null: nothing kept under the key here)
  let ref = { key: null, data: null, asked: null }, pdfDoc = null;
  const show = { labels: true };

  const post = (msg) => window.parent.postMessage(msg, '*');
  const ftIn = (ft) => {
    if (!isFinite(ft)) return '–';
    const neg = ft < 0, t = Math.abs(ft), whole = Math.floor(t + 1e-9);
    let inch = Math.round((t - whole) * 12 * 4) / 4, f = whole;
    if (inch >= 12) { f += 1; inch = 0; }
    return `${neg ? '-' : ''}${f}'-${inch}"`;
  };

  // ---- saving ----------------------------------------------------------------------------------
  function commit(before) {
    if (before !== JSON.stringify(state)) {
      past.push(before);
      if (past.length > 200) past.shift();
      future = [];
      scheduleWrite();
    }
    refresh();
  }
  function change(fn) { const before = JSON.stringify(state); const out = fn(); commit(before); return out; }
  function scheduleWrite() {
    clearTimeout(writeTimer);
    writeTimer = setTimeout(() => {
      writeTimer = 0;
      posted += 1;
      post({ type: 'lens:write', state, outputs: P.outputs(state, net) });
    }, 250);
    schedulePreview();
  }
  function schedulePreview() {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(() => {
      if (!Object.keys(state.runs).length) return;
      const o = P.overlay(state, net, res, { labels, effort: 60 });
      post({ type: 'lens:preview', svg: o.svg.replace(/(<svg[^>]*>)/, `$1<rect width="${o.w}" height="${o.h}" fill="#ffffff"/>`) });
    }, 500);
  }
  function undo() { if (!past.length) return; future.push(JSON.stringify(state)); state = P.normalize(JSON.parse(past.pop())); selected = {}; scheduleWrite(); refresh(); }
  function redo() { if (!future.length) return; past.push(JSON.stringify(state)); state = P.normalize(JSON.parse(future.pop())); selected = {}; scheduleWrite(); refresh(); }

  // ---- messages from LENS -------------------------------------------------------------------------
  window.addEventListener('message', (ev) => {
    if (ev.source !== window.parent) return;
    const m = ev.data;
    if (m && m.type === 'lens:theme' && m.theme) { applyTheme(m.theme); refresh(); return; }
    if (m && m.type === 'lens:check') { drift = m; renderCheck(); return; }
    if (m && m.type === 'lens:recalled') {
      if (m.key === ref.asked) { ref = { key: m.key, data: typeof m.data === 'string' ? m.data : null, asked: null }; showRef(); renderSide(); }
      return;
    }
    if (!m || m.type !== 'lens:update') return;
    if (m.theme) applyTheme(m.theme);
    inputs = Array.isArray(m.inputs) ? m.inputs : [];
    overridden = Array.isArray(m.overridden) ? m.overridden : [];
    const behind = typeof m.writes === 'number' && m.writes < posted;
    if ('state' in m && !writeTimer && !drag && !behind) {
      const next = P.normalize(m.state);
      if (JSON.stringify(next) !== JSON.stringify(state)) {
        if (heard) { past.push(JSON.stringify(state)); future = []; }
        const first = !heard;
        state = next; heard = true;
        refresh();
        if (first) fit();
        return;
      }
      heard = true;
    }
    refresh();
  });
  function applyTheme(t) {
    theme = t;
    for (const [k, v] of Object.entries(t)) if (v && /^[\w-]+$/.test(k) && !/[;{}<>]/.test(v)) document.documentElement.style.setProperty('--' + k, v);
  }
  const css = (v) => getComputedStyle(document.documentElement).getPropertyValue('--' + v).trim();
  const svgTheme = () => ({ paper: '#ffffff', text: '#1d2b3a', ink: '#1f5fa8', err: '#d84315', soft: '#7a8a9a', hi: '#e08a00', sans: css('sans') || 'sans-serif' });

  // ---- drawing ---------------------------------------------------------------------------------
  function refresh() {
    net = P.analyze(state);
    res = P.results(inputs, net);
    for (const k of ['run', 'node', 'unit', 'evap']) if (selected[k] && !state[k === 'run' ? 'runs' : k === 'node' ? 'nodes' : k + 's'][selected[k]]) selected = {};
    if (selected.nodes) {   // a box's selection: what is left of it
      selected = { nodes: selected.nodes.filter((id) => state.nodes[id]), runs: selected.runs.filter((id) => state.runs[id]) };
      if (!selected.nodes.length && !selected.runs.length) selected = {};
    }
    labels = show.labels ? P.placeLabels(state, net, res, { prev: lastLabels, effort: drag ? 20 : 120 }) : [];
    lastLabels = Object.fromEntries(labels.map((it) => [it.id, { x: it.x, y: it.y }]));
    redraw();
    renderSide();
    banners();
    $('#showIds').checked = !!state.show.ids;
    $('#showEquip').checked = state.show.equip !== false;
    $('#showFlags').checked = !!state.show.flags;
    showRef();
  }
  function redraw() {
    const { w, h } = state.page;
    for (const el of [pageEl, drawing]) { el.style.width = `${w}px`; el.style.height = `${h}px`; }
    stage.style.width = `${w * zoom}px`; stage.style.height = `${h * zoom}px`;
    stage.style.transform = '';
    for (const el of [pageEl, drawing, bgImg]) { el.style.transform = `scale(${zoom})`; el.style.transformOrigin = '0 0'; }
    let svg = P.draw(state, net, { theme: svgTheme(), labels: show.labels ? labels : null, selected, underlay: true, res });
    svg = svg.replace('</svg>', draftSvg() + '</svg>');
    drawing.innerHTML = svg;
  }
  // what the tool in hand is doing: the run being laid and its rubber band, the snap marker, a measure
  function draftSvg() {
    const out = [], hi = '#e08a00', k = 1 / zoom;
    if (draft && draft.pts && draft.pts.length) {
      const pts = cursor ? [...draft.pts, ...((hover && hover.bend) || []), cursor] : draft.pts;
      out.push(`<polyline points="${pts.map((p) => p.join(',')).join(' ')}" fill="none" stroke="${hi}" stroke-width="${1.5 * k}" stroke-dasharray="${4 * k} ${3 * k}"/>`);
    }
    if (drag && drag.kind === 'box') {
      const [a, b] = [drag.p0, drag.p1], cross = b[0] < a[0];
      out.push(`<rect x="${Math.min(a[0], b[0])}" y="${Math.min(a[1], b[1])}" width="${Math.abs(b[0] - a[0])}" height="${Math.abs(b[1] - a[1])}" fill="${cross ? '#2e9d4f' : '#1f5fa8'}" fill-opacity="0.08" stroke="${cross ? '#2e9d4f' : '#1f5fa8'}" stroke-width="${k}"${cross ? ` stroke-dasharray="${4 * k} ${3 * k}"` : ''}/>`);
    }
    if (hover && hover.track) for (const [x1, y1, x2, y2] of hover.track.lines)
      out.push(`<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#2e9d4f" stroke-width="${k}" stroke-dasharray="${2 * k} ${3 * k}"/>`);
    if (hover && hover.track && hover.track.cross) { const [x, y] = hover.track.pt, s = 4 * k; out.push(`<path d="M${x - s},${y - s}L${x + s},${y + s}M${x + s},${y - s}L${x - s},${y + s}" stroke="#2e9d4f" stroke-width="${1.5 * k}"/>`); }
    if (hover && hover.snap) {
      const [x, y] = hover.snap.pt, s = 5 * k;
      const shape = { node: `<rect x="${x - s}" y="${y - s}" width="${2 * s}" height="${2 * s}"`, end: `<rect x="${x - s}" y="${y - s}" width="${2 * s}" height="${2 * s}"`,
        mid: `<polygon points="${x},${y - s} ${x + s},${y + s} ${x - s},${y + s}"`, int: `<path d="M${x - s},${y - s}L${x + s},${y + s}M${x + s},${y - s}L${x - s},${y + s}"`,
        perp: `<path d="M${x - s},${y + s}L${x + s},${y + s}M${x - s},${y + s}L${x - s},${y - s}"`, near: `<path d="M${x - s},${y - s}L${x + s},${y - s}L${x - s},${y + s}L${x + s},${y + s}Z"` }[hover.snap.kind];
      if (shape) out.push(`${shape} fill="none" stroke="${hi}" stroke-width="${1.5 * k}"/>`);
    }
    return out.join('');
  }
  function fit() {
    const r = view.getBoundingClientRect();
    if (r.width < 50 || r.height < 50) return;   // not laid out yet: the resize observer fits it then
    fitted = true;
    zoom = Math.max(0.05, Math.min(8, Math.min((r.width - 20) / state.page.w, (r.height - 20) / state.page.h)));
    redraw(); showRef();
  }
  function setZoom(z, cx, cy) {
    const r = view.getBoundingClientRect();
    cx = cx === undefined ? r.width / 2 : cx; cy = cy === undefined ? r.height / 2 : cy;
    const px = (view.scrollLeft + cx) / zoom, py = (view.scrollTop + cy) / zoom;
    zoom = Math.max(0.05, Math.min(8, z));
    redraw(); showRef();
    view.scrollLeft = px * zoom - cx; view.scrollTop = py * zoom - cy;
  }

  // ---- the reference drawing --------------------------------------------------------------------
  function showRef() {
    const key = state.page.key;
    if (key && ref.key !== key && ref.asked !== key) { ref.asked = key; post({ type: 'lens:recall', key }); }
    const ok = key && ref.key === key && ref.data;
    bgImg.hidden = !ok;
    pageEl.style.background = '#ffffff';
    if (ok) {
      if (bgImg.getAttribute('src') !== ref.data) bgImg.src = ref.data;
      bgImg.style.width = `${state.page.w}px`; bgImg.style.height = `${state.page.h}px`;
      bgImg.style.opacity = $('#refOpacity').value;
    }
    const name = $('#refName');
    if (!state.page.name) name.textContent = 'No reference: draw on a blank page, or import the plan (or drop it here).';
    else if (key && ref.key === key && !ref.data) { name.innerHTML = ''; name.append(`${state.page.name}: not in this browser. `, el('span', { class: 'err' }, 'Import the same file again to put it back.')); }
    else name.textContent = `${state.page.name} · ${(state.page.w / 72).toFixed(2)} × ${(state.page.h / 72).toFixed(2)} in`;
    if (document.activeElement !== $('#scale')) $('#scale').value = scaleText(state.page.scale);
  }
  const scaleText = (ftPerIn) => {
    const ins = 1 / ftPerIn;   // inches of paper per foot
    for (const d of [1, 2, 4, 8, 16, 32, 64]) { const n = ins * d; if (Math.abs(n - Math.round(n)) < 1e-9 && Math.round(n) > 0) return `${Math.round(n) === d ? '1' : `${Math.round(n)}/${d}`}" = 1'-0"`.replace(/^1"/, '1"'); }
    return `${+ftPerIn.toPrecision(6)} ft/in`;
  };
  // A scale as typed: 1/8" = 1'-0", 1:96, or ft per inch. null if not one.
  function parseScale(t) {
    t = String(t).trim();
    let m = /^(\d+(?:\.\d+)?)(?:\s*\/\s*(\d+))?\s*"?\s*=\s*(.+)$/.exec(t);
    if (m) { const paper = m[2] ? +m[1] / +m[2] : +m[1], real = P.parseLength(m[3]); return paper > 0 && real > 0 ? real / paper : null; }
    m = /^1\s*:\s*(\d+(?:\.\d+)?)$/.exec(t);
    if (m) return +m[1] / 12;
    m = /^(\d+(?:\.\d+)?)(\s*ft\/in)?$/.exec(t);
    return m && +m[1] > 0 ? +m[1] : null;
  }
  async function importRef(file) {
    const name = file.name, lower = name.toLowerCase();
    try {
      say(`Reading ${name}…`);
      if (lower.endsWith('.pdf') || file.type === 'application/pdf') {
        const data = new Uint8Array(await file.arrayBuffer());
        pdfDoc = await window.pdfjsLib.getDocument({ data, disableFontFace: true, isEvalSupported: false }).promise;
        const pages = pdfDoc.numPages;
        const sel = $('#refPage');
        sel.innerHTML = '';
        for (let i = 1; i <= pages; i++) sel.append(el('option', { value: i }, String(i)));
        $('#refPageRow').hidden = pages < 2;
        await renderPdfPage(1, name);
      } else if (lower.endsWith('.svg') || file.type === 'image/svg+xml') {
        const text = await file.text();
        const doc = new DOMParser().parseFromString(text, 'image/svg+xml'), root = doc.documentElement;
        if (root.nodeName !== 'svg') throw new Error('not an SVG');
        const vb = (root.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
        const len = (s) => { const m = /^([\d.]+)\s*(pt|in|mm|cm|px)?$/.exec(String(s || '').trim()); if (!m) return null; return +m[1] * { pt: 1, in: 72, mm: 72 / 25.4, cm: 72 / 2.54, px: 0.75 }[m[2] || 'px']; };
        const w = len(root.getAttribute('width')) || (vb.length === 4 ? vb[2] : null), h = len(root.getAttribute('height')) || (vb.length === 4 ? vb[3] : null);
        if (!w || !h) throw new Error('the SVG has no size (no width and height, no viewBox)');
        const data = 'data:image/svg+xml;base64,' + btoa(unescape(encodeURIComponent(text)));
        keepRef(name, 'svg', w, h, data);
      } else {
        const data = await new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(r.result); r.onerror = no; r.readAsDataURL(file); });
        const img = new Image();
        await new Promise((ok, no) => { img.onload = ok; img.onerror = () => no(new Error('the picture could not be read')); img.src = data; });
        keepRef(name, 'image', img.naturalWidth * 0.75, img.naturalHeight * 0.75, data);
      }
    } catch (e) { say(`${name} could not be read: ${e && e.message ? e.message : e}`, true); }
  }
  async function renderPdfPage(n, name) {
    const page = await pdfDoc.getPage(n);
    const vp1 = page.getViewport({ scale: 1 });
    // about 150 dpi, at most 8000 pixels a side
    const scale = Math.min(150 / 72, 8000 / Math.max(vp1.width, vp1.height));
    const vp = page.getViewport({ scale });
    const c = document.createElement('canvas');
    c.width = Math.round(vp.width); c.height = Math.round(vp.height);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, c.width, c.height);
    await page.render({ canvas: c, canvasContext: ctx, viewport: vp }).promise;
    keepRef(pdfDoc.numPages > 1 ? `${name}, page ${n}` : name, 'pdf', vp1.width, vp1.height, c.toDataURL('image/png'), n);
  }
  function keepRef(name, kind, w, h, data, page) {
    let hash = 0;
    for (let i = 0; i < data.length; i += Math.max(1, Math.floor(data.length / 4096))) hash = (hash * 31 + data.charCodeAt(i)) | 0;
    const key = `ref-${(hash >>> 0).toString(36)}-${data.length.toString(36)}`;
    post({ type: 'lens:keep', key, data });
    ref = { key, data, asked: null };
    change(() => { Object.assign(state.page, { name, kind, w, h, key, pdfPage: page || null }); });
    fit();
    say(`${name}: ${(w / 72).toFixed(2)} × ${(h / 72).toFixed(2)} in. Set the scale, or scale from two points a known distance apart.`);
  }

  // ---- pointer ----------------------------------------------------------------------------------
  const at = (ev) => { const r = drawing.getBoundingClientRect(); return [(ev.clientX - r.left) / zoom, (ev.clientY - r.top) / zoom]; };
  const tol = () => 8 / zoom;
  // what is under the pointer, for Select: a label, a unit, an evaporator, a node, a bend, a run
  function hit(ev, p) {
    const t = ev.target.closest && ev.target.closest('[data-label],[data-unit],[data-evap],.grip');
    if (t && t.dataset.label) return { label: t.dataset.label };
    if (t && t.classList.contains('grip')) return { bend: { run: t.dataset.run, i: +t.dataset.i } };
    if (t && t.dataset.unit) return { unit: t.dataset.unit };
    if (t && t.dataset.evap) return { evap: t.dataset.evap };
    const s = P.snap(state, p, tol(), { modes: { node: true, near: true } });
    if (s && s.kind === 'node') {
      const u = Object.keys(state.units).find((k) => state.units[k].node === s.node), e = Object.keys(state.evaps).find((k) => state.evaps[k].node === s.node);
      return u ? { unit: u } : e ? { evap: e } : { node: s.node };
    }
    if (s && s.run) return { run: s.run };
    return null;
  }
  // The point a click means with the aids on: snapped, else held to ortho or polar from the last point.
  // With Route on, a run ending on a node, a unit, an evaporator or a run goes there square to the drawing,
  // with the one bend it needs (Tab takes the other). Tracking lines up the pointer with the units,
  // evaporators and nodes along the ortho or polar directions, so a bend can be square to where it is going.
  function aim(p) {
    const from = draft && draft.pts && draft.pts.length ? draft.pts[draft.pts.length - 1] : null;
    let s = null;
    if (aids.osnap && !shift) {
      // a unit or an evaporator snaps from anywhere on its symbol
      const r = (state.show.equip === false ? 0 : P.symR(state)) + tol();
      for (const x of [...Object.values(state.units), ...Object.values(state.evaps)]) {
        const n = state.nodes[x.node];
        if (n && Math.abs(n.x - p[0]) <= r && Math.abs(n.y - p[1]) <= r && (!s || Math.hypot(n.x - p[0], n.y - p[1]) < Math.hypot(s.pt[0] - p[0], s.pt[1] - p[1]))) s = { pt: [n.x, n.y], kind: 'node', node: x.node };
      }
      // a riser on it: the stacked end the run goes on from (at the elevation being drawn at, else the newest,
      // the riser's far end), not the equipment at its foot; the riser tool keeps the equipment's own node
      if (s && tool !== 'riser') {
        const stack = Object.keys(state.nodes).filter((id) => { const n = state.nodes[id]; return Math.abs(n.x - s.pt[0]) < 1e-6 && Math.abs(n.y - s.pt[1]) < 1e-6; });
        if (stack.length > 1) {
          const at = draft && draft.z !== undefined ? stack.find((id) => Math.abs((state.nodes[id].z || 0) - draft.z) < 1e-6) : null;
          s.node = at || stack[stack.length - 1];
        }
      }
      if (!s) s = P.snap(state, p, tol(), { from, z: draft ? draft.z : undefined });
    }
    if (s) {
      const out = { pt: s.pt, snap: s };
      if (tool === 'run' && from && aids.route && (s.node || s.run)) {
        const prev = draft.pts.length > 1 ? [from[0] - draft.pts[draft.pts.length - 2][0], from[1] - draft.pts[draft.pts.length - 2][1]] : null;
        out.bend = P.route(from, s.pt, { base: aids.base, prev, flip });
      }
      return out;
    }
    if (aids.osnap && aids.track && !shift && (aids.ortho || aids.polar)) {
      const points = [];
      for (const n of Object.values(state.nodes)) points.push([n.x, n.y]);
      if (draft && draft.pts) points.push(...draft.pts.slice(0, -1));
      const t = P.track(p, tol(), { points, from: aids.ortho || aids.polar ? from : null, base: aids.base, ortho: aids.ortho, inc: aids.inc });
      if (t && (!from || t.cross || t.lines.length)) {
        // with a last point and only one alignment, still hold the pointer to the run's own direction
        if (from && !t.cross) { const q = P.constrain(from, p, { ortho: aids.ortho, polar: aids.polar, inc: aids.inc, base: aids.base }); if (q !== p) return { pt: q, snap: null }; }
        return { pt: t.pt, snap: null, track: t };
      }
    }
    return { pt: P.constrain(from, p, { ortho: aids.ortho, polar: aids.polar, inc: aids.inc, base: aids.base }), snap: null };
  }

  // a selection as a set of nodes and runs, and whether a hit is in the box's selection
  const asSet = (sel) => sel.nodes ? { nodes: sel.nodes.slice(), runs: sel.runs.slice() }
    : { nodes: [sel.node || (sel.unit && state.units[sel.unit].node) || (sel.evap && state.evaps[sel.evap].node)].filter(Boolean), runs: sel.run ? [sel.run] : [] };
  const inSet = (h) => {
    const node = h.node || (h.unit && state.units[h.unit].node) || (h.evap && state.evaps[h.evap].node);
    return node ? selected.nodes.includes(node) : (h.run || h.label) ? selected.runs.includes(h.run || h.label) : false;
  };

  /* Where a dragged node (a unit's, an evaporator's, a tee's) or bend goes: snapped to the other nodes, bends,
     midpoints, intersections and runs, but never to itself, the riser stacked on it or its own runs; else, with
     Snap, Track and Ortho or Polar on, lined up square with the points next to it along its runs (so the runs to it
     stay square) and with the other nodes; else where the pointer is. Snap off or Shift held: where the pointer is. */
  function dragAim(p) {
    if (shift) return { pt: p, snap: null };
    let mine, runs, near;
    if (drag.kind === 'node') {
      const n = state.nodes[drag.id];
      mine = Object.keys(state.nodes).filter((id) => Math.hypot(state.nodes[id].x - n.x, state.nodes[id].y - n.y) < 1e-6);
      runs = Object.keys(state.runs).filter((r) => mine.includes(state.runs[r].a) || mine.includes(state.runs[r].b));
      near = runs.map((r) => { const ps = P.path(state, r, mine.includes(state.runs[r].a) ? state.runs[r].a : state.runs[r].b); return ps[1]; }).filter((q) => q && Math.hypot(q[0] - n.x, q[1] - n.y) > 1e-6);
    } else {
      const r = state.runs[drag.run], ps = P.path(state, drag.run, r.a), i = drag.i + 1;
      mine = []; runs = [drag.run]; near = [ps[i - 1], ps[i + 1]];
    }
    if (aids.osnap) {
      const s = P.snap(state, p, tol(), { skipNodes: mine, skipRuns: runs, modes: { node: true, end: true, mid: true, int: true, near: drag.kind === 'node' } });
      if (s) return { pt: s.pt, snap: s };
    }
    if (aids.osnap && aids.track && (aids.ortho || aids.polar)) {
      const others = Object.keys(state.nodes).filter((id) => !mine.includes(id)).map((id) => [state.nodes[id].x, state.nodes[id].y]);
      // the points next to it first: two of them crossing puts it square to both
      const t = P.track(p, tol(), { points: near, base: aids.base, ortho: aids.ortho, inc: aids.inc }) || P.track(p, tol(), { points: others, base: aids.base, ortho: aids.ortho, inc: aids.inc });
      if (t) return { pt: t.pt, snap: null, track: t };
    }
    return { pt: p, snap: null };
  }

  drawing.addEventListener('pointerdown', (ev) => {
    if (ev.button === 1 || space) { pan = { x: ev.clientX, y: ev.clientY, l: view.scrollLeft, t: view.scrollTop }; drawing.setPointerCapture(ev.pointerId); ev.preventDefault(); return; }
    if (ev.button !== 0) return;
    const p = at(ev);
    if (tool === 'select') {
      const h = hit(ev, p);
      drawing.setPointerCapture(ev.pointerId);
      // on nothing: a selection box; on a member of the box's selection: the whole selection moves
      if (!h) { drag = { kind: 'box', p0: p, p1: p, add: ev.shiftKey }; return; }
      if (selected.nodes && inSet(h)) {
        const node = h.node || (h.unit && state.units[h.unit].node) || (h.evap && state.evaps[h.evap].node);
        const grab = node ? [state.nodes[node].x, state.nodes[node].y] : p;
        drag = { kind: 'set', p0: p, grab, done: [0, 0], before: JSON.stringify(state) };
        return;
      }
      if (h.label) { selected = { run: h.label }; const it = labels.find((x) => x.id === h.label); drag = { kind: 'label', id: h.label, dx: it ? p[0] - it.x : 0, dy: it ? p[1] - it.y : 0, before: JSON.stringify(state) }; }
      else if (h.bend) { selected = { run: h.bend.run }; drag = { kind: 'bend', ...h.bend, before: JSON.stringify(state) }; }
      else {
        selected = h;
        const node = h.node || (h.unit && state.units[h.unit].node) || (h.evap && state.evaps[h.evap].node);
        if (node) drag = { kind: 'node', id: node, before: JSON.stringify(state), moved: false };
      }
      drawing.setPointerCapture(ev.pointerId);
      tab('sel');
      refresh();
      return;
    }
    const a = aim(p);
    click(a, ev);
  });
  drawing.addEventListener('pointermove', (ev) => {
    if (pan) { view.scrollLeft = pan.l - (ev.clientX - pan.x); view.scrollTop = pan.t - (ev.clientY - pan.y); return; }
    const p = at(ev);
    if (drag && drag.kind === 'box') { drag.p1 = p; redraw(); return; }
    if (drag && drag.kind === 'set') {
      // the grabbed point goes where the pointer means: snapped to what is not moving, or held to ortho or polar
      const want = [drag.grab[0] + p[0] - drag.p0[0], drag.grab[1] + p[1] - drag.p0[1]];
      let to = want, s = null;
      if (!shift) {
        const moving = new Set(selected.nodes);
        for (const r of selected.runs) { moving.add(state.runs[r].a); moving.add(state.runs[r].b); }
        const grabNow = [drag.grab[0] + drag.done[0], drag.grab[1] + drag.done[1]];
        s = aids.osnap ? P.snap(state, want, tol(), { skipNodes: [...Object.keys(state.nodes).filter((id) => moving.has(id) || Math.hypot(state.nodes[id].x - grabNow[0], state.nodes[id].y - grabNow[1]) < 1e-6)],
          skipRuns: Object.keys(state.runs).filter((r) => moving.has(state.runs[r].a) || moving.has(state.runs[r].b)), modes: { node: true, end: true, mid: true, int: true } }) : null;
        // ortho holds it square; polar tracking, like the snaps, only with Snap on
        to = s ? s.pt : P.constrain(drag.grab, want, { ortho: aids.ortho, polar: aids.polar && aids.osnap, inc: aids.inc, base: aids.base });
      }
      const d = [to[0] - drag.grab[0], to[1] - drag.grab[1]];
      P.moveSet(state, selected, d[0] - drag.done[0], d[1] - drag.done[1]);
      drag.done = d;
      hover = s ? { pt: s.pt, snap: s } : null;
      net = P.analyze(state); res = P.results(inputs, net);
      labels = show.labels ? P.placeLabels(state, net, res, { prev: lastLabels, effort: 10 }) : [];
      redraw();
      return;
    }
    if (drag) {
      const g = dragAim(p);
      hover = g;
      if (drag.kind === 'node') { P.moveNode(state, drag.id, g.pt); drag.moved = true; }
      else if (drag.kind === 'bend') state.runs[drag.run].pts[drag.i] = g.pt;
      else if (drag.kind === 'label') state.runs[drag.id].lbl = { x: p[0] - drag.dx, y: p[1] - drag.dy };
      net = P.analyze(state); res = P.results(inputs, net);
      labels = show.labels ? P.placeLabels(state, net, res, { prev: lastLabels, effort: 10 }) : [];
      redraw();
      return;
    }
    if (tool === 'select') { hover = null; tip(null); return; }
    lastP = p;
    const a = aim(p);
    hover = a; cursor = a.pt;
    redraw();
    tipFor(ev, a);
  });
  const endDrag = () => {
    if (pan) { pan = null; return; }
    if (!drag) return;
    hover = null;
    if (drag.kind === 'box') {
      const { p0, p1, add } = drag;
      drag = null;
      if (Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) * zoom < 3) { if (!add) selected = {}; refresh(); return; }   // a click on nothing
      const got = P.boxSelect(state, p0[0], p0[1], p1[0], p1[1], p1[0] < p0[0]);
      if (add && (selected.nodes || selected.run || selected.node || selected.unit || selected.evap)) {
        const was = asSet(selected);
        got.nodes = [...new Set([...was.nodes, ...got.nodes])]; got.runs = [...new Set([...was.runs, ...got.runs])];
      }
      selected = got.nodes.length || got.runs.length ? got : {};
      tab('sel');
      refresh();
      return;
    }
    const d = drag; drag = null;
    commit(d.before);
  };
  drawing.addEventListener('pointerup', endDrag);
  drawing.addEventListener('pointercancel', endDrag);
  drawing.addEventListener('dblclick', () => { if (tool === 'run' && draft) finishRun(null); });
  drawing.addEventListener('pointerleave', () => { tip(null); });
  view.addEventListener('wheel', (ev) => {
    if (!ev.ctrlKey && !ev.metaKey) return;
    ev.preventDefault();
    const r = view.getBoundingClientRect();
    setZoom(zoom * Math.exp(-ev.deltaY * 0.0015), ev.clientX - r.left, ev.clientY - r.top);
  }, { passive: false });

  function tip(text, ev) {
    const t = $('#tip');
    if (!text) { t.hidden = true; return; }
    const r = view.getBoundingClientRect();
    t.textContent = text; t.hidden = false;
    t.style.left = `${ev.clientX - r.left + 14}px`; t.style.top = `${ev.clientY - r.top + 14}px`;
  }
  function tipFor(ev, a) {
    const from = draft && draft.pts && draft.pts.length ? draft.pts[draft.pts.length - 1] : draft && draft.first;
    const parts = [];
    if (a.snap) parts.push({ node: 'node', end: 'bend', mid: 'midpoint', int: 'intersection', perp: 'perpendicular', near: 'on run' }[a.snap.kind]);
    if (from) {
      const L = Math.hypot(a.pt[0] - from[0], a.pt[1] - from[1]) * P.ftPerPt(state);
      const ang = (Math.atan2(-(a.pt[1] - from[1]), a.pt[0] - from[0]) * 180 / Math.PI + 360) % 360;
      parts.push(`${ftIn(L)} < ${ang.toFixed(1)}°`);
    }
    $('#status').textContent = `x ${ftIn(a.pt[0] * P.ftPerPt(state))}  y ${ftIn((state.page.h - a.pt[1]) * P.ftPerPt(state))}`;
    tip(parts.join(' · ') || null, ev);
  }

  // ---- tools --------------------------------------------------------------------------------------
  // A point on the drawing as a node: the node snapped to, a new node where a run is split, or a new node.
  function nodeAt(a, z) {
    if (a.snap && a.snap.node && state.nodes[a.snap.node]) return a.snap.node;
    // a node there already: the one at elevation z if there are two (a riser's ends), else any
    const here = Object.keys(state.nodes).filter((id) => Math.hypot(state.nodes[id].x - a.pt[0], state.nodes[id].y - a.pt[1]) < 1e-3);
    if (here.length) return here.find((id) => z !== undefined && Math.abs((state.nodes[id].z || 0) - z) < 1e-6) || here[here.length - 1];
    // a point on a run (snapped to it, typed, or with the aids off): split the run there, as it stands now
    for (const id of P.byAge(state.runs)) {
      if (P.runGeometry(state, id).riser) continue;
      const pts = P.path(state, id, state.runs[id].a);
      for (let i = 1; i < pts.length; i++) { const n = P.nearestOn(pts[i - 1], pts[i], a.pt); if (Math.hypot(n.pt[0] - a.pt[0], n.pt[1] - a.pt[1]) < 1e-3) return P.splitRun(state, id, i - 1, a.pt); }
    }
    return P.addNode(state, a.pt, z || 0);
  }
  const occupied = (node) => [...Object.values(state.units), ...Object.values(state.evaps)].some((x) => x.node === node);

  function click(a) {
    if (tool === 'run') {
      if (!draft) {
        const z = a.snap && a.snap.node ? state.nodes[a.snap.node].z || 0 : 0;
        draft = { pts: [a.pt], start: a, z };
        prompt('Run: next point, or type a length, @dx,dy or @L<angle · Enter or double-click to end');
      } else if (a.snap && (a.snap.node || a.snap.run) && draft.pts.length >= 1 && Math.hypot(a.pt[0] - draft.pts[draft.pts.length - 1][0], a.pt[1] - draft.pts[draft.pts.length - 1][1]) > 1e-6) {
        if (a.bend) draft.pts.push(...a.bend);
        finishRun(a);
      } else { draft.pts.push(a.pt); }
      flip = false;
      redraw();
      return;
    }
    if (tool === 'measure' || tool === 'calibrate') {
      if (!draft) { draft = { pts: [a.pt] }; prompt(tool === 'measure' ? 'Measure: second point' : 'Scale: the second point of a known distance'); return; }
      const p0 = draft.pts[0], dpt = Math.hypot(a.pt[0] - p0[0], a.pt[1] - p0[1]);
      draft = null;
      if (tool === 'measure') { say(`${ftIn(dpt * P.ftPerPt(state))} (${(dpt * P.ftPerPt(state)).toFixed(3)} ft) on the plan`); prompt('Measure: first point'); }
      else {
        if (dpt < 1e-6) { say('The two points are the same', true); return; }
        ask('Their distance (e.g. 24\'-0" or 7.315m)', (t) => {
          const L = P.parseLength(t);
          if (!(L > 0)) { say('Not a length', true); return false; }
          change(() => { state.page.scale = L / (dpt / P.PT); });
          say(`Scale: ${scaleText(state.page.scale)}`);
          setTool('select');
          return true;
        });
      }
      redraw();
      return;
    }
    if (tool === 'riser') {
      dropAsk(askState && askState.dropMsg);
      const before = JSON.stringify(state);
      const node = nodeAt(a);
      redraw();
      ask(`Riser: type its rise and press Enter (+ up, − down; the point is at ${ftIn(state.nodes[node].z || 0)})`, (t) => {
        const dz = P.parseLength(t);
        if (!dz) { say('Type the rise, e.g. 10\' or -12\'6", and press Enter', true); return false; }
        lastRise = t;
        const r = P.addRiser(state, node, dz);
        selected = { node: r.node };
        commit(before);
        say(`A riser of ${ftIn(dz)}: lay the next run from its end`);
        return true;
      }, () => { state = P.normalize(JSON.parse(before)); refresh(); }, lastRise);
      askState.dropMsg = 'No riser was drawn: click its point with the Riser tool, then type its rise and press Enter';
      return;
    }
    if (tool === 'unit' || tool === 'evap') {
      const before = JSON.stringify(state);
      const node = nodeAt(a);
      if (occupied(node)) { state = P.normalize(JSON.parse(before)); say('There is a unit or an evaporator there already', true); return; }
      if (tool === 'unit') selected = { unit: P.placeUnit(state, node) };
      else {
        const i = armed !== null && state.unplaced[armed] ? armed : -1;
        const src = i >= 0 ? state.unplaced.splice(i, 1)[0] : null;
        selected = { evap: P.placeEvap(state, node, src && src.tag, src && src.Q) };
        armed = state.unplaced.length ? Math.min(i < 0 ? 0 : i, state.unplaced.length - 1) : null;
        if (i < 0) armed = null;
      }
      commit(before);
      tab('sel');
    }
  }
  function finishRun(a) {
    if (!draft) return;
    const pts = draft.pts.slice();
    const before = JSON.stringify(state);
    let end = a;
    if (!end) { if (pts.length < 2) { cancel(); return; } end = { pt: pts.pop(), snap: null }; }
    if (Math.hypot(end.pt[0] - pts[0][0], end.pt[1] - pts[0][1]) < 1e-6 && pts.length < 2) { cancel(); return; }
    const z = draft.z;
    const from = nodeAt(draft.start, z);
    const to = nodeAt(end, z);
    if (from === to) { state = P.normalize(JSON.parse(before)); cancel(); return; }
    const id = P.addRun(state, from, to, pts.slice(1));
    selected = { run: id };
    draft = null; cursor = null; hover = null;
    commit(before);
    prompt('Run: first point');
  }
  // Ctrl+Z while a run is being laid takes back its last point
  function unclick() {
    if (!draft || !draft.pts) return false;
    if (draft.pts.length > 1) { draft.pts.pop(); flip = false; redraw(); return true; }
    cancel();
    return true;
  }
  function cancel() { draft = null; cursor = null; hover = null; tip(null); dropAsk(); prompt(PROMPTS[tool]); redraw(); }

  const PROMPTS = { select: 'Select: click a run, node, unit, evaporator or label, or drag a box on nothing; drag to move', run: 'Run: first point', riser: 'Riser: click a node or a run',
    unit: 'Unit: click where it stands', evap: 'Evaporator: click where it stands', measure: 'Measure: first point', calibrate: 'Scale: the first point of a known distance' };
  function setTool(t) {
    const dropped = askState && askState.dropMsg;
    dropAsk();
    tool = t; draft = null; cursor = null; hover = null;
    document.body.dataset.tool = t;
    for (const b of document.querySelectorAll('#tools button')) b.setAttribute('aria-pressed', String(b.dataset.tool === t));
    prompt(PROMPTS[t] || '');
    if (t === 'evap' && armed === null && state.unplaced.length) armed = 0;
    if (t === 'evap' && armed !== null && state.unplaced[armed]) prompt(`Evaporator: click where ${state.unplaced[armed].tag} stands`);
    if (dropped) say(`${dropped} · ${PROMPTS[t] || ''}`, true);
    redraw();
  }

  // ---- the command line -------------------------------------------------------------------------
  const cmdIn = $('#cmdIn');
  let askState = null, lastRise = "10'";
  function prompt(t) { $('#prompt').textContent = t; }
  function say(t, bad) { $('#status').textContent = ''; prompt(t); $('#prompt').classList.toggle('err', !!bad); }
  // Ask for a line of text on the command line: `done(text)` returns true when it took it.
  // `preset` fills it in, selected, so Enter takes it as it is. The line is lit while it waits.
  function ask(q, done, cancelled, preset = '') {
    askState = { done, cancelled }; prompt(q); cmdIn.value = preset; $('#cmd').classList.add('asking');
    // after the click that asked: its pointer would take the focus back to the plan
    const grab = () => { if (askState) { cmdIn.focus(); cmdIn.select(); } };
    grab(); setTimeout(grab, 0); addEventListener('pointerup', () => setTimeout(grab, 0), { once: true });
  }
  // Give up a question still waiting (another tool, another click): undo what it was for, and say so.
  function dropAsk(why) {
    const a = askState; askState = null; $('#cmd').classList.remove('asking');
    if (a && a.cancelled) { a.cancelled(); if (why) say(why, true); }
  }
  cmdIn.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') { dropAsk(); cancel(); cmdIn.blur(); return; }
    if (ev.key !== 'Enter') return;
    const t = cmdIn.value.trim();
    cmdIn.value = '';
    if (askState) { const a = askState; if (a.done(t)) { askState = null; $('#cmd').classList.remove('asking'); } return; }
    if (tool === 'run' && draft) {
      if (!t) { finishRun(null); return; }
      const last = draft.pts[draft.pts.length - 1];
      const dir = cursor ? Math.atan2(cursor[1] - last[1], cursor[0] - last[0]) : null;
      const p = P.typedPoint(state, last, t, dir);
      if (!p) { say('Type a length (12\'6"), @dx,dy or @L<angle', true); return; }
      draft.pts.push(p);
      prompt('Run: next point, or type a length, @dx,dy or @L<angle · Enter to end');
      redraw();
      return;
    }
    if (t) say('Nothing to type here now: pick a tool', true);
  });

  // ---- keys ---------------------------------------------------------------------------------------
  const KEYS = { s: 'select', l: 'run', r: 'riser', u: 'unit', e: 'evap', m: 'measure' };
  document.addEventListener('keydown', (ev) => {
    const typing = ev.target.matches('input, textarea, select');
    if (ev.key === 'F3') { ev.preventDefault(); toggleAid('osnap'); return; }
    if (ev.key === 'F8') { ev.preventDefault(); toggleAid('ortho'); return; }
    if (ev.key === 'F10') { ev.preventDefault(); toggleAid('polar'); return; }
    if (ev.key === 'F11') { ev.preventDefault(); toggleAid('track'); return; }
    if (ev.key === 'F9') { ev.preventDefault(); toggleAid('route'); return; }
    if (ev.key === 'Tab' && tool === 'run' && draft) { ev.preventDefault(); flip = !flip; if (hover && hover.bend !== undefined && cursor) { hover = aim(lastP || cursor); redraw(); } return; }
    // undo and redo work everywhere but in a field with text of its own (it undoes its own typing)
    const ownText = typing && !(ev.target === cmdIn && !cmdIn.value);
    if ((ev.ctrlKey || ev.metaKey) && !ownText) {
      if (ev.key.toLowerCase() === 'z' && !ev.shiftKey) { ev.preventDefault(); if (!unclick()) undo(); return; }
      if (ev.key.toLowerCase() === 'a' && tool === 'select' && !typing) { ev.preventDefault(); selected = { nodes: Object.keys(state.nodes), runs: Object.keys(state.runs) }; tab('sel'); refresh(); return; }
      if (ev.key.toLowerCase() === 'y' || (ev.key.toLowerCase() === 'z' && ev.shiftKey)) { ev.preventDefault(); redo(); return; }
      if (ev.key === '=' || ev.key === '+') { ev.preventDefault(); setZoom(zoom * 1.25); return; }
      if (ev.key === '-') { ev.preventDefault(); setZoom(zoom / 1.25); return; }
    }
    if (typing && ev.target !== cmdIn) return;
    if (ev.key === ' ' && ev.target !== cmdIn) { space = true; document.body.dataset.pan = ''; ev.preventDefault(); return; }
    if (ev.key === 'Escape') {
      dropAsk();
      if (tool === 'select' && !draft && (selected.nodes || Object.keys(selected).length)) { selected = {}; refresh(); return; }
      cancel(); if (tool !== 'select' && !draft) setTool('select'); return;
    }
    if (ev.key === 'Enter' && askState && ev.target !== cmdIn) { ev.preventDefault(); cmdIn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' })); return; }
    if (ev.key === 'Enter' && tool === 'run' && draft && ev.target !== cmdIn) { finishRun(null); return; }
    if ((ev.key === 'Delete' || ev.key === 'Backspace') && ev.target !== cmdIn) { deleteSelected(); ev.preventDefault(); return; }
    if (ev.target === cmdIn) return;
    // typed input goes to the command line while a tool is in hand
    if ((draft || askState) && /^[\d@.\-'"<,+]$/.test(ev.key)) { if (askState && document.activeElement !== cmdIn) cmdIn.value = ''; cmdIn.focus(); return; }
    if (!ev.ctrlKey && !ev.metaKey && !ev.altKey && KEYS[ev.key.toLowerCase()]) setTool(KEYS[ev.key.toLowerCase()]);
  });
  document.addEventListener('keyup', (ev) => { if (ev.key === ' ') { space = false; delete document.body.dataset.pan; } if (ev.key === 'Shift') shift = false; });
  // Shift held: no snap or tracking, the pointer as it is (and ortho or polar still from the last point)
  for (const t of ['pointermove', 'pointerdown']) drawing.addEventListener(t, (ev) => { shift = ev.shiftKey; }, true);
  function toggleAid(k) {
    aids[k] = !aids[k];
    if (k === 'ortho' && aids.ortho) aids.polar = false;
    if (k === 'polar' && aids.polar) aids.ortho = false;
    syncAids();
  }
  function syncAids() { for (const k of ['osnap', 'ortho', 'polar', 'track', 'route']) $('#' + k).setAttribute('aria-pressed', String(aids[k])); }
  function deleteSelected() {
    if (selected.nodes) { const sel = selected; change(() => P.deleteSet(state, sel)); selected = {}; refresh(); return; }
    if (selected.run && state.runs[selected.run]) change(() => P.deleteRun(state, selected.run));
    else if (selected.node && state.nodes[selected.node]) change(() => P.deleteNode(state, selected.node));
    else if (selected.unit) change(() => { const n = state.units[selected.unit].node; delete state.units[selected.unit]; P.prune(state); return n; });
    else if (selected.evap) change(() => { const e = state.evaps[selected.evap]; state.unplaced.push({ tag: e.tag, Q: e.Q }); delete state.evaps[selected.evap]; P.prune(state); });
    selected = {};
    refresh();
  }

  // ---- the side panels ----------------------------------------------------------------------------
  function el(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else if (v === true) e.setAttribute(k, '');
      else if (v !== false && v !== null && v !== undefined) e.setAttribute(k, v);
    }
    for (const k of kids.flat()) if (k !== null && k !== undefined && k !== false) e.append(k instanceof Node ? k : String(k));
    return e;
  }
  let current = 'sel', armed = null;
  function tab(t) {
    current = t;
    for (const b of document.querySelectorAll('#tabs button')) b.setAttribute('aria-pressed', String(b.dataset.tab === t));
    for (const p of ['sel', 'loads', 'set', 'res', 'check']) $('#p-' + p).hidden = p !== t;
    renderSide();
  }
  function renderSide() {
    renderCheck();
    if (current === 'sel') renderSel();
    else if (current === 'loads') renderLoads();
    else if (current === 'set') renderSet();
    else if (current === 'res') renderRes();
  }
  // A field that changes the state when left or Enter is pressed: text, number or a value with its unit.
  const field = (label, value, onset, attrs = {}) => el('label', { class: 'f' }, el('span', null, label),
    el('input', { value: value ?? '', ...attrs, onchange: (ev) => onset(ev.target.value) }));
  const pick = (label, value, options, onset) => el('label', { class: 'f' }, el('span', null, label),
    el('select', { onchange: (ev) => onset(ev.target.value) }, options.map(([v, t]) => el('option', { value: v, selected: String(v) === String(value) }, t))));
  // a setting {v, u} of `kind` (P.UNITS), blank allowed when `blankOk` (null: follow the default)
  function quantity(label, q, kind, onset, blankOk, placeholder) {
    const units = Object.keys(P.UNITS[kind]);
    const inp = el('input', { value: q ? q.v : '', placeholder: placeholder || '' }), sel = el('select', null, units.map((u) => el('option', { value: u, selected: q ? q.u === u : u === units[0] }, P.UNIT_LABEL[u] || u)));
    const set = () => {
      const t = inp.value.trim();
      if (!t && blankOk) { onset(null); return; }
      const v = Number(t);
      if (!isFinite(v) || t === '') { inp.classList.add('err'); return; }
      onset({ v, u: sel.value });
    };
    inp.addEventListener('change', set); sel.addEventListener('change', () => { if (inp.value.trim()) set(); });
    return el('label', { class: 'f stack' }, el('span', null, label), el('div', { class: 'pair' }, inp, sel));
  }
  const sizeNames = () => res.OD.map((od, i) => [i + 1, `${P.sizeText(od)}"`]);

  function renderSel() {
    const p = $('#p-sel');
    p.innerHTML = '';
    if (selected.nodes) {
      const units = Object.values(state.units).filter((u) => selected.nodes.includes(u.node)).length;
      const evaps = Object.values(state.evaps).filter((e) => selected.nodes.includes(e.node)).length;
      const parts = [[selected.runs.length, 'run'], [units, 'unit'], [evaps, 'evaporator']].filter(([n]) => n).map(([n, w]) => `${n} ${w}${n === 1 ? '' : 's'}`);
      p.append(el('h3', null, `Selected: ${parts.join(', ') || `${selected.nodes.length} node${selected.nodes.length === 1 ? '' : 's'}`}`));
      p.append(el('div', { class: 'hint' }, 'Drag any of them to move them together (snapped to what stays put, or held to ortho or polar; Shift for neither). Del deletes them; Esc lets go. Shift + a box adds to the selection.'));
      if (selected.runs.length) {
        p.append(el('label', { class: 'f' }, el('span', null, 'Note over their labels'), el('input', { list: 'notes', placeholder: 'unchanged', onchange: (ev) => change(() => { for (const r of selected.runs) { if (ev.target.value.trim()) state.runs[r].note = ev.target.value.trim(); else delete state.runs[r].note; } }) })),
          el('datalist', { id: 'notes' }, ['Underground PVC'].map((n) => el('option', { value: n }))));
        p.append(el('div', { class: 'row-btns' }, el('button', { onclick: () => change(() => { for (const r of selected.runs) delete state.runs[r].lbl; }) }, 'Unpin their labels'),
          el('button', { onclick: () => change(() => { for (const r of selected.runs) state.runs[r].nolabel = true; }) }, 'Hide their labels'),
          el('button', { onclick: () => change(() => { for (const r of selected.runs) delete state.runs[r].nolabel; }) }, 'Show their labels')));
      }
      p.append(el('div', { class: 'row-btns' }, el('button', { onclick: deleteSelected }, 'Delete them'), el('button', { onclick: () => { selected = {}; refresh(); } }, 'Deselect')));
      return;
    }
    if (selected.run && state.runs[selected.run]) {
      const id = selected.run, r = state.runs[id], w = net.runs[id], g = P.runGeometry(state, id), rr = res.runs[id];
      p.append(el('h3', null, `Run ${w ? w.row + 1 : '(not connected)'}${g.riser ? ' · riser' : ''}`));
      if (w && res.ok) p.append(el('div', { class: 'hint' }, P.labelText(P.label(state, net, res, id))));
      p.append(el('div', { class: 'hint' }, `On the plan ${ftIn(g.plan)}, rise ${ftIn(g.dz)}${w ? `; fittings ${w.n.map((n, i) => (n ? `${n} × ${P.FITTINGS[i]}` : '')).filter(Boolean).join(', ') || 'none'}` : ''}`));
      p.append(field('Length (blank: as drawn)', typeof r.L === 'number' ? r.L : '', (v) => change(() => { const L = P.parseLength(v); if (L > 0) r.L = L; else delete r.L; }), { placeholder: ftIn(P.runGeometry(state, id).plan + Math.abs(g.dz)) }));
      p.append(el('label', { class: 'f' }, el('span', null, 'Note over the label'), el('input', { value: r.note || '', list: 'notes', onchange: (ev) => change(() => { if (ev.target.value.trim()) r.note = ev.target.value.trim(); else delete r.note; }) })),
        el('datalist', { id: 'notes' }, ['Underground PVC'].map((n) => el('option', { value: n }))));
      p.append(el('label', { class: 'c', title: 'Its pipe is drawn and sized as any other; only its label is left off' },
        el('input', { type: 'checkbox', id: 'runNoLabel', checked: !!r.nolabel, onchange: (ev) => change(() => { if (ev.target.checked) r.nolabel = true; else delete r.nolabel; }) }), 'No label (a case\'s own take-off)'));
      const lockSel = (k, label) => pick(label, (r.lock || {})[k] || 0, [[0, 'Sized by the sheet'], ...sizeNames()], (v) => change(() => { r.lock = { ...(r.lock || {}), [k]: +v }; if (!r.lock.l && !r.lock.s) delete r.lock; }));
      p.append(lockSel('l', 'Liquid'), lockSel('s', 'Suction'));
      if (rr && res.ok) {
        const u = res.units;
        p.append(el('table', null, el('tr', null, el('th'), el('th', { class: 'r' }, 'Liquid'), el('th', { class: 'r' }, 'Suction')),
          el('tr', null, el('td', null, 'Size'), el('td', { class: 'r' }, rr.kl ? `${P.sizeText(res.OD[rr.kl - 1])}"` : '–'), el('td', { class: 'r' }, rr.ks ? `${P.sizeText(res.OD[rr.ks - 1])}"` : '–')),
          el('tr', null, el('td', null, `Drop, ${u.dT}`), el('td', { class: 'r' }, P.fmt(rr.dTl)), el('td', { class: 'r' }, P.fmt(rr.dTs))),
          el('tr', null, el('td', null, `Velocity, ${u.v}`), el('td', { class: 'r' }, P.fmt(rr.vl)), el('td', { class: 'r' }, P.fmt(rr.vs)))));
        for (const t of P.flagText(rr.fl, 'l')) p.append(el('div', { class: 'hint err' }, `Liquid: ${t}`));
        for (const t of P.flagText(rr.fs, 's')) p.append(el('div', { class: 'hint err' }, `Suction: ${t}`));
      }
      const row = el('div', { class: 'row-btns' });
      if (r.lbl) row.append(el('button', { onclick: () => change(() => { delete r.lbl; }) }, 'Unpin label'));
      row.append(el('button', { onclick: deleteSelected }, 'Delete run'));
      p.append(row);
      return;
    }
    if (selected.node && state.nodes[selected.node]) {
      const n = state.nodes[selected.node];
      p.append(el('h3', null, 'Node'));
      p.append(field('Elevation, ft', ftIn(n.z || 0), (v) => change(() => { const z = P.parseLength(v); if (z !== null) n.z = z; })));
      const row = el('div', { class: 'row-btns' });
      row.append(el('button', { onclick: () => change(() => { const r = P.mergeAt(state, selected.node); if (r) selected = { run: r }; else say('Only a node between two level runs, with nothing on it, joins them', true); }) }, 'Join the two runs here'));
      row.append(el('button', { onclick: deleteSelected }, 'Delete node and its runs'));
      p.append(row);
      return;
    }
    if (selected.unit && state.units[selected.unit]) {
      const id = selected.unit, u = state.units[id];
      p.append(el('h3', null, 'Unit'));
      p.append(field('Name', u.name, (v) => change(() => { u.name = v.trim() || u.name; })));
      p.append(el('div', { class: 'sub' }, 'Its own settings (blank: the drawing\'s)'));
      for (const [key, label, kind] of P.SETTINGS) {
        const dflt = P.setting({ ...state, units: { x: { o: {} } } }, 'x', key);
        p.append(quantity(label, (u.o || {})[key] || null, kind, (q) => change(() => { u.o = u.o || {}; if (q) u.o[key] = q; else delete u.o[key]; }), true, dflt ? `${dflt.v} ${P.UNIT_LABEL[dflt.u] || dflt.u}` : ''));
      }
      p.append(el('div', { class: 'row-btns' }, el('button', { onclick: deleteSelected }, 'Delete unit')));
      return;
    }
    if (selected.evap && state.evaps[selected.evap]) {
      const id = selected.evap, e = state.evaps[id], r = res.evaps[id];
      p.append(el('h3', null, 'Evaporator'));
      p.append(field('Tag', e.tag, (v) => change(() => { e.tag = v.trim() || e.tag; })));
      p.append(el('label', { class: 'f stack' }, el('span', null, 'Load'), el('div', { class: 'pair' },
        el('input', { value: e.Q ? e.Q.v : '', onchange: (ev) => change(() => { const v = Number(ev.target.value); if (isFinite(v)) e.Q = { v, u: (e.Q && e.Q.u) || 'BTU/h' }; }) }),
        el('select', { onchange: (ev) => change(() => { e.Q = { v: e.Q ? e.Q.v : 0, u: ev.target.value }; }) }, Object.keys(P.LOADS).map((u) => el('option', { value: u, selected: e.Q && e.Q.u === u }, u))))));
      if (r && res.ok) {
        p.append(el('table', null, el('tr', null, el('td', null, `Mass flow, ${res.units.m}`), el('td', { class: 'r' }, P.fmt(r.m))),
          el('tr', null, el('td', null, 'Liquid path ΔT'), el('td', { class: 'r' }, P.fmt(r.pl))),
          el('tr', { class: r.os ? 'bad' : '' }, el('td', null, 'Suction path ΔT'), el('td', { class: 'r' }, P.fmt(r.ps))),
          el('tr', { class: r.flash ? 'bad' : '' }, el('td', null, 'Liquid loss with lift'), el('td', { class: 'r' }, P.fmt(r.liq)))));
        if (r.flash) p.append(el('div', { class: 'hint err' }, 'The liquid reaching it has lost its subcooling: it flashes before the valve'));
      }
      p.append(el('div', { class: 'row-btns' }, el('button', { onclick: deleteSelected }, 'Remove from the drawing')));
      return;
    }
    p.append(el('div', { class: 'hint' }, 'Nothing selected. Lay runs with the Run tool (L) from a unit to the evaporators; risers with R. Click anything with Select (S) to edit it.'));
    p.append(el('div', { class: 'sub' }, 'Keys'));
    p.append(el('div', { class: 'hint' }, 'Drag on nothing for a box (left to right: what is inside; right to left: what it touches) · Ctrl+A all · F3 snap · F8 ortho · F10 polar · F11 track · F9 route · Tab flip the bend · Shift no snap · Enter end a run · Esc cancel · Del delete · Ctrl+Z undo · Space+drag or middle button pan · Ctrl+wheel zoom'));
    if (!Object.keys(state.runs).length) p.append(el('div', { class: 'row-btns' }, el('button', { id: 'example', onclick: () => { const before = JSON.stringify(state); const ex = P.example(); state = P.normalize({ ...ex, page: { ...ex.page, ...state.page } }); commit(before); fit(); } }, 'Start from an example')));
  }

  function renderLoads() {
    const p = $('#p-loads');
    p.innerHTML = '';
    p.append(el('h3', null, 'Paste a load schedule'));
    const ta = el('textarea', { id: 'paste', placeholder: 'Paste from a spreadsheet: a tag column and a load column (and a unit column), with or without headers' });
    const note = el('div', { class: 'hint' });
    ta.addEventListener('paste', (ev) => {
      const text = (ev.clipboardData || window.clipboardData).getData('text');
      ev.preventDefault();
      const r = P.parseLoads(text);
      if (r.error) { note.className = 'hint err'; note.textContent = r.error; return; }
      const m = change(() => P.mergeLoads(state, r.rows));
      note.className = 'hint';
      note.textContent = `${r.rows.length} loads read: ${m.updated} updated, ${m.added} new to place${m.missing.length ? `; not in the paste: ${m.missing.join(', ')}` : ''}${r.errors.length ? `. Skipped: ${r.errors.join('; ')}` : ''}`;
      renderLoads();
      $('#p-loads .hint').replaceWith(note);
    });
    p.append(ta, note);
    if (state.unplaced.length) {
      p.append(el('h3', null, `To place (${state.unplaced.length})`), el('div', { class: 'hint' }, 'Pick one, then click where it stands with the Evaporator tool (E).'));
      const t = el('table', null, el('tr', null, el('th', null, 'Tag'), el('th', { class: 'r' }, 'Load'), el('th')));
      state.unplaced.forEach((u, i) => t.append(el('tr', { class: `pick${armed === i ? ' sel' : ''}`, onclick: () => { armed = i; setTool('evap'); renderLoads(); } },
        el('td', null, u.tag), el('td', { class: 'r' }, P.fmtLoad(u.Q)), el('td', null, el('button', { onclick: (ev) => { ev.stopPropagation(); change(() => state.unplaced.splice(i, 1)); renderLoads(); } }, '×')))));
      p.append(t);
    }
    p.append(el('h3', null, 'On the drawing'));
    const t = el('table', null, el('tr', null, el('th', null, 'Tag'), el('th', { class: 'r' }, 'Load'), el('th', null, 'Unit'), el('th', null, 'Circuit')));
    for (const id of P.byAge(state.evaps)) {
      const e = state.evaps[id], ci = net.owner[e.node];
      t.append(el('tr', { class: `pick${selected.evap === id ? ' sel' : ''}`, onclick: () => { selected = { evap: id }; tab('sel'); refresh(); } },
        el('td', null, e.tag),
        el('td', null, el('input', { value: e.Q ? e.Q.v : '', onclick: (ev) => ev.stopPropagation(), onchange: (ev) => change(() => { const v = Number(ev.target.value); if (isFinite(v)) e.Q = { v, u: (e.Q && e.Q.u) || 'BTU/h' }; }) })),
        el('td', null, el('select', { onclick: (ev) => ev.stopPropagation(), onchange: (ev) => change(() => { e.Q = { v: e.Q ? e.Q.v : 0, u: ev.target.value }; }) }, Object.keys(P.LOADS).map((u) => el('option', { value: u, selected: e.Q && e.Q.u === u }, u)))),
        el('td', null, ci === undefined ? '–' : P.unitName(state, net.units[ci]))));
    }
    p.append(t);
  }

  function renderSet() {
    const p = $('#p-set');
    p.innerHTML = '';
    const names = res.refrigerants || ['R448A', 'R454C'];
    p.append(el('h3', null, 'Refrigerant'));
    p.append(pick('Refrigerant', state.fluid, names.map((n, i) => [i + 1, n]), (v) => change(() => { state.fluid = +v; })));
    const bases = Object.entries(P.BASES);
    p.append(pick('SST basis', state.basis.sst, bases, (v) => change(() => { state.basis.sst = +v; })));
    p.append(pick('SCT basis', state.basis.sct, bases, (v) => change(() => { state.basis.sct = +v; })));
    if (res.basisErr && res.basisErr > 0.05) p.append(el('div', { class: 'hint err' }, `The mid-point basis is off by ${P.fmt(res.basisErr)} °F`));
    p.append(el('h3', null, 'Every unit, unless it has its own'));
    for (const [key, label, kind] of P.SETTINGS) {
      const riser = key === 'vlr' || key === 'vsr';
      p.append(quantity(label, state.d[key], kind, (q) => change(() => { state.d[key] = q; }), riser, riser ? 'blank: as level runs' : ''));
    }
    p.append(el('div', { class: 'hint' }, 'The liquid line is as small as its maximum velocity allows (the least charge); its losses and lift are checked against the subcooling. The suction budget is the most saturation temperature the suction may lose from its unit to any evaporator. A minimum velocity of 0 is none.'));
    p.append(el('h3', null, 'Labels and overlay'));
    p.append(el('label', { class: 'f' }, el('span', null, 'Colour'), el('input', { type: 'color', value: state.style.color, onchange: (ev) => change(() => { state.style.color = ev.target.value; }) })));
    p.append(field('Text height, pt', state.style.text, (v) => change(() => { const x = Number(v); if (x > 0) state.style.text = x; })));
    p.append(field('Unit and evaporator symbols, pt across', +(2 * P.symR(state)).toFixed(2), (v) => change(() => { const x = Number(v); if (x > 0) state.style.sym = x / 2; })));
    p.append(field('Line weight, pt', state.style.lw, (v) => change(() => { const x = Number(v); if (x > 0) state.style.lw = x; })));
    p.append(pick('Fractions', state.style.frac, [['stack', 'Stacked'], ['inline', 'Inline (1-1/8)']], (v) => change(() => { state.style.frac = v; })));
    p.append(el('label', { class: 'c' }, el('input', { type: 'checkbox', checked: !!state.style.symbols, onchange: (ev) => change(() => { state.style.symbols = ev.target.checked; }) }), 'Units and evaporators on the overlay'));
    p.append(el('h3', null, 'Page'));
    p.append(el('div', { class: 'hint' }, state.page.name ? 'The page is the reference\'s.' : 'Without a reference, the page is the size given here.'));
    if (!state.page.name) {
      p.append(field('Width, in', +(state.page.w / 72).toFixed(3), (v) => change(() => { const x = Number(v); if (x > 0) state.page.w = x * 72; })));
      p.append(field('Height, in', +(state.page.h / 72).toFixed(3), (v) => change(() => { const x = Number(v); if (x > 0) state.page.h = x * 72; })));
    }
  }

  function renderRes() {
    const p = $('#p-res');
    p.innerHTML = '';
    if (!res.ok) { p.append(el('div', { class: 'hint' }, net.errors.length ? 'Fix the drawing (Check) for the sheet to size it.' : 'Waiting on the sheet…')); return; }
    const u = res.units;
    p.append(el('h3', null, 'Runs'));
    const t = el('table', null, el('tr', null, el('th', null, '#'), el('th', { class: 'r' }, 'ft'), el('th', { class: 'r' }, 'Liq.'), el('th', { class: 'r' }, 'Suc.'),
      el('th', { class: 'r' }, `ΔT liq.`), el('th', { class: 'r' }, `ΔT suc.`), el('th', { class: 'r' }, `v liq.`), el('th', { class: 'r' }, `v suc.`)));
    for (const id of net.order) {
      const w = net.runs[id], rr = res.runs[id];
      t.append(el('tr', { class: `pick${selected.run === id ? ' sel' : ''}${rr.fl || rr.fs ? ' bad' : ''}`, onclick: () => { selected = { run: id }; tab('sel'); refresh(); } },
        el('td', { title: state.runs[id].nolabel ? 'No label on the drawing' : null }, `${w.row + 1}${w.riser ? ' ↕' : ''}${state.runs[id].nolabel ? ' ◌' : ''}`), el('td', { class: 'r' }, String(P.feet(w.L))),
        el('td', { class: 'r' }, rr.kl ? P.sizeText(res.OD[rr.kl - 1]) : '–'), el('td', { class: 'r' }, rr.ks ? P.sizeText(res.OD[rr.ks - 1]) : '–'),
        el('td', { class: 'r' }, P.fmt(rr.dTl)), el('td', { class: 'r' }, P.fmt(rr.dTs)), el('td', { class: 'r' }, P.fmt(rr.vl)), el('td', { class: 'r' }, P.fmt(rr.vs))));
    }
    p.append(t, el('div', { class: 'hint' }, `ΔT in ${u.dT}, velocity in ${u.v}; sizes are outside diameters, inches; ◌ no label on the drawing.`));
    p.append(el('h3', null, 'Evaporators'));
    const t2 = el('table', null, el('tr', null, el('th', null, 'Tag'), el('th', { class: 'r' }, 'ṁ'), el('th', { class: 'r' }, 'ΔT liq.'), el('th', { class: 'r' }, 'ΔT suc.'), el('th', { class: 'r' }, '+ lift')));
    for (const id of net.evaps) {
      const r = res.evaps[id];
      t2.append(el('tr', { class: `pick${r.os || r.flash ? ' bad' : ''}`, onclick: () => { selected = { evap: id }; tab('sel'); refresh(); } },
        el('td', null, P.evapName(state, id)), el('td', { class: 'r' }, P.fmt(r.m)), el('td', { class: 'r' }, P.fmt(r.pl)), el('td', { class: 'r' }, P.fmt(r.ps)), el('td', { class: 'r' }, P.fmt(r.liq))));
    }
    p.append(t2, el('div', { class: 'hint' }, `ṁ in ${u.m}. ΔT: the saturation temperature lost from the unit to the evaporator, in ${u.dT}; + lift: the liquid's, with the head of its risers, against its subcooling.`));
  }

  function renderCheck() {
    const items = [];
    for (const e of net.errors) items.push({ e: true, ...e });
    for (const w of net.warnings) items.push({ e: false, ...w });
    if (res.ok) {
      for (const id of net.order) {
        const rr = res.runs[id], n = net.runs[id].row + 1;
        for (const [b, t] of P.FLAGS.filter(([b]) => rr.fl & b).map(([b]) => [b, P.flagText(b, 'l')[0]])) items.push({ e: !!(b & P.ERRORS), ref: { run: id }, msg: `Run ${n}, liquid: ${t}` });
        for (const [b, t] of P.FLAGS.filter(([b]) => rr.fs & b).map(([b]) => [b, P.flagText(b, 's')[0]])) items.push({ e: !!(b & P.ERRORS), ref: { run: id }, msg: `Run ${n}, suction: ${t}` });
      }
      for (const id of net.evaps) {
        const r = res.evaps[id], n = P.evapName(state, id);
        if (r.os) items.push({ e: true, ref: { evap: id }, msg: `${n}: the suction line loses more than its budget` });
        if (r.flash) items.push({ e: true, ref: { evap: id }, msg: `${n}: the liquid flashes before the valve (its losses and lift take its subcooling)` });
      }
    }
    for (const o of overridden) items.push({ e: true, ref: null, msg: `Line ${o.line} of the sheet defines ${o.name} again, so the drawing's ${o.name} does not reach the lines below it` });
    const p = $('#p-check');
    const nb = $('#nCheck');
    const bad = items.filter((i) => i.e).length + (drift && ((drift.missing || []).length + (drift.changed || []).length) ? 1 : 0);
    nb.hidden = !bad; nb.textContent = bad;
    if (current !== 'check') return;
    p.innerHTML = '';
    if (!items.length) p.append(el('div', { class: 'hint' }, 'Nothing to check.'));
    const ul = el('ul', { class: 'checks' });
    for (const it of items) ul.append(el('li', { class: it.e ? 'e' : '', onclick: () => { if (it.ref) { selected = { ...it.ref }; tab('sel'); refresh(); } } }, it.msg));
    p.append(ul);
    if (drift && ((drift.missing || []).length || (drift.changed || []).length)) {
      p.append(el('h3', null, 'The sheet'));
      if ((drift.missing || []).length) p.append(el('div', { class: 'hint err' }, `Missing from the plugin's sheet: ${drift.missing.join(', ')}`));
      if ((drift.changed || []).length) p.append(el('div', { class: 'hint err' }, `Changed from the plugin's sheet: ${drift.changed.join(', ')}`));
      p.append(el('div', { class: 'row-btns' }, el('button', { onclick: () => post({ type: 'lens:open-template' }) }, 'Open the original sheet')));
    }
  }

  function banners() {
    const b = $('#banners');
    b.innerHTML = '';
    if (net.errors.length) b.append(el('div', { class: 'b-warn' }, `${net.errors[0].msg}${net.errors.length > 1 ? ` (and ${net.errors.length - 1} more under Check)` : ''}: the sheet keeps its last good drawing until it is fixed`));
    else if (Object.keys(state.runs).length && net.evaps.length && (!res.ok || res.stale)) b.append(el('div', { class: 'b-wait' }, 'Waiting on the sheet…'));
  }

  // ---- export ----------------------------------------------------------------------------------------
  function exportOverlay(save) {
    if (!net.order.length) { say('Nothing to export: lay some runs first', true); return; }
    if (!res.ok) say('The sheet has not sized the runs yet: their labels show ?', true);
    const o = P.overlay(state, net, res, { labels: P.placeLabels(state, net, res, { prev: lastLabels, effort: 400 }) });
    const title = (state.page.name || 'Refrigerant piping').replace(/\.[a-z]+$/i, '').replace(/[^\w .,-]+/g, '_') + ' - piping overlay';
    post({ type: 'lens:print', svg: o.svg, title, page: { w: o.w / 72 * 25.4, h: o.h / 72 * 25.4 }, save });
  }

  // ---- wiring -------------------------------------------------------------------------------------
  for (const b of document.querySelectorAll('#tools button')) b.addEventListener('click', () => setTool(b.dataset.tool));
  for (const b of document.querySelectorAll('#tabs button')) b.addEventListener('click', () => tab(b.dataset.tab));
  for (const k of ['osnap', 'ortho', 'polar', 'track', 'route']) $('#' + k).addEventListener('click', () => toggleAid(k));
  // fit the page once the dialog has its size (it has none while the frame loads hidden)
  new ResizeObserver(() => { if (!fitted) fit(); }).observe(view);
  $('#polarInc').addEventListener('change', (ev) => { aids.inc = +ev.target.value; });
  $('#baseAngle').addEventListener('change', (ev) => { const a = Number(ev.target.value); aids.base = isFinite(a) ? a : 0; });
  $('#zoomIn').addEventListener('click', () => setZoom(zoom * 1.25));
  $('#zoomOut').addEventListener('click', () => setZoom(zoom / 1.25));
  $('#zoomFit').addEventListener('click', fit);
  $('#showLabels').addEventListener('change', (ev) => { show.labels = ev.target.checked; refresh(); });
  $('#showEquip').addEventListener('change', (ev) => change(() => { state.show.equip = ev.target.checked; }));
  $('#showIds').addEventListener('change', (ev) => change(() => { state.show.ids = ev.target.checked; }));
  $('#showFlags').addEventListener('change', (ev) => change(() => { state.show.flags = ev.target.checked; }));
  $('#refPick').addEventListener('click', () => $('#refFile').click());
  $('#refFile').addEventListener('change', (ev) => { if (ev.target.files[0]) importRef(ev.target.files[0]); ev.target.value = ''; });
  $('#refPage').addEventListener('change', (ev) => { if (pdfDoc) renderPdfPage(+ev.target.value, state.page.name.replace(/, page \d+$/, '')); });
  $('#refOpacity').addEventListener('input', showRef);
  $('#scale').addEventListener('change', (ev) => { const s = parseScale(ev.target.value); if (s) { change(() => { state.page.scale = s; }); say(`Scale: ${scaleText(s)}`); } else say('A scale reads 1/8" = 1\'-0", 1:96, or ft per inch', true); });
  $('#calibrate').addEventListener('click', () => setTool('calibrate'));
  $('#saveSvg').addEventListener('click', () => exportOverlay(true));
  $('#printPdf').addEventListener('click', () => exportOverlay(false));
  view.addEventListener('dragover', (ev) => { ev.preventDefault(); $('#drop').hidden = false; });
  view.addEventListener('dragleave', () => { $('#drop').hidden = true; });
  view.addEventListener('drop', (ev) => { ev.preventDefault(); $('#drop').hidden = true; const f = ev.dataTransfer.files[0]; if (f) importRef(f); });
  window.addEventListener('resize', () => redraw());

  syncAids();
  setTool('select');
  refresh();
  fit();
  post({ type: 'lens:ready' });
})();
