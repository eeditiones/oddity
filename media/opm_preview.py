# Preview helper for ODDity: transforms XML with opm on request.
#
# Started by the extension with the Python interpreter opm is installed in.
# Reads one JSON request per line on stdin and writes one JSON reply per line
# on stdout. Anything else opm prints goes to stderr, so it can never corrupt
# the replies.
#
# Request:  {"id": 1, "root": "/project", "file": "/project/data/a.xml",
#            "text": "<TEI …", "mode": "web"}
# Reply:    {"id": 1, "ok": true, "output": "<html…", "assets": {"name": "/abs/path"},
#            "odd": "/abs/main.odd"}
#       ("odd": the ODD opm picked for the document, by its odd_rules or the
#        configured one; null for opm's packaged default. The typst and latex
#        replies carry it too.)
#       or  {"id": 1, "ok": false, "error": "…", "traceback": "…"}
#
# On start it writes {"ready": true, "version": "0.10.0", "features": ["latex"]}:
# the installed opm, and the optional output modes it has (see _features).
#
# Mode "chunk" takes "out" (a directory) instead of using "text", and replies
# {"id": 1, "ok": true, "dir": "/out", "landing": "a.xml/001.html"}.
#
# Mode "collection" chunks every XML file directly in "folder" into "out", as
# `opm chunk <folder>` does, and replies {"id": 1, "ok": true, "dir": "/out",
# "landing": "index.html"}. While it runs it writes progress lines:
# {"id": 1, "progress": {"doc": 2, "docs": 5, "name": "b.xml", "done": 3, "total": 12}}
# (total is 0 until the chunker knows it).
#
# Mode "trace" takes "channel" and replies which ODD model handled each
# element; see _trace.
#
# Mode "typst" also takes "typst" (the typst command) and "out" (a directory),
# compiles the Typst output to one SVG per page there, and replies
# {"id": 1, "ok": true, "output": "<typst source>", "dir": "/out",
#  "pages": ["page-1.svg", …]}. With "pdf" (a file) instead of "out", it writes
# a PDF there and replies {"id": 1, "ok": true, "pdf": "/a.pdf"}.
#
# Mode "latex" also takes "texPath" (more folders to look for the LaTeX engine
# in) and "out" (a directory), compiles the source with the engine opm picks,
# as `opm transform -t latex -o x.pdf` does, to out/document.pdf, and replies
# {"id": 1, "ok": true, "output": "<latex source>", "dir": "/out",
#  "document": "document.pdf"}. Without an engine it replies
# {"id": 1, "ok": true, "output": "<latex source>", "missing": "<what to install>"}.
# With "pdf" (a file) instead of "out", it writes the PDF there and replies
# {"id": 1, "ok": true, "pdf": "/a.pdf"}.
import json
import re
import subprocess
import sys
import time
import traceback
from pathlib import Path

_stdout = sys.stdout
sys.stdout = sys.stderr

from lxml import etree  # noqa: E402
from opm import Project  # noqa: E402

_projects: dict[Path, tuple[float, Project]] = {}
_project_root: Path | None = None


def _use_project(root: Path) -> None:
    """Make root the project Python imports from.

    Most projects have an `extensions` package, so the one imported first would
    shadow the next: drop the previous project's import path and modules before
    root's are used. (As OPM Studio's glue.py does.)
    """
    global _project_root
    import importlib
    if _project_root is not None and _project_root != root:
        prefix = str(_project_root) + '/'
        sys.path[:] = [p for p in sys.path if p != str(_project_root) and not p.startswith(prefix)]
        for name, module in list(sys.modules.items()):
            if (getattr(module, '__file__', None) or '').startswith(prefix):
                del sys.modules[name]
        importlib.invalidate_caches()
    _project_root = root
    if str(root) not in sys.path:
        sys.path.insert(0, str(root))


def _project(root: Path) -> Project:
    """The project at root, loaded again when its opm.toml has changed."""
    config = root / 'opm.toml'
    mtime = config.stat().st_mtime
    cached = _projects.get(root)
    if cached and cached[0] == mtime:
        return cached[1]
    project = Project.load(config)
    _projects[root] = (mtime, project)
    return project


def _assets(project: Project, mode: str) -> dict[str, str]:
    """The files the mode's template links as assets/<name>, by name."""
    try:
        from opm.assets import resolve_assets
        from opm.output_modes import output_mode
        from opm.transform import template_assets
        sources = resolve_assets(project.root, template_assets(output_mode(mode), project.config))
    except Exception:  # an older opm, or a missing asset: the page still renders
        traceback.print_exc()
        return {}
    return {source.name: str(source) for source in sources}


def _run_transform(req: dict, mode: str) -> tuple[Project, str | bytes, str | None]:
    """Transform the editor's text; also returns the ODD that rendered it (None: opm's packaged default)."""
    root = Path(req['root'])
    file = Path(req['file'])
    _use_project(root)
    project = _project(root)
    # Parse the editor's text with the file's URL, so doc() and relative links
    # resolve against the real file although it may not be saved yet.
    parser = etree.XMLParser(remove_blank_text=False, resolve_entities=False)
    tree = etree.fromstring(req['text'].encode('utf-8'), parser, base_url=str(file)).getroottree()
    odd = _odd_for(project, root, tree, mode)
    # Pass the ODD on, so opm does not match its odd_rules a second time
    output = project.transform(tree, mode=mode, odd=odd, parameters={'input_path': str(file)})
    return project, output, str(odd) if odd else None


def _odd_for(project: Project, root: Path, tree, mode: str) -> Path | None:
    """The ODD opm renders tree with in mode: the first of its odd_rules that
    matches, else the configured one; None for opm's packaged default."""
    if hasattr(project, 'odd_for_document'):
        odd = project.odd_for_document(tree, mode)
    else:  # an opm without odd_rules
        from opm.output_modes import output_mode
        odd = project.config.odd_for_type(output_mode(mode).name)
    if odd is not None and not odd.is_absolute():
        odd = root / odd
    return odd


def _transform(req: dict) -> dict:
    mode = req.get('mode') or 'web'
    project, output, odd = _run_transform(req, mode)
    if isinstance(output, bytes):
        output = output.decode('utf-8', errors='replace')
    return {'ok': True, 'output': output, 'assets': _assets(project, mode), 'odd': odd}


def _trace(req: dict) -> dict:
    """Which ODD model processed each element, as `opm transform -t json` records it.

    "channel" names the output channel to record (web, print, …). Replies
    {"ok": true, "channel": "web", "odd": "/abs/main.odd",
     "sources": {"teipublisher.odd": "/abs/teipublisher.odd", …},
     "records": [[xpath, element, model, behaviour, suppressed], …],
     "models": {"tei-head16": {"predicate": …, "desc": …, "source": …}, …}}
    with the records in document order. "sources" maps the ODD names the
    models table uses to files, along the chain of schemaSpec/@source.
    """
    channel = req.get('channel') or 'web'
    mode = 'json' if channel == 'web' else f'json-{channel}'
    _, output, odd = _run_transform(req, mode)
    if isinstance(output, bytes):
        output = output.decode('utf-8', errors='replace')
    data = json.loads(output)
    records: list = []

    def walk(nodes: list) -> None:
        for node in nodes:
            if not isinstance(node, dict):
                continue
            if node.get('xpath'):
                records.append([node['xpath'], node.get('element'), node.get('model'),
                                node.get('behaviour'), bool(node.get('suppressed'))])
            walk(node.get('children') or [])

    walk(data.get('document') or [])
    return {'ok': True, 'channel': channel, 'odd': odd,
            'sources': _odd_chain(Path(odd)) if odd else {}, 'records': records,
            'models': data.get('models') or {}}


def _odd_chain(odd: Path) -> dict[str, str]:
    """The ODD and those it inherits from (schemaSpec/@source), by file name."""
    from opm.odd_compiler.parse_odd import resolve_schema_source
    found: dict[str, str] = {}
    todo = [odd]
    while todo:
        path = todo.pop(0).resolve()
        if path.name in found or not path.is_file():
            continue
        found[path.name] = str(path)
        try:
            spec = etree.parse(str(path)).getroot().find('.//{http://www.tei-c.org/ns/1.0}schemaSpec')
        except etree.XMLSyntaxError:
            continue
        for token in ((spec.get('source') or '').split() if spec is not None else []):
            if not token.startswith(('http:', 'https:')):
                todo.append(resolve_schema_source(token, path))
    return found


def _typst(req: dict) -> dict:
    """Compile the Typst output to SVG pages in req['out'], or to req['pdf'].

    Typst gets the source on stdin with the XML's folder as its root, as
    `opm transform -t typst` does, so image paths resolve next to the document.
    """
    _, source, odd = _run_transform(req, 'typst')
    if isinstance(source, bytes):
        source = source.decode('utf-8', errors='replace')
    file = Path(req['file'])
    command = [req['typst'], 'compile', '--root', str(file.parent)]
    if req.get('pdf'):
        target = Path(req['pdf'])
        command += ['--format', 'pdf', '-', str(target)]
    else:
        out = Path(req['out'])
        out.mkdir(parents=True, exist_ok=True)
        for old in out.glob('page-*.svg'):
            old.unlink()
        command += ['--format', 'svg', '-', str(out / 'page-{p}.svg')]
    result = subprocess.run(command, input=source.encode('utf-8'), capture_output=True, check=False)
    messages = result.stderr.decode('utf-8', errors='replace').strip()
    if messages:
        sys.stderr.write(messages + '\n')
    if result.returncode != 0:
        raise TypstError(messages or f'typst compile failed with exit status {result.returncode}')
    if req.get('pdf'):
        return {'ok': True, 'pdf': str(target)}
    pages = sorted(out.glob('page-*.svg'), key=lambda p: int(re.sub(r'\D', '', p.name) or 0))
    return {'ok': True, 'output': source, 'dir': str(out), 'pages': [p.name for p in pages], 'odd': odd}


class TypstError(Exception):
    """typst compile failed; the message is what Typst reported."""


def _latex(req: dict) -> dict:
    """The LaTeX output, compiled to PDF by the engine opm picks.

    opm's own compile_pdf does the build, with the engine opm.toml names in
    [transform.latex] engine, else lualatex, else tectonic, so the PDF is the
    one `opm transform -t latex -o x.pdf` writes. opm looks for the engine on
    PATH, which a VS Code started from the dock may lack: the folders in
    req["texPath"] are added to it, and this interpreter's own, where
    `pip install tecto` puts tectonic.
    """
    import contextlib
    import io
    import os
    from opm.latex_compile import compile_pdf, latex_executable
    project, source, odd = _run_transform(req, 'latex')
    if isinstance(source, bytes):
        source = source.decode('utf-8', errors='replace')
    path = os.environ.get('PATH', '').split(os.pathsep)
    extra = [*req.get('texPath', []), str(Path(sys.executable).parent)]
    os.environ['PATH'] = os.pathsep.join([*path, *(d for d in extra if d not in path)])
    engine = project.config.latex_engine
    try:
        executable = latex_executable(engine)
    except FileNotFoundError as e:
        if req.get('pdf'):
            raise
        return {'ok': True, 'output': source, 'missing': str(e), 'odd': odd}
    # compile_pdf prints the error from the LaTeX log to stderr: keep it for the reply
    log = io.StringIO()
    try:
        with contextlib.redirect_stderr(log):
            pdf = compile_pdf(source, root=Path(req['file']).parent, engine=executable)
    except Exception as e:
        messages = log.getvalue().strip()
        sys.stderr.write(messages + '\n')
        # opm's message points "above", to the log it printed: show the log instead
        name = Path(executable).name
        raise LatexError(f'{name} failed:\n\n{messages}' if messages else str(e)) from None
    if req.get('pdf'):
        target = Path(req['pdf'])
        target.write_bytes(pdf)
        return {'ok': True, 'pdf': str(target)}
    out = Path(req['out'])
    out.mkdir(parents=True, exist_ok=True)
    (out / 'document.pdf').write_bytes(pdf)
    return {'ok': True, 'output': source, 'dir': str(out), 'document': 'document.pdf', 'odd': odd}


class LatexError(Exception):
    """The LaTeX engine failed; the message ends with the error from its log."""


def _features() -> list[str]:
    """The output modes of this opm that older ones lack, and the extension offers only when present."""
    found = []
    try:
        from opm.output_modes import output_mode
        import opm.latex_compile  # noqa: F401
        output_mode('latex')
        found.append('latex')
    except Exception:  # an opm without LaTeX output
        pass
    return found


def _chunk(req: dict) -> dict:
    """Chunk the saved file into req['out'], as `opm chunk` does.

    `chunk` reads the file from disk and names the pages after it, so unsaved
    text cannot be chunked. Returns the page to open first: the document's
    first page rather than the collection index.
    """
    root = Path(req['root'])
    file = Path(req['file'])
    out = Path(req['out'])
    _use_project(root)
    project = _project(root)
    if not project.config.chunking:
        raise ValueError('This project has no [chunking] section in opm.toml, so there is nothing to chunk.')
    project.chunk(file, format='html', output_dir=out, overwrite=True)
    pages = sorted(p for p in (out / file.name).glob('*.html') if p.name != 'browse.html')
    landing = pages[0] if pages else out / 'index.html'
    return {'ok': True, 'dir': str(out), 'landing': landing.relative_to(out).as_posix()}


def _chunk_collection(req: dict) -> dict:
    """Chunk every XML file directly in req['folder'] into req['out'].

    Each document gets a subfolder of out, and out/index.html lists them.
    Subfolders are not searched, as with `opm chunk <folder>`.
    """
    from opm.project import chunk_input_files
    root = Path(req['root'])
    folder = Path(req['folder'])
    out = Path(req['out'])
    _use_project(root)
    project = _project(root)
    if not project.config.chunking:
        raise ValueError('This project has no [chunking] section in opm.toml, so there is nothing to chunk.')
    files = chunk_input_files(folder)
    if not files:
        raise ValueError(f'There are no XML files directly in {folder.name} to chunk.')
    current = [0, '']
    last = [0.0]

    def report(done: int, total: int, force: bool = False) -> None:
        # A page at a time would flood the pipe on large documents
        now = time.monotonic()
        if not force and now - last[0] < 0.1:
            return
        last[0] = now
        _write({'id': req.get('id'), 'progress': {'doc': current[0], 'docs': len(files),
                                                  'name': current[1], 'done': done, 'total': total}})

    def on_document(position: int, path: Path) -> None:
        current[:] = [position + 1, path.name]
        report(0, 0, True)

    project.chunk(folder, format='html', output_dir=out, overwrite=True,
                  on_document=on_document, on_progress=report)
    return {'ok': True, 'dir': str(out), 'landing': 'index.html'}


def _write(message: dict) -> None:
    _stdout.write(json.dumps(message) + '\n')
    _stdout.flush()


def main() -> None:
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req: dict = {}
        try:
            req = json.loads(line)
            mode = req.get('mode')
            run = {'chunk': _chunk, 'collection': _chunk_collection, 'typst': _typst, 'latex': _latex, 'trace': _trace}.get(mode, _transform)
            reply = run(req)
        except Exception as e:
            reply = {'ok': False, 'error': f'{type(e).__name__}: {e}', 'traceback': traceback.format_exc()}
        reply['id'] = req.get('id')
        _write(reply)


if __name__ == '__main__':
    import opm
    version = getattr(opm, '__version__', None)
    sys.stderr.write(f'opm {version or "?"} ready\n')
    sys.stderr.flush()
    # The extension checks the version against the oldest opm it supports
    _write({'ready': True, 'version': version, 'features': _features()})
    main()
