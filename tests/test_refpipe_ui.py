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
