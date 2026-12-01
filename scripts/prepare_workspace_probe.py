"""Copy the isolated fixture into an already-built desktop frontend.

Run only before building the explicit workspace probe example. The ordinary
release build never runs this script or includes these fixture files.
"""
from pathlib import Path
import shutil
import subprocess

root = Path(__file__).resolve().parents[1]
source = root / "apps/desktop/src-tauri/probe-web"
dist = root / "apps/desktop/dist"
if not (dist / "index.html").is_file():
    raise SystemExit("Build the desktop frontend first")
for name in ("workspace-probe.html", "workspace-probe-bootstrap.html"):
    shutil.copyfile(source / name, dist / name)
# Use the installed desktop dependency rather than runtime-injected globals.
# Vite installs esbuild in this same locked npm dependency tree.
subprocess.run(
    ["node", "--input-type=module", "-e",
     "import { build } from 'esbuild'; await build({entryPoints:[process.argv[1]],bundle:true,format:'iife',platform:'browser',outfile:process.argv[2]});",
     str(source / "probe.js"), str(dist / "probe.js")],
    cwd=root / "apps/desktop", check=True,
)
print("Prepared unique embedded workspace probe assets and bundled IPC API")
