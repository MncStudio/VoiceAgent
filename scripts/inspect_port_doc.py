from docx import Document
d = Document("/Volumes/KESU/VoiceAgent/docs/问答qa对接文档/端口开通表/业务系统端口开通表_模板.docx")
t = d.tables[0]
NS = '{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'
def info(name, cell):
    for p in cell.paragraphs:
        print(name, "para_align=", p.alignment, "style=", p.style.name)
        for r in p.runs:
            ea = None
            if r._element.rPr is not None and r._element.rPr.rFonts is not None:
                ea = r._element.rPr.rFonts.get(NS + 'eastAsia')
            print("   run:", repr(r.text), "font=", r.font.name, "size=", r.font.size, "bold=", r.bold, "eastAsia=", ea)
info("r0c1", t.rows[0].cells[1])
info("r1c1", t.rows[1].cells[1])
inner = t.rows[2].cells[0]
print("nested tables:", len(inner.tables))
nt = inner.tables[0]
print("nt rows", len(nt.rows), "cols", len(nt.columns))
info("nt hdr0", nt.rows[0].cells[0])
info("nt body", nt.rows[1].cells[0])
nt2 = inner.tables[1]
print("nt2 rows", len(nt2.rows), "cols", len(nt2.columns))
