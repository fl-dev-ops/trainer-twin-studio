"""Downloads the turn-1-mini model (p99lab, Apache-2.0) once, at a fixed version: `python -m calls.turn_model`.

Run it when setting up and when building the image; calls never download anything.
"""

from __future__ import annotations

import hashlib
import os
import urllib.request
from pathlib import Path

REVISION = "d548240397d5449901559eb09f87cdfcad70420e"
BASE = f"https://huggingface.co/p99lab/turn-1-mini/resolve/{REVISION}"
# NOTICE has to stay beside the model (Apache-2.0, section 4).
FILES = {"turn-1-mini.step.onnx": ("onnx/turn-1-mini.step.onnx", "e747b182d685c7db489a3ea2e12bdcd65bac506fcddec00ed3cd0bf9f209fd11"), "NOTICE": ("NOTICE", None), "LICENSE": ("LICENSE", None)}
FOLDER = Path(os.getenv("TURN_MODEL_DIR") or Path(__file__).resolve().parents[2] / "models" / "turn-1-mini")


def model_path() -> Path:
    path = FOLDER / "turn-1-mini.step.onnx"
    if not path.exists():
        raise RuntimeError(f"The turn model is missing ({path}). Run: PYTHONPATH=src python -m calls.turn_model")
    return path


def download() -> None:
    FOLDER.mkdir(parents=True, exist_ok=True)
    for name, (remote, expected) in FILES.items():
        target = FOLDER / name
        if target.exists():
            continue
        with urllib.request.urlopen(f"{BASE}/{remote}", timeout=120) as response:
            data = response.read()
        if expected and hashlib.sha256(data).hexdigest() != expected:
            raise RuntimeError(f"{name} is not the file we tested; nothing was saved")
        part = target.with_suffix(".part")
        part.write_bytes(data)
        part.replace(target)
        print(f"Saved {target}")


if __name__ == "__main__":
    download()
