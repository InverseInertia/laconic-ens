// Run with: node tests/test_refpipe.js
// The refpipe plugin's model (plugins/refpipe/refpipe.js): the walk from each unit, the lines it writes into
// the sheet, the sheet's values matched back to the runs, the labels, typed input and snaps, the editing
// helpers, and pasted load schedules.
const assert = require('assert');
const P = require('../plugins/refpipe/refpipe.js');
let n = 0;
const eq = (a, b, label) => { assert.deepStrictEqual(a, b, label); n++; };
const ok = (v, label) => { assert.ok(v, label); n++; };
const near = (a, b, label, tol = 1e-9) => { assert.ok(Math.abs(a - b) <= tol, `${label}: ${a} is not ${b}`); n++; };

// A drawing at the default 8 ft per inch (9 points a foot): a unit at the origin and runs through `legs`
// (lists of [x, y] in ft, y up) to evaporators at their ends.
const FT = P.PT / 8;
const at = ([x, y]) => [400 + x * FT, 400 - y * FT];
function drawing(legs, loads = []) {
  const s = P.blank();
  const u = P.addNode(s, at([0, 0]));
  P.placeUnit(s, u);
  legs.forEach((pts, i) => {
    const end = P.addNode(s, at(pts[pts.length - 1]));
    P.addRun(s, u, end, pts.slice(0, -1).map(at));
    P.placeEvap(s, end, `E${i + 1}`, { v: loads[i] ?? 10000, u: 'BTU/h' });
  });
  return s;
}

// --- the walk: lengths, fittings, the path matrix -------------------------------------------------
{
  const s = P.example(), net = P.analyze(s);
  eq(net.errors, [], 'the example has no errors');
  eq(net.warnings, [], 'nor warnings');
  eq(net.order.map((id) => net.runs[id].L), [30, 18.5, 30, 10, 12.5, 22], 'runs in walk order, lengths in ft (a riser its rise)');
  eq(net.order.map((id) => net.runs[id].riser), [false, false, false, true, false, false], 'the riser is the run whose ends share a point');
  eq(net.A, [[1, 1, 1], [1, 0, 0], [0, 1, 1], [0, 1, 1], [0, 1, 0], [0, 0, 1]], 'A: which runs feed which evaporator');
  eq(net.order.map((id) => net.runs[id].Lcrit), [92, 48.5, 92, 92, 82.5, 92], 'L_crit: the longest path through each run');
  eq(net.order.map((id) => net.runs[id].n), [[0, 0, 0, 0], [0, 0, 0, 1], [1, 0, 0, 1], [1, 0, 0, 0], [0, 0, 0, 1], [0, 0, 0, 1]],
    'fittings: the tee branches and the elbows at the top and the foot of the riser');
}
{
  // a 90° bend, a 45° bend, a near reversal (two 90s), and a slight jog (no fitting)
  const s = drawing([[[20, 0], [20, 20]], [[0, -20], [20, -40]], [[-20, 0], [-1, -2]], [[0, 30], [1, 60]]]);
  const net = P.analyze(s);
  const byEnd = Object.fromEntries(net.order.map((id) => [s.evaps[Object.keys(s.evaps).find((e) => s.evaps[e].node === s.runs[id].b)].tag, net.runs[id].n]));
  eq(byEnd.E1, [1, 0, 0, 0], 'a right angle is a 90° elbow');
  eq(byEnd.E2, [0, 1, 0, 0], 'a 45° turn a 45° elbow');
  eq(byEnd.E3, [2, 0, 0, 0], 'a turn past 135° two 90s');
  eq(byEnd.E4, [0, 0, 0, 0], 'a jog under 22.5° nothing');
  near(net.runs[net.order[0]].L, 40, 'a run\'s length follows its bends');
}
{
  // an evaporator a run goes on from, and a unit reached from another unit, are errors
  const s = drawing([[[20, 0]]]);
  const e = Object.values(s.evaps)[0].node;
  const far = P.addNode(s, at([40, 0]));
  P.addRun(s, e, far);
  ok(P.analyze(s).errors.some((x) => /must end its run/.test(x.msg)), 'a run on from an evaporator is an error');
  const s2 = drawing([[[20, 0]]]);
  const u2 = P.addNode(s2, at([0, 30]));
  P.placeUnit(s2, u2);
  P.addRun(s2, Object.values(s2.units)[0].node, u2);
  ok(P.analyze(s2).errors.some((x) => /must not join another/.test(x.msg)), 'two units joined is an error');
  const s3 = drawing([[[20, 0]]], [0]);
  ok(P.analyze(s3).warnings.some((x) => /has no load/.test(x.msg)), 'an evaporator with no load is a warning');
}

// --- the lines written into the sheet ----------------------------------------------------------------
{
  const s = P.example(), out = P.outputs(s, P.analyze(s));
  eq(out['L!'], "[30; 18.5; 30; 10; 12.5; 22] * 'ft", 'L!');
  eq(out['Q!'], "[12400; 8000; 15500] * 'BTU / 'hour", 'loads in BTU/h');
  eq(out['SST!'], "[20 'degF]", 'temperatures one by one (offset units do not scale)');
  eq(out['ΔT_s!'], "[2] * 'delta_degF", 'budgets as differences');
  eq(out['v_sr!'], "[1000] * 'ft / 'min", 'velocities');
  eq(out['v_lmax!'], "[300] * 'ft / 'min", 'the liquid line\'s maximum velocity, which sizes it');
  eq('ΔT_l!' in out, false, 'and no liquid budget');
  s.units[Object.keys(s.units)[0]].o = { SST: { v: -7, u: 'degC' } };
  near(parseFloat(P.outputs(s, P.analyze(s))['SST!'].slice(1)), 19.4, 'a unit\'s own setting, converted', 1e-6);
  s.evaps[Object.keys(s.evaps)[0]].Q = { v: 3, u: 'MBH' };
  eq(P.outputs(s, P.analyze(s))['Q!'], "[3000; 8000; 15500] * 'BTU / 'hour", 'MBH converted');
  const bad = P.example();
  P.addRun(bad, Object.values(bad.evaps)[0].node, P.addNode(bad, [10, 10]));
  eq(Object.keys(P.outputs(bad, P.analyze(bad))).sort(), ['fluid!', 'sct_basis!', 'sst_basis!'], 'with an error only the settings are written');
}

// --- the sheet's values back, labels -------------------------------------------------------------------
{
  const s = P.example(), net = P.analyze(s);
  const inputs = [{ name: 'k_l', mag: [[3], [2], [3], [3], [2], [2]], unit: '' }, { name: 'k_s', mag: [[7], [4], [6], [6], [4], [5]], unit: '' },
    { name: 'flag_s', mag: [[0], [0], [0], [2], [0], [0]], unit: '' }, { name: 'm_e', mag: [[176], [114], [221]], unit: 'lbm/hr' },
    { name: 'refrigerants', names: ['R448A', 'R454C'] }, { name: 'k_l_short', mag: [[1]], unit: '' }];
  const res = P.results(inputs, net);
  ok(res.ok, 'sized');
  eq(res.refrigerants, ['R448A', 'R454C'], 'the refrigerants by name');
  eq(res.runs[net.order[3]].fs, 2, 'flags matched to their run');
  eq(res.evaps[net.evaps[2]].m, 221, 'evaporator values to theirs');
  eq(P.results([{ name: 'k_l', mag: [[3]], unit: '' }], net).ok, false, 'values a drawing behind are left out');
  eq(P.labelText(P.label(s, net, res, net.order[0])), 'ft:30\' (1/2"- 1-1/8")', 'a label');
  eq(P.labelText(P.label(s, net, res, net.order[1])), 'ft:19\' (3/8"- 5/8")', 'lengths round up');
  eq(P.labelText(P.label(s, net, res, net.order[3])), 'Vertical ft:10\' (1/2"- 7/8")', 'a riser\'s label');
  eq(P.labelText(P.label(s, net, P.results([], net), net.order[0])), 'ft:30\' (?"- ?")', 'unsized');
  eq([P.feet(30), P.feet(30.0001), P.feet(18.5)], [30, 31, 19], 'feet round up');
  eq(P.flagText(3), ['under its minimum velocity', 'sized for oil return (the velocity wins over the budget)'], 'flags as text');
  eq(P.flagText(4, 'l'), ['every size is faster than its maximum velocity'], 'no liquid size: none is slow enough');
  eq(P.flagText(24, 'l'), ['its held size breaks a limit', 'faster than its maximum velocity: liquid hammer when a valve shuts'], 'liquid hammer');
  eq(P.ERRORS & 1, 0, 'under a minimum velocity is a warning');
  const svg = P.labelSvg(P.label(s, net, res, net.order[0]), 0, 0, 6, '#d40000', 'stack');
  ok(svg.svg.includes('>1<') && svg.svg.includes('>8<') && svg.svg.includes('<line'), 'stacked fractions');
  ok(svg.w > 30 && svg.w < 50, `a label's width follows its text (${svg.w})`);
  const ov = P.overlay(s, net, res);
  ok(ov.svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" width="2592pt" height="1728pt" viewBox="0 0 2592 1728">'), 'the overlay is the page');
  ok(['runs', 'risers', 'leaders', 'labels'].every((g) => ov.svg.includes(`<g id="${g}">`)) && !ov.svg.includes('id="equipment"'), 'grouped, without the equipment');
  s.style.symbols = true;
  ok(P.overlay(s, net, res).svg.includes('<g id="equipment">'), 'or with it');
  const placed = P.placeLabels(s, net, res);
  for (let i = 0; i < placed.length; i++) for (let j = i + 1; j < placed.length; j++) {
    const a = placed[i], b = placed[j];
    ok(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y, `labels ${i} and ${j} do not overlap`);
  }
}

// --- risers on the overlay go over the equipment --------------------------------------------------------
{
  const s = P.example(); s.style.symbols = true;
  const net = P.analyze(s), ov = P.overlay(s, net, null).svg;
  ok(ov.indexOf('<g id="risers">') > ov.indexOf('<g id="equipment">'), 'a riser at a unit or an evaporator is not covered by its symbol');
  ok(/<g id="risers"><circle/.test(ov), 'and the example has one');
}

// --- runs without a label (a case's own take-off) ------------------------------------------------------
{
  const s = P.example(), net = P.analyze(s), last = net.order[5];
  const res = P.results([{ name: 'k_l', mag: [[3], [2], [3], [3], [2], [2]], unit: '' }, { name: 'k_s', mag: [[7], [4], [6], [6], [4], [5]], unit: '' }], net);
  const before = P.outputs(s, net);
  const lines = (svg) => (svg.match(/<polyline/g) || []).length;
  const drawn = lines(P.overlay(s, net, res).svg);
  s.runs[last].nolabel = true;
  const net2 = P.analyze(s);
  eq(P.outputs(s, net2), before, 'a run without a label is sized all the same');
  eq(P.placeLabels(s, net2, res).map((it) => it.id).includes(last), false, 'and has no label');
  eq(lines(P.overlay(s, net2, res).svg), drawn, 'every pipe still on the overlay');
  ok(P.overlay(s, net2, res).svg.includes(P.path(s, last, s.runs[last].a).map((p) => p.map((v) => +v.toFixed(2)).join(',')).join(' ')), 'its pipe drawn');
  eq(P.normalize({ ...s, runs: { r1: { a: 'n1', b: 'n2', pts: [], hide: true } } }).runs.r1, { a: 'n1', b: 'n2', pts: [], nolabel: true }, 'its old name carried over');
}

// --- typed input, aids and snaps ----------------------------------------------------------------------
{
  eq([P.parseLength("12'6\""), P.parseLength("12'-6 1/2\""), P.parseLength('150"'), P.parseLength('12'), P.parseLength('-10\'')], [12.5, 12 + 6.5 / 12, 12.5, 12, -10], 'lengths in ft and inches');
  near(P.parseLength('3.048m'), 10, 'metres', 1e-9);
  near(P.parseLength('304.8 mm'), 1, 'millimetres', 1e-9);
  eq([P.parseLength('x'), P.parseLength(''), P.parseLength('6"7')], [null, null, null], 'not lengths');
  const s = P.blank();
  eq(P.typedPoint(s, [0, 0], '@10,5'), [90, -45], '@dx,dy: y up on the plan');
  const p = P.typedPoint(s, [0, 0], '@9<90');
  near(p[0], 0, '@L<angle x', 1e-9); near(p[1], -81, '@L<angle y', 1e-9);
  eq(P.typedPoint(s, [0, 0], '18', 0), [162, 0], 'a length along the pointer');
  eq(P.typedPoint(s, [0, 0], '18', null), null, 'with no direction, none');
  eq(P.constrain([0, 0], [100, 3], { polar: true, inc: 45 }), [100, 0], 'polar holds near an increment');
  eq(P.constrain([0, 0], [100, 30], { polar: true, inc: 45 }), [100, 30], 'and not away from one');
  eq(P.constrain([0, 0], [100, 30], { ortho: true }), [100, 0], 'ortho always');
  const r = P.constrain([0, 0], [100, 30], { ortho: true, base: 30 });
  near(Math.atan2(-r[1], r[0]) * 180 / Math.PI, -30, 'ortho from the drawing angle', 1e-9);
  const d = drawing([[[20, 0], [20, 20]]]);
  const bend = at([20, 0]), mid = at([10, 0]);
  eq(P.snap(d, [bend[0] + 1, bend[1] + 1], 4).kind, 'end', 'a bend');
  eq(P.snap(d, [mid[0] + 1, mid[1] + 1], 4).kind, 'mid', 'a midpoint');
  eq(P.snap(d, at([0, 0]), 4).kind, 'node', 'a node first');
  eq(P.snap(d, at([5, 0.2]), 4).kind, 'near', 'else the nearest point on a run');
  eq(P.snap(d, at([50, 50]), 4), null, 'nothing far away');
  eq(P.snap(d, at([5, 0]), 4, { from: at([5, 10]) }).kind, 'perp', 'the foot of a perpendicular');
}

// --- routing and tracking ---------------------------------------------------------------------------
{
  eq(P.route([0, 0], [100, 50]), [[100, 0]], 'square to the evaporator: the longer leg first');
  eq(P.route([0, 0], [100, 50], { flip: true }), [[0, 50]], 'Tab takes the other bend');
  eq(P.route([0, 0], [100, 50], { prev: [0, 10] }), [[0, 50]], 'going on the way the run already goes');
  eq(P.route([0, 0], [100, 50], { prev: [0, -10] }), [[100, 0]], 'but not back on itself');
  eq(P.route([0, 0], [100, 0]), [], 'lined up already: no bend');
  const r = P.route([0, 0], [100, 100], { base: 45 });
  eq(r, [], 'square to a drawing angle of 45°, a diagonal is lined up');
  const r2 = P.route([0, 0], [100, 0], { base: 30 })[0];
  near(Math.atan2(r2[1], r2[0]) * 180 / Math.PI, 30, 'and the bend is on its axes', 1e-9);
  const t = P.track([100, 52], 5, { points: [[0, 50]], from: [100, 0], ortho: true });
  eq([t.pt, t.cross], [[100, 50], true], 'tracking: the run\'s ray crosses the evaporator\'s level');
  eq(P.track([60, 47], 5, { points: [[0, 50]], ortho: true }).pt, [60, 50], 'one alignment: onto it');
  eq(P.track([60, 30], 5, { points: [[0, 50]], ortho: true }), null, 'none near');
  const pp = P.track([50, 52], 5, { points: [[0, 0]], inc: 45 }).pt;
  near(pp[0], 51, 'polar directions too', 1e-9); near(pp[1], 51, 'on the 45° line', 1e-9);
}

// --- editing ------------------------------------------------------------------------------------------
{
  const s = drawing([[[20, 0], [20, 20]]]);
  const id = Object.keys(s.runs)[0];
  const m = P.splitRun(s, id, 0, at([10, 0]));
  eq(Object.keys(s.runs).length, 2, 'split in two');
  eq(P.analyze(s).order.map((r) => P.analyze(s).runs[r].L), [10, 30], 'at the point');
  eq(P.mergeAt(s, m), id, 'and joined back');
  eq(P.analyze(s).runs[id].L, 40, 'to its length');
  eq(s.runs[id].pts, [at([10, 0]), at([20, 0])], 'the join a bend now');
  const b = P.splitAtBend(s, id, 1);
  eq([s.nodes[b].x, s.nodes[b].y], at([20, 0]), 'split at a bend');
  const top = P.addRiser(s, b, 12);
  eq([s.nodes[top.node].z, s.nodes[top.node].x], [12, s.nodes[b].x], 'a riser 12 ft up from the node');
  P.moveNode(s, b, [0, 0]);
  eq([s.nodes[top.node].x, s.nodes[top.node].y], [0, 0], 'a riser\'s ends move together');
  const e = Object.values(s.evaps)[0];
  P.deleteNode(s, e.node);
  eq([Object.keys(s.evaps).length, s.unplaced.map((u) => u.tag)], [0, ['E1']], 'an evaporator\'s node deleted puts it back to place');
  const before = Object.keys(s.nodes).length;
  P.deleteRun(s, Object.keys(s.runs).find((r) => !s.runs[r].pts.length && s.nodes[s.runs[r].a].x === s.nodes[s.runs[r].b].x));
  ok(Object.keys(s.nodes).length < before, 'nodes left with nothing go with their run');
}

// --- box selection ---------------------------------------------------------------------------------
{
  const s = drawing([[[20, 0], [20, 20]], [[0, -20]]]);   // E1 round a bend up and right, E2 straight down
  const [r1, r2] = P.byAge(s.runs);
  const box = (x1, y1, x2, y2, c) => { const a = at([x1, y1]), b = at([x2, y2]); return P.boxSelect(s, a[0], a[1], b[0], b[1], c); };
  eq(box(-5, 5, 25, 25, false), { nodes: [s.runs[r1].b], runs: [] }, 'a window takes the nodes inside it, and only runs wholly inside');
  eq(box(-5, 5, 25, 25, true).runs, [r1], 'a crossing box takes the runs it touches too');
  eq(box(-5, -25, 25, 25, false).runs, [r1, r2], 'everything inside');
  eq(box(30, 30, 40, 40, true), { nodes: [], runs: [] }, 'nothing there');
  const before = JSON.parse(JSON.stringify(s));
  P.moveSet(s, { nodes: [], runs: [r1] }, 9, -9);
  eq(s.runs[r1].pts, before.runs[r1].pts.map(([x, y]) => [x + 9, y - 9]), 'a run moved takes its bends');
  eq([s.nodes[s.runs[r1].a].x, s.nodes[s.runs[r1].b].y], [before.nodes[before.runs[r1].a].x + 9, before.nodes[before.runs[r1].b].y - 9], 'and its ends');
  eq(s.runs[r2].pts, [], 'a run with one end moved keeps its own bends (none here)');
  P.deleteSet(s, { nodes: [s.runs[r2].b], runs: [r2] });
  eq([Object.keys(s.runs), s.unplaced.map((u) => u.tag)], [[r1], ['E2']], 'deleted: the run, and its evaporator back to place');
}

// --- loads ----------------------------------------------------------------------------------------------
{
  const r = P.parseLoads('Tag\tLoad\tUnit\nMT-1\t12.4\tMBH\nMT-2\t8000\t\nbad\tx\t');
  eq(r.rows.map((x) => [x.tag, x.Q]), [['MT-1', { v: 12.4, u: 'MBH' }], ['MT-2', { v: 8000, u: 'BTU/h' }]], 'a column of units beside the loads');
  eq(r.errors, ['Row 4 (bad): no load'], 'a row without a load is skipped, and said');
  const h = P.parseLoads('Case\tLoad (MBH)\tSystem\nMT-1\t12.4\tCU-1\nLT-2\t9\tCU-2');
  eq(h.rows.map((x) => [x.tag, x.Q.u, x.unit]), [['MT-1', 'MBH', 'CU-1'], ['LT-2', 'MBH', 'CU-2']], 'the unit in the header; the compressor unit column');
  eq(P.parseLoads('MT-1\t12400\nMT-2\t3 kW').rows.map((x) => x.Q), [{ v: 12400, u: 'BTU/h' }, { v: 3, u: 'kW' }], 'no header: BTU/h, or the cell\'s unit');
  eq(P.parseLoads('| Tag | BTU/h |\n|---|---|\n| A | 1000 |').rows.map((x) => x.tag), ['A'], 'a Markdown table');
  ok(P.parseLoads('just words').error, 'not a table');
  const s = drawing([[[20, 0]], [[0, 20]]]);
  const m = P.mergeLoads(s, P.parseLoads('Tag\tLoad\ne1\t5\nE3\t7').rows);
  eq([m.updated, m.added, m.missing], [1, 1, ['E2']], 'merged by tag, case aside');
  eq(Object.values(s.evaps)[0].Q, { v: 5, u: 'BTU/h' }, 'the placed one updated');
  eq(s.unplaced, [{ tag: 'E3', Q: { v: 7, u: 'BTU/h' } }], 'the new one to place');
  eq(P.mergeLoads(s, [{ tag: 'e3', Q: { v: 8, u: 'MBH' } }]).updated, 1, 'an unplaced one updated too');
}

// --- the state through the sheet ------------------------------------------------------------------------
{
  const s = P.example();
  const back = P.normalize(JSON.parse(JSON.stringify(s)));
  eq(P.outputs(back, P.analyze(back)), P.outputs(s, P.analyze(s)), 'the state round-trips');
  eq(P.normalize(null), P.blank(), 'nothing is a blank drawing');
  eq('by' in P.normalize({ ...P.example(), by: '1.0.0' }), false, 'the version LENS stamps is not part of the drawing (or undo would see it)');
  const fresh = P.normalize({ nodes: { n7: { x: 0, y: 0 } } });
  ok(fresh.seq > 7, 'new ids never reuse old ones');
}

console.log(`test_refpipe.js: ${n} checks passed`);
