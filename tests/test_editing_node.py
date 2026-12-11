import shutil
import subprocess
from pathlib import Path

import pytest


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
@pytest.mark.parametrize("suite", ["test_editing.js", "test_autocomplete.js", "test_paste.js", "test_sheettext.js",
                                   "test_savefile.js", "test_theme.js", "test_shortcuts.js", "test_symbols.js",
                                   "test_rows.js", "test_unitbrowser.js", "test_layout.js", "test_mathfit.js",
                                   "test_api.js", "test_prefs.js", "test_matrixview.js", "test_editview.js",
                                   "test_plugins.js", "test_pipenet.js", "test_refpipe.js"])
def test_editor_suites(suite):
    r = subprocess.run(["node", str(Path(__file__).with_name(suite))], capture_output=True, text=True)
    assert r.returncode == 0, r.stderr or r.stdout
