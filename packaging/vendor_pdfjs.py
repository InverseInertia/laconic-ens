"""Vendor pdf.js into the refpipe plugin, wrapped as classic scripts.

Usage: vendor_pdfjs.py PACKAGE_DIR [PLUGIN_DIR]

PACKAGE_DIR is an unpacked pdfjs-dist release (`npm pack pdfjs-dist@X && tar xzf pdfjs-dist-X.tgz` gives
`package/`); PLUGIN_DIR defaults to plugins/refpipe. Writes pdf.min.js and pdf.worker.min.js there.

Why wrapped: a plugin runs in a frame sandboxed to scripts only, so it has an opaque origin, and pdf.js 4 and
later ships only as ES modules. A module script is fetched with CORS, which the opaque origin cannot pass, so
`import` is refused; and no worker can be started from it either. As classic scripts both load: the main
file's final `export{...}` becomes `globalThis.pdfjsLib = {...}`, the worker file sets
`globalThis.pdfjsWorker` itself (pdf.js then runs it on the page's own thread), and `import.meta.url`, which
a classic script cannot hold, becomes `self.location.href` (pdf.js uses it only for its optional WebAssembly
image decoders and Node). The licence header stays at the top of each file. tests/test_refpipe_sheet.py
checks the result.
"""
import json
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
EXPORT = re.compile(r"export\s*\{([^}]*)\}\s*;?\s*$")


def split_header(src):
    """The leading licence comment, and the rest."""
    if src.startswith("/**"):
        end = src.index("*/") + 2
        return src[:end] + "\n", src[end:]
    return "", src


def wrap_main(src, version):
    m = EXPORT.search(src)
    if not m:
        raise SystemExit("pdf.min.mjs: no final export list found")
    pairs = []
    for item in m.group(1).split(","):
        name, _, alias = item.strip().partition(" as ")
        pairs.append(f"{(alias or name).strip()}:{name.strip()}")
    header, body = split_header(src[:m.start()])
    body = body.replace("import.meta.url", "self.location.href")
    return (f"{header}/* pdf.js {version}, wrapped as a classic script by packaging/vendor_pdfjs.py: sets globalThis.pdfjsLib */\n"
            f"(function(){{{body};globalThis.pdfjsLib={{{','.join(pairs)}}};}})();\n")


def wrap_worker(src, version):
    src = re.sub(r"export\s*\{\s*WorkerMessageHandler\s*\}\s*;?\s*$", "", src)
    if "globalThis.pdfjsWorker" not in src:
        raise SystemExit("pdf.worker.min.mjs: it no longer sets globalThis.pdfjsWorker")
    header, body = split_header(src)
    body = body.replace("import.meta.url", "self.location.href")
    return (f"{header}/* pdf.js {version} worker, wrapped as a classic script by packaging/vendor_pdfjs.py: sets globalThis.pdfjsWorker */\n"
            f"(function(){{{body}}})();\n")


def main(argv):
    if not 2 <= len(argv) <= 3:
        raise SystemExit(__doc__)
    pkg = Path(argv[1])
    out = Path(argv[2]) if len(argv) == 3 else HERE.parent / "plugins" / "refpipe"
    version = json.loads((pkg / "package.json").read_text(encoding="utf-8"))["version"]
    main_js = wrap_main((pkg / "build" / "pdf.min.mjs").read_text(encoding="utf-8"), version)
    worker_js = wrap_worker((pkg / "build" / "pdf.worker.min.mjs").read_text(encoding="utf-8"), version)
    for name, text in (("pdf.min.js", main_js), ("pdf.worker.min.js", worker_js)):
        data = text.encode("utf-8")
        if len(data) > 2_000_000:
            raise SystemExit(f"{name} is {len(data)} bytes: over a plugin file's 2 MB")
        (out / name).write_bytes(data)
        print(f"{out / name}: {len(data)} bytes, pdf.js {version}")


if __name__ == "__main__":
    main(sys.argv)
