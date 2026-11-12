#!/usr/bin/env python3
"""codegraph v2 — a sharded, bidirectional code graph.

Design goals (trade file count for per-query speed and accuracy):
  * One small file per symbol and per source file, addressed through a redirect
    chain: INDEX.md -> symbols/ -> symbols/<bucket>/INDEX.md -> page.
  * Undirected: a symbol page carries both directions (incoming callers and
    outgoing callees), and every neighbour is a link, so traversal works either
    way without a second lookup.
  * Density is bounded: a page that would exceed MAX_ENTRIES per section is
    written as a redirect stub plus numbered parts, so no single file becomes a
    megabyte the reader must scan.

Commands:
    build [--root DIR] [--out DIR]
    find <symbol>     definition + both directions + the page to read
    neighbors <sym>   just the two adjacency lists
    file <fragment>   per-file pages
    init | routes | stats | index

No dependencies beyond the python3 standard library.
"""
import argparse
import hashlib
import json
import os
import re
import sys
import time

SKIP_DIRS = {
    ".git", "node_modules", "target", ".cache", ".codegraph", "test-results",
    "probe-target", "dist", "build", "__pycache__", ".venv", "venv", ".idea",
    "gen", "playwright-report", ".next",
}
EXTS = {".js": "js", ".mjs": "js", ".cjs": "js", ".jsx": "js", ".ts": "ts",
        ".tsx": "ts", ".rs": "rust", ".py": "python"}
MINIFIED = re.compile(r"(\.min\.js$|[-.]bundle\.js$|libsodium|noble-|jsQR|qrcode|"
                      r"transformers\.min|whisper|tokenizer\.json)")
MAX_BYTES = 8_000_000
MAX_ENTRIES = 250          # per section, per page, before splitting
MAX_PART_LINES = 400       # hard cap on lines in one part file

JS_KEYWORDS = {
    "if", "for", "while", "switch", "catch", "return", "typeof", "function",
    "else", "do", "try", "new", "delete", "void", "await", "yield", "in", "of",
    "case", "throw", "super", "import", "constructor", "with",
}
JS_FUNC = re.compile(r"^[ \t]*(?:async[ \t]+)?function[ \t]*\*?[ \t]*([A-Za-z_$][\w$]*)[ \t]*\(([^)]*)")
JS_ASSIGN = re.compile(
    r"^[ \t]*(?:var|let|const)[ \t]+([A-Za-z_$][\w$]*)[ \t]*=[ \t]*(?:async[ \t]+)?"
    r"(?:function[ \t]*\*?[ \t]*[A-Za-z_$\w]*[ \t]*\(([^)]*)\)"
    r"|\(([^)]*)\)[ \t]*=>"
    r"|([A-Za-z_$][\w$]*)[ \t]*=>)")
JS_METHOD = re.compile(r"^[ \t]{2,}(?:async[ \t]+|static[ \t]+|get[ \t]+|set[ \t]+)*"
                       r"([A-Za-z_$][\w$]*)[ \t]*\(([^)]*)\)[ \t]*\{")
JS_CLASS = re.compile(r"^[ \t]*class[ \t]+([A-Za-z_$][\w$]*)")
JS_IMPORT = re.compile(r"""^[ \t]*import\s+(?:([\w$*{},\s]+?)\s+from\s+)?['"]([^'"]+)['"]""")
RS_FN = re.compile(r"^[ \t]*(?:pub(?:\([^)]*\))?[ \t]+)?(?:async[ \t]+)?(?:unsafe[ \t]+)?"
                   r"(?:const[ \t]+)?fn[ \t]+([A-Za-z_]\w*)")
RS_IMPL = re.compile(r"^[ \t]*impl(?:<[^>]*>)?[ \t]+(?:[\w:<>]+[ \t]+for[ \t]+)?([A-Za-z_]\w*)")
RS_USE = re.compile(r"^[ \t]*(?:pub[ \t]+)?use[ \t]+([\w:{}*,\s]+);")
PY_DEF = re.compile(r"^[ \t]*(?:async[ \t]+)?def[ \t]+([A-Za-z_]\w*)[ \t]*\(([^)]*)")
PY_CLASS = re.compile(r"^[ \t]*class[ \t]+([A-Za-z_]\w*)")
PY_IMPORT = re.compile(r"^[ \t]*(?:from[ \t]+([\w.]+)[ \t]+import|import[ \t]+([\w.]+))")
CALL = re.compile(r"(?<![\w$])([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*){0,3})[ \t]*\(")
ROUTE = re.compile(r"""\.(?:route|get|post|put|patch|delete)[ \t]*\([ \t]*["'`]([^"'`]{2,})["'`]""")
INIT_JS = re.compile(r"^[ \t]{0,4}(?:document\.addEventListener|window\.addEventListener|"
                     r"new [A-Z]\w*\(|await [A-Za-z_$][\w$.]*\(|"
                     r"(?:const|let|var) [A-Za-z_$][\w$]* = new )")
INIT_RS = re.compile(r"(tauri::Builder|\.setup\(|fn main\(|\.run\(tauri::generate_context|"
                     r"tokio::main|Server::bind|axum::serve|Router::new)")


def slug(s, limit=100):
    out = re.sub(r"[^A-Za-z0-9_.$-]+", "_", s).strip("_")
    return (out or "x")[:limit]


def bucket(name):
    return hashlib.sha1(name.encode("utf-8", "replace")).hexdigest()[:2]


def walk(root):
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIRS and not d.startswith("."))
        for name in sorted(filenames):
            ext = os.path.splitext(name)[1]
            if ext not in EXTS:
                continue
            full = os.path.join(dirpath, name)
            if MINIFIED.search(name) or MINIFIED.search(full):
                continue
            try:
                if os.path.getsize(full) > MAX_BYTES:
                    continue
            except OSError:
                continue
            yield full


def read(path):
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as fh:
            return fh.read().splitlines()
    except OSError:
        return []


def parse_file(path, root, lang):
    rel = os.path.relpath(path, root).replace(os.sep, "/")
    lines = read(path)
    defs, calls, imports, class_ctx, current = [], [], [], None, None

    for i, raw in enumerate(lines, 1):
        line = raw.rstrip("\n")
        if lang in ("js", "ts"):
            m = JS_CLASS.match(line)
            if m:
                class_ctx = m.group(1)
                defs.append({"name": class_ctx, "line": i, "kind": "class", "params": "", "owner": None})
                continue
            m = JS_FUNC.match(line)
            if m:
                defs.append({"name": m.group(1), "line": i, "kind": "function",
                             "params": (m.group(2) or "").strip()[:200], "owner": class_ctx})
                current = m.group(1)
            else:
                m = JS_ASSIGN.match(line)
                if m:
                    defs.append({"name": m.group(1), "line": i, "kind": "function",
                                 "params": (m.group(2) or m.group(3) or m.group(4) or "").strip()[:200],
                                 "owner": class_ctx})
                    current = m.group(1)
                else:
                    m = JS_METHOD.match(line)
                    if m and m.group(1) not in JS_KEYWORDS:
                        defs.append({"name": m.group(1), "line": i, "kind": "method",
                                     "params": (m.group(2) or "").strip()[:200], "owner": class_ctx})
                        current = m.group(1)
            m = JS_IMPORT.match(line)
            if m:
                imports.append({"from": m.group(2), "names": (m.group(1) or "").strip()[:200]})
        elif lang == "rust":
            m = RS_IMPL.match(line)
            if m:
                class_ctx = m.group(1)
                defs.append({"name": class_ctx, "line": i, "kind": "impl", "params": "", "owner": None})
                continue
            m = RS_FN.match(line)
            if m:
                defs.append({"name": m.group(1), "line": i, "kind": "fn",
                             "params": line.split("fn", 1)[1][:200].strip(), "owner": class_ctx})
                current = m.group(1)
            m = RS_USE.match(line)
            if m:
                imports.append({"from": m.group(1).strip()[:200], "names": ""})
        else:
            m = PY_CLASS.match(line)
            if m:
                class_ctx = m.group(1)
                defs.append({"name": class_ctx, "line": i, "kind": "class", "params": "", "owner": None})
                continue
            m = PY_DEF.match(line)
            if m:
                defs.append({"name": m.group(1), "line": i, "kind": "def",
                             "params": (m.group(2) or "").strip()[:200], "owner": class_ctx})
                current = m.group(1)
            m = PY_IMPORT.match(line)
            if m:
                imports.append({"from": (m.group(1) or m.group(2) or "")[:200], "names": ""})

        for cm in CALL.finditer(line):
            full = cm.group(1)
            short = full.rsplit(".", 1)[-1]
            if short in JS_KEYWORDS or short[0].isdigit():
                continue
            calls.append({"to": short, "expr": full[:120], "file": rel, "line": i, "from": current})

    return {"path": rel, "lang": lang, "loc": len(lines), "defs": defs,
            "calls": calls, "imports": imports}


def write(path, lines):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write("\n".join(lines) + "\n")
    return len(lines)


def split_write(base_path, title, head, entries, render, up_links):
    """Write entries, splitting into parts when the page would get dense.

    A split page becomes a redirect stub (base_path) whose whole job is to send
    the reader to the numbered parts — same idea as a hash bucket overflow.
    """
    if len(entries) <= MAX_ENTRIES and len(entries) <= MAX_PART_LINES:
        return write(base_path, [f"# {title}", "", *up_links, "", *head, *[render(e) for e in entries]])
    parts = [entries[i:i + MAX_ENTRIES] for i in range(0, len(entries), MAX_ENTRIES)]
    stem = base_path[:-3]
    lines = [f"# {title} — split into {len(parts)} parts",
             "", *up_links, "",
             f"{len(entries)} entries exceed {MAX_ENTRIES} per page, so the body lives in parts:",
             ""]
    for n in range(len(parts)):
        name = os.path.basename(f"{stem}.part{n+1}.md")
        lines.append(f"- [{name}]({name}) — entries {n*MAX_ENTRIES+1}–{n*MAX_ENTRIES+len(parts[n])}")
    write(base_path, lines)
    total = len(lines)
    for n, chunk in enumerate(parts, 1):
        total += write(f"{stem}.part{n}.md",
                       [f"# {title} (part {n}/{len(parts)})", "",
                        f"[← back to the redirect stub]({os.path.basename(base_path)})", *up_links, "",
                        *head, *[render(e) for e in chunk]])
    return total


def build(root, out):
    t0 = time.time()
    files = [parse_file(f, root, EXTS[os.path.splitext(f)[1]]) for f in walk(root)]
    files = [f for f in files if f["loc"]]

    defs_index, callers, callees = {}, {}, {}
    for f in files:
        for d in f["defs"]:
            defs_index.setdefault(d["name"], []).append(
                {"file": f["path"], "line": d["line"], "kind": d["kind"],
                 "params": d["params"], "owner": d["owner"]})
    for f in files:
        for c in f["calls"]:
            callers.setdefault(c["to"], []).append(
                {"file": c["file"], "line": c["line"], "from": c["from"], "expr": c["expr"]})
            if c["from"]:
                callees.setdefault(c["from"], []).append(
                    {"file": c["file"], "line": c["line"], "to": c["to"],
                     "expr": c["expr"], "from": c["from"]})

    routes, inits = [], []
    for f in files:
        for i, line in enumerate(read(os.path.join(root, f["path"])), 1):
            r = ROUTE.search(line)
            if r:
                routes.append((f["path"], i, r.group(1)[:120]))
            if (f["lang"] in ("js", "ts") and INIT_JS.match(line)) or \
               (f["lang"] == "rust" and INIT_RS.search(line)) or \
               (f["lang"] == "python" and line.startswith("if __name__")):
                inits.append((f["path"], i, line.strip()[:160]))

    os.makedirs(out, exist_ok=True)
    with open(os.path.join(out, "graph.json"), "w", encoding="utf-8") as fh:
        json.dump({"root": os.path.abspath(root),
                   "generated": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                   "files": [{"path": f["path"], "loc": f["loc"], "lang": f["lang"],
                              "defs": f["defs"], "imports": f["imports"]} for f in files],
                   "defs": defs_index, "calls": callers, "callees": callees,
                   "routes": [{"file": a, "line": b, "route": c} for a, b, c in routes],
                   "init": [{"file": a, "line": b, "code": c} for a, b, c in inits]},
                  fh, separators=(",", ":"))

    symbols = sorted(set(defs_index) | set(callers))
    files_written, bytes_written, biggest = 0, 0, (0, "")

    def track(path, nlines):
        nonlocal files_written, bytes_written, biggest
        size = os.path.getsize(path)
        files_written += 1
        bytes_written += size
        if size > biggest[0]:
            biggest = (size, os.path.relpath(path, out))
        return nlines

    def sym_link(name, prefix):
        return f"[`{name}`]({prefix}symbols/{bucket(name)}/{slug(name)}.md)"

    # ---- symbols: one page per symbol, both directions on the page ----
    per_bucket = {}
    for name in symbols:
        b = bucket(name)
        per_bucket.setdefault(b, []).append(name)
        d = defs_index.get(name, [])
        up = [f"[index](../../INDEX.md) · [symbols](../INDEX.md) · "
              f"[bucket {b}]({os.path.basename(band_path(out, 'symbols', b))})"]
        head = []
        if d:
            head.append(f"## definitions ({len(d)})")
            for dd in d:
                head.append(f"- `{dd['file']}:{dd['line']}` [{dd['kind']}]"
                            + (f" owner=**{dd['owner']}**" if dd["owner"] else "")
                            + (f" `({dd['params'][:140]})`" if dd["params"] else ""))
        else:
            head.append("## definitions (0)")
            head.append("- none in scanned sources (vendor, stdlib or generated)")
        head.append("")
        in_entries = callers.get(name, [])
        out_calls = callees.get(name, [])
        head_in = head + [f"## incoming — called by ({len(in_entries)})", ""]
        head_out = head + [f"## outgoing — calls ({len(out_calls)})", ""]

        def render_in(c):
            where = f"{c['file']}:{c['line']}"
            return (f"- `{where}`" + (f" in **{c['from']}**" if c["from"] else " (top level)")
                    + f" `{c['expr']}`"
                    + (f" → {sym_link(c['from'], '../../')}" if c["from"] in defs_index else ""))

        base = os.path.join(out, "symbols", b, slug(name) + ".md")
        n1 = split_write(base, f"symbol: {name}", head_in,
                         in_entries, render_in, up)

        def render_out(c):
            return (f"- `{c['file']}:{c['line']}` → {sym_link(c['to'], '../../')}"
                    + f" `{c['expr']}`"
                    + (f" (from **{c['from']}**)" if c["from"] else ""))
        # outgoing lives on its own page so a hub's caller list cannot bury it
        base_out = os.path.join(out, "symbols", b, slug(name) + ".out.md")
        n2 = split_write(base_out, f"symbol: {name} — outgoing", head_out,
                         out_calls, render_out, up)
        track(base, n1); track(base_out, n2)

    # bucket indexes: the redirect chain's middle layer
    for b, names in per_bucket.items():
        lines = [f"# symbols bucket {b}", "", f"[index](../../INDEX.md) · [all buckets](../INDEX.md)", ""]
        for name in names:
            lines.append(f"- {sym_link(name, '../../')} — {len(defs_index.get(name, []))} def, "
                         f"{len(callers.get(name, []))} in, {len(callees.get(name, []))} out")
        p = os.path.join(out, "symbols", b, "INDEX.md")
        write(p, lines); track(p, len(lines))
    p = os.path.join(out, "symbols", "INDEX.md")
    lines = ["# symbols", "", "[root index](../INDEX.md)", "",
             f"{len(symbols)} symbols in {len(per_bucket)} buckets (sha1 prefix).", ""]
    for b in sorted(per_bucket):
        lines.append(f"- [bucket {b}]({b}/INDEX.md) — {len(per_bucket[b])} symbols")
    write(p, lines); track(p, len(lines))

    # ---- files: one page per source file ----
    fb = {}
    for f in files:
        b = bucket(f["path"])
        fb.setdefault(b, []).append(f)
        head = [f"{f['loc']} loc · {len(f['defs'])} definitions · lang {f['lang']}", ""]
        if f["imports"]:
            head += ["## imports", ""] + [f"- `{i['from']}` {i['names']}".rstrip()
                                          for i in f["imports"][:120]] + [""]
        head += ["## definitions", ""]
        entries = []
        for d in f["defs"]:
            cs = len(callers.get(d["name"], []))
            entries.append(f"- `{d['name']}` :{d['line']} [{d['kind']}]"
                           + (f" owner={d['owner']}" if d["owner"] else "")
                           + (f" `({d['params'][:110]})`" if d["params"] else "")
                           + f" — {cs} call site(s) → {sym_link(d['name'], '../../')}")
        p = os.path.join(out, "files", b, slug(f["path"]) + ".md")
        up_f = [f"[index](../../INDEX.md) · [files](../INDEX.md) · [bucket {b}](INDEX.md)"]
        # A file with hundreds of definitions is exactly the case that needs parts.
        n = split_write(p, f"file: {f['path']}", head, entries, lambda x: x, up_f)
        track(p, n)
    for b, fl in fb.items():
        lines = [f"# files bucket {b}", "", "[files](../INDEX.md)", ""]
        for f in fl:
            lines.append(f"- [{f['path']}]({slug(f['path'])}.md) — {f['loc']} loc, {len(f['defs'])} defs")
        p = os.path.join(out, "files", b, "INDEX.md")
        write(p, lines); track(p, len(lines))
    p = os.path.join(out, "files", "INDEX.md")
    lines = ["# files", "", "[root index](../INDEX.md)", "", f"{len(files)} files in {len(fb)} buckets.", ""]
    for b in sorted(fb):
        lines.append(f"- [bucket {b}]({b}/INDEX.md) — {len(fb[b])} files")
    write(p, lines); track(p, len(lines))

    # ---- routes / init: bucketed the same way ----
    def bucket_file(kind, rows):
        groups = {}
        for r in rows:
            groups.setdefault(bucket(r[0] + ":" + str(r[1])), []).append(r)
        for b, rs in groups.items():
            lines = [f"# {kind} bucket {b}", "", f"[{kind}](../INDEX.md)", ""]
            lines += [f"- `{a}:{b2}` {c}" for a, b2, c in rs]
            p = os.path.join(out, kind, b + ".md")
            write(p, lines); track(p, len(lines))
        p = os.path.join(out, kind, "INDEX.md")
        lines = [f"# {kind}", "", "[root index](../INDEX.md)", "", f"{len(rows)} entries in {len(groups)} buckets.", ""]
        for b in sorted(groups):
            lines.append(f"- [{b}]({b}.md) — {len(groups[b])} entries")
        write(p, lines); track(p, len(lines))

    bucket_file("routes", routes)
    bucket_file("init", inits)

    unres = sorted(n for n in callers if n not in defs_index)
    top = sorted(defs_index, key=lambda n: -len(callers.get(n, [])))[:60]
    total_defs = sum(len(v) for v in defs_index.values())
    total_calls = sum(len(v) for v in callers.values())

    root_lines = [
        "# codegraph — sharded, bidirectional index", "",
        f"generated {time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())} · "
        f"{len(files)} files · {sum(f['loc'] for f in files)} loc · {total_defs} defs · "
        f"{total_calls} call sites · {len(symbols)} symbol pages", "",
        "## go to", "",
        "- [symbols](symbols/INDEX.md) — every symbol, bucketed; each page lists **incoming and outgoing**",
        "- [files](files/INDEX.md) — per-file definitions with call counts",
        "- [routes](routes/INDEX.md) — HTTP route registrations",
        "- [init](init/INDEX.md) — process/bootstrap points",
        "- [STATS.md](STATS.md) — density, unresolved targets, biggest files",
        "",
        "Every page links back up (page → bucket → category → this file) and across",
        "(symbol ↔ symbol), so the graph is walked in either direction.", "",
        "## hardest-working symbols", "",
    ]
    for n in top[:30]:
        root_lines.append(f"- {sym_link(n, '')} — {len(callers.get(n, []))} in, "
                          f"{len(callees.get(n, []))} out, defined "
                          f"{defs_index[n][0]['file']}:{defs_index[n][0]['line']}")
    p = os.path.join(out, "INDEX.md")
    write(p, root_lines); track(p, len(root_lines))

    stats = ["# codegraph stats", "",
             f"{len(files)} files · {sum(f['loc'] for f in files)} loc · {total_defs} defs · "
             f"{total_calls} call sites · {len(symbols)} symbols · {len(routes)} routes · {len(inits)} init points",
             f"unresolved call targets: {len(unres)}",
             f"pages written: {files_written} · total {bytes_written/1e6:.2f} MB · "
             f"largest {biggest[1]} ({biggest[0]/1024:.0f} KB)", ""]
    write(os.path.join(out, "STATS.md"), stats)

    print(f"built in {time.time()-t0:.1f}s → {out}")
    print(f"  {len(files)} files · {total_defs} defs · {total_calls} call sites · "
          f"{len(symbols)} symbols · {len(routes)} routes · {len(inits)} init")
    print(f"  {files_written} pages · {bytes_written/1e6:.1f} MB total · "
          f"largest {biggest[1]} ({biggest[0]/1024:.0f} KB) · "
          f"graph.json {os.path.getsize(os.path.join(out,'graph.json'))/1e6:.1f} MB")


def band_path(out, kind, b):
    return os.path.join(out, kind, b, "INDEX.md")


def load(out):
    path = os.path.join(out, "graph.json")
    if not os.path.exists(path):
        sys.exit(f"no graph at {path} — run `codegraph.py build` first")
    with open(path, encoding="utf-8") as fh:
        return json.load(fh)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("command")
    ap.add_argument("arg", nargs="?")
    ap.add_argument("--root", default=".")
    ap.add_argument("--out", default=None)
    ap.add_argument("--limit", type=int, default=40)
    a = ap.parse_args()
    out = a.out or os.path.join(a.root, ".codegraph")
    cmd = a.command
    if cmd == "build":
        build(a.root, out)
        return
    g = load(out)
    if cmd == "stats":
        print(open(os.path.join(out, "STATS.md"), encoding="utf-8").read())
        return
    if cmd == "index":
        print(open(os.path.join(out, "INDEX.md"), encoding="utf-8").read())
        return
    if cmd in ("find", "neighbors"):
        if not a.arg:
            sys.exit("usage: codegraph.py find <symbol>")
        name = a.arg.rsplit(".", 1)[-1]
        b = bucket(name)
        print(f"== {name} ==")
        print(f"page: .codegraph/symbols/{b}/{slug(name)}.md  (+ .out.md for outgoing)")
        for d in g["defs"].get(name, []):
            print(f"  def {d['file']}:{d['line']} [{d['kind']}]"
                  + (f" owner={d['owner']}" if d["owner"] else "")
                  + (f"  ({d['params'][:140]})" if d["params"] else ""))
        if not g["defs"].get(name):
            print("  (no definition in scanned sources)")
        ins, outs = g["calls"].get(name, []), g["callees"].get(name, [])
        print(f"  incoming {len(ins)}:")
        for c in ins[: a.limit]:
            print(f"    {c['file']}:{c['line']}" + (f"  in {c['from']}()" if c["from"] else "  (top level)")
                  + f"  `{c['expr']}`")
        if len(ins) > a.limit:
            print(f"    … {len(ins)-a.limit} more (page lists all)")
        print(f"  outgoing {len(outs)}:")
        for c in outs[: a.limit]:
            print(f"    {c['file']}:{c['line']}  → {c['to']}  `{c['expr']}`")
        if len(outs) > a.limit:
            print(f"    … {len(outs)-a.limit} more (page lists all)")
        return
    if cmd == "file":
        frag = (a.arg or "").lower()
        for f in g["files"]:
            if frag in f["path"].lower():
                print(f"== {f['path']} ({f['loc']} loc) == page: .codegraph/files/"
                      f"{bucket(f['path'])}/{slug(f['path'])}.md")
                for d in f["defs"]:
                    print(f"  {d['line']:>6} {d['kind']:<9} {d['name']}"
                          + (f" ({d['params'][:90]})" if d["params"] else ""))
        return
    if cmd == "init":
        print(f"== init points ({len(g['init'])}) ==")
        for it in g["init"][: a.limit * 4]:
            print(f"  {it['file']}:{it['line']}  {it['code']}")
        return
    if cmd == "routes":
        print(f"== routes ({len(g['routes'])}) ==")
        for r in g["routes"]:
            print(f"  {r['route']:<40} {r['file']}:{r['line']}")
        return
    sys.exit(f"unknown command {cmd}")


if __name__ == "__main__":
    main()
