#!/usr/bin/env python3
"""render_template.py —— docx 模板渲染引擎（只用 Python 标准库）。

## 它做什么

把一份 `.docx` 模板里的 `{{字段}}` 占位符替换成给定值，为多行数据各产出一份
新 `.docx` 到指定暂存目录。**不改模板本身**，也不接触工作区最终输出路径
（最终提交由 Node 侧做，先渲染到暂存目录、全部成功后再提交）。

定位与保真规则沿用 `patch_docx.py`：

- 在**段落拼接串**里定位占位符（同一段落内相邻 `w:t` 的文字连续）；
- 同一占位符的字符跨越多个 `w:t` 时，要求这些 run 格式一致（同 `rPr`）且
  中间没有制表符 / 换行；跨不同格式 run 一律拒绝并指出字段名；
- 占位符可以在一份模板里出现多次，每次都会替换；
- 值做 XML 转义；值里的换行 `\\n` 写成 `<w:br/>`（同一 run 内拆成多个 `w:t`），
  需要保留首尾空格时给 `w:t` 补 `xml:space="preserve"`；
- 除目标 XML 部件（正文 + 页眉 + 页脚）外，其余 zip 条目逐字节保留；
- 写后自检：zip 可读、条目顺序 / 元数据 / 非目标条目 sha256 一致、目标部件
  XML 合法且段落文本与预期一致。

## 调用契约（stdout / stderr 单行 JSON + 退出码 0/1）

```bash
python3 render_template.py --in template.docx --stage stage/ --job job.json
```

`job.json`：

```json
{
  "names": ["out1.docx", "out2.docx"],
  "rows": [
    { "index": 1, "values": { "name": "张三" } },
    { "index": 2, "values": { "name": "李四" } }
  ]
}
```

成功 stdout：

```json
{"ok": true, "count": 2, "parts": ["word/document.xml"]}
```

失败 stderr：

```json
{"ok": false, "code": "cross-run", "error": "字段「姓名」的占位符 ... 跨了格式不同的 run"}
```

错误码：`bad-input`、`not-docx`、`bad-xml`、`missing-part`、`unknown-placeholder`、
`cross-run`、`self-check-failed`、`io-error`。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
import tempfile
import zipfile
import zlib
from pathlib import Path
from xml.etree import ElementTree as ET
from xml.sax.saxutils import escape

import patch_docx as base

WORD_NS = base.WORD_NS
DOCUMENT_PART = "word/document.xml"
HEADER_FOOTER_RE = re.compile(r"^word/(?:header|footer)\d+\.xml$")
PLACEHOLDER_RE = re.compile(r"\{\{([^{}]*)\}\}")
KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
RESERVED_KEYS = {"_index", "_template"}
EXIT_OK = 0
EXIT_FAILED = 1


class TemplateError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


class _ArgumentParser(argparse.ArgumentParser):
    def error(self, message: str) -> None:
        raise TemplateError("bad-input", f"参数错误：{message}")


def _write_json_line(stream: object, payload: dict[str, object]) -> None:
    text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    stream.write(text + "\n")
    stream.flush()


def _fail(exc: TemplateError) -> int:
    _write_json_line(sys.stderr, {"ok": False, "code": exc.code, "error": exc.message})
    return EXIT_FAILED


def _parse_xml_strict(data: bytes, part: str) -> ET.Element:
    try:
        return base._parse_xml(data, part)
    except base.PatchError as exc:
        raise TemplateError("bad-xml", getattr(exc, "message", str(exc))) from None


def _target_parts(archive: zipfile.ZipFile) -> list[str]:
    names = archive.namelist()
    if DOCUMENT_PART not in names:
        raise TemplateError("not-docx", f"不是有效的 .docx：缺少 {DOCUMENT_PART}")
    parts = [DOCUMENT_PART]
    parts.extend(sorted(name for name in names if HEADER_FOOTER_RE.match(name)))
    return parts


def _short(text: str, limit: int = 40) -> str:
    return text if len(text) <= limit else text[:limit] + "…"


def _placeholder_label(raw: str) -> str:
    return f"「{_short(raw, 40)}」"


def _build_replacement_tag(
    tag_name: str,
    open_tag: str,
    close_tag: str,
    new_text: str,
) -> str:
    """把新文本写回一个 w:t：换行拆成 w:br，必要时补 xml:space 保留空格。"""
    needed_preserve = (
        new_text != new_text.strip()
        or "  " in new_text
        or "\n" in new_text
    )
    if needed_preserve and "xml:space=" not in open_tag:
        insert_at = open_tag.rfind(">")
        if insert_at == -1:
            raise TemplateError("self-check-failed", f"w:t 开始标签无法解析：{open_tag!r}")
        slash = ""
        if open_tag[insert_at - 1 : insert_at] == "/":
            slash = "/"
            insert_at -= 1
        open_tag = f'{open_tag[:insert_at]} xml:space="preserve"{slash}{open_tag[insert_at:]}'

    if "\n" not in new_text:
        return f"{open_tag}{escape(new_text)}{close_tag}"

    segments = new_text.split("\n")
    prefix = tag_name.split(":")[0] if ":" in tag_name else ""
    br_tag = f"{prefix}:br" if prefix else "br"
    t_open = f'<{tag_name} xml:space="preserve">'
    pieces = [f"{open_tag}{escape(segments[0])}"]
    for segment in segments[1:]:
        pieces.append(f"</{tag_name}><{br_tag}/>{t_open}{escape(segment)}")
    pieces.append(close_tag)
    return "".join(pieces)


def _render_part(part_bytes: bytes, values: dict[str, str], part: str) -> tuple[bytes, list[str]]:
    """渲染一个 XML 部件，返回 `(改后的字节, 预期段落文本清单)`。"""
    try:
        xml_text = part_bytes.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise TemplateError(
            "bad-xml", f"部件 {part} 不是 UTF-8 编码的 XML（偏移 {exc.start}）"
        ) from None

    root = _parse_xml_strict(part_bytes, part)
    element_texts = base._element_texts(root)
    prefixes = base._w_prefixes(xml_text)
    if not prefixes:
        raise TemplateError(
            "bad-xml", f"部件 {part} 没有声明 WordprocessingML 命名空间（{WORD_NS}），无法定位 w:t"
        )
    matches = list(base._w_t_pattern(prefixes).finditer(xml_text))
    if len(matches) != len(element_texts):
        raise TemplateError(
            "bad-xml",
            f"部件 {part} 的 w:t 结构无法安全定位（解析 {len(element_texts)} 个，扫描到 {len(matches)} 个）",
        )
    for index, match in enumerate(matches):
        scanned = base._xml_unescape(match.group(2) or "")
        if scanned != element_texts[index]:
            raise TemplateError(
                "bad-xml",
                f"部件 {part} 的第 {index + 1} 个 w:t 含无法安全定位的内容（可能嵌入了子元素或注释）",
            )

    parents = {child: node for node in root.iter() for child in node}
    text_index = {id(element): index for index, element in enumerate(root.iter(f"{{{WORD_NS}}}t"))}
    original_paragraphs = base._paragraph_texts(root)
    expected_paragraphs = list(original_paragraphs)

    # 每个元素：原始区间替换列表 [(start, end, replacement_text)]（按原文偏移）
    replacements: dict[int, list[tuple[int, int, str]]] = {}
    group_counter = 0

    for key_element, elements in base._paragraph_groups(root):
        paragraph_text = "".join(
            element_texts[text_index[id(element)]] for element in elements
        )
        found = list(PLACEHOLDER_RE.finditer(paragraph_text))
        if not found:
            group_counter += 1
            continue

        spans: list[tuple[int, int, int]] = []
        cursor = 0
        for element in elements:
            index = text_index[id(element)]
            length = len(element_texts[index])
            spans.append((index, cursor, cursor + length))
            cursor += length
        elements_by_index = {text_index[id(element)]: element for element in elements}
        local_replacements: dict[int, list[tuple[int, int, str]]] = {}

        for match in found:
            raw = match.group(0)
            field = match.group(1).strip()
            if field == "":
                raise TemplateError(
                    "unknown-placeholder", f"{part} 中占位符 {raw} 缺少字段名"
                )
            if field in RESERVED_KEYS or len(field) > 24 or not KEY_RE.match(field):
                raise TemplateError(
                    "unknown-placeholder",
                    f"{part} 中占位符 {raw} 的字段名不合法或使用了保留名",
                )
            if field not in values:
                raise TemplateError(
                    "unknown-placeholder",
                    f"{part} 中占位符 {raw} 在数据里没有对应的值",
                )
            replacement = values[field]
            hit_start, hit_end = match.start(), match.end()
            covered: list[tuple[int, int, int]] = []
            for index, span_start, span_end in spans:
                if span_end <= hit_start or span_start >= hit_end:
                    continue
                covered.append(
                    (
                        index,
                        max(hit_start, span_start) - span_start,
                        min(hit_end, span_end) - span_start,
                    )
                )
            if not covered:
                raise TemplateError(
                    "self-check-failed",
                    f"内部校验失败：{part} 的占位符 {raw} 无法映射回 w:t",
                )
            if len(covered) > 1:
                runs: list[ET.Element] = []
                for index, _, _ in covered:
                    run = base._run_of(elements_by_index[index], parents)
                    if run is None:
                        raise TemplateError(
                            "cross-run",
                            f"字段「{field}」的占位符 {raw} 跨了多个 w:t，但其中有的不在 run 内；请在 Word 中把占位符写成一段连续文本（{part}）",
                        )
                    runs.append(run)
                if len({base._run_format(run) for run in runs}) > 1:
                    raise TemplateError(
                        "cross-run",
                        f"字段「{field}」的占位符 {raw} 跨了格式不同的 run（例如一半加粗、一半不加粗）；请在 Word 中把占位符改成同一格式（{part}）",
                    )
                if base._has_break_between(
                    _paragraph_of(elements, parents),
                    elements_by_index[covered[0][0]],
                    elements_by_index[covered[-1][0]],
                ):
                    raise TemplateError(
                        "cross-run",
                        f"字段「{field}」的占位符 {raw} 中间夹着制表符或换行；请在 Word 中把占位符写成连续文本（{part}）",
                    )

            first_index, first_start, _ = covered[0]
            last_index, _, last_end = covered[-1]
            if len(covered) == 1:
                local_replacements.setdefault(first_index, []).append(
                    (first_start, last_end, replacement)
                )
            else:
                original_first = element_texts[first_index]
                local_replacements.setdefault(first_index, []).append(
                    (first_start, len(original_first), replacement)
                )
                for index, _, _ in covered[1:-1]:
                    local_replacements.setdefault(index, []).append((0, len(element_texts[index]), ""))
                local_replacements.setdefault(last_index, []).append((0, last_end, ""))

        expected_pieces: list[str] = []
        for index, _, _ in spans:
            original = element_texts[index]
            ops = local_replacements.get(index)
            if not ops:
                expected_pieces.append(original)
                continue
            built: list[str] = []
            cursor = 0
            for start, end, replacement in sorted(ops, key=lambda item: item[0]):
                built.append(original[cursor:start])
                built.append(replacement)
                cursor = end
            built.append(original[cursor:])
            new_value = "".join(built)
            expected_pieces.append(original if new_value == original else new_value.replace("\n", ""))
            replacements.setdefault(index, []).extend(ops)
        expected_paragraphs[group_counter] = "".join(expected_pieces)
        group_counter += 1

    if not replacements:
        return part_bytes, original_paragraphs

    new_texts: dict[int, str] = {}
    for index, ops in replacements.items():
        original = element_texts[index]
        pieces: list[str] = []
        cursor = 0
        for start, end, replacement in sorted(ops, key=lambda item: item[0]):
            if start < cursor:
                raise TemplateError(
                    "self-check-failed", f"内部校验失败：{part} 的占位符区间重叠"
                )
            pieces.append(original[cursor:start])
            pieces.append(replacement)
            cursor = end
        pieces.append(original[cursor:])
        new_texts[index] = "".join(pieces)

    raw_edits: list[tuple[int, int, str]] = []
    for index, new_text in new_texts.items():
        if new_text == element_texts[index]:
            continue
        match = matches[index]
        tag_name = match.group(1)
        raw = match.group(0)
        if match.group(2) is None:
            if new_text == "":
                continue
            open_end = raw.find(">") + 1
            open_tag = raw[:open_end]
            if open_tag.endswith("/>"):
                open_tag = open_tag[:-2] + ">"
            close_tag = f"</{tag_name}>"
            replacement_tag = _build_replacement_tag(tag_name, open_tag, close_tag, new_text)
        else:
            inner_start = match.start(2)
            open_tag = xml_text[match.start() : inner_start]
            close_tag = f"</{tag_name}>"
            replacement_tag = _build_replacement_tag(tag_name, open_tag, close_tag, new_text)
        raw_edits.append((match.start(), match.end(), replacement_tag))

    raw_edits.sort(key=lambda item: item[0], reverse=True)
    patched_text = xml_text
    for start, end, replacement_tag in raw_edits:
        patched_text = patched_text[:start] + replacement_tag + patched_text[end:]
    patched_bytes = patched_text.encode("utf-8")

    patched_root = _parse_xml_strict(patched_bytes, part)
    actual_paragraphs = base._paragraph_texts(patched_root)
    if actual_paragraphs != expected_paragraphs:
        raise TemplateError(
            "self-check-failed",
            f"内部校验失败：渲染后 {part} 的段落文本与预期不一致（未写入任何文件）",
        )
    return patched_bytes, expected_paragraphs


def _paragraph_of(elements: list[ET.Element], parents: dict[ET.Element, ET.Element]) -> ET.Element:
    node = parents.get(elements[0])
    while node is not None and node.tag != f"{{{WORD_NS}}}p":
        node = parents.get(node)
    if node is None:
        raise TemplateError("cross-run", "占位符跨了多个 w:t，但不在同一段落内，无法安全合并")
    return node


def _entry_metadata(info: zipfile.ZipInfo) -> tuple[object, ...]:
    return base._entry_metadata(info)


def _cleanup(path: Path) -> None:
    base._cleanup(path)


def _write_output(
    target: Path,
    entries: list[tuple[zipfile.ZipInfo, bytes]],
    patched_parts: dict[str, bytes],
    expected_paragraphs: dict[str, list[str]],
    source_comment: bytes,
) -> None:
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        raise TemplateError("io-error", f"无法创建输出目录 {target.parent}：{exc}") from None
    if target.exists():
        raise TemplateError("io-error", f"输出文件已存在，拒绝覆盖：{target.name}")

    handle, temp_name = tempfile.mkstemp(prefix=f".{target.name}.", suffix=".tmp", dir=str(target.parent))
    os.close(handle)
    temp_path = Path(temp_name)
    try:
        metadata = []
        non_patched_sha: dict[str, str] = {}
        infos: list[zipfile.ZipInfo] = []
        with zipfile.ZipFile(temp_path, "w") as output:
            output.comment = source_comment
            for info, data in entries:
                if info.external_attr == 0:
                    info.external_attr = 0o600 << 16
                metadata.append(_entry_metadata(info))
                infos.append(info)
                payload = patched_parts.get(info.filename, data)
                if info.filename not in patched_parts:
                    non_patched_sha[info.filename] = hashlib.sha256(data).hexdigest()
                output.writestr(info, payload)

        try:
            with zipfile.ZipFile(temp_path, "r") as check:
                if check.comment != source_comment:
                    raise TemplateError("self-check-failed", "写后自检失败：zip 注释不一致")
                infos_after = check.infolist()
                if [item.filename for item in infos_after] != [item.filename for item in infos]:
                    raise TemplateError("self-check-failed", "写后自检失败：zip 条目顺序不一致")
                if [_entry_metadata(item) for item in infos_after] != metadata:
                    raise TemplateError("self-check-failed", "写后自检失败：zip 条目元数据不一致")
                for info in infos_after:
                    payload = check.read(info)
                    name = info.filename
                    if name in patched_parts:
                        if payload != patched_parts[name]:
                            raise TemplateError("self-check-failed", f"写后自检失败：{name} 字节不一致")
                        parsed = _parse_xml_strict(payload, name)
                        if base._paragraph_texts(parsed) != expected_paragraphs[name]:
                            raise TemplateError(
                                "self-check-failed", f"写后自检失败：{name} 段落文本与预期不一致"
                            )
                    elif hashlib.sha256(payload).hexdigest() != non_patched_sha.get(name):
                        raise TemplateError(
                            "self-check-failed", f"写后自检失败：未改动的条目 {name} 字节发生变化"
                        )
        except zipfile.BadZipFile as exc:
            raise TemplateError("self-check-failed", f"写后自检失败：输出不是有效 zip（{exc}）") from None
        os.replace(temp_path, target)
    except TemplateError:
        _cleanup(temp_path)
        raise
    except (RuntimeError, NotImplementedError, zlib.error) as exc:
        _cleanup(temp_path)
        raise TemplateError("io-error", f"重新打包失败：{exc}") from None
    except OSError as exc:
        _cleanup(temp_path)
        raise TemplateError("io-error", f"写入 {target.name} 失败：{exc}") from None


def _load_job(job_path: Path) -> tuple[list[str], list[tuple[int, dict[str, str]]]]:
    try:
        raw = json.loads(job_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise TemplateError("bad-input", f"无法读取任务文件：{exc}") from None
    if not isinstance(raw, dict):
        raise TemplateError("bad-input", "任务文件必须是 JSON 对象")
    names = raw.get("names")
    rows = raw.get("rows")
    if not isinstance(names, list) or not names:
        raise TemplateError("bad-input", "任务文件缺少 names 列表")
    if not isinstance(rows, list) or len(rows) != len(names):
        raise TemplateError("bad-input", "任务文件的 rows 与 names 数量不一致")
    clean_names: list[str] = []
    seen: set[str] = set()
    for name in names:
        if (
            not isinstance(name, str)
            or name.strip() == ""
            or "/" in name
            or "\\" in name
            or name in (".", "..")
            or "\0" in name
        ):
            raise TemplateError("bad-input", f"输出文件名不合法：{name!r}")
        if name in seen:
            raise TemplateError("bad-input", f"输出文件名重复：{name}")
        seen.add(name)
        clean_names.append(name)

    clean_rows: list[tuple[int, dict[str, str]]] = []
    for position, row in enumerate(rows):
        if not isinstance(row, dict):
            raise TemplateError("bad-input", f"第 {position + 1} 行数据必须是对象")
        index = row.get("index", position + 1)
        values = row.get("values")
        if not isinstance(values, dict):
            raise TemplateError("bad-input", f"第 {position + 1} 行数据缺少 values 对象")
        clean_values: dict[str, str] = {}
        for key, value in values.items():
            if not isinstance(key, str) or not isinstance(value, str):
                raise TemplateError("bad-input", f"第 {position + 1} 行数据包含非字符串值")
            if "\0" in value:
                raise TemplateError("bad-input", f"第 {position + 1} 行字段「{key}」含 NUL 字符")
            clean_values[key] = value
        try:
            clean_rows.append((int(index), clean_values))
        except (TypeError, ValueError):
            raise TemplateError("bad-input", f"第 {position + 1} 行数据的 index 不是整数") from None
    return clean_names, clean_rows


def render_batch(source: Path, stage_dir: Path, job_path: Path) -> dict[str, object]:
    names, rows = _load_job(job_path)
    try:
        with zipfile.ZipFile(source, "r") as archive:
            parts = _target_parts(archive)
            infos = archive.infolist()
            entries: list[tuple[zipfile.ZipInfo, bytes]] = []
            for info in infos:
                if info.external_attr == 0:
                    info.external_attr = 0o600 << 16
                entries.append((info, archive.read(info)))
            comment = archive.comment
    except zipfile.BadZipFile as exc:
        raise TemplateError("not-docx", f"模板不是有效的 .docx 包：{exc}") from None
    except OSError as exc:
        raise TemplateError("io-error", f"读取模板失败：{exc}") from None

    part_bytes = {info.filename: data for info, data in entries if info.filename in parts}
    written: list[Path] = []
    try:
        for name, (_, values) in zip(names, rows):
            patched_parts: dict[str, bytes] = {}
            expected_by_part: dict[str, list[str]] = {}
            for part in parts:
                patched, expected = _render_part(part_bytes[part], values, part)
                patched_parts[part] = patched
                expected_by_part[part] = expected
            target = stage_dir / name
            _write_output(target, entries, patched_parts, expected_by_part, comment)
            written.append(target)
    except Exception:
        for path in written:
            try:
                path.unlink(missing_ok=True)
            except OSError:
                pass
        raise
    return {"ok": True, "count": len(rows), "parts": parts}


def build_parser() -> argparse.ArgumentParser:
    parser = _ArgumentParser(
        description="docx 模板渲染（多占位符、多处出现、跨同格式 run；其余条目逐字节保留）"
    )
    parser.add_argument("--in", dest="source", required=True, help="输入模板 .docx 路径")
    parser.add_argument("--stage", dest="stage", required=True, help="暂存输出目录")
    parser.add_argument("--job", dest="job", required=True, help="任务 JSON 文件路径")
    return parser


def main(argv: list[str] | None = None) -> int:
    try:
        args = build_parser().parse_args(argv)
        result = render_batch(Path(args.source), Path(args.stage), Path(args.job))
        _write_json_line(sys.stdout, result)
        return EXIT_OK
    except TemplateError as exc:
        return _fail(exc)
    except base.PatchError as exc:
        return _fail(TemplateError("bad-xml", str(exc)))


if __name__ == "__main__":
    sys.exit(main())
