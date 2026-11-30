"""Copy the isolated fixture into an already-built desktop frontend.

Run only before building the explicit workspace probe example. The ordinary
release build never runs this script or includes these fixture files.
"""
from pathlib import Path
import shutil

root = Path(__file__).resolve().parents[1]
source = root / "apps/desktop/src-tauri/probe-web"
dist = root / "apps/desktop/dist"
if not (dist / "index.html").is_file():
    raise SystemExit("Build the desktop frontend first")
for name in ("workspace-probe.html", "probe.js"):
    shutil.copyfile(source / name, dist / name)
print("Prepared unique embedded workspace probe assets")
