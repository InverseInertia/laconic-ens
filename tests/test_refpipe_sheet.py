"""The refpipe plugin's own sheet (plugins/refpipe/refpipe.lens) on the drawing it ships with: it reads, sizes
the runs and sends the plugin its values; the refrigerant, the saturation basis and the budgets change what it
finds. And the files the plugin carries over from elsewhere: paste.js as the page's, pdf.js as wrapped."""
import json
import re
from pathlib import Path

import pytest

from laconic import plugins
from laconic.sheet import evaluate

HERE = plugins.CHECKOUT / "refpipe"
TEXT = (HERE / "refpipe.lens").read_text(encoding="utf-8")


def sent(text):
    ws = evaluate(text)
    errors = [r.text for r in ws.results if r.kind == "error"]
    assert not errors, errors
    out = {}
    for r in ws.results:
        if r.pluginvar:
            for v in r.pluginvar.values:
                out[v["name"]] = v.get("names") or [x[0] for x in v["mag"]] if isinstance(v.get("mag"), list) else v.get("names") or v.get("mag")
    return out


def with_line(name, value, text=TEXT):
    new, k = re.subn(rf"\n  {re.escape(name)} = [^\n]*", f"\n  {name} = {value}", text, count=1)
    assert k == 1, name
    return new


def test_the_plugin_in_this_checkout_is_a_valid_plugin(monkeypatch):
    monkeypatch.setenv("LENS_PLUGIN_SOURCE", str(plugins.CHECKOUT))
    m = plugins.fetch("refpipe")
    assert m["entry"] == "index.html" and m["template"] == "refpipe.lens"
    assert set(m["files"]) == {"index.html", "app.js", "refpipe.js", "paste.js", "pdf.min.js", "pdf.worker.min.js", "refpipe.lens"}


def test_the_sheet_sizes_the_example_drawing():
    v = sent(TEXT)
    assert v["refrigerants"] == ["R448A", "R454C"]
    assert v["k_l"] == [2, 1, 2, 2, 1, 1] and v["k_s"] == [7, 4, 6, 6, 4, 5]     # 3/8" and 1-1/8" on the first run
    assert v["OD"][1] == pytest.approx(0.375) and v["OD"][6] == pytest.approx(1.125)
    assert max(v["ΔT_path_s"]) < 2                                                # within the suction budget
    assert max(v["v_l"]) <= 300 and max(v["ΔT_liq"]) < 5                          # liquid under 300 ft/min, inside 5 °F subcooling
    assert v["flag_l"] == [0] * 6 and v["flag_s"] == [0] * 6 and v["flash"] == [0] * 3
    assert sum(v["m_e"]) == pytest.approx(510.8, rel=2e-3)                         # lbm/hr for 35.9 MBH


def test_r454c_sizes_the_same_drawing_too():
    v = sent(with_line("fluid!", "2"))
    assert len(v["k_s"]) == 6 and v["flag_s"] == [0] * 6
    assert sum(v["m_e"]) != pytest.approx(sum(sent(TEXT)["m_e"]), rel=1e-3)


def test_the_mid_point_basis_is_corrected_from_the_glide():
    v = sent(with_line("sst_basis!", "2"))
    assert 0 < v["basis_err"][0] < 0.1                                             # °F


def test_a_budget_no_size_meets_is_flagged_and_a_held_size_is_kept():
    v = sent(with_line("ΔT_s!", "[0.01] * 'delta_degF"))      # the largest tubes still meet it: too slow for oil
    assert v["k_s"][0] == 12 and int(v["flag_s"][0]) == 1 and int(v["flag_s"][3]) == 2   # the riser kept fast
    v = sent(with_line("ΔT_s!", "[0.00001] * 'delta_degF"))   # no tube meets it
    assert all(int(f) & 4 for f in v["flag_s"]) and v["over_s"][1:] == [1, 1]    # the paths up the held-fast riser
    v = sent(with_line("lock_s!", "[3; 0; 0; 0; 0; 0]"))
    assert v["k_s"][0] == 3 and int(v["flag_s"][0]) & 8                                 # 1/2" held: it breaks the budget


def test_the_plugins_paste_js_is_the_pages():
    assert (HERE / "paste.js").read_bytes() == (plugins.CHECKOUT.parent / "laconic/static/paste.js").read_bytes()


@pytest.mark.parametrize("name", ["pdf.min.js", "pdf.worker.min.js"])
def test_pdfjs_is_wrapped_as_a_classic_script(name):
    text = (HERE / name).read_text(encoding="utf-8")
    assert len(text.encode()) <= plugins.MAX_FILE
    assert re.search(r"/\* pdf\.js \d+\.\d+\.\d+( worker)?, wrapped as a classic script by packaging/vendor_pdfjs\.py", text)
    assert "import.meta" not in text and not re.search(r"\bexport\s*\{", text)
    assert ("globalThis.pdfjsLib" if name == "pdf.min.js" else "globalThis.pdfjsWorker") in text


def test_the_liquid_line_is_the_smallest_its_maximum_velocity_allows():
    v = sent(with_line("v_lmax!", "[100] * 'ft / 'min"))
    assert v["k_l"] == [4, 2, 3, 3, 2, 2] and max(v["v_l"]) <= 100              # slower: larger
    smallest = sent(TEXT)
    for k, vl in zip(map(int, smallest["k_l"]), smallest["v_l"]):
        assert k == 1 or vl * (smallest["OD"][k - 1] / smallest["OD"][k - 2]) ** 2 > 300   # one size smaller would be too fast (roughly)


def test_liquid_hammer_and_flashing_are_flagged():
    v = sent(with_line("lock_l!", "[1; 0; 0; 0; 0; 0]"))                       # 1/4" held on the first run
    assert int(v["flag_l"][0]) & 16 and int(v["flag_l"][0]) & 8 and v["v_l"][0] > 300
    v = sent(with_line("SC!", "[2] * 'delta_degF"))                              # less subcooling than the losses
    assert v["flash"] == [0, 0, 1] and v["ΔT_liq"][2] > 2
