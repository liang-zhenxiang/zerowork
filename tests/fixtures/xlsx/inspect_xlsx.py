#!/usr/bin/env python3
"""inspect_xlsx.py —— 给 xlsx 做一份「保真清单」（只用标准库）。

输出 JSON，便于比较「修改前后」：

- `entries`：zip 条目顺序与每个条目的 sha256（判断除目标工作表外是否逐字节不变）；
- `sheets`：每个工作表的单元格（地址、样式索引 `s`、类型、展示值）与合并区域。

用法：

    python3 tests/fixtures/xlsx/inspect_xlsx.py FILE [FILE ...]
"""
from __future__ import annotations

import hashlib
import json
import posixpath
import re
import sys
import zipfile
from xml.etree import ElementTree as ET

NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
NS_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
NS_PKG_REL = "http://schemas.openxmlformats.org/package/2006/relationships"
WORKBOOK = "xl/workbook.xml"
WORKBOOK_RELS = "xl/_rels/workbook.xml.rels"
SHARED = "xl/sharedStrings.xml"

_ENTITY_RE = re.compile(r"&(#[xX][0-9A-Fa-f]+|#[0-9]+|amp|lt|gt|quot|apos);")


def _unescape(value: str) -> str:
    def replace(match: re.Match[str]) -> str:
        entity = match.group(1)
        if entity == "amp":
            return "&"
        if entity == "lt":
            return "<"
        if entity == "gt":
            return ">"
        if entity == "quot":
            return '"'
        if entity == "apos":
            return "'"
        if entity[:2] in ("#x", "#X"):
            return chr(int(entity[2:], 16))
        return chr(int(entity[1:]))

    return _ENTITY_RE.sub(replace, value)


def _sheet_paths(archive: zipfile.ZipFile) -> dict[str, str]:
    workbook = ET.fromstring(archive.read(WORKBOOK))
    targets: dict[str, str] = {}
    if WORKBOOK_RELS in archive.namelist():
        rels = ET.fromstring(archive.read(WORKBOOK_RELS))
        for rel in rels.iter(f"{{{NS_PKG_REL}}}Relationship"):
            rid, target = rel.get("Id"), rel.get("Target")
            if rid and target:
                targets[rid] = target
    paths: dict[str, str] = {}
    for sheet in workbook.iter(f"{{{NS}}}sheet"):
        name = sheet.get("name")
        rid = sheet.get(f"{{{NS_REL}}}id")
        target = targets.get(rid or "")
        if not name or not target:
            continue
        path = target.lstrip("/") if target.startswith("/") else posixpath.normpath(posixpath.join("xl", target))
        paths[name] = path
    return paths


def _shared_strings(archive: zipfile.ZipFile) -> list[str]:
    if SHARED not in archive.namelist():
        return []
    root = ET.fromstring(archive.read(SHARED))
    return [
        "".join(node.text or "" for node in item.iter(f"{{{NS}}}t"))
        for item in root.iter(f"{{{NS}}}si")
    ]


def _cell_value(cell: ET.Element, shared: list[str]) -> tuple[str, str]:
    cell_type = cell.get("t", "")
    text_nodes = ["".join(node.text or "" for node in child.iter(f"{{{NS}}}t")) for child in cell]
    formula = cell.find(f"{{{NS}}}f")
    if formula is not None:
        return "formula", ""
    if cell_type == "s":
        value = cell.find(f"{{{NS}}}v")
        try:
            index = int(value.text or "") if value is not None else -1
        except ValueError:
            index = -1
        return "string", shared[index] if 0 <= index < len(shared) else ""
    if cell_type == "inlineStr":
        inline = cell.find(f"{{{NS}}}is")
        return ("string", "".join(node.text or "" for node in inline.iter(f"{{{NS}}}t"))) if inline is not None else ("empty", "")
    if cell_type == "b":
        value = cell.find(f"{{{NS}}}v")
        return "boolean", (value.text or "") if value is not None else ""
    value = cell.find(f"{{{NS}}}v")
    if value is None:
        return "empty", ""
    return ("number", _unescape(value.text or "")) if cell_type in ("", "n") else (cell_type or "unknown", _unescape(value.text or ""))


def inspect(path: str) -> dict[str, object]:
    with zipfile.ZipFile(path) as archive:
        entries = [
            {"name": info.filename, "sha256": hashlib.sha256(archive.read(info)).hexdigest()}
            for info in archive.infolist()
        ]
        shared = _shared_strings(archive)
        sheets: dict[str, object] = {}
        for name, sheet_path in _sheet_paths(archive).items():
            root = ET.fromstring(archive.read(sheet_path))
            cells = []
            for cell in root.iter(f"{{{NS}}}c"):
                kind, value = _cell_value(cell, shared)
                cells.append({"ref": cell.get("r", ""), "style": cell.get("s"), "kind": kind, "value": value})
            merged = [node.get("ref", "") for node in root.iter(f"{{{NS}}}mergeCell")]
            sheets[name] = {"cells": cells, "merged": merged}
    return {"file": path, "entries": entries, "sheets": sheets}


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print("usage: inspect_xlsx.py FILE [FILE ...]", file=sys.stderr)
        raise SystemExit(2)
    reports = [inspect(path) for path in sys.argv[1:]]
    # 默认 ensure_ascii=True：Windows runner 的 stdout 是 cp1252，直接打印中文会
    # UnicodeEncodeError；\uXXXX 在 Node 侧 JSON.parse 回中文，语义不变。
    print(json.dumps(reports[0] if len(reports) == 1 else reports))
