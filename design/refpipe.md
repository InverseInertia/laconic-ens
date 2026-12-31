# Refrigerant piping plugin (`refpipe`): design

Status: draft, no code yet. Working name `refpipe`, title "Refrigerant piping".

## Purpose

Size the liquid and suction lines of Flexware's distributed water-cooled systems, and put the result on the
plans: one label per run in the format the drafters already use, as a vector overlay that registers on the
reference drawing and is imported back into the plan set. The drawing goes to production submissions, so
lengths come from real geometry, not grid squares.

Out of scope: discharge, hot-gas defrost and condenser lines (the units are water-cooled and self-contained),
the water loop (that is `pipenet`), DXF/DWG import.

## What the sample drawing fixes

`FCT_Elizabethtown-R3.pdf` (refrigerant lines and labels only):

| Feature | Design consequence |
|---|---|
| `ft:10' (½"- ⅞")` on every run | A **run** is one route carrying both the liquid and the suction line. One label per run: length, then liquid size, then suction size, sizes as stacked fractions. |
| `Vertical ft:10' (…)` | A **riser** is a run of its own with no plan length. Nodes carry an elevation. |
| `Underground PVC` above some labels | A free-text **note** line on a run, printed above its label. Not a sizing input. |
| Labels on angled leaders with an arrowhead on the pipe | Every label has a leader. Placement reuses pipenet's `layout()`. |
| Crowding in the dense areas | Automatic placement with overlap avoidance is required, with manual pins. |
| Whole feet | Lengths are computed exactly and **rounded up** to the next whole foot for the label only (a 10.1 ft run is labelled `ft:11'`). The sheet and the sizing use the exact length. |
| Red vs blue | Colour only, chosen for contrast against the plan. One configurable line colour; the CAD operator recolours after import. |

## Vocabulary

| Term | Meaning |
|---|---|
| **Unit** | A distributed water-cooled compressor unit: the source of one circuit. A drawing holds any number. |
| **Evaporator** | A sink: a case or coil with a load in BTU/h. Configurable (below). |
| **Circuit** | A unit and the evaporators its piping reaches. Always a tree. Carries the refrigerant and the operating conditions. |
| **Node** | A point in the network: a unit, an evaporator, a tee (junction), or the top or bottom of a riser. Has x, y in model feet and z (elevation). |
| **Run** | The route between two nodes with no junction in between: a polyline in plan, or a riser. Carries one liquid line and one suction line, sized separately. Labelled once. |
| **Riser** | A run whose two nodes share x, y and differ in z. Its own run, always. |
| **Budget** | The maximum saturation-temperature drop allowed from a unit to any of its evaporators, per line (liquid, suction). |
| **Reference** | The imported plan sheet (PDF or SVG) the network is drawn over, with its scale calibration. |
| **Overlay** | The exported SVG/PDF: the same page size and origin as the reference, holding only the piping and the labels. |

## Architecture

The LENS plugin contract stays as it is (`wiki/Plugins.md`): the plugin draws and writes lines into its
block, the sheet calculates, `!pluginvar` sends results back, the plugin draws them as labels. The plugin is
sandboxed and has no CoolProp, so everything that needs fluid properties is in the sheet. That keeps the
sizing visible, exportable as math, and reproducible with `lens --solve` on a machine without the plugin,
which matters for a submission.

```
plugin (refpipe)                         sheet (refpipe.lens)
  geometry, loads, settings   ──write──▶   A, L!, dz!, N_fit!, Q!, circuit settings
                                           state points (CoolProp), mass flows,
                                           runs × sizes hydraulics, size selection, checks
  labels, checks, export      ◀─pluginvar─ chosen sizes, ΔT per run and per path, velocities, flags
```

No `!root` block. Flows are known from the loads, so the sheet evaluates straight through.

### What `pipenet` gives, and what goes

| Keep (copy and adapt) | Drop |
|---|---|
| `layout()`: candidate spots (8 directions × 5 distances), joint placement, overlap/pipe/leader-crossing costs, stability while editing (`opts.prev`) | Grid cells, tiles, `shape`, `blank`, `normalize`, `backdrop`, `side`, `syncPads`, `connect`, `erase`, `place` on cells |
| The output contract of `analyze()`: segments, sinks, `A` with spurs first, error/warning objects keyed to drawing items | `analyze()`'s grid walk itself (rewritten over a node/edge graph) |
| Message plumbing in `app.js` (`lens:ready/update/write/preview/check/keep/recall/print`), the stale/`writes` handling | Supply/return sides, overlay of sides, `copySupply` |
| Background image: two-point **Scale**, **Move**, opacity, kept with `lens:keep`/`lens:recall` and named in state | Pumps, exchangers, valves, curves, walls, `hold_flow`, solver choice |
| View: zoom about the pointer, pan, Fit | Crane TP-410 and Hooper 2-K; Darby 3-K kept only if wanted |
| `printSheet` page sizing and `lens:print` | The `!root` solver and everything after it in `pipenet.lens` |
| "Copy settings to…" for sinks, the alike marks (optional) | |
| Niazkhar friction factor and the Darcy–Weisbach lines from `pipenet.lens` | |
| `num`, `fmt`, the Check panel and its click-to-select | |

## Drawing model (plugin state)

Coordinates are model feet (floats). The reference carries the transform to its page, so geometry
survives replacing the reference with a revision at the same scale.

```json
{
  "v": 1,
  "ref": {"name": "E-401.pdf", "hash": "…", "page": 1, "box": [w_pt, h_pt],
          "cal": {"ftPerIn": 8, "origin": [x_pt, y_pt]}},
  "defaults": {"refrigerant": "R448A", "SST": {"v": 20, "u": "degF"}, "SCT": …, "SC": …, "SH": …,
               "basis": {"SST": "dew", "SCT": "dew"},
               "budget": {"liq": {"v": 1, "u": "delta_degF"}, "suc": {"v": 2, "u": "delta_degF"}},
               "vmin": {"liq": {"v": …, "u": "ft/min"}, "suc": {…}, "liqRiser": null, "sucRiser": null}},
  "units":  {"U1": {"name": "CU-1", "node": "n1", "over": {"SST": …}}},
  "evaps":  {"E1": {"tag": "MT-1A", "node": "n7", "Q": {"v": 12400, "u": "BTU/h"}}},
  "nodes":  {"n1": {"x": 102.4, "y": 55.0, "z": 0}, "n7": {…}},
  "runs":   {"r3": {"a": "n1", "b": "n4", "pts": [[110.0, 55.0]], "note": "Underground PVC",
                    "lock": {"liq": null, "suc": "1-1/8"},
                    "label": {"pin": [dx, dy]}}},
  "unplaced": [{"tag": "LT-3", "Q": …}],
  "view": {…}, "show": {…}, "style": {"color": "#d00", "text": 2.5}
}
```

Risers are runs whose `a` and `b` share x, y. Size budget: about 100 bytes a run, so a 150-run drawing is
around 20 kB on the state line. The reference file never goes in the state: its rendered page is kept in
the browser with `lens:keep` (60 MB limit), as pipenet's background is.

## Drawing tools

AutoCAD habits, because the users are drafters and engineers who already have them.

| Tool / aid | Behaviour |
|---|---|
| **Run** | Click points to lay a polyline. Starting or ending on a run splits it and makes a tee. Enter finishes, Esc cancels. |
| **Typed input** | While drawing, type a length (`12'6"`, `3.5m`) to go that far in the tracked direction, or `@dx,dy`, or `@L<angle`. Same parser as LENS units where possible. |
| **Ortho** (F8) | Locks segments to 0°/90° relative to a settable drawing angle (plans are not always square to the page). |
| **Polar tracking** (F10) | Snaps the direction to multiples of 45° (15°/30° selectable). |
| **Object snap** (F3) | Endpoint, midpoint, node, nearest-on-run, perpendicular, intersection. Snaps to the reference's vectors come later (phase 3). |
| **Riser** | Click a node or a point on a run, type Δz (+ up, − down). Makes the stacked node and the riser run. |
| **Unit**, **Evaporator** | Place one; opens its panel. An evaporator from the loads table can be dragged out of the unplaced list. |
| **Measure** | Distance between two picks, or along a run. Shows plan, vertical and total. |
| **Select / grips** | Drag a vertex or node; connected runs follow. Del removes. Flow direction comes from the topology, never from how a run was drawn. |
| **Label** | Drag a label to pin it; Unpin returns it to automatic placement. |
| **View** | Zoom/pan/Fit as pipenet. |

Length of a run = plan polyline length + |Δz|. A per-run length override exists for cases the drawing can't
show (an offset in a chase), and a run with an override is marked in the plugin (never on the overlay).

**Fittings, counted from the geometry**: each polyline vertex is an elbow, 45° or 90° by its angle
(bins: < 22.5° none, < 67.5° a 45, else a 90). A riser adds the two elbows at its ends. At a tee, the pair of
runs closest to straight is the run-through, the third is the branch; a run counts the tee it leaves through
in the direction of liquid flow (pipenet's rule). Valve and specialty losses (solenoid, TXV, EPR, ball
valves) are left out for now; when they come, they are an extra equivalent length per line on a run, with a
column of `N_fit!` or a line of their own, and nothing else in the design changes.

## Loads input

A **Loads** panel in the plugin: a table of evaporators with editable cells and a paste target.

Pasting uses a copy of `laconic/static/paste.js` shipped in the plugin's files (the frame cannot load
`/static` scripts reliably under its sandbox; a test holds the copy identical to the original, as
`index.json` is held to the manifests). `parseTable` already reads Excel/Sheets TSV with quoted cells,
Markdown pipe tables and CSV, and finds a header row. On top of it the plugin adds:

| Concern | Rule |
|---|---|
| Columns | Matched from the header by name: tag (`tag`, `name`, `case`, `evap`, `fixture`), load (`load`, `btuh`, `btu/h`, `mbh`, `capacity`, `w`, `kw`), unit (`unit`, `system`, `circuit`, `cu`). Unrecognised layout opens a one-time column-mapping row. |
| Units | From the header (`Load (MBH)`) or on the cells (`12.4 kBtu/h`), else BTU/h. Stored with its unit, as pipenet stores flows. |
| Merge | By tag. Existing evaporators get the new load; new tags go to **Unplaced**; tags missing from the paste are left alone and listed. |
| Errors | Rows with no tag or no number are listed under Check, not silently dropped. |

**Evaporator panel**: tag, load, unit (read from topology once connected; a pasted unit column only checks
it), optional per-evaporator SST override (case-specific), note.
"Copy settings to…" carries over from pipenet.

**Unit panel**: name, refrigerant, SST, SCT, subcooling, superheat, budgets, minimum velocities; each
blank to take the drawing's default.

**Drawing settings** (the defaults every unit takes), besides the ones above:

| Setting | Choices | Default |
|---|---|---|
| SST basis | dew, mid-point, bubble | dew |
| SCT basis | dew, mid-point, bubble | dew |
| ΔT budget, liquid and suction | a temperature difference, in °F or K | Flexware to set |
| Minimum velocity, liquid and suction | a velocity, in ft/min or m/s | Flexware to set |
| Minimum velocity in risers, liquid and suction | blank = the line's value | blank |

The "minimum flow rate" is a minimum **velocity**. A run's mass flow is fixed by the loads it serves, so a
minimum mass flow could only pass or fail a run, never choose its size; the velocity is the flow rate that
depends on the size, and is how the oil-return limit is usually stated.

## Sizing (in the sheet)

### Inputs the plugin writes

| Line | Shape | Meaning |
|---|---|---|
| `A` | runs × evaporators | 1 where the run carries that evaporator's refrigerant (all circuits; block structure by circuit) |
| `L!` | runs | developed length (plan + vertical, or the override) |
| `L_crit!` | runs | developed length of the longest unit-to-evaporator path through the run |
| `dz!` | runs | rise in the direction of suction flow (toward the unit); 0 for plan runs |
| `N_fit!` | runs × 4 | 90° elbows, 45° elbows, tee run-throughs, tee branches |
| `lock_l!`, `lock_s!` | runs | locked size index into the tube ladder, 0 for none |
| `Q!` | evaporators | load |
| `circ!` | evaporators | circuit (unit) index |
| `ref!`, `SST!`, `SCT!`, `SC!`, `SH!` | circuits | refrigerant index and conditions |
| `sst_basis!`, `sct_basis!` | circuits | 1 dew, 2 mid-point, 3 bubble |
| `ΔT_l!`, `ΔT_s!` | circuits | budgets |
| `vmin_l!`, `vmin_s!` | circuits | minimum velocity, liquid and suction |
| `vmin_lr!`, `vmin_sr!` | circuits | the same in risers (the line's value when left blank in the plugin) |

Refrigerant by index, because sheet strings exist only inside `props(…)`: a data section defines each
refrigerant's property functions with its fluid name written in, and `!pluginvar refrigerants: R448A, R454C`
names them for the plugin (the same mechanism as pipenet's `exchangers:`). Adding a refrigerant is pasting
one more block of lines into that section.

### State points (per circuit, a handful of CoolProp calls)

| Quantity | Definition |
|---|---|
| P_evap | the pressure at which the SST basis temperature equals SST |
| P_cond | the pressure at which the SCT basis temperature equals SCT |
| h_in | liquid at P_cond, T_bubble(P_cond) − SC |
| h_out | vapour at P_evap, SST + SH |
| ṁ per evaporator | Q / (h_out − h_in) |
| ρ, μ liquid | at P_cond, T_bubble(P_cond) − SC |
| ρ, μ suction | at P_evap, SST + SH |
| dT/dP liquid | slope of the bubble line at P_cond |
| dT/dP suction | slope of the dew line at P_evap |

**Basis.** Dew and bubble are a direct `props` call (quality 1 or 0 at the temperature). Mid-point, the mean
of the bubble and dew temperatures at the pressure, has no direct call: start from the dew pressure at SST,
read the glide G there, take the dew pressure at SST + G/2, and report the remaining error (a small fraction of
a degree, since the glide changes slowly with pressure). The ΔT conversions below always use the dew line for
suction and the bubble line for liquid, whatever the basis: that is the physics of the line, not a rating
convention.

Pressure drops become saturation-temperature drops through the slopes, not by calling CoolProp per run and
size: a few hundred runs × 14 sizes × 2 lines would be thousands of mixture flashes per evaluation. Linear is
accurate for drops of a degree or two; the sheet reports the circuit totals so the linearisation can be
checked against a direct `props` difference.

Dew for suction and bubble for liquid matters here: R448A glides about 6.3 K and R454C about 8.3 K (CoolProp
8.1 at 300 kPa).

### Hydraulics over runs × sizes

For each line, the run flow is `A * ṁ`, and for every run r and ladder size k:

- equivalent length `L_eq[r,k] = L![r] + N_fit![r,:] · Le_fit[:,k]`
- Darcy–Weisbach with the Niazkhar friction factor and drawn-copper roughness
- liquid lift is **not** in the sizing (it forced risers to the largest tube): each evaporator's liquid path
  loss plus ρ g of its upward liquid risers is checked against its subcooling instead (`ΔT_liq`, `flash`)
- `ΔT[r,k] = ΔP[r,k] · dT/dP`, velocity `v[r,k] = ṁ / (ρ A_k)`

All element by element, so the sheet's matrix fast path applies.

### Selection rule

Share of the budget: run r may take `ΔT_budget · L![r] / L_crit![r]`. Every run on a path P has
`L_crit ≥ L_P`, so the shares along any path add to at most the budget, fittings included, with no
iteration. The price is that a short run full of fittings is sized generously; a size lock handles the
exceptions.

The two limits pull opposite ways. The budget sets the smallest size allowed, `k_b` (the smallest whose ΔT
fits the run's share); the minimum velocity sets the largest, `k_v` (the largest whose velocity is at or
above the line's minimum, the riser minimum on risers). Both apply to both lines.

| Case | Size |
|---|---|
| Locked | the lock; flagged if it breaks either limit |
| `k_b ≤ k_v` | `k_b`, the smallest size meeting both |
| `k_b > k_v`, suction riser with upflow | `k_v`: oil return wins, and the extra drop is reported against the path |
| `k_b > k_v`, any other run | `k_b`: the budget wins, and the run is flagged as under the minimum velocity |
| No size meets the budget | the largest size, flagged "no size" |

Neither index needs a loop. For a check that only gets easier as the tube grows, the index is 1 + the number
of ladder sizes that fail it (a row sum of a runs × sizes 0/1 matrix); `k_v` is the same count, reversed.

### Results sent back (`!pluginvar`)

| Name | Per | Meaning |
|---|---|---|
| `k_l`, `k_s` | run | chosen ladder index |
| `ΔT_run_l`, `ΔT_run_s`, `v_l`, `v_s` | run | at the chosen size |
| `ΔT_path_l`, `ΔT_path_s` | evaporator | `transpose(A) * ΔT_run`, against the budget |
| `flag` | run | bits: under minimum velocity, riser sized for oil return, no size fits, lock breaks a limit |
| `m_evap` | evaporator | mass flow |
| `OD`, `sizes:` | ladder | ODs, and the size names for labels |
| `basis_err` | circuit | the mid-point basis's remaining error, 0 for dew and bubble |

The plugin never holds its own size table: it formats labels from what the sheet sends.

## Reference data (to be sourced and cited in the sheet)

Each lives in a `# ---- … paste your own …` / `# ---- end …` data section of `refpipe.lens`, so the template
check ignores replacements and the calculation around them stays guarded.

| Data | Source to use | Notes |
|---|---|---|
| ACR tube ODs and IDs | CDA *Copper Tube Handbook* (A4015, 2026), Table 13.2.5, ACR drawn temper | OD-designated, ¼ to 4⅛. Transcribed into `OD_t`, `ID_t`. |
| Roughness | drawn tubing ≈ 0.0015 mm (secondary sources; ASHRAE *Fundamentals* to confirm) | Near smooth; the friction factor handles it. |
| Fitting equivalent lengths | CDA *Copper Tube Handbook*: Table 13.7.2 (HVACR short-radius elbows, by OD) and Table 13.7.1 (fittings by nominal size, OD − ⅛) | Replaces Crane TP-410. Rows match `N_fit!` (90°, 45°, tee run, tee branch). ¼ and ⅜ OD tee branches take ½ OD's value; 3⅛–4⅛ elbows come from 13.7.1. |
| R448A, R454C | CoolProp 8.1 predefined mixtures `R448A.mix`, `R454C.mix` (also R449A, R404A, R513A, R454A/B) | Verified present. Validate saturation and transport properties against REFPROP or manufacturer data (Honeywell Solstice N40, Chemours Opteon XL20) before production. R448A liquid viscosity from CoolProp, 0.58 mPa·s at 300 kPa bubble, looks high. |
| Budgets, minimum velocities | Flexware standard, entered in the plugin | Plugin defaults are placeholders until Flexware sets them. |

## Labels

Format, unchanged from current drawings:

```
[Underground PVC]          optional note line
[Vertical] ft:10' (½"- ⅞") "Vertical" on risers
```

The length is the run's exact length rounded up to the next whole foot.

Liquid size first, suction second, as stacked fractions; whole numbers with fractions (`1⅛`) as in the
sample. Each label has a leader ending in an arrowhead on its run; the anchor is the midpoint of the run's
longest straight piece, or the riser point.

Placement is pipenet's `layout()` with the label's preferred spot set on the leader side the drafters use
(up and right, 45°), the obstacles being other labels, units, evaporators and the runs, and `opts.prev` so
labels stay put while the network is edited. Unlike pipenet's balloons, every label keeps its leader.
A pinned label is excluded from the solve and acts as an obstacle.

## Reference import

Both formats are proven to work inside the plugin sandbox as it is today (spike below), with no change to
LENS. The user picks the file with a file input or drops it on the drawing, as pipenet's **Place image…**
does; nothing is fetched.

**SVG**: read as text. Shown as the background through a `data:` URL (allowed by `img-src data:`), and
parsed with `DOMParser`, which gives the `viewBox` (the page) and the paths and text for later snapping.

**PDF**: read with pdf.js, shipped in the plugin's files. The page's size and coordinates come from pdf.js
(the overlay registers to them), the page is rendered to a canvas for the background, and the rendered page
is kept with `lens:keep`; the state holds the file's name, hash, page number and page box, and asks for the
picture again with `lens:recall`, so a different computer names the missing file and **Replace…** puts it
back, as pipenet does. pdf.js also gives the page's vector paths (`getOperatorList`) and its text with
positions (`getTextContent`), for snapping later.

**Calibration**: a typed scale (`1/8" = 1'-0"`), exact and preferred for production, or two picks and a known
distance (pipenet's Scale).

### How pdf.js has to be packaged

The frame is `sandbox="allow-scripts"` with no `allow-same-origin`, so it has an opaque origin, and plugin
files are served under `default-src 'none'; script-src 'self' 'unsafe-inline'; img-src 'self' data:;
font-src 'self'`, as `.js` only (no `.mjs`), at most 2 MB each. That rules out pdf.js as published:

| Obstacle | Consequence | Answer |
|---|---|---|
| pdf.js 4+ ships only ES modules; module scripts are fetched with CORS, and the opaque origin gets no `Access-Control-Allow-Origin` | `import` of `pdf.min.mjs` is refused | Vendor it **wrapped as classic scripts**: the final `export{…}` becomes `globalThis.pdfjsLib = {…}`, and `import.meta.url` (syntax a classic script can't hold) becomes `self.location.href` |
| No worker can be started from the opaque origin, and the fallback's `import()` of the worker is refused the same way | pdf.js would fail to start | Load the wrapped worker file as a plain `<script>` first: it sets `globalThis.pdfjsWorker`, which pdf.js uses directly, running its "fake worker" on the main thread |
| `font-src 'self'` refuses the fonts pdf.js builds | Text would not draw | `disableFontFace: true`: pdf.js draws glyphs as paths |
| No `wasm-unsafe-eval` | JBIG2 and JPEG 2000 images (scanned sheets) may not decode | Accepted: plotted CAD sheets are vector. Check a scanned sheet before relying on one |

`pdf.min.js` (about 475 kB) and `pdf.worker.min.js` (about 1.27 MB) both fit the 2 MB limit. The wrapping is a
small script in the repository that takes a pdfjs-dist release and writes the two files, so updating pdf.js
(which matters for security; pass `isEvalSupported: false` as well) is rerunning it. A test checks the two
files are wrapped and carry the version the script recorded.

The alternative, having LENS serve plugin files with `Access-Control-Allow-Origin: *` so the published
modules load as they are, is a host change with no clear gain over wrapping.

### Spike result (2026-12-10)

A throwaway page under the exact sandbox and CSP above, in Chromium, with pdf.js 6.5.438 wrapped as described:

| Input | Result |
|---|---|
| `FCT_Elizabethtown-R3.pdf` | Loaded in 13 ms; page 2592 × 1728 pt (36 × 24 in, ARCH D), no rotation; rendered at 150 dpi (5400 × 3600 px) in 250 ms on the main thread; 6907 drawing operations including 647 paths; 917 text items with positions (`"Vertical ft:10' ("` at 1914, 677 pt), so the existing labels are readable as data. Kept PNG about 1 MB. |
| A small SVG | Shown through a `data:` URL at its own size; `viewBox`, paths and text read with `DOMParser`. |
| pdf.js unwrapped, as published | Refused: CORS on the module script from the opaque origin. |

Still to try: a full architectural sheet (hatching, many layers, raster logos) for render time and kept size.
## Overlay export

| Format | How | Registration |
|---|---|---|
| SVG | `lens:print` with `save` | `viewBox` = the reference page box, so the overlay lines up at scale 1 at the origin |
| PDF | `lens:print`: LENS prints at `@page { size: w h; margin: 0 }`, page = reference page | Same page box as the reference; attach as a PDF underlay or PDFIMPORT at 0,0 scale 1 |

Contents: runs (one stroke per run; the two lines are one route on the plans), riser markers, leaders,
labels as real text, grouped by kind (`runs`, `risers`, `leaders`, `labels`) as SVG groups. One line colour,
set in the plugin. No background, no unit or evaporator symbols unless ticked.

Still to check: that Chromium's print of the SVG (shown as an `<img>`) keeps vectors and text as text in the
PDF, and what AutoCAD's PDFIMPORT makes of the stacked fractions.

## Checks (plugin's Check panel)

Topology: each unit's network is a tree; every evaporator reached by exactly one unit; no zero-length runs;
risers are their own runs. Data: evaporators without a load, unplaced loads, tags duplicated. Sizing (from
`flag` and the path totals): paths over budget, suction under minimum velocity, risers sized for oil return,
runs with no size, locks that break a budget. Each item selects its run or evaporator, as in pipenet.

## Phases

| Phase | Scope |
|---|---|
| 0 | Done: SVG and PDF import in the sandbox; the ACR tube and fitting tables transcribed with citations. To do: a full architectural sheet through import; the PDF overlay through `lens:print` into PDFIMPORT; validate CoolProp R448A/R454C against manufacturer data. |
| 1 | Built. Graph model and analysis, Run/Riser/Unit/Evaporator tools with ortho, polar, snaps and typed input; loads panel with paste; the sheet's state points, hydraulics and selection; labels with `layout()`; SVG/PDF overlay. |
| 2 | Built: Measure, grips, length overrides, size locks, the Check list. To do: Copy settings, per-evaporator SST. |
| later | Valve and specialty losses. |
| 3 | Snapping to the reference's vectors (pdf.js operator list), a minimal DXF export of runs and labels if the drafters want editable layers. |

## Decided

- Label lengths round up to the next whole foot.
- Dew point is the default basis for SST and SCT; mid-point and bubble are selectable.
- A minimum velocity is set for both the liquid and the suction line (with optional riser values).
- Valve and specialty losses are left out for now.
- SVG and PDF import are required, and shown to work in the sandbox.
- The refrigerant is per drawing (`fluid!`); the other settings can be per unit.
- Liquid lift is a flash check against subcooling, not a sizing limit.
- Liquid lines are sized to a maximum velocity (default 300 ft/min), the smallest size at or under it, to minimise charge; there is no liquid ΔT budget. Flashing (losses and lift against subcooling) and liquid hammer (over the maximum, from a held size) are errors. The Selection rule above now applies to suction only.
- Fitting data from the CDA *Copper Tube Handbook*, not Crane.

## Open questions

- **Budget values** and the minimum velocities: Flexware's numbers, to replace the placeholders.
- **Conflict rule**: oil return wins in upflow suction risers, the budget everywhere else. Should a liquid
  riser below its minimum velocity also be resized down?
