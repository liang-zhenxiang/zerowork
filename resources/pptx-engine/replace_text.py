#!/usr/bin/env python3
"""replace_text.py —— pptx 文本替换引擎（v2：同格式跨 run + 批量，只用标准库）。

## 它做什么

把一份 `.pptx` 里若干段文字替换掉：

- 页码是**演示顺序**（1 起），通过 `ppt/presentation.xml` 的 `sldIdLst`
  与 `ppt/_rels/presentation.xml.rels` 解析 —— 不假设文件名是 `slideN.xml`；
- 原文优先在**单个 `a:t`** 内定位；没有单 run 命中时，才在同一段落内把
  **`a:rPr` 完全相同**的相邻 run 拼起来定位。格式不同或中间夹 `a:br` /
  `a:fld` 仍然拒绝（`cross-run`）；
- 合并时新文字写进第一个 `a:t`，其余清空，**不移动 / 不删除任何节点**；
- 支持一次多条（`--edits-file`，1–20 条）：在内存副本上按顺序应用，任一失败
  **整次不写**并指明第几条；全部成功才一次重打包。

## 调用契约（单行 JSON + 退出码 0/1）

```bash
python3 replace_text.py --in a.pptx --out b.pptx --slide 1 \
  --find "本季度营收增长" --replace "本季度净收入增长"

python3 replace_text.py --in a.pptx --out b.pptx --edits-file edits.json
```

`edits.json` 是数组：`[{"slide":1,"find":"旧","replace":"新"}, ...]`。

成功：stdout 一行 JSON，退出码 0：

```json
{"ok":true,"edits":2,"slides":[1,2],"entries":6,"changed":2,
 "other_entries_unchanged":true}
```

单条 CLI 额外带 `slide` / `part` / `bytes_before` / `bytes_after`（兼容 v1）。

失败：stderr 一行 JSON，退出码 1，且**不创建、不覆盖输出文件**。

错误码：`bad-input`、`not-pptx`、`missing-slide`、`not-found`、
`multiple-matches`、`cross-run`、`bad-xml`、`io-error`、`self-check-failed`。

## 关于本目录

`resources/pptx-engine/` 随安装包分发，**不参与本项目的 eslint / prettier /
vitest**（见仓库 `AGENTS.md` 红线 5）。只依赖标准库。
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

NS_A = "http://schemas.openxmlformats.org/drawingml/2006/main"
NS_R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
NS_P = "http://schemas.openxmlformats.org/presentationml/2006/main"
NS_PKG_REL = "http://schemas.openxmlformats.org/package/2006/relationships"

PRESENTATION = "ppt/presentation.xml"
PRESENTATION_RELS = "ppt/_rels/presentation.xml.rels"
CONTENT_TYPES = "[Content_Types].xml"

EXIT_OK = 0
EXIT_FAILED = 1
MAX_EDITS = 20

_NAMESPACE_DECL_RE = (
    r'xmlns(?::([A-Za-z_][\w.-]*))?\s*=\s*["\']' + re.escape(NS_A) + r'["\']'
)
_ATTRS = r"""(?:\s+(?:"[^"]*"|'[^']*'|[^>"'])*)?"""
_XML_ENTITY_RE = re.compile(r"&(#[xX][0-9A-Fa-f]+|#[0-9]+|amp|lt|gt|quot|apos);")


class PatchError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


class _ArgumentParser(argparse.ArgumentParser):
    def error(self, message: str) -> None:  # noqa: D401 - argparse 的协议方法
        raise PatchError("bad-input", f"参数错误：{message}")


def _q(namespace: str, tag: str) -> str:
    return f"{{{namespace}}}{tag}"


def _xml_unescape(value: str) -> str:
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

    return _XML_ENTITY_RE.sub(replace, value)


def _a_prefixes(xml_text: str) -> list[str]:
    prefixes: list[str] = []
    for match in re.finditer(_NAMESPACE_DECL_RE, xml_text):
        prefix = match.group(1) or ""
        if prefix not in prefixes:
            prefixes.append(prefix)
    return prefixes


def _a_t_pattern(prefixes: list[str]) -> re.Pattern[str]:
    tag = "(?:" + "|".join(re.escape(f"{prefix}:t" if prefix else "t") for prefix in prefixes) + ")"
    return re.compile(r"<(" + tag + r")" + _ATTRS + r"(?:/>|>(.*?)</\1>)", re.S)


def _slide_paths(archive: zipfile.ZipFile) -> list[str]:
    """按**演示顺序**返回每页的部件路径（1 起页码 → 下标 0）。"""
    if PRESENTATION not in archive.namelist():
        raise PatchError("not-pptx", "缺少 ppt/presentation.xml，不是有效的 .pptx 包")
    try:
        presentation = ET.fromstring(archive.read(PRESENTATION))
    except ET.ParseError as exc:
        raise PatchError("bad-xml", f"ppt/presentation.xml 不是合法 XML：{exc}") from None
    targets: dict[str, str] = {}
    if PRESENTATION_RELS in archive.namelist():
        try:
            rels = ET.fromstring(archive.read(PRESENTATION_RELS))
        except ET.ParseError as exc:
            raise PatchError("bad-xml", f"ppt/_rels/presentation.xml.rels 不是合法 XML：{exc}") from None
        for rel in rels.iter(_q(NS_PKG_REL, "Relationship")):
            rid, target = rel.get("Id"), rel.get("Target")
            if rid and target:
                targets[rid] = target
    paths: list[str] = []
    for slide in presentation.iter(_q(NS_P, "sldId")):
        rid = slide.get(_q(NS_R, "id"))
        target = targets.get(rid or "")
        if not target:
            continue
        path = target.lstrip("/") if target.startswith("/") else posixpath.normpath(posixpath.join("ppt", target))
        paths.append(path)
    if not paths:
        raise PatchError("missing-slide", "演示稿里没有任何幻灯片")
    return paths


def _element_texts(root: ET.Element) -> list[str]:
    return [element.text or "" for element in root.iter(_q(NS_A, "t"))]


def _text_units(root: ET.Element) -> list[dict[str, object]]:
    """按文档顺序列出每个 `a:t`、它所在的 `a:r` 与最近的 `a:p`。"""
    parent = {child: node for node in root.iter() for child in node}
    units: list[dict[str, object]] = []
    for text_node in root.iter(_q(NS_A, "t")):
        run = parent.get(text_node)
        paragraph = run
        while paragraph is not None and paragraph.tag != _q(NS_A, "p"):
            paragraph = parent.get(paragraph)
        units.append({"t": text_node, "run": run, "p": paragraph})
    return units


def _paragraph_groups(units: list[dict[str, object]]) -> list[list[dict[str, object]]]:
    groups: list[list[dict[str, object]]] = []
    key: object = None
    current: list[dict[str, object]] = []
    for unit in units:
        group_key = unit["p"] if unit["p"] is not None else unit["t"]
        if group_key is not key:
            current = []
            groups.append(current)
            key = group_key
        current.append(unit)
    return groups


def _run_format(run: ET.Element | None) -> str:
    if run is None:
        return ""
    rpr = run.find(_q(NS_A, "rPr"))
    return "" if rpr is None else ET.tostring(rpr, encoding="unicode")


def _cross_run_plan(
    group: list[dict[str, object]],
    texts: list[str],
    unit_index: dict[int, int],
    find: str,
    replace: str,
) -> dict[int, str]:
    """在同一段落里拼出命中并给出「第一个 run 写入、其余清空」的文本变更。"""
    offsets: list[int] = []
    cursor = 0
    joined_parts: list[str] = []
    for unit in group:
        offsets.append(cursor)
        text = texts[unit_index[id(unit["t"])]]
        joined_parts.append(text)
        cursor += len(text)
    joined = "".join(joined_parts)
    start = joined.find(find)
    if start < 0:
        raise PatchError("not-found", "段落拼接后仍然找不到原文")
    end = start + len(find)

    def unit_at(position: int) -> int:
        for index in range(len(group) - 1, -1, -1):
            if offsets[index] <= position:
                return index
        return 0

    first = unit_at(start)
    last = unit_at(end - 1)
    paragraph = group[0]["p"]
    if paragraph is None:
        raise PatchError("cross-run", "原文不在段落内，无法合并")
    children = list(paragraph)
    try:
        first_child = children.index(group[first]["run"])
        last_child = children.index(group[last]["run"])
    except ValueError:  # pragma: no cover - run 一定在段落里
        raise PatchError("cross-run", "原文所在的 run 不在段落内") from None
    for child in children[first_child:last_child + 1]:
        if child.tag != _q(NS_A, "r"):
            raise PatchError(
                "cross-run",
                "原文在段落中间被换行 / 域（a:br / a:fld）隔开，v2 不合并这种结构。"
                "请在 PowerPoint 里手动修改。",
            )
    formats = {_run_format(group[index]["run"]) for index in range(first, last + 1)}
    if len(formats) != 1:
        raise PatchError(
            "cross-run",
            "原文被拆在格式不同的多个 run（a:r）里，合并会改变字体 / 字号 / 颜色。"
            "请在 PowerPoint 里手动修改，或只替换完整落在同一个 run 内的文字。",
        )

    changes: dict[int, str] = {}
    for index in range(first, last + 1):
        unit = group[index]
        order = unit_index[id(unit["t"])]
        text = texts[order]
        if index == first and index == last:
            local = start - offsets[index]
            changes[order] = text[:local] + replace + text[local + len(find):]
        elif index == first:
            local = start - offsets[index]
            changes[order] = text[:local] + replace
        elif index == last:
            local = end - offsets[index]
            changes[order] = text[local:]
        else:
            changes[order] = ""
    return changes


def _locate_changes(
    root: ET.Element,
    units: list[dict[str, object]],
    texts: list[str],
    find: str,
    replace: str,
) -> dict[int, str]:
    """返回 `{a:t 下标: 新文本}`；拒绝时抛 PatchError。"""
    counts = [text.count(find) for text in texts]
    total = sum(counts)
    if total > 1:
        raise PatchError(
            "multiple-matches",
            f"原文在目标幻灯片里命中 {total} 处，无法确定改哪一处。请在 PowerPoint 里手动修改，"
            "或把 find 换成更长的、只出现一次的文字。",
        )
    if total == 1:
        index = counts.index(1)
        return {index: texts[index].replace(find, replace, 1)}

    # 单 run 没有命中：尝试在同一段落的同格式相邻 run 里合并定位。
    unit_index = {id(unit["t"]): index for index, unit in enumerate(units)}
    found_group: list[dict[str, object]] | None = None
    found_count = 0
    for group in _paragraph_groups(units):
        if len(group) < 2:
            continue
        joined = "".join(texts[unit_index[id(unit["t"])]] for unit in group)
        occurrences = joined.count(find)
        if occurrences > 0:
            found_count += occurrences
            found_group = group
    if found_group is not None and found_count > 1:
        raise PatchError(
            "multiple-matches",
            f"原文在目标幻灯片里命中 {found_count} 处（跨 run 拼接后），无法确定改哪一处。"
            "请在 PowerPoint 里手动修改，或把 find 换成更长的、只出现一次的文字。",
        )
    if found_group is not None:
        return _cross_run_plan(found_group, texts, unit_index, find, replace)
    raise PatchError(
        "not-found",
        "在目标幻灯片里找不到要替换的原文。请先用 read_document 确认文字与页码（页码是演示顺序）。",
    )


def _parse_xml(data: bytes, part: str) -> ET.Element:
    try:
        return ET.fromstring(data)
    except ET.ParseError as exc:
        raise PatchError("bad-xml", f"部件 {part} 不是合法 XML：{exc}") from None


def _prepare(part_bytes: bytes, part: str) -> tuple[str, ET.Element, list[str], list[dict[str, object]], list[re.Match[str]]]:
    """解析并校验 a:t 结构；写回与只读 inspect 共用。"""
    try:
        xml_text = part_bytes.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise PatchError("bad-xml", f"部件 {part} 不是 UTF-8 编码的 XML（偏移 {exc.start}）") from None

    root = _parse_xml(part_bytes, part)
    texts = _element_texts(root)
    units = _text_units(root)
    prefixes = _a_prefixes(xml_text)
    if not prefixes:
        raise PatchError(
            "bad-xml",
            f"部件 {part} 没有声明 DrawingML 命名空间（{NS_A}），无法定位 a:t",
        )
    matches = list(_a_t_pattern(prefixes).finditer(xml_text))
    if len(matches) != len(texts) or len(texts) != len(units):
        raise PatchError(
            "bad-xml",
            f"部件 {part} 的 a:t 结构无法安全定位（XML 解析到 {len(texts)} 个，"
            f"文本扫描到 {len(matches)} 个）",
        )
    for index, match in enumerate(matches):
        if _xml_unescape(match.group(2) or "") != texts[index]:
            raise PatchError(
                "bad-xml",
                f"部件 {part} 的第 {index + 1} 个 a:t 含无法安全定位的内容"
                "（可能嵌入了子元素、注释或 CDATA）",
            )
    return xml_text, root, texts, units, matches


def replace_part(part_bytes: bytes, find: str, replace: str, part: str) -> tuple[bytes, list[str]]:
    """在目标 slide 部件内替换唯一命中的文字，返回 `(新字节, 新的 a:t 文本清单)`。"""
    if find == "":
        raise PatchError("bad-input", "要查找的原文不能为空")
    if find == replace:
        raise PatchError("bad-input", "替换前后的文字相同，未做任何改动")

    xml_text, root, texts, units, matches = _prepare(part_bytes, part)

    changes = _locate_changes(root, units, texts, find, replace)
    new_texts = list(texts)
    for index, value in changes.items():
        new_texts[index] = value

    pieces: list[str] = []
    cursor = 0
    for index in sorted(changes):
        match = matches[index]
        if match.group(2) is None:
            raise PatchError("bad-xml", f"部件 {part} 的第 {index + 1} 个 a:t 是自闭合标签，无法写入文字")
        pieces.append(xml_text[cursor:match.start(2)])
        pieces.append(escape(new_texts[index]))
        cursor = match.end(2)
    pieces.append(xml_text[cursor:])
    return "".join(pieces).encode("utf-8"), new_texts


def _paragraph_number(root: ET.Element, target: ET.Element | None) -> int:
    if target is None:
        return 0
    count = 0
    for paragraph in root.iter(_q(NS_A, "p")):
        if not any(node.text for node in paragraph.iter(_q(NS_A, "t"))):
            continue
        count += 1
        if paragraph is target:
            return count
    return 0


def inspect_part(part_bytes: bytes, find: str, part: str) -> dict[str, object]:
    """只读定位：返回页标题与命中段落的上下文。"""
    if find == "":
        raise PatchError("bad-input", "要查找的原文不能为空")
    _, root, texts, units, _ = _prepare(part_bytes, part)
    changes = _locate_changes(root, units, texts, find, "")
    changed_index = min(changes)
    target_text = units[changed_index]["t"]
    target_group: list[dict[str, object]] | None = None
    for group in _paragraph_groups(units):
        if any(unit["t"] is target_text for unit in group):
            target_group = group
            break
    if target_group is None:
        raise PatchError("cross-run", "原文不在段落内，无法给出上下文")
    unit_index = {id(unit["t"]): index for index, unit in enumerate(units)}
    joined = "".join(texts[unit_index[id(unit["t"])]] for unit in target_group)
    offset = joined.find(find)
    if offset < 0:
        raise PatchError("not-found", "段落拼接后仍然找不到原文")
    title = next((text for text in texts if text.strip() != ""), "")
    return {
        "part": part,
        "title": title,
        "paragraph": _paragraph_number(root, target_group[0]["p"]),
        "text": joined,
        "offset": offset,
        "length": len(find),
    }


def _cleanup(path: Path) -> None:
    try:
        path.unlink(missing_ok=True)
    except OSError:
        pass


def _entry_metadata(info: zipfile.ZipInfo) -> tuple[object, ...]:
    return (info.filename, info.date_time, info.compress_type, info.external_attr, info.create_system, info.comment)


def _verify(path: Path, patched: dict[str, bytes], expected_texts: dict[str, list[str]],
            metadata: list[tuple[object, ...]], original_sha: dict[str, str], comment: bytes) -> None:
    try:
        with zipfile.ZipFile(path, "r") as archive:
            infos = archive.infolist()
            if [_entry_metadata(info) for info in infos] != metadata:
                raise PatchError("self-check-failed", "写后自检失败：zip 条目元数据未保留")
            if archive.comment != comment:
                raise PatchError("self-check-failed", "写后自检失败：zip 注释未保留")
            for info in infos:
                data = archive.read(info)
                if info.filename in patched:
                    if data != patched[info.filename]:
                        raise PatchError(
                            "self-check-failed",
                            f"写后自检失败：{info.filename} 内容与预期不一致",
                        )
                    root = _parse_xml(data, info.filename)
                    if _element_texts(root) != expected_texts[info.filename]:
                        raise PatchError(
                            "self-check-failed",
                            f"写后自检失败：{info.filename} 的 a:t 文本与预期不一致",
                        )
                elif original_sha.get(info.filename) != hashlib.sha256(data).hexdigest():
                    raise PatchError(
                        "self-check-failed",
                        f"写后自检失败：条目 {info.filename} 与原文件不一致",
                    )
    except zipfile.BadZipFile as exc:
        raise PatchError("self-check-failed", f"写后自检失败：输出无法重新打开：{exc}") from None


def _write_checked(source: Path, target: Path, patched: dict[str, bytes],
                   expected_texts: dict[str, list[str]]) -> int:
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        raise PatchError("io-error", f"无法创建输出目录 {target.parent}：{exc}") from None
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
                    data = patched.get(info.filename)
                    if data is None:
                        data = archive.read(info)
                        original_sha[info.filename] = hashlib.sha256(data).hexdigest()
                    output.writestr(info, data)
        _verify(temp_path, patched, expected_texts, metadata, original_sha, comment)
        os.replace(temp_path, target)
        return len(infos)
    except PatchError:
        _cleanup(temp_path)
        raise
    except (zipfile.BadZipFile, RuntimeError, NotImplementedError, zlib.error) as exc:
        _cleanup(temp_path)
        raise PatchError("io-error", f"重新打包失败：{exc}（原文件未改动）") from None
    except OSError as exc:
        _cleanup(temp_path)
        hint = "；文件可能正被其它程序打开，关闭 PowerPoint / Keynote 后重试" if isinstance(exc, PermissionError) else ""
        raise PatchError("io-error", f"写入 {target} 失败：{exc}{hint}（原文件未改动）") from None


def _write_json_line(stream: object, payload: dict[str, object]) -> None:
    line = json.dumps(payload, ensure_ascii=False) + "\n"
    buffer = getattr(stream, "buffer", None)
    if buffer is None:
        stream.write(line)  # type: ignore[attr-defined]
        stream.flush()  # type: ignore[attr-defined]
        return
    buffer.write(line.encode("utf-8"))
    buffer.flush()


def _fail(exc: PatchError) -> int:
    _write_json_line(sys.stderr, {"ok": False, "code": exc.code, "error": exc.message})
    return EXIT_FAILED


def _normalize_edits(raw: object) -> list[dict[str, object]]:
    if not isinstance(raw, list) or not raw:
        raise PatchError("bad-input", "edits-file 必须是非空 JSON 数组")
    if len(raw) > MAX_EDITS:
        raise PatchError("bad-input", f"一次最多 {MAX_EDITS} 条替换（收到 {len(raw)} 条）")
    edits: list[dict[str, object]] = []
    for index, item in enumerate(raw):
        if not isinstance(item, dict):
            raise PatchError("bad-input", f"第 {index + 1} 条不是对象")
        slide = item.get("slide")
        find = item.get("find")
        replace = item.get("replace")
        if not isinstance(slide, int) or isinstance(slide, bool) or slide < 1:
            raise PatchError("bad-input", f"第 {index + 1} 条的 slide 必须是 >= 1 的整数")
        if not isinstance(find, str) or find == "":
            raise PatchError("bad-input", f"第 {index + 1} 条的 find 必须是非空字符串")
        if not isinstance(replace, str):
            raise PatchError("bad-input", f"第 {index + 1} 条的 replace 必须是字符串")
        edits.append({"slide": slide, "find": find, "replace": replace})
    return edits


def _load_edits_file(path: str) -> list[dict[str, object]]:
    try:
        raw = json.loads(Path(path).read_text(encoding="utf-8"))
    except OSError as exc:
        raise PatchError("io-error", f"读取 edits-file 失败：{exc}") from None
    except json.JSONDecodeError as exc:
        raise PatchError("bad-input", f"edits-file 不是合法 JSON：{exc}") from None
    return _normalize_edits(raw)


def _apply_edits(archive: zipfile.ZipFile, slide_paths: list[str],
                 edits: list[dict[str, object]]) -> tuple[dict[str, bytes], dict[str, list[str]]]:
    working: dict[str, bytes] = {}
    expected: dict[str, list[str]] = {}
    for index, edit in enumerate(edits):
        slide = int(edit["slide"])
        if slide > len(slide_paths):
            raise PatchError(
                "missing-slide",
                f"第 {index + 1} 条：页码 {slide} 超出范围（这份演示稿共 {len(slide_paths)} 页）。",
            )
        part = slide_paths[slide - 1]
        if part not in working:
            if part not in archive.namelist():
                raise PatchError("not-pptx", f"演示稿索引指向 {part}，但包里没有这个部件")
            try:
                working[part] = archive.read(part)
            except (zipfile.BadZipFile, RuntimeError, NotImplementedError, zlib.error) as exc:
                raise PatchError("io-error", f"读取 {part} 失败：{exc}") from None
        try:
            patched, texts = replace_part(working[part], str(edit["find"]), str(edit["replace"]), part)
        except PatchError as exc:
            raise PatchError(exc.code, f"第 {index + 1} 条替换失败：{exc.message}") from None
        working[part] = patched
        expected[part] = texts
    return working, expected


def build_parser() -> argparse.ArgumentParser:
    parser = _ArgumentParser(description="pptx 文本替换（v2：同格式跨 run + 批量）")
    parser.add_argument("--in", dest="source", required=True, help="输入 .pptx 路径")
    parser.add_argument("--out", dest="target", help="输出 .pptx 路径（可覆盖；inspect 模式不需要）")
    parser.add_argument("--edits-file", help=f"JSON 数组（1–{MAX_EDITS} 条 {{slide,find,replace}}）")
    parser.add_argument("--slide", type=int, help="页码（演示顺序，从 1 开始；单条模式）")
    parser.add_argument("--find", help="要替换的原文（单条模式）")
    parser.add_argument("--replace", help="替换后的文字（单条模式，可为空）")
    parser.add_argument("--inspect", action="store_true", help="只读模式：输出页标题与命中段落上下文")
    return parser


def main(argv: list[str] | None = None) -> int:
    try:
        args = build_parser().parse_args(argv)
        if args.inspect:
            if args.edits_file is not None or args.replace is not None:
                raise PatchError("bad-input", "--inspect 只接受 --slide / --find，不能与批量或 --replace 同时使用")
            if args.slide is None or args.find is None:
                raise PatchError("bad-input", "--inspect 需要同时提供 --slide / --find")
            if args.slide < 1:
                raise PatchError("bad-input", f"页码必须 >= 1（收到 {args.slide}）")
            inspect_source = Path(args.source)
            if not inspect_source.is_file():
                raise PatchError("io-error", f"输入文件不存在或不是普通文件：{inspect_source}")
            try:
                inspect_archive = zipfile.ZipFile(inspect_source, "r")
            except zipfile.BadZipFile as exc:
                raise PatchError("not-pptx", f"{inspect_source} 不是有效的 .pptx 包：{exc}") from None
            with inspect_archive as archive:
                if CONTENT_TYPES not in archive.namelist():
                    raise PatchError("not-pptx", f"{inspect_source} 缺少 {CONTENT_TYPES}，不是有效的 .pptx 包")
                paths = _slide_paths(archive)
                if args.slide > len(paths):
                    raise PatchError(
                        "missing-slide",
                        f"页码 {args.slide} 超出范围：这份演示稿共 {len(paths)} 页（页码按演示顺序，从 1 开始）。",
                    )
                part = paths[args.slide - 1]
                if part not in archive.namelist():
                    raise PatchError("not-pptx", f"演示稿索引指向 {part}，但包里没有这个部件")
                context = inspect_part(archive.read(part), args.find, part)
            context["slide"] = args.slide
            _write_json_line(sys.stdout, {"ok": True, "slide": args.slide, "part": part, "context": context})
            return EXIT_OK
        if args.target is None:
            raise PatchError("bad-input", "写入模式需要 --out（只读定位请加 --inspect）")
        single = args.slide is not None or args.find is not None or args.replace is not None
        if args.edits_file is not None and single:
            raise PatchError("bad-input", "--edits-file 与 --slide/--find/--replace 不能同时给出")
        if args.edits_file is not None:
            edits = _load_edits_file(args.edits_file)
        else:
            if args.slide is None or args.find is None or args.replace is None:
                raise PatchError("bad-input", "单条模式需要同时提供 --slide / --find / --replace")
            if args.slide < 1:
                raise PatchError("bad-input", f"页码必须 >= 1（收到 {args.slide}）")
            edits = _normalize_edits([{"slide": args.slide, "find": args.find, "replace": args.replace}])

        source = Path(args.source)
        if not source.is_file():
            raise PatchError("io-error", f"输入文件不存在或不是普通文件：{source}")
        try:
            archive_handle = zipfile.ZipFile(source, "r")
        except zipfile.BadZipFile as exc:
            raise PatchError(
                "not-pptx",
                f"{source} 不是有效的 zip / .pptx 包：{exc}（老格式 .ppt 请先另存为 .pptx；加密文档请先解除加密）。",
            ) from None
        with archive_handle as archive:
            if CONTENT_TYPES not in archive.namelist():
                raise PatchError("not-pptx", f"{source} 缺少 {CONTENT_TYPES}，不是有效的 .pptx 包")
            slide_paths = _slide_paths(archive)
            patched, expected = _apply_edits(archive, slide_paths, edits)
        entries = _write_checked(source, Path(args.target), patched, expected)
    except PatchError as exc:
        return _fail(exc)
    except OSError as exc:
        return _fail(PatchError("io-error", f"读写失败：{exc}"))
    except Exception as exc:  # noqa: BLE001 - 契约要求任何失败都是可解析的 JSON
        return _fail(PatchError("io-error", f"未预期的内部错误（请反馈）：{type(exc).__name__}: {exc}"))

    payload: dict[str, object] = {
        "ok": True,
        "edits": len(edits),
        "slides": sorted({int(edit["slide"]) for edit in edits}),
        "entries": entries,
        "changed": len(edits),
        "other_entries_unchanged": True,
    }
    if args.edits_file is None:
        payload.update(
            {
                "slide": int(edits[0]["slide"]),
                "part": slide_paths[int(edits[0]["slide"]) - 1],
                "bytes_before": len(str(edits[0]["find"]).encode("utf-8")),
                "bytes_after": len(str(edits[0]["replace"]).encode("utf-8")),
            }
        )
    _write_json_line(sys.stdout, payload)
    return EXIT_OK


if __name__ == "__main__":
    sys.exit(main())
