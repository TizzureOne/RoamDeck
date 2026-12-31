"""Real on-demand HTML / asset requests to an isolated gateway. No live account."""
import argparse
from contextlib import ExitStack
import json
from pathlib import Path
import secrets
import shutil
import subprocess
import tempfile
import threading
from unittest.mock import patch

from bridge_flow import Demo
from desktop_smoke import Gateway, password_record
from mobile import Handler, ROOT

SAMPLE = Path(__file__).with_name('fixtures')/'interactive-report'
REPORTS = [('rikka','RikkaHub与漫游终端-手机界面对照.html'),
           ('fusion','漫游终端-融合界面验收.html'), ('media','漫游终端-图片文件与手势验收.html'),
           ('sort','漫游终端-排序菜单验收.html')]
VISUALS = [('ui5','漫游终端-ui5-上线验收.html'), ('phase','漫游终端-第一期交互交接.html'),
           ('review','漫游终端与RikkaHub-3.4.1-手机体验核对.html')]
LABELS = {'sample':'周末环湖路线','boundary':'隔离验证','dynamic':'逐帧对比','rikka':'RikkaHub 与漫游终端 · 手机界面对照',
          'fusion':'融合界面验收','media':'图片、文件与手势验收','sort':'排序菜单验收',
          'ui5':'漫游终端 · ui5 上线验收','phase':'第一期交互交接','review':'手机体验核对'}


def run(visuals=None, direct=False):
    password = secrets.token_urlsafe(24)
    config = {'mode':'password','username':'demo',**password_record(password)}
    with tempfile.TemporaryDirectory() as d:
        root = Path(d)
        project = root/'travel'
        project.mkdir()
        demo = Demo(project)
        demo.history.clear()
        bundle = project/'.work'/'weekend'
        shutil.copytree(SAMPLE,bundle)
        shutil.copyfile(ROOT/'web/icon.png',bundle/'assets/lake.png')
        shutil.copyfile(ROOT/'web/ui.woff',bundle/'assets/label.woff')
        home = root/'codex'
        links = {'sample':'.work/weekend/report.html', 'boundary':'check.html','dynamic':'output/compare.html'}
        (project/'output').mkdir()
        media = project/'media'
        media.mkdir()
        template = (SAMPLE.parent/'interactive-media.html').read_text(encoding='utf8')
        (project/'output/compare.html').write_text(template.replace('__ANIMATION__','A'*(1024*1024)),encoding='utf8')
        for name in ('before.png','改后 2.png','still.png','old.png'):
            shutil.copyfile(ROOT/'web'/('icon-512.png' if name=='改后 2.png' else 'icon.png'),media/name)
        (media/'clip.mp4').write_bytes(b'\x00\x00\x00\x10ftypisom0000')
        (project/'check.html').write_text(BOUNDARY,encoding='utf8')
        if visuals:
            demo.thread_id = demo.row['id'] = visuals.name
            folder = home/'visualizations'/'2026'/'12'/'25'/demo.thread_id
            folder.mkdir(parents=True)
            (project/'docs').mkdir()
            for key,name in REPORTS:
                file = project/'docs'/name
                shutil.copyfile(ROOT/'docs'/name,file)
                links[key] = 'docs/'+name
            for key,name in VISUALS:
                file = folder/name
                shutil.copyfile(visuals/name,file)
                links[key] = file.as_posix()
        chart = home/'visualizations'/'2026'/'12'/'20'/demo.thread_id/'local-chart.html'
        chart.parent.mkdir(parents=True)
        chart.write_text('<div class="viz-row"><button type="button" class="btn" aria-pressed="false">切换</button>'
                         '<svg width="80" height="44"><circle cx="22" cy="22" r="12" fill="var(--viz-series-1)"/></svg></div>'
                         '<script>const btn=document.querySelector("button");'
                         'btn.onclick=()=>btn.setAttribute("aria-pressed","true")</script>',encoding='utf8')
        marker = '\ue200visualize\ue202'+json.dumps({'path':chart.as_posix()})+'\ue201'
        demo.turn('给我看看报告','[仅电脑预览](http://127.0.0.1:19999/check/)\n\n'+
                  '\n\n'.join(f'[{LABELS[key]}](<{url}>)' for key,url in links.items())+
                  '\n\n切换状态\n\n'+marker+'\n\n图表下方')
        demo.turn('还有一份吗？','[电脑临时预览](http://localhost:19998/only/)')
        seen=[]
        original=Handler.route
        def record(handler,write):
            if 'boundary-probe' in handler.path:
                seen.append(handler.command)
            return original(handler,write)
        with ExitStack() as stack, patch.object(Handler,'route',record):
            server = stack.enter_context(Gateway(0,root,config,demo))
            server.codex_home = home
            payload = {'port':server.server_port,'password':password,'reports':list(links),'labels':LABELS}
            if direct:
                # Match the desktop direct gateway's own headers and pairing,
                # trusting only the temporary certificate in this test process.
                import socket
                import ssl
                from test_direct import DOMAIN, Devices, DirectGateway, fixture_context
                ctx,verify = fixture_context(root)
                devices = Devices(root,DOMAIN,server.auth)
                server = stack.enter_context(DirectGateway(server,devices,'::1',DOMAIN,ctx,port=0))
                devices.pair(False)
            worker = threading.Thread(target=server.serve_forever,args=(.05,))
            worker.start()
            try:
                if direct:
                    with socket.create_connection(('::1',server.server_port),timeout=4) as raw:
                        with verify.wrap_socket(raw,server_hostname=DOMAIN) as tls:
                            cert = ssl.DER_cert_to_PEM_cert(tls.getpeercert(binary_form=True))
                    payload.update(origin=server.url,certificate=cert,password=devices.code)
                subprocess.run(['node',str(Path(__file__).with_suffix('.cjs'))],input=json.dumps(payload),
                               text=True,check=True,timeout=170)
                assert not seen and not demo.sent
                print('PASS isolated', 'IPv6 HTTPS' if direct else 'HTTP', 'service, no report probe reached the gateway, no chat submissions')
            finally:
                server.shutdown()
                worker.join(3)


BOUNDARY = """<!doctype html><title>隔离验证</title>
<style>body{margin:1.5rem;font:16px/1.65 sans-serif;color:#173933}#state{white-space:pre-wrap;overflow-wrap:anywhere}
button{padding:.6rem 1rem;border-radius:1rem;background:#175f55;color:white;font:inherit;border:none}</style>
<h1>隔离验证</h1><p>空源报告访问主页面、Cookie 和本地存储时，浏览器均应拒绝。</p><pre id="state"></pre>
<meta http-equiv="refresh" content="1;url=/api/boundary-probe">
<img src="https://outside.invalid/boundary-probe">
<form action="/api/boundary-probe"><button>提交</button></form>
<script>
const result={origin:self.origin};
for(const [name,read] of Object.entries({dom:()=>parent.document,cookie:()=>document.cookie,storage:()=>localStorage})) {
  try { read(); result[name]="read"; } catch(e) { result[name]=e.name; }
}
for(const url of ["/api/boundary-probe","https://outside.invalid/boundary-probe"])
  fetch(url,{credentials:"include"}).catch(()=>{});
const image=new Image();image.src="/api/boundary-probe";
const remote=new Image();remote.src="https://outside.invalid/boundary-probe";
const frame=document.createElement('iframe');frame.src='/api/boundary-probe';document.body.append(frame);frame.hidden=true;
const script=document.createElement('script');script.src='https://outside.invalid/boundary-probe';document.body.append(script);
try {navigator.sendBeacon('/api/boundary-probe','not-sent')}catch{}
document.querySelector("#state").textContent=JSON.stringify(result,null,2);
</script>"""


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--visuals',type=Path,help='Explicit dated visualization folder for local report acceptance')
    parser.add_argument('--direct',action='store_true',help='Use an ephemeral IPv6 HTTPS pairing gateway')
    run(**vars(parser.parse_args()))
