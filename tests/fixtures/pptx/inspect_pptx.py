#!/usr/bin/env python3
"""inspect_pptx.py —— 给 pptx 做一份「保真清单」（只用标准库）。

输出 JSON，便于比较「修改前后」：

- `entries`：zip 条目顺序与每个条目的 sha256；
- `slides`：每个 slide 部件里全部 `a:t` 的文本（按演示顺序）。

用法：

    python3 tests/fixtures/pptx/inspect_pptx.py FILE
"""
from __future__ import annotations

import hashlib
import json
import posixpath
import sys
import zipfile
from xml.etree import ElementTree as ET

NS_A = "http://schemas.openxmlformats.org/drawingml/2006/main"
NS_R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
NS_P = "http://schemas.openxmlformats.org/presentationml/2006/main"
NS_PKG_REL = "http://schemas.openxmlformats.org/package/2006/relationships"
PRESENTATION = "ppt/presentation.xml"
PRESENTATION_RELS = "ppt/_rels/presentation.xml.rels"


def _slide_paths(archive: zipfile.ZipFile) -> list[str]:
    presentation = ET.fromstring(archive.read(PRESENTATION))
    targets: dict[str, str] = {}
    if PRESENTATION_RELS in archive.namelist():
        rels = ET.fromstring(archive.read(PRESENTATION_RELS))
        for rel in rels.iter(f"{{{NS_PKG_REL}}}Relationship"):
            rid, target = rel.get("Id"), rel.get("Target")
            if rid and target:
                targets[rid] = target
    paths: list[str] = []
    for slide in presentation.iter(f"{{{NS_P}}}sldId"):
        target = targets.get(slide.get(f"{{{NS_R}}}id") or "")
        if not target:
            continue
        paths.append(
            target.lstrip("/")
            if target.startswith("/")
            else posixpath.normpath(posixpath.join("ppt", target))
        )
    return paths


def inspect(path: str) -> dict[str, object]:
    with zipfile.ZipFile(path) as archive:
        entries = [
            {"name": info.filename, "sha256": hashlib.sha256(archive.read(info)).hexdigest()}
            for info in archive.infolist()
        ]
        slides: dict[str, list[str]] = {}
        for slide_path in _slide_paths(archive):
            root = ET.fromstring(archive.read(slide_path))
            slides[slide_path] = [node.text or "" for node in root.iter(f"{{{NS_A}}}t")]
    return {"file": path, "entries": entries, "slides": slides}


if __name__ == "__main__":
    if len(sys.argv) != 2:
        print("usage: inspect_pptx.py FILE", file=sys.stderr)
        raise SystemExit(2)
    # 与其余夹具一致：默认 ensure_ascii=True，避免 Windows runner 的 cp1252 stdout。
    print(json.dumps(inspect(sys.argv[1])))
