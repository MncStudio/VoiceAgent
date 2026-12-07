# -*- coding: utf-8 -*-
from docx import Document
from docx.oxml.ns import qn
from docx.oxml import OxmlElement

SRC = "/Volumes/KESU/VoiceAgent/docs/问答qa对接文档/端口开通表/业务系统端口开通表_模板.docx"
DST = "/Volumes/KESU/VoiceAgent/docs/问答qa对接文档/端口开通表/业务系统端口开通表-智能问答助手.docx"

doc = Document(SRC)

def set_cell(cell, text, bold=False):
    for p in cell.paragraphs[1:]:
        p._element.getparent().remove(p._element)
    p = cell.paragraphs[0]
    for r in list(p.runs):
        r._element.getparent().remove(r._element)
    run = p.add_run(text)
    run.font.name = "宋体"
    run._element.get_or_add_rPr().get_or_add_rFonts().set(qn("w:eastAsia"), "宋体")
    if bold:
        run.bold = True


def tidy(cell):
    """Zero out spacing on empty paragraphs so nested tables sit flush."""
    from docx.oxml import OxmlElement
    for p in cell.paragraphs:
        if p.text.strip():
            continue
        pPr = p._p.get_or_add_pPr()
        for tag in ("w:spacing", "w:ind"):
            el = pPr.find(qn(tag))
            if el is not None:
                pPr.remove(el)
        sp = OxmlElement("w:spacing")
        sp.set(qn("w:before"), "0"); sp.set(qn("w:after"), "0")
        sp.set(qn("w:line"), "240"); sp.set(qn("w:lineRule"), "auto")
        pPr.append(sp)
        rPr = OxmlElement("w:rPr")
        sz = OxmlElement("w:sz"); sz.set(qn("w:val"), "2")
        rPr.append(sz)
        pPr.append(rPr)

def cell_margins(table, tw=80):
    from docx.oxml import OxmlElement
    tblPr = table._tbl.tblPr
    mar = tblPr.find(qn("w:tblCellMar"))
    if mar is None:
        mar = OxmlElement("w:tblCellMar"); tblPr.append(mar)
    for side in ("left", "right"):
        el = mar.find(qn("w:" + side))
        if el is None:
            el = OxmlElement("w:" + side); mar.append(el)
        el.set(qn("w:w"), str(tw)); el.set(qn("w:type"), "dxa")

def set_tw(table, twips):
    tblPr = table._tbl.tblPr
    tw = tblPr.find(qn("w:tblW"))
    if tw is None:
        tw = OxmlElement("w:tblW"); tblPr.append(tw)
    tw.set(qn("w:w"), str(sum(twips)))
    tw.set(qn("w:type"), "dxa")
    lay = tblPr.find(qn("w:tblLayout"))
    if lay is None:
        lay = OxmlElement("w:tblLayout"); tblPr.append(lay)
    lay.set(qn("w:type"), "fixed")
    grid = table._tbl.find(qn("w:tblGrid"))
    for gc, w in zip(grid.findall(qn("w:gridCol")), twips):
        gc.set(qn("w:w"), str(w))
    for row in table.rows:
        for ci, cell in enumerate(row.cells):
            if ci < len(twips):
                tcPr = cell._tc.get_or_add_tcPr()
                tcw = tcPr.find(qn("w:tcW"))
                if tcw is None:
                    tcw = OxmlElement("w:tcW"); tcPr.append(tcw)
                tcw.set(qn("w:w"), str(twips[ci]))
                tcw.set(qn("w:type"), "dxa")

t = doc.tables[0]
set_cell(t.rows[0].cells[1], "□陕投云平台")
set_cell(t.rows[0].cells[2], "■集团本地平台")
set_cell(t.rows[1].cells[1], "i尚陕投统一门户")
set_cell(t.rows[1].cells[3], "智能问答助手接口对接")

inner = t.rows[2].cells[1]
sec = inner.tables[0]
cell_margins(sec)
set_tw(sec, [1200, 700, 800, 2672, 1700])
tidy(inner)
rows_data = [
    ["172.16.3.86", "80", "http", "员工打开问答页 /ai-qa/", "172.16.0.0/16"],
    ["172.16.3.86", "80", "http", "门户心跳检测 /api/health", "172.16.0.0/16"],
]
for i, data in enumerate(rows_data, start=1):
    for ci, val in enumerate(data):
        set_cell(sec.rows[i].cells[ci], val)

eip = inner.tables[1]
set_tw(eip, [3536, 3536])
set_cell(eip.rows[1].cells[0], "172.16.3.86")
set_cell(eip.rows[1].cells[1], "否")

doc.save(DST)
print("saved ok")