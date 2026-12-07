#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Build the handover DOCX for the Shantou dispatch-center UDP points."""

from pathlib import Path

from docx import Document
from docx.enum.table import WD_ALIGN_VERTICAL, WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH, WD_TAB_ALIGNMENT
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Cm, Pt, RGBColor

ROOT = Path("/Volumes/KESU/VoiceAgent")
OUT = ROOT / "docs" / "现场交付" / "陕投展厅数字人-调度中心UDP点位交付说明.docx"

FONT = "PingFang SC"
MONO = "Consolas"
TEAL = "0F766E"
TEAL_DARK = "115E59"
TEAL_LIGHT = "E8F4F1"
DARK = "1F2937"
GREY = "6B7280"
LIGHT_GREY = "F3F4F6"
MID_GREY = "D1D5DB"
AMBER = "B45309"
AMBER_LIGHT = "FFFBEB"
WHITE = "FFFFFF"

KEY = "f979798228c00b3478e21a34a0c68df1"
ASCII = {
    71: f"71 {KEY}",
    72: f"72 {KEY}",
    89: f"89 {KEY}",
    90: f"90 {KEY}",
}
HEX = {
    71: "3731206639373937393832323863303062333437386532316133346130633638646631",
    72: "3732206639373937393832323863303062333437386532316133346130633638646631",
    89: "3839206639373937393832323863303062333437386532316133346130633638646631",
    90: "3930206639373937393832323863303062333437386532316133346130633638646631",
}
POINT_ROWS = [
    ("71", "唤醒", "数字人立即应答，进入聆听状态"),
    ("72", "打断", "聆听中结束提问；播报或思考中停止当前回答"),
    ("89", "开启字幕", "显示对话字幕，语音不中断"),
    ("90", "关闭字幕", "隐藏对话字幕，语音不中断"),
]


def rgb(value: str) -> RGBColor:
    return RGBColor.from_string(value)


def set_run_font(run, name=FONT, size=10.2, bold=False, color=DARK, italic=False):
    run.font.name = name
    run.font.size = Pt(size)
    run.font.bold = bold
    run.font.italic = italic
    run.font.color.rgb = rgb(color)
    rpr = run._element.get_or_add_rPr()
    rfonts = rpr.find(qn("w:rFonts"))
    if rfonts is None:
        rfonts = OxmlElement("w:rFonts")
        rpr.append(rfonts)
    for attr in ("w:ascii", "w:hAnsi", "w:eastAsia", "w:cs"):
        rfonts.set(qn(attr), name)


def set_para_bottom_border(paragraph, color=MID_GREY, size=6, space=1):
    ppr = paragraph._p.get_or_add_pPr()
    pbdr = ppr.find(qn("w:pBdr"))
    if pbdr is None:
        pbdr = OxmlElement("w:pBdr")
        ppr.append(pbdr)
    bottom = OxmlElement("w:bottom")
    bottom.set(qn("w:val"), "single")
    bottom.set(qn("w:sz"), str(size))
    bottom.set(qn("w:space"), str(space))
    bottom.set(qn("w:color"), color)
    pbdr.append(bottom)


def set_para_outline(paragraph, level=0):
    ppr = paragraph._p.get_or_add_pPr()
    outline = OxmlElement("w:outlineLvl")
    outline.set(qn("w:val"), str(level))
    ppr.append(outline)


def set_cell_shading(cell, color: str):
    tcpr = cell._tc.get_or_add_tcPr()
    shd = tcpr.find(qn("w:shd"))
    if shd is None:
        shd = OxmlElement("w:shd")
        tcpr.append(shd)
    shd.set(qn("w:val"), "clear")
    shd.set(qn("w:color"), "auto")
    shd.set(qn("w:fill"), color)


def set_table_width(table, width):
    tblpr = table._tbl.tblPr
    tblw = tblpr.find(qn("w:tblW"))
    if tblw is None:
        tblw = OxmlElement("w:tblW")
        tblpr.append(tblw)
    tblw.set(qn("w:type"), "dxa")
    tblw.set(qn("w:w"), str(int(width / 635)))


def set_table_borders(table, color=None, size=4):
    tblpr = table._tbl.tblPr
    old = tblpr.find(qn("w:tblBorders"))
    if old is not None:
        tblpr.remove(old)
    borders = OxmlElement("w:tblBorders")
    for edge in ("top", "left", "bottom", "right", "insideH", "insideV"):
        el = OxmlElement(f"w:{edge}")
        if color is None:
            el.set(qn("w:val"), "nil")
        else:
            el.set(qn("w:val"), "single")
            el.set(qn("w:sz"), str(size))
            el.set(qn("w:space"), "0")
            el.set(qn("w:color"), color)
        borders.append(el)
    tblpr.append(borders)


def set_cell_border(cell, edge="left", color=TEAL, size=24):
    tcpr = cell._tc.get_or_add_tcPr()
    tcborders = tcpr.find(qn("w:tcBorders"))
    if tcborders is None:
        tcborders = OxmlElement("w:tcBorders")
        tcpr.append(tcborders)
    el = OxmlElement(f"w:{edge}")
    el.set(qn("w:val"), "single")
    el.set(qn("w:sz"), str(size))
    el.set(qn("w:space"), "0")
    el.set(qn("w:color"), color)
    tcborders.append(el)


def set_table_cell_margins(table, top=40, bottom=40, left=100, right=100):
    tblpr = table._tbl.tblPr
    old = tblpr.find(qn("w:tblCellMar"))
    if old is not None:
        tblpr.remove(old)
    mar = OxmlElement("w:tblCellMar")
    for edge, value in (("top", top), ("left", left), ("bottom", bottom), ("right", right)):
        el = OxmlElement(f"w:{edge}")
        el.set(qn("w:w"), str(value))
        el.set(qn("w:type"), "dxa")
        mar.append(el)
    tblpr.append(mar)


def set_table_fixed(table, widths):
    table.autofit = False
    total = sum(widths, Cm(0))
    set_table_width(table, total)
    tblpr = table._tbl.tblPr
    old = tblpr.find(qn("w:tblLayout"))
    if old is not None:
        tblpr.remove(old)
    layout = OxmlElement("w:tblLayout")
    layout.set(qn("w:type"), "fixed")
    tblpr.append(layout)
    for idx, width in enumerate(widths):
        table.columns[idx].width = width
        for cell in table.columns[idx].cells:
            cell.width = width


def set_row_height(row, height, rule="atLeast"):
    trpr = row._tr.get_or_add_trPr()
    old = trpr.find(qn("w:trHeight"))
    if old is not None:
        trpr.remove(old)
    tr_height = OxmlElement("w:trHeight")
    tr_height.set(qn("w:val"), str(int(height / 635)))
    tr_height.set(qn("w:hRule"), rule)
    trpr.append(tr_height)


def keep_row_together(row):
    trpr = row._tr.get_or_add_trPr()
    cant_split = OxmlElement("w:cantSplit")
    trpr.append(cant_split)


def repeat_header(row):
    trpr = row._tr.get_or_add_trPr()
    tbl_header = OxmlElement("w:tblHeader")
    tbl_header.set(qn("w:val"), "true")
    trpr.append(tbl_header)


def cell_text(cell, text, size=9.3, bold=False, color=DARK, font=FONT, align=None, line=1.15):
    cell.text = ""
    p = cell.paragraphs[0]
    p.paragraph_format.space_before = Pt(0)
    p.paragraph_format.space_after = Pt(0)
    p.paragraph_format.line_spacing = line
    if align is not None:
        p.alignment = align
    lines = str(text).split("\n")
    for idx, line_text in enumerate(lines):
        if idx:
            p.add_run().add_break()
        r = p.add_run(line_text)
        set_run_font(r, name=font, size=size, bold=bold, color=color)
    cell.vertical_alignment = WD_ALIGN_VERTICAL.CENTER


def add_spacer(pts=2):
    p = doc.add_paragraph()
    p.paragraph_format.space_before = Pt(0)
    p.paragraph_format.space_after = Pt(0)
    p.paragraph_format.line_spacing = Pt(1)
    p.paragraph_format.line_spacing_rule = 0
    r = p.add_run("")
    set_run_font(r, size=1, color=WHITE)


def add_section_heading(number: str, title: str):
    p = doc.add_paragraph()
    p.paragraph_format.space_before = Pt(12)
    p.paragraph_format.space_after = Pt(6)
    p.paragraph_format.keep_with_next = True
    p.paragraph_format.line_spacing = 1.0
    r1 = p.add_run(number)
    set_run_font(r1, name=MONO, size=10.5, bold=True, color=TEAL)
    r2 = p.add_run("  " + title)
    set_run_font(r2, size=13.5, bold=True, color=DARK)
    set_para_bottom_border(p, color="E5E7EB", size=4, space=3)
    set_para_outline(p, 1)
    return p


def add_rich_para(parts, size=10.2, space_before=0, space_after=4, line=1.35, align=None):
    p = doc.add_paragraph()
    p.paragraph_format.space_before = Pt(space_before)
    p.paragraph_format.space_after = Pt(space_after)
    p.paragraph_format.line_spacing = line
    p.alignment = WD_ALIGN_PARAGRAPH.JUSTIFY if align is None else align
    for part in parts:
        if isinstance(part, str):
            text, opts = part, {}
        else:
            text, opts = part
        r = p.add_run(text)
        set_run_font(
            r,
            name=opts.get("font", FONT),
            size=opts.get("size", size),
            bold=opts.get("bold", False),
            color=opts.get("color", DARK),
            italic=opts.get("italic", False),
        )
    return p


def add_bullet(parts, size=10.0):
    p = doc.add_paragraph()
    p.paragraph_format.left_indent = Cm(0.62)
    p.paragraph_format.first_line_indent = Cm(-0.62)
    p.paragraph_format.space_before = Pt(0)
    p.paragraph_format.space_after = Pt(3)
    p.paragraph_format.line_spacing = 1.35
    r = p.add_run("•  ")
    set_run_font(r, size=size, bold=True, color=TEAL)
    for part in parts:
        if isinstance(part, str):
            text, opts = part, {}
        else:
            text, opts = part
        r = p.add_run(text)
        set_run_font(r, name=opts.get("font", FONT), size=opts.get("size", size), bold=opts.get("bold", False), color=opts.get("color", DARK), italic=opts.get("italic", False))
    return p


def add_header_table(headers, rows, widths, header_fill=TEAL, body_size=9.2, header_size=9.2, row_height=Cm(0.78), code_cols=None):
    table = doc.add_table(rows=1 + len(rows), cols=len(headers))
    table.alignment = WD_TABLE_ALIGNMENT.CENTER
    table.style = "Table Grid"
    set_table_fixed(table, widths)
    set_table_borders(table, color=MID_GREY, size=4)
    set_table_cell_margins(table, top=45, bottom=45, left=105, right=105)
    repeat_header(table.rows[0])
    set_row_height(table.rows[0], Cm(0.82))
    for idx, header in enumerate(headers):
        cell = table.rows[0].cells[idx]
        set_cell_shading(cell, header_fill)
        cell_text(cell, header, size=header_size, bold=True, color=WHITE)
    code_cols = set(code_cols or [])
    for r_idx, row_items in enumerate(rows, start=1):
        row = table.rows[r_idx]
        keep_row_together(row)
        set_row_height(row, row_height)
        for c_idx, value in enumerate(row_items):
            cell = row.cells[c_idx]
            if r_idx % 2 == 0:
                set_cell_shading(cell, "FAFAFA")
            if c_idx in code_cols:
                cell_text(cell, value, size=8.3, font=MONO, color=TEAL_DARK, line=1.05)
            else:
                cell_text(cell, value, size=body_size if c_idx else 12.5, bold=(c_idx == 0), color=TEAL_DARK if c_idx == 0 else DARK, align=WD_ALIGN_PARAGRAPH.CENTER if c_idx == 0 else None)
    return table


def add_key_value_table(rows, label_width=Cm(4.2), value_width=Cm(12.4)):
    table = doc.add_table(rows=len(rows), cols=2)
    table.alignment = WD_TABLE_ALIGNMENT.CENTER
    table.style = "Table Grid"
    set_table_fixed(table, [label_width, value_width])
    set_table_borders(table, color=MID_GREY, size=4)
    set_table_cell_margins(table, top=50, bottom=50, left=115, right=115)
    for idx, (label, value, opts) in enumerate(rows):
        row = table.rows[idx]
        keep_row_together(row)
        set_row_height(row, Cm(0.70))
        lcell, vcell = row.cells
        set_cell_shading(lcell, LIGHT_GREY)
        cell_text(lcell, label, size=9.1, bold=True, color=DARK)
        if opts.get("code"):
            cell_text(vcell, value, size=9.2, font=MONO, bold=opts.get("bold", False), color=TEAL_DARK)
        elif opts.get("strong"):
            cell_text(vcell, value, size=9.7, bold=True, color=DARK)
        else:
            cell_text(vcell, value, size=9.3, color=DARK)
    return table


def add_callout(lines, fill=TEAL_LIGHT, accent=TEAL, label="交付摘要", width=Cm(16.6)):
    add_spacer(2)
    table = doc.add_table(rows=1, cols=1)
    table.alignment = WD_TABLE_ALIGNMENT.CENTER
    table.autofit = False
    set_table_width(table, width)
    set_table_fixed(table, [width])
    set_table_borders(table, color=None)
    set_table_cell_margins(table, top=120, bottom=120, left=200, right=180)
    cell = table.cell(0, 0)
    set_cell_shading(cell, fill)
    set_cell_border(cell, "left", color=accent, size=28)
    cell.text = ""
    p = cell.paragraphs[0]
    p.paragraph_format.space_before = Pt(0)
    p.paragraph_format.space_after = Pt(4)
    p.paragraph_format.line_spacing = 1.0
    r = p.add_run(label)
    set_run_font(r, size=8.8, bold=True, color=accent)
    for label_text, value in lines:
        p = cell.add_paragraph()
        p.paragraph_format.space_before = Pt(0)
        p.paragraph_format.space_after = Pt(1)
        p.paragraph_format.line_spacing = 1.25
        p.paragraph_format.left_indent = Cm(3.15)
        p.paragraph_format.first_line_indent = Cm(-3.15)
        p.paragraph_format.tab_stops.add_tab_stop(Cm(3.15), WD_TAB_ALIGNMENT.LEFT)
        r = p.add_run(label_text)
        set_run_font(r, size=9.0, bold=True, color=GREY)
        r = p.add_run("\t" + value)
        set_run_font(r, size=9.2, bold=False, color=DARK)
    add_spacer(5)
    return table


def add_note(text, label="注意", fill=AMBER_LIGHT, accent=AMBER):
    add_spacer(2)
    table = doc.add_table(rows=1, cols=1)
    table.alignment = WD_TABLE_ALIGNMENT.CENTER
    table.autofit = False
    set_table_width(table, Cm(16.6))
    set_table_fixed(table, [Cm(16.6)])
    set_table_borders(table, color=None)
    set_table_cell_margins(table, top=95, bottom=95, left=180, right=160)
    cell = table.cell(0, 0)
    set_cell_shading(cell, fill)
    set_cell_border(cell, "left", color=accent, size=24)
    cell.text = ""
    p = cell.paragraphs[0]
    p.paragraph_format.space_before = Pt(0)
    p.paragraph_format.space_after = Pt(0)
    p.paragraph_format.line_spacing = 1.3
    r = p.add_run(label + "  ")
    set_run_font(r, size=9.0, bold=True, color=accent)
    r = p.add_run(text)
    set_run_font(r, size=9.1, color=DARK)
    add_spacer(5)
    return table


def add_code_box(label, code, width=Cm(16.6)):
    add_spacer(2)
    table = doc.add_table(rows=1, cols=1)
    table.alignment = WD_TABLE_ALIGNMENT.CENTER
    table.autofit = False
    set_table_width(table, width)
    set_table_fixed(table, [width])
    set_table_borders(table, color="E5E7EB", size=4)
    set_table_cell_margins(table, top=105, bottom=105, left=180, right=180)
    cell = table.cell(0, 0)
    set_cell_shading(cell, "FAFAFA")
    cell.text = ""
    p = cell.paragraphs[0]
    p.paragraph_format.space_before = Pt(0)
    p.paragraph_format.space_after = Pt(3)
    p.paragraph_format.line_spacing = 1.0
    r = p.add_run(label)
    set_run_font(r, size=8.3, bold=True, color=GREY)
    p2 = cell.add_paragraph()
    p2.paragraph_format.space_before = Pt(0)
    p2.paragraph_format.space_after = Pt(0)
    p2.paragraph_format.line_spacing = 1.15
    r = p2.add_run(code)
    set_run_font(r, name=MONO, size=8.1, color=DARK)
    add_spacer(5)
    return table


def add_numbered_step(number, text_parts):
    p = doc.add_paragraph()
    p.paragraph_format.left_indent = Cm(0.95)
    p.paragraph_format.first_line_indent = Cm(-0.95)
    p.paragraph_format.space_before = Pt(0)
    p.paragraph_format.space_after = Pt(4)
    p.paragraph_format.line_spacing = 1.35
    p.paragraph_format.tab_stops.add_tab_stop(Cm(0.95), WD_TAB_ALIGNMENT.LEFT)
    r = p.add_run(number)
    set_run_font(r, name=MONO, size=9.3, bold=True, color=TEAL)
    p.add_run("\t")
    for part in text_parts:
        if isinstance(part, str):
            text, opts = part, {}
        else:
            text, opts = part
        r = p.add_run(text)
        set_run_font(r, name=opts.get("font", FONT), size=opts.get("size", 10.0), bold=opts.get("bold", False), color=opts.get("color", DARK))
    return p


def add_field(paragraph, instr, size=8.0, color=GREY):
    run = paragraph.add_run()
    fld_begin = OxmlElement("w:fldChar")
    fld_begin.set(qn("w:fldCharType"), "begin")
    instr_text = OxmlElement("w:instrText")
    instr_text.set(qn("xml:space"), "preserve")
    instr_text.text = instr
    fld_sep = OxmlElement("w:fldChar")
    fld_sep.set(qn("w:fldCharType"), "separate")
    placeholder = OxmlElement("w:t")
    placeholder.text = "1"
    fld_end = OxmlElement("w:fldChar")
    fld_end.set(qn("w:fldCharType"), "end")
    run._r.append(fld_begin)
    run._r.append(instr_text)
    run._r.append(fld_sep)
    run._r.append(placeholder)
    run._r.append(fld_end)
    set_run_font(run, size=size, color=color)


def add_test_record(rows, label_width=Cm(3.4), value_width=Cm(13.2)):
    table = doc.add_table(rows=len(rows), cols=2)
    table.alignment = WD_TABLE_ALIGNMENT.CENTER
    table.style = "Table Grid"
    set_table_fixed(table, [label_width, value_width])
    set_table_borders(table, color=MID_GREY, size=4)
    set_table_cell_margins(table, top=50, bottom=50, left=115, right=115)
    for idx, (label, value) in enumerate(rows):
        row = table.rows[idx]
        keep_row_together(row)
        set_row_height(row, Cm(0.76))
        lcell, vcell = row.cells
        set_cell_shading(lcell, "F9FAFB")
        cell_text(lcell, label, size=9.0, bold=True, color=GREY)
        cell_text(vcell, value, size=9.2, color=DARK)
    return table


def add_signature_table():
    table = doc.add_table(rows=3, cols=2)
    table.alignment = WD_TABLE_ALIGNMENT.CENTER
    table.style = "Table Grid"
    set_table_fixed(table, [Cm(8.3), Cm(8.3)])
    set_table_borders(table, color=MID_GREY, size=4)
    set_table_cell_margins(table, top=90, bottom=90, left=150, right=150)
    for idx, label in enumerate(("交付方（签字 / 盖章）", "接收方（签字 / 盖章）")):
        cell = table.rows[0].cells[idx]
        set_cell_shading(cell, TEAL_LIGHT)
        cell_text(cell, label, size=9.0, bold=True, color=TEAL_DARK)
    set_row_height(table.rows[0], Cm(0.8))
    set_row_height(table.rows[1], Cm(2.3))
    set_row_height(table.rows[2], Cm(0.9))
    for idx in range(2):
        cell_text(table.rows[1].cells[idx], "", size=9.0)
        cell_text(table.rows[2].cells[idx], "日期：      年    月    日", size=8.9, color=GREY)
    for row in table.rows:
        keep_row_together(row)
    return table


doc = Document()

# Page and base styles
section = doc.sections[0]
section.page_width = Cm(21.0)
section.page_height = Cm(29.7)
section.top_margin = Cm(1.9)
section.bottom_margin = Cm(1.8)
section.left_margin = Cm(2.2)
section.right_margin = Cm(2.2)
section.header_distance = Cm(0.95)
section.footer_distance = Cm(0.95)

normal = doc.styles["Normal"]
normal.font.name = FONT
normal.font.size = Pt(10.2)
normal.font.color.rgb = rgb(DARK)
normal._element.get_or_add_rPr().rFonts.set(qn("w:eastAsia"), FONT)
normal.paragraph_format.space_after = Pt(4)
normal.paragraph_format.line_spacing = 1.35


# Core properties
doc.core_properties.title = "陕投展厅数字人调度中心控制对接说明"
doc.core_properties.subject = "调度中心数字人 UDP 动作与 HTTP 音频控制"
doc.core_properties.author = "展厅数字人项目组"
doc.core_properties.keywords = "UDP, HTTP, 中控, 数字人, 调度中心, 麦克风, 扩音, 音量"
doc.core_properties.comments = "现场交付文档，含控制码，请勿公开发布。"

# Header
header = section.header
hp = header.paragraphs[0]
hp.paragraph_format.space_before = Pt(0)
hp.paragraph_format.space_after = Pt(3)
hp.paragraph_format.line_spacing = 1.0
hp.paragraph_format.tab_stops.add_tab_stop(Cm(16.6), WD_TAB_ALIGNMENT.RIGHT)
r = hp.add_run("陕投展厅数字人  ·  调度中心控制对接说明")
set_run_font(r, size=8.3, color=GREY)
r = hp.add_run("\t\tV1.1")
set_run_font(r, size=8.3, bold=True, color=TEAL)
set_para_bottom_border(hp, color="E5E7EB", size=4, space=2)

# Footer
footer = section.footer
fp = footer.paragraphs[0]
fp.paragraph_format.space_before = Pt(3)
fp.paragraph_format.space_after = Pt(0)
fp.paragraph_format.line_spacing = 1.0
fp.paragraph_format.tab_stops.add_tab_stop(Cm(16.6), WD_TAB_ALIGNMENT.RIGHT)
r = fp.add_run("本文件含控制码，仅限现场实施与中控联调使用")
set_run_font(r, size=7.5, color=GREY)
fp.add_run("\t\t")
r = fp.add_run("第 ")
set_run_font(r, size=8.0, color=GREY)
add_field(fp, "PAGE")
r = fp.add_run(" 页 / 共 ")
set_run_font(r, size=8.0, color=GREY)
add_field(fp, "NUMPAGES")
r = fp.add_run(" 页")
set_run_font(r, size=8.0, color=GREY)

# Title block
p = doc.add_paragraph()
p.paragraph_format.space_before = Pt(8)
p.paragraph_format.space_after = Pt(5)
p.paragraph_format.line_spacing = 1.0
r = p.add_run("现场交付资料  /  HANDOVER")
set_run_font(r, size=8.4, bold=True, color=TEAL)

p = doc.add_paragraph()
p.paragraph_format.space_before = Pt(0)
p.paragraph_format.space_after = Pt(0)
p.paragraph_format.line_spacing = 1.05
r = p.add_run("调度中心数字人")
set_run_font(r, size=23.5, bold=True, color=DARK)
set_para_outline(p, 0)

p = doc.add_paragraph()
p.paragraph_format.space_before = Pt(0)
p.paragraph_format.space_after = Pt(6)
p.paragraph_format.line_spacing = 1.05
r = p.add_run("控制对接说明")
set_run_font(r, size=23.5, bold=True, color=DARK)
set_para_outline(p, 0)

p = doc.add_paragraph()
p.paragraph_format.space_before = Pt(0)
p.paragraph_format.space_after = Pt(8)
p.paragraph_format.line_spacing = 1.0
r = p.add_run("UDP 动作 + HTTP 音频  ·  中控系统联调专用")
set_run_font(r, size=10.5, color=GREY)
r = p.add_run("    V1.1  |  2026-12-02")
set_run_font(r, size=9.0, color=GREY)

p = doc.add_paragraph()
p.paragraph_format.space_before = Pt(0)
p.paragraph_format.space_after = Pt(2)
p.paragraph_format.line_spacing = Pt(2)
set_para_bottom_border(p, color=TEAL, size=18, space=1)
r = p.add_run("")
set_run_font(r, size=1, color=WHITE)

add_callout([
    ("控制对象", "调度中心数字人（193.168.1.99）"),
    ("UDP 动作", "192.168.112.23:8765/UDP"),
    ("HTTP 音频", "http://192.168.112.23:30002"),
], label="对接摘要")

# 01
add_section_heading("01", "连接参数")
add_key_value_table([
    ("控制码", KEY, {"code": True, "bold": True}),
    ("UDP 地址", "192.168.112.23:8765", {"strong": True}),
    ("HTTP 地址", "http://192.168.112.23:30002", {"strong": True}),
    ("调度中心点位", "71  ·  工作站 193.168.1.99", {}),
])

# 02
add_section_heading("02", "UDP 动作（4 个）")
add_rich_para([
    "发送到 ",
    ("192.168.112.23:8765/UDP", {"font": MONO, "size": 9.2, "bold": True, "color": TEAL_DARK}),
    "；ASCII 报文，整包 35 字节，末尾不要加换行。",
], size=9.5, space_after=4)
add_header_table(
    ["点号", "功能", "效果", "ASCII 报文"],
    [
        ("71", "唤醒", "数字人立即应答，进入聆听状态", f"71 {KEY}"),
        ("72", "打断", "聆听中结束提问；播报/思考中停止回答", f"72 {KEY}"),
        ("89", "开启字幕", "显示对话字幕，语音不中断", f"89 {KEY}"),
        ("90", "关闭字幕", "隐藏对话字幕，语音不中断", f"90 {KEY}"),
    ],
    [Cm(1.25), Cm(2.15), Cm(4.9), Cm(8.3)],
    code_cols=[3],
    row_height=Cm(1.0),
)
add_note("72 在数字人空闲时返回 dispatched:false，表示当前没有可打断内容，属正常。", label="说明", fill=LIGHT_GREY, accent=GREY)

# 03
p = add_section_heading("03", "HTTP 音频（麦克风 / 扩音 / 音量）")
p.paragraph_format.page_break_before = True
add_rich_para([
    "POST JSON，",
    ("Content-Type: application/json", {"font": MONO, "size": 8.6, "color": TEAL_DARK}),
    "；控制码放在 body 的 ",
    ("key", {"font": MONO, "size": 8.8, "color": TEAL_DARK}),
    " 字段。请求发到 ",
    ("http://192.168.112.23:30002", {"font": MONO, "size": 9.0, "bold": True, "color": TEAL_DARK}),
    "。",
], size=9.2, space_after=3)


def body(extra=""):
    return '{"point":71,"key":"KEY"' + extra + "}"


def add_http_table(headers, rows, widths):
    table = doc.add_table(rows=1 + len(rows), cols=len(headers))
    table.alignment = WD_TABLE_ALIGNMENT.CENTER
    table.style = "Table Grid"
    set_table_fixed(table, widths)
    set_table_borders(table, color=MID_GREY, size=4)
    set_table_cell_margins(table, top=42, bottom=42, left=100, right=100)
    repeat_header(table.rows[0])
    set_row_height(table.rows[0], Cm(0.80))
    for idx, header_text in enumerate(headers):
        cell = table.rows[0].cells[idx]
        set_cell_shading(cell, TEAL)
        cell_text(cell, header_text, size=8.8, bold=True, color=WHITE)
    for r_idx, row_items in enumerate(rows, start=1):
        row = table.rows[r_idx]
        keep_row_together(row)
        set_row_height(row, Cm(0.78))
        for c_idx, value in enumerate(row_items):
            cell = row.cells[c_idx]
            if r_idx % 2 == 0:
                set_cell_shading(cell, "FAFAFA")
            if c_idx == 0:
                cell_text(cell, value, size=9.0, bold=True, color=TEAL_DARK)
            else:
                cell_text(cell, value, size=8.0, font=MONO, color=DARK, line=1.0)
    return table


add_http_table(
    ["操作", "接口（POST）", "请求体"],
    [
        ("开麦", "/api/avatar-control/microphone", body(',"enabled":true')),
        ("关麦", "/api/avatar-control/microphone", body(',"enabled":false')),
        ("查询麦克风", "/api/avatar-control/microphone", body()),
        ("开扩音", "/api/avatar-control/speaker", body(',"enabled":true')),
        ("关扩音", "/api/avatar-control/speaker", body(',"enabled":false')),
        ("查询扩音", "/api/avatar-control/speaker", body()),
        ("音量 -5", "/api/avatar-control/volume", body(',"delta":-5')),
        ("音量 +5", "/api/avatar-control/volume", body(',"delta":5')),
    ],
    [Cm(2.0), Cm(5.6), Cm(9.0)],
)
add_note(
    "表中 KEY 替换为第 01 节控制码，point 固定 71。开麦/关麦只切换采集，不影响语音会话；开扩音/关扩音只切换静音，不改变音量；音量 ±5 不改变静音状态，音量为 0 时先调高音量。",
    label="说明", fill=LIGHT_GREY, accent=GREY,
)
add_rich_para([
    "成功返回 200；麦克风状态 ",
    ("enabled / muted", {"font": MONO, "size": 8.6, "color": TEAL_DARK}),
    "，扩音状态 ",
    ("enabled / muted / zero", {"font": MONO, "size": 8.6, "color": TEAL_DARK}),
    "，音量 0–100。403 控制码错，400 参数错，502 音频服务未响应。",
], size=8.7, space_after=2)
add_code_box("返回示例 · 扩音", '{"ok":true,"point":71,"ip":"193.168.1.99","speaker":"enabled","volume":35}')

# 04
add_section_heading("04", "联调步骤")
add_numbered_step("01", ["打开调度中心数字人页面，确认语音在线。"])
add_numbered_step("02", ["发 UDP 71 唤醒；发 72 打断；发 89 / 90 开关字幕。"])
add_numbered_step("03", ["HTTP 查询麦克风、扩音状态；执行开麦/关麦、开扩音/关扩音、音量 +/-，确认返回状态变化。"])
add_numbered_step("04", ["记录结果；异常按第 05 节排查。"])

# 05
p = add_section_heading("05", "常见问题")
p.paragraph_format.page_break_before = True


def add_text_table(headers, rows, widths):
    table = doc.add_table(rows=1 + len(rows), cols=len(headers))
    table.alignment = WD_TABLE_ALIGNMENT.CENTER
    table.style = "Table Grid"
    set_table_fixed(table, widths)
    set_table_borders(table, color=MID_GREY, size=4)
    set_table_cell_margins(table, top=42, bottom=42, left=100, right=100)
    repeat_header(table.rows[0])
    set_row_height(table.rows[0], Cm(0.78))
    for idx, header_text in enumerate(headers):
        cell = table.rows[0].cells[idx]
        set_cell_shading(cell, TEAL)
        cell_text(cell, header_text, size=8.8, bold=True, color=WHITE)
    for r_idx, row_items in enumerate(rows, start=1):
        row = table.rows[r_idx]
        keep_row_together(row)
        set_row_height(row, Cm(0.76))
        for c_idx, value in enumerate(row_items):
            cell = row.cells[c_idx]
            if r_idx % 2 == 0:
                set_cell_shading(cell, "FAFAFA")
            cell_text(cell, value, size=8.7, bold=(c_idx == 0), color=TEAL_DARK if c_idx == 0 else DARK)
    return table


add_text_table(
    ["现象", "原因", "处理"],
    [
        ("UDP 无回包", "地址、端口、控制码、空格或换行不对", "逐项核对 192.168.112.23:8765"),
        ("screen_offline", "页面未打开或语音未连接", "打开页面并确认在线"),
        ("403 控制码不正确", "key 不匹配", "核对 32 位控制码"),
        ("502 音频服务未响应", "工作站音频服务未启动或网络不通", "检查 193.168.1.99:8765"),
        ("开扩音仍无声", "音量为 0", "先按音量 + 调高"),
        ("72 返回 dispatched:false", "当前空闲，无可打断内容", "正常；先发 71"),
    ],
    [Cm(4.2), Cm(6.4), Cm(6.0)],
)

# 06
add_section_heading("06", "验收")
add_rich_para(["现场按第 04 节逐项确认后签字。"], size=9.2, space_after=4)
add_signature_table()

OUT = ROOT / "docs" / "现场交付" / "陕投展厅数字人-调度中心控制对接说明-简版.docx"

doc.save(OUT)
print(OUT)
print(f"bytes={OUT.stat().st_size}")
