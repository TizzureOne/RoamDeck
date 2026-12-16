import os
from pathlib import Path
import struct
import tempfile
import unittest
from zipfile import ZipFile

from preview import Unavailable, preview


def sample_pdf():
    raw = bytearray(b'%PDF-1.4\n')
    offsets = []
    for index,part in enumerate((
        b'<< /Type /Catalog /Pages 2 0 R >>',
        b'<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>',
        b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 360 540] /Contents 5 0 R /Resources << >> >>',
        b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 540 360] /Contents 6 0 R /Resources << >> >>',
        b'<< /Length 29 >>\nstream\n0 0 1 rg 10 20 120 280 re f\nendstream',
        b'<< /Length 29 >>\nstream\n1 0 0 rg 20 10 180 260 re f\nendstream'), 1):
        offsets.append(len(raw))
        raw.extend(f'{index} 0 obj\n'.encode()+part+b'\nendobj\n')
    table = len(raw)
    raw.extend(b'xref\n0 7\n0000000000 65535 f \n')
    for offset in offsets:
        raw.extend(f'{offset:010d} 00000 n \n'.encode())
    raw.extend(f'trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n{table}\n%%EOF\n'.encode())
    return bytes(raw)


class DocumentTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.folder = Path(tmp.name)

    def archive(self,ext,parts):
        path = self.folder/('note.'+ext)
        with ZipFile(path,'w') as f:
            for name,content in parts.items():
                f.writestr(name,content)
        return path

    def test_text_formats_and_limits(self):
        note = self.folder/'笔记.md'
        note.write_text('# 记录\n<!-- test -->',encoding='utf-8-sig')
        self.assertEqual(preview(note),{'kind':'markdown','pages':1,'text':'# 记录\n<!-- test -->'})
        note.write_text('夜色\n'*20000,encoding='utf-8')
        self.assertEqual(preview(note)['pages'],2)
        self.assertEqual(preview(note)['text']+preview(note,2)['text'],note.read_text('utf-8'))
        with self.assertRaises(Unavailable):
            preview(note,3)
        note.write_bytes(b'\0binary')
        with self.assertRaises(Unavailable):
            preview(note)
        note.write_bytes(b' '* (2*1024*1024+1))
        with self.assertRaises(Unavailable):
            preview(note)
        with self.assertRaises(Unavailable):
            preview('https://example.invalid/sample.pdf')
        csv = self.folder/'示例.csv'
        csv.write_bytes('产品,说明\n手机,"A,B"\n'.encode('gb18030'))
        self.assertEqual(preview(csv)['rows'],[['产品','说明'],['手机','A,B']])

    def test_office_text_order_table_and_sheet_navigation(self):
        doc=self.archive('docx',{'word/document.xml':'''<document xmlns="w"><body>
            <p><pPr><pStyle val="Heading1"/></pPr><r><t>介绍</t></r></p>
            <p><r><t>你</t><t>好</t></r></p>
            <tbl><tr><tc><p><r><t>值</t></r></p></tc></tr></tbl></body></document>'''})
        self.assertEqual(preview(doc)['blocks'],[{'heading':'介绍'},{'text':'你好'},{'rows':[['值']]}])
        slides=self.archive('pptx',{
            'ppt/presentation.xml':'<presentation xmlns:r="r"><sldIdLst><sldId r:id="b"/><sldId r:id="a"/></sldIdLst></presentation>',
            'ppt/_rels/presentation.xml.rels':'<Relationships><R Id="a" Target="slides/slide1.xml"/><R Id="b" Target="slides/slide2.xml"/></Relationships>',
            'ppt/slides/slide1.xml':'<sld><p><t>末页</t></p></sld>',
            'ppt/slides/slide2.xml':'<sld><p><t>首页</t></p></sld>'})
        self.assertEqual(preview(slides),{'kind':'slide','pages':2,'text':'首页'})
        self.assertEqual(preview(slides,2)['text'],'末页')
        book=self.archive('xlsx',{
            'xl/workbook.xml':'<book xmlns:r="r"><sheet name="A" r:id="a"/><sheet name="B" r:id="b"/><sheet name="C" r:id="c" state="hidden"/></book>',
            'xl/_rels/workbook.xml.rels':'<rels><r Id="a" Target="/xl/worksheets/sheet1.xml"/><r Id="b" Target="worksheets/sheet2.xml"/><r Id="c" Target="worksheets/sheet3.xml"/></rels>',
            'xl/sharedStrings.xml':'<sst><si><t>尺寸</t></si></sst>',
            'xl/worksheets/sheet1.xml':'<ws><sheetData><row><c t="s" r="A1"><v>0</v></c><c r="C1"><v>5</v></c></row></sheetData></ws>',
            'xl/worksheets/sheet2.xml':'<ws><sheetData><row><c t="inlineStr"><is><t>周二</t></is></c></row></sheetData></ws>'})
        self.assertEqual(preview(book)['sheets'],['A','B'])
        self.assertEqual(preview(book)['rows'],[['尺寸','','5']])
        self.assertEqual(preview(book,sheet=2)['rows'],[['周二']])
        with self.assertRaises(Unavailable):
            preview(book,sheet=3)

    def test_rejects_broken_or_complex_office_parts(self):
        for body in ['<!DOCTYPE document><document/>','<broken>', ' '*6000001]:
            with self.assertRaises(Unavailable):
                preview(self.archive('docx',{'word/document.xml':body}))

    @unittest.skipUnless(os.name=='nt','Windows PDF renderer')
    def test_pdf_returns_only_the_requested_page(self):
        file = self.folder/'报告.pdf'
        file.write_bytes(sample_pdf())
        for page in (1,2):
            result = preview(file,page)
            self.assertEqual(result['pages'],2)
            width,height=struct.unpack('>II',result['image'][16:24])
            self.assertEqual(width < height, page == 1)
            self.assertLessEqual(width,1360)
            self.assertLessEqual(height,1920)
