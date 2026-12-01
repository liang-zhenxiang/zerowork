#!/usr/bin/env python3
"""set_cell.py —— xlsx 单元格写入引擎（只用 Python 标准库）。

## 它做什么

把**一个顶层单元格**的值改成给定文本或数字，其余内容原样（逐字节）写出：

- 字符串写成 `t="inlineStr"`：共享字符串单元格（`t="s"`）也改成 inlineStr，
  **不改 `sharedStrings.xml`** —— 同一段文本可能被多个单元格引用，改共享表会
  悄悄改掉别的单元格；
- 数字写成 `<v>`，保留原单元格的 `s`（样式 / 数字格式）；
- 公式单元格、合并区域里的非锚点单元格、不存在的工作表 / 单元格一律拒绝并说明。

## 调用契约（单行 JSON + 退出码 0/1）

```bash
# 写入
python3 set_cell.py --in a.xlsx --out b.xlsx --sheet 数据 --cell B2 \
    --value "新文本" [--type string|number]
# 只读旧值
python3 set_cell.py --in a.xlsx --inspect --sheet 数据 --cell B2
```

成功：stdout 一行 JSON，退出码 0：

```json
{"ok":true,"sheet":"数据","cell":"B2","kind":"string","old":"旧文本","value":"新文本"}
// inspect: {"ok":true,"sheet":"数据","cell":"B2","kind":"string|number|boolean|formula|empty","old":"..."}
```

失败：stderr 一行 JSON，退出码 1，且**不创建、不覆盖输出文件**。

错误码：`bad-input`、`not-xlsx`、`missing-sheet`、`missing-cell`、`formula-cell`、
`merged-cell`、`bad-xml`、`io-error`、`self-check-failed`。

## 关于本目录

`resources/xlsx-engine/` 随安装包分发，**不参与本项目的 eslint / prettier / vitest**
（见仓库 `AGENTS.md` 红线 5）。只依赖标准库，系统 `python3` 即可运行。

## 安全与保真

- 只改目标 `<c>` 片段；标签属性（`r` / `s`）与其余单元格、其余工作表、
  行列设置、zip 条目顺序与元数据都不动。
- 先写同目录临时文件 → 在临时文件上做写后自检（XML 合法、目标值符合预期、
  其余条目 sha256 逐字节一致）→ 最后 `os.replace`。
- 不做公式重算、不插入行列、不处理 `.xls` / `.csv`。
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
from xml.sax.saxutils import escape

NS_MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
NS_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
NS_PKG_REL = "http://schemas.openxmlformats.org/package/2006/relationships"
WORKBOOK = "xl/workbook.xml"
WORKBOOK_RELS = "xl/_rels/workbook.xml.rels"
SHARED_STRINGS = "xl/sharedStrings.xml"
CONTENT_TYPES = "[Content_Types].xml"

EXIT_OK = 0
EXIT_FAILED = 1

_CELL_REF_RE = re.compile(r"^[A-Z]{1,3}[1-9][0-9]{0,6}$")
# 开标签：属性里允许引号内出现 `>`（与 docx 引擎同一写法）。
_ATTRS = r"""(?:\s+(?:"[^"]*"|'[^']*'|[^>"'])*)?"""
_CELL_OPEN_RE = re.compile(r"<c\b(" + _ATTRS + r")>", re.S)
_ATTR_RE = re.compile(r"""([A-Za-z_:][\w.:-]*)\s*=\s*("([^"]*)"|'([^']*)')""")
_ENTITY_RE = re.compile(r"&(#[xX][0-9A-Fa-f]+|#[0-9]+|amp|lt|gt|quot|apos);")


class CellError(Exception):
    """可诊断的拒绝/失败：调用方据此以非零码退出，且保证不产出半成品。"""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


class _ArgumentParser(argparse.ArgumentParser):
    def error(self, message: str) -> None:  # noqa: D401 - argparse 的协议方法
        raise CellError("bad-input", f"参数错误：{message}")


# ---------------------------------------------------------------------------
# XML / 文本辅助
# ---------------------------------------------------------------------------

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


def _attrs_of(tag_text: str) -> dict[str, str]:
    attrs: dict[str, str] = {}
    for match in _ATTR_RE.finditer(tag_text):
        value = match.group(3) if match.group(3) is not None else match.group(4)
        attrs[match.group(1)] = _unescape(value or "")
    return attrs


def _parse_xml(data: bytes, where: str) -> ET.Element:
    try:
        return ET.fromstring(data)
    except ET.ParseError as exc:
        raise CellError("bad-xml", f"{where} 不是合法的 XML：{exc}") from None


def _column_index(letters: str) -> int:
    value = 0
    for char in letters:
        value = value * 26 + (ord(char) - ord("A") + 1)
    return value


def _cell_in_range(ref: str, rng: str) -> bool:
    match = re.match(r"^([A-Z]{1,3})([0-9]+):([A-Z]{1,3})([0-9]+)$", rng)
    current = re.match(r"^([A-Z]{1,3})([0-9]+)$", ref)
    if match is None or current is None:
        return False
    c1, c2 = _column_index(match.group(1)), _column_index(match.group(3))
    r1, r2 = int(match.group(2)), int(match.group(4))
    column, row = _column_index(current.group(1)), int(current.group(2))
    return min(c1, c2) <= column <= max(c1, c2) and min(r1, r2) <= row <= max(r1, r2)


# ---------------------------------------------------------------------------
# 包结构：工作表名 → XML 路径
# ---------------------------------------------------------------------------

def _sheet_paths(archive: zipfile.ZipFile) -> dict[str, str]:
    if WORKBOOK not in archive.namelist():
        raise CellError("not-xlsx", "缺少 xl/workbook.xml，不是有效的 .xlsx 包")
    workbook = _parse_xml(archive.read(WORKBOOK), WORKBOOK)
    targets: dict[str, str] = {}
    if WORKBOOK_RELS in archive.namelist():
        rels = _parse_xml(archive.read(WORKBOOK_RELS), WORKBOOK_RELS)
        for rel in rels.iter(f"{{{NS_PKG_REL}}}Relationship"):
            rid, target = rel.get("Id"), rel.get("Target")
            if rid and target:
                targets[rid] = target

    paths: dict[str, str] = {}
    for sheet in workbook.iter(f"{{{NS_MAIN}}}sheet"):
        name = sheet.get("name")
        rid = sheet.get(f"{{{NS_REL}}}id")
        target = targets.get(rid or "")
        if not name or not target:
            continue
        path = target.lstrip("/") if target.startswith("/") else posixpath.normpath(posixpath.join("xl", target))
        paths[name] = path
    return paths


def _shared_strings(archive: zipfile.ZipFile) -> list[str]:
    if SHARED_STRINGS not in archive.namelist():
        return []
    root = _parse_xml(archive.read(SHARED_STRINGS), SHARED_STRINGS)
    return [
        "".join(node.text or "" for node in item.iter(f"{{{NS_MAIN}}}t"))
        for item in root.iter(f"{{{NS_MAIN}}}si")
    ]


# ---------------------------------------------------------------------------
# 定位单元格
# ---------------------------------------------------------------------------

def _find_cell(xml_text: str, ref: str) -> tuple[int, int, str, str] | None:
    """返回 (start, end, open_tag_text, inner_text)；找不到返回 None。"""
    for match in _CELL_OPEN_RE.finditer(xml_text):
        open_text = match.group(0)
        if _attrs_of(match.group(1)).get("r") != ref:
            continue
        if open_text.endswith("/>"):
            return match.start(), match.end(), open_text, ""
        close = xml_text.find("</c>", match.end())
        if close == -1:
            raise CellError("bad-xml", f"单元格 {ref} 没有闭合标签")
        return match.start(), close + len("</c>"), open_text, xml_text[match.end():close]
    return None


def _cell_kind(attrs: dict[str, str], inner: str, shared: list[str]) -> tuple[str, str]:
    """返回 (kind, 展示值)。kind: string / number / boolean / formula / empty。"""
    if "<f" in inner:
        return "formula", ""
    cell_type = attrs.get("t", "")
    if cell_type == "s":
        value_match = re.search(r"<v>\s*([0-9]+)\s*</v>", inner)
        if value_match is None:
            return "empty", ""
        index = int(value_match.group(1))
        return "string", shared[index] if 0 <= index < len(shared) else ""
    if cell_type == "inlineStr":
        texts = re.findall(r"<t\b[^>]*>(.*?)</t>", inner, re.S)
        return ("string", "".join(_unescape(text) for text in texts)) if texts else ("empty", "")
    if cell_type == "b":
        value_match = re.search(r"<v>\s*([01])\s*</v>", inner)
        return "boolean", value_match.group(1) if value_match else ""
    if cell_type in ("str", "e", "d"):
        texts = re.findall(r"<t\b[^>]*>(.*?)</t>", inner, re.S)
        return "string", "".join(_unescape(text) for text in texts)
    value_match = re.search(r"<v>(.*?)</v>", inner, re.S)
    return ("number", _unescape(value_match.group(1))) if value_match else ("empty", "")


def _merged_range(xml_text: str, ref: str) -> str | None:
    for match in re.finditer(r"<mergeCell\b(" + _ATTRS + r")>", xml_text, re.S):
        rng = _attrs_of(match.group(1)).get("ref", "")
        if rng and ":" in rng and _cell_in_range(ref, rng):
            return rng
    return None


# ---------------------------------------------------------------------------
# 写入
# ---------------------------------------------------------------------------

def _string_xml(value: str) -> str:
    preserve = ' xml:space="preserve"' if value != value.strip() or "\n" in value else ""
    return f"<is><t{preserve}>{escape(value)}</t></is>"


def _number_value(raw: str) -> str:
    try:
        parsed = float(raw)
    except ValueError:
        raise CellError("bad-input", f"不是合法数字：{raw!r}") from None
    if parsed != parsed or parsed in (float("inf"), float("-inf")):
        raise CellError("bad-input", f"不是有限数字：{raw!r}")
    return raw.strip()


def _build_cell(open_text: str, ref: str, cell_type: str, value: str) -> str:
    """保留 r / s 与其它非 t 属性，按类型重建单元格内容。"""
    attrs_text = open_text[len("<c"):-1]
    if attrs_text.endswith("/"):
        attrs_text = attrs_text[:-1]
    attrs = _attrs_of(attrs_text)
    kept = "".join(
        f' {name}="{escape(val, {chr(34): "&quot;"})}"'
        for name, val in attrs.items()
        if name not in ("r", "t")
    )
    if cell_type == "string":
        return f'<c r="{ref}"{kept} t="inlineStr">{_string_xml(value)}</c>'
    return f'<c r="{ref}"{kept}><v>{_number_value(value)}</v></c>'


def _cleanup(path: Path) -> None:
    try:
        path.unlink(missing_ok=True)
    except OSError:
        pass


def _write_patched(source: Path, target: Path, sheet_path: str, patched_part: bytes,
                   ref: str, expected_kind: str, expected_value: str) -> int:
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        raise CellError("io-error", f"无法创建输出目录 {target.parent}：{exc}") from None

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
            metadata = [
                (info.filename, info.date_time, info.compress_type, info.external_attr,
                 info.create_system, info.comment)
                for info in infos
            ]
            comment = archive.comment
            original_sha: dict[str, str] = {}
            with zipfile.ZipFile(temp_path, "w") as output:
                output.comment = comment
                for info in infos:
                    data = patched_part if info.filename == sheet_path else archive.read(info)
                    if info.filename != sheet_path:
                        original_sha[info.filename] = hashlib.sha256(data).hexdigest()
                    output.writestr(info, data)

        _verify_temp(temp_path, sheet_path, patched_part, metadata, original_sha, comment,
                     ref, expected_kind, expected_value)
        os.replace(temp_path, target)
        return len(infos)
    except CellError:
        _cleanup(temp_path)
        raise
    except (zipfile.BadZipFile, RuntimeError, NotImplementedError, zlib.error) as exc:
        _cleanup(temp_path)
        raise CellError("io-error", f"重新打包失败：{exc}（原文件未改动）") from None
    except OSError as exc:
        _cleanup(temp_path)
        hint = "；文件可能正被其它程序打开，关闭 Excel / WPS 后重试" if isinstance(exc, PermissionError) else ""
        raise CellError("io-error", f"写入 {target} 失败：{exc}{hint}（原文件未改动）") from None


def _verify_temp(path: Path, sheet_path: str, patched_part: bytes,
                 metadata: list[tuple[object, ...]], original_sha: dict[str, str],
                 comment: bytes, ref: str, expected_kind: str, expected_value: str) -> None:
    try:
        with zipfile.ZipFile(path, "r") as archive:
            infos = archive.infolist()
            actual = [
                (info.filename, info.date_time, info.compress_type, info.external_attr,
                 info.create_system, info.comment)
                for info in infos
            ]
            if actual != metadata:
                raise CellError("self-check-failed", "写后自检失败：zip 条目元数据未保留")
            if archive.comment != comment:
                raise CellError("self-check-failed", "写后自检失败：zip 注释未保留")
            for info in infos:
                data = archive.read(info)
                if info.filename == sheet_path:
                    if data != patched_part:
                        raise CellError("self-check-failed", "写后自检失败：工作表内容与预期不一致")
                    text = data.decode("utf-8")
                    _parse_xml(data, sheet_path)
                    found = _find_cell(text, ref)
                    if found is None:
                        raise CellError("self-check-failed", f"写后自检失败：找不到单元格 {ref}")
                    attrs = _attrs_of(found[2][len("<c"):-1].rstrip("/"))
                    kind, value = _cell_kind(attrs, found[3], [])
                    if kind != expected_kind or value != expected_value:
                        raise CellError(
                            "self-check-failed",
                            f"写后自检失败：单元格 {ref} 的值与预期不一致"
                            f"（{kind}:{value!r} ≠ {expected_kind}:{expected_value!r}）",
                        )
                else:
                    if original_sha.get(info.filename) != hashlib.sha256(data).hexdigest():
                        raise CellError("self-check-failed", f"写后自检失败：条目 {info.filename} 与原文件不一致")
    except zipfile.BadZipFile as exc:
        raise CellError("self-check-failed", f"写后自检失败：输出无法重新打开：{exc}") from None


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def _write_json_line(stream: object, payload: dict[str, object]) -> None:
    line = json.dumps(payload, ensure_ascii=False) + "\n"
    buffer = getattr(stream, "buffer", None)
    if buffer is None:
        stream.write(line)  # type: ignore[attr-defined]
        stream.flush()  # type: ignore[attr-defined]
        return
    buffer.write(line.encode("utf-8"))
    buffer.flush()


def _fail(exc: CellError) -> int:
    _write_json_line(sys.stderr, {"ok": False, "code": exc.code, "error": exc.message})
    return EXIT_FAILED


def _write_patched_multi(source: Path, target: Path, patched_parts: dict[str, bytes],
                          expectations: list[tuple[str, str, str, str]]) -> int:
    """批量写入：patched_parts 是要替换的条目（路径 → 字节），其余条目原样复制。"""
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        raise CellError("io-error", f"无法创建输出目录 {target.parent}：{exc}") from None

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
            metadata = [
                (info.filename, info.date_time, info.compress_type, info.external_attr,
                 info.create_system, info.comment)
                for info in infos
            ]
            comment = archive.comment
            original_sha: dict[str, str] = {}
            with zipfile.ZipFile(temp_path, "w") as output:
                output.comment = comment
                for info in infos:
                    if info.filename in patched_parts:
                        data = patched_parts[info.filename]
                    else:
                        data = archive.read(info)
                        original_sha[info.filename] = hashlib.sha256(data).hexdigest()
                    output.writestr(info, data)

        _verify_temp_multi(temp_path, patched_parts, metadata, original_sha, comment, expectations)
        os.replace(temp_path, target)
        return len(infos)
    except CellError:
        _cleanup(temp_path)
        raise
    except (zipfile.BadZipFile, RuntimeError, NotImplementedError, zlib.error) as exc:
        _cleanup(temp_path)
        raise CellError("io-error", f"重新打包失败：{exc}（原文件未改动）") from None
    except OSError as exc:
        _cleanup(temp_path)
        hint = "；文件可能正被其它程序打开，关闭 Excel / WPS 后重试" if isinstance(exc, PermissionError) else ""
        raise CellError("io-error", f"写入 {target} 失败：{exc}{hint}（原文件未改动）") from None


def _verify_temp_multi(path: Path, patched_parts: dict[str, bytes],
                       metadata: list[tuple[object, ...]], original_sha: dict[str, str],
                       comment: bytes, expectations: list[tuple[str, str, str, str]]) -> None:
    try:
        with zipfile.ZipFile(path, "r") as archive:
            infos = archive.infolist()
            actual = [
                (info.filename, info.date_time, info.compress_type, info.external_attr,
                 info.create_system, info.comment)
                for info in infos
            ]
            if actual != metadata:
                raise CellError("self-check-failed", "写后自检失败：zip 条目元数据未保留")
            if archive.comment != comment:
                raise CellError("self-check-failed", "写后自检失败：zip 注释未保留")
            for info in infos:
                data = archive.read(info)
                if info.filename in patched_parts:
                    if data != patched_parts[info.filename]:
                        raise CellError("self-check-failed", f"写后自检失败：{info.filename} 与预期内容不一致")
                    _parse_xml(data, info.filename)
                else:
                    if original_sha.get(info.filename) != hashlib.sha256(data).hexdigest():
                        raise CellError("self-check-failed", f"写后自检失败：条目 {info.filename} 与原文件不一致")
            for sheet_path, ref, expected_kind, expected_value in expectations:
                text = patched_parts[sheet_path].decode("utf-8")
                found = _find_cell(text, ref)
                if found is None:
                    raise CellError("self-check-failed", f"写后自检失败：找不到单元格 {ref}")
                attrs = _attrs_of(found[2][len("<c"):-1].rstrip("/"))
                kind, value = _cell_kind(attrs, found[3], [])
                if kind != expected_kind or value != expected_value:
                    raise CellError(
                        "self-check-failed",
                        f"写后自检失败：单元格 {ref} 的值与预期不一致"
                        f"（{kind}:{value!r} ≠ {expected_kind}:{expected_value!r}）",
                    )
    except zipfile.BadZipFile as exc:
        raise CellError("self-check-failed", f"写后自检失败：输出无法重新打开：{exc}") from None


def _load_cells_file(path: str) -> list[dict[str, object]]:
    try:
        raw = Path(path).read_text(encoding="utf-8")
    except OSError as exc:
        raise CellError("bad-input", f"读取 --cells-file 失败：{exc}") from None
    try:
        data = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise CellError("bad-input", f"--cells-file 不是合法 JSON：{exc}") from None
    if not isinstance(data, list) or not data:
        raise CellError("bad-input", "--cells-file 必须是非空数组")
    if len(data) > 100:
        raise CellError("bad-input", f"一次最多 100 个单元格（收到 {len(data)} 个）")
    normalized: list[dict[str, object]] = []
    seen: set[tuple[str, str]] = set()
    for index, item in enumerate(data):
        where = f"第 {index + 1} 条"
        if not isinstance(item, dict):
            raise CellError("bad-input", f"{where}不是对象（需要 sheet / cell / value）")
        sheet = item.get("sheet")
        cell = item.get("cell")
        value = item.get("value")
        cell_type = item.get("type", "string")
        if not isinstance(sheet, str) or sheet == "":
            raise CellError("bad-input", f"{where}缺少工作表名称（sheet）")
        if not isinstance(cell, str):
            raise CellError("bad-input", f"{where}缺少单元格地址（cell）")
        ref = cell.strip().upper()
        if not _CELL_REF_RE.match(ref):
            raise CellError("bad-input", f"{where}的单元格地址不合法：{cell!r}（形如 B2）")
        if cell_type not in ("string", "number"):
            raise CellError("bad-input", f"{where}的类型只能是 string 或 number")
        if isinstance(value, bool) or not isinstance(value, (str, int, float)):
            raise CellError("bad-input", f"{where}缺少可写入的值（value 必须是字符串或数字）")
        if (sheet, ref) in seen:
            raise CellError("bad-input", f"{where}与前面的 {sheet}!{ref} 重复；同一单元格一次只能给一个值")
        seen.add((sheet, ref))
        text = str(value)
        if cell_type == "number":
            text = _number_value(text)
        normalized.append({"sheet": sheet, "cell": ref, "value": text, "type": cell_type, "index": index})
    return normalized


def _run_batch(args: argparse.Namespace, source: Path) -> int:
    cells = _load_cells_file(args.cells_file)
    target = Path(args.target)
    with zipfile.ZipFile(source, "r") as archive:
        if CONTENT_TYPES not in archive.namelist():
            raise CellError("not-xlsx", f"{source} 缺少 {CONTENT_TYPES}，不是有效的 .xlsx 包")
        paths = _sheet_paths(archive)
        shared = _shared_strings(archive)
        texts: dict[str, str] = {}
        for item in cells:
            sheet = str(item["sheet"])
            where = f"第 {int(item['index']) + 1} 条"
            if sheet not in paths:
                raise CellError("missing-sheet", f"{where}找不到工作表「{sheet}」")
            sheet_path = paths[sheet]
            if sheet_path not in archive.namelist():
                raise CellError("not-xlsx", f"工作簿索引指向 {sheet_path}，但包里没有这个部件")
            text = texts.get(sheet_path)
            if text is None:
                try:
                    text = archive.read(sheet_path).decode("utf-8")
                except UnicodeDecodeError as exc:
                    raise CellError("bad-xml", f"{sheet_path} 不是 UTF-8 编码的 XML（偏移 {exc.start}）") from None
                texts[sheet_path] = text
            ref = str(item["cell"])
            found = _find_cell(text, ref)
            merged = _merged_range(text, ref)
            if found is None:
                if merged is not None:
                    raise CellError("merged-cell", f"{where} {ref} 在合并区域 {merged} 内且不是锚点；请改左上角单元格或先取消合并")
                raise CellError("missing-cell", f"{where}工作表「{sheet}」里没有单元格 {ref}；本工具不自动插入行列")
            attrs = _attrs_of(found[2][len("<c"):-1].rstrip("/"))
            kind, old = _cell_kind(attrs, found[3], shared)
            if kind == "formula":
                raise CellError("formula-cell", f"{where} {ref} 是公式单元格；写值会覆盖公式，请先在 Excel 里处理")
            if merged is not None and merged.split(":")[0] != ref:
                raise CellError("merged-cell", f"{where} {ref} 在合并区域 {merged} 内且不是锚点；请改左上角单元格或先取消合并")
            item.update({"path": sheet_path, "start": found[0], "end": found[1], "open": found[2],
                         "kind": kind, "old": old})

    # 全部校验通过 → 按工作表分组、从后往前替换（避免偏移漂移）。
    patched_parts: dict[str, bytes] = {}
    grouped: dict[str, list[dict[str, object]]] = {}
    for item in cells:
        grouped.setdefault(str(item["path"]), []).append(item)
    for sheet_path, items in grouped.items():
        text = texts[sheet_path]
        for item in sorted(items, key=lambda entry: int(entry["start"]), reverse=True):
            new_cell = _build_cell(str(item["open"]), str(item["cell"]), str(item["type"]), str(item["value"]))
            text = text[:int(item["start"])] + new_cell + text[int(item["end"]):]
        patched_parts[sheet_path] = text.encode("utf-8")

    expectations = [
        (str(item["path"]), str(item["cell"]), str(item["type"]), str(item["value"]))
        for item in cells
    ]
    entries = _write_patched_multi(source, target, patched_parts, expectations)
    _write_json_line(sys.stdout, {
        "ok": True,
        "count": len(cells),
        "entries": entries,
        "cells": [
            {"sheet": item["sheet"], "cell": item["cell"], "kind": item["kind"],
             "old": item["old"], "value": item["value"]}
            for item in cells
        ],
    })
    return EXIT_OK


def build_parser() -> argparse.ArgumentParser:
    parser = _ArgumentParser(description="xlsx 单元格写入（保留样式与其余工作表）")
    parser.add_argument("--in", dest="source", required=True, help="输入 .xlsx 路径")
    parser.add_argument("--out", dest="target", help="输出 .xlsx 路径（可覆盖；--inspect 时不需要）")
    parser.add_argument("--sheet", help="工作表名称（与 Excel 里显示的一致；批量时改用 --cells-file）")
    parser.add_argument("--cell", help="单元格地址，如 B2（批量时改用 --cells-file）")
    parser.add_argument(
        "--cells-file",
        help="批量模式：一个 JSON 文件，内容是 [{sheet, cell, value, type?}]（1–100 条，全有或全无）",
    )
    parser.add_argument("--value", help="写入的值（--inspect 时不需要）")
    parser.add_argument("--type", choices=("string", "number"), default="string", help="值的类型")
    parser.add_argument("--inspect", action="store_true", help="只读旧值，不写任何文件")
    return parser


def _sheet_xml(archive: zipfile.ZipFile, sheet: str) -> tuple[str, str]:
    paths = _sheet_paths(archive)
    if sheet not in paths:
        names = "、".join(sorted(paths)) or "（无）"
        raise CellError("missing-sheet", f"找不到工作表「{sheet}」；这个工作簿里有：{names}")
    path = paths[sheet]
    if path not in archive.namelist():
        raise CellError("not-xlsx", f"工作簿索引指向 {path}，但包里没有这个部件")
    try:
        return path, archive.read(path).decode("utf-8")
    except UnicodeDecodeError as exc:
        raise CellError("bad-xml", f"工作表 {path} 不是 UTF-8 编码的 XML（偏移 {exc.start}）") from None


def main(argv: list[str] | None = None) -> int:
    try:
        args = build_parser().parse_args(argv)
        if args.cells_file is not None:
            if args.sheet is not None or args.cell is not None or args.value is not None or args.inspect:
                raise CellError("bad-input", "--cells-file 与单条参数（--sheet/--cell/--value/--inspect）不能同时给出")
            if not isinstance(args.target, str) or args.target.strip() == "":
                raise CellError("bad-input", "批量模式同样需要 --out")
            batch_source = Path(args.source)
            if not batch_source.is_file():
                raise CellError("io-error", f"输入文件不存在或不是普通文件：{batch_source}")
            try:
                zipfile.ZipFile(batch_source, "r").close()
            except zipfile.BadZipFile as exc:
                raise CellError("not-xlsx", f"{batch_source} 不是有效的 zip / .xlsx 包：{exc}") from None
            return _run_batch(args, batch_source)
        if args.sheet is None or args.cell is None:
            raise CellError("bad-input", "缺少 --sheet / --cell（或改用 --cells-file 批量模式）")
        cell = args.cell.strip().upper()
        if not _CELL_REF_RE.match(cell):
            raise CellError("bad-input", f"单元格地址不合法：{args.cell!r}（形如 B2；不支持整列 / 区域写入）")

        source = Path(args.source)
        if not source.is_file():
            raise CellError("io-error", f"输入文件不存在或不是普通文件：{source}")

        try:
            archive_handle = zipfile.ZipFile(source, "r")
        except zipfile.BadZipFile as exc:
            raise CellError(
                "not-xlsx",
                f"{source} 不是有效的 zip / .xlsx 包：{exc}"
                "（老格式 .xls 请先另存为 .xlsx；加密文档请先解除加密）。",
            ) from None
        with archive_handle as archive:
            if CONTENT_TYPES not in archive.namelist():
                raise CellError("not-xlsx", f"{source} 缺少 {CONTENT_TYPES}，不是有效的 .xlsx 包")
            sheet_path, xml_text = _sheet_xml(archive, args.sheet)
            shared = _shared_strings(archive)

        found = _find_cell(xml_text, cell)
        merged = _merged_range(xml_text, cell)
        if found is None:
            if merged is not None:
                raise CellError(
                    "merged-cell",
                    f"{cell} 在合并区域 {merged} 内且不是左上角锚点；"
                    "Excel 会忽略对它的写入。请改左上角单元格，或先在 Excel 里取消合并。",
                )
            raise CellError(
                "missing-cell",
                f"工作表「{args.sheet}」里没有单元格 {cell}；本工具不自动插入行列，请先在 Excel 里建好这一格。",
            )

        attrs = _attrs_of(found[2][len("<c"):-1].rstrip("/"))
        kind, old = _cell_kind(attrs, found[3], shared)

        if args.inspect:
            _write_json_line(sys.stdout, {"ok": True, "sheet": args.sheet, "cell": cell,
                                          "kind": kind, "old": old, "merged": merged})
            return EXIT_OK

        if args.value is None:
            raise CellError("bad-input", "缺少 --value（除非使用 --inspect）")
        if kind == "formula":
            raise CellError(
                "formula-cell",
                f"{cell} 是公式单元格；写入值会覆盖公式。请先在 Excel 里决定是否保留公式（改数据源，或把公式换成值）。",
            )
        if merged is not None and merged.split(":")[0] != cell:
            raise CellError(
                "merged-cell",
                f"{cell} 在合并区域 {merged} 内且不是左上角锚点；Excel 会忽略对它的写入。"
                "请改左上角单元格，或先在 Excel 里取消合并。",
            )

        cell_type = args.type
        if cell_type == "number":
            value = _number_value(args.value)
        else:
            value = args.value

        new_cell = _build_cell(found[2], cell, cell_type, value)
        patched_part = (xml_text[:found[0]] + new_cell + xml_text[found[1]:]).encode("utf-8")

        if not isinstance(args.target, str) or args.target.strip() == "":
            raise CellError("bad-input", "缺少 --out（除非使用 --inspect）")
        target = Path(args.target)
        entries = _write_patched(source, target, sheet_path, patched_part, cell, cell_type, value)
    except CellError as exc:
        return _fail(exc)
    except OSError as exc:
        return _fail(CellError("io-error", f"读写失败：{exc}"))
    except Exception as exc:  # noqa: BLE001 - 契约要求任何失败都是可解析的 JSON
        return _fail(CellError("io-error", f"未预期的内部错误（请反馈）：{type(exc).__name__}: {exc}"))

    _write_json_line(sys.stdout, {"ok": True, "sheet": args.sheet, "cell": cell,
                                  "kind": cell_type, "old": old, "value": value, "entries": entries})
    return EXIT_OK


if __name__ == "__main__":
    sys.exit(main())
