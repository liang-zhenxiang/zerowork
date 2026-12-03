#!/usr/bin/env python3
"""replace_text.py —— pptx 单页文本替换引擎（受控 v1，只用标准库）。

## 它做什么

把一份 `.pptx` 里**某一张幻灯片内唯一命中**的一段文字替换成新文字：

- 页码是**演示顺序**（1 起），通过 `ppt/presentation.xml` 的 `sldIdLst`
  与 `ppt/_rels/presentation.xml.rels` 解析 —— 不假设文件名是 `slideN.xml`；
- 原文必须完整落在**同一个 `a:t`** 内；同一页内必须唯一命中；
- 只改该 `a:t` 的文本，run 的 `a:rPr`、标签、属性与其它节点都不动；
- 其余 zip 条目逐字节保留，写后自检通过才原子替换。

找不到 / 多处命中 / 跨 run 一律拒绝并给出原因，绝不「尽力猜一处」。

## 调用契约（单行 JSON + 退出码 0/1）

```bash
python3 replace_text.py --in a.pptx --out b.pptx --slide 1 \
  --find "本季度营收增长" --replace "本季度净收入增长"
```

成功：stdout 一行 JSON，退出码 0：

```json
{"ok":true,"slide":1,"part":"ppt/slides/slide1.xml","entries":6,"changed":1,
 "bytes_before":24,"bytes_after":24,"other_entries_unchanged":true}
```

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


def _paragraph_groups(root: ET.Element) -> list[list[ET.Element]]:
    """按最近的 `a:p` 祖先把 `a:t` 归组，保持顺序；不在段落内的各成一组。"""
    parent = {child: node for node in root.iter() for child in node}
    grouped: dict[object, list[ET.Element]] = {}
    order: list[object] = []
    for element in root.iter(_q(NS_A, "t")):
        node: ET.Element | None = element
        while node is not None and node.tag != _q(NS_A, "p"):
            node = parent.get(node)
        key: object = node if node is not None else element
        if key not in grouped:
            grouped[key] = []
            order.append(key)
        grouped[key].append(element)
    return [grouped[key] for key in order]


def _locate_hit(root: ET.Element, element_texts: list[str], find: str) -> int:
    """返回唯一命中的 `a:t` 下标；否则抛出可诊断的拒绝。"""
    counts = [text.count(find) for text in element_texts]
    total = sum(counts)
    if total > 1:
        raise PatchError(
            "multiple-matches",
            f"原文在目标幻灯片里命中 {total} 处，无法确定改哪一处。请在 PowerPoint 里手动修改，"
            "或把 find 换成更长的、只出现一次的文字。",
        )
    if total == 1:
        return counts.index(1)
    # 单 a:t 内没有：检查是不是被拆在同一个段落的多个 run 里。
    for group in _paragraph_groups(root):
        joined = "".join(element.text or "" for element in group)
        if find in joined:
            raise PatchError(
                "cross-run",
                "原文被拆在多个 run（a:r）里，v1 不支持直接写回。请在 PowerPoint 里手动修改，"
                "或只替换完整落在同一个 run 内的文字。",
            )
    raise PatchError(
        "not-found",
        "在目标幻灯片里找不到要替换的原文。请先用 read_document 确认文字与页码（页码是演示顺序）。",
    )


def _parse_xml(data: bytes, part: str) -> ET.Element:
    try:
        return ET.fromstring(data)
    except ET.ParseError as exc:
        raise PatchError("bad-xml", f"部件 {part} 不是合法 XML：{exc}") from None


def replace_part(part_bytes: bytes, find: str, replace: str, part: str) -> tuple[bytes, list[str]]:
    """在目标 slide 部件内替换唯一命中的文字，返回 `(新字节, 新的 a:t 文本清单)`。"""
    if find == "":
        raise PatchError("bad-input", "要查找的原文不能为空")
    if find == replace:
        raise PatchError("bad-input", "替换前后的文字相同，未做任何改动")

    try:
        xml_text = part_bytes.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise PatchError("bad-xml", f"部件 {part} 不是 UTF-8 编码的 XML（偏移 {exc.start}）") from None

    root = _parse_xml(part_bytes, part)
    element_texts = _element_texts(root)
    prefixes = _a_prefixes(xml_text)
    if not prefixes:
        raise PatchError(
            "bad-xml",
            f"部件 {part} 没有声明 DrawingML 命名空间（{NS_A}），无法定位 a:t",
        )
    matches = list(_a_t_pattern(prefixes).finditer(xml_text))
    if len(matches) != len(element_texts):
        raise PatchError(
            "bad-xml",
            f"部件 {part} 的 a:t 结构无法安全定位（XML 解析到 {len(element_texts)} 个，"
            f"文本扫描到 {len(matches)} 个）",
        )
    for index, match in enumerate(matches):
        if _xml_unescape(match.group(2) or "") != element_texts[index]:
            raise PatchError(
                "bad-xml",
                f"部件 {part} 的第 {index + 1} 个 a:t 含无法安全定位的内容"
                "（可能嵌入了子元素、注释或 CDATA）",
            )

    hit = _locate_hit(root, element_texts, find)
    new_texts = list(element_texts)
    new_texts[hit] = element_texts[hit].replace(find, replace, 1)
    match = matches[hit]
    if match.group(2) is None:
        raise PatchError("bad-xml", f"部件 {part} 的第 {hit + 1} 个 a:t 是自闭合标签，无法写入文字")
    new_raw = escape(new_texts[hit])
    patched = xml_text[: match.start(2)] + new_raw + xml_text[match.end(2):]
    return patched.encode("utf-8"), new_texts


def _cleanup(path: Path) -> None:
    try:
        path.unlink(missing_ok=True)
    except OSError:
        pass


def _entry_metadata(info: zipfile.ZipInfo) -> tuple[object, ...]:
    return (info.filename, info.date_time, info.compress_type, info.external_attr, info.create_system, info.comment)


def _verify(path: Path, part: str, patched: bytes, metadata: list[tuple[object, ...]],
            original_sha: dict[str, str], comment: bytes, expected_texts: list[str]) -> None:
    try:
        with zipfile.ZipFile(path, "r") as archive:
            infos = archive.infolist()
            if [_entry_metadata(info) for info in infos] != metadata:
                raise PatchError("self-check-failed", "写后自检失败：zip 条目元数据未保留")
            if archive.comment != comment:
                raise PatchError("self-check-failed", "写后自检失败：zip 注释未保留")
            for info in infos:
                data = archive.read(info)
                if info.filename == part:
                    if data != patched:
                        raise PatchError("self-check-failed", "写后自检失败：目标 slide 内容与预期不一致")
                    root = _parse_xml(data, part)
                    actual = _element_texts(root)
                    if actual != expected_texts:
                        raise PatchError("self-check-failed", "写后自检失败：a:t 文本与预期不一致")
                else:
                    if original_sha.get(info.filename) != hashlib.sha256(data).hexdigest():
                        raise PatchError(
                            "self-check-failed",
                            f"写后自检失败：条目 {info.filename} 与原文件不一致",
                        )
    except zipfile.BadZipFile as exc:
        raise PatchError("self-check-failed", f"写后自检失败：输出无法重新打开：{exc}") from None


def _write_checked(source: Path, target: Path, part: str, patched: bytes,
                   expected_texts: list[str]) -> int:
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
                    data = patched if info.filename == part else archive.read(info)
                    if info.filename != part:
                        original_sha[info.filename] = hashlib.sha256(data).hexdigest()
                    output.writestr(info, data)
        _verify(temp_path, part, patched, metadata, original_sha, comment, expected_texts)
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


def build_parser() -> argparse.ArgumentParser:
    parser = _ArgumentParser(description="pptx 单页文本替换（受控 v1：唯一命中、单 run）")
    parser.add_argument("--in", dest="source", required=True, help="输入 .pptx 路径")
    parser.add_argument("--out", dest="target", required=True, help="输出 .pptx 路径（可覆盖）")
    parser.add_argument("--slide", required=True, type=int, help="页码（演示顺序，从 1 开始）")
    parser.add_argument("--find", required=True, help="要替换的原文")
    parser.add_argument("--replace", required=True, help="替换后的文字（可为空）")
    return parser


def main(argv: list[str] | None = None) -> int:
    try:
        args = build_parser().parse_args(argv)
        if args.slide < 1:
            raise PatchError("bad-input", f"页码必须 >= 1（收到 {args.slide}）")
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
            paths = _slide_paths(archive)
            if args.slide > len(paths):
                raise PatchError(
                    "missing-slide",
                    f"页码 {args.slide} 超出范围：这份演示稿共 {len(paths)} 页（页码按演示顺序，从 1 开始）。",
                )
            part = paths[args.slide - 1]
            if part not in archive.namelist():
                raise PatchError("not-pptx", f"演示稿索引指向 {part}，但包里没有这个部件")
            try:
                part_bytes = archive.read(part)
            except (zipfile.BadZipFile, RuntimeError, NotImplementedError, zlib.error) as exc:
                raise PatchError("io-error", f"读取 {part} 失败：{exc}") from None

        patched, new_texts = replace_part(part_bytes, args.find, args.replace, part)
        entries = _write_checked(source, Path(args.target), part, patched, new_texts)
    except PatchError as exc:
        return _fail(exc)
    except OSError as exc:
        return _fail(PatchError("io-error", f"读写失败：{exc}"))
    except Exception as exc:  # noqa: BLE001 - 契约要求任何失败都是可解析的 JSON
        return _fail(PatchError("io-error", f"未预期的内部错误（请反馈）：{type(exc).__name__}: {exc}"))

    _write_json_line(sys.stdout, {
        "ok": True,
        "slide": args.slide,
        "part": part,
        "entries": entries,
        "changed": 1,
        "bytes_before": len(args.find.encode("utf-8")),
        "bytes_after": len(args.replace.encode("utf-8")),
        "other_entries_unchanged": True,
    })
    return EXIT_OK


if __name__ == "__main__":
    sys.exit(main())
