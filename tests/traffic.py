"""Repeatable actual HTTP payload counts, with simulated time and only generated data."""

import gzip
import hashlib
import http.client
import json
from pathlib import Path
import random
import sys
import tempfile
import threading
from uuid import UUID

root = Path(__file__).resolve().parents[1]
version = sys.argv[1] if len(sys.argv) == 2 else 'current'
assert version in ('r6','r7','r8','current')
base = root if version == 'current' else root/'release'/('RoamDeck-1.0.0-'+version+'-win-x64')/'bridge'
assert (base/'mobile.py').is_file()
sys.path.insert(0,str(base))
from mobile import Gateway, password_record

rng = random.Random(698211)
sid = str(UUID(int=1))
path = '/api/threads/'+sid


def passage(n):
    return ''.join(rng.choices('项目时间页面选项对话说明进度预览功能验证保持运行地址手机电脑状态网络如何设置可用范围测试更新消息接收方案结果与下一步。',k=n))


class Workload:
    def __init__(self):
        self.rows=[{'id':str(UUID(int=i+1)), 'name':passage(12),'updatedAt':1751234000-i} for i in range(100)]
        self.data=[{'id':str(UUID(int=i+101)), 'status':'completed','items':[
            {'type':'userMessage','id':'q','content':[{'type':'text','text':passage(104)}]},
            {'type':'agentMessage','id':'a','text':passage(1800)}]} for i in range(4)]
        self.latest=self.data[0]['items'][1]

    def thread(self, tid):
        assert sid==tid
        return self.rows[0]

    def turns(self,tid,cursor):
        return {'data':self.data,'nextCursor':None}

    def list(self,cursor):
        return self.rows,None

    def waiting(self,tid):
        return False


class Meter(http.client.HTTPConnection):
    count=0
    def send(self, data):
        self.count+=len(data)
        super().send(data)


def run():
    workload = Workload()
    config = {'mode':'password','username':'traffic',**password_record('fixture')}
    with tempfile.TemporaryDirectory() as work, Gateway(0,Path(work),config,workload) as srv:
        th = threading.Thread(target=srv.serve_forever,args=(.02,),daemon=True)
        th.start()
        port=srv.server_port
        headers={'Accept-Encoding':'gzip','Origin':f'http://127.0.0.1:{port}','Content-Type':'application/json'}
        if version in ('current','r8'):
            headers['A-IM']='roamdeck'
        tags={}
        def call(endpoint,verb='GET',body=None,refresh=False):
            conn = Meter('127.0.0.1',port,timeout=10)
            extra = dict(headers)
            if endpoint in tags and not refresh:
                extra['If-None-Match']=tags[endpoint]
            conn.request(verb,endpoint,body,headers=extra)
            result=conn.getresponse()
            content=result.read()
            assert result.status in (200,226,304)
            if result.getheader('Set-Cookie'):
                headers['Cookie']=result.getheader('Set-Cookie').split(';')[0]
            if result.getheader('ETag'):
                tags[endpoint]=result.getheader('ETag')
            # Status line, actual response headers, CRLF, compressed entity length.
            down=13+len(result.reason)+2+sum(len(k)+len(v)+4 for k,v in result.headers.raw_items())+2+len(content)
            if result.getheader('Content-Encoding')=='gzip':
                content=gzip.decompress(content)
            if result.status==226 and endpoint==path:
                row=json.loads(content)['turns'][0]['messages'][1]
                assert row['appendTo']==1 and workload.latest['text'].endswith(row['text'])
            conn.close()
            return conn.count,down,result.status
        def report(name,lines):
            print(version,name,'requests',len(lines),'up',sum(x[0] for x in lines),'down',sum(x[1] for x in lines),
                  '226',sum(x[2]==226 for x in lines),'304',sum(x[2]==304 for x in lines))
        try:
            html=(base/'web/index.html').read_text('utf8')
            import re
            assets=['/']+re.findall(r'(?:"|^)(/[^"]+\.(?:css|js|png)\?v=[\w.-]+)"',html)
            assets=list(dict.fromkeys(assets))
            assets.append(re.search(r'/ui.woff\?v=\d+',(base/'web/style.css').read_text('utf8'))[0])
            report('assets',[call(s) for s in assets])
            report('login-and-head',[call('/api/login','POST',json.dumps({'username':'traffic','password':'fixture'})),
                                     call('/api/threads'),call(path)])
            report('idle-600s',[call(path)])
            workload.data[0]['status']='inProgress'
            calls=[]
            for i in range(60):
                workload.latest['text']+=passage(80)
                calls.append(call(path))
            report('working-60x10s',calls)
            workload.latest['text']+=passage(100)
            report('reconnect',[call(path)])
            workload.rows[0]['name']=passage(12)
            report('list-1-change',[call('/api/threads')])
            print('reference',hashlib.sha256(workload.latest['text'].encode()).hexdigest()[:12])
        finally:
            srv.shutdown()
            th.join(2)


if __name__=='__main__':
    run()
