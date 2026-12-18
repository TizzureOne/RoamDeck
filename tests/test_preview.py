import base64
import os
from pathlib import Path
import struct
import tempfile
import unittest
from zipfile import ZipFile

from preview import RestrictedDocument, Unavailable, preview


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
        # Linked previews reject hidden ancestors such as Windows AppData.
        tmp = tempfile.TemporaryDirectory(dir=Path.cwd(),prefix='preview-check-')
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

    def test_large_report_indexes_button_photos_without_sending_data_or_scripts(self):
        doc=self.folder/'book.html'
        pixels=b'\x89PNG\r\n\x1a\n'+b'p'*(2*1024*1024)
        content=base64.b64encode(pixels).decode()
        doc.write_text('<div><input type="radio" id="x"><label for="x">A</label>'
                       '<input type="radio" checked id="y"><label for="y">B</label>'
                       '<div>One</div><div><button onclick="danger()">'
                       f'<img src="data:image/png;base64,{content}" alt="Example">'
                       '<svg viewBox="0 0 100 80"><g stroke="#ace123"><ellipse cx="1" cy="2" rx="3" ry="4"/>'
                       '<path d="M1 2 L3 4"/><path d="url(danger)"/></g></svg></button></div></div>'
                       '<dialog><img src="unused.png"></dialog><script>danger()</script>',encoding='utf8')
        result=preview(doc,allow_files=True)
        self.assertLess(len(str(result)),1200)
        self.assertNotIn('danger',str(result))
        self.assertNotIn('base64',str(result))
        tabs=result['children'][0]
        self.assertEqual((tabs['tag'],tabs['active'],tabs['labels']),('tabs',1,['A','B']))
        image=tabs['children'][1]['children'][0]
        self.assertEqual(len(image['overlay']['rings']),1)
        self.assertEqual(image['overlay']['lines'],[['M1 2 L3 4','#ace123']])
        [ref]=result['resources']
        key=[ref['key']]
        self.assertEqual(preview(doc,resources=key,image=True,allow_files=True)['image'],pixels)
        self.assertEqual(preview(doc,linked=True,allow_files=True)['resources'],[])
        self.assertEqual(preview(doc)['resources'],[])
        for options in ({'allow_files':True}, {'image':True}, {'video':True,'allow_files':True},
                        {'image':True,'allow_files':True,'linked':True}):
            with self.assertRaises(RestrictedDocument):
                preview(doc,resources=key,**options)
        doc.write_text('<img src="data:image/png;base64,AAAA">',encoding='utf8')
        bogus=preview(doc,allow_files=True)['resources'][0]['key']
        for k in (ref['key'],bogus):
            with self.assertRaises(RestrictedDocument):
                preview(doc,resources=[k],image=True,allow_files=True)
        doc.write_text('a'*(2*1024*1024+1))
        with self.assertRaises(Unavailable):
            preview(doc,allow_files=True)

    def test_relative_comparison_declares_finite_pairs_not_directory_contents(self):
        doc=self.folder/'compare.html'
        folder=self.folder/'pictures'
        folder.mkdir()
        template=('<button data-n="2" aria-pressed="true">2</button>'
                  '<figure><img id="a" alt="A"><img id="b" alt="B"></figure><input type="range">'
                  '<script>z=button.dataset.n;\n'
                  'for(const [k,label] of [["top","Top"]]){\n'
                  'for(const [s,name] of [["L","Left"],["R","Right"]])'
                  'camera.add(new Option(name+" "+label,s+"_"+k))}\n'
                  'camera.add(new Option("Bottom","base"));'
                  'for(const [v,id] of [["before","a"],["after","b"]]) '
                  'image.src="pictures/"+z+"_"+v+"_"+camera.value+".png"</script>')
        doc.write_text(template,encoding='utf8')
        (folder/'unlisted.png').write_bytes(b'\x89PNG\r\n\x1a\n')
        (folder/'2_after_R_top.png').write_bytes(b'\x89PNG\r\n\x1a\ncorrect')
        data=preview(doc,allow_files=True)
        self.assertNotIn('pictures',str(data))
        self.assertEqual(len(data['resources']),6)
        compare=next(c for c in data['children'] if isinstance(c,dict) and c['tag']=='compare')
        self.assertEqual(compare['views'],['Left Top','Right Top','Bottom'])
        key=data['resources'][compare['pairs'][0][1][1]]['key']
        self.assertTrue(preview(doc,resources=[key],image=True,allow_files=True)['image'].endswith(b'correct'))
        self.assertEqual(preview(doc,linked=True,allow_files=True)['resources'],[])
        for target in ('../','//bad/','password/','private.key/','file:///'):
            doc.write_text(template.replace('pictures/',target),encoding='utf8')
            self.assertEqual(preview(doc,allow_files=True)['resources'],[])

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
