import zipfile, re
p = "/Volumes/KESU/VoiceAgent/docs/问答qa对接文档/端口开通表/业务系统端口开通表_模板.docx"
z = zipfile.ZipFile(p)
xml = z.read("word/document.xml").decode("utf-8")
print("len", len(xml), "w:tbl count", xml.count("<w:tbl>"))
i = xml.find("服务器安全组")
print("idx", i)
print(xml[max(0,i-1500):i+600].replace("><", ">\n<")[:4000])
