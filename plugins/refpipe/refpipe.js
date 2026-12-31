/* Refrigerant piping: the model behind the refpipe plugin. Pure functions; runs under Node
 * (tests/test_refpipe.js) and in the plugin's page (app.js).
 *
 * A drawing is a set of nodes joined by runs, laid over a page (the reference drawing, a PDF or SVG plan).
 * Coordinates are page points (1/72 in) with y down, so the overlay registers on the page it was traced on;
 * the drawing scale (ft of building per inch of paper) turns them into feet. Elevations are feet.
 *
 *   node        {x, y, z}: a point; z its elevation in ft
 *   run         {a, b, pts, note?, L?, lock?, lbl?}: the route from node a to node b, through the points
 *               pts ([[x, y], ...], its bends), carrying one liquid and one suction line. A run whose two
 *               nodes share x and y (and differ in z) is a riser. note: a line of text over its label
 *               (Underground PVC); L: a length in ft typed for it, in place of the drawing's; lock: {l, s},
 *               a size held for the liquid or suction line, by its number in the sheet's tube table;
 *               lbl: {x, y}, where its label was dragged to (pinned)
 *   unit        {name, node, o}: a distributed compressor unit at a node, the source of its circuit; o its
 *               settings where they differ from the drawing's (SETTINGS)
 *   evaporator  {tag, node, Q}: a case or coil at a node, with its load Q {v, u} (u one of LOADS)
 *
 * The state the plugin keeps in its block's `#@ state` line:
 *
 *   {v: 1, fluid, basis: {sst, sct}, d: {SST, SCT, SC, SH, vlx, dTs, vl, vs, vlr, vsr}, page, style, show,
 *    nodes, runs, units, evaps, unplaced, seq}
 *   fluid: the refrigerant, by its number in the sheet (`!pluginvar refrigerants: ...` names them)
 *   basis: the saturation basis of the SST and the SCT: 1 dew, 2 mid-point, 3 bubble
 *   d: the drawing's settings, each {v, u}, that every unit takes unless it has its own (vlr, vsr may be
 *      null: the riser minimum is then the level one)
 *   page: {w, h, scale, name, key, kind}: the page in points, the drawing scale (ft per inch of paper), and
 *      the reference drawing shown under it: its file's name, the key its picture is kept under in this
 *      browser (lens:keep), and "pdf" or "svg"
 *   unplaced: loads pasted in whose evaporators are not on the drawing yet, [{tag, Q}]
 *
 * `analyze(state)` walks each unit's tree. The refrigerant splits only at tees, so a unit's piping is a set of
 * runs, each from one node to the next; a run is oriented away from its unit (the way the liquid flows), and
 * the runs are numbered as the sheet's vectors are: in the order a walk from each unit, unit by unit, meets
 * them. Evaporators are numbered in the order the walk reaches them.
 *
 *   A       the upstream matrix: one row per run, one column per evaporator, 1 where the run carries that
 *           evaporator's refrigerant
 *   L       each run's length: along the plan, plus its rise (or the length typed for it), ft
 *   Lcrit   the length of the longest unit-to-evaporator path through the run
 *   dz      the run's rise toward its unit (the way the suction flows), ft
 *   n       each run's fittings, by kind (FITTINGS): the elbows at its bends, and the fitting where it
 *           starts: an elbow where it turns from the run before it, or a tee (the run through, or a branch)
 *
 * `outputs(state, net)` gives the sheet's lines, `draw(...)` the picture, and `overlay(...)` the page that
 * goes back on the plans: the runs, the riser marks, and a label on a leader for every run, in the
 * drafters' form: `ft:10' (½"- ⅞")`, liquid first, the length rounded up to the next foot.
 */
(function (root) {
  'use strict';
  const Paste = typeof module !== 'undefined' && module.exports ? require('./paste.js') : root.Paste;

  const PT = 72;   // points per inch of paper
  // The kinds of fitting counted, in the order of N_fit!'s columns and of the rows of the sheet's Le_t.
  const FITTINGS = ['90° elbow', '45° elbow', 'tee, run', 'tee, branch'];
  const E90 = 0, E45 = 1, RUN = 2, BRANCH = 3;
  const BASES = { 1: 'dew point', 2: 'mid-point', 3: 'bubble point' };
  // ACR tube by outside diameter, inches: the sheet's own table (OD_t) when it has sent it, else these
  // (the same, from the CDA Copper Tube Handbook, Table 13.2.5).
  const ACR = [0.25, 0.375, 0.5, 0.625, 0.75, 0.875, 1.125, 1.375, 1.625, 2.125, 2.625, 3.125, 3.625, 4.125];

  // The settings each unit takes, from the drawing's unless it has its own: [key, label, kind, sheet name].
  const SETTINGS = [
    ['SST', 'SST', 'T', 'SST!'], ['SCT', 'SCT', 'T', 'SCT!'], ['SC', 'Subcooling', 'dT', 'SC!'], ['SH', 'Superheat', 'dT', 'SH!'],
    ['vlx', 'Liquid max. velocity', 'v', 'v_lmax!'], ['dTs', 'Suction budget, ΔT', 'dT', 'ΔT_s!'],
    ['vl', 'Liquid min. velocity', 'v', 'v_l!'], ['vs', 'Suction min. velocity', 'v', 'v_s!'],
    ['vlr', 'Liquid riser min. velocity', 'v', 'v_lr!'], ['vsr', 'Suction riser min. velocity', 'v', 'v_sr!'],
  ];
  // Units each kind may be given in, as shown, with how to turn one into the unit the sheet is written in.
  const UNITS = {
    T: { degF: (v) => v, degC: (v) => v * 9 / 5 + 32 },
    dT: { delta_degF: (v) => v, K: (v) => v * 9 / 5 },
    v: { 'ft/min': (v) => v, 'm/s': (v) => v / 0.00508 },
  };
  const UNIT_LABEL = { degF: '°F', degC: '°C', delta_degF: '°F', K: 'K', 'ft/min': 'ft/min', 'm/s': 'm/s' };
  // Loads: as shown, and in BTU/h.
  const LOADS = { 'BTU/h': 1, MBH: 1000, W: 3.412142, kW: 3412.142, TR: 12000 };

  function blank() {
    return {
      v: 1, fluid: 1, basis: { sst: 1, sct: 1 },
      d: {
        SST: { v: 20, u: 'degF' }, SCT: { v: 95, u: 'degF' }, SC: { v: 5, u: 'delta_degF' }, SH: { v: 10, u: 'delta_degF' },
        vlx: { v: 300, u: 'ft/min' }, dTs: { v: 2, u: 'delta_degF' },
        vl: { v: 0, u: 'ft/min' }, vs: { v: 500, u: 'ft/min' }, vlr: null, vsr: { v: 1000, u: 'ft/min' },
      },
      page: { w: 36 * PT, h: 24 * PT, scale: 8, name: null, key: null, kind: null },
      style: { color: '#d40000', text: 6, sym: 6, lw: 1.2, frac: 'stack', symbols: false },
      show: { sizes: true, flags: true, ids: false, equip: true },
      nodes: {}, runs: {}, units: {}, evaps: {}, unplaced: [], seq: 1,
    };
  }

  // A state from the sheet, filled out with what an older or partial one lacks.
  function normalize(s) {
    const b = blank();
    if (!s || typeof s !== 'object') return b;
    const out = { ...b, ...s };
    out.d = { ...b.d, ...(s.d || {}) };
    out.basis = { ...b.basis, ...(s.basis || {}) };
    out.page = { ...b.page, ...(s.page || {}) };
    out.style = { ...b.style, ...(s.style || {}) };
    out.show = { ...b.show, ...(s.show || {}) };
    for (const k of ['nodes', 'runs', 'units', 'evaps']) out[k] = s[k] && typeof s[k] === 'object' ? s[k] : {};
    out.unplaced = Array.isArray(s.unplaced) ? s.unplaced : [];
    delete out.by;   // the version LENS stamps on the state it saves, not part of the drawing
    for (const r of Object.values(out.runs)) {
      if (!Array.isArray(r.pts)) r.pts = [];
      if (r.hide) { r.nolabel = true; delete r.hide; }   // its name before it hid only the label
    }
    let top = 0;
    for (const k of ['nodes', 'runs', 'units', 'evaps']) for (const id of Object.keys(out[k])) top = Math.max(top, +(id.match(/\d+$/) || [0])[0]);
    out.seq = Math.max(out.seq || 1, top + 1);
    return out;
  }

  const fresh = (state, p) => `${p}${state.seq++}`;
  // Ids in the order they were made (their numbers), so walks and numbering are stable.
  const byAge = (obj) => Object.keys(obj).sort((a, b) => +(a.match(/\d+$/) || [0])[0] - +(b.match(/\d+$/) || [0])[0]);

  // ---- geometry ----------------------------------------------------------------------------------
  const dist = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);
  const ftPerPt = (state) => state.page.scale / PT;
  // half the width of a unit's or an evaporator's symbol, in points (style.sym; the text height before it)
  const symR = (state) => (state.style.sym > 0 ? +state.style.sym : state.style.text);
  const xy = (n) => [n.x, n.y];

  // The points of a run from node `from` to its other end: [[x, y], ...].
  function path(state, id, from) {
    const r = state.runs[id], a = state.nodes[r.a], b = state.nodes[r.b];
    const pts = [xy(a), ...r.pts, xy(b)];
    return from === r.b ? pts.reverse() : pts;
  }
  function planLength(pts) { let s = 0; for (let i = 1; i < pts.length; i++) s += dist(pts[i - 1], pts[i]); return s; }
  // A run's length in ft along the plan, its rise from a to b, and whether it is a riser.
  function runGeometry(state, id) {
    const r = state.runs[id], a = state.nodes[r.a], b = state.nodes[r.b];
    const plan = planLength(path(state, id, r.a)) * ftPerPt(state), dz = (b.z || 0) - (a.z || 0);
    return { plan, dz, riser: plan < 0.05 && Math.abs(dz) > 1e-6 };
  }
  function runLength(state, id) {
    const r = state.runs[id];
    if (typeof r.L === 'number' && r.L > 0) return r.L;
    const g = runGeometry(state, id);
    return g.plan + Math.abs(g.dz);
  }

  // Unit direction vectors in 3D (x, y on the page, z up), for the angles between pipes.
  const unit3 = (v) => { const n = Math.hypot(v[0], v[1], v[2]); return n > 1e-12 ? v.map((c) => c / n) : [0, 0, 0]; };
  const angle = (u, v) => Math.acos(Math.max(-1, Math.min(1, u[0] * v[0] + u[1] * v[1] + u[2] * v[2]))) * 180 / Math.PI;
  // The direction a run leaves its node `from` in, and arrives at its other end in.
  function ends(state, id, from) {
    const r = state.runs[id], to = from === r.a ? r.b : r.a, g = runGeometry(state, id);
    if (g.riser) { const up = (state.nodes[to].z || 0) > (state.nodes[from].z || 0) ? 1 : -1; return { start: [0, 0, up], end: [0, 0, up] }; }
    const pts = path(state, id, from).filter((p, i, all) => i === 0 || dist(all[i - 1], p) > 1e-9);
    if (pts.length < 2) return { start: [0, 0, 0], end: [0, 0, 0] };
    const seg = (p, q) => unit3([q[0] - p[0], q[1] - p[1], 0]);
    return { start: seg(pts[0], pts[1]), end: seg(pts[pts.length - 2], pts[pts.length - 1]), pts };
  }
  // The fittings a turn of `deg` degrees takes: none below 22.5°, a 45 below 67.5°, a 90 up to 135°, two 90s past it.
  function elbows(deg, n) {
    if (deg < 22.5) return;
    if (deg < 67.5) n[E45] += 1;
    else if (deg <= 135) n[E90] += 1;
    else n[E90] += 2;
  }

  // ---- the walk ----------------------------------------------------------------------------------
  function analyze(state) {
    const errors = [], warnings = [];
    const fail = (ref, msg) => errors.push({ ref, msg }), warn = (ref, msg) => warnings.push({ ref, msg });
    const adj = {};
    for (const id of byAge(state.nodes)) adj[id] = [];
    for (const id of byAge(state.runs)) {
      const r = state.runs[id];
      if (!state.nodes[r.a] || !state.nodes[r.b] || r.a === r.b) { fail({ run: id }, 'A run must join two different nodes'); continue; }
      adj[r.a].push(id); adj[r.b].push(id);
    }
    const unitAt = {}, evapAt = {};
    for (const u of byAge(state.units)) {
      const n = state.units[u].node;
      if (!state.nodes[n]) { fail({ unit: u }, `${unitName(state, u)} is not on the drawing`); continue; }
      if (unitAt[n]) fail({ unit: u }, 'Two units at one point');
      unitAt[n] = u;
    }
    for (const e of byAge(state.evaps)) {
      const n = state.evaps[e].node;
      if (!state.nodes[n]) continue;
      if (evapAt[n] || unitAt[n]) fail({ evap: e }, `${evapName(state, e)} shares its point with another unit or evaporator`);
      evapAt[n] = e;
    }

    const out = { units: [], evaps: [], order: [], runs: {}, A: [], errors, warnings, owner: {} };
    const seenRun = new Set();
    for (const u of byAge(state.units)) {
      const root0 = state.units[u].node;
      if (!state.nodes[root0] || out.owner[root0] !== undefined) continue;
      const ui = out.units.length;
      out.units.push(u);
      out.owner[root0] = ui;
      // depth first, each node's runs in the order they were drawn
      const stack = [[root0, null]];
      while (stack.length) {
        const [n, inRun] = stack.pop();
        const kids = adj[n].filter((r) => r !== inRun);
        if (evapAt[n] && kids.length) fail({ evap: evapAt[n] }, `${evapName(state, evapAt[n])} must end its run: a run goes on from it`);
        if (evapAt[n] && n !== root0) out.evaps.push(evapAt[n]);
        if (unitAt[n] && n !== root0) { fail({ unit: unitAt[n] }, `${unitName(state, unitAt[n])} is reached from ${unitName(state, u)}: a unit's piping must not join another's`); continue; }
        if (!kids.length && n !== root0 && !evapAt[n]) fail({ node: n }, 'An open end: finish the run at an evaporator, or delete it');
        const pushed = [];
        for (const r of kids) {
          if (seenRun.has(r)) continue;
          const to = state.runs[r].a === n ? state.runs[r].b : state.runs[r].a;
          seenRun.add(r);
          if (out.owner[to] !== undefined) { fail({ run: r }, 'The piping closes a loop here: a unit\'s piping must be a tree'); continue; }
          out.owner[to] = ui;
          out.order.push(r);
          out.runs[r] = { id: r, up: n, down: to, unit: ui, parent: inRun };
          pushed.push([to, r]);
        }
        for (let i = pushed.length - 1; i >= 0; i--) stack.push(pushed[i]);
      }
    }
    for (const id of byAge(state.runs)) if (!seenRun.has(id) && state.nodes[state.runs[id].a] && state.nodes[state.runs[id].b]) warn({ run: id }, 'A run no unit reaches: left out');
    for (const e of byAge(state.evaps)) {
      const ev = state.evaps[e];
      if (!state.nodes[ev.node]) continue;
      if (out.owner[ev.node] === undefined) warn({ evap: e }, `${evapName(state, e)} is not connected to a unit: left out`);
      else if (!(load(ev) > 0)) warn({ evap: e }, `${evapName(state, e)} has no load`);
    }
    if (!out.units.length && Object.keys(state.runs).length) fail(null, 'Place a unit: every circuit starts at one');

    // lengths, rises, fittings
    for (const r of out.order) {
      const w = out.runs[r], g = runGeometry(state, r);
      w.L = runLength(state, r);
      w.dz = (state.nodes[w.up].z || 0) - (state.nodes[w.down].z || 0);   // rise toward the unit
      w.riser = g.riser;
      w.n = [0, 0, 0, 0];
      if (!g.riser && g.plan < 1e-6) fail({ run: r }, 'A run of no length');
      if (!g.riser && Math.abs(g.dz) > 1e-6) warn({ run: r }, 'A run that both runs along and changes level: draw the change of level as a riser');
      const e = ends(state, r, w.up);
      w.start = e.start; w.end = e.end;
      if (e.pts) for (let i = 1; i < e.pts.length - 1; i++) {
        const u1 = unit3([e.pts[i][0] - e.pts[i - 1][0], e.pts[i][1] - e.pts[i - 1][1], 0]), u2 = unit3([e.pts[i + 1][0] - e.pts[i][0], e.pts[i + 1][1] - e.pts[i][1], 0]);
        elbows(angle(u1, u2), w.n);
      }
    }
    // the fitting where each run starts: at a node with one run going on, the elbow between them; at a tee,
    // the two pipes closest to straight are its run, the third its branch
    for (const n of Object.keys(adj)) {
      const inRun = out.order.find((r) => out.runs[r].down === n);
      const kids = out.order.filter((r) => out.runs[r].up === n);
      if (!inRun || !kids.length) continue;
      const din = out.runs[inRun].end;
      if (kids.length === 1) { elbows(angle(din, out.runs[kids[0]].start), out.runs[kids[0]].n); continue; }
      const outward = [[inRun, din.map((c) => -c)], ...kids.map((k) => [k, out.runs[k].start])];
      let best = null;
      for (let i = 0; i < outward.length; i++) for (let j = i + 1; j < outward.length; j++) {
        const a = angle(outward[i][1], outward[j][1]);
        if (!best || a > best.a) best = { a, i, j };
      }
      // the run straight on from the one coming in; none when the flow turns whichever way it leaves
      const straight = best.i === 0 && best.a >= 135 ? outward[best.j][0] : null;
      for (const k of kids) out.runs[k].n[k === straight ? RUN : BRANCH] += 1;
      if (kids.length > 2) warn({ node: n }, `${kids.length + 1} pipes meet at one point: counted as a tee with ${kids.length - 1} branches`);
    }
    // the evaporators each run carries, and the longest path through it
    const col = new Map(out.evaps.map((e, j) => [state.evaps[e].node, j]));
    const below = {}, down = {};
    for (let i = out.order.length - 1; i >= 0; i--) {
      const w = out.runs[out.order[i]], kids = out.order.filter((r) => out.runs[r].up === w.down);
      below[w.id] = new Set(col.has(w.down) ? [col.get(w.down)] : []);
      down[w.id] = w.L;
      for (const k of kids) { for (const j of below[k]) below[w.id].add(j); down[w.id] = Math.max(down[w.id], w.L + down[k]); }
    }
    for (const r of out.order) {
      const w = out.runs[r];
      let up = 0;
      for (let p = w.parent; p; p = out.runs[p].parent) up += out.runs[p].L;
      w.Lcrit = up + down[r];
      out.A.push(out.evaps.map((e, j) => (below[r].has(j) ? 1 : 0)));
    }
    for (const r of out.order) out.runs[r].row = out.order.indexOf(r);
    return out;
  }

  const unitName = (state, u) => (state.units[u] && state.units[u].name) || `Unit ${u.replace(/\D/g, '')}`;
  const evapName = (state, e) => (state.evaps[e] && state.evaps[e].tag) || `Evaporator ${e.replace(/\D/g, '')}`;
  const load = (ev) => (ev && ev.Q && isFinite(ev.Q.v) ? ev.Q.v * (LOADS[ev.Q.u] || 1) : 0);   // BTU/h

  // A unit's setting: its own, else the drawing's ({v, u}, or null for a riser minimum that follows the level one).
  function setting(state, u, key) {
    const o = (state.units[u] && state.units[u].o) || {};
    if (o[key]) return o[key];
    if (state.d[key]) return state.d[key];
    if (key === 'vlr') return setting(state, u, 'vl');
    if (key === 'vsr') return setting(state, u, 'vs');
    return null;
  }

  // ---- the sheet's lines -------------------------------------------------------------------------
  function num(x) {
    if (!isFinite(x)) return '0';
    const r = Number(x.toPrecision(6));
    return String(Object.is(r, -0) ? 0 : r).replace(/e\+?/, 'e');
  }
  const column = (xs) => '[' + xs.map(num).join('; ') + ']';
  const matrix = (rows) => '[' + rows.map((r) => r.map(num).join(', ')).join('; ') + ']';
  const inUnit = (kind, s) => (s && UNITS[kind][s.u] ? UNITS[kind][s.u](+s.v) : 0);

  // {name: expression} for the block's lines. While the drawing has an error, or has no evaporator on a unit's
  // piping yet, only the settings that do not depend on it are written; the rest stay as they were.
  function outputs(state, net) {
    const out = { 'fluid!': String(state.fluid | 0 || 1), 'sst_basis!': String(state.basis.sst | 0 || 1), 'sct_basis!': String(state.basis.sct | 0 || 1) };
    if (net.errors.length || !net.evaps.length || !net.order.length) return out;
    const runs = net.order.map((r) => net.runs[r]);
    const lock = (k) => column(runs.map((w) => ((state.runs[w.id].lock || {})[k] | 0)));
    Object.assign(out, {
      A: matrix(net.A),
      'L!': `${column(runs.map((w) => w.L))} * 'ft`,
      'L_crit!': `${column(runs.map((w) => w.Lcrit))} * 'ft`,
      'dz!': `${column(runs.map((w) => w.dz))} * 'ft`,
      'riser!': column(runs.map((w) => (w.riser ? 1 : 0))),
      'N_fit!': matrix(runs.map((w) => w.n)),
      'lock_l!': lock('l'), 'lock_s!': lock('s'),
      'rc!': column(runs.map((w) => w.unit + 1)),
      'Q!': `${column(net.evaps.map((e) => load(state.evaps[e])))} * 'BTU / 'hour`,
      'circ!': column(net.evaps.map((e) => net.owner[state.evaps[e].node] + 1)),
    });
    for (const [key, , kind, name] of SETTINGS) {
      const vals = net.units.map((u) => inUnit(kind, setting(state, u, key)));
      out[name] = kind === 'T' ? '[' + vals.map((v) => `${num(v)} 'degF`).join('; ') + ']'
        : `${column(vals)} * ${kind === 'dT' ? "'delta_degF" : "'ft / 'min"}`;
    }
    return out;
  }

  // ---- values from the sheet ---------------------------------------------------------------------
  function flatten(m) {
    if (typeof m === 'number' || m === null) return [m];
    if (!Array.isArray(m)) return null;
    if (m.every((x) => typeof x === 'number' || x === null)) return m;
    if (m.every((r) => Array.isArray(r) && r.length === 1)) return m.map((r) => r[0]);
    if (m.length === 1 && Array.isArray(m[0])) return m[0];
    return null;
  }
  // The sheet's results, matched to the drawing: per run (by id) its sizes, drops, velocities and flags; per
  // evaporator its paths; the tube table; the refrigerants' names. Values whose length does not match the
  // drawing (a sheet a change behind) are left out, and `stale` says the sheet has not caught up.
  function results(inputs, net) {
    const get = (n) => (inputs || []).find((v) => v.name === n && !Array.isArray(v.names));
    const vec = (n, len) => { const v = get(n); const f = v ? flatten(v.mag) : null; return f && f.length === len ? { vals: f, unit: v.unit, stale: !!v.stale } : null; };
    const names = (inputs || []).find((v) => v.name === 'refrigerants' && Array.isArray(v.names));
    const od = vec('OD', (get('OD') && flatten(get('OD').mag) || []).length);
    const R = net.order.length, E = net.evaps.length;
    const out = { OD: od && od.unit === 'in' ? od.vals : ACR, refrigerants: names ? names.names : null, runs: {}, evaps: {}, stale: false, ok: false };
    const per = { k_l: vec('k_l', R), k_s: vec('k_s', R), dTl: vec('ΔT_run_l', R), dTs: vec('ΔT_run_s', R), vl: vec('v_l', R), vs: vec('v_s', R), fl: vec('flag_l', R), fs: vec('flag_s', R) };
    const pe = { pl: vec('ΔT_path_l', E), ps: vec('ΔT_path_s', E), os: vec('over_s', E), liq: vec('ΔT_liq', E), flash: vec('flash', E), m: vec('m_e', E) };
    out.ok = !!(R && per.k_l && per.k_s);
    out.stale = Object.values(per).concat(Object.values(pe)).some((v) => v && v.stale);
    out.units = { dT: (per.dTl && per.dTl.unit) || '', v: (per.vl && per.vl.unit) || '', m: (pe.m && pe.m.unit) || '' };
    net.order.forEach((id, i) => {
      const g = (v) => (v ? v.vals[i] : null);
      out.runs[id] = { kl: g(per.k_l), ks: g(per.k_s), dTl: g(per.dTl), dTs: g(per.dTs), vl: g(per.vl), vs: g(per.vs), fl: g(per.fl) | 0, fs: g(per.fs) | 0 };
    });
    net.evaps.forEach((id, j) => {
      const g = (v) => (v ? v.vals[j] : null);
      out.evaps[id] = { pl: g(pe.pl), ps: g(pe.ps), os: g(pe.os) | 0, liq: g(pe.liq), flash: g(pe.flash) | 0, m: g(pe.m) };
    });
    const be = get('basis_err');
    out.basisErr = be ? flatten(be.mag)[0] : null;
    return out;
  }
  // What a run's flags say: [text, ...].
  // What a run's flags say, for its liquid (line 'l') or suction ('s') line: [text, ...]. 4, 8 and 16 are errors.
  const FLAGS = [[1, 'under its minimum velocity'], [2, 'sized for oil return (the velocity wins over the budget)'], [4, 'no size meets its share of the budget'], [8, 'its held size breaks a limit'],
    [16, 'faster than its maximum velocity: liquid hammer when a valve shuts']];
  const FLAG_L4 = 'every size is faster than its maximum velocity';
  const flagText = (f, line) => FLAGS.filter(([b]) => f & b).map(([b, t]) => (b === 4 && line === 'l' ? FLAG_L4 : t));
  const ERRORS = 4 | 8 | 16;

  // ---- labels -----------------------------------------------------------------------------------
  // A size by its outside diameter in inches: {whole, num, den}, to the sixteenth.
  function fraction(od) {
    const n = Math.round(od * 16), whole = Math.floor(n / 16);
    let num0 = n % 16, den = 16;
    while (num0 && num0 % 2 === 0) { num0 /= 2; den /= 2; }
    return { whole, num: num0, den };
  }
  function sizeText(od) {
    const f = fraction(od);
    return f.num ? (f.whole ? `${f.whole}-${f.num}/${f.den}` : `${f.num}/${f.den}`) : `${f.whole}`;
  }
  const feet = (L) => Math.ceil(L - 1e-9);
  // A run's label: {note, lead (Vertical), ft, liq, suc} (liq, suc: outside diameters, or null before the
  // sheet has sized it).
  function label(state, net, res, id) {
    const w = net.runs[id], r = state.runs[id], rr = res && res.runs[id];
    const od = (k) => (k >= 1 && res.OD[k - 1] ? res.OD[k - 1] : null);
    return { note: r.note || '', lead: w.riser ? 'Vertical' : '', ft: feet(w.L), liq: rr ? od(rr.kl) : null, suc: rr ? od(rr.ks) : null };
  }
  const labelText = (lb) => `${lb.lead ? lb.lead + ' ' : ''}ft:${lb.ft}' (${lb.liq ? sizeText(lb.liq) : '?'}"- ${lb.suc ? sizeText(lb.suc) : '?'}")`;

  // A label's SVG at (x, y) (its top left), with its size: stacked fractions as on the drawings, or inline.
  // fs: the text height. Returns {svg, w, h}.
  // Arial's advance widths, in ems (the rest 0.556), so a label's pieces sit where the text ends
  const ADV = { ' ': 0.278, "'": 0.191, '"': 0.355, '(': 0.333, ')': 0.333, '-': 0.333, ':': 0.278, '.': 0.278, ',': 0.278, '/': 0.278,
    f: 0.278, t: 0.278, i: 0.222, l: 0.222, j: 0.222, r: 0.333, c: 0.5, k: 0.5, s: 0.5, v: 0.5, x: 0.5, y: 0.5, z: 0.5, m: 0.833, w: 0.722,
    I: 0.278, J: 0.5, M: 0.833, W: 0.944, V: 0.667, P: 0.667, U: 0.722, D: 0.722, G: 0.778, O: 0.778, Q: 0.778, N: 0.722, H: 0.722, C: 0.722, R: 0.722 };
  const textWidth = (s, fs) => [...String(s)].reduce((a, ch) => a + (ADV[ch] || 0.556), 0) * fs;
  function labelSvg(lb, x, y, fs, color, frac, font) {
    const parts = [];
    let cx = x;
    const line2 = y + (lb.note ? fs * 1.25 : 0) + fs;   // the main line's baseline
    const text = (s, tx, ty, size, extra = '') => `<text x="${f2(tx)}" y="${f2(ty)}" font-size="${f2(size)}"${extra} fill="${esc(color)}">${esc(s)}</text>`;
    let width = 0;
    if (lb.note) { parts.push(text(lb.note, x, y + fs, fs)); width = textWidth(lb.note, fs); }
    const run = (s) => { parts.push(text(s, cx, line2, fs)); cx += textWidth(s, fs); };
    const size = (od) => {
      if (!od) { run('?'); return; }
      const f = fraction(od);
      if (frac !== 'stack' || !f.num) { run(sizeText(od)); return; }
      if (f.whole) run(`${f.whole} `);
      const s = fs * 0.62, wN = Math.max(String(f.num).length, String(f.den).length) * s * 0.556 + s * 0.15;
      parts.push(text(String(f.num), cx + wN / 2, line2 - fs * 0.42, s, ' text-anchor="middle"'));
      parts.push(text(String(f.den), cx + wN / 2, line2 + fs * 0.22, s, ' text-anchor="middle"'));
      parts.push(`<line x1="${f2(cx)}" y1="${f2(line2 - fs * 0.33)}" x2="${f2(cx + wN)}" y2="${f2(line2 - fs * 0.33)}" stroke="${esc(color)}" stroke-width="${f2(fs * 0.06)}"/>`);
      cx += wN;
    };
    run(`${lb.lead ? lb.lead + ' ' : ''}ft:${lb.ft}' (`);
    size(lb.liq); run('"- '); size(lb.suc); run('")');
    width = Math.max(width, cx - x);
    const h = (lb.note ? fs * 1.25 : 0) + fs * 1.35;
    return { svg: `<g font-family="${esc(font || 'Arial, Helvetica, sans-serif')}">${parts.join('')}</g>`, w: width, h };
  }

  // Where each run's leader ends on it: the middle of its longest straight piece, or a riser's point.
  function anchor(state, id) {
    const pts = path(state, id, state.runs[id].a);
    let best = 0, at = pts[0];
    for (let i = 1; i < pts.length; i++) { const d = dist(pts[i - 1], pts[i]); if (d > best) { best = d; at = [(pts[i - 1][0] + pts[i][0]) / 2, (pts[i - 1][1] + pts[i][1]) / 2]; } }
    return at;
  }

  /* Balloons placed as labels are on a map: each takes one of a set of spots around its anchor (its usual
     one, or one of eight ways round at a few distances), chosen together for all of them, as near its place
     as it can be, without overlapping another, covering pipe, or leaders crossing. From the pipenet plugin's
     layout(), with every label keeping its leader. items: [{id, w, h, ax, ay, px, py, fixed}]; obstacles and
     pipes: [{x, y, w, h}]. Sets each item's x, y; returns how many pairs still overlap. */
  function layout(items, obstacles = [], pipes = [], W = Infinity, H = Infinity, opts = {}) {
    const GAP = opts.gap || 2, prev = opts.prev || {}, effort = opts.effort || 300;
    const wt = { pipe: 0.05, over: 10, far: [10, 34, 70, 110, 160], ...(opts.weights || {}) };
    const area = (a, b, pad = 0) => {
      const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x) + pad, oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y) + pad;
      return ox > 0 && oy > 0 ? ox * oy : 0;
    };
    const near = (r, px, py) => [Math.max(r.x, Math.min(px, r.x + r.w)), Math.max(r.y, Math.min(py, r.y + r.h))];
    const inside = (x, w, lim) => Math.max(2, Math.min(lim - w - 2, x));
    const cands = items.map((b) => {
      const spots = [[b.px, b.py, 0]];
      if (!b.fixed && b.ax !== null && b.ax !== undefined) {
        for (const d of wt.far) {
          const e = d * 0.7;
          spots.push([b.ax + d, b.ay - b.h / 2, 1], [b.ax - d - b.w, b.ay - b.h / 2, 1], [b.ax - b.w / 2, b.ay - d - b.h, 1], [b.ax - b.w / 2, b.ay + d, 1],
            [b.ax + e, b.ay - e - b.h, 1], [b.ax - e - b.w, b.ay - e - b.h, 1], [b.ax + e, b.ay + e, 1], [b.ax - e - b.w, b.ay + e, 1]);
        }
      }
      const seen = new Set(), out = [];
      for (const [x0, y0, moved] of spots) {
        const x = b.fixed ? x0 : inside(x0, b.w, W), y = b.fixed ? y0 : inside(y0, b.h, H), k = `${Math.round(x)},${Math.round(y)}`;
        if (seen.has(k)) continue;
        seen.add(k);
        const r = { x, y, w: b.w, h: b.h };
        let cost = moved ? 4 : 0;
        if (b.ax !== null && b.ax !== undefined) { const [nx, ny] = near(r, b.ax, b.ay); cost += Math.hypot(nx - b.ax, ny - b.ay) * 1.5; }
        for (const o of obstacles) cost += area(r, o, GAP) * 2;
        for (const p of pipes) cost += area(r, p) * wt.pipe;
        const was = prev[b.id];
        if (was) cost += Math.hypot(x - was.x, y - was.y) * 0.25;
        const lead = b.ax !== null && b.ax !== undefined ? [b.ax, b.ay, ...near(r, b.ax, b.ay)] : null;
        out.push({ ...r, cost, lead });
      }
      return out;
    });
    const cross = (p, q) => {
      const s = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
      const A = [p[0], p[1]], B = [p[2], p[3]], C = [q[0], q[1]], D = [q[2], q[3]];
      return s(A, B, C) * s(A, B, D) < 0 && s(C, D, A) * s(C, D, B) < 0;
    };
    const under = (l, r) => {
      for (let t = 0.2; t < 1; t += 0.2) { const x = l[0] + (l[2] - l[0]) * t, y = l[1] + (l[3] - l[1]) * t; if (x > r.x && x < r.x + r.w && y > r.y && y < r.y + r.h) return true; }
      return false;
    };
    const pair = (a, b) => area(a, b, GAP) * wt.over + (a.lead && b.lead && cross(a.lead, b.lead) ? 40 : 0)
      + (a.lead && under(a.lead, b) ? 20 : 0) + (b.lead && under(b.lead, a) ? 20 : 0);
    const n = items.length, pick = cands.map((cs, i) => {
      const was = prev[items[i].id], score = was ? (c) => Math.hypot(c.x - was.x, c.y - was.y) : (c) => c.cost;
      return cs.reduce((best, c, k) => (score(c) < score(cs[best]) ? k : best), 0);
    });
    const delta = (i, k) => {
      const c = cands[i][k], o = cands[i][pick[i]];
      let d = c.cost - o.cost;
      for (let j = 0; j < n; j++) if (j !== i) { const q = cands[j][pick[j]]; d += pair(c, q) - pair(o, q); }
      return d;
    };
    const settle = () => {
      for (let sweep = 0; sweep < 6; sweep++) {
        let moved = false;
        for (let i = 0; i < n; i++) {
          let best = pick[i], gain = 0;
          for (let k = 0; k < cands[i].length; k++) { const d = delta(i, k); if (d < gain - 1e-9) { gain = d; best = k; } }
          if (best !== pick[i]) { pick[i] = best; moved = true; }
        }
        if (!moved) break;
      }
    };
    settle();
    const clash = () => { for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) if (area(cands[i][pick[i]], cands[j][pick[j]]) > 0) return true; return false; };
    const search = !Object.keys(prev).length || clash();
    let seed = 0x9e3779b9 ^ n;
    const rand = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t ^= t + Math.imul(t ^ (t >>> 7), 61 | t); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const tries = search ? n * effort : 0;
    for (let t = 0; t < tries; t++) {
      const i = Math.floor(rand() * n);
      if (cands[i].length < 2) continue;
      const k = Math.floor(rand() * cands[i].length);
      if (k === pick[i]) continue;
      const temp = 150 * Math.pow(0.5 / 150, t / tries), d = delta(i, k);
      if (d < 0 || rand() < Math.exp(-d / temp)) pick[i] = k;
    }
    settle();
    items.forEach((b, i) => { b.x = cands[i][pick[i]].x; b.y = cands[i][pick[i]].y; b.lead = cands[i][pick[i]].lead; });
    let left = 0;
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) if (area(items[i], items[j]) > 0) left++;
    return left;
  }

  // The labels of every run, placed: [{id, lb, x, y, w, h, ax, ay, lead, svg}]. opts: {prev, effort, color}.
  function placeLabels(state, net, res, opts = {}) {
    const fs = state.style.text, color = opts.color || state.style.color, items = [];
    for (const id of net.order) {
      if (state.runs[id].nolabel) continue;   // no label (a case's own take-off assembly): its pipe is drawn all the same
      const lb = label(state, net, res, id), [ax, ay] = anchor(state, id), m = labelSvg(lb, 0, 0, fs, color, state.style.frac);
      const r = state.runs[id], d = fs * 2.2;
      const pin = r.lbl && isFinite(r.lbl.x) && isFinite(r.lbl.y) ? r.lbl : null;
      items.push({ id, lb, w: m.w, h: m.h, ax, ay, px: pin ? pin.x : ax + d, py: pin ? pin.y : ay - d - m.h, fixed: !!pin });
    }
    // what labels should keep clear of: the units and evaporators, and the pipes (as boxes along them)
    const obstacles = [], pipes = [], s = fs * 0.8, sr = state.show.equip === false ? 1 : symR(state);
    for (const n of [...Object.values(state.units), ...Object.values(state.evaps)]) {
      const p = state.nodes[n.node];
      if (p) obstacles.push({ x: p.x - sr, y: p.y - sr, w: 2 * sr, h: 2 * sr });
    }
    for (const id of Object.keys(state.runs)) {
      if (!state.nodes[state.runs[id].a] || !state.nodes[state.runs[id].b]) continue;
      const pts = path(state, id, state.runs[id].a);
      for (let i = 1; i < pts.length; i++) {
        const L = dist(pts[i - 1], pts[i]), k = Math.max(1, Math.ceil(L / s));
        for (let j = 0; j <= k; j++) { const t = j / k; pipes.push({ x: pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * t - s / 2, y: pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * t - s / 2, w: s, h: s }); }
      }
    }
    layout(items, obstacles, pipes, state.page.w, state.page.h, { prev: opts.prev, effort: opts.effort, gap: fs * 0.3, weights: { far: [2, 4, 6.5, 9.5, 13].map((k) => k * fs), pipe: 2 } });
    for (const it of items) {
      it.svg = labelSvg(it.lb, it.x, it.y, fs, color, state.style.frac).svg;
      // the leader: from the label's nearest corner or side to the pipe, with an arrowhead there
      const r = { x: it.x, y: it.y, w: it.w, h: it.h };
      const nx = Math.max(r.x, Math.min(it.ax, r.x + r.w)), ny = Math.max(r.y, Math.min(it.ay, r.y + r.h));
      it.lead = [nx, ny, it.ax, it.ay];
    }
    return items;
  }

  function leaderSvg(l, color, fs, lw) {
    const [x1, y1, x2, y2] = l, L = Math.hypot(x2 - x1, y2 - y1);
    if (L < 1e-6) return '';
    const ux = (x2 - x1) / L, uy = (y2 - y1) / L, a = fs * 0.7, b = fs * 0.22;
    const bx = x2 - ux * a, by = y2 - uy * a;
    return `<line x1="${f2(x1)}" y1="${f2(y1)}" x2="${f2(bx)}" y2="${f2(by)}" stroke="${esc(color)}" stroke-width="${f2(lw)}"/>` +
      `<polygon points="${f2(x2)},${f2(y2)} ${f2(bx - uy * b)},${f2(by + ux * b)} ${f2(bx + uy * b)},${f2(by - ux * b)}" fill="${esc(color)}"/>`;
  }

  // ---- pictures ---------------------------------------------------------------------------------
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const f2 = (x) => +(+x).toFixed(2);
  const RISER_R = 3;   // a riser's mark: a circle this many points across the radius

  function runsSvg(state, ids, color, lw, cls = '') {
    const out = [];
    for (const id of ids) {
      const r = state.runs[id];
      if (!state.nodes[r.a] || !state.nodes[r.b]) continue;
      const g = runGeometry(state, id);
      if (g.riser) {
        const a = state.nodes[r.a];
        out.push(`<circle${cls ? ` class="${cls}" data-run="${esc(id)}"` : ''} cx="${f2(a.x)}" cy="${f2(a.y)}" r="${RISER_R}" fill="none" stroke="${esc(color)}" stroke-width="${f2(lw)}"/>`);
        continue;
      }
      const pts = path(state, id, r.a).map((p) => `${f2(p[0])},${f2(p[1])}`).join(' ');
      out.push(`<polyline${cls ? ` class="${cls}" data-run="${esc(id)}"` : ''} points="${pts}" fill="none" stroke="${esc(color)}" stroke-width="${f2(lw)}" stroke-linejoin="round" stroke-linecap="round"/>`);
    }
    return out.join('');
  }

  /* The overlay: the page as it goes back on the plans, in points, the same size as the reference page, so
     placed at its origin at scale 1 it lines up. The runs, the riser marks, and the labels on their leaders,
     all in the drawing's colour; the units and evaporators too when style.symbols is on. Grouped by kind.
     Returns {svg, w, h} (w, h in points). */
  function overlay(state, net, res, opts = {}) {
    const { w, h } = state.page, color = state.style.color, lw = state.style.lw, fs = state.style.text;
    const labels = opts.labels || placeLabels(state, net, res, { prev: opts.prev, effort: opts.effort });
    const plan = net.order.filter((id) => !net.runs[id].riser), risers = net.order.filter((id) => net.runs[id].riser);
    const out = [`<svg xmlns="http://www.w3.org/2000/svg" width="${f2(w)}pt" height="${f2(h)}pt" viewBox="0 0 ${f2(w)} ${f2(h)}">`,
      `<g id="runs">${runsSvg(state, plan, color, lw)}</g>`,
      `<g id="leaders">${labels.map((it) => leaderSvg(it.lead, color, fs, lw * 0.5)).join('')}</g>`,
      `<g id="labels">${labels.map((it) => it.svg).join('')}</g>`];
    if (state.style.symbols) out.push(`<g id="equipment">${symbolsSvg(state, color, fs)}</g>`);
    out.push(`<g id="risers">${runsSvg(state, risers, color, lw * 0.8)}</g>`);   // over the equipment: a riser at a unit or an evaporator shows
    out.push('</svg>');
    return { svg: out.join(''), w, h };
  }

  function symbolsSvg(state, color, fs) {
    const out = [];
    const r = symR(state);
    for (const u of byAge(state.units)) {
      const p = state.nodes[state.units[u].node];
      if (!p) continue;
      out.push(`<rect x="${f2(p.x - r)}" y="${f2(p.y - r)}" width="${f2(2 * r)}" height="${f2(2 * r)}" fill="none" stroke="${esc(color)}" stroke-width="${f2(r * 0.15)}"/>`,
        `<text x="${f2(p.x + r * 1.3)}" y="${f2(p.y - r * 1.1)}" font-size="${f2(fs)}" font-family="Arial, Helvetica, sans-serif" fill="${esc(color)}">${esc(unitName(state, u))}</text>`);
    }
    for (const e of byAge(state.evaps)) {
      const p = state.nodes[state.evaps[e].node];
      if (!p) continue;
      out.push(`<path d="M${f2(p.x - r)},${f2(p.y)} L${f2(p.x)},${f2(p.y - r)} L${f2(p.x + r)},${f2(p.y)} L${f2(p.x)},${f2(p.y + r)} Z" fill="none" stroke="${esc(color)}" stroke-width="${f2(r * 0.15)}"/>`,
        `<text x="${f2(p.x + r * 1.3)}" y="${f2(p.y + r * 1.1 + fs * 0.75)}" font-size="${f2(fs)}" font-family="Arial, Helvetica, sans-serif" fill="${esc(color)}">${esc(evapName(state, e))}</text>`);
    }
    return out.join('');
  }

  /* The editor's picture, in page points: the runs (each pickable), the risers, the units and evaporators
     with their names, the labels, and what is selected. opts: {theme: {paper, text, ink, err, soft, hi, sans},
     labels (placeLabels' output, or null for none), selected: {run|node|unit|evap: id}, underlay: leave the
     paper out (the reference shows under it), res: the sheet's results (rings the runs with flags), net}. */
  function draw(state, net, opts = {}) {
    const th = Object.assign({ paper: '#ffffff', text: '#1d2b3a', ink: '#1f5fa8', err: '#c62828', soft: '#5b7086', hi: '#e08a00', sans: 'sans-serif' }, opts.theme || {});
    const { w, h } = state.page, fs = state.style.text, lw = state.style.lw, sel = opts.selected || {}, res = opts.res;
    const out = [`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${f2(w)} ${f2(h)}" width="${f2(w)}" height="${f2(h)}" font-family="${esc(th.sans)}">`];
    if (!opts.underlay) out.push(`<rect width="${f2(w)}" height="${f2(h)}" fill="${esc(th.paper)}"/>`);
    const color = opts.color || state.style.color;
    const ids = byAge(state.runs).filter((id) => state.nodes[state.runs[id].a] && state.nodes[state.runs[id].b]);
    const left = ids.filter((id) => !net.runs[id]);
    // flagged runs and the one selected, under the runs as wide halos
    const halo = (id, c, k) => runsSvg(state, [id], c, lw * k).replace(/<(polyline|circle)/, '<$1 opacity="0.45"');
    if (res && state.show.flags) for (const id of net.order) { const rr = res.runs[id]; if (rr && (rr.fl || rr.fs)) out.push(halo(id, th.err, 5)); }
    if (sel.run && state.runs[sel.run]) out.push(halo(sel.run, th.hi, 6));
    for (const id of sel.runs || []) if (state.runs[id] && state.nodes[state.runs[id].a] && state.nodes[state.runs[id].b]) out.push(halo(id, th.hi, 4));
    out.push(runsSvg(state, ids.filter((id) => net.runs[id]), color, lw, 'run'));
    if (left.length) out.push(runsSvg(state, left, th.soft, lw, 'run').replace(/stroke-width/g, 'stroke-dasharray="4 3" stroke-width'));
    // the bends of the selected run, as grips
    if (sel.run && state.runs[sel.run]) for (const [i, p] of state.runs[sel.run].pts.entries()) out.push(`<rect class="grip" data-run="${esc(sel.run)}" data-i="${i}" x="${f2(p[0] - 2.5)}" y="${f2(p[1] - 2.5)}" width="5" height="5" fill="${esc(th.paper)}" stroke="${esc(th.hi)}" stroke-width="1"/>`);
    // nodes: a dot at each tee and open end; units and evaporators as symbols
    const deg = {};
    for (const r of Object.values(state.runs)) { deg[r.a] = (deg[r.a] || 0) + 1; deg[r.b] = (deg[r.b] || 0) + 1; }
    const special = new Set([...Object.values(state.units), ...Object.values(state.evaps)].map((x) => x.node));
    for (const [id, n] of Object.entries(state.nodes)) {
      if (special.has(id)) continue;
      const open = (deg[id] || 0) <= 1, picked = sel.node === id || (sel.nodes || []).includes(id);
      if ((deg[id] || 0) === 2 && !picked) continue;
      out.push(`<circle class="node" data-node="${esc(id)}" cx="${f2(n.x)}" cy="${f2(n.y)}" r="${open || picked ? 2.6 : 1.8}" fill="${esc(picked ? th.hi : open ? th.err : color)}"/>`);
    }
    // the symbols' size, or with them hidden (show.equip false) a small cross on a pickable spot
    const r = symR(state), hide = state.show.equip === false;
    const mark = (kind, id, p, c) => `<g class="${kind}" data-${kind}="${esc(id)}"><circle cx="${f2(p.x)}" cy="${f2(p.y)}" r="3" fill="transparent"/>`
      + `<path d="M${f2(p.x - 1.5)},${f2(p.y - 1.5)}L${f2(p.x + 1.5)},${f2(p.y + 1.5)}M${f2(p.x + 1.5)},${f2(p.y - 1.5)}L${f2(p.x - 1.5)},${f2(p.y + 1.5)}" stroke="${esc(c)}" stroke-width="0.6"/></g>`;
    const evapFlag = (e) => res && res.evaps[e] && (res.evaps[e].os || res.evaps[e].flash);
    for (const u of byAge(state.units)) {
      const p = state.nodes[state.units[u].node];
      if (!p) continue;
      const c = sel.unit === u || (sel.nodes || []).includes(state.units[u].node) ? th.hi : th.ink;
      if (hide) { out.push(mark('unit', u, p, c)); continue; }
      out.push(`<rect class="unit" data-unit="${esc(u)}" x="${f2(p.x - r)}" y="${f2(p.y - r)}" width="${f2(2 * r)}" height="${f2(2 * r)}" fill="${esc(th.paper)}" fill-opacity="0.6" stroke="${esc(c)}" stroke-width="${f2(Math.min(1.2, r * 0.2))}"/>`,
        r >= 3 ? `<text x="${f2(p.x)}" y="${f2(p.y + r * 0.35)}" font-size="${f2(r * 0.9)}" text-anchor="middle" fill="${esc(c)}" pointer-events="none">U</text>` : '',
        `<text x="${f2(p.x + r * 1.3)}" y="${f2(p.y - r * 1.1)}" font-size="${f2(fs)}" fill="${esc(c)}" pointer-events="none">${esc(unitName(state, u))}</text>`);
    }
    for (const e of byAge(state.evaps)) {
      const p = state.nodes[state.evaps[e].node];
      if (!p) continue;
      const c = sel.evap === e || (sel.nodes || []).includes(state.evaps[e].node) ? th.hi : evapFlag(e) ? th.err : th.ink;
      if (hide) { out.push(mark('evap', e, p, c)); continue; }
      out.push(`<path class="evap" data-evap="${esc(e)}" d="M${f2(p.x - r)},${f2(p.y)} L${f2(p.x)},${f2(p.y - r)} L${f2(p.x + r)},${f2(p.y)} L${f2(p.x)},${f2(p.y + r)} Z" fill="${esc(th.paper)}" fill-opacity="0.6" stroke="${esc(c)}" stroke-width="${f2(Math.min(1.2, r * 0.2))}"/>`,
        `<text x="${f2(p.x + r * 1.3)}" y="${f2(p.y + r * 1.1 + fs * 0.75)}" font-size="${f2(fs)}" fill="${esc(c)}" pointer-events="none">${esc(evapName(state, e))}${state.evaps[e].Q ? ' · ' + esc(fmtLoad(state.evaps[e].Q)) : ''}</text>`);
    }
    // a riser at a unit or an evaporator: its circle again over the symbol, to be seen and picked
    out.push(runsSvg(state, ids.filter((id) => net.runs[id] && net.runs[id].riser && (special.has(state.runs[id].a) || special.has(state.runs[id].b))), color, lw, 'run'));
    if (opts.labels) {
      out.push(`<g class="labels">${opts.labels.map((it) => leaderSvg(it.lead, color, fs, lw * 0.5)).join('')}`);
      for (const it of opts.labels) out.push(`<g class="label" data-label="${esc(it.id)}">${it.svg}<rect x="${f2(it.x)}" y="${f2(it.y)}" width="${f2(it.w)}" height="${f2(it.h)}" fill="transparent"/></g>`);
      out.push('</g>');
    }
    if (state.show.ids) for (const id of net.order) { const [x, y] = anchor(state, id); out.push(`<text x="${f2(x)}" y="${f2(y - 2)}" font-size="${f2(fs * 0.8)}" fill="${esc(th.soft)}" text-anchor="middle" pointer-events="none">${net.runs[id].row + 1}</text>`); }
    out.push('</svg>');
    return out.join('');
  }

  function fmt(x, unit) {
    if (x === null || x === undefined || !isFinite(x)) return '–';
    const a = Math.abs(x);
    const t = a !== 0 && (a >= 1e5 || a < 1e-3) ? x.toExponential(2) : Number(x.toPrecision(3)).toString();
    return unit ? `${t} ${unit}` : t;
  }
  const fmtLoad = (Q) => `${Number((+Q.v).toPrecision(6)).toLocaleString('en-US')} ${Q.u}`;

  // ---- typed input -------------------------------------------------------------------------------
  // A length as drafters type it, in ft: 12'6", 12'-6 1/2", 12.5', 150", 12 (ft), 3.5m, 350mm. null if not one.
  function parseLength(text) {
    const t = String(text).trim().replace(/[′’]/g, "'").replace(/[″”]/g, '"');
    if (!t) return null;
    let m = /^(-?\d+(?:\.\d+)?)\s*(m|mm|cm)$/i.exec(t);
    if (m) return +m[1] / { m: 1, mm: 1000, cm: 100 }[m[2].toLowerCase()] / 0.3048;
    m = /^(-?\d+(?:\.\d+)?)\s*'?\s*-?\s*(?:(\d+(?:\.\d+)?)(?:\s+(\d+)\/(\d+))?\s*"?)?$/.exec(t);
    if (m && (t.includes("'") || !t.includes('"'))) {
      const inches = (m[2] ? +m[2] : 0) + (m[3] ? +m[3] / +m[4] : 0);
      if (!t.includes("'") && m[2]) return null;
      return +m[1] + Math.sign(+m[1] || 1) * inches / 12;
    }
    m = /^(-?\d+(?:\.\d+)?)(?:\s+(\d+)\/(\d+))?\s*"$/.exec(t);
    if (m) return (+m[1] + (m[2] ? +m[2] / +m[3] : 0)) / 12;
    return null;
  }
  // Where typed input puts the next point, from `from` (page points) going `dir` (radians, page angle, y
  // down): a length (along dir), @dx,dy (ft, y up as on a plan), or @L<angle (ft, degrees anticlockwise from
  // east, as in CAD). null if it is none of those.
  function typedPoint(state, from, text, dir) {
    const k = 1 / ftPerPt(state), t = String(text).trim();
    let m = /^@\s*([^,<]+),\s*(.+)$/.exec(t);
    if (m) { const dx = parseLength(m[1]), dy = parseLength(m[2]); return dx === null || dy === null ? null : [from[0] + dx * k, from[1] - dy * k]; }
    m = /^@?\s*([^<]+)<\s*(-?\d+(?:\.\d+)?)$/.exec(t);
    if (m) { const L = parseLength(m[1]); if (L === null) return null; const a = +m[2] * Math.PI / 180; return [from[0] + Math.cos(a) * L * k, from[1] - Math.sin(a) * L * k]; }
    const L = parseLength(t);
    if (L === null || dir === null || dir === undefined) return null;
    return [from[0] + Math.cos(dir) * L * k, from[1] + Math.sin(dir) * L * k];
  }

  // The point the pointer means, held to ortho (multiples of 90° from the drawing angle `base`) or to polar
  // tracking (multiples of `inc` degrees, when within 5° of one), measured from `from`.
  function constrain(from, p, opts = {}) {
    if (!from) return p;
    const dx = p[0] - from[0], dy = p[1] - from[1], L = Math.hypot(dx, dy);
    if (L < 1e-9) return p;
    const base = (opts.base || 0) * Math.PI / 180, a = Math.atan2(dy, dx) - base;
    let step = null;
    if (opts.ortho) step = Math.PI / 2;
    else if (opts.polar) { const s = (opts.inc || 45) * Math.PI / 180, q = Math.round(a / s) * s; if (Math.abs(a - q) < 5 * Math.PI / 180) step = s; }
    if (!step) return p;
    const q = Math.round(a / step) * step + base;
    // along the held direction, as far as the pointer's projection on it
    const t = dx * Math.cos(q) + dy * Math.sin(q);
    return [from[0] + Math.cos(q) * t, from[1] + Math.sin(q) * t];
  }

  // The nearest point of segment pq to c, and where along it (0..1).
  function nearestOn(p, q, c) {
    const dx = q[0] - p[0], dy = q[1] - p[1], L2 = dx * dx + dy * dy;
    const t = L2 ? Math.max(0, Math.min(1, ((c[0] - p[0]) * dx + (c[1] - p[1]) * dy) / L2)) : 0;
    return { pt: [p[0] + dx * t, p[1] + dy * t], t };
  }
  function intersect(p1, p2, p3, p4) {
    const d = (p2[0] - p1[0]) * (p4[1] - p3[1]) - (p2[1] - p1[1]) * (p4[0] - p3[0]);
    if (Math.abs(d) < 1e-12) return null;
    const t = ((p3[0] - p1[0]) * (p4[1] - p3[1]) - (p3[1] - p1[1]) * (p4[0] - p3[0])) / d, u = ((p3[0] - p1[0]) * (p2[1] - p1[1]) - (p3[1] - p1[1]) * (p2[0] - p1[0])) / d;
    return t >= 0 && t <= 1 && u >= 0 && u <= 1 ? [p1[0] + (p2[0] - p1[0]) * t, p1[1] + (p2[1] - p1[1]) * t] : null;
  }

  /* Object snap: the point near `c` (within `tol` page points) the pointer most likely means, or null.
     {pt, kind: 'node'|'end'|'mid'|'int'|'perp'|'near', node?, run?, seg?} in that order of preference
     (a node or a run's bend before a midpoint, before an intersection, before a foot of a perpendicular from
     `from`, before the nearest point on a run). skipNodes, skipRuns: ids to leave out (what is being moved).
     `extra`: segments of the reference drawing to snap to too
     ([[x1, y1, x2, y2], ...]). modes: which kinds to try (all by default). */
  function snap(state, c, tol, opts = {}) {
    const modes = opts.modes || { node: true, end: true, mid: true, int: true, perp: true, near: true };
    const cands = [], segs = [], skipN = new Set(opts.skipNodes || []), skipR = new Set(opts.skipRuns || []);
    const add = (pt, kind, extra, rank) => { const d = dist(pt, c); if (d <= tol) cands.push({ pt, kind, d, rank, ...extra }); };
    if (modes.node) {
      // stacked nodes (a riser's two ends) at one point: the one at the elevation being drawn at, else the newest
      for (const id of byAge(state.nodes).reverse()) {
        const n = state.nodes[id];
        if (skipN.has(id)) continue;
        add([n.x, n.y], 'node', { node: id }, opts.z !== undefined && Math.abs((n.z || 0) - opts.z) < 1e-6 ? -0.5 : 0);
      }
    }
    for (const id of Object.keys(state.runs)) {
      const r = state.runs[id];
      if (!state.nodes[r.a] || !state.nodes[r.b] || id === opts.skipRun || skipR.has(id)) continue;
      const pts = path(state, id, r.a);
      if (modes.end) r.pts.forEach((p, i) => add(p, 'end', { run: id, bend: i }, 1));
      for (let i = 1; i < pts.length; i++) {
        segs.push([pts[i - 1], pts[i], id, i - 1]);
        if (modes.mid) add([(pts[i - 1][0] + pts[i][0]) / 2, (pts[i - 1][1] + pts[i][1]) / 2], 'mid', { run: id, seg: i - 1 }, 2);
        if (modes.near) { const n = nearestOn(pts[i - 1], pts[i], c); add(n.pt, 'near', { run: id, seg: i - 1 }, 5); }
        if (modes.perp && opts.from) { const n = nearestOn(pts[i - 1], pts[i], opts.from); if (n.t > 0 && n.t < 1) add(n.pt, 'perp', { run: id, seg: i - 1 }, 4); }
      }
    }
    for (const [x1, y1, x2, y2] of opts.extra || []) {
      const p = [x1, y1], q = [x2, y2];
      if (modes.end) { add(p, 'end', {}, 1.5); add(q, 'end', {}, 1.5); }
      if (modes.mid) add([(x1 + x2) / 2, (y1 + y2) / 2], 'mid', {}, 2.5);
      if (modes.near) add(nearestOn(p, q, c).pt, 'near', {}, 6);
      segs.push([p, q, null, null]);
    }
    if (modes.int) {
      const near = segs.filter(([p, q]) => nearestOn(p, q, c).pt && dist(nearestOn(p, q, c).pt, c) <= tol);
      for (let i = 0; i < near.length; i++) for (let j = i + 1; j < near.length; j++) {
        const x = intersect(near[i][0], near[i][1], near[j][0], near[j][1]);
        if (x && dist(x, near[i][0]) > 1e-6 && dist(x, near[i][1]) > 1e-6) add(x, 'int', { run: near[i][2], seg: near[i][3] }, 3);
      }
    }
    if (!cands.length) return null;
    cands.sort((a, b) => a.rank - b.rank || a.d - b.d);
    return cands[0];
  }

  /* Object tracking: the point the pointer means when it lines up with a tracking point (a node, a unit, an
     evaporator) along the drawing's ortho or polar directions, or `null`. opts: {points: [[x, y], ...],
     from: the run's last point (its ortho or polar ray counts as a line too), base: the drawing angle,
     ortho: 0° and 90° only, inc: the polar increment (degrees)}. Where two lines cross near the pointer, their
     crossing (the second-to-last bend square to the evaporator, say); else the nearest point on one line.
     Returns {pt, lines: [[x1, y1, x2, y2], ...]} with the lines from their points to pt, to draw. */
  function track(c, tol, opts = {}) {
    const base = (opts.base || 0) * Math.PI / 180, step = (opts.ortho || !opts.inc ? 90 : opts.inc) * Math.PI / 180;
    const dirs = [];
    for (let a = 0; a < Math.PI - 1e-9; a += step) dirs.push([Math.cos(base + a), Math.sin(base + a)]);
    const lines = [];   // {q, u, d (pointer's distance from it), foot}
    const consider = (q, kind) => {
      for (const u of dirs) {
        const t = (c[0] - q[0]) * u[0] + (c[1] - q[1]) * u[1], foot = [q[0] + u[0] * t, q[1] + u[1] * t], d = dist(foot, c);
        if (d <= tol && Math.abs(t) > 1e-6) lines.push({ q, u, d, foot, kind });
      }
    };
    if (opts.from) consider(opts.from, 'from');
    for (const q of opts.points || []) if (!opts.from || dist(q, opts.from) > 1e-6) consider(q, 'point');
    if (!lines.length) return null;
    lines.sort((a, b) => a.d - b.d);
    // two lines that cross near the pointer: their crossing
    let best = null;
    for (let i = 0; i < lines.length; i++) for (let j = i + 1; j < lines.length; j++) {
      const a = lines[i], b = lines[j], den = a.u[0] * b.u[1] - a.u[1] * b.u[0];
      if (Math.abs(den) < 1e-9) continue;
      const t = ((b.q[0] - a.q[0]) * b.u[1] - (b.q[1] - a.q[1]) * b.u[0]) / den;
      const x = [a.q[0] + a.u[0] * t, a.q[1] + a.u[1] * t], d = dist(x, c);
      if (d <= tol * 1.5 && (!best || d < best.d)) best = { pt: x, d, used: [a, b] };
    }
    if (best) return { pt: best.pt, lines: best.used.map((l) => [l.q[0], l.q[1], best.pt[0], best.pt[1]]), cross: true };
    // one line: a point's alignment before the run's own ray (ortho and polar do that already)
    const one = lines.find((l) => l.kind === 'point') || lines[0];
    return { pt: one.foot, lines: [[one.q[0], one.q[1], one.foot[0], one.foot[1]]], cross: false };
  }

  /* A run from `from` to `to` square to the drawing angle `base`: the bend between them, as [] when they line
     up already, else [[x, y]]. It goes on in the direction `prev` ([dx, dy], the run's last leg) when that is
     one of the two legs, so the bend is the only fitting; else it takes the longer leg first. `flip` takes the
     other bend. */
  function route(from, to, opts = {}) {
    const b = (opts.base || 0) * Math.PI / 180, ux = [Math.cos(b), Math.sin(b)], uy = [-Math.sin(b), Math.cos(b)];
    const dx = (to[0] - from[0]) * ux[0] + (to[1] - from[1]) * ux[1], dy = (to[0] - from[0]) * uy[0] + (to[1] - from[1]) * uy[1];
    if (Math.abs(dx) < 1e-6 || Math.abs(dy) < 1e-6) return [];
    let xFirst = Math.abs(dx) >= Math.abs(dy);
    if (opts.prev && Math.hypot(opts.prev[0], opts.prev[1]) > 1e-9) {
      const L = Math.hypot(opts.prev[0], opts.prev[1]), px = (opts.prev[0] * ux[0] + opts.prev[1] * ux[1]) / L, py = (opts.prev[0] * uy[0] + opts.prev[1] * uy[1]) / L;
      if (Math.abs(px) > 0.999 && Math.sign(px) === Math.sign(dx)) xFirst = true;
      else if (Math.abs(py) > 0.999 && Math.sign(py) === Math.sign(dy)) xFirst = false;
    }
    if (opts.flip) xFirst = !xFirst;
    return [xFirst ? [from[0] + ux[0] * dx, from[1] + ux[1] * dx] : [from[0] + uy[0] * dy, from[1] + uy[1] * dy]];
  }

  // ---- editing (each changes the state in place and returns what it made) --------------------------------
  function addNode(state, pt, z = 0) { const id = fresh(state, 'n'); state.nodes[id] = { x: pt[0], y: pt[1], z }; return id; }
  function addRun(state, a, b, pts = []) { const id = fresh(state, 'r'); state.runs[id] = { a, b, pts: pts.map((p) => [p[0], p[1]]) }; return id; }

  // Split run `id` at the point `pt` on its segment `seg` (0 the first): a new node there, and the far part a
  // run of its own, which keeps the run's note. Returns the new node, or an existing one when pt is an end.
  function splitRun(state, id, seg, pt) {
    const r = state.runs[id], a = state.nodes[r.a];
    const pts = path(state, id, r.a);
    if (dist(pt, pts[0]) < 1e-6) return r.a;
    if (dist(pt, pts[pts.length - 1]) < 1e-6) return r.b;
    const z = a.z || 0, n = addNode(state, pt, z);
    const before = r.pts.slice(0, seg), after = r.pts.slice(seg);
    // a bend the point lands on is not kept twice
    const keep = (ps) => ps.filter((p) => dist(p, pt) > 1e-6);
    const b = r.b;
    r.b = n; r.pts = keep(before);
    const id2 = addRun(state, n, b, keep(after));
    if (r.note) state.runs[id2].note = r.note;
    delete r.L; delete r.lbl;
    return n;
  }
  // Split run `id` at one of its bends (its i-th point).
  function splitAtBend(state, id, i) { return splitRun(state, id, i + 1, state.runs[id].pts[i]); }

  // Take a node away, with the runs that end at it and what stands on it.
  function deleteNode(state, id) {
    for (const [rid, r] of Object.entries(state.runs)) if (r.a === id || r.b === id) delete state.runs[rid];
    for (const [u, x] of Object.entries(state.units)) if (x.node === id) delete state.units[u];
    for (const [e, x] of Object.entries(state.evaps)) if (x.node === id) { state.unplaced.push({ tag: x.tag, Q: x.Q }); delete state.evaps[e]; }
    delete state.nodes[id];
    prune(state);
  }
  // Take a run away; nodes left with nothing on them go too.
  function deleteRun(state, id) { delete state.runs[id]; prune(state); }
  function prune(state) {
    const used = new Set();
    for (const r of Object.values(state.runs)) { used.add(r.a); used.add(r.b); }
    for (const x of [...Object.values(state.units), ...Object.values(state.evaps)]) used.add(x.node);
    for (const id of Object.keys(state.nodes)) if (!used.has(id)) delete state.nodes[id];
  }
  // A node of two plan runs (no tee, nothing on it) joined back into one run with a bend there.
  function mergeAt(state, id) {
    const rs = Object.keys(state.runs).filter((r) => state.runs[r].a === id || state.runs[r].b === id);
    if (rs.length !== 2 || [...Object.values(state.units), ...Object.values(state.evaps)].some((x) => x.node === id)) return false;
    const [r1, r2] = rs;
    if (runGeometry(state, r1).riser || runGeometry(state, r2).riser) return false;
    const p1 = path(state, r1, state.runs[r1].a === id ? state.runs[r1].b : state.runs[r1].a);   // ends at id
    const p2 = path(state, r2, id);                                                              // starts at id
    const a = state.runs[r1].a === id ? state.runs[r1].b : state.runs[r1].a, b = state.runs[r2].a === id ? state.runs[r2].b : state.runs[r2].a;
    state.runs[r1] = { ...state.runs[r1], a, b, pts: [...p1.slice(1, -1), p1[p1.length - 1], ...p2.slice(1, -1)] };
    delete state.runs[r1].L; delete state.runs[r1].lbl;
    delete state.runs[r2];
    delete state.nodes[id];
    return r1;
  }
  // A riser from node `id`: a node `dz` ft above (below, if negative) at the same point, and the run up to it.
  function addRiser(state, id, dz) {
    const n = state.nodes[id], top = addNode(state, [n.x, n.y], (n.z || 0) + dz);
    return { node: top, run: addRun(state, id, top) };
  }
  function placeUnit(state, node, name) {
    const id = fresh(state, 'u');
    state.units[id] = { name: name || `CU-${Object.keys(state.units).length + 1}`, node, o: {} };
    return id;
  }
  function placeEvap(state, node, tag, Q) {
    const id = fresh(state, 'e');
    state.evaps[id] = { tag: tag || `E-${Object.keys(state.evaps).length + 1}`, node, Q: Q || { v: 0, u: 'BTU/h' } };
    return id;
  }
  function moveNode(state, id, pt) {
    const n = state.nodes[id];
    // a riser's two ends move together
    for (const [oid, o] of Object.entries(state.nodes)) if (oid !== id && Math.abs(o.x - n.x) < 1e-6 && Math.abs(o.y - n.y) < 1e-6) { o.x = pt[0]; o.y = pt[1]; }
    n.x = pt[0]; n.y = pt[1];
  }

  // ---- box selection ----------------------------------------------------------------------------
  /* What a box from (x1, y1) to (x2, y2) selects, as in CAD: a window (crossing false) takes the nodes inside it
     and the runs wholly inside it; a crossing box also takes the runs it touches. {nodes, runs}: ids. A unit or
     an evaporator goes with its node. */
  function boxSelect(state, x1, y1, x2, y2, crossing) {
    const lo = [Math.min(x1, x2), Math.min(y1, y2)], hi = [Math.max(x1, x2), Math.max(y1, y2)];
    const inside = (p) => p[0] >= lo[0] && p[0] <= hi[0] && p[1] >= lo[1] && p[1] <= hi[1];
    const corners = [[lo[0], lo[1]], [hi[0], lo[1]], [hi[0], hi[1]], [lo[0], hi[1]]];
    const cuts = (p, q) => inside(p) || inside(q) || corners.some((c, i) => intersect(p, q, c, corners[(i + 1) % 4]));
    const nodes = byAge(state.nodes).filter((id) => inside(xy(state.nodes[id])));
    const runs = byAge(state.runs).filter((id) => {
      const r = state.runs[id];
      if (!state.nodes[r.a] || !state.nodes[r.b]) return false;
      const pts = path(state, id, r.a);
      if (pts.every(inside)) return true;
      if (!crossing) return false;
      for (let i = 1; i < pts.length; i++) if (cuts(pts[i - 1], pts[i])) return true;
      return pts.length === 2 && dist(pts[0], pts[1]) < 1e-9 && inside(pts[0]);
    });
    return { nodes, runs };
  }
  /* Move a selection by (dx, dy) page points: its nodes (with a riser stacked on one), the bends of its runs,
     and the bends of runs it holds both ends of; a run with one end in it keeps its bends. Pinned labels of
     the runs that move go with them. */
  function moveSet(state, sel, dx, dy) {
    const ids = new Set(sel.nodes);
    for (const id of sel.nodes) {
      const n = state.nodes[id];
      if (n) for (const [o, m] of Object.entries(state.nodes)) if (Math.abs(m.x - n.x) < 1e-6 && Math.abs(m.y - n.y) < 1e-6) ids.add(o);
    }
    for (const r of sel.runs) { const run = state.runs[r]; if (run) { ids.add(run.a); ids.add(run.b); } }
    for (const id of ids) if (state.nodes[id]) { state.nodes[id].x += dx; state.nodes[id].y += dy; }
    for (const [id, r] of Object.entries(state.runs)) {
      if (!(sel.runs.includes(id) || (ids.has(r.a) && ids.has(r.b)))) continue;
      r.pts = r.pts.map((p) => [p[0] + dx, p[1] + dy]);
      if (r.lbl) r.lbl = { x: r.lbl.x + dx, y: r.lbl.y + dy };
    }
  }
  // Delete a selection: its runs, then its nodes (an evaporator on one goes back to place).
  function deleteSet(state, sel) {
    for (const r of sel.runs) delete state.runs[r];
    for (const n of sel.nodes) if (state.nodes[n]) deleteNode(state, n);
    prune(state);
  }

  // ---- loads ---------------------------------------------------------------------------------------
  const HEAD = {
    tag: /^(tag|name|case|evap(orator)?|fixture|coil|mark|id|item)\b/i,
    load: /^(load|btu|mbh|capacity|cap|w$|kw|watts|heat|q\b|tr$|tons?)/i,
    unit: /^(unit|system|circuit|cu|condensing|rack)\b/i,
  };
  // The unit a header or a cell names for loads, as LOADS spells it, or null.
  function loadUnit(s) {
    const t = String(s || '').toLowerCase().replace(/\s+/g, '');
    if (/mbh|kbtu\/?h(r|our)?/.test(t)) return 'MBH';
    if (/btu\/?h|btuh|btu\/hr|btu$/.test(t)) return 'BTU/h';
    if (/kw/.test(t)) return 'kW';
    if (/\bw\b|watts?|^w$|\(w\)/.test(t)) return 'W';
    if (/tons?|\btr\b|^tr$|\(tr\)/.test(t)) return 'TR';
    return null;
  }
  /* A table of loads pasted from a spreadsheet, a Markdown table or CSV: {rows: [{tag, Q, unit}], columns,
     errors, kind} or {error}. Its columns are found by their header (tag, load, unit: the compressor unit);
     with no header, the first text column is the tag and the first number column the load. A load's unit
     comes from its cell (12.4 kBtu/h), else a column of units beside it (MBH), else its header (Load (MBH)),
     else BTU/h. */
  function parseLoads(text) {
    const tbl = Paste.parseTable(text);
    if (!tbl) return { error: 'That is not a table: copy two columns or more (a tag and a load) from a spreadsheet' };
    const rows = tbl.rows.map((r) => r.map((c) => String(c).trim())).filter((r) => r.some((c) => c));
    if (!rows.length) return { error: 'The table is empty' };
    const isNum = (c) => { const v = Paste.cellValue(c); return v && !v.empty; };
    const width = Math.max(...rows.map((r) => r.length));
    const head = rows[0], hasHead = !head.some(isNum) && rows.length > 1;
    const columns = { tag: -1, load: -1, unit: -1, per: -1 };
    const body0 = hasHead ? rows.slice(1) : rows;
    // a column of load units (MBH, BTU/h, kW...) beside the loads: each row's unit
    for (let i = 0; i < width && columns.per < 0; i++) { const cs = body0.map((r) => r[i]).filter(Boolean); if (cs.length && cs.every((c) => !isNum(c) && loadUnit(c))) columns.per = i; }
    if (hasHead) head.forEach((h, i) => { if (i !== columns.per) for (const k of ['tag', 'load', 'unit']) if (columns[k] < 0 && HEAD[k].test(h.replace(/^[^\w]+/, ''))) { columns[k] = i; break; } });
    const body = hasHead ? rows.slice(1) : rows;
    const numCol = (i) => body.filter((r) => r[i]).length && body.filter((r) => r[i]).every((r) => isNum(r[i]));
    if (columns.load < 0) for (let i = 0; i < width; i++) if (i !== columns.tag && i !== columns.unit && i !== columns.per && numCol(i)) { columns.load = i; break; }
    if (columns.tag < 0) for (let i = 0; i < width; i++) if (i !== columns.load && i !== columns.unit && i !== columns.per && !numCol(i)) { columns.tag = i; break; }
    if (columns.tag < 0 || columns.load < 0) return { error: 'The table needs a column of tags and a column of loads' };
    const headUnit = hasHead ? loadUnit(head[columns.load]) : null;
    const out = [], errors = [];
    body.forEach((r, i) => {
      const tag = r[columns.tag] || '', v = Paste.cellValue(r[columns.load] || '');
      const line = i + (hasHead ? 2 : 1);
      if (!tag) { errors.push(`Row ${line}: no tag`); return; }
      if (!v || v.empty) { errors.push(`Row ${line} (${tag}): no load`); return; }
      const u = loadUnit(v.unit) || (v.unit ? null : (columns.per >= 0 && loadUnit(r[columns.per])) || headUnit || 'BTU/h');
      if (!u) { errors.push(`Row ${line} (${tag}): unknown unit ${v.unit}`); return; }
      out.push({ tag, Q: { v: +v.num, u }, unit: columns.unit >= 0 ? r[columns.unit] || '' : '' });
    });
    return { rows: out, columns, errors, kind: tbl.kind, header: hasHead };
  }
  /* The pasted loads into the drawing, by tag (case and spaces aside): an evaporator on the drawing takes its
     new load; a tag not on it goes to the unplaced list (or updates its entry there). Returns {updated,
     added, missing: the drawing's tags the paste left out}. */
  function mergeLoads(state, rows) {
    const k = (t) => String(t).trim().toLowerCase().replace(/\s+/g, ' ');
    const placed = new Map(Object.entries(state.evaps).map(([id, e]) => [k(e.tag), id]));
    const waiting = new Map(state.unplaced.map((u, i) => [k(u.tag), i]));
    const seen = new Set(), res = { updated: 0, added: 0, missing: [] };
    for (const r of rows) {
      const key = k(r.tag);
      seen.add(key);
      if (placed.has(key)) { state.evaps[placed.get(key)].Q = { ...r.Q }; res.updated++; }
      else if (waiting.has(key)) { state.unplaced[waiting.get(key)].Q = { ...r.Q }; res.updated++; }
      else { state.unplaced.push({ tag: r.tag, Q: { ...r.Q } }); waiting.set(key, state.unplaced.length - 1); res.added++; }
    }
    res.missing = Object.values(state.evaps).filter((e) => !seen.has(k(e.tag))).map((e) => e.tag);
    return res;
  }

  // ---- an example to start from: a unit on a mezzanine, a tee, and a riser down to two evaporators ----------
  function example() {
    const s = blank(), ft = PT / s.page.scale;   // points per ft
    const P = (x, y) => [600 + x * ft, 700 - y * ft];
    const u = addNode(s, P(0, 0)), t1 = addNode(s, P(30, 0)), e1 = addNode(s, P(30, -18.5));
    const r0 = addNode(s, P(45, 15)), r1 = addRiser(s, r0, -10).node, e2 = addNode(s, P(45, 27.5), -10), e3 = addNode(s, P(67, 15), -10);
    addRun(s, u, t1);
    addRun(s, t1, e1);
    addRun(s, t1, r0, [P(30, 15)]);
    // the riser was made first; it goes after the run that reaches it
    const riser = Object.keys(s.runs).find((id) => s.runs[id].b === r1);
    const rr = s.runs[riser]; delete s.runs[riser]; s.runs[riser] = rr;
    addRun(s, r1, e2);
    addRun(s, r1, e3);
    placeUnit(s, u, 'CU-1');
    placeEvap(s, e1, 'MT-1', { v: 12400, u: 'BTU/h' });
    placeEvap(s, e2, 'MT-2', { v: 8000, u: 'BTU/h' });
    placeEvap(s, e3, 'MT-3', { v: 15500, u: 'BTU/h' });
    return normalize(JSON.parse(JSON.stringify(s)));
  }

  const api = { PT, FITTINGS, BASES, ACR, SETTINGS, UNITS, UNIT_LABEL, LOADS, blank, normalize, byAge, path, planLength, runGeometry, runLength, analyze,
    unitName, evapName, load, setting, outputs, flatten, results, FLAGS, ERRORS, flagText, fraction, sizeText, feet, label, labelText, labelSvg, anchor, layout,
    placeLabels, leaderSvg, overlay, draw, fmt, fmtLoad, parseLength, typedPoint, constrain, nearestOn, snap, track, route, addNode, addRun, splitRun, splitAtBend,
    deleteNode, deleteRun, prune, mergeAt, addRiser, placeUnit, placeEvap, moveNode, boxSelect, moveSet, deleteSet, loadUnit, parseLoads, mergeLoads, example, num, ftPerPt, symR };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.RefPipe = api;
})(typeof window !== 'undefined' ? window : globalThis);
