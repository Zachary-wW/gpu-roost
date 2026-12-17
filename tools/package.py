"""Create a reproducible source archive from reviewed files only. Python 3.9+."""
import argparse
import hashlib
import json
import os
from pathlib import Path
from posixpath import normpath
import re
import tempfile
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1]
FILES = """
.gitattributes
.gitignore
CHANGELOG.md
CONTRIBUTING.md
GUIDE.md
LICENSE
README.en.md
README.md
SECURITY.md
assets/icon.png
assets/sidebar.png
assets/workflow-dark.png
assets/workflow-en-dark.png
assets/workflow-en-light.png
assets/workflow-light.png
bin/link-cli.mjs
bin/gpu-roost.mjs
docs/connections.md
orca-plugin.json
skills/gpu-roost/SKILL.md
src/agent.mjs
src/binding.mjs
src/claim-cli.mjs
src/claim-service.mjs
src/claims.mjs
src/dashboard.mjs
src/host-gpu.mjs
src/jobs.mjs
src/kube.mjs
src/mcp.mjs
src/placement-overlap.mjs
src/process-read.mjs
src/registry.mjs
src/resource-contract.d.ts
src/resource-contract.mjs
src/resource-read.mjs
src/setup.mjs
src/shell.mjs
src/status.mjs
src/sync.mjs
src/tasks.mjs
src/transport.mjs
src/ui/controls.js
src/ui/demo.js
src/ui/forms.js
src/ui/gpu-view.js
src/ui/i18n.js
src/ui/panel.css
src/ui/panel.html
src/ui/panel.js
src/ui/setup.js
src/worker.mjs
tests/access.test.mjs
tests/claim-adapters.test.mjs
tests/claim-cli.test.mjs
tests/claims.test.mjs
tests/core.test.mjs
tests/fixtures/resource-contract.json
tests/identity.test.mjs
tests/host-gpu.test.mjs
tests/mcp.test.mjs
tests/process-read.test.mjs
tests/resource-contract.test.mjs
tests/resource-ledger.test.mjs
tests/resource-read.test.mjs
tests/session.test.mjs
tests/setup.test.mjs
tests/sync.test.mjs
tests/ui-worker.test.mjs
tools/package.py
tools/panel_fixture.py
tools/readme-preview.py
tools/test-forms.py
tools/test-panel.py
""".split()

# Catch common mistakes before packaging. This cannot replace reviewing the diff.
CHECKS = {
    "private key": r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----",
    "public key": r"(?:ssh-ed25519|ssh-rsa)\s+[a-z0-9+/]{32,}",
    "token": r"\b(?:gh[pousr]_|github_pat_|AKIA|sk-)[\w-]{16,}",
    "credential": r"""(?:password|secret|authorization|api[_-]?key|access[_-]?token)["']?\s*[:=]\s*["']?[^\s"'`]{8,}""",
    "kube data": r"(?:client-key-data|certificate-authority-data|client-certificate-data):\s*\S{10,}",
    "local path": r"/(?:Users|home/users)/[a-z0-9_.-]+/",
    "private IP": r"\b(?:10\.\d+|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d+\.\d+\b",
    "email": r"\b[\w.+-]+@(?!(?:[\w-]+\.)*example\.(?:com|org|net)\b)[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}\b",
}


def verify(name, data):
    text = data.decode("utf-8")
    if "\0" in text:
        raise ValueError(f"Binary content in {name}")
    for reason, pattern in CHECKS.items():
        if re.search(pattern, text, re.I):
            raise ValueError(f"Review {name}: possible {reason}")


def check_docs(files):
    """Check relative Markdown links, HTML images and simple heading anchors."""
    for name, data in files.items():
        if not name.endswith(".md"):
            continue
        text = data.decode()
        links = re.findall(r'\]\(([^)]+)\)|(?:href|src|srcset)="([^"]+)"', text)
        for markdown, html in links:
            link = markdown or html
            if link.startswith(("https://", "http://", "mailto:")):
                continue
            path, _, anchor = link.partition("#")
            target = normpath(str(Path(name).parent / path)) if path else name
            if target not in files:
                raise ValueError(f"Missing link in {name}: {link}")
            if anchor:
                headings = re.findall(r"^#+ (.+)$", files[target].decode(), re.M)
                if anchor not in {h.lower().replace(" ", "-") for h in headings}:
                    raise ValueError(f"Missing heading in {name}: {link}")


def package(check_only=False):
    files = {}
    for name in sorted(FILES):
        path = ROOT / name
        if path.resolve() != path or not path.is_file():
            raise ValueError(f"Missing or linked file: {name}")
        files[name] = path.read_bytes()
        if name.startswith("assets/") and name.endswith(".png"):
            if not files[name].startswith(b"\x89PNG\r\n\x1a\n") or len(files[name]) > 256 * 1024:
                raise ValueError(f"Invalid PNG: {name}")
        else:
            verify(name, files[name])
    version = json.loads(files["orca-plugin.json"])["version"]
    if not re.fullmatch(r"\d+\.\d+\.\d+", version):
        raise ValueError("Expected a numeric release version")
    check_docs(files)
    if check_only:
        print(f"Checked {len(files)} source files and documentation links")
        return
    dist = ROOT / "dist"
    if dist.is_symlink():
        raise ValueError("Refusing a symlinked dist directory")
    dist.mkdir(exist_ok=True)
    out = dist / f"gpu-roost-{version}.zip"
    with tempfile.TemporaryDirectory(dir=dist) as tmp:
        archive = Path(tmp) / out.name
        with ZipFile(archive, "w") as bundle:
            for name, data in files.items():
                entry = ZipInfo("gpu-roost/" + name)
                entry.create_system = 3
                entry.external_attr = (0o100755 if name == "bin/gpu-roost.mjs" else 0o100644) << 16
                bundle.writestr(entry, data, compress_type=ZIP_DEFLATED, compresslevel=9)
        with ZipFile(archive) as bundle:
            if bundle.testzip() or len(bundle.namelist()) != len(files):
                raise ValueError("Archive verification failed")
        os.replace(archive, out)
    print(f"{len(files)} files, SHA256 {hashlib.sha256(out.read_bytes()).hexdigest()}  {out.name}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="Validate inputs without writing a ZIP")
    package(parser.parse_args().check)
