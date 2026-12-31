"""The refpipe plugin in the real page (Chromium, through Playwright), on its own sheet: what it writes, the
sizes the sheet sends back, drawing with typed lengths, a PDF plan behind the drawing, and the overlay out.
Skipped when Playwright or a browser is not available, like test_ui.py."""
import json
import re

import pytest

pytest.importorskip("playwright.sync_api")
from uihelpers import reset, value  # noqa: E402


def show(page, text):
    reset(page, text)
    page.evaluate("document.querySelector('#src').dispatchEvent(new Event('input'))")


def template(page):
    return page.evaluate("fetch('/api/plugins/refpipe/template').then((r) => r.text())")


def opened(page, errors=None):
    if errors is not None:
        page.on("console", lambda m: m.type == "error" and errors.append(m.text))
        page.on("pageerror", lambda e: errors.append(str(e)))
    page.wait_for_selector(".plugin-box button:has-text('Open'):not([disabled])")
    page.wait_for_function("document.querySelector('.plugin-status').textContent.startsWith('Refrigerant piping')")
    page.click(".plugin-box button:has-text('Open')")
    page.wait_for_selector("#pluginDlg[open] .plugin-frame:not([hidden])")
    return page.frame_locator("#pluginFrames .plugin-frame")


def state(page):
    m = re.search(r"#@ state (\{.*\})", value(page))
    return json.loads(m.group(1))


def empty_sheet(page):
    """The plugin's sheet with an empty drawing in its block."""
    text = template(page)
    start = text.index("\n!plugin refpipe") + 1
    end = text.index("\n## Sizing")
    return text[:start] + "!plugin refpipe\n" + text[end:]


def test_the_example_is_sized_by_the_sheet_and_labelled(page):
    errors = []
    show(page, empty_sheet(page))
    frame = opened(page, errors)
    frame.locator("#example").click()
    page.wait_for_function("document.querySelector('#src').value.includes('#@ state')")
    text = value(page)
    for name in ("A = [", "L! = [", "L_crit! = [", "dz! = [", "riser! = [", "N_fit! = [", "Q! = [", "SST! = [20 'degF", "fluid! = 1"):
        assert f"\n  {name}" in text, name
    # the sizes come back: the Results tab lists every run with a liquid and a suction size
    frame.locator("#tabs button[data-tab=res]").click()
    frame.locator("#p-res td:has-text('1-1/8')").first.wait_for(timeout=60000)
    rows = frame.locator("#p-res table").first.locator("tr")
    assert rows.count() == 1 + len(state(page)["runs"])
    assert frame.locator("#drawing .label").count() == len(state(page)["runs"])
    assert not errors, errors


def test_a_run_is_drawn_with_a_typed_length_and_placed_between_a_unit_and_an_evaporator(page):
    errors = []
    show(page, empty_sheet(page))
    frame = opened(page, errors)
    frame.locator("#scale").fill("1/4\" = 1'-0\"")
    frame.locator("#scale").press("Enter")
    page.wait_for_function("document.querySelector('#src').value.includes('\"scale\":4')")
    box = frame.locator("#drawing").bounding_box()
    frame.locator("#zoomFit").click()
    x0, y0 = box["x"] + 200, box["y"] + 200
    frame.locator("button[data-tool=unit]").click()
    page.mouse.click(x0, y0)
    frame.locator("button[data-tool=run]").click()
    page.mouse.click(x0, y0)
    page.mouse.move(x0 + 150, y0 + 2)              # east, held there by polar tracking
    frame.locator("#cmdIn").fill("40'6\"")
    frame.locator("#cmdIn").press("Enter")
    frame.locator("#cmdIn").press("Enter")          # ends the run
    page.wait_for_function("document.querySelector('#src').value.includes('\"runs\":{\"r')")
    s = state(page)
    assert len(s["runs"]) == 1 and len(s["units"]) == 1
    run = next(iter(s["runs"].values()))
    a, b = s["nodes"][run["a"]], s["nodes"][run["b"]]
    assert abs((b["x"] - a["x"]) * 4 / 72 - 40.5) < 1e-6 and abs(b["y"] - a["y"]) < 1e-6
    # an evaporator on the run's end, with its load
    frame.locator("button[data-tool=evap]").click()
    page.mouse.click(x0 + (b["x"] - a["x"]) * frame.locator("#drawing").bounding_box()["width"] / s["page"]["w"], y0)
    frame.locator("#p-sel input").nth(1).fill("24000")
    frame.locator("#p-sel input").nth(1).press("Enter")
    page.wait_for_function("document.querySelector('#src').value.includes('Q! = [24000]')")
    assert "\n  L! = [40.5] * 'ft" in value(page)
    frame.locator("#drawing .label").first.wait_for(timeout=60000)
    assert not errors, errors


def _pdf(path, w=864, h=576):
    """A one-page PDF w × h points with a line on it."""
    objs = [b"<< /Type /Catalog /Pages 2 0 R >>", f"<< /Type /Pages /Kids [3 0 R] /Count 1 >>".encode(),
            f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {w} {h}] /Contents 4 0 R >>".encode()]
    stream = b"2 w 72 72 m 400 300 l S"
    objs.append(b"<< /Length %d >>\nstream\n" % len(stream) + stream + b"\nendstream")
    out, offs = b"%PDF-1.4\n", []
    for i, o in enumerate(objs, 1):
        offs.append(len(out))
        out += b"%d 0 obj\n" % i + o + b"\nendobj\n"
    xref = len(out)
    out += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objs) + 1) + b"".join(b"%010d 00000 n \n" % o for o in offs)
    out += b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (len(objs) + 1, xref)
    path.write_bytes(out)
    return path


def test_a_pdf_plan_is_shown_behind_the_drawing_and_the_page_takes_its_size(page, tmp_path):
    errors = []
    show(page, empty_sheet(page))
    frame = opened(page, errors)
    frame.locator("#refFile").set_input_files(str(_pdf(tmp_path / "plan.pdf")))
    page.wait_for_function("document.querySelector('#src').value.includes('\"plan.pdf\"')", timeout=30000)
    s = state(page)
    assert (s["page"]["w"], s["page"]["h"], s["page"]["kind"]) == (864, 576, "pdf")
    assert "data:" not in value(page)                       # the picture is kept in the browser, not the sheet
    frame.locator("#bg:not([hidden])").wait_for()
    assert frame.locator("#bg").evaluate("i => i.src.startsWith('data:image/png')")
    assert not errors, errors


def test_the_overlay_is_printed_at_the_pages_size(page):
    show(page, empty_sheet(page))
    frame = opened(page)
    frame.locator("#example").click()
    page.wait_for_function("document.querySelector('#src').value.includes('#@ state')")
    frame.locator("#drawing .label").first.wait_for(timeout=60000)
    page.evaluate("""() => { window.__printed = null; window.addEventListener('message', (e) => {
        if (e.data && e.data.type === 'lens:print') window.__printed = e.data; }, true); }""")
    frame.locator("#saveSvg").click()
    page.wait_for_function("window.__printed")
    m = page.evaluate("window.__printed")
    assert m["save"] is True and abs(m["page"]["w"] - 36 * 25.4) < 1e-6 and abs(m["page"]["h"] - 24 * 25.4) < 1e-6
    assert m["svg"].startswith('<svg xmlns="http://www.w3.org/2000/svg" width="2592pt" height="1728pt"')
    assert '<g id="labels">' in m["svg"]


def _screen(frame, page_state):
    """Page points to screen pixels, for the drawing as shown now."""
    box = frame.locator("#drawing").bounding_box()
    k = box["width"] / page_state["page"]["w"]
    return lambda x, y: (box["x"] + x * k, box["y"] + y * k)


def _wait_state(page, cond, timeout=10000):
    page.wait_for_function("document.querySelector('#src').value.includes('#@ state')")
    for _ in range(timeout // 100):
        s = state(page)
        if cond(s):
            return s
        page.wait_for_timeout(100)
    raise AssertionError(f"the state never got there: {state(page)}")


def test_the_drawing_opens_fitted_to_the_dialog(page):
    show(page, empty_sheet(page))
    frame = opened(page)
    view, drawing = frame.locator("#view").bounding_box(), frame.locator("#drawing").bounding_box()
    assert drawing["width"] > 0.8 * view["width"] or drawing["height"] > 0.8 * view["height"]


def test_ctrl_z_takes_back_each_change_and_ctrl_y_puts_it_again(page):
    show(page, empty_sheet(page))
    frame = opened(page)
    to = _screen(frame, {"page": {"w": 2592}})
    frame.locator("button[data-tool=unit]").click()
    page.mouse.click(*to(500, 500))
    _wait_state(page, lambda s: len(s["units"]) == 1)
    frame.locator("button[data-tool=evap]").click()
    page.mouse.click(*to(900, 700))
    _wait_state(page, lambda s: len(s["evaps"]) == 1)
    page.keyboard.press("Control+z")
    _wait_state(page, lambda s: len(s["evaps"]) == 0 and len(s["units"]) == 1)
    page.keyboard.press("Control+z")
    _wait_state(page, lambda s: len(s["units"]) == 0)
    page.keyboard.press("Control+y")
    _wait_state(page, lambda s: len(s["units"]) == 1)


def test_a_run_to_an_evaporator_is_routed_square_with_one_bend(page):
    show(page, empty_sheet(page))
    frame = opened(page)
    to = _screen(frame, {"page": {"w": 2592}})
    frame.locator("button[data-tool=unit]").click()
    page.mouse.click(*to(500, 500))
    frame.locator("button[data-tool=evap]").click()
    page.mouse.click(*to(900, 700))
    s = _wait_state(page, lambda s: len(s["evaps"]) == 1 and len(s["units"]) == 1)
    u = s["nodes"][next(iter(s["units"].values()))["node"]]
    e = s["nodes"][next(iter(s["evaps"].values()))["node"]]
    frame.locator("button[data-tool=run]").click()
    page.mouse.click(*to(u["x"] + 4, u["y"] + 3))     # anywhere on the unit's symbol
    page.mouse.move(*to(e["x"] - 3, e["y"] + 4))
    page.keyboard.press("Tab")                          # the other bend: down first, then across
    page.mouse.click(*to(e["x"] - 3, e["y"] + 4))
    s = _wait_state(page, lambda s: len(s["runs"]) == 1)
    run = next(iter(s["runs"].values()))
    assert (run["a"], run["b"]) == (next(iter(s["units"].values()))["node"], next(iter(s["evaps"].values()))["node"])
    assert run["pts"] == [[u["x"], e["y"]]]


def test_tracking_puts_a_bend_square_to_the_evaporator(page):
    show(page, empty_sheet(page))
    frame = opened(page)
    to = _screen(frame, {"page": {"w": 2592}})
    frame.locator("button[data-tool=evap]").click()
    page.mouse.click(*to(900, 700))
    s = _wait_state(page, lambda s: len(s["evaps"]) == 1)
    e = s["nodes"][next(iter(s["evaps"].values()))["node"]]
    frame.locator("#route").click()                     # route off: the bend is placed by hand
    frame.locator("button[data-tool=run]").click()
    page.mouse.click(*to(500, 500))
    page.mouse.move(*to(e["x"] + 0.7, 520))             # straight down from the start, level with the evaporator
    page.mouse.move(*to(500.4, e["y"] + 0.6))
    page.mouse.click(*to(500.4, e["y"] + 0.6))
    page.mouse.click(*to(e["x"], e["y"]))
    s = _wait_state(page, lambda s: len(s["runs"]) == 1)
    run = next(iter(s["runs"].values()))
    start = s["nodes"][run["a"]]
    assert run["pts"] == [[start["x"], e["y"]]]


def _unit_evap_run(page, frame):
    """A unit at (500, 500), an evaporator at (900, 700) and the run routed between them (its bend at (900, 500))."""
    to = _screen(frame, {"page": {"w": 2592}})
    frame.locator("button[data-tool=unit]").click()
    page.mouse.click(*to(500, 500))
    frame.locator("button[data-tool=evap]").click()
    page.mouse.click(*to(900, 700))
    _wait_state(page, lambda s: len(s["evaps"]) == 1 and len(s["units"]) == 1)
    frame.locator("button[data-tool=run]").click()
    page.mouse.click(*to(500, 500))
    page.mouse.move(*to(900, 700))
    page.mouse.click(*to(900, 700))
    s = _wait_state(page, lambda s: len(s["runs"]) == 1)
    frame.locator("button[data-tool=select]").click()
    return to, s


def test_a_dragged_evaporator_stays_square_to_its_run_unless_shift_is_held(page):
    show(page, empty_sheet(page))
    frame = opened(page)
    to, s = _unit_evap_run(page, frame)
    bend = next(iter(s["runs"].values()))["pts"][0]
    e = s["nodes"][next(iter(s["evaps"].values()))["node"]]
    frame.locator("#ortho").click()                     # ortho on (polar goes off)
    page.mouse.move(*to(e["x"], e["y"]))
    page.mouse.down()
    page.mouse.move(*to(e["x"] + 1.5, e["y"] + 60), steps=4)
    page.mouse.up()
    s = _wait_state(page, lambda s: s["nodes"][next(iter(s["evaps"].values()))["node"]]["y"] > e["y"] + 30)
    moved = s["nodes"][next(iter(s["evaps"].values()))["node"]]
    assert moved["x"] == bend[0]                         # held under the bend: the run's last leg stays vertical
    page.keyboard.down("Shift")
    page.mouse.move(*to(moved["x"], moved["y"]))
    page.mouse.down()
    page.mouse.move(*to(moved["x"] + 1.5, moved["y"] + 20), steps=4)
    page.mouse.up()
    page.keyboard.up("Shift")
    s = _wait_state(page, lambda s: s["nodes"][next(iter(s["evaps"].values()))["node"]]["y"] > moved["y"] + 10)
    assert abs(s["nodes"][next(iter(s["evaps"].values()))["node"]]["x"] - bend[0] - 1.5) < 0.2   # Shift: no snap


def test_the_symbols_can_be_made_smaller_and_hidden_on_screen(page):
    show(page, empty_sheet(page))
    frame = opened(page)
    _unit_evap_run(page, frame)
    big = frame.locator("#drawing path.evap").bounding_box()["width"]
    frame.locator("#tabs button[data-tab=set]").click()
    field = frame.locator("#p-set label:has-text('symbols') input")
    field.fill("3")
    field.press("Enter")
    _wait_state(page, lambda s: s["style"]["sym"] == 1.5)
    assert abs(frame.locator("#drawing path.evap").bounding_box()["width"] - big / 4) < 1
    frame.locator("#showEquip").uncheck()
    _wait_state(page, lambda s: s["show"]["equip"] is False)
    assert frame.locator("#drawing path.evap").count() == 0 and frame.locator("#drawing g.evap").count() == 1


def test_a_box_selects_moves_and_deletes_together(page):
    show(page, empty_sheet(page))
    frame = opened(page)
    to, s = _unit_evap_run(page, frame)
    e = next(iter(s["evaps"].values()))["node"]
    run = next(iter(s["runs"].keys()))
    # a crossing box (right to left) over the evaporator and the run's last leg
    page.mouse.move(*to(960, 760))
    page.mouse.down()
    page.mouse.move(*to(850, 600), steps=5)
    page.mouse.up()
    frame.locator("#p-sel h3:has-text('Selected: 1 run, 1 evaporator')").wait_for()
    # dragged by the evaporator, the run and both its ends move together
    before = state(page)
    page.keyboard.down("Shift")                          # free, unsnapped
    page.mouse.move(*to(900, 700))
    page.mouse.down()
    page.mouse.move(*to(930, 720), steps=4)
    page.mouse.up()
    page.keyboard.up("Shift")
    s = _wait_state(page, lambda s: s["nodes"][e]["x"] > before["nodes"][e]["x"] + 10)
    u = next(iter(s["units"].values()))["node"]
    assert abs(s["nodes"][u]["x"] - before["nodes"][u]["x"] - 30) < 0.5 and abs(s["runs"][run]["pts"][0][1] - before["runs"][run]["pts"][0][1] - 20) < 0.5
    page.keyboard.press("Delete")
    s = _wait_state(page, lambda s: not s["runs"])
    assert not s["evaps"] and [x["tag"] for x in s["unplaced"]] == ["E-1"]
    page.keyboard.press("Control+z")
    _wait_state(page, lambda s: len(s["runs"]) == 1 and len(s["evaps"]) == 1)


def test_the_error_banner_and_the_tip_stay_in_sight_zoomed_in_and_scrolled(page):
    show(page, empty_sheet(page))
    frame = opened(page)
    to = _screen(frame, {"page": {"w": 2592}})
    frame.locator("button[data-tool=unit]").click()
    page.mouse.click(*to(500, 500))
    frame.locator("button[data-tool=run]").click()
    page.mouse.click(*to(500, 500))
    page.mouse.move(*to(700, 500))
    page.mouse.click(*to(700, 500))
    page.keyboard.press("Enter")                          # an open end: an error
    frame.locator("#banners div:has-text('An open end')").wait_for()
    for _ in range(8):
        frame.locator("#zoomIn").click()
    frame.locator("#view").evaluate("v => { v.scrollTop = v.scrollHeight; v.scrollLeft = v.scrollWidth; }")
    view, banner = frame.locator("#view").bounding_box(), frame.locator("#banners div").bounding_box()
    assert abs(banner["y"] - view["y"]) < 2 and banner["x"] < view["x"] + view["width"]
    # the pointer's tip sits by the pointer, scrolled or not
    frame.locator("button[data-tool=measure]").click()
    page.mouse.click(view["x"] + 100, view["y"] + 200)
    page.mouse.move(view["x"] + 300, view["y"] + 250)
    tip = frame.locator("#tip").bounding_box()
    assert abs(tip["x"] - (view["x"] + 314)) < 3 and abs(tip["y"] - (view["y"] + 264)) < 3


def test_with_snap_off_a_dragged_evaporator_goes_where_the_pointer_does(page):
    show(page, empty_sheet(page))
    frame = opened(page)
    to, s = _unit_evap_run(page, frame)
    bend = next(iter(s["runs"].values()))["pts"][0]
    e = s["nodes"][next(iter(s["evaps"].values()))["node"]]
    frame.locator("#ortho").click()                     # tracking would hold it under the bend
    frame.locator("#osnap").click()                     # but Snap is off
    page.mouse.move(*to(e["x"], e["y"]))
    page.mouse.down()
    page.mouse.move(*to(e["x"] + 1.5, e["y"] + 60), steps=4)
    page.mouse.up()
    s = _wait_state(page, lambda s: s["nodes"][next(iter(s["evaps"].values()))["node"]]["y"] > e["y"] + 30)
    assert abs(s["nodes"][next(iter(s["evaps"].values()))["node"]]["x"] - bend[0] - 1.5) < 0.2


def test_a_runs_label_can_be_left_off_and_its_pipe_stays(page):
    show(page, empty_sheet(page))
    frame = opened(page)
    to, s = _unit_evap_run(page, frame)
    frame.locator("#drawing .label").first.wait_for()
    page.mouse.click(*to(700, 500))                      # on the run's first leg
    frame.locator("#runNoLabel").check()
    s = _wait_state(page, lambda s: next(iter(s["runs"].values())).get("nolabel") is True)
    assert frame.locator("#drawing .label").count() == 0 and frame.locator("#drawing polyline.run").count() == 1
    assert "\n  L! = [" in value(page)                   # still in the sheet's lines
    frame.locator("#tabs button[data-tab=res]").click()
    frame.locator("#p-res td:has-text('◌')").wait_for()


def test_a_riser_on_a_unit_or_an_evaporator_is_joined_at_its_top_and_shows_over_the_symbol(page):
    show(page, empty_sheet(page))
    frame = opened(page)
    to = _screen(frame, {"page": {"w": 2592}})
    frame.locator("button[data-tool=unit]").click(); page.mouse.click(*to(500, 500))
    frame.locator("button[data-tool=evap]").click(); page.mouse.click(*to(900, 500))
    for x in (500, 900):                                 # up 12 ft from each
        frame.locator("button[data-tool=riser]").click(); page.mouse.click(*to(x, 500))
        frame.locator("#cmdIn").fill("12'"); frame.locator("#cmdIn").press("Enter")
    frame.locator("button[data-tool=run]").click()
    page.mouse.click(*to(500, 500)); page.mouse.move(*to(900, 500)); page.mouse.click(*to(900, 500))
    s = _wait_state(page, lambda s: len(s["runs"]) == 3)
    level = [r for r in s["runs"].values() if s["nodes"][r["a"]]["x"] != s["nodes"][r["b"]]["x"]][0]
    assert s["nodes"][level["a"]]["z"] == 12 and s["nodes"][level["b"]]["z"] == 12   # the risers' tops, not the equipment
    frame.locator("#tabs button[data-tab=check]").click()
    assert "open end" not in frame.locator("#p-check").inner_text()
    html = frame.locator("#drawing").inner_html()
    assert html.rindex("<circle class=\"run\"") > html.index("class=\"evap\"")   # drawn over the evaporator
    assert frame.locator("#drawing .label").evaluate_all("ls => ls.filter(l => l.textContent.startsWith('Vertical')).length") == 2


def test_a_riser_waits_for_its_rise_and_is_not_left_a_bare_point(page):
    show(page, empty_sheet(page))
    frame = opened(page)
    to = _screen(frame, {"page": {"w": 2592}})
    frame.locator("button[data-tool=unit]").click(); page.mouse.click(*to(500, 500))
    s0 = _wait_state(page, lambda s: len(s["units"]) == 1)
    frame.locator("button[data-tool=riser]").click(); page.mouse.click(*to(700, 500))
    assert frame.locator("#cmd.asking").count() == 1 and frame.locator("#cmdIn").input_value() == "10'"
    frame.locator("button[data-tool=run]").click()     # gone on without typing it: nothing left behind, and said
    assert "No riser was drawn" in frame.locator("#prompt").inner_text()
    assert frame.locator("#cmd.asking").count() == 0
    page.wait_for_timeout(300)
    assert len(state(page)["nodes"]) == len(s0["nodes"])
    frame.locator("button[data-tool=riser]").click(); page.mouse.click(*to(700, 500))
    page.keyboard.press("Enter")                       # the last rise, as it is
    s = _wait_state(page, lambda s: len(s["runs"]) == 1)
    r = next(iter(s["runs"].values()))
    assert {s["nodes"][r["a"]]["z"], s["nodes"][r["b"]]["z"]} == {0, 10}
    frame.locator("button[data-tool=riser]").click(); page.mouse.click(*to(900, 500))
    page.mouse.move(*to(950, 650)); page.keyboard.type("-4'"); page.keyboard.press("Enter")   # typed with the pointer on the plan
    s = _wait_state(page, lambda s: len(s["runs"]) == 2)
    assert sorted(n["z"] for n in s["nodes"].values()) == [-4, 0, 0, 0, 10]
