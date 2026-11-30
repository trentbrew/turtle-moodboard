#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.10"
# dependencies = [
#   "open-clip-torch>=2.26.1",
#   "pillow>=10.4.0",
#   "numpy>=1.26.0",
#   "torch>=2.3.0",
# ]
# ///
"""
Optional local semantic embedding worker for Turtle Moodboard.
Reads JSON-lines commands from stdin and writes JSON-lines results to stdout.
Commands:
  {"op": "ping"}
  {"op": "embed_text", "query": "warm brutalist concrete"}
  {"op": "embed_images", "items": [{"id": "...", "path": "..."}]}
"""

import json
import sys
from pathlib import Path

import numpy as np
import open_clip
import torch
from PIL import Image

MODEL_NAME = "ViT-B-32"
PRETRAINED = "laion2b_s34b_b79k"

_state = {}


def get_model():
    if "model" not in _state:
        device = "cuda" if torch.cuda.is_available() else "cpu"
        model, _, preprocess = open_clip.create_model_and_transforms(MODEL_NAME, pretrained=PRETRAINED)
        model = model.to(device).eval()
        tokenizer = open_clip.get_tokenizer(MODEL_NAME)
        _state.update({"model": model, "preprocess": preprocess, "tokenizer": tokenizer, "device": device})
    return _state["model"], _state["preprocess"], _state["tokenizer"], _state["device"]


def norm_list(vec: np.ndarray) -> list[float]:
    n = float(np.linalg.norm(vec))
    if n > 1e-8:
        vec = vec / n
    return [float(x) for x in vec.tolist()]


def main():
    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            op = req.get("op")
            if op == "ping":
                print(json.dumps({"ok": True, "model": MODEL_NAME}), flush=True)
                continue

            model, preprocess, tokenizer, device = get_model()

            if op == "embed_text":
                query = str(req.get("query", "")).strip()
                if not query:
                    print(json.dumps({"ok": False, "error": "empty query"}), flush=True)
                    continue
                with torch.no_grad():
                    tokens = tokenizer([query]).to(device)
                    feats = model.encode_text(tokens).cpu().numpy()[0]
                print(json.dumps({"ok": True, "vector": norm_list(feats)}), flush=True)
                continue

            if op == "embed_images":
                items = req.get("items", [])
                out = []
                batch_imgs = []
                batch_ids = []
                for item in items:
                    p = Path(item["path"])
                    if not p.exists():
                        continue
                    try:
                        img = Image.open(p).convert("RGB")
                        batch_imgs.append(preprocess(img))
                        batch_ids.append(item["id"])
                    except Exception:
                        continue

                if batch_imgs:
                    with torch.no_grad():
                        tensor = torch.stack(batch_imgs).to(device)
                        feats = model.encode_image(tensor).cpu().numpy()
                    for idx, item_id in enumerate(batch_ids):
                        out.append({"id": item_id, "vector": norm_list(feats[idx])})

                print(json.dumps({"ok": True, "vectors": out}), flush=True)
                continue

            print(json.dumps({"ok": False, "error": f"unknown op: {op}"}), flush=True)
        except Exception as exc:
            print(json.dumps({"ok": False, "error": str(exc)}), flush=True)


if __name__ == "__main__":
    main()
