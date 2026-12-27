"""Exercise the full local web stack with a generated Desktop thread, never a live one."""
import argparse
import base64
import json
import secrets
import subprocess
import tempfile
import sys
import threading
import time
import uuid
from pathlib import Path
from unittest.mock import patch

from desktop_smoke import Gateway, password_record
from mobile import Handler, ROOT
from chat import annotated_request
from interactions import desktop_message
sys.path.insert(0, str(ROOT / 'desktop'))
from lan import LanGateway, private_networks
from test_preview import sample_pdf


class Demo:
    def __init__(self, directory):
        self.thread_id = str(uuid.uuid4())
        self.row = {'id':self.thread_id, 'name':'漫游终端 · 发布前检查',
                    'updatedAt':int(time.time()), 'cwd':str(directory)}
        (directory / '图标 预览 (小).png').write_bytes((ROOT / 'web/icon.png').read_bytes())
        (directory / '检查记录.txt').write_text('OK',encoding='utf-8')
        (directory / '详情.html').write_text('<h2>复测结果</h2><p>全部通过</p>',encoding='utf-8')
        pixels=(ROOT/'web/icon.png').read_bytes()
        encoded=base64.b64encode(pixels).decode()
        (directory/'shots').mkdir()
        for layer in ('a','b'):
            (directory/'shots'/f'1_{layer}_front.png').write_bytes(pixels)
        (directory / '预览.html').write_text(
            '<style>body{visibility:hidden}</style><script>document.addEventListener("DOMContentLoaded",()=>{'
            'document.body.style.visibility="visible";document.body.dataset.interactive="ready";});</script>'
            '<h1>测试报告</h1><nav><a href="#photo">跳到截图</a></nav><table><tr><td>结果</td></tr></table>'
            '<figure id="photo"><a href="图标 预览 (小).png"><img src="图标 预览 (小).png" alt="对照图">'
            '<svg viewBox="0 0 192 192"><circle cx="95" cy="96" r="40" stroke="#00ff00"/></svg></a></figure>'
            '<a href="详情.html">详情</a>'
            '<div><input type="radio" id="one" checked><label for="one">一</label>'
            '<input type="radio" id="two"><label for="two">二</label><div>首屏</div>'
            f'<div><button><img src="data:image/png;base64,{encoded}" alt="细节"></button></div></div>'
            '<button data-size="1">1</button><figure><img id="x"><img id="y"></figure><input type="range">'
            '<script type="text/plain">z=b.dataset.size;cam.add(new Option("正面","front"));'
            'for(const [v,id] of [["a","x"],["b","y"]]) img.src="shots/"+z+"_"+v+"_"+cam.value+".png"</script>',
            encoding='utf-8')
        (directory / '报告.pdf').write_bytes(sample_pdf())
        self.history = []
        self.files, self.sent = [], []
        card = {'call':'fixture', 'questions':[{'key':'0','title':'要检查什么？','other':True}]}
        self.turn(desktop_message(card, {'0':r'检查 \(g=0\) 的排版'}),
                  r'\[\begin{aligned}V &= g \\ H &= 1-g &&\text{（说明）}\end{aligned}\]'
                  '\n\n' r'\[\boxed{V+H=1}\]')
        self.turn('再帮我核对一下手机端，重点看断线恢复和小屏显示。',
                  '## 手机端检查结果\n3 种屏幕宽度下，输入框和发送按钮都能完整显示。\n\n'
                  '| 项目 | 结果 |\n| --- | --- |\n| 断线恢复 | 没有重复发送 |\n| 横屏阅读 | 保留只读标识 |\n\n'
                  '可以点开[应用图标](图标 预览 (小).png)、[报告](报告.pdf)或[检查记录](检查记录.txt)。\n\n'
                  '📎 报告 **[报告](预览.html)** 和 [主档](../outside.blend)')

    def turn(self, question, reply):
        now = int(time.time())
        self.history.insert(0,{'id':str(uuid.uuid4()),'startedAt':now-30,'completedAt':now,'status':'completed',
            'items':[{'type':'userMessage','id':'input','content':[{'type':'text','text':question}]},
                     {'type':'agentMessage','id':'output','text':reply}]})

    def list(self, cursor):
        return [self.row], None

    def thread(self, sid):
        assert sid == self.thread_id
        return self.row

    def turns(self, sid, cursor):
        return {'data':self.history[:4]}

    def waiting(self, sid):
        return False

    def item(self, sid, turn, item):
        self.files.append(item)
        return next(msg for row in self.history if row['id']==turn for msg in row['items'] if msg['id']==item)

    def enqueue(self, sid, op, text):
        self.sent.append((op,text))
        self.turn(text,'测试回信 ' + str(len(self.sent)))


def run(address=None, port=0):
    password = secrets.token_urlsafe(28)
    config = {'mode':'password','username':'demo',**password_record(password)}
    with tempfile.TemporaryDirectory() as temp:
        root = Path(temp)
        demo = Demo(root)
        with Gateway(0,root,config,demo) as local:
            if address and address not in private_networks():
                raise ValueError('Select a local private interface')
            server = LanGateway(local,address,port) if address else local
            if address:
                password = server.auth.code
            reply = Handler.reply
            dropped = []
            def simulated_loss(handler, status, *args, **kwargs):
                if handler.path.endswith('/send') and status == 200 and len(demo.sent)==2:
                    dropped.append(True)
                    return
                return reply(handler,status,*args,**kwargs)
            with patch.object(Handler,'reply',simulated_loss):
                thread = threading.Thread(target=server.serve_forever, args=(.1,))
                thread.start()
                try:
                    payload = {'port':server.server_port, 'host':server.server_address[0], 'password':password}
                    subprocess.run(['node',str(Path(__file__).with_suffix('.cjs'))],
                                   input=json.dumps(payload),text=True,check=True,timeout=75)
                    assert dropped == [True]
                    assert len(demo.files) == 13
                    assert [annotated_request(text) for _,text in demo.sent] == [
                        ('测试消息一',[]), ('测试消息二',[{'quote':'测试回信 1','comment':'请检查这句。'}])]
                    assert all(uuid.UUID(op).version == 4 for op,_ in demo.sent)
                    if address:
                        assert server.auth.code != password
                        assert not server.auth.sessions
                        print('PASS private HTTP',server.url,'one-time pairing and UUIDv4 with no secure context')
                    assert all(server.receipts.get(demo.thread_id,op)=='accepted' for op,_ in demo.sent)
                    print('PASS real HTTP gateway, fixture queue and receipts, dropped second reply, exactly two deliveries')
                finally:
                    server.shutdown()
                    thread.join(5)
                    if address:
                        server.server_close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--lan', help='Private interface in CIDR format')
    parser.add_argument('--port',type=int,choices=[0,8791,8792],default=0)
    args = parser.parse_args()
    run(args.lan,args.port)
