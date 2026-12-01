#!/usr/bin/env python3
"""make_fixtures.py —— 用标准库生成 xlsx 测试夹具（可复现）。

    python3 tests/fixtures/xlsx/make_fixtures.py

生成：

- `inline-strings.xlsx`：两个工作表；粗体标题（`s=1`）、文本单元格（inlineStr）、
  带数字格式的数字（`s=2`）、公式、合并区域 `E2:F2`。
- `shared-strings.xlsx`：`A1` 与 `B1` 通过 `sharedStrings.xml` 共享同一段文本
  （真实 Excel 的常见形态）。

只用于测试，不随包分发。固定时间戳，输出字节稳定。
"""
from __future__ import annotations

import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent

NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
NS_R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
NS_REL = "http://schemas.openxmlformats.org/package/2006/relationships"
DATE = (2026, 1, 1, 0, 0, 0)

CONTENT_TYPES = f"""<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
__SHARED__
</Types>
"""

ROOT_RELS = f"""<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="{NS_REL}">
<Relationship Id="rId1" Type="{NS_R}/officeDocument" Target="xl/workbook.xml"/>
</Relationships>
"""

WORKBOOK = f"""<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="{NS}" xmlns:r="{NS_R}">
<sheets>
<sheet name="数据" sheetId="1" r:id="rId1"/>
<sheet name="汇总" sheetId="2" r:id="rId2"/>
</sheets>
</workbook>
"""

WORKBOOK_RELS = f"""<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="{NS_REL}">
<Relationship Id="rId1" Type="{NS_R}/worksheet" Target="worksheets/sheet1.xml"/>
<Relationship Id="rId2" Type="{NS_R}/worksheet" Target="worksheets/sheet2.xml"/>
<Relationship Id="rId3" Type="{NS_R}/styles" Target="styles.xml"/>
<Relationship Id="rId4" Type="{NS_R}/sharedStrings" Target="sharedStrings.xml"/>
</Relationships>
"""

STYLES = f"""<?xml version="1.0" encoding="UTF-8"?>
<styleSheet xmlns="{NS}">
<fonts count="2">
<font><sz val="11"/><name val="Calibri"/></font>
<font><b/><sz val="11"/><name val="Calibri"/></font>
</fonts>
<fills count="1"><fill><patternFill patternType="none"/></fill></fills>
<borders count="1"><border/></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="2">
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>
</cellXfs>
</styleSheet>
"""

SHEET1_INLINE = f"""<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="{NS}">
<sheetData>
<row r="1"><c r="A1" s="1" t="inlineStr"><is><t>季度报告</t></is></c></row>
<row r="2">
<c r="A2" t="inlineStr"><is><t>本季度营收</t></is></c>
<c r="B2" t="inlineStr"><is><t>本季度营收</t></is></c>
<c r="C2" s="2"><v>123.45</v></c>
<c r="D2"><f>C2*2</f><v/></c>
<c r="E2" t="inlineStr"><is><t>合并单元格</t></is></c>
</row>
</sheetData>
<mergeCells count="1"><mergeCell ref="E2:F2"/></mergeCells>
</worksheet>
"""

SHEET2 = f"""<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="{NS}">
<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>合计</t></is></c></row></sheetData>
</worksheet>
"""

SHEET1_SHARED = f"""<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="{NS}">
<sheetData>
<row r="1">
<c r="A1" t="s"><v>0</v></c>
<c r="B1" t="s"><v>0</v></c>
<c r="C1" s="2" t="s"><v>1</v></c>
</row>
</sheetData>
</worksheet>
"""

SHARED_STRINGS = f"""<?xml version="1.0" encoding="UTF-8"?>
<sst xmlns="{NS}" count="3" uniqueCount="2">
<si><t>共享文本</t></si>
<si><t>另一段</t></si>
</sst>
"""


def write_zip(path: Path, entries: list[tuple[str, str]]) -> None:
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, text in entries:
            info = zipfile.ZipInfo(name, DATE)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o600 << 16
            archive.writestr(info, text.encode("utf-8"))


def build_inline() -> None:
    entries = [
        ("[Content_Types].xml", CONTENT_TYPES.replace("__SHARED__\n", "")),
        ("_rels/.rels", ROOT_RELS),
        ("xl/workbook.xml", WORKBOOK),
        ("xl/_rels/workbook.xml.rels", WORKBOOK_RELS),
        ("xl/styles.xml", STYLES),
        ("xl/worksheets/sheet1.xml", SHEET1_INLINE),
        ("xl/worksheets/sheet2.xml", SHEET2),
    ]
    write_zip(HERE / "inline-strings.xlsx", entries)


def build_shared() -> None:
    workbook = WORKBOOK.replace('<sheet name="汇总" sheetId="2" r:id="rId2"/>\n', "")
    workbook_rels = WORKBOOK_RELS.replace(
        f'<Relationship Id="rId2" Type="{NS_R}/worksheet" Target="worksheets/sheet2.xml"/>\n', ""
    )
    content_types = (
        CONTENT_TYPES.replace(
            '<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>\n',
            "",
        )
        .replace(
            "__SHARED__\n",
            '<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>\n',
        )
    )
    entries = [
        ("[Content_Types].xml", content_types),
        ("_rels/.rels", ROOT_RELS),
        ("xl/workbook.xml", workbook),
        ("xl/_rels/workbook.xml.rels", workbook_rels),
        ("xl/styles.xml", STYLES),
        ("xl/worksheets/sheet1.xml", SHEET1_SHARED),
        ("xl/sharedStrings.xml", SHARED_STRINGS),
    ]
    write_zip(HERE / "shared-strings.xlsx", entries)




DATA_TABLE_S1 = f"""<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="{NS}">
<dimension ref="A1:B5"/>
<sheetData>
<row r="1"><c r="A1" s="1" t="inlineStr"><is><t>季度报告</t></is></c></row>
<row r="2"><c r="A2" t="inlineStr"><is><t>本季度</t></is></c><c r="B2" t="inlineStr"><is><t>营收</t></is></c></row>
<row r="3"><c r="A3" t="inlineStr"><is><t>上季度</t></is></c><c r="B3" t="inlineStr"><is><t>营收</t></is></c></row>
<row r="4"><c r="A4" t="inlineStr"><is><t>合计</t></is></c><c r="B4" s="1"><v>200</v></c></row>
<row r="5"><c r="A5" t="inlineStr"><is><t>备注</t></is></c></row>
</sheetData>
</worksheet>
"""

DATA_TABLE_S2 = f"""<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="{NS}">
<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>合计</t></is></c></row></sheetData>
</worksheet>
"""


def build_data_table() -> None:
    """纯数据表：插入/删除行的夹具（无公式 / 合并 / 图表等特征）。"""
    content_types = f"""<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>
"""
    workbook_rels = f"""<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="{NS_REL}">
<Relationship Id="rId1" Type="{NS_R}/worksheet" Target="worksheets/sheet1.xml"/>
<Relationship Id="rId2" Type="{NS_R}/worksheet" Target="worksheets/sheet2.xml"/>
<Relationship Id="rId3" Type="{NS_R}/styles" Target="styles.xml"/>
</Relationships>
"""
    entries = [
        ("[Content_Types].xml", content_types),
        ("_rels/.rels", ROOT_RELS),
        ("xl/workbook.xml", WORKBOOK),
        ("xl/_rels/workbook.xml.rels", workbook_rels),
        ("xl/styles.xml", STYLES),
        ("xl/worksheets/sheet1.xml", DATA_TABLE_S1),
        ("xl/worksheets/sheet2.xml", DATA_TABLE_S2),
    ]
    write_zip(HERE / "data-table.xlsx", entries)


if __name__ == "__main__":
    build_inline()
    build_shared()
    build_data_table()
    print("ok: inline-strings.xlsx / shared-strings.xlsx")
