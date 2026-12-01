#!/usr/bin/env python3
"""edit_rows.py —— xlsx 插入/删除整行（受控 v1，只标准库）。

## 为什么是「受控」的

插入/删除一行会让**后续行号、所有单元格引用**一起平移；如果表里还有公式、合并
区域、图表锚点、条件格式等，它们引用的位置同样会变，而我们不做公式重算、
也不重排绘图锚点。与其「尽力平移」留下静默错位，不如**先检测、再拒绝**。

v1 只处理结构简单的表；出现以下任一特征即拒绝并说明：

- 公式 `<f>`、合并 `<mergeCell>`、条件格式 `<conditionalFormatting>`、
  数据验证 `<dataValidation>`、自动筛选 `<autoFilter>`、表格对象 `<tablePart>`、
  绘图/图片锚点 `<drawing>`（或 sheet rels 指向 drawing）、超链接 `<hyperlink>`、
  分页符 `<rowBreak>`、冻结窗格 `<pane>`。

## 调用契约（单行 JSON + 退出码 0/1）

```bash
python3 edit_rows.py --in a.xlsx --out b.xlsx --sheet 数据 --action insert --row 5
python3 edit_rows.py --in a.xlsx --out b.xlsx --sheet 数据 --action delete --row 3
```

成功：stdout 一行 JSON，退出码 0：

```json
{"ok":true,"sheet":"数据","action":"insert","row":5,"rows_before":8,"rows_after":9}
```

失败：stderr 一行 JSON，退出码 1，且**不创建、不覆盖输出文件**。

错误码：`bad-input`、`not-xlsx`、`missing-sheet`、`missing-row`、
`unsupported-structure`、`bad-xml`、`io-error`、`self-check-failed`。

## 保真

- 只改目标工作表的 `<sheetData>`：删除行移除该 `<row>` 并把后续行号减 1；
  插入行在目标行前放一个空 `<row>` 并把后续行号加 1；`<dimension>` 的结束行同步。
- 行内 `<c r>` 的行号与所在 `<row r>` 保持一致；列字母不动。
- 其余工作表与 zip 条目逐字节保留；写后自检通过才原子替换。

## 关于本目录

`resources/xlsx-engine/` 随安装包分发，**不参与本项目的 eslint / prettier / vitest**
（见仓库 `AGENTS.md` 红线 5）。只依赖标准库。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import posixpath
import re
import sys
import tempfile
import zipfile
import zlib
from pathlib import Path
from xml.etree import ElementTree as ET

NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
NS_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
NS_PKG_REL = "http://schemas.openxmlformats.org/package/2006/relationships"
WORKBOOK = "xl/workbook.xml"
WORKBOOK_RELS = "xl/_rels/workbook.xml.rels"
CONTENT_TYPES = "[Content_Types].xml"

EXIT_OK = 0
EXIT_FAILED = 1

_ATTRS = r"""(?:\s+(?:"[^"]*"|'[^']*'|[^>"'])*)?"""
_ROW_RE = re.compile(r"<row\b(" + _ATTRS + r")(?:/>|>(.*?)</row>)", re.S)
_ATTR_RE = re.compile(r"""([A-Za-z_:][\w.:-]*)\s*=\s*("([^"]*)"|'([^']*)')""")
_REF_RE = re.compile(r'(\br=")([A-Z]*)(\d+)(")')
_DIMENSION_RE = re.compile(r'<dimension\b[^>]*ref="([^"]+)"[^>]*/>')
_SHEET_DATA_RE = re.compile(r"<sheetData\b" + _ATTRS + r">(.*?)</sheetData>", re.S)

UNSUPPORTED = [
    ("formula", r"<f[\s>/]", "公式"),
    # 容器标签与子标签都要命中：<mergeCells> 里才有 <mergeCell>。
    ("merged-cells", r"<mergeCells\b|<mergeCell\b", "合并单元格"),
    ("conditional-formatting", r"<conditionalFormatting\b", "条件格式"),
    ("data-validation", r"<dataValidations\b|<dataValidation\b", "数据验证"),
    ("auto-filter", r"<autoFilter\b", "自动筛选"),
    ("table-parts", r"<tableParts\b|<tablePart\b", "表格对象"),
    ("drawing", r"<drawing\b", "图表 / 图片锚点"),
    ("hyperlinks", r"<hyperlinks\b|<hyperlink\b", "超链接"),
    ("row-breaks", r"<rowBreaks\b|<brk\b", "分页符"),
    ("panes", r"<pane\b", "冻结窗格"),
]


class RowEditError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


class _ArgumentParser(argparse.ArgumentParser):
    def error(self, message: str) -> None:  # noqa: D401 - argparse 的协议方法
        raise RowEditError("bad-input", f"参数错误：{message}")


def _attrs_of(tag_text: str) -> dict[str, str]:
    attrs: dict[str, str] = {}
    for match in _ATTR_RE.finditer(tag_text):
        value = match.group(3) if match.group(3) is not None else match.group(4)
        attrs[match.group(1)] = value or ""
    return attrs


def _sheet_paths(archive: zipfile.ZipFile) -> dict[str, str]:
    if WORKBOOK not in archive.namelist():
        raise RowEditError("not-xlsx", "缺少 xl/workbook.xml，不是有效的 .xlsx 包")
    try:
        workbook = ET.fromstring(archive.read(WORKBOOK))
    except ET.ParseError as exc:
        raise RowEditError("bad-xml", f"xl/workbook.xml 不是合法 XML：{exc}") from None
    targets: dict[str, str] = {}
    if WORKBOOK_RELS in archive.namelist():
        try:
            rels = ET.fromstring(archive.read(WORKBOOK_RELS))
        except ET.ParseError as exc:
            raise RowEditError("bad-xml", f"xl/_rels/workbook.xml.rels 不是合法 XML：{exc}") from None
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


def _detect_unsupported(archive: zipfile.ZipFile, sheet_path: str, xml_text: str) -> None:
    for code, pattern, label in UNSUPPORTED:
        if re.search(pattern, xml_text):
            raise RowEditError(
                "unsupported-structure",
                f"工作表里有{label}（{code}）。v1 只支持结构简单的表：这类引用会随行列平移而错位，"
                "而本工具不做公式重算与锚点重排。请先在 Excel 里完成这一步，或把这张表另存为纯数据表后再试。",
            )
    # 绘图可能通过 sheet rels 引用，而不在 sheet XML 里出现 <drawing>。
    rels_path = posixpath.join(posixpath.dirname(sheet_path), "_rels", posixpath.basename(sheet_path) + ".rels")
    if rels_path in archive.namelist():
        try:
            rels_text = archive.read(rels_path).decode("utf-8")
        except UnicodeDecodeError:
            rels_text = ""
        if re.search(r'Type="[^"]*/drawing"', rels_text):
            raise RowEditError(
                "unsupported-structure",
                "工作表里有绘图 / 图片锚点（sheet rels 指向 drawing）。v1 不支持带图表的表："
                "插入/删除行后锚点不会重排。请先在 Excel 里完成这一步。",
            )


def _rows_of(sheet_data: str) -> list[dict[str, object]]:
    rows = []
    for match in _ROW_RE.finditer(sheet_data):
        open_text = match.group(0)
        attrs_text = match.group(1)
        ref_text = _attrs_of(attrs_text).get("r")
        if ref_text is None or not ref_text.isdigit():
            raise RowEditError("bad-xml", "工作表里有无法定位的行（<row> 缺少数字 r 属性）")
        rows.append(
            {
                "ref": int(ref_text),
                "start": match.start(),
                "end": match.end(),
                "text": open_text,
            }
        )
    return rows


def _shift_refs(text: str, delta: int, min_row: int) -> str:
    """把文本里所有 `r="XN"` 的行号按 delta 平移（只影响 >= min_row 的）。"""

    def replace(match: re.Match[str]) -> str:
        number = int(match.group(3))
        if number < min_row:
            return match.group(0)
        return f"{match.group(1)}{match.group(2)}{number + delta}\""

    return _REF_RE.sub(replace, text)


def _new_dimension(xml_text: str, delta: int) -> str:
    match = _DIMENSION_RE.search(xml_text)
    if match is None:
        return xml_text
    ref = match.group(1)
    if ":" not in ref:
        return xml_text
    start, end = ref.split(":", 1)
    end_match = re.match(r"^([A-Z]+)(\d+)$", end)
    if end_match is None:
        return xml_text
    new_row = max(1, int(end_match.group(2)) + delta)
    new_ref = f"{start}:{end_match.group(1)}{new_row}"
    return xml_text[: match.start()] + match.group(0).replace(ref, new_ref) + xml_text[match.end():]


def edit_rows(xml_text: str, action: str, row: int) -> tuple[str, dict[str, int]]:
    data_match = _SHEET_DATA_RE.search(xml_text)
    if data_match is None:
        raise RowEditError("bad-xml", "工作表里没有 <sheetData>，无法插入/删除行")
    sheet_data = data_match.group(1)
    rows = _rows_of(sheet_data)
    if not rows:
        raise RowEditError("missing-row", "这张工作表没有任何行，无法插入/删除；请先在 Excel 里建好表格。")
    max_row = max(int(item["ref"]) for item in rows)

    if action == "delete":
        if not any(int(item["ref"]) == row for item in rows):
            raise RowEditError("missing-row", f"工作表里没有第 {row} 行（现有行号：{_row_refs(rows)}）")
        delta = -1
    else:
        if row < 1 or row > max_row + 1:
            raise RowEditError(
                "missing-row",
                f"插入位置 {row} 不合法：现有行到第 {max_row} 行，插入位置必须在 1–{max_row + 1} 之间",
            )
        delta = 1

    pieces: list[str] = []
    cursor = 0
    inserted = False
    for item in rows:
        ref = int(item["ref"])
        pieces.append(sheet_data[cursor:item["start"]])
        cursor = item["end"]
        if action == "insert" and ref >= row and not inserted:
            pieces.append(f'<row r="{row}"></row>')
            inserted = True
        if action == "delete" and ref == row:
            continue
        segment = item["text"]
        if action == "delete" and ref > row:
            segment = _shift_refs(segment, -1, row + 1)
        elif action == "insert" and ref >= row:
            segment = _shift_refs(segment, +1, row)
        pieces.append(segment)
    # 追加到末尾（插入位置 == max_row + 1）
    if action == "insert" and not inserted:
        pieces.append(f'<row r="{row}"></row>')
        inserted = True
    pieces.append(sheet_data[cursor:])

    patched_data = "".join(pieces)
    patched = xml_text[: data_match.start(1)] + patched_data + xml_text[data_match.end(1):]
    patched = _new_dimension(patched, delta)
    return patched, {"rows_before": len(rows), "rows_after": len(rows) + delta}


def _row_refs(rows: list[dict[str, object]]) -> str:
    refs = [str(item["ref"]) for item in rows]
    return "、".join(refs[:20]) + (" …" if len(refs) > 20 else "")


def _cleanup(path: Path) -> None:
    try:
        path.unlink(missing_ok=True)
    except OSError:
        pass


def _entry_metadata(info: zipfile.ZipInfo) -> tuple[object, ...]:
    return (info.filename, info.date_time, info.compress_type, info.external_attr, info.create_system, info.comment)


def _write_checked(source: Path, target: Path, sheet_path: str, patched: bytes,
                   expectations: dict[str, object]) -> int:
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        raise RowEditError("io-error", f"无法创建输出目录 {target.parent}：{exc}") from None
    handle, temp_name = tempfile.mkstemp(prefix=f".{target.name}.", suffix=".tmp", dir=str(target.parent))
    os.close(handle)
    temp_path = Path(temp_name)
    try:
        try:
            os.chmod(temp_path, source.stat().st_mode & 0o777)
        except OSError:
            pass
        with zipfile.ZipFile(source, "r") as archive:
            infos = archive.infolist()
            for info in infos:
                if info.external_attr == 0:
                    info.external_attr = 0o600 << 16
            metadata = [_entry_metadata(info) for info in infos]
            comment = archive.comment
            original_sha: dict[str, str] = {}
            with zipfile.ZipFile(temp_path, "w") as output:
                output.comment = comment
                for info in infos:
                    data = patched if info.filename == sheet_path else archive.read(info)
                    if info.filename != sheet_path:
                        original_sha[info.filename] = hashlib.sha256(data).hexdigest()
                    output.writestr(info, data)
        _verify(temp_path, sheet_path, patched, metadata, original_sha, comment, expectations)
        os.replace(temp_path, target)
        return len(infos)
    except RowEditError:
        _cleanup(temp_path)
        raise
    except (zipfile.BadZipFile, RuntimeError, NotImplementedError, zlib.error) as exc:
        _cleanup(temp_path)
        raise RowEditError("io-error", f"重新打包失败：{exc}（原文件未改动）") from None
    except OSError as exc:
        _cleanup(temp_path)
        hint = "；文件可能正被其它程序打开，关闭 Excel / WPS 后重试" if isinstance(exc, PermissionError) else ""
        raise RowEditError("io-error", f"写入 {target} 失败：{exc}{hint}（原文件未改动）") from None


def _verify(path: Path, sheet_path: str, patched: bytes, metadata: list[tuple[object, ...]],
            original_sha: dict[str, str], comment: bytes, expectations: dict[str, object]) -> None:
    try:
        with zipfile.ZipFile(path, "r") as archive:
            infos = archive.infolist()
            if [_entry_metadata(info) for info in infos] != metadata:
                raise RowEditError("self-check-failed", "写后自检失败：zip 条目元数据未保留")
            if archive.comment != comment:
                raise RowEditError("self-check-failed", "写后自检失败：zip 注释未保留")
            for info in infos:
                data = archive.read(info)
                if info.filename == sheet_path:
                    if data != patched:
                        raise RowEditError("self-check-failed", "写后自检失败：工作表内容与预期不一致")
                    try:
                        root = ET.fromstring(data)
                    except ET.ParseError as exc:
                        raise RowEditError("self-check-failed", f"写后自检失败：工作表不是合法 XML：{exc}") from None
                    rows = list(root.iter(f"{{{NS}}}row"))
                    if len(rows) != int(expectations["rows_after"]):
                        raise RowEditError(
                            "self-check-failed",
                            f"写后自检失败：行数 {len(rows)} ≠ 预期 {expectations['rows_after']}",
                        )
                    for row_node in rows:
                        row_ref = row_node.get("r")
                        if row_ref is None or not row_ref.isdigit():
                            raise RowEditError("self-check-failed", "写后自检失败：有行缺少数字 r 属性")
                        for cell in row_node.iter(f"{{{NS}}}c"):
                            cell_ref = cell.get("r") or ""
                            match = re.match(r"^[A-Z]+(\d+)$", cell_ref)
                            if match is None or match.group(1) != row_ref:
                                raise RowEditError(
                                    "self-check-failed",
                                    f"写后自检失败：单元格 {cell_ref} 与所在行 {row_ref} 不一致",
                                )
                else:
                    if original_sha.get(info.filename) != hashlib.sha256(data).hexdigest():
                        raise RowEditError("self-check-failed", f"写后自检失败：条目 {info.filename} 与原文件不一致")
    except zipfile.BadZipFile as exc:
        raise RowEditError("self-check-failed", f"写后自检失败：输出无法重新打开：{exc}") from None


def _write_json_line(stream: object, payload: dict[str, object]) -> None:
    line = json.dumps(payload, ensure_ascii=False) + "\n"
    buffer = getattr(stream, "buffer", None)
    if buffer is None:
        stream.write(line)  # type: ignore[attr-defined]
        stream.flush()  # type: ignore[attr-defined]
        return
    buffer.write(line.encode("utf-8"))
    buffer.flush()


def _fail(exc: RowEditError) -> int:
    _write_json_line(sys.stderr, {"ok": False, "code": exc.code, "error": exc.message})
    return EXIT_FAILED


def build_parser() -> argparse.ArgumentParser:
    parser = _ArgumentParser(description="xlsx 插入/删除整行（受控 v1：只处理结构简单的表）")
    parser.add_argument("--in", dest="source", required=True, help="输入 .xlsx 路径")
    parser.add_argument("--out", dest="target", required=True, help="输出 .xlsx 路径（可覆盖）")
    parser.add_argument("--sheet", required=True, help="工作表名称（与 Excel 里显示的一致）")
    parser.add_argument("--action", required=True, choices=("insert", "delete"), help="insert = 在指定行前插入；delete = 删除指定行")
    parser.add_argument("--row", required=True, type=int, help="行号（1 起）")
    return parser


def main(argv: list[str] | None = None) -> int:
    try:
        args = build_parser().parse_args(argv)
        if args.row < 1:
            raise RowEditError("bad-input", f"行号必须 >= 1（收到 {args.row}）")
        source = Path(args.source)
        if not source.is_file():
            raise RowEditError("io-error", f"输入文件不存在或不是普通文件：{source}")
        try:
            archive_handle = zipfile.ZipFile(source, "r")
        except zipfile.BadZipFile as exc:
            raise RowEditError(
                "not-xlsx",
                f"{source} 不是有效的 zip / .xlsx 包：{exc}（老格式 .xls 请先另存为 .xlsx；加密文档请先解除加密）。",
            ) from None
        with archive_handle as archive:
            if CONTENT_TYPES not in archive.namelist():
                raise RowEditError("not-xlsx", f"{source} 缺少 {CONTENT_TYPES}，不是有效的 .xlsx 包")
            paths = _sheet_paths(archive)
            if args.sheet not in paths:
                names = "、".join(sorted(paths)) or "（无）"
                raise RowEditError("missing-sheet", f"找不到工作表「{args.sheet}」；这个工作簿里有：{names}")
            sheet_path = paths[args.sheet]
            if sheet_path not in archive.namelist():
                raise RowEditError("not-xlsx", f"工作簿索引指向 {sheet_path}，但包里没有这个部件")
            try:
                xml_text = archive.read(sheet_path).decode("utf-8")
            except UnicodeDecodeError as exc:
                raise RowEditError("bad-xml", f"工作表 {sheet_path} 不是 UTF-8 编码的 XML（偏移 {exc.start}）") from None
            _detect_unsupported(archive, sheet_path, xml_text)

        patched_text, stats = edit_rows(xml_text, args.action, args.row)
        entries = _write_checked(
            source,
            Path(args.target),
            sheet_path,
            patched_text.encode("utf-8"),
            stats,
        )
    except RowEditError as exc:
        return _fail(exc)
    except OSError as exc:
        return _fail(RowEditError("io-error", f"读写失败：{exc}"))
    except Exception as exc:  # noqa: BLE001 - 契约要求任何失败都是可解析的 JSON
        return _fail(RowEditError("io-error", f"未预期的内部错误（请反馈）：{type(exc).__name__}: {exc}"))

    _write_json_line(sys.stdout, {
        "ok": True,
        "sheet": args.sheet,
        "action": args.action,
        "row": args.row,
        "rows_before": stats["rows_before"],
        "rows_after": stats["rows_after"],
        "entries": entries,
    })
    return EXIT_OK


if __name__ == "__main__":
    sys.exit(main())
