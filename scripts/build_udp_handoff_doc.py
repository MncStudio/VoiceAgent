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
doc.core_properties.title = "陕投展厅数字人调度中心 UDP 点位交付说明"
doc.core_properties.subject = "调度中心数字人 71 / 72 / 89 / 90 四个 UDP 控制点位交付"
doc.core_properties.author = "展厅数字人项目组"
doc.core_properties.keywords = "UDP, 中控, 数字人, 调度中心, 71, 72, 89, 90"
doc.core_properties.comments = "现场交付文档，含控制码，请勿公开发布。"

# Header
header = section.header
hp = header.paragraphs[0]
hp.paragraph_format.space_before = Pt(0)
hp.paragraph_format.space_after = Pt(3)
hp.paragraph_format.line_spacing = 1.0
hp.paragraph_format.tab_stops.add_tab_stop(Cm(16.6), WD_TAB_ALIGNMENT.RIGHT)
r = hp.add_run("陕投展厅数字人  ·  调度中心 UDP 点位交付说明")
set_run_font(r, size=8.3, color=GREY)
r = hp.add_run("\t\tV1.0")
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
set_run_font(r, size=24.5, bold=True, color=DARK)
set_para_outline(p, 0)

p = doc.add_paragraph()
p.paragraph_format.space_before = Pt(0)
p.paragraph_format.space_after = Pt(6)
p.paragraph_format.line_spacing = 1.05
r = p.add_run("UDP 点位交付说明")
set_run_font(r, size=24.5, bold=True, color=DARK)

p = doc.add_paragraph()
p.paragraph_format.space_before = Pt(0)
p.paragraph_format.space_after = Pt(8)
p.paragraph_format.line_spacing = 1.0
r = p.add_run("4 个控制点位  ·  中控系统联调专用")
set_run_font(r, size=10.8, color=GREY)
r = p.add_run("    V1.0  |  2026-12-02")
set_run_font(r, size=9.0, color=GREY)

p = doc.add_paragraph()
p.paragraph_format.space_before = Pt(0)
p.paragraph_format.space_after = Pt(2)
p.paragraph_format.line_spacing = Pt(2)
set_para_bottom_border(p, color=TEAL, size=18, space=1)
r = p.add_run("")
set_run_font(r, size=1, color=WHITE)

add_callout([
    ("交付对象", "调度中心数字人（工作站 193.168.1.99）"),
    ("接收服务", "192.168.112.23  ·  8765 / UDP"),
    ("交付内容", "控制点位 71 / 72 / 89 / 90"),
])

# 01
add_section_heading("01", "交付说明")
add_rich_para([
    "本文档用于向中控系统实施方交付调度中心数字人的 4 个 UDP 控制点位。发送端按第 3 节的 ASCII 报文直接向展厅中控服务发送 UDP 数据即可，无需额外握手；如工具只接受十六进制，可按第 4 节转换。",
])
add_rich_para([
    ("发送目标统一为 ", {}),
    ("192.168.112.23:8765/UDP", {"font": MONO, "size": 9.5, "bold": True, "color": TEAL_DARK}),
    ("。", {}),
    ("193.168.1.99", {"font": MONO, "size": 9.5, "bold": True, "color": TEAL_DARK}),
    (" 是调度中心数字人工作站 IP，不是 UDP 收包地址；服务端根据该 IP 将点位路由到调度中心上的在线数字人会话。", {}),
])
add_rich_para([
    "四个点位只控制数字人动作，不包含调度中心音频点 65–70；音频点由音频服务单独处理。",
], space_after=2)

# 02
add_section_heading("02", "通信参数")
add_key_value_table([
    ("传输协议", "UDP", {}),
    ("目标地址", "192.168.112.23", {"strong": True}),
    ("目标端口", "8765", {"strong": True}),
    ("报文编码", "ASCII；控制码为 32 位小写十六进制", {}),
    ("报文格式", "两位点号 + 1 个英文空格 + 32 位控制码", {}),
    ("控制码", KEY, {"code": True, "bold": True}),
    ("报文长度", "35 字节（2 位点号 + 1 位空格 + 32 位控制码）", {}),
    ("结束符", "无；不要附加回车、换行或 \\0", {}),
])
# 说明文字已并入通信参数表，避免表格与注释跨页。

# 03
add_section_heading("03", "点位与 ASCII 报文")
add_header_table(
    ["点号", "功能", "触发效果", "ASCII 报文"],
    [
        ("71", "唤醒", POINT_ROWS[0][2], ASCII[71]),
        ("72", "打断", POINT_ROWS[1][2], ASCII[72]),
        ("89", "开启字幕", POINT_ROWS[2][2], ASCII[89]),
        ("90", "关闭字幕", POINT_ROWS[3][2], ASCII[90]),
    ],
    [Cm(1.75), Cm(2.4), Cm(5.05), Cm(7.4)],
    code_cols=[3],
    row_height=Cm(1.02),
)
add_note("72 在数字人空闲时可能返回 dispatched:false，表示当前没有可打断的内容，不是通信故障。", label="说明", fill=LIGHT_GREY, accent=GREY)

# 04
add_section_heading("04", "HEX 表示（可选）")
add_header_table(
    ["点号", "功能", "HEX 表示（70 个字符，对应 35 字节）"],
    [
        ("71", "唤醒", HEX[71]),
        ("72", "打断", HEX[72]),
        ("89", "开启字幕", HEX[89]),
        ("90", "关闭字幕", HEX[90]),
    ],
    [Cm(1.55), Cm(2.35), Cm(12.7)],
    code_cols=[2],
    row_height=Cm(0.9),
)
add_note("服务端只解析第 3 节的 ASCII 报文。上表只是同一报文的十六进制写法，供只支持十六进制输入的中控工具转换使用；不要把 70 个字符直接当字符串发送，否则服务端会按格式错误丢弃且不回复。")

# 05
doc.add_page_break()
add_section_heading("05", "现场联调步骤")
add_numbered_step("01", ["打开调度中心电脑上的数字人页面，确认页面已连接语音、状态在线。"])
add_numbered_step("02", ["确认控制设备能访问 ", ("192.168.112.23", {"font": MONO, "size": 9.5, "bold": True, "color": TEAL_DARK}), "，且 UDP 8765 未被防火墙拦截。"])
add_numbered_step("03", ["发送 ", ("71", {"font": MONO, "size": 9.8, "bold": True, "color": TEAL_DARK}), "，确认数字人应答并进入聆听状态。"])
add_numbered_step("04", ["发送 ", ("89", {"font": MONO, "size": 9.8, "bold": True, "color": TEAL_DARK}), " 确认字幕出现；发送 ", ("90", {"font": MONO, "size": 9.8, "bold": True, "color": TEAL_DARK}), " 确认字幕关闭。"])
add_numbered_step("05", ["在数字人播报或思考时发送 ", ("72", {"font": MONO, "size": 9.8, "bold": True, "color": TEAL_DARK}), "，确认当前回答停止。"])
add_numbered_step("06", ["记录每条报文的发送结果；如发送端支持收包，同时记录返回 JSON。"])
add_code_box("发送示例（Linux / macOS，仅用于连通性验证）", f"printf '{ASCII[71]}' | nc -u -w1 192.168.112.23 8765")

# 06
add_section_heading("06", "返回结果与排障")
add_header_table(
    ["返回 / 现象", "含义", "处理建议"],
    [
        ('"dispatched": true', "指令已下发到在线数字人会话", "正常，继续下一条"),
        ('"dispatched": false', "点 72 当前空闲，没有可打断内容", "正常；先发 71 唤醒后再试"),
        ("screen_offline", "调度中心页面未打开，或语音未连接", "打开页面并确认语音在线后重发"),
        ("multiple_sessions", "同一 IP 存在多个数字人会话", "只保留一个调度中心页面，关闭多余页面"),
        ("unknown_point", "点号不在服务端映射表", "仅使用 71 / 72 / 89 / 90"),
        ("bad_key / missing_key", "仅写入服务端日志，不向发送端回包", "核对控制码是否完整、是否为 32 位小写"),
        ("literal_hex", "把 70 位 HEX 字符串直接当报文发送", "改为发送 35 字节 ASCII；HEX 需先转换为字节"),
        ("无任何回包", "地址/端口错误、控制码错误、格式错误或网络不通", "核对目标、空格、控制码及换行"),
    ],
    [Cm(4.5), Cm(6.2), Cm(5.9)],
    body_size=8.9,
    row_height=Cm(0.82),
    code_cols=[0],
)
add_note("如果发送端把目标写成 193.168.1.99，将不会到达中控服务。请始终发送到 192.168.112.23:8765。")

# 07
doc.add_page_break()
add_section_heading("07", "验收记录")
add_test_record([
    ("测试日期", "2026-12-01"),
    ("测试点位", "71 / 72 / 89 / 90"),
    ("测试结果", "4 个点位均成功下发（dispatched: true）"),
    ("测试方式", "通过展厅中控服务接口实测"),
    ("测试结论", "调度中心 4 个 UDP 点位可用，具备交付条件"),
    ("测试人", "________________________"),
])

# 08
add_section_heading("08", "交付确认")
add_rich_para(["以下由交付方与接收方现场确认并签字。"], size=9.4, space_after=6)
add_signature_table()

p = doc.add_paragraph()
p.paragraph_format.space_before = Pt(12)
p.paragraph_format.space_after = Pt(0)
p.alignment = WD_ALIGN_PARAGRAPH.CENTER
r = p.add_run("本文件包含控制码，仅限现场实施与中控联调使用，请勿公开发布。")
set_run_font(r, size=7.8, color=GREY)

OUT.parent.mkdir(parents=True, exist_ok=True)
doc.save(OUT)
print(OUT)
print(f"bytes={OUT.stat().st_size}")
