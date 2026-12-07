import sys
from docx import Document
d = Document("/Volumes/KESU/VoiceAgent/docs/问答qa对接文档/端口开通表/业务系统端口开通表_模板.docx")
print("=== PARAGRAPHS ===")
for i, p in enumerate(d.paragraphs):
    if p.text.strip():
        print(i, repr(p.text))
print("=== TABLES ===", len(d.tables))
for ti, t in enumerate(d.tables):
    print("--- table", ti, "rows", len(t.rows), "cols", len(t.columns))
    for ri, row in enumerate(t.rows):
        cells = []
        for ci, c in enumerate(row.cells):
            cells.append(c.text.replace("\n", " / "))
        print(ri, cells)
