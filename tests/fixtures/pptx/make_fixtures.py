#!/usr/bin/env python3
"""生成 pptx 引擎测试夹具（只用 Python 标准库）。

产物（与本脚本同目录）：

- `text-basic.pptx`：2 页。
  - 第 1 页（`ppt/slides/slide1.xml`）：
    - 标题段「季度报告」；
    - 单 run 段「本季度营收增长」；
    - 跨 run 段「跨 run 」+「的文本」；
    - 两个段各含「重复文字」（用于 multiple-matches）；
  - 第 2 页（`ppt/slides/slide2.xml`）：「第二页内容」与同样的「本季度营收增长」，
    用于验证替换只影响目标页。
- `reordered.pptx`：与 text-basic 内容相同，但 `presentation.xml` 的
  `sldIdLst` 把两页顺序对调 —— 页码 1 应解析到 `slide2.xml`。

运行：

    python3 tests/fixtures/pptx/make_fixtures.py
"""
from __future__ import annotations

import sys
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent

CONTENT_TYPES = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
<Override PartName="/ppt/slides/slide2.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
</Types>
"""

ROOT_RELS = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>
"""

PRESENTATION = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
<p:sldIdLst>
{slides}
</p:sldIdLst>
<p:sldSz cx="12192000" cy="6858000"/>
</p:presentation>
"""

SLIDES_REFS_ORDERED = '<p:sldId id="256" r:id="rId2"/>\n<p:sldId id="257" r:id="rId3"/>'
SLIDES_REFS_REVERSED = '<p:sldId id="256" r:id="rId3"/>\n<p:sldId id="257" r:id="rId2"/>'

PRESENTATION_RELS = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>
</Relationships>
"""

SLIDE_HEAD = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
<p:cSld><p:spTree>
<p:sp><p:nvSpPr><p:cNvPr id="2" name="标题"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/><p:txBody>
<a:bodyPr/><a:lstStyle/>
{paragraphs}
</p:txBody></p:sp>
</p:spTree></p:cSld>
</p:sld>
"""


def paragraph(*runs: str, size: str = "2400", bold: bool = False) -> str:
    bold_attr = ' b="1"' if bold else ""
    fmt = f'<a:rPr lang="zh-CN" sz="{size}"{bold_attr}/>'
    body = "".join(f"<a:r>{fmt}<a:t>{text}</a:t></a:r>" for text in runs)
    return f"<a:p>{body}</a:p>"


SLIDE1 = SLIDE_HEAD.format(
    paragraphs="\n".join(
        [
            paragraph("季度报告", size="4000", bold=True),
            paragraph("本季度营收增长"),
            paragraph("跨 run ", "的文本"),
            # 不同格式的跨 run：用于验证 v2 仍然拒绝
            '<a:p><a:r><a:rPr lang="zh-CN" sz="2400" b="1"/><a:t>格式 </a:t></a:r>'
            '<a:r><a:rPr lang="zh-CN" sz="2400"/><a:t>不同</a:t></a:r></a:p>',
            paragraph("重复文字"),
            paragraph("重复文字"),
        ]
    )
)

SLIDE2 = SLIDE_HEAD.format(
    paragraphs="\n".join(
        [
            paragraph("第二页内容", size="4000", bold=True),
            paragraph("本季度营收增长"),
        ]
    )
)


def write_pptx(path: Path, slides_refs: str) -> None:
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("[Content_Types].xml", CONTENT_TYPES)
        archive.writestr("_rels/.rels", ROOT_RELS)
        archive.writestr("ppt/presentation.xml", PRESENTATION.format(slides=slides_refs))
        archive.writestr("ppt/_rels/presentation.xml.rels", PRESENTATION_RELS)
        archive.writestr("ppt/slides/slide1.xml", SLIDE1)
        archive.writestr("ppt/slides/slide2.xml", SLIDE2)


def main() -> int:
    write_pptx(HERE / "text-basic.pptx", SLIDES_REFS_ORDERED)
    write_pptx(HERE / "reordered.pptx", SLIDES_REFS_REVERSED)
    print("wrote text-basic.pptx / reordered.pptx")
    return 0


if __name__ == "__main__":
    sys.exit(main())
