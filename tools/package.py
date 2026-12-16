"""Create a reproducible source archive from reviewed files only. Python 3.9+."""
import hashlib
import json
import os
from pathlib import Path
import re
import tempfile
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1]
FILES = """
.gitattributes .gitignore README.md SECURITY.md GUIDE.md orca-plugin.json tsconfig.json
bin/link-cli.mjs bin/oremote.mjs
src/agent.mjs src/binding.mjs src/board.tsx src/dashboard.mjs src/gpu.mjs
src/mcp.mjs src/sync.mjs src/tasks.mjs
tests/access.test.mjs tests/gpu.test.mjs tests/mcp.test.mjs tests/session.test.mjs tests/sync.test.mjs
src/jobs.mjs src/kube.mjs src/panel.check.ts src/panel.test.tsx src/panel.tsx
src/protocol.ts src/registry.mjs src/sample.ts src/shell.mjs src/status.mjs
src/transport.mjs src/worker.mjs tests/core.test.mjs tools/package.py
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


def package():
    files = {}
    names = FILES + (["LICENSE"] if (ROOT / "LICENSE").exists() else [])
    for name in sorted(names):
        path = ROOT / name
        if path.resolve() != path or not path.is_file():
            raise ValueError(f"Missing or linked file: {name}")
        files[name] = path.read_bytes()
        verify(name, files[name])
    version = json.loads(files["orca-plugin.json"])["version"]
    if not re.fullmatch(r"\d+\.\d+\.\d+", version):
        raise ValueError("Expected a numeric release version")
    dist = ROOT / "dist"
    if dist.is_symlink():
        raise ValueError("Refusing a symlinked dist directory")
    dist.mkdir(exist_ok=True)
    out = dist / f"remote-fleet-{version}.zip"
    with tempfile.TemporaryDirectory(dir=dist) as tmp:
        archive = Path(tmp) / out.name
        with ZipFile(archive, "w") as bundle:
            for name, data in files.items():
                entry = ZipInfo("remote-fleet/" + name)
                entry.create_system = 3
                entry.external_attr = (0o100755 if name == "bin/oremote.mjs" else 0o100644) << 16
                bundle.writestr(entry, data, compress_type=ZIP_DEFLATED, compresslevel=9)
        with ZipFile(archive) as bundle:
            if bundle.testzip() or len(bundle.namelist()) != len(files):
                raise ValueError("Archive verification failed")
        os.replace(archive, out)
    print(f"{len(files)} files, SHA256 {hashlib.sha256(out.read_bytes()).hexdigest()}  {out.name}")


if __name__ == "__main__":
    package()
