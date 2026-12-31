// Run the project's actual user interface in isolated, offline browser contexts.
const {test, before, after} = require("node:test");
const assert = require("node:assert/strict");
const {join, resolve} = require("node:path");
const {homedir} = require("node:os");
const {mkdirSync,readFileSync} = require("node:fs");
const {chromium} = require(require.resolve("playwright-core", {paths:[
  __dirname, join(homedir(), ".cache/codex-runtimes/codex-primary-runtime/dependencies/node")
]}));
const origin = "http://127.0.0.1:18879";
const one = "00000000-0000-4000-8000-000000000001";
const two = "00000000-0000-4000-8000-000000000002";
const home = resolve(__dirname, "..");
const captures = process.env.ROAMDECK_SHOTS;
const rows = [{id:one,title:"周末旅行计划",updatedAt:1756253593},
  {id:two,title:"整理上周的项目进度",updatedAt:1756300550}];
const head = (text = "行程已更新。") => ({title:rows[0].title,queued:false,next:null,
  turns:[{id:"turn-1",status:"completed", messages:[
    {id:"item1",role:"user",text:"把第二天的步行路线换成沿湖的那条。",files:[],editToken:"c".repeat(64)},
    {id:"item2",role:"codex",text,files:[]}
  ]}]});
let browser;
before(async()=>{
  browser = await chromium.launch({channel:"msedge",headless:true,chromiumSandbox:true,
    args:["--disable-background-networking","--disable-sync","--host-resolver-rules=MAP * ~NOTFOUND"]});
});
after(async()=>{await browser?.close();});

async function shot(page,name) {
  if (!captures) return;
  mkdirSync(captures,{recursive:true});
  await page.evaluate(()=>document.fonts.ready);
  await page.screenshot({path:join(captures,name+".png"),animations:"disabled"});
}
async function checkTouchTargets(controls) {
  const boxes=await controls.evaluateAll(items=>items.map(el=>{
    const {width,height}=el.getBoundingClientRect();
    return {name:el.id || el.className || el.tagName,width,height};
  }));
  assert.ok(boxes.length);
  // Fractional translations can turn 44 CSS px into 43.9999847 during entry.
  assert.deepEqual(boxes.filter(b=>Math.round(b.width*1000)<44000 || Math.round(b.height*1000)<44000),[]);
}
async function mobile(t, {api,init,last,thread="",width=360,height=720,colorScheme="light",direct=false,touch=true,report=false}={}) {
  const context = await browser.newContext({viewport:{width,height}, colorScheme, locale:"zh-CN",
    // Playwright's SW-block shim touches navigator.serviceWorker, which an
    // opaque origin correctly rejects. The iframe itself blocks workers by CSP.
    isMobile:touch, hasTouch:touch, serviceWorkers:report ? "allow" : "block"});
  const page = await context.newPage(), calls = [], errors = [];
  t.after(async()=>{
    await context.close();
    assert.deepEqual(errors,[]);
  });
  page.on("pageerror",err=>errors.push(err.message));
  page.setDefaultTimeout(Number(process.env.ROAMDECK_TEST_TIMEOUT_MS) || 2400);
  if (init) await page.addInitScript(init);
  if(last) await page.addInitScript(id=>{if(!localStorage.getItem("roamdeck.lastThread"))localStorage.setItem("roamdeck.lastThread",id);},last);
  await context.route("**/*", async route=>{
    const req = route.request(), url = new URL(req.url());
    const path = url.pathname;
    if (url.origin !== origin) return route.abort();
    if (path.startsWith("/api/")) {
      calls.push(req.method()+" "+path+url.search);
      const options = await api?.(path,req,url);
      if (options === "abort") return route.abort("internetdisconnected");
      if (options) return route.fulfill(options);
      const json = path === "/api/auth" ? {csrf:"fixture",approval:false,readOnly:false}
        : path === "/api/threads" ? {threads:rows,next:null}
        : path.endsWith("/receipt") ? {status:"missing"}
        : path.endsWith("/send") ? {status:"accepted"} : head();
      return route.fulfill({json,headers:{ETag:'"t1"'}});
    }
    if (!["/","/app.js","/style.css","/ui.woff","/icon.png","/report-frame.html","/manifest.webmanifest","/icon-512.png"].includes(path)
        && !/^\/katex\/(?:katex\.min\.(?:js|css)|fonts\/KaTeX_[\w-]+\.woff2)$/.test(path)) return route.abort();
    if (path==="/report-frame.html") {
      const body=readFileSync(join(home,"web","report-frame.html"),"utf8");
      const policy=/http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(body)[1];
      return route.fulfill({contentType:"text/html; charset=utf-8",body,
        headers:{"Content-Security-Policy":policy+"; sandbox allow-scripts; frame-ancestors 'self'"}});
    }
    if (direct && path === "/") return route.fulfill({contentType:"text/html; charset=utf-8",
      body:readFileSync(join(home,"web","index.html"),"utf8").replace('<html lang="zh-CN">','<html lang="zh-CN" data-direct="true">')});
    return route.fulfill({path:join(home,"web",path === "/" ? "index.html" : path.slice(1))});
  });
  await page.goto(origin + "/" + (thread ? "#"+thread : ""));
  return {page,calls};
}

const showLiveOption=()=>localStorage.setItem("roamdeck.showLive","on");

function waitingPage(kind="native", canSteer=false) {
  const data = head("方案已经准备好了，有两个细节想请你确认。");
  data.turns[0].status="inProgress";
  data.canSteer=canSteer;
  data.actions=[{kind,turn:"turn-1",fingerprint:"c".repeat(64),questions:[
    {key:"route",title:"第二天上午走哪条路线？",other:true,options:[
      {label:"沿湖步道",description:"约 40 分钟，大部分路段有树荫。"},
      {label:"山顶小径",description:"约 90 分钟，能看到日出。"}]},
    {key:"time",title:"希望几点出发？",other:true,options:[]}
  ]}];
  return data;
}

for (const width of [320,360,412]) test("native questions fit "+width+"px, preserve selections and post once",async t=>{
  let current=waitingPage(),writes=[];
  const {page}=await mobile(t,{thread:one,width,height:width===320?560:760,colorScheme:width===360?"dark":"light",
    api:async(path,req)=>{
      if(path.endsWith(one)) return {json:current};
      if(path.endsWith("/respond")) {
        writes.push(req.postDataJSON());
        await new Promise(r=>setTimeout(r,140));
        current=head();
        return {json:{status:"resolved"}};
      }
    }});
  await page.locator("#actionCards button").tap();
  await page.locator("#actionFields label").first().tap();
  assert.ok(await page.getByRole("button",{name:"提交原题"}).isDisabled());
  await page.locator("#actionFields textarea:visible").fill("上午八点");
  assert.equal(writes.length,0);
  await shot(page,"questions-"+width);
  assert.ok(await page.evaluate(()=>{
    const dialog=document.getElementById("actionDialog"), region=document.getElementById("actionScroll");
    const box=dialog.getBoundingClientRect(), button=document.querySelector("#actionButtons button").getBoundingClientRect();
    return box.left>=0&&box.right<=innerWidth+1&&box.bottom<=innerHeight+1&&button.bottom<=innerHeight &&
      region.scrollWidth<=region.clientWidth+1 && document.fonts.check('16px RoamDeckUI');
  }));
  current.title="行程仍在更新";
  const refreshed=page.waitForResponse(r=>r.url().endsWith(one));
  await page.evaluate(()=>window.dispatchEvent(new Event("online")));
  await refreshed;
  assert.ok(await page.locator("#actionFields input").first().isChecked());
  await page.locator("#actionClose").tap();
  await page.locator("#actionCards button").tap();
  assert.equal(await page.locator("#actionFields textarea:visible").inputValue(),"上午八点");
  await page.locator("#actionButtons button").evaluate(b=>{b.click();b.click();});
  await page.waitForFunction(()=>document.querySelector("#notice").textContent.includes("原请求已结束"));
  assert.deepEqual(writes,[{turn:"turn-1",fingerprint:"c".repeat(64),mode:"native",values:{route:"沿湖步道",time:"上午八点"}}]);
  assert.equal(await page.locator("#actionCards").isVisible(),false);
});

test("an opt-in desktop question supports multiple choices with no implicit selection",async t=>{
  const data=waitingPage("phone"), submissions=[];
  data.actions[0].questions[0].multiple=true;
  data.actions[0].questions[0].other=false;
  const {page}=await mobile(t,{thread:one,api(path,req){
    if(path.endsWith(one))return {json:data};
    if(path.endsWith("/respond")){submissions.push(req.postDataJSON());data.actions=[];return {json:{status:"resolved"}};}
  }});
  await page.locator("#actionCards button").tap();
  const boxes=page.locator("#actionFields input[type=checkbox]");
  assert.equal(await boxes.count(),2);
  assert.ok(!await boxes.first().isChecked());
  await boxes.first().tap();
  await boxes.last().tap();
  await page.locator("#actionFields textarea").fill("八点");
  await shot(page,"phone-question");
  await page.locator("#actionButtons button").tap();
  await page.getByText("电脑上的提问工具已收到回答。").waitFor();
  assert.equal(submissions[0].mode,"phone");
  assert.deepEqual(submissions[0].values.route,["沿湖步道","山顶小径"]);
});

test("independent desktop answers append to drafts, never claim to close the original request",async t=>{
  const current=waitingPage("desktop");
  const {page,calls}=await mobile(t,{thread:one,width:360,api(path){
    if(path.endsWith(one))return {json:current};
    if(path.endsWith("/respond"))return {json:{status:"accepted"}};
  }});
  await page.locator("#text").fill("原来写的内容");
  await page.locator("#actionCards button").tap();
  assert.equal(await page.locator('[data-mode="steer"]').count(),0);
  await shot(page,"independent");
  assert.match(await page.locator("#actionHint").innerText(),/桌面独立运行/);
  await page.locator("#actionFields label").nth(2).tap();
  await page.locator("#actionFields textarea").first().fill("改走河边");
  await page.locator("#actionFields textarea").last().fill("明早");
  await page.getByRole("button",{name:"填入草稿"}).tap();
  assert.match(await page.locator("#text").inputValue(),/^原来写的内容\n\n.*\n我的回答是 改走河边\n\n.*\n我的回答是 明早$/);
  assert.ok(calls.every(s=>s.startsWith("GET")));
  await page.locator("#actionCards button").tap();
  current.actions=[];
  await page.getByRole("button",{name:"排队回复"}).tap();
  await page.waitForFunction(()=>document.querySelector("#notice").textContent.includes("回答已排队"));
  assert.match(await page.locator("#text").inputValue(),/^原来写的内容/);
  assert.equal(calls.filter(s=>s.startsWith("POST")).length,1);
});

test("a desktop answer replaces stale phone options even during keyboard input",async t=>{
  const current=waitingPage();
  const {page,calls}=await mobile(t,{thread:one,width:320,api(path){
    if(path.endsWith(one))return {json:current};
  }});
  await page.locator("#actionCards button").tap();
  await page.locator("#actionFields label").first().tap();
  await page.locator("#actionFields textarea:visible").fill("晚一点");
  await page.setViewportSize({width:320,height:315});
  await page.evaluate(()=>window.dispatchEvent(new Event("offline")));
  assert.ok(await page.locator("#actionButtons button").isDisabled());
  assert.ok(await page.locator("#actionButtons button").evaluate(el=>el.getBoundingClientRect().bottom<=innerHeight));
  current.actions=[];
  await page.evaluate(()=>window.dispatchEvent(new Event("online")));
  await page.locator("#actionDialog").waitFor({state:"hidden"});
  assert.match(await page.locator("#notice").innerText(),/已结束或有变化/);
  assert.ok(calls.every(s=>s.startsWith("GET")));
});

for (const width of [320,390]) test("desktop approval notice and queue at "+width+"px",async t=>{
  const history = head("我会先核对主档，再生成基准图。");
  history.turns[0].messages[0].text = "执行阶段一";
  history.turns[0].status = "interrupted";
  history.turns[0].ended = false;
  history.title = "主档核对与建模";
  history.desktopApproval = true;
  history.approvalNotice = {confirmed:false,requestedAt:Math.floor(Date.now()/1000)-3720,
    reason:"是否允许读取 NAS 主档目录、核验源文件及定位 Blender？"};
  const {page,calls} = await mobile(t,{width,height:width===320?568:780,colorScheme:width===320?"light":"dark",
    api(path) {
      if (path==="/api/auth") return {json:{updates:true,readOnly:false}};
      if (path==="/api/threads") return {json:{threads:[{...rows[0],title:history.title,attention:"computer"},rows[1]]}};
      if (path.endsWith(one)) return {json:history};
    }});
  await showSidebar(page,{filters:true});
  await page.locator('[data-filter="attention"]').tap();
  const row = page.locator(".thread:visible");
  assert.equal(await row.count(),1);
  assert.match(await row.innerText(),/电脑审批/);
  await row.tap();
  const card=page.locator("#computerApproval");
  await card.waitFor();
  assert.match(await card.innerText(),/已请求电脑审批/);
  assert.match(await card.innerText(),/62 分钟前/);
  assert.match(await card.innerText(),/NAS 主档/);
  assert.equal(await page.locator("#progress").innerText(),"电脑审批");
  assert.equal(await page.locator("#send").innerText(),"排队");
  assert.equal(await page.locator("aside button:visible").count(),0);
  assert.ok(await page.locator("#steer").isHidden());
  assert.ok(await page.evaluate(()=>document.body.scrollWidth<=innerWidth));
  await shot(page,"desktop-approval-"+width);
  history.approvalNotice={confirmed:true,approvalDisabled:true};
  await page.locator("#refresh").tap();
  await page.getByText("等待电脑审批",{exact:true}).waitFor();
  assert.doesNotMatch(await card.innerText(),/NAS 主档/);
  assert.match(await card.innerText(),/已授权浏览器 → 开启审批/);
  delete history.desktopApproval;
  delete history.approvalNotice;
  history.turns[0].status="completed";
  await page.locator("#refresh").tap();
  await card.waitFor({state:"hidden"});
  assert.equal(await card.locator("#approvalReason").textContent(),"");
  assert.equal(await page.locator("#progress").innerText(),"本轮已完成");
  assert.ok(!calls.some(req=>req.startsWith("POST")));
});

test("direct phone settings check command approval without granting it",async t=>{
  const session={csrf:"fixture",readOnly:false,trusted:true,deviceUntil:1893499200,commandApproval:false};
  const {page,calls}=await mobile(t,{direct:true,width:320,height:630,
    api:async path=>path==="/api/auth"?{json:session}:undefined});
  await showSidebar(page);
  for (const [active,trusted,copy] of [[false,true,/未开启命令审批/],[true,true,/信任期内重启或升级后仍有效/],
      [true,false,/仅本次直连有效/],[false,true,/未开启命令审批/]]) {
    Object.assign(session,{commandApproval:active,trusted});
    await page.locator("#watchSettings").tap();
    await page.locator("#watchApprovalState").filter({hasText:copy}).waitFor();
    if (active && trusted) await shot(page,"approval-settings");
    assert.ok(await page.locator("#watchDialog").evaluate(d=>d.scrollWidth<=d.clientWidth+1));
    await page.locator("#watchClose").tap();
  }
  assert.ok(!calls.some(req=>req.startsWith("POST")));
});

test("direct browser renewal on a 304 refreshes the deadline without losing a draft",async t=>{
  const old=Math.floor(Date.now()/1000)+120;
  const auth={csrf:"direct",readOnly:false,trusted:true,deviceUntil:old};
  let changed=false;
  const {page,calls}=await mobile(t,{direct:true,thread:one,width:390,height:770,api(path){
    if(path==="/api/auth")return {json:auth};
    if(path.endsWith(one) && changed)
      return {status:304,headers:{"X-RoamDeck-Until":String(auth.deviceUntil)}};
  }});
  await page.locator("#text").fill("保留这份草稿");
  const previous=await page.locator("#pairExpiry").textContent();
  changed=true;
  auth.deviceUntil=old+29*86400;
  await page.locator("#refresh").tap();
  await page.waitForFunction(old=>document.querySelector("#pairExpiry").textContent!==old,previous);
  assert.equal(await page.locator("#quotaPair").textContent(),await page.locator("#pairExpiry").textContent());
  await page.evaluate(old=>{Date.now=()=>(old+1)*1000;return checkPairExpiry();},old);
  assert.ok(await page.locator("#login").isHidden());
  assert.equal(await page.locator("#text").inputValue(),"保留这份草稿");
  assert.equal(calls.filter(s=>s==="GET /api/auth").length,2);
  assert.ok(!calls.some(s=>s.startsWith("POST")));
});

test("direct browser renewal rechecks a sleeping read-only tab and honors final expiry",async t=>{
  const old=Math.floor(Date.now()/1000)+120;
  const auth={csrf:"read",readOnly:true,trusted:false,deviceUntil:old};
  let expired=false;
  const {page,calls}=await mobile(t,{direct:true,width:320,height:660,api(path){
    if(path==="/api/auth")return expired ? {status:401,json:{}} : {json:auth};
  }});
  await showSidebar(page);
  const initial=await page.locator("#watchDeviceState").textContent();
  auth.deviceUntil=old+5*3600;
  await page.evaluate(old=>{Date.now=()=>(old+1)*1000;return checkPairExpiry();},old);
  await page.locator("#watchSettings").tap();
  const device=page.locator("#watchDeviceState");
  await device.waitFor();
  assert.notEqual(await device.textContent(),initial);
  assert.match(await device.innerText(),/仅查看 · 临时授权至/);
  assert.ok(await page.locator("#watchApproval").isHidden());
  assert.ok(await page.locator("#watchDialog").evaluate(d=>d.scrollWidth<=d.clientWidth+1));
  await shot(page,"renew-readonly");
  expired=true;
  await page.evaluate(end=>{Date.now=()=>end*1000;return checkPairExpiry();},auth.deviceUntil);
  await page.locator("#login").waitFor();
  assert.equal(await device.textContent(),"");
  assert.ok(!calls.some(s=>s.startsWith("POST")));
});

test("command approvals show full scope, require explicit second tap and never execute as text",async t=>{
  const data=waitingPage();
  data.actions=[{kind:"command",turn:"turn-1",fingerprint:"e".repeat(64),command:"echo <b>example</b>",cwd:"C:/sample",reason:"测试演示"}];
  const writes=[];
  const {page}=await mobile(t,{thread:one,api(path,req){
    if(path.endsWith(one))return {json:data};
    if(path.endsWith("/respond")){writes.push(req.postDataJSON());data.actions=[];return {json:{status:"submitted"}};}
  }});
  await page.locator("#actionCards button").tap();
  assert.equal(await page.locator("#actionFields pre").last().innerText(),"echo <b>example</b>");
  assert.equal(await page.locator("#actionFields b").count(),0);
  await page.getByRole("button",{name:"允许一次"}).tap();
  assert.deepEqual(writes,[]);
  await page.getByRole("button",{name:"确认执行一次"}).tap();
  await page.waitForFunction(()=>document.querySelector("#notice").textContent.includes("尚未收到"));
  assert.deepEqual(writes,[{turn:"turn-1",fingerprint:"e".repeat(64),mode:"command",values:"accept"}]);
});

test("initial network failure offers a way to resume",async t=>{
  let failed = false;
  const {page} = await mobile(t,{api(path){
    if(path==="/api/auth" && !failed) {failed=true;return "abort";}
  }});
  await page.waitForFunction(()=>document.querySelector("#notice").textContent.length>0);
  await page.getByRole("heading",{name:"暂时无法连接"}).waitFor();
  await shot(page,"offline");
  const retry=page.getByRole("button",{name:/重试|重新连接/});
  assert.equal(await retry.count(),1, "initial failure left no retry action");
  await retry.click();
  await page.locator("#messages article").first().waitFor();
});

test("browser storage disabled still allows reading, with no untracked submission",async t=>{
  const {page,calls}=await mobile(t,{thread:one,init:()=>{
    Object.defineProperty(window,"localStorage",{get(){throw new DOMException("storage denied","SecurityError");}});
  }});
  await page.waitForFunction(()=>document.querySelector("#messages").children.length>0 ||
    document.querySelector("#notice").textContent.length>0);
  assert.ok(calls.some(s=>s.endsWith(one)), "localStorage failure blocked conversation loading");
  await page.locator("#messages article").first().waitFor();
  assert.ok(await page.locator("#send").isDisabled());
  assert.match(await page.locator("#sendState").innerText(),/存储/);
  assert.ok(calls.every(s=>s.startsWith("GET")));
});

test("a late 401 from a previous view cannot log out the current view",async t=>{
  let release;
  const pending=new Promise(done=>{release=done;});
  const {page}=await mobile(t,{api:async path=>{
    if(path.endsWith(one)) {await pending;return {status:401,json:{error:"请登录"}};}
  }});
  await showSidebar(page);
  const started=page.waitForRequest(r=>r.url().endsWith(one));
  await page.locator('[data-thread="'+one+'"]').tap();
  await started;
  await page.evaluate(id=>{location.hash=id;},two);
  await page.locator("#messages article").first().waitFor();
  const finished=page.waitForResponse(r=>r.url().endsWith(one));
  release();
  await finished;
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  assert.equal(await page.locator("#chat").isVisible(),true);
  assert.equal(await page.locator("#login").isVisible(),false);
});

test("a long chat fits a compact viewport with its send button reachable",async t=>{
  const {page}=await mobile(t,{width:320,height:568,thread:one,api:path=>{
    if(path.endsWith(one))return {json:head("第一站从码头出发，沿湖走到公园。".repeat(50)),headers:{ETag:'"a"'}};
  }});
  await page.locator("#messages article").first().waitFor();
  await shot(page,"small-chat");
  const dims=await page.evaluate(()=>({innerWidth,innerHeight,width:document.documentElement.scrollWidth,
    send:document.querySelector("#send").getBoundingClientRect().bottom,scrollY}));
  assert.equal(dims.scrollY,0);
  assert.ok(dims.width<=dims.innerWidth);
  assert.ok(dims.send<=dims.innerHeight,"send button ends at "+dims.send+"px in "+dims.innerHeight+"px");
  const jump=page.getByRole("button",{name:"回到回复开头"});
  assert.ok(await jump.isVisible());
  await jump.click();
  await page.waitForFunction(()=>Math.abs(document.querySelector("#messages .codex").getBoundingClientRect().top-
    document.querySelector("#history").getBoundingClientRect().top-18)<2);
  const offset=await page.evaluate(()=>document.querySelector("#messages .codex").getBoundingClientRect().top-
    document.getElementById("history").getBoundingClientRect().top);
  assert.ok(offset>=16 && offset<=20,"answer should clear the fade at the top of the visible region");
  await page.getByRole("button",{name:"直达底部",exact:true}).click();
  await page.locator("#jumpBottom").waitFor({state:"hidden"});
  assert.ok(await page.locator("#history").evaluate(el=>el.scrollHeight-el.scrollTop-el.clientHeight<2));
});

test("login stays in place after an error, reveals the password on demand and submits once",async t=>{
  let logged=false, attempts=0;
  const {page,calls}=await mobile(t,{width:390,height:844,api(path){
    if(path==="/api/auth" && !logged) return {status:401,json:{error:"请登录"}};
    if(path==="/api/login") {
      if(++attempts===1) return {status:403,json:{error:"桥接账号或密码不正确，还可尝试 4 次。"}};
      logged=true;return {json:{}};
    }
  }});
  await page.locator("#login").waitFor();
  await shot(page,"login");
  await page.locator("#password").fill("fixture");
  await page.locator("#showPassword").click();
  assert.equal(await page.locator("#password").getAttribute("type"),"text");
  await page.locator("#signIn").click();
  await page.getByText(/还可尝试 4 次/).waitFor();
  assert.equal(await page.locator("#password").getAttribute("type"),"password");
  await page.locator("#login").evaluate(form=>{ form.requestSubmit(); form.requestSubmit(); });
  await page.locator("#messages article").first().waitFor();
  assert.equal(calls.filter(s=>s==="POST /api/login").length,2);
  assert.equal(await page.locator("#password").inputValue(),"");
});

test("idle composer has a single model menu with its own chevron and room for send at large text sizes",async t=>{
  const {page,calls}=await mobile(t,{thread:one,width:390,height:844,api:p=>p.endsWith(one)?
    {json:{...head(),model:"gpt-6.3-astra",effort:"persistent",continuous:true,canStartLive:true}}:undefined});
  const model=page.locator("#modelButton");
  await model.waitFor();
  assert.equal(await page.locator("#liveMode").count(),0);
  await page.evaluate(()=>document.fonts.ready);
  assert.equal(await model.innerText(),"gpt-6.3-astra");
  assert.equal(await page.locator("#tuneModel").innerText(),"Persistent");
  const text=await model.textContent();
  for(const width of [320,360,375,390,404,430]) {
    await page.setViewportSize({width,height:760});
    for(const size of [1,1.5,2]) for(const long of [false,true]) {
      const layout=await page.evaluate(({text,size,long})=>{
        const m=document.querySelector("#modelButton"), row=m.parentElement;
        const add=document.querySelector("#addContent"), send=document.querySelector("#send");
        const tune=document.querySelector("#tuneModel");
        m.textContent=text+(long?"-extended-version":"");
        m.style.fontSize="";
        m.style.fontSize=parseFloat(getComputedStyle(m).fontSize)*size+"px";
        const arrow=getComputedStyle(m,"::after"), box=m.getBoundingClientRect(), r=send.getBoundingClientRect();
        const ownSpace=arrow.position==="absolute" && arrow.display==="block" && arrow.transform!=="none" &&
          parseFloat(arrow.width)>=6 && parseFloat(arrow.right)+parseFloat(arrow.width)+2<=parseFloat(getComputedStyle(m).paddingRight);
        const beside=Math.abs(r.y-add.getBoundingClientRect().y)<3;
        const fit=[row,m,add,tune,send].every(e=>e.scrollWidth<=e.clientWidth+1 && e.scrollHeight<=e.clientHeight+1);
        const param=tune.getBoundingClientRect(), plus=add.getBoundingClientRect();
        return {ownSpace,beside,fit,overlap:box.right>param.left+1 || param.right>plus.left+1 || plus.right>r.left+1};
      },{text,size,long});
      assert.ok(layout.ownSpace && layout.beside && layout.fit && !layout.overlap,JSON.stringify({width,size,long,layout}));
      if(width===390 && size===1 && !long) await shot(page,"map-model");
      if(width===320 && size===2 && long) await shot(page,"map-model-wide-text");
    }
  }
  await model.evaluate(m=>{m.disabled=true;});
  assert.equal(await model.evaluate(m=>getComputedStyle(m,"::after").content),"none");
  assert.ok(!calls.some(c=>c.startsWith("POST ")));
});

test("compact chat header opens a round directory, keeps search and jumps to the selected question",async t=>{
  const turns=[3,2,1].map(i=>({id:"round-"+i,status:"completed",messages:[
    {id:"q",role:"user",text:"第 "+i+" 个问题",files:[]},
    {id:"a",role:"codex",text:"第 "+i+" 段回复。".repeat(100),files:[]}
  ]}));
  const {page,calls}=await mobile(t,{thread:one,width:390,height:844,api:p=>{
    if(p.endsWith(one)) return {json:{...head(),turns,next:"old"}};
  }});
  await page.locator("#messages article").last().waitFor();
  await page.locator("#text").fill("我的草稿");
  assert.ok((await page.locator("#history").boundingBox()).y<=72);
  await page.getByRole("button",{name:"会话地图"}).tap();
  const index=page.getByRole("dialog",{name:"会话地图"});
  assert.equal(await index.locator(".round").count(),3);
  assert.match(await index.locator('[aria-current="true"]').innerText(),/第 3 个问题/);
  await index.getByText("第 2 个问题",{exact:true}).tap();
  await page.waitForFunction(()=>{
    const item=document.querySelectorAll("article.user")[1],history=document.querySelector("#history");
    return Math.abs(item.getBoundingClientRect().top-history.getBoundingClientRect().top-8)<2;
  });
  const viewport=await page.locator("#history").boundingBox();
  const question=await page.locator("article.user").nth(1).boundingBox();
  assert.ok(Math.abs(question.y-viewport.y)<=20);
  await page.locator("#openIndex").tap();
  await page.locator("#findQuery").fill("第 1 段回复");
  assert.equal(await page.locator(".find-hit").count(),1);
  await page.locator("#findClose").tap();
  assert.equal(await page.locator("#text").inputValue(),"我的草稿");
  assert.equal(calls.some(v=>v.includes("cursor=")),false);
});

test("conversation map groups follow-ups, highlights the current round, searches replies and locates checkpoints",async t=>{
  const pairs=[
    ["周六从哪儿开始逛？","上午从湖边出发，九点前到南门，沿树荫步道慢慢走。"],
    ["湖边那段可以骑车吗？","湖边保留一段步行，骑行路线改到东岸，周末出发前再看开放时间。"],
    ["帮我留个能看日落的位置","把最后一站放在西侧码头，日落前半小时到。"],
    ["公共交通怎么走？","先到博物馆，回程在码头附近换乘。"],
    ["中午想找个清静的地方","可以在桥下的长椅休息，附近有便利店和饮水处。"],
    ["如果下午下雨呢？","把露天的部分换成美术馆，雨停后再决定要不要去码头。"],
    ["能把两条路线放一起吗？","晴天沿湖步行，雨天走室内路线。两条线都从南门出发。"],
    ["把最后的安排发给我","两版行程都整理好了，出发前确认一下开放时间。"]
  ];
  const rounds=pairs.map(([question,answer],i)=>({
    id:"trip"+i,status:"completed",messages:[
      {id:"u",role:"user",text:question,at:1766772000+600*i,files:[]},
      {id:"reply",role:"codex",text:answer+"\n\n可选路线\n\n沿湖步行到南门，顺路经过码头和小公园。在桥边留些时间休息，再坐车返回。",files:[]}
    ]
  }));
  rounds[2].messages.push({id:"step",role:"activity",text:"不展示的活动 3 次",files:[]},
    {id:"compact",role:"compaction",state:"completed",text:"上下文已压缩",files:[]},
    {id:"u2",role:"user",text:"附近有地铁吗？",files:[]},
    {id:"plan",role:"plan",text:"先查附近的站点",files:[]},
    {id:"reply2",role:"codex",text:"有，沿码头向北走五分钟。",files:[]});
  rounds[4].messages[1].text="**可以在桥下的长椅休息**，附近有便利店和饮水处。";
  rounds.at(-1).messages[1].text+="\n\n"+"换乘信息见地图。\n\n".repeat(10);
  const data={...head(),turns:rounds.reverse(),next:"earlier"};
  const {page,calls}=await mobile(t,{thread:one,width:390,height:844,api:(path,req,url)=>{
    if (!path.endsWith(one)) return;
    return {json:url.search?{turns:[{id:"early",status:"completed",messages:[
      {id:"file",role:"user",text:"",files:["步道示意图.png"]}]}],next:null}:data};
  }});
  const map=page.locator("#findDialog"), list=page.locator("#findResults"), input=page.locator("#findQuery");
  await page.locator("#text").fill("未发送的行程");
  await page.locator("article.user").nth(5).evaluate(el=>el.scrollIntoView({block:"start"}));
  const y=await page.locator("#history").evaluate(el=>el.scrollTop);
  await page.locator("#chatMenu").tap();
  await page.locator("#mapChat").tap();
  await map.waitFor();
  assert.equal(await page.evaluate(()=>document.activeElement.id),"findHeading");
  assert.equal(await list.locator(".round").count(),10);
  const current=list.locator('[aria-current="true"]');
  assert.match(await current.innerText(),/中午想找个清静/);
  assert.doesNotMatch(await list.innerText(),/不展示的活动|\*\*/);
  assert.equal(await list.locator(".map-checkpoint").count(),1);
  await shot(page,"map-rounds");
  const searchY=(await input.boundingBox()).y;
  await list.evaluate(el=>el.scrollTop=el.scrollHeight);
  assert.equal((await input.boundingBox()).y,searchY);
  await input.fill("附近");
  assert.equal(await list.locator(".round").count(),3);
  assert.ok(await list.locator("mark").count()>=4);
  await shot(page,"map-filter");
  await input.fill("没有这个词");
  assert.equal(await list.locator(".round").count(),0);
  await page.locator("#findCurrent").tap();
  assert.equal(await input.inputValue(),"");
  assert.equal(await current.evaluate(el=>el===document.activeElement),true);
  await page.locator("#findClose").tap();
  assert.equal(await page.locator("#history").evaluate(el=>el.scrollTop),y);
  await page.locator("#openIndex").tap();
  await input.fill("附近的站点");
  await input.press("Enter");
  await page.locator("article.user.found").waitFor();
  assert.match(await page.locator("article.user.found").innerText(),/地铁/);
  assert.equal(calls.some(c=>c.includes("cursor=")),false);
  await page.locator("#openIndex").tap();
  await page.locator("#findOlder").tap();
  await list.getByText("步道示意图.png").waitFor();
  assert.equal(await list.locator(".round").count(),11);
  assert.equal(calls.filter(c=>c.includes("cursor=")).length,1);
  await list.locator(".map-checkpoint").tap();
  await page.locator("#messages > .compaction.found").waitFor();
  assert.equal(await page.locator("#text").inputValue(),"未发送的行程");
  assert.ok(!calls.some(c=>c.includes("/file?") || c.startsWith("POST ")));
  assert.equal(await page.evaluate(()=>JSON.stringify(localStorage).includes("地铁")),false);
});

test("conversation map exits never refocus the draft, even briefly when jumping to a message",async t=>{
  const {page,calls}=await mobile(t,{thread:one,width:393,height:676,api:path=>
    path.endsWith(one)?{json:head("周末沿湖走。\n\n".repeat(30))}:undefined});
  const field=page.locator("#text"), dialog=page.locator("#findDialog"), toggle=page.locator("#openIndex");
  await page.locator("#messages article").last().waitFor();
  await page.emulateMedia({reducedMotion:"reduce"});
  await field.fill("先留着这段草稿");
  // Closing a dialog can briefly focus the textarea before the jump focuses history.
  // Even that transient focus is enough to summon a phone keyboard.
  await field.evaluate(el=>{
    window.draftFocuses=0;
    el.addEventListener("focus",()=>window.draftFocuses++);
  });
  for (const exit of ["close","round","search","escape","swipe","toggle","draft"]) {
    await field.focus();
    if (exit==="swipe") await touchScroll(page,[313,268],[-210,0]);
    else await toggle.tap();
    await dialog.waitFor();
    assert.equal(await page.evaluate(()=>document.activeElement.id),"findHeading");
    await page.evaluate(()=>window.draftFocuses=0);
    if (exit==="close") await page.locator("#findClose").tap();
    if (exit==="round") await dialog.locator(".round").first().tap();
    if (exit==="search") {
      await page.locator("#findQuery").fill("沿湖");
      await page.locator("#findQuery").press("Enter");
    }
    if (exit==="escape") await page.keyboard.press("Escape");
    if (exit==="swipe") await touchScroll(page,[66,254],[220,0]);
    if (exit==="toggle") await toggle.tap();
    if (exit==="draft") await field.tap();
    await dialog.waitFor({state:"hidden"});
    const [hits,active]=await page.evaluate(()=>[window.draftFocuses,document.activeElement.id]);
    assert.equal(hits,exit==="draft"?1:0,exit);
    assert.equal(active==="text",exit==="draft",exit);
    assert.equal(await field.inputValue(),"先留着这段草稿");
  }
  assert.ok(!calls.some(c=>c.startsWith("POST ")));
});

test("conversation map separates turns from steering and retains the prompt across checkpoints",async t=>{
  const data=head("先检查入口。"), row=data.turns[0];
  row.messages.push(
    {id:"reply",role:"user",text:"问题和回答",questionReplies:[{question:"你用哪种设备？",answer:"手机"}]},
    {id:"guide",role:"user",text:"顺便检查横屏"},
    {id:"part",role:"codex",text:"正在测量宽度。"},
    {id:"c",role:"compaction",text:"上下文已压缩",state:"completed"},
    {id:"last",role:"codex",text:"横屏下也能切换。"});
  data.turns.push({id:"previous",status:"completed",messages:[
    {id:"q",role:"user",text:"从哪里开始？"},
    {id:"c",role:"compaction",text:"上下文已压缩",state:"completed"},
    {id:"a",role:"codex",text:"从侧边栏开始。"}]},
    {id:"partial",status:"completed",messages:[
      {id:"c",role:"compaction",text:"上下文已压缩",state:"completed"},
      {id:"a",role:"codex",text:"沿湖向东。"}]});
  for (const turn of data.turns) for (const msg of turn.messages) msg.files=[];
  const {page,calls}=await mobile(t,{thread:one,width:360,height:680,api:p=>p.endsWith(one)?{json:data}:undefined});
  const map=page.locator("#findDialog"), list=map.locator("#findResults"), query=map.locator("#findQuery");
  const draft=page.locator("#text"), toggle=page.locator("#openIndex");
  await page.locator("#messages [data-message-key=\"turn-1/guide\"]").waitFor();
  await draft.fill("继续填写");
  const box=await draft.boundingBox();
  await toggle.tap();
  assert.deepEqual(await draft.boundingBox(),box);
  assert.equal(await map.evaluate(el=>el.matches(":modal")),false);
  assert.equal(await list.locator(".map-checkpoint").count(),3);
  assert.equal(await list.locator(".map-main").count(),2);
  assert.equal(await list.locator(".map-guide").count(),1);
  assert.equal(await list.locator(".map-answer").count(),1);
  assert.equal(await map.locator("#mapMainCount").innerText(),"2");
  assert.equal(await map.locator("#mapGuideCount").innerText(),"1");
  assert.equal(await map.locator("#mapCount").textContent(),"");
  assert.equal(await list.getByText("Codex",{exact:true}).count(),0);
  assert.match(await list.locator(".map-reply").innerText(),/沿湖向东/);
  assert.match(await list.locator('[aria-current=true]').innerText(),/顺便检查横屏/);
  assert.match(await map.locator("#findStatus").textContent(),/2 轮.*1 条引导.*3 处压缩/);
  await map.getByRole("button",{name:"正式消息"}).tap();
  assert.equal(await list.locator(".round").count(),2);
  assert.match(await list.innerText(),/从侧边栏开始/);
  await query.fill("横屏下");
  assert.equal(await list.locator(".round").count(),0);
  await map.getByRole("button",{name:"引导消息"}).tap();
  assert.equal(await list.locator(".map-guide mark").innerText(),"横屏下");
  assert.equal(await map.locator("#mapCount").innerText(),"1 / 1");
  await list.locator(".map-guide").tap();
  await page.locator("article.user.found",{hasText:"顺便检查横屏"}).waitFor();
  await toggle.tap();
  await map.getByRole("button",{name:"正式消息"}).tap();
  await map.locator("#findCurrent").tap();
  assert.equal(await list.locator(".map-guide").count(),1);
  await toggle.tap();
  assert.ok(await map.isHidden());
  await toggle.tap();
  await page.keyboard.press("Escape");
  assert.ok(await map.isHidden());
  await toggle.tap();
  await draft.tap();
  assert.ok(await map.isHidden());
  assert.equal(await draft.inputValue(),"继续填写");
  assert.ok(!calls.some(c=>c.startsWith("POST ")));
});

test("conversation map supports cancelled peeks, read-only mode, dark theme and an optional left swipe",async t=>{
  const data={...head(),next:"old",turns:Array.from({length:55},(_,i)=>({
    id:"turn-"+i,status:"completed",messages:[
      {id:"q",role:"user",text:"第 "+(55-i)+" 天的行程",files:[]},
      {id:"a",role:"codex",text:"留一段自由活动的时间。",files:[]}]
  }))};
  const {page,calls}=await mobile(t,{thread:one,width:320,height:568,colorScheme:"dark",api:path=>{
    if (path==="/api/auth") return {json:{csrf:"readonly",readOnly:true}};
    if (path.endsWith(one)) return {json:data};
  }});
  const dialog=page.locator("#findDialog"), list=page.locator("#findResults");
  await page.locator("#messages article").last().waitFor();
  await page.emulateMedia({reducedMotion:"reduce"});
  const client=await page.context().newCDPSession(page);
  const move=(type,x)=>client.send("Input.dispatchTouchEvent",{type,touchPoints:x==null?[]:[{x,y:285}]});
  try {
    await move("touchStart",255);await move("touchMove",125);
    await page.waitForFunction(()=>document.querySelector("#findDialog").hasAttribute("data-peek"));
    assert.ok(await dialog.evaluate(el=>el.inert && !el.open && el.getBoundingClientRect().x>60));
    await move("touchMove",245);await move("touchEnd");
    await dialog.waitFor({state:"hidden"});
    await move("touchStart",255);await move("touchMove",122);await move("touchCancel");
    await dialog.waitFor({state:"hidden"});
  } finally { await client.detach(); }
  assert.equal(await list.locator(".round").count(),0);
  await touchScroll(page,[249,264],[-133,0]);
  await dialog.waitFor();
  assert.equal(await list.locator(".round").count(),55);
  assert.match(await list.locator("[aria-current=true]").innerText(),/第 55 天/);
  assert.ok(await list.evaluate(el=>el.scrollTop>0 && el.scrollWidth<=el.clientWidth));
  await shot(page,"map-night");
  await page.setViewportSize({width:320,height:334});
  await page.locator("#findQuery").fill("第 4 天");
  assert.equal(await list.locator(".round").count(),1);
  assert.ok(await list.evaluate(el=>el.clientHeight>=56));
  await page.locator("#findClose").tap();
  await page.setViewportSize({width:320,height:568});
  await page.locator("#openDrawer").tap();
  await page.locator("#watchSettings").tap();
  await page.locator("#appearance summary").tap();
  await page.getByLabel("左滑打开会话地图").selectOption("off");
  await page.locator("#watchClose").tap();
  await page.reload();
  await page.locator("#messages article").last().waitFor();
  assert.equal(await page.locator("#mapSwipe").inputValue(),"off");
  await touchScroll(page,[233,218],[-142,0]);
  assert.ok(await dialog.isHidden());
  await page.locator("#openIndex").tap();
  await dialog.waitFor();
  await touchScroll(page,[72,230],[175,0]);
  await dialog.waitFor({state:"hidden"});
  assert.ok(!calls.some(c=>c.startsWith("POST ") || c.includes("cursor=")));
});

test("structured answers stay distinct from ordinary messages, copy their original text and appear in the map",async t=>{
  const data=head("点一下小回复，左下角会出现复制图标。"), turn=data.turns[0];
  const question="你说的「选中效果」主要指哪一处？", answer="点一下聊天里的小回复，显示复制按钮时";
  const row=turn.messages[0];
  row.questionReplies=[{question,answer}];
  row.text=question+"\n我的回答是 "+answer;
  data.title="聊天界面调整";
  turn.status="inProgress";
  turn.messages.push({id:"mark",role:"compaction",state:"completed",text:"上下文已压缩",files:[]},
    {id:"more",role:"codex",text:"再检查长回复和大字号下的显示。",files:[]});
  const {page}=await mobile(t,{thread:one,width:390,height:742,api:p=>p.endsWith(one)?{json:data}:undefined,
    init:()=>Object.defineProperty(navigator,"clipboard",{value:{writeText:async text=>window.copied=text}})});
  const card=page.locator("article.user .question-reply");
  await card.waitFor();
  assert.equal(await card.locator("dt").textContent(),question);
  assert.equal(await card.locator("dd").textContent(),answer);
  assert.equal(await card.locator(".answer-title").textContent(),"已回答提问");
  assert.doesNotMatch(await card.innerText(),/我的回答是/);
  await shot(page,"question-idle");
  await page.locator("article.codex .message").first().tap();
  await shot(page,"question-answer");
  await card.dispatchEvent("contextmenu");
  await page.locator("#replySheet").getByRole("button",{name:"复制消息",exact:true}).tap();
  assert.equal(await page.evaluate(()=>window.copied),row.text);
  await page.locator("#openIndex").tap();
  await page.locator("#findQuery").fill("复制按钮时");
  const result=page.locator("#findResults .round");
  assert.equal(await result.count(),1);
  assert.match(await result.innerText(),/已回答 · 你说的/);
  await result.tap();
  await page.locator("article.user.found").waitFor();
  row.questionReplies.push({question:"还要展示什么？",answer:"多行说明\n还有 \\(x^2\\) 和 <em>原文</em>"});
  row.text+="\n\n还要展示什么？\n我的回答是 "+row.questionReplies[1].answer;
  await page.locator("#refresh").tap();
  await card.locator(".katex").waitFor();
  assert.equal(await card.locator("dd").count(),2);
  assert.equal(await card.locator("em").count(),0);
  delete row.questionReplies;
  await page.locator("#refresh").tap();
  await card.waitFor({state:"detached"});
  assert.match(await page.locator("article.user .message").innerText(),/我的回答是/);
});

test("Chinese math renders locally in blocks, aligned rows and prose while copy keeps the exact TeX",async t=>{
  const raw=String.raw`由两种状态的定义可得

\[
\begin{aligned}
V&=g &&\text{（声音已嫁接）}\\
H&=n_A=1-g &&\text{（声音未嫁接）}
\end{aligned}
\]

因此
\[
\boxed{V+H=1}
\]

代入 \(g=0\)，得 \((V,H)=(0,1)\)，**先放再接，空而有声。**

代入 \(g=1\)，得 \((V,H)=(1,0)\)，**先接再放，有物无声。**`;
  const data=head(raw), row=data.turns[0].messages[0];
  data.title="两种状态的关系";
  row.text="这两个量满足什么关系？";
  const {page}=await mobile(t,{thread:one,width:390,height:810,api:p=>p.endsWith(one)?{json:data}:undefined,
    init:()=>Object.defineProperty(navigator,"clipboard",{value:{writeText:async text=>window.copied=text}})});
  const body=page.locator("article.codex .message");
  await body.waitFor();
  assert.equal(await body.locator(".math-inline .katex").count(),4);
  assert.equal(await body.locator(".math-block .katex-display").count(),2);
  assert.equal(await body.locator("math").count(),6);
  assert.equal(await body.locator("strong").count(),2);
  assert.match(await body.locator(".katex-html").first().textContent(),/声音未嫁接/);
  assert.equal(await body.locator(".katex-error").count(),0);
  await shot(page,"math-example");
  await page.locator("article.codex .msg-tools .copy").tap();
  assert.equal(await page.evaluate(()=>window.copied),raw);
  await page.setViewportSize({width:320,height:625});
  await page.evaluate(()=>document.body.style.setProperty("--reading-size","22px"));
  assert.ok(await body.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  const line=body.locator(".math-block").first();
  assert.ok(await line.evaluate(el=>el.scrollWidth>el.clientWidth+1));
  await line.evaluate(el=>el.scrollIntoView({block:"center"}));
  const p=await line.boundingBox();
  await touchScroll(page,[p.x+p.width-24,p.y+p.height/2],[-135,0]);
  await page.waitForFunction(()=>document.querySelector(".math-block").scrollLeft>0);
  assert.ok(await page.locator("#findDialog").isHidden());
});

test("math respects code, currency, escaped delimiters, tables, plain messages, lists and partial replies",async t=>{
  const data=head([
    "# 结论 **\\(x^2\\)**","> \\(a_1\\)","- $x$","- $y$","",
    "| 等式 | 单位 |","| --- | --- |","| $|a|=1$ | 米 |","",
    "$$\\frac{1}{2}$$","","\\begin{equation}b+c=d\\end{equation}","",
    "示例 `\\(no\\)`、\\$20、$10 至 $35 和 \\\\(不要转换\\\\)。","",
    "```txt","$$x+y$$","\\(literal\\)","```","",
    "\\(\\unknowncommand{oops}\\) 后面 \\(z^2\\)","",
    "还在输入 \\[a+b"
  ].join("\n"));
  const msgs=data.turns[0].messages;
  msgs[0].text="求 \\(x\\)，保留 `$100`";
  msgs.splice(1,0,{id:"plan",role:"plan",files:[],text:"先计算 \\(a+b\\)"});
  const {page}=await mobile(t,{thread:one,width:360,height:730,colorScheme:"dark",
    api:p=>p.endsWith(one)?{json:data}:undefined});
  const body=page.locator("article.codex .message");
  await body.waitFor();
  for (const parent of ["article.user","article.plan","h3 strong","blockquote","td"]) {
    assert.equal(await page.locator("#messages "+parent+" .katex").count(),1,parent);
  }
  assert.equal(await body.locator("td").count(),2);
  assert.equal(await body.locator("li .katex").count(),2);
  assert.equal(await body.locator("code .katex, pre .katex").count(),0);
  assert.equal(await body.locator("pre").textContent(),"$$x+y$$\n\\(literal\\)");
  assert.equal(await body.locator(".katex").count(),8);
  assert.ok((await body.textContent()).includes("$10 至 $35"));
  assert.ok((await body.textContent()).includes("\\(\\unknowncommand{oops}\\)"));
  assert.ok((await body.textContent()).includes("\\[a+b"));
  assert.ok(!(await body.textContent()).includes("\uE002"));
  msgs.at(-1).text+="\\]";
  await page.locator("#refresh").tap();
  await body.locator(".katex").nth(8).waitFor();
});

test("math works in live questions and choices, keeps exact values and ignores external commands",async t=>{
  const current=waitingPage(), writes=[];
  const [q]=current.actions[0].questions;
  q.title="选择 \\(g\\) 的值";
  q.options[0]={label:"\\(g=0\\)",description:"即 \\(V=0\\)"};
  const message=current.turns[0].messages[1];
  message.text="选哪个值？\n- $x^2$\n- $y$\n\n~~~math\n\\sqrt{2}\n~~~\n\n"+
    "\\(\\href{https://example.invalid/link}{link}\\) "+
    "\\(\\includegraphics{https://example.invalid/pixel}\\) "+
    "\\(\\htmlClass{outside}{x}\\) \\(\\def\\a{\\a}\\a\\)";
  const {page}=await mobile(t,{thread:one,width:360,height:775,api(path,req){
    if (path.endsWith(one)) return {json:current};
    if (path.endsWith("/respond")) {
      writes.push(req.postDataJSON());
      current.actions=[];
      return {json:{status:"resolved"}};
    }
  }});
  await page.locator("#actionCards .katex").waitFor();
  const body=page.locator("article.codex .message");
  assert.equal(await body.locator(".math-block .katex").count(),1);
  assert.equal(await body.locator(".outside,a,img,iframe").count(),0);
  assert.equal(await body.locator(".reply-choice .katex").count(),2);
  await body.locator(".reply-choice").first().tap();
  assert.equal(await page.locator("#text").inputValue(),"$x^2$");
  await page.locator("#actionCards button").tap();
  assert.equal(await page.locator("#actionFields .katex").count(),3);
  await page.locator("#actionFields input").first().tap();
  await page.locator("#actionFields textarea:visible").fill("明早");
  await page.locator("#actionButtons button").first().tap();
  await page.getByText("原请求已结束",{exact:false}).first().waitFor();
  assert.equal(writes[0].values.route,"\\(g=0\\)");
});

test("brief replies reveal only their own copy control, preserve it on updates and keep the final toolbar",async t=>{
  const data=head("第一条进度");
  const messages=data.turns[0].messages;
  messages.push({id:"m2",role:"codex",files:[],text:"第二条进度\n\n```txt\n这段代码\n```"},
    {id:"m3",role:"codex",files:[],text:"最终的答复"});
  const {page}=await mobile(t,{thread:one,width:390,height:844,api:p=>p.endsWith(one)?{json:data}:undefined,
    init:()=>Object.defineProperty(navigator,"clipboard",{value:{writeText:async text=>window.copied=text}})});
  const cards=page.locator("article.codex"), first=cards.first().locator(".message"), second=cards.nth(1).locator(".message");
  const copies=cards.locator(".msg-tools .copy");
  await first.waitFor();
  assert.equal(await copies.count(),3);
  assert.equal(await cards.locator(".msg-tools .copy:visible").count(),1);
  assert.ok(await copies.last().isVisible());
  const before=await first.boundingBox();
  await first.tap();
  assert.deepEqual(await first.boundingBox(),before);
  const copyBox=await copies.first().boundingBox();
  assert.ok(copyBox.y>=before.y+before.height-1);
  assert.equal(copyBox.x,(await copies.last().boundingBox()).x);
  assert.equal(await copies.first().evaluate(el=>getComputedStyle(el).fontSize),"0px");
  await checkTouchTargets(copies.first());
  assert.ok(await copies.first().isVisible());
  assert.ok(await copies.nth(1).isHidden());
  await copies.first().tap();
  assert.equal(await page.evaluate(()=>window.copied),"第一条进度");
  assert.ok(await copies.first().isVisible());
  messages[1].text+="，刚刚更新";
  await page.locator("#refresh").tap();
  await first.getByText("第一条进度，刚刚更新").waitFor();
  assert.ok(await copies.first().isVisible());
  await copies.first().tap();
  assert.equal(await page.evaluate(()=>window.copied),messages[1].text);
  await first.tap();
  assert.ok(await copies.first().isHidden());
  await second.getByRole("button",{name:"复制代码"}).tap();
  assert.equal(await page.evaluate(()=>window.copied),"这段代码");
  assert.ok(await copies.nth(1).isHidden());
  await second.press("Enter");assert.ok(await copies.nth(1).isVisible());
  await second.press("Space");assert.ok(await copies.nth(1).isHidden());
  await first.evaluate(el=>{window.getSelection().selectAllChildren(el);el.click();window.getSelection().removeAllRanges();});
  assert.ok(await copies.first().isHidden());
  await cards.last().locator(".message").tap();
  assert.ok(await copies.last().isVisible());
});

test("a context checkpoint moves from active to completed in place and is searchable in the map",async t=>{
  const data=head("先整理已经确定的路线。");
  const turn=data.turns[0];turn.status="inProgress";
  const marker={id:"checkpoint",role:"compaction",state:"inProgress",text:"正在压缩上下文…",files:[]};
  turn.messages.push(marker);
  const {page}=await mobile(t,{thread:one,width:390,height:760,api:p=>p.endsWith(one)?{json:data}:undefined});
  const line=page.locator("#messages > .compaction");
  await line.waitFor();
  assert.match(await line.innerText(),/正在压缩/);
  assert.equal(await page.locator("#progress").innerText(),"正在压缩");
  assert.equal(await page.locator("article.codex .msg-tools .copy:visible").count(),0);
  await shot(page,"compacting");
  await page.locator("#openIndex").tap();
  await page.locator("#findQuery").fill("压缩");
  marker.state="completed";marker.text="上下文已压缩";
  turn.messages.push({id:"after",role:"codex",text:"继续核对沿途的换乘站。",files:[]});
  await page.evaluate(()=>manualRefresh());
  await page.waitForFunction(()=>document.querySelector("#messages > .compaction").dataset.state==="completed");
  assert.match(await page.locator("#findResults .map-checkpoint").innerText(),/已压缩/);
  await page.locator("#findClose").tap();
  assert.equal(await line.count(),1);
  assert.equal(await line.innerText(),"上下文已压缩");
  assert.equal(await page.locator("#progress").innerText(),"进行中");
  const first=page.locator("article.codex").first();
  await shot(page,"compacted");
  await first.locator(".message").tap();
  await shot(page,"compacted-copy");
  await first.locator(".message").tap();
  await page.reload();await line.waitFor();
  assert.equal(await line.innerText(),"上下文已压缩");
  assert.equal(await page.locator("article.codex .msg-tools .copy:visible").count(),0);
});

test("an active conversation reads as one reply, gives typing a full line and keeps both actions visible",async t=>{
  const data=head("下面是改动的地方。");
  const turn=data.turns[0];turn.status="inProgress";
  turn.messages.push({id:"cmd",role:"activity",text:"命令 3 次 · 文件操作 2 次",files:[]},
    {id:"last",role:"codex",text:"## 已完成的部分\n\n菜单样式。",files:[]});
  const {page}=await mobile(t,{thread:one,width:390,height:844,direct:true,api:p=>p.endsWith(one)?
    {json:{...data,canSteer:true,canInterrupt:true,model:"GPT-5.4",effort:"high",queued:true,
      queueItems:[{text:"先看图片",id:"q1",editable:true},{text:"保留原样",id:"q2",editable:true}]}}:undefined});
  await page.locator("#text").fill("把工具移到下一行");
  const title=page.getByRole("heading",{name:"已完成的部分"});
  await title.waitFor();
  assert.equal(await page.locator("#messages strong:visible").filter({hasText:/^Codex$/}).count(),1);
  assert.ok(await title.evaluate(el=>parseFloat(getComputedStyle(el).fontSize)>=21));
  const input=await page.locator("#text").boundingBox();
  assert.ok(input.width>=295);
  for (const button of ["#send","#steer"]) {
    const box=await page.locator(button).boundingBox();
    assert.ok(box.y>=input.y+input.height-1 && box.height>=44 && box.x+box.width<=390);
  }
  assert.equal(await page.locator("#queueToggle").getAttribute("aria-expanded"),"false");
  assert.match(await page.locator("#queue").innerText(),/先看图片/);
  assert.ok((await page.locator("#history").boundingBox()).height>=580);
  await page.locator("#queueToggle").tap();
  await page.getByRole("button",{name:/编辑第 2 条/}).waitFor();
  assert.equal(await page.locator("#text").inputValue(),"把工具移到下一行");
});

async function showSidebar(page,{projects=false,filters=false}={}) {
  await page.locator('#chat:not([data-screen="loading"]) #openDrawer').tap();
  await page.locator('#drawer[data-state="open"] #picker').waitFor();
  if(projects) await page.locator("#drawerProjects").tap();
  if(filters && await page.locator("#filterThreads").getAttribute("aria-expanded")!=="true")
    await page.locator("#filterThreads").tap();
}

test("switching from the drawer restores the first visible message even when the content above grows",async t=>{
  let longer=false;
  const {page}=await mobile(t,{thread:one,width:390,height:844,api:path=>{
    if(path.endsWith(one)){
      const data=head("本轮回答。\n\n".repeat(45));
      data.turns[0].messages[0].text=longer ? "已补充的说明。".repeat(35) : "原来的说明";
      return {json:data};
    }
    if(path.endsWith(two)) return {json:{...head("另一条内容"),title:rows[1].title}};
  }});
  const msg=page.locator("#messages article.codex"),text=page.locator("#text");
  await msg.waitFor();
  await text.fill("甲的草稿");
  await page.locator("#history").evaluate(e=>e.scrollTop=316);
  const y=await msg.evaluate(e=>e.getBoundingClientRect().top);
  await page.locator("#openDrawer").tap();
  await page.locator("#drawer [data-thread='"+two+"']").tap();
  await page.locator("#messages").getByText("另一条内容").waitFor();
  assert.equal(await text.inputValue(),"");
  await text.fill("乙的草稿");
  longer=true;
  await page.locator("#openDrawer").tap();
  await page.locator("#drawer [data-thread='"+one+"']").tap();
  await msg.waitFor();
  assert.equal(await text.inputValue(),"甲的草稿");
  assert.ok(Math.abs(await msg.evaluate(e=>e.getBoundingClientRect().top)-y)<2);
  await page.locator("#openDrawer").tap();
  await page.keyboard.press("Escape");
  await page.locator("#drawer").waitFor({state:"hidden"});
  assert.equal(new URL(page.url()).hash,"#"+one);
});

test("paired phone switches in the drawer, cancels safely and only polls after a lost reply",async t=>{
  let desktopMode="independent", checks=0;
  const posts=[];
  const {page}=await mobile(t,{thread:one,width:390,height:800,direct:true,api(path,req){
    if (path==="/api/auth") return {json:{csrf:"phone",readOnly:false,desktopMode,desktopSwitch:true}};
    if (path==="/api/threads") return {json:{desktopMode,threads:rows,next:null}};
    if (path==="/api/desktop/share") {
      if (req.method()==="POST") {
        assert.equal(req.headers()["x-csrf-token"],"phone");
        const body=req.postDataJSON();
        posts.push(body);
        if (body.prepare) return {json:{switchConfirm:"one-use",desktopMode}};
        return "abort";
      }
      if (++checks===1) return {json:{desktopMode,running:true,phase:"closing",message:"正在等待 Codex 正常退出…"}};
      desktopMode="shared";
      return {json:{desktopMode,phase:"shared"}};
    }
  }});
  const action=page.locator("#shareAction"), status=page.locator("#shareHint");
  await page.locator("#openDrawer").tap();
  await action.filter({hasText:"切换到共享后台"}).tap();
  await status.filter({hasText:"ChatGPT"}).waitFor();
  assert.equal(await page.locator("dialog[open]").count(),1);
  await shot(page,"phone-switch");
  await page.locator("#shareCancel").tap();
  assert.equal(posts.length,1);
  await action.tap();
  await status.filter({hasText:"保存草稿"}).waitFor();
  await page.locator("#drawerClose").tap();
  await page.locator("#openDrawer").tap();
  await action.filter({hasText:"切换到共享后台"}).tap();
  await action.filter({hasText:"确认关闭并切换"}).tap();
  await status.filter({hasText:"正常退出"}).waitFor();
  await page.locator("#desktopMode").filter({hasText:"共享后台"}).waitFor();
  assert.ok(await page.locator("#shareControl").isHidden());
  assert.deepEqual(posts,[{prepare:"independent"},{prepare:"independent"},{prepare:"independent"},{confirm:"one-use"}]);
  assert.equal(checks,2);
});

test("phone switch resumes progress on reload without another submission",async t=>{
  let desktopMode="independent", polls=0;
  const {page,calls}=await mobile(t,{thread:one,api(path,req){
    if (path==="/api/auth") return {json:{csrf:"phone",readOnly:false,desktopMode,desktopSwitch:true,switching:true}};
    if (path==="/api/threads") return {json:{desktopMode,threads:rows,next:null}};
    if (path==="/api/desktop/share") {
      assert.equal(req.method(),"GET");
      if (++polls===1) return {json:{desktopMode,running:true,message:"等待应用退出"}};
      desktopMode="shared";
      return {json:{desktopMode,phase:"shared"}};
    }
  }});
  await page.locator("#openDrawer").tap();
  await page.locator("#shareHint").filter({hasText:"等待应用退出"}).waitFor();
  await page.locator("#desktopMode").filter({hasText:"共享后台"}).waitFor();
  assert.equal(calls.filter(c=>c.startsWith("POST ")).length,0);
});

test("phone switch shows blockers inline and hides the action for read-only and shared devices",async t=>{
  let readOnly=false,desktopMode="independent";
  const {page}=await mobile(t,{thread:one,width:320,height:568,colorScheme:"dark",api(path,req){
    if(path==="/api/auth") return {json:{csrf:"phone",readOnly,desktopMode,desktopSwitch:true}};
    if(path==="/api/threads") return {json:{desktopMode,threads:rows,next:null}};
    if(path==="/api/desktop/share") {
      if (req.postDataJSON().prepare) return {json:{switchConfirm:"ok",desktopMode}};
      return {json:{desktopMode,phase:"failed",message:"检测到进行中的任务。请等回复完成再切换。"}};
    }
  }});
  await page.locator("#openDrawer").tap();
  await page.locator("#shareAction").tap();
  await page.locator("#shareCancel").waitFor();
  assert.ok(await page.locator("#shareControl").evaluate(e=>e.scrollWidth<=e.clientWidth));
  await shot(page,"switch-dark");
  await page.locator("#shareAction").tap();
  await page.locator("#shareHint").filter({hasText:"进行中的任务"}).waitFor();
  for (const mode of ["independent","shared"]) {
    readOnly=mode==="independent"; desktopMode=mode;
    await page.reload();
    await page.locator("#openDrawer").tap();
    await page.locator("#desktopMode").filter({hasText:readOnly?"独立后台":"共享后台"}).waitFor();
    assert.ok(await page.locator("#shareControl").isHidden());
  }
});

test("drawer shows the actual desktop backend, hides stale state and separates sends from unread",async t=>{
  let desktopMode="shared", sentAt=0;
  const now=Math.floor(Date.now()/1000);
  const {page}=await mobile(t,{thread:one,width:320,height:660,api(path){
    if (path==="/api/auth") return {json:{updates:true,readOnly:false,desktopMode}};
    if (path==="/api/threads") return {json:{desktopMode,next:null,threads:[
      {...rows[0],createdAt:now-800,updatedAt:now-250,replyAt:now-299,replyTurn:"turn-1"},
      {...rows[1],createdAt:now-799,updatedAt:now,replyAt:now-320,replyTurn:"old",sentAt}
    ]}};
  }});
  const drawer=page.locator("#drawer"), label=page.locator("#desktopMode");
  const order=()=>drawer.locator(".thread").evaluateAll(a=>a.map(b=>b.dataset.thread));
  await page.locator("#openDrawer").tap();
  await drawer.locator(".thread").first().waitFor();
  assert.equal(await label.innerText(),"共享后台");
  assert.deepEqual(await order(),[one,two]);
  await shot(page,"drawer-shared");
  sentAt=now-20;
  for (const [mode,name] of [["independent","独立后台"],["starting","启动中"],["stopped","未运行"],
                             ["missing","未安装"],["unknown","状态未知"],["shared","共享后台"]]) {
    desktopMode=mode;
    await page.locator("#refreshList").click();
    await label.filter({hasText:name}).waitFor();
    assert.equal(await label.innerText(),name);
    assert.ok(await label.evaluate(el=>el.getBoundingClientRect().right<=document.getElementById("refreshList").getBoundingClientRect().left));
    if (mode==="independent") await shot(page,"drawer-independent");
  }
  assert.deepEqual(await order(),[two,one]);
  assert.equal(await drawer.locator("[data-unread]").count(),0);
  await page.evaluate(()=>window.dispatchEvent(new Event("offline")));
  assert.equal(await label.innerText(),"状态未知");
  await page.evaluate(()=>window.dispatchEvent(new Event("online")));
  await label.filter({hasText:"共享后台"}).waitFor();
  await page.reload();
  await page.locator("#openDrawer").tap();
  await drawer.locator(".thread").first().waitFor();
  assert.deepEqual(await order(),[two,one]);
  assert.equal(await drawer.locator("[data-unread]").count(),0);
});

test("an accepted phone send moves above newer replies, including after a stale head poll",async t=>{
  let sentAt=0, reject=true;
  const now=Math.floor(Date.now()/1000);
  const {page}=await mobile(t,{thread:one,width:390,height:760,api(path,req){
    if(path==="/api/auth") return {json:{updates:true,readOnly:false,csrf:"test"}};
    if(path==="/api/threads") return {json:{desktopMode:"shared",threads:[
      {...rows[0],createdAt:now-900,replyAt:now-800,replyTurn:"turn-1",sentAt},
      {...rows[1],createdAt:now-700,replyAt:now-600,replyTurn:"turn-2"}
    ]}};
    if(path.endsWith("/send") && req.method()==="POST") {
      if(reject) return {status:400,json:{error:"这次没有发出"}};
      sentAt=now;
      return {json:{status:"accepted"}};
    }
    if(path.endsWith(one)) return {json:{...head(),replyAt:now-800,replyTurn:"turn-1"}};
  }});
  const first=async id=>{
    await page.locator("#openDrawer").tap();
    await page.locator("#drawer .thread").first().waitFor();
    assert.equal(await page.locator("#drawer .thread").first().getAttribute("data-thread"),id);
    assert.equal(await page.locator("#drawer [data-unread]").count(),0);
    await page.locator("#drawerClose").tap();
    await page.locator("#drawer[open]").waitFor({state:"detached"});
  };
  await first(two);
  await page.locator("#text").fill("请再检查一下时间");
  await page.locator("#send").tap();
  await page.getByText("这次没有发出",{exact:false}).first().waitFor();
  await first(two);
  reject=false;
  const refreshed=page.waitForResponse(r=>new URL(r.url()).pathname==="/api/threads" && sentAt>0);
  await page.locator("#send").tap();
  await refreshed;
  await first(one);
  await page.reload();
  await first(one);
});

test("drawer promotes final replies, animates visible moves and remembers unread dots",async t=>{
  let stage=0;
  const list=()=>[
    {...rows[0],createdAt:100,updatedAt:201,replyAt:201,replyTurn:"turn-1"},
    {...rows[1],createdAt:101,updatedAt:stage?401:180,replyAt:stage>1?301:180,replyTurn:stage>1?"new":"old",
      workState:stage===1?"inProgress":"completed"}
  ];
  const {page}=await mobile(t,{thread:one,width:390,height:760,api(path){
    if(path==="/api/auth") return {json:{updates:true,readOnly:false}};
    if(path==="/api/threads") return {json:{threads:list()}};
    if(path.endsWith(two)){
      const data=head("这里是最新的正式回复。");
      data.turns[0].id="new";data.title=rows[1].title;
      return {json:{...data,replyAt:301,replyTurn:"new"}};
    }
  }});
  const menu=page.locator("#openDrawer"), other=page.locator('.thread[data-thread="'+two+'"]');
  const order=()=>page.locator("#drawer .thread").evaluateAll(a=>a.map(b=>b.dataset.thread));
  await menu.tap();await other.waitFor();
  assert.deepEqual(await order(),[one,two]);
  assert.equal(await other.getAttribute("data-unread"),null);
  stage=1;
  await page.locator("#refreshList").click();
  await other.locator(".running").waitFor();
  assert.deepEqual(await order(),[one,two],"progress changed order");
  assert.equal(await menu.getAttribute("data-unread"),null);
  const clock=await page.context().newCDPSession(page);
  await clock.send("Animation.setPlaybackRate",{playbackRate:0});
  stage=2;
  await page.locator("#refreshList").evaluate(button=>button.click());
  await other.locator(".running").waitFor({state:"detached"});
  assert.deepEqual(await order(),[two,one]);
  assert.ok(await other.evaluate(el=>el.parentElement.getAnimations().some(a=>a.effect.getKeyframes().some(f=>f.transform))));
  assert.ok(await other.evaluate(el=>el.hasAttribute("data-unread")));
  assert.ok(await menu.evaluate(el=>el.hasAttribute("data-unread")));
  await clock.send("Animation.setPlaybackRate",{playbackRate:1});
  await shot(page,"unread");
  await page.reload();
  await menu.tap();await other.waitFor();
  assert.ok(await other.evaluate(el=>el.hasAttribute("data-unread")));
  await page.emulateMedia({reducedMotion:"reduce"});
  await page.locator("#drawerManage").tap();
  await page.getByRole("menuitemradio",{name:"按创建时间"}).tap();
  assert.equal(await other.evaluate(el=>el.parentElement.getAnimations().filter(a=>a.effect.getKeyframes().some(f=>f.transform)).length),0);
  await other.tap();
  await page.getByText("这里是最新的正式回复。").waitFor();
  await page.waitForFunction(()=>!document.getElementById("openDrawer").hasAttribute("data-unread"));
  await menu.tap();await other.waitFor();
  assert.equal(await other.getAttribute("data-unread"),null);
  assert.ok(!await page.evaluate(()=>JSON.stringify(localStorage).includes("最新的正式回复")));
});

test("mark all read includes filtered conversations, preserves drafts and requests, and recognizes the next turn",async t=>{
  let stage=0;
  const three=one.slice(0,-1)+"3", now=Math.floor(Date.now()/1000);
  const {page,calls}=await mobile(t,{thread:one,width:320,height:710,api(path){
    if(path==="/api/auth") return {json:quotaSession()};
    if(path==="/api/quota") return {json:{...quotaSample(),credits:{balance:"12345.6789",checkedAt:now}}};
    if(path==="/api/threads") return {json:{threads:[{...rows[0],updatedAt:now-600},
      {...rows[1],updatedAt:now,replyAt:stage?now:now-480,replyTurn:stage?"reply-"+stage:"old",attention:"question"},
      {id:three,title:"明天的安排",updatedAt:now-60,replyAt:stage?now-60:now-540,replyTurn:stage?"other":"first"}]}};
    if(path.endsWith(one))return {json:head("沿途安排。\n\n".repeat(80))};
  }});
  const menu=page.locator("#openDrawer"), mark=page.getByRole("button",{name:"全部已读"});
  const dots=page.locator("#threads .thread[data-unread]");
  await page.locator("#messages .codex").waitFor();
  await page.locator("#text").fill("回头再写");
  await page.locator("#history").evaluate(el=>el.scrollTop=0);
  await menu.tap();
  await page.locator("#drawer .thread").first().waitFor();
  assert.ok(await mark.isHidden());
  stage=1;
  await page.locator("#refreshList").tap();
  await mark.waitFor();
  assert.equal(await dots.count(),2);
  await checkTouchTargets(mark);
  await page.locator("#quotaButton").filter({hasText:"积分"}).waitFor();
  for (const width of [375,390,412,320]) {
    await page.setViewportSize({width,height:710});
    await page.evaluate(()=>document.documentElement.dataset.drawerWidth="74");
    assert.ok(await page.locator("#quotaButton").evaluate(b=>b.scrollWidth<=b.clientWidth+1 &&
      [...b.children].every(line=>line.clientHeight<=parseFloat(getComputedStyle(line).lineHeight)+1)),String(width));
  }
  assert.ok(await mark.evaluate(b=>b.getBoundingClientRect().left>=document.getElementById("quotaButton").getBoundingClientRect().right));
  await shot(page,"mark-all-read");
  await page.locator("#search").fill("明天");
  assert.equal(await dots.count(),1);
  const posts=()=>calls.filter(c=>c.startsWith("POST"));
  const before=posts();
  await mark.tap();
  assert.equal(await dots.count(),0);
  assert.ok(await mark.isHidden());
  assert.equal(await menu.getAttribute("data-unread"),null);
  assert.equal(await page.locator("#readResult").textContent(),"已将 2 个会话标为已读");
  assert.equal(await page.locator("#search").inputValue(),"明天");
  await page.locator("#clearSearch").tap();
  await page.locator("#drawerPending").tap();
  assert.equal(await page.locator("#drawerCount").textContent(),"1");
  assert.equal(await page.locator("#threads .thread").getAttribute("data-thread"),two);
  assert.equal(await dots.count(),0);
  assert.deepEqual(posts(),before);
  await page.locator("#drawerClose").tap();
  await page.locator("#drawer").waitFor({state:"hidden"});
  assert.equal(await page.locator("#text").inputValue(),"回头再写");
  assert.equal(await page.locator("#history").evaluate(el=>el.scrollTop),0);
  await page.reload();
  await menu.tap();
  await page.locator("#threads .thread").first().waitFor();
  assert.ok(await mark.isHidden());
  stage=2; // Same completion time with a new turn ID.
  await page.locator("#refreshList").tap();
  await mark.waitFor();
  assert.equal(await dots.getAttribute("data-thread"),two);
});

test("mark all read works from the desktop rail and updates a second tab",async t=>{
  let done=false;
  const {page}=await mobile(t,{width:1200,height:820,touch:false,thread:one,api(path){
    if(path==="/api/threads") return {json:{threads:[rows[0],
      {...rows[1],replyAt:done?500:200,replyTurn:done?"new":"old"}]}};
  }});
  const mark=page.locator("#markAllRead");
  await page.locator("#threads .thread").first().waitFor();
  done=true;
  await page.locator("#refreshList").click();
  await mark.waitFor();
  const other=await page.context().newPage();
  other.setDefaultTimeout(4000);
  await other.goto(origin+"/#"+one);
  await other.locator("#markAllRead").waitFor();
  await page.bringToFront();
  await mark.focus();
  await page.keyboard.press("Enter");
  await other.locator("#markAllRead").waitFor({state:"hidden"});
  assert.equal(await other.locator("#threads [data-unread]").count(),0);
  assert.equal(await page.evaluate(()=>document.activeElement.id),"drawerClose");
});

test("a reply below the reading position stays unread until the reader reaches it",async t=>{
  let done=false;
  const data=head("沿途的安排。\n\n".repeat(70));
  data.turns[0].status="inProgress";
  const {page}=await mobile(t,{thread:one,width:390,height:780,api(path){
    const stamp=done?{replyAt:221,replyTurn:"turn-1"}:{};
    if(path==="/api/auth")return {json:{updates:true,readOnly:false}};
    if(path==="/api/threads")return {json:{threads:[{...rows[0],...stamp}]}};
    if(path.endsWith(one))return {json:{...data,...stamp}};
  }});
  await page.locator(".codex").first().waitFor();
  await page.locator("#threads .thread").first().waitFor({state:"attached"});
  await page.locator("#history").evaluate(el=>el.scrollTop=0);
  await page.locator("#jumpBottom").waitFor();
  data.turns[0].status="completed";
  data.turns[0].messages.push({id:"final",role:"codex",text:"最新的正式结论。",files:[],at:221});
  done=true;
  await page.locator("#refresh").evaluate(b=>b.click());
  const badge=page.locator("#openDrawer[data-unread]");
  await badge.waitFor();
  await page.waitForTimeout(420);
  assert.ok(await badge.isVisible());
  await page.locator("#latest").tap();
  await badge.waitFor({state:"detached"});
});

test("a closed drawer receives conditional status changes before the next open and pauses offscreen",async t=>{
  let version=0;
  const headers=[];
  const {page,calls}=await mobile(t,{last:one,width:393,height:720,api(path,req){
    if (path==="/api/auth") return {json:{updates:true,readOnly:false}};
    if (path==="/api/threads") {
      headers.push(req.headers());
      if (req.headers()["if-none-match"]==='"v'+version+'"') return {status:304};
      const another={...rows[1],workState:"inProgress"};
      if (version===1) another.attention="question";
      if (version===2) another.workState="completed";
      return {json:{threads:[rows[0],another],next:"older"},headers:{ETag:'"v'+version+'"'}};
    }
  }});
  const other=page.locator('.thread[data-thread="'+two+'"]'),drawer=page.locator("#drawer");
  const visibility=hidden=>page.evaluate(hidden=>{
    Object.defineProperty(document,"hidden",{value:hidden,configurable:true});
    document.dispatchEvent(new Event("visibilitychange"));
  },hidden);
  await page.locator("#messages .codex").waitFor();
  await page.locator("#text").fill("不丢失的草稿");
  await page.locator("#openDrawer").tap();
  await other.locator(".running").waitFor();
  await page.locator("#drawerClose").tap();
  await drawer.waitFor({state:"hidden"});
  version=1;
  await other.locator(".attention").waitFor({state:"attached",timeout:8500});
  assert.ok(await drawer.isHidden());
  assert.equal(headers.length,2);
  assert.equal(headers[1]["if-none-match"],'"v0"');
  assert.equal(headers[1]["a-im"],"roamdeck");
  await page.locator("#openDrawer").tap();
  assert.match(await other.innerText(),/可回答/);
  assert.equal(headers.length,2,"opening a fresh list should not fetch again");
  await page.locator("#drawerClose").tap();
  await drawer.waitFor({state:"hidden"});
  await visibility(true);
  version=2;
  await page.waitForTimeout(5250);
  assert.equal(headers.length,2);
  await visibility(false);
  await other.locator(".attention").waitFor({state:"detached"});
  assert.equal(headers.length,3);
  assert.equal(headers[2]["if-none-match"],'"v1"');
  assert.equal(await other.locator(".running").count(),0);
  assert.equal(await page.locator("#text").inputValue(),"不丢失的草稿");
  assert.ok(!calls.some(c=>c.startsWith("POST ") || c.includes("cursor=")));
});

test("a slow drawer cannot overwrite a newer reply, block the open conversation or send a duplicate read",async t=>{
  let release,reads=0,changes=0;
  const delay=new Promise(done=>release=done);
  const {page,calls}=await mobile(t,{thread:one,api:async path=>{
    if(path==="/api/auth") return {json:{updates:true,readOnly:false}};
    if(path==="/api/threads") {
      if (++reads===1) {
        await delay;
        return {json:{threads:[{...rows[0],title:"旧标题",workState:"inProgress"},rows[1]],next:null}};
      }
      return {status:503,json:{error:"列表慢"}};
    }
    if (path.endsWith(one)) {
      const info=head();
      if (++changes===1) info.turns[0].status="inProgress";
      else info.title="完成后的标题";
      return {json:info};
    }
  }});
  try {
    await page.locator("#messages .codex").waitFor();
    await page.waitForFunction(()=>document.querySelector("#refreshList").disabled);
    await page.locator("#text").fill("保留");
    await page.locator("#refresh").tap();
    await page.locator("#title",{hasText:"完成后的标题"}).waitFor();
    await page.locator("#openDrawer").tap();
    assert.equal(reads,1);
  } finally {release();}
  const current=page.locator('#drawer .thread[aria-current="page"]');
  await current.waitFor();
  assert.match(await current.innerText(),/完成后的标题/);
  assert.equal(await current.locator(".running").count(),0);
  await page.locator("#drawerClose").tap();
  await page.locator("#drawer").waitFor({state:"hidden"});
  await page.evaluate(()=>window.dispatchEvent(new Event("online")));
  await page.waitForFunction(()=>document.querySelector("#listState").dataset.disconnected==="true");
  assert.equal(reads,2);
  assert.equal(await page.locator("#text").inputValue(),"保留");
  assert.equal(await page.locator("#progress").innerText(),"本轮已完成");
  assert.ok(await page.locator("#send").isEnabled());
  assert.ok(!calls.some(c=>c.startsWith("POST ")));
});

test("conversation drawer peeks at other work without leaving the transcript or losing a draft",async t=>{
  const {page,calls}=await mobile(t,{thread:one,api:async path=>{
    if(path==="/api/auth") return {json:{csrf:"demo",updates:true,readOnly:false}};
    if(path==="/api/threads") return {json:{threads:[rows[0],{...rows[1],attention:"question"}],next:null}};
    if(path.endsWith(one)) return {json:head("这是一行很长的回答。\n\n".repeat(40))};
  }});
  await page.locator("#messages .codex").waitFor();
  await page.locator("#text").fill("只保留在当前会话");
  const history=page.locator("#history");
  await history.evaluate(el=>el.scrollTop=180);
  const listReads=()=>calls.filter(v=>v==="GET /api/threads").length;
  await page.locator('#drawer .thread-meta .attention').waitFor({state:"attached"});
  assert.equal(listReads(),1,"a direct chat prepares its sidebar after the transcript loads");
  await page.getByRole("button",{name:"打开侧边栏"}).tap();
  const drawer=page.getByRole("dialog",{name:"会话侧边栏"});
  await drawer.getByText(rows[1].title).waitFor();
  assert.equal(listReads(),1);
  assert.equal(await drawer.locator('[aria-current="page"] .thread-name').innerText(),rows[0].title);
  assert.match(await drawer.locator('[aria-current="page"]').innerText(),/草稿/);
  await drawer.getByRole("button",{name:/待处理/}).tap();
  assert.deepEqual(await drawer.locator(".thread-name").allTextContents(),[rows[1].title]);
  await page.touchscreen.tap(346,355);
  await drawer.waitFor({state:"hidden"});
  assert.equal(new URL(page.url()).hash,"#"+one);
  assert.equal(await history.evaluate(el=>el.scrollTop),180);
  assert.equal(await page.locator("#text").inputValue(),"只保留在当前会话");
  assert.equal(calls.filter(v=>v.endsWith(one)).length,1);
  await page.locator("#openDrawer").tap();
  await drawer.getByRole("button",{name:"最近",exact:true}).tap();
  await drawer.getByText(rows[0].title).tap();
  await drawer.waitFor({state:"hidden"});
  assert.equal(await history.evaluate(el=>el.scrollTop),180);
  assert(!calls.some(v=>v.startsWith("POST ")));
});

test("drawer focus rings follow keyboard input and stay off after switching to a tap or swipe",async t=>{
 const {page:p}=await mobile(t,{thread:one,width:390,height:844,direct:true});
 await p.locator("#messages .codex .note-start").waitFor();
 const report=async name=>{
   const [id,ring]=await p.evaluate(()=>[document.activeElement.id,getComputedStyle(document.activeElement).outlineStyle]);
   assert.equal(id,name.startsWith("open") ? "drawerClose" : "openDrawer");
   assert.equal(ring,name.includes("keyboard") ? "solid" : "none",name);
   await shot(p,name);
 };
 for(const mode of ['tap','keyboard','tap2','swipe','keyboard2']){
  if(mode.startsWith('tap'))await p.tap("#openDrawer");
  else if(mode==='swipe'){
   const session=await p.context().newCDPSession(p);
   for(const [i,x] of [12,38,85,160,235,296,331,0].entries())await session.send("Input.dispatchTouchEvent",{type:i===0?"touchStart":x?"touchMove":"touchEnd",touchPoints:x?[{x,y:291}]:[]});
  }else{await p.locator("#openDrawer").focus();await p.keyboard.press("Enter")}
  await p.locator('#drawer[data-state=open]').waitFor();
  await report('open-'+mode);
  if(mode.startsWith('keyboard'))await p.keyboard.press("Escape");
  else await p.tap(mode==='tap2'?'#drawerClose':'#drawerShade',{position:mode==='tap2'?{x:12,y:18}:{x:378,y:400}});
  await p.locator('#drawer').waitFor({state:'hidden'});await report("closed-"+mode);
 }
});

test("swipe right for the drawer, left for the conversation map, and return without crossing panels",async t=>{
  const {page,calls}=await mobile(t,{thread:one,width:320,height:568,api(path){
    if (path==="/api/auth") return {json:{csrf:"fixture",updates:true,readOnly:false}};
    if (path==="/api/threads") return {json:{threads:rows.map((row,i)=>({...row,project:"work",attention:i?"question":null})),
      sidebar:{projects:[{id:"work",name:"同名项目与区域".repeat(9)}],sections:[{id:"group",name:"项目",items:["p:work"]}]},next:null}};
    if (path.endsWith(one)) return {json:head("正文。\n\n".repeat(16))};
  }});
  const drawer=page.locator("#drawer");
  await page.locator(".codex .message").waitFor();
  const swipe = (x,to,y) => touchScroll(page,[x,y],[to-x,0]);
  await swipe(214,194,258);
  assert.ok(await drawer.isHidden());
  const map=page.locator("#findDialog");
  await page.waitForFunction(()=>!document.querySelector("#findDialog").hasAttribute("data-peek"));
  assert.ok(await map.isHidden());
  await swipe(245,125,258);
  assert.ok(await drawer.isHidden());
  await map.waitFor();
  assert.equal(await page.locator("#findHeading").innerText(),"会话地图");
  await swipe(72,222,278);
  await map.waitFor({state:"hidden"});
  assert.ok(await drawer.isHidden());
  await swipe(198,286,258);
  await drawer.waitFor();
  await page.locator("#drawerClose").tap();
  await swipe(140,251,258);
  await drawer.waitFor();
  await page.locator("#drawerClose").tap();
  await swipe(48,170,258);
  await drawer.waitFor();
  await page.locator("#drawerProjects").tap();
  await page.locator("#drawer [aria-current=page]").waitFor();
  await page.locator("#drawer [data-project=work]").tap();
  assert.ok(await page.locator("#drawer [aria-current=page]").isHidden());
  await page.locator("#drawerPending").tap();
  assert.equal(await drawer.locator(".thread").count(),1);
  assert.ok(await drawer.locator(".drawer-sheet").evaluate(el=>el.scrollWidth<=el.clientWidth && el.clientWidth<=innerWidth-44));
  await page.locator("#newChat").tap();
  await page.locator("#createClose").tap();
  assert.ok(await drawer.isVisible());
  await swipe(212,76,355);
  await drawer.waitFor({state:"hidden"});
  assert.equal(new URL(page.url()).hash,"#"+one);
  assert.ok(!calls.some(line=>line.startsWith("POST ")));
});

test("phase 1 drawer keeps 500 cached rows off the first move, reuses nodes and cancels without fetching",async t=>{
  const data=Array.from({length:500},(_,i)=>({id:one.slice(0,-4)+String(i+1).padStart(4,"0"),
    title:"会话 "+i,updatedAt:1800000000-i*60,project:"trip"}));
  const {page,calls}=await mobile(t,{thread:one,width:390,height:844,api(path){
    if(path==="/api/threads")return {json:{threads:data,next:null,sidebar:{
      projects:[{id:"trip",name:"周末"}],sections:[{id:"pinned",name:"置顶",items:["t:"+one]}]}}};
  }});
  const drawer=page.locator("#drawer"),list=drawer.locator("#threads");
  await page.locator("#openDrawer").tap();
  await list.locator(".thread").first().waitFor();
  await page.evaluate(()=>document.fonts.ready);
  const shut=async()=>{await page.locator("#drawerClose").tap(); await drawer.waitFor({state:"hidden"});};
  const client=await page.context().newCDPSession(page);
  const touch=(type,x)=>client.send("Input.dispatchTouchEvent",{type,touchPoints:x?[{x,y:394}]:[]});
  await page.evaluate(()=>{
    const drawer=document.getElementById("drawer"), list=document.getElementById("threads");
    window.firstRow=list.querySelector(".thread");
    window.startTimes=[];
    const now=Date.now();
    Date.now=()=>now;
    let started;
    document.addEventListener("touchmove",()=>{started=!drawer.open?performance.now():null;},{capture:true,passive:true});
    document.addEventListener("touchmove",e=>{
      const elapsed=performance.now()-started;
      if(started!=null && e.defaultPrevented)window.startTimes.push(elapsed);
    },{passive:true});
  });
  await shut();
  try{
    const reads=()=>calls.filter(c=>c==="GET /api/threads").length;
    const initialReads=reads();
    for(let i=0;i<10;i++){
      await touch("touchStart",122); await touch("touchMove",170);
      await touch("touchEnd"); await drawer.waitFor();
      await page.waitForFunction(()=>!document.querySelector(".drawer-sheet").getAnimations().length);
      await shut();
    }
    const times=await page.evaluate(()=>window.startTimes);
    assert.equal(times.length,10);
    times.sort((a,b)=>a-b);
    const median=(times[4]+times[5])/2;
    console.log("drawer timing (500 rows) median",median.toFixed(2),"ms",times.map(n=>n.toFixed(1)).join(", "));
    assert.ok(median<=1,"first touchmove median "+median+" ms");
    assert.ok(await page.evaluate(()=>window.firstRow.isConnected && window.firstRow===document.querySelector("#drawer #threads .thread")));
    assert.ok(await drawer.evaluate(d=>d.inert && !d.open));
    assert.equal(reads(),initialReads);
    // Make the cache stale. A cancelled gesture must not revalidate it.
    await page.evaluate(()=>{const now=Date.now();Date.now=()=>now+60000});
    await touch("touchStart",102);await touch("touchMove",179);await touch("touchMove",115);await touch("touchEnd");
    await drawer.waitFor({state:"hidden"});
    assert.equal(reads(),initialReads);
    data[2].title="已修改的标题";
    await page.locator("#openDrawer").tap();
    await list.getByText("已修改的标题",{exact:true}).waitFor();
    assert.ok(await page.evaluate(()=>window.firstRow===document.querySelector("#threads .thread")));
    assert.equal(reads(),initialReads+1);
  } finally {await client.detach();}
});

for (const [width,id] of [[320,one],[390,two],[1024,two]]) test("first touch on an unfocused ellipsis opens only its row menu at "+width+"px",async t=>{
  const {page,calls}=await mobile(t,{thread:one,width,height:780});
  await page.locator(".codex .message").waitFor();
  if (width<960) await showSidebar(page);
  const row=page.locator("#drawer .thread-row").filter({has:page.locator('[data-thread="'+id+'"]')});
  const more=row.locator(".thread-menu"), menu=page.locator("#threadMenu");
  await row.waitFor();
  const b=await more.boundingBox(),before=page.url();
  const title=await row.locator(".thread-name").innerText();
  const icon=await more.locator("svg").boundingBox();
  const name=await row.locator(".thread-name").boundingBox();
  assert.ok(name.x+name.width<=b.x);
  assert.equal(await more.evaluate(e=>getComputedStyle(e).opacity),"1");
  await page.touchscreen.tap(b.x+b.width/2,b.y+b.height/2);
  assert.ok(await menu.isVisible(),"first tap missed the ellipsis");
  assert.equal(await page.locator("#menuTitle").textContent(),title);
  assert.equal(page.url(),before);
  assert.ok(await page.locator("#threads .thread-menu").evaluateAll(els=>els.length>1 &&
    els.every(el=>el.inert===(el.ariaExpanded!=="true"))));
  assert.deepEqual(await more.locator("svg").boundingBox(),icon);
  assert.deepEqual(await row.locator(".thread-name").boundingBox(),name);
  await checkTouchTargets(more);
  if (width===390) await shot(page,"first-tap");
  await more.tap();
  await menu.waitFor({state:"hidden"});
  assert.equal(await page.locator("#threads .thread-menu[inert]").count(),0);
  await row.locator(".thread-name").tap();
  if (id!==one) await page.waitForFunction(id=>location.hash==="#"+id,id);
  else await page.locator("#drawer").waitFor({state:"hidden"});
  assert.ok(await menu.isHidden());
  assert.ok(!calls.some(c=>c.startsWith("POST ")));
});

test("drawer exposes rail overflow, touch and keyboard row actions, sync details and local folder inheritance",async t=>{
  const folder="00000000-0000-4000-8000-000000000905", posts=[];
  const {page}=await mobile(t,{thread:one,width:320,height:640,init:()=>{
    localStorage.setItem("roamdeck.drawer",JSON.stringify({pins:{},filed:{},folders:[
      {id:"00000000-0000-4000-8000-000000000905",name:"我的新文件夹"},
      {id:"00000000-0000-4000-8000-000000000906",name:"另一个很长的文件夹"}]}));
  },api(path,req){
    if(path.endsWith("/new") && req.method()==="POST"){
      posts.push(req.postDataJSON());return {json:{status:"accepted",thread:two}};
    }
    if(path.endsWith("/new"))return {json:{projects:[]}};
    if(path.endsWith(two))return {json:{...head(),title:rows[1].title}};
  }});
  await page.locator(".codex .message").waitFor();
  await page.locator("#openDrawer").tap();
  const rail=page.locator("#drawerRail"),more=page.locator("#drawer .thread-menu").first();
  // Only measure touch targets once the translated panel has settled on the pixel grid.
  await page.locator('#drawer[data-state="open"] .thread').first().waitFor();
  await checkTouchTargets(rail.locator("button:visible"));
  assert.equal(await page.locator("#drawer #syncTime").count(),0);
  assert.match(await page.locator("#watchDialog #syncTime").textContent(),/同步/);
  assert.equal(await more.evaluate(e=>getComputedStyle(e).opacity),"1");
  await more.focus();
  assert.equal(await more.evaluate(e=>getComputedStyle(e).opacity),"1");
  await page.keyboard.press("Enter");
  await page.locator("#threadMenu").waitFor();
  await page.locator("#menuClose").tap();
  await page.locator('#drawerRail[data-fade-left="false"][data-fade-right="true"]').waitFor();
  await rail.evaluate(e=>e.scrollLeft=e.scrollWidth);
  await page.locator('#drawerRail[data-fade-left="true"][data-fade-right="false"]').waitFor();
  await rail.locator('[data-folder="'+folder+'"]').tap();
  await page.locator("#newChat").tap();
  await page.locator("#createText").fill("记一份新笔记");
  await page.locator("#createSubmit").tap();
  await page.waitForFunction(id=>location.hash==="#"+id,two);
  assert.equal(posts.length,1);
  assert.equal(posts[0].projectKey,"standalone");
  assert.ok(!JSON.stringify(posts[0]).includes(folder));
  assert.equal(await page.evaluate(id=>JSON.parse(localStorage.getItem("roamdeck.drawer")).filed[id],two),folder);
  await page.locator("#openDrawer").tap();
  await page.locator('#drawer [aria-current="page"][data-thread="'+two+'"]').waitFor();
});

test("drawer follows each finger position, settles in both directions and cancels a reversed pull",async t=>{
  const {page,calls}=await mobile(t,{thread:one,width:390,height:844});
  await page.locator(".codex .message").waitFor();
  const client=await page.context().newCDPSession(page);
  const drawer=page.locator("#drawer"), panel=drawer.locator(".drawer-sheet");
  const touch=(type,x)=>client.send("Input.dispatchTouchEvent",{type,touchPoints:x?[{x,y:394}]:[]});
  const frame=()=>panel.evaluate(el=>({x:el.getBoundingClientRect().x,w:el.offsetWidth,
    opacity:Number(getComputedStyle(document.querySelector("#drawerShade")).opacity),
    moving:el.getAnimations().some(a=>a.playState==="running")}));
  const idle=()=>page.waitForFunction(()=>!document.querySelector(".drawer-sheet").getAnimations().length);
  try {
    await touch("touchStart",164);
    await touch("touchMove",209);
    const part=await frame();
    assert.ok(Math.abs(part.x+part.w-45)<6 && part.opacity>0 && part.opacity<.4,JSON.stringify(part));
    await touch("touchMove",285);
    assert.ok(Math.abs((await frame()).x+part.w-121)<6);
    await touch("touchMove",178);
    await touch("touchEnd");
    await drawer.waitFor({state:"hidden"});
    assert.equal(calls.filter(x=>x==="GET /api/threads").length,0);
    await touch("touchStart",248);
    await touch("touchMove",282);
    await touch("touchEnd");
    assert.ok((await frame()).moving);
    await idle();
    assert.equal((await frame()).x,0);
    await touch("touchStart",255);
    await touch("touchMove",195);
    const closing=await frame();
    assert.ok(Math.abs(closing.x+60)<6 && closing.opacity<1);
    await touch("touchEnd");
    assert.ok((await frame()).moving);
    await drawer.waitFor({state:"hidden"});
    await touchScroll(page,[180,344],[39,5]);
    await drawer.waitFor();
    await idle();
    await touchScroll(page,[268,320],[-38,6]);
    await drawer.waitFor({state:"hidden"});
    assert.equal(new URL(page.url()).hash,"#"+one);
    assert.ok(!calls.some(c=>c.startsWith("POST")));
  } finally { await client.detach(); }
});

test("drawer pins, sorts by real creation time and manages local folders without moving desktop conversations",async t=>{
  const third=one.slice(0,-1)+"3";
  const data=[{...rows[0],createdAt:1500000000,updatedAt:1788300000,project:"work"},
    {...rows[1],createdAt:1550000000,updatedAt:1778300000,project:"work"},
    {id:third,title:"桌面置顶的会话",createdAt:1490000000,updatedAt:1558300000}];
  const {page,calls}=await mobile(t,{thread:one,width:390,height:844,api(path){
    if (path==="/api/auth") return {json:{csrf:"fixture",updates:true,readOnly:false}};
    if (path==="/api/threads") return {json:{threads:data,sidebar:{projects:[{id:"work",name:"旅途记录"}],
      sections:[{id:"pinned",name:"置顶",items:["t:"+third]},{id:"threads",name:"项目",items:["p:work"]}]}}};
  }});
  const open=()=>page.locator("#openDrawer").tap(), names=()=>page.locator("#drawer .thread-name").allTextContents();
  const button=id=>page.locator('#drawer [data-thread="'+id+'"]');
  const option=name=>page.locator("#replyOptions").getByRole("button",{name,exact:true});
  const press=async item=>{
    await item.scrollIntoViewIfNeeded();
    const rect=await item.boundingBox();
    const client=await page.context().newCDPSession(page);
    try {
      await client.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[{x:rect.x+28,y:rect.y+21}]});
      await page.locator("#threadMenu:visible,#replySheet:visible").first().waitFor();
      await client.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
    } finally {await client.detach();}
  };
  await open();
  await button(two).waitFor();
  assert.deepEqual(await names(),[data[2].title,data[0].title,data[1].title]);
  await page.locator("#drawerManage").tap();
  await page.getByRole("menuitemradio",{name:"按创建时间"}).tap();
  assert.deepEqual(await names(),[data[2].title,data[1].title,data[0].title]);
  await press(button(one));
  await page.locator("#pinChat").tap();
  assert.deepEqual(await names(),[data[0].title,data[2].title,data[1].title]);
  assert.equal(await page.locator("#drawer .drawer-pins .thread").count(),2);
  await button(two).dispatchEvent("contextmenu");
  await page.locator("#folderChat").tap();
  await option("新建文件夹").tap();
  await page.locator("#folderName").fill("周末安排");
  await option("保存").tap();
  const folder=page.locator("#drawerRail").getByText("周末安排",{exact:true});
  await folder.tap();
  assert.deepEqual(await names(),[data[1].title]);
  await page.locator("#search").fill("旅行");
  assert.deepEqual(await names(),[data[0].title]);
  await page.locator("#clearSearch").tap();
  assert.deepEqual(await names(),[data[1].title]);
  await page.reload();
  await open();
  await button(two).waitFor();
  assert.equal(await page.locator("#drawer .drawer-pins .thread").count(),2);
  assert.ok(!JSON.stringify(await page.evaluate(()=>localStorage)).includes(data[1].title));
  await press(folder);
  await option("重命名文件夹").tap();
  await page.locator("#folderName").fill("本月安排");
  await option("保存").tap();
  const renamed=page.locator("#drawerRail").getByText("本月安排",{exact:true});
  await renamed.tap();
  await renamed.dispatchEvent("contextmenu");
  await option("删除文件夹").tap();
  await option("确认删除文件夹").tap();
  assert.equal(await renamed.count(),0);
  assert.equal((await names()).length,3);
  assert.equal(new URL(page.url()).hash,"#"+one);
  assert(!calls.some(c=>c.startsWith("POST ")));
});

test("drawer reveals the current chat once, keeps a scrolled anchor after search and pages without a tap",async t=>{
  const data=Array.from({length:90},(_,i)=>({id:one.slice(0,-4)+String(i+11).padStart(4,"0"),title:"列表会话 "+(i+1),updatedAt:1777777777-i}));
  const {page,calls}=await mobile(t,{thread:data[44].id,width:360,height:720,api(path,req,url){
    if(path==="/api/threads") return {json:url.search?{threads:[rows[1]],next:null}:{threads:data,next:"two"}};
  }});
  const open=()=>page.locator("#openDrawer").tap(), current=page.locator('#drawer [aria-current="page"]'), list=page.locator("#scrollList");
  await open(); await current.waitFor();
  assert.ok(await current.evaluate(el=>el.getBoundingClientRect().bottom<=document.querySelector("#scrollList").getBoundingClientRect().bottom+1));
  await list.evaluate(el=>el.scrollTop=135);
  await page.locator("#search").fill("列表会话 68");
  assert.equal(await page.locator("#drawer .thread-name").count(),1);
  await page.locator("#clearSearch").tap();
  assert.equal(await list.evaluate(el=>el.scrollTop),135);
  await page.locator("#drawerClose").tap();
  await open();
  assert.equal(await list.evaluate(el=>el.scrollTop),135);
  await list.evaluate(el=>el.scrollTop=el.scrollHeight);
  await page.locator('#drawer [data-thread="'+two+'"]').waitFor();
  assert.equal(calls.filter(x=>x.endsWith("cursor=two")).length,1);
});

for (const [width,height] of [[320,362],[393,450],[412,498]]) test("opening the keyboard keeps the chat width and the whole short draft at "+width+"px",async t=>{
  const {page,calls}=await mobile(t,{thread:one,width,height:720,direct:true,api(path){
    if (path.endsWith(one)) return {json:{...head("沿湖步道。".repeat(200)),continuous:true,model:"gpt-6.3-astra",effort:"persistent"}};
    if (path==="/api/models") return {json:{models:[{id:"gpt-6.3-astra",name:"GPT-6.3-Astra",efforts:["persistent"],default:"persistent",tiers:[{id:"priority",name:"Fast"}]}]}};
  }});
  const draft="1.每次拉开左侧边栏，都得等一下刷新才能获得会话的最新状态。\n2.键盘弹出时仍要看清草稿。";
  const text=page.locator("#text");
  await page.locator("#tuneModel").tap();
  await page.locator("#tierChoice input[value=priority]").check();
  await page.locator("#tuneModel").tap();
  await text.fill(draft);
  await page.evaluate(()=>document.fonts.ready);
  const measure=()=>page.evaluate(()=>{
    const box=document.querySelector("#chat"),input=document.querySelector("#text");
    const dims=s=>{const r=document.querySelector(s).getBoundingClientRect();return [r.x,r.width,r.height]};
    return {chat:[box.clientWidth,box.scrollWidth,box.scrollLeft],header:dims("#chat nav"),
      field:dims("#text"),frame:dims("#compose .input-row"),send:dims("#send"),
      clipped:input.scrollHeight-input.clientHeight,overflow:document.documentElement.scrollWidth-innerWidth};
  });
  const baseline=await measure();
  assert.deepEqual(baseline.chat,[width,width,0]);
  for(const h of [height,720,height]) {
    await page.setViewportSize({width,height:h});
    await page.waitForFunction(h=>document.querySelector("#chat").clientHeight===h,h);
    await page.keyboard.insertText("。");
    await page.keyboard.press("Backspace");
    const actual=await measure();
    assert.equal(actual.clipped,0,JSON.stringify(actual));
    assert.equal(actual.overflow,0);
    assert.deepEqual(actual,baseline);
    assert.ok(await page.locator("#send").evaluate(el=>el.getBoundingClientRect().bottom<=innerHeight));
    assert.equal(await text.inputValue(),draft);
    assert.ok(await text.evaluate(el=>el===document.activeElement && el.selectionEnd===el.value.length));
  }
  await text.fill("长文仍可滚动编辑。\n".repeat(50));
  assert.ok(await text.evaluate(el=>el.scrollHeight>el.clientHeight));
  assert.ok(await page.locator("#send").evaluate(el=>el.getBoundingClientRect().bottom<=innerHeight));
  assert.ok(!calls.some(c=>c.startsWith("POST ")));
});

test("phase 1 attachment, growing input and keyboard leave a reading paragraph in place and follow only at bottom",async t=>{
  const text=Array.from({length:48},(_,i)=>"第 "+(i+1)+" 段，向前翻看行程信息。第二天上午十点沿湖步行。").join("\n\n");
  const {page,calls}=await mobile(t,{thread:one,width:390,height:844,api:p=>p.endsWith(one)?{json:head(text)}:undefined});
  const history=page.locator("#history"), editor=page.locator("#text"),row=page.locator(".codex p").nth(18);
  await row.waitFor(); await page.evaluate(()=>document.fonts.ready);
  const distance=()=>history.evaluate(e=>e.scrollHeight-e.clientHeight-e.scrollTop);
  const position=()=>row.evaluate(e=>e.getBoundingClientRect().top);
  await row.evaluate(e=>{const h=document.querySelector("#history");h.scrollTop+=e.getBoundingClientRect().top-h.getBoundingClientRect().top-22});
  const y=await position(),delta={};
  const measure=async name=>{
    await page.evaluate(()=>new Promise(ok=>requestAnimationFrame(()=>requestAnimationFrame(ok))));
    delta[name]=Math.abs(await position()-y);
  };
  const add=async()=>{
    await page.locator("#addContent").tap();
    const picker=page.waitForEvent("filechooser");
    await page.locator("#chatAttach").tap();
    await (await picker).setFiles({name:"湖边步道笔记.txt",mimeType:"text/plain",buffer:Buffer.from("路线")});
    await page.locator("#chatPicks .picked").waitFor();
  };
  const remove=()=>page.locator("#chatPicks .remove-file").tap();
  await add();await measure("add");
  assert.equal(await page.locator("#compose").getAttribute("data-has-files"),"true");
  await remove();await measure("remove");
  assert.equal(await page.locator("#compose").getAttribute("data-has-files"),"false");
  await editor.fill("先看第二天的行程。\n".repeat(7));await measure("growing");
  await page.setViewportSize({width:390,height:496});await measure("keyboard");
  await page.setViewportSize({width:390,height:844});await measure("restore");
  await page.locator("#addContent").tap();
  await page.locator(".quick-text").first().tap();await measure("phrase");
  await page.locator("#addContent").tap();
  await longTouch(page,page.locator(".quick-text").last(),()=>page.locator("#addDialog").waitFor({state:"hidden"}));
  await measure("replace");
  console.log("reading offsets px",JSON.stringify(delta));
  assert.ok(Object.values(delta).every(px=>px<=4),JSON.stringify(delta));
  assert.equal(await page.locator("#chat").getAttribute("data-scrolled"),"true");
  await history.evaluate(e=>e.scrollTop=e.scrollHeight);
  await page.waitForFunction(()=>document.querySelector("#jumpBottom").hidden);
  // Measure before ResizeObserver can hide a one-frame gap at the bottom.
  await history.evaluate(h=>document.querySelector("#chatFiles").addEventListener("change",()=>{
    window.pickedGap=h.scrollHeight-h.clientHeight-h.scrollTop;
  },{once:true}));
  await add();assert.ok(await distance()<2);
  assert.ok(Math.abs(await page.evaluate(()=>window.pickedGap))<2);
  await remove();assert.ok(await distance()<2);
  await editor.fill("继续");await page.setViewportSize({width:390,height:508});
  await page.waitForFunction(()=>{const h=document.getElementById("history");return h.scrollHeight-h.scrollTop-h.clientHeight<2;});
  assert.ok(!calls.some(c=>c.startsWith("POST ")));
});

test("phase 1 streaming updates keep a selected range and the reader's place while the tail changes",async t=>{
  let revision=0;
  const {page}=await mobile(t,{thread:one,width:360,height:680,api(p,req){
    if(p==="/api/auth")return {json:{updates:true,readOnly:false}};
    if(!p.endsWith(one))return;
    const data=head(revision ? "新增的尾段" : "前几天的行程。\n\n".repeat(17)+"傍晚沿着**湖边**散步。\n\n"+"回程安排。\n\n".repeat(30));
    data.turns[0].status="inProgress";
    if(!revision)return {json:data,headers:{ETag:'"q1"'}};
    assert.equal(req.headers()["a-im"],"roamdeck");
    assert.equal(req.headers()["if-none-match"],'"q1"');
    data.turns[0].messages[0].text+="\n上文新增的说明。".repeat(5);
    data.turns[0].messages[1].appendTo=1;
    return {status:226,json:data,headers:{ETag:'"q2"',IM:"roamdeck","Delta-Base":'"q1"'}};
  }});
  const selected=page.locator(".codex .message strong");
  await selected.waitFor();
  await page.evaluate(()=>document.fonts.ready);
  const pos=await selected.evaluate(e=>{
    e.scrollIntoView({block:"center"});
    const p=e.parentNode, s=getSelection();
    s.setBaseAndExtent(p.lastChild,2,p.firstChild,2);
    return [s.toString(),p.getBoundingClientRect().top];
  });
  assert.equal(pos[0],"沿着湖边散步");
  revision++;
  await page.evaluate(()=>window.dispatchEvent(new Event("online")));
  await page.getByText("新增的尾段",{exact:true}).waitFor();
  assert.equal(await page.evaluate(()=>getSelection().toString()),pos[0]);
  assert.ok(await page.evaluate(()=>getSelection().anchorNode===document.querySelector(".codex .message strong").parentNode.lastChild));
  assert.ok(Math.abs(await selected.evaluate(e=>e.parentElement.getBoundingClientRect().top)-pos[1])<=4);
});

test("one tap opens the newest reply, adjacent jumps skip progress and the last arrow still follows the tail",async t=>{
  const msg=(id,role,text)=>({id,role,text,files:[]});
  const data=head("步骤完成。\n\n".repeat(9));
  data.turns.unshift({id:"next",status:"completed",messages:[
    msg("q","user","最后整理成一份行程。"),
    msg("work","codex","正在整理。"),
    {...msg("cp","compaction","上下文已压缩"),state:"completed"},
    msg("step","activity","检查日期"),
    msg("done","codex","### 最终安排\n\n"+"沿着湖岸走一段，路边有可以休息的长椅。\n\n".repeat(44))]});
  const {page,calls}=await mobile(t,{thread:one,width:393,height:676,direct:true,api:p=>p.endsWith(one)?{json:data}:undefined});
  await page.emulateMedia({reducedMotion:"reduce"});
  const box=page.locator("#history"),bar=page.locator("#messageJumps");
  const jump=page.locator("#latest"),last=page.locator('[data-message-key="next/done"]');
  const top=el=>el.evaluate(row=>Math.round(row.getBoundingClientRect().top-document.querySelector("#history").getBoundingClientRect().top));
  const atHead=async el=>assert.ok(Math.abs(await top(el)-18)<2,"message must start just below the fade");
  const atTail=()=>box.evaluate(el=>el.scrollHeight-el.clientHeight-el.scrollTop<2);
  await last.waitFor();
  await page.evaluate(()=>document.fonts.ready);
  assert.ok(await atTail());
  await box.evaluate(el=>el.scrollTop=0);
  await page.getByRole("button",{name:"最新回复",exact:true}).waitFor();
  await bar.waitFor();
  await checkTouchTargets(page.locator("#jumpBar button:visible"));
  assert.ok(await page.locator("#jumpFirst").isHidden());
  await jump.tap();
  await atHead(last);
  assert.ok(!await atTail());
  await page.locator("#jumpPrevious").tap();
  await atHead(page.locator('[data-message-key="next/q"]'));
  assert.ok(await jump.isHidden(),"the reply already starts on screen");
  await page.locator("#jumpNext").tap();
  await atHead(last);
  await box.evaluate(el=>el.scrollTop+=250);
  await page.locator("#jumpPrevious").waitFor();
  const visibleJumps=()=>page.locator("#jumpBar button:visible").evaluateAll(rows=>rows.map(b=>b.id));
  assert.deepEqual(await visibleJumps(),["jumpFirst","jumpPrevious","jumpBottom"]);
  await page.locator("#jumpPrevious").tap();
  await atHead(last);
  await box.evaluate(el=>el.scrollTop+=250);
  await page.locator("#jumpFirst").tap();
  assert.equal(await box.evaluate(el=>el.scrollTop),0);
  await page.locator("#jumpBottom").tap();
  assert.ok(await atTail());
  await page.locator("#jumpFirst").waitFor();
  assert.deepEqual(await visibleJumps(),["jumpFirst"],"the visible footer already returns to the reply");
  await page.locator("#replyStart").tap();
  await atHead(last);
  await box.evaluate(el=>el.scrollTop+=70);
  await bar.waitFor();
  await page.locator("#openIndex").tap();
  assert.ok(await bar.isHidden());
  await page.locator("#findClose").tap();
  await bar.waitFor({state:"hidden",timeout:3200});
  assert.ok(!calls.some(c=>c.startsWith("POST ") || c.includes("cursor=")));
});

test("short replies have a single jump to the end even when the next message is already in view",async t=>{
  const data=head("沿着湖边散步。\n\n".repeat(42));
  data.turns.unshift({id:"short",status:"completed",messages:[
    {id:"q",role:"user",text:"几点出发？",files:[]},
    {id:"a",role:"codex",text:"早上八点。",files:[]}
  ]});
  const {page}=await mobile(t,{thread:one,width:360,height:760,api:p=>p.endsWith(one)?{json:data}:undefined});
  await page.emulateMedia({reducedMotion:"reduce"});
  const box=page.locator("#history"),bottom=page.locator("#jumpBottom");
  await page.getByText("早上八点。",{exact:true}).waitFor();
  await page.evaluate(()=>document.fonts.ready);
  await box.evaluate(el=>el.scrollTop=el.scrollHeight-el.clientHeight-100);
  await page.locator("#jumpPrevious").waitFor();
  assert.ok(await page.locator('[data-message-key="short/q"]').evaluate(el=>
    el.getBoundingClientRect().top>document.querySelector("#history").getBoundingClientRect().top+18));
  assert.ok(await page.locator("#jumpNext").isHidden());
  assert.ok(await page.locator("#latest").isHidden());
  assert.ok(await bottom.isVisible());
  await page.locator("#messageJumps").waitFor({state:"hidden",timeout:3500});
  assert.equal(await page.locator("#jumpBar button:visible").count(),1);
  await bottom.tap();
  assert.ok(await box.evaluate(el=>el.scrollHeight-el.clientHeight-el.scrollTop<2));
  assert.ok(await bottom.isHidden());
});

test("the newest reply shortcut replaces a duplicate next arrow beyond long progress text",async t=>{
  const data=head("最终行程。\n\n".repeat(40));
  data.turns[0].messages.splice(1,0,{id:"progress",role:"codex",text:"正在检查交通安排。\n\n".repeat(35),files:[]});
  const {page}=await mobile(t,{thread:one,width:360,height:680,api:p=>p.endsWith(one)?{json:data}:undefined});
  await page.emulateMedia({reducedMotion:"reduce"});
  const box=page.locator("#history");
  await page.locator("#replyStart").waitFor();
  await page.evaluate(()=>document.fonts.ready);
  await box.evaluate(el=>el.scrollTop=250);
  await page.locator("#jumpPrevious").waitFor();
  assert.ok(await page.locator("#jumpNext").isHidden());
  assert.ok(await page.locator("#jumpBottom").isVisible());
  await page.getByRole("button",{name:"最新回复",exact:true}).tap();
  assert.ok(await box.evaluate(el=>Math.abs(el.querySelector(".codex:last-child").getBoundingClientRect().top-
    el.getBoundingClientRect().top-18)<2));
  assert.ok(await page.locator("#latest").isHidden());
});

test("new work opens at its first line and streaming does not pull the reader to the last line",async t=>{
  let part=0;
  const {page,calls}=await mobile(t,{thread:one,width:360,height:640,api(path){
    if (!path.endsWith(one)) return;
    const data=head("前一天的计划。\n\n".repeat(32));
    if (part) data.turns.unshift({id:"live",status:"inProgress",messages:[
      {id:"q",role:"user",text:"继续第二天。",files:[]},
      {id:"output",role:"codex",text:"第二天的行程\n\n"+"上午从南门出发。\n\n".repeat(34+part)+"更新 "+part,files:[]}]});
    return {json:data};
  }});
  const box=page.locator("#history"),reply=page.locator('[data-message-key="live/output"]');
  await page.emulateMedia({reducedMotion:"reduce"});
  await page.locator("#messages .codex").waitFor();
  await box.evaluate(el=>el.scrollTop=120);
  const update=async()=>{
    part++;
    await page.locator("#refresh").tap();
    await page.getByText("更新 "+part,{exact:true}).waitFor();
  };
  await update();
  await page.getByText("有新消息",{exact:true}).tap();
  const gap=()=>reply.evaluate(el=>el.getBoundingClientRect().top-document.querySelector("#history").getBoundingClientRect().top);
  assert.ok(Math.abs(await gap()-18)<2);
  assert.ok(await page.locator("#jumpBottom").isVisible());
  assert.ok(await page.locator("#latest").isHidden());
  await update();
  assert.ok(Math.abs(await gap()-18)<2);
  await page.getByRole("button",{name:/^(有新消息|直达底部)$/}).tap();
  await update();
  assert.ok(await box.evaluate(el=>el.scrollHeight-el.clientHeight-el.scrollTop<2));
  assert.ok(!calls.some(c=>c.startsWith("POST ")));
});

test("phase 1 touching a moving jump stops it; an update follows only after the reader returns to the end",async t=>{
  let extra=0;
  const {page,calls}=await mobile(t,{thread:one,api(path){
    if(!path.endsWith(one))return;
    const data=head("在湖边散步。\n\n".repeat(80+extra)+"末行 "+extra);
    data.turns[0].status="inProgress";
    return {json:data};
  }});
  const history=page.locator("#history");
  await page.getByText("末行 0",{exact:true}).waitFor();
  await page.evaluate(()=>document.fonts.ready);
  await history.evaluate(e=>e.scrollTop=120);
  await page.locator("#jumpBottom").tap();
  await page.waitForFunction(()=>document.querySelector("#history").scrollTop>190);
  const [pos,after,max]=await history.evaluate(async e=>{
    e.dispatchEvent(new PointerEvent("pointerdown",{bubbles:true,pointerType:"touch",isPrimary:true}));
    const pos=e.scrollTop;
    for(let i=0;i<10;i++)await new Promise(requestAnimationFrame);
    return [pos,e.scrollTop,e.scrollHeight-e.clientHeight];
  });
  assert.ok(pos<max-100 && Math.abs(pos-after)<=4,JSON.stringify({pos,after,max}));
  const next=async()=>{
    extra++;
    await page.evaluate(()=>window.dispatchEvent(new Event("online")));
    await page.getByText("末行 "+extra,{exact:true}).waitFor();
  };
  await next();
  assert.ok(Math.abs(await history.evaluate(e=>e.scrollTop)-after)<=4);
  await history.evaluate(e=>e.scrollTop=e.scrollHeight-e.clientHeight-24);
  const near=await history.evaluate(e=>e.scrollTop);
  await next();
  assert.ok(Math.abs(await history.evaluate(e=>e.scrollTop)-near)<=2);
  await page.getByRole("button",{name:/^(有新消息|直达底部)$/}).tap();
  await page.waitForFunction(()=>document.querySelector("#jumpBottom").hidden && document.querySelector("#latest").hidden);
  await next();
  assert.ok(await history.evaluate(e=>e.scrollHeight-e.clientHeight-e.scrollTop<2));
  assert.ok(!calls.some(c=>c.startsWith("POST ")));
});

test("phase 1 manual navigation is smooth, reduced motion is instant and refresh animation is manual only",async t=>{
  let release,hold=false;
  const {page}=await mobile(t,{thread:one,width:390,height:844,api:async p=>{
    if(!p.endsWith(one))return;
    if(hold)await new Promise(done=>{release=done;});
    return {json:head("路线规划。\n\n".repeat(58))};
  }});
  const refresh=page.locator("#refresh"), icon=refresh.locator("svg"), h=page.locator("#history");
  await page.locator("#replyStart").waitFor();
  assert.ok(await icon.isHidden());
  hold=true;await refresh.tap();
  await page.waitForFunction(()=>document.querySelector("#refresh").disabled);
  try {await icon.waitFor();} finally {hold=false;release?.();}
  await icon.waitFor({state:"hidden"});
  await page.evaluate(()=>{
    const el=document.querySelector("#history"), scroll=el.scrollTo.bind(el);
    window.modes=[];
    el.scrollTo=(args,...rest)=>{window.modes.push(args?.behavior);return scroll(args,...rest)};
  });
  await page.locator("#replyStart").tap();
  await page.waitForFunction(()=>document.querySelector("#history").scrollTop<180);
  await page.locator("#jumpBottom").tap();
  await page.waitForFunction(()=>{const h=document.querySelector("#history");return h.scrollHeight-h.scrollTop-h.clientHeight<=2});
  await page.locator("#openIndex").tap();
  await page.locator("#findResults .round").first().tap();
  await page.waitForFunction(()=>document.querySelector("#history").scrollTop<26);
  assert.deepEqual(await page.evaluate(()=>window.modes),["smooth","smooth","smooth"]);
  await page.emulateMedia({reducedMotion:"reduce"});
  await page.locator("#jumpNext").tap();
  assert.ok(await h.evaluate(e=>Math.abs(e.querySelector(".codex").getBoundingClientRect().top-e.getBoundingClientRect().top-18)<2));
  await page.locator("#jumpBottom").tap();
  assert.ok(await h.evaluate(e=>e.scrollHeight-e.clientHeight-e.scrollTop<2));
  await h.evaluate(e=>e.scrollTop=0);
  await page.locator('#chat[data-scrolled="false"]').waitFor();
  assert.equal((await page.evaluate(()=>window.modes)).filter(v=>v==="smooth").length,3);
});

async function longTouch(page,item,until) {
  await item.scrollIntoViewIfNeeded();
  await item.waitFor();
  const b=await item.boundingBox(),client=await page.context().newCDPSession(page);
  try {
    await client.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[{x:b.x+b.width/2,y:b.y+b.height/2}]});
    await until();
  } finally {
    await client.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
    await client.detach();
  }
}

test("sent message tools copy raw text, cancel safely and send only the revision once",async t=>{
  const data=head(), message=data.turns[0].messages[0], sent=[];
  message.at=1756253593;
  message.text="第二天走沿湖步道，\n把午餐安排在 12:30。";
  const {page,calls}=await mobile(t,{thread:one,width:390,height:736,
    init:()=>Object.defineProperty(navigator,"clipboard",{value:{writeText:async text=>window.copied=text}}),
    api(path,req){
      if (path.endsWith(one)) return {json:data};
      if (path.endsWith("/send")) {
        sent.push(req.postDataJSON());
        data.turns=[{...data.turns[0],id:"new",messages:[{...message,text:sent[0].text}]}];
      }
    }});
  const mine=page.locator("article.user"),field=page.locator("#text"),bar=page.locator("#revisionBar");
  const edit=mine.getByRole("button",{name:"编辑消息"}), copy=mine.getByRole("button",{name:"复制消息"});
  await mine.waitFor();
  await checkTouchTargets(mine.locator("button:visible"));
  await shot(page,"sent-tools");
  await copy.tap();
  assert.equal(await page.evaluate(()=>window.copied),message.text);
  const draft="我正在写的另一条草稿";
  await field.fill(draft);
  await page.locator("#chatFiles").setInputFiles({name:"笔记.md",mimeType:"text/markdown",buffer:Buffer.from("test")});
  await page.locator("#chatPicks .picked").waitFor();
  await edit.tap();
  assert.equal(await field.inputValue(),message.text);
  assert.ok(await field.evaluate(el=>el===document.activeElement));
  assert.equal(await page.locator("#chatPicks .picked").count(),0);
  assert.match(await bar.innerText(),/替换原回复.*移除后续消息.*不会撤销/);
  await field.fill("取消时丢弃这个修改");
  await page.locator("#cancelRevision").tap();
  assert.equal(await field.inputValue(),draft);
  await page.locator("#chatPicks .picked").waitFor();
  await mine.getByRole("button",{name:"更多消息操作"}).tap();
  await page.locator("#replySheet").getByRole("button",{name:"编辑消息"}).tap();
  const revised=message.text.replace("12:30","13:00");
  await field.fill(revised);
  await bar.getByRole("button",{name:"复制编辑后的文本"}).tap();
  assert.equal(await page.evaluate(()=>window.copied),revised);
  await shot(page,"editing-sent");
  assert.equal(await mine.locator(".message").textContent(),message.text);
  assert.ok(!calls.some(c=>c.startsWith("POST ")));
  await page.locator("#send").evaluate(b=>{b.click();b.click()});
  await bar.waitFor({state:"hidden"});
  assert.equal(sent.length,1);
  assert.equal(sent[0].text,revised);
  assert.deepEqual(sent[0].edit,{turn:"turn-1",item:"item1",token:message.editToken,latest:"turn-1"});
  assert.ok(!("attachments" in sent[0]) && !("skills" in sent[0]));
  assert.equal(await field.inputValue(),draft);
  await page.locator("#chatPicks .picked").waitFor();
  await mine.locator(".message").filter({hasText:"13:00"}).waitFor();
  assert.equal(await page.locator("article.codex").count(),0);
  assert.equal(await page.locator("#sendState").innerText(),"消息已更新。");
});

test("sent message revision survives switching and rejection, never queues or steers and confirms newer history",async t=>{
  const sent=[], data=head();
  data.turns[0].status="inProgress"; data.canSteer=true;
  data.turns[0].messages[0].files=["步道.jpg"];
  const {page}=await mobile(t,{thread:one,width:320,height:600,colorScheme:"dark",api(path,req){
    if (path.endsWith(one)) return {json:data};
    if (path.endsWith("/send")) {
      sent.push(req.postDataJSON());
      if (sent.length===1) return {status:400,json:{error:"请重试"}};
    }
  }});
  const field=page.locator("#text"),bar=page.locator("#revisionBar");
  await page.locator("article.user").waitFor();
  await field.fill("原草稿");
  await page.locator("article.user .message").dispatchEvent("contextmenu");
  await page.locator("#replySheet").getByText("编辑消息",{exact:true}).tap();
  assert.match(await bar.innerText(),/保留原附件/);
  assert.ok(await page.locator("#steer").isHidden() && await page.locator("#send").isDisabled());
  await field.fill("改成下午出发");
  await shot(page,"editing-dark");
  await page.evaluate(id=>location.hash=id,two);
  await page.waitForFunction(id=>sid===id && loaded,two);
  assert.ok(await bar.isHidden());
  assert.equal(await field.inputValue(),"");
  await field.fill("其他会话的内容");
  await page.evaluate(id=>location.hash=id,one);
  await page.waitForFunction(id=>sid===id && loaded,one);
  assert.equal(await field.inputValue(),"改成下午出发");
  assert.ok(await bar.isVisible());
  assert.equal(sent.length,0);
  assert.ok(await page.locator("#send").isDisabled());
  data.turns[0].status="completed";
  data.queued=true;
  await page.locator("#refresh").tap();
  await page.waitForFunction(()=>headBase.queued);
  assert.ok(await page.locator("#send").isDisabled());
  data.queued=false;
  await page.locator("#refresh").tap();
  await page.waitForFunction(()=>!document.getElementById("send").disabled);
  await page.locator("#send").tap();
  await page.locator("#sendState").getByText("请重试").waitFor();
  assert.ok(await bar.isVisible());
  assert.equal(await field.inputValue(),"改成下午出发");
  data.turns.unshift({id:"later",status:"completed",messages:[{id:"late",role:"codex",text:"新的桌面回复",files:[]}]});
  await page.locator("#refresh").tap();
  await page.getByText("新的桌面回复",{exact:true}).waitFor();
  await page.locator("#send").tap();
  await page.locator("#revisionDialog").waitFor();
  await shot(page,"revision-confirm");
  await page.locator("#reviewRevision").tap();
  assert.equal(sent.length,1);
  assert.equal(await field.inputValue(),"改成下午出发");
  await page.locator("#send").tap();
  await page.locator("#confirmRevision").tap();
  await bar.waitFor({state:"hidden"});
  assert.equal(sent.length,2);
  assert.ok(sent.every(b=>b.edit.turn==="turn-1" && b.text==="改成下午出发" && !b.attachments && !b.steer && !b.queueOnly));
  assert.deepEqual(sent.map(b=>b.edit.latest),["turn-1","later"]);
  assert.equal(await field.inputValue(),"原草稿");
});

test("sent message revision keeps parked notes and skills out of the request through a lost receipt",async t=>{
  const sent=[];
  let confirmed=false;
  const {page}=await mobile(t,{thread:one,width:375,height:740,api(path,req){
    if (path==="/api/skills") return {json:{skills:skillRows}};
    if (path.endsWith("/send")) { sent.push(req.postDataJSON()); return "abort"; }
    if (path.endsWith("/receipt")) return {json:{status:confirmed?"accepted":"missing"}};
  }});
  const field=page.locator("#text"),notes=page.locator("#notePicks button"),skills=page.locator("#chatSkills button");
  const pencil=page.locator("article.user").getByRole("button",{name:"编辑消息"});
  await pencil.waitFor();
  await selectForNote(page,"article.codex .message p");
  await page.locator("#noteSelection").tap();
  await page.locator("#noteText").fill("暂存的批注");
  await page.locator("#noteDone").tap();
  await field.fill("$pdf");
  await page.locator("#suggestRows button").tap();
  await field.fill("未发送的正文");
  await notes.waitFor();
  await skills.waitFor();
  await pencil.tap();
  await field.fill("只发送修改后的消息");
  assert.equal(await notes.count()+await skills.count(),0);
  await field.press("Control+Enter");
  await page.locator("#unlock").waitFor();
  assert.ok(await page.locator("#cancelRevision").isDisabled());
  assert.ok(await field.evaluate(el=>el.readOnly));
  assert.equal(sent[0].text,"只发送修改后的消息");
  assert.equal(sent[0].skills,undefined);
  confirmed=true;
  await page.locator("#refresh").tap();
  await page.locator("#revisionBar").waitFor({state:"hidden"});
  assert.equal(sent.length,1);
  assert.equal(await field.inputValue(),"未发送的正文");
  await skills.waitFor();
  await notes.tap();
  assert.equal(await page.locator("#noteText").inputValue(),"暂存的批注");
});

test("sent message editing leaves the keyboard room and Escape restores the original draft",async t=>{
  const data=head();
  data.turns[0].messages[0].text="段落和补充说明。\n".repeat(42);
  const {page,calls}=await mobile(t,{thread:one,width:320,height:640,api:p=>p.endsWith(one)?{json:data}:undefined});
  const pencil=page.locator("article.user").getByRole("button",{name:"编辑消息"}),field=page.locator("#text");
  await field.fill("之前的草稿");
  await pencil.press("Enter");
  await page.setViewportSize({width:320,height:356});
  await page.locator("body.short").waitFor();
  assert.equal(await field.inputValue(),data.turns[0].messages[0].text);
  await shot(page,"edit-keyboard");
  for (const sel of ["#cancelRevision","#text","#send"]) {
    const r=await page.locator(sel).boundingBox();
    assert.ok(r.y>=0 && r.y+r.height<=357 && r.width>=44 && r.height>=44 && r.x+r.width<=321,JSON.stringify({sel,r}));
  }
  await page.keyboard.press("Escape");
  assert.ok(await page.locator("#revisionBar").isHidden());
  assert.equal(await field.inputValue(),"之前的草稿");
  assert.ok(!calls.some(c=>c.startsWith("POST ")));
});

test("sent message edits cannot delete a turn from a steering item or repeat a partial edit",async t=>{
  const data=head(), sent=[];
  data.turns[0].messages.splice(1,0,{role:"user",id:"steer",text:"还有一个补充",files:[]});
  const {page}=await mobile(t,{thread:one,api(path,req){
    if (path.endsWith(one)) return {json:data};
    if (path.endsWith("/send")) { sent.push(req.postDataJSON()); return {json:{status:"reverted"}}; }
  }});
  const mine=page.locator("article.user"),field=page.locator("#text");
  await mine.nth(1).waitFor();
  assert.equal(await mine.nth(1).getByRole("button",{name:"编辑消息"}).count(),0);
  await mine.nth(1).getByRole("button",{name:"更多消息操作"}).tap();
  assert.equal(await page.locator("#replySheet").getByText("编辑消息").count(),0);
  await page.locator("#replyClose").tap();
  await field.fill("普通草稿");
  await mine.first().getByRole("button",{name:"编辑消息"}).tap();
  await field.fill("需要保留的修改");
  await page.locator("#send").tap();
  await page.locator("#revisionHint").filter({hasText:"未启动"}).waitFor();
  assert.equal(await field.inputValue(),"需要保留的修改");
  assert.ok(await page.locator("#send").isDisabled());
  await field.press("Control+Enter");
  await page.locator("#cancelRevision").tap();
  assert.equal(await field.inputValue(),"普通草稿");
  assert.equal(sent.length,1);
});

test("sent message copy falls back to selectable text and read-only devices cannot edit",async t=>{
  const {page,calls}=await mobile(t,{thread:one,api:p=>p==="/api/auth"?{json:{readOnly:true}}:undefined,
    init:()=>Object.defineProperty(navigator,"clipboard",{value:{writeText:async()=>{throw Error("denied")}}})});
  const mine=page.locator("article.user");
  await mine.getByRole("button",{name:"复制消息"}).tap();
  assert.equal(await page.locator("#replyExcerpt").inputValue(),head().turns[0].messages[0].text);
  await page.locator("#replyClose").tap();
  await mine.getByRole("button",{name:"更多消息操作"}).tap();
  assert.equal(await page.getByRole("button",{name:"编辑消息"}).count(),0);
  assert.ok(!calls.some(c=>c.startsWith("POST ")));
});

test("phase 1 message long press and desktop menu copy, select and quote without sending",async t=>{
  const {page,calls}=await mobile(t,{thread:one,init:()=>Object.defineProperty(navigator,"clipboard",{value:{writeText:async s=>window.copied=s}})});
  const mine=page.locator("article.user .message"),reply=page.locator("article.codex .message"),sheet=page.locator("#replySheet");
  await mine.waitFor();
  assert.equal(await page.locator("article.user .msg-tools").count(),1);
  await longTouch(page,mine,()=>sheet.waitFor());
  await sheet.getByText("复制消息",{exact:true}).tap();
  await sheet.waitFor({state:"hidden"});
  assert.equal(await page.evaluate(()=>window.copied),head().turns[0].messages[0].text);
  // Holding a reply belongs to native text selection. The toolbar and right
  // click still provide the same actions without intercepting touch handles.
  await longTouch(page,reply,()=>page.waitForTimeout(650));
  assert.ok(await sheet.isHidden());
  await reply.evaluate(el=>el.dispatchEvent(new PointerEvent("contextmenu",{pointerType:"touch",bubbles:true,cancelable:true})));
  assert.ok(await sheet.isHidden());
  await page.evaluate(()=>getSelection().removeAllRanges());
  await page.getByRole("button",{name:"更多回复操作"}).tap();
  await sheet.getByText("选择复制").tap();
  await page.locator("#replyExcerpt").evaluate(e=>e.setSelectionRange(0,2));
  await page.locator("#quoteSelection").tap();
  assert.equal((await page.locator("#text").inputValue()).trim(),"> 行程");
  await mine.click({button:"right"});await sheet.waitFor();
  await sheet.getByText("引用到草稿").tap();
  assert.match(await page.locator("#text").inputValue(),/> 把第二天/);
  await reply.click({button:"right"});await sheet.waitFor();
  await page.keyboard.press("Escape");
  await reply.evaluate(e=>getSelection().selectAllChildren(e));
  await reply.dispatchEvent("contextmenu");
  assert.ok(await sheet.isHidden());
  assert.ok(await page.evaluate(()=>getSelection().toString().includes("行程已更新")));
  assert.ok(!calls.some(c=>c.startsWith("POST ")));
});

test("phase 1 composer hooks and long-press phrase replace the draft once without sending",async t=>{
  const {page,calls}=await mobile(t,{thread:one,api(p){if(p.endsWith(one)){const d=head();d.turns[0].status="inProgress";return {json:d}}}});
  await page.locator(".codex .message").waitFor();
  const input=page.locator("#text"),compose=page.locator("#compose"),phrase=page.locator(".quick-text").first();
  const attr=k=>compose.getAttribute("data-"+k);
  assert.equal(await attr("focused"),"false");assert.equal(await attr("running"),"true");
  assert.equal(await attr("has-text"),"false");
  await input.fill("已有内容");assert.equal(await attr("focused"),"true");assert.equal(await attr("has-text"),"true");
  await page.locator("#addContent").tap();await phrase.tap();
  assert.equal(await input.inputValue(),"已有内容\n只改这一处");
  await page.locator("#addContent").tap();
  await longTouch(page,phrase,()=>page.locator("#addDialog").waitFor({state:"hidden"}));
  assert.equal(await input.inputValue(),"只改这一处");
  assert.equal(await attr("focused"),"true");
  assert.ok(!calls.some(c=>c.startsWith("POST ")));
});

test("phase 1 multiple public summaries stay opt-in and approval remains visible above the closed process",async t=>{
  const {page,calls}=await mobile(t,{thread:one,api(path,req,url){
    if(path.endsWith("/summary"))return {json:{summary:"已读取 "+url.searchParams.get("item")}};
    if(!path.endsWith(one))return;
    const data=waitingPage();
    data.turns[0].messages.splice(1,0,{role:"activity",id:"a",files:[],text:"思考",steps:[
      {kind:"thinking",summary:"first"},{kind:"command",state:"completed",ms:615},{kind:"thinking",summary:"second"}]});
    return {json:data};
  }});
  const box=page.locator(".turn-activity"), toggle=box.locator(":scope > summary");
  await toggle.waitFor();
  assert.ok(await page.locator("#actionCards button").isVisible());
  await toggle.tap();
  assert.doesNotMatch(await box.innerText(),/毫秒/);
  assert.equal(await box.locator("details.step-summary").count(),2);
  await checkTouchTargets(box.locator(".step-summary summary"));
  const reads=()=>calls.filter(c=>c.includes("/summary?"));
  assert.equal(reads().length,0);
  await box.locator(".step-summary summary").last().tap();
  await box.getByText("已读取 second",{exact:true}).waitFor();
  assert.equal(reads().length,1);
  assert.ok(reads()[0].endsWith("item=second"));
  await toggle.tap();
  assert.ok(await page.locator("#actionCards button").isVisible());
});

test("phase 1 desktop hover and keyboard reach row actions, and a closed picker stays inert",async t=>{
  const {page}=await mobile(t,{thread:one,width:900,height:845,touch:false});
  await page.locator(".codex .message").waitFor();
  const drawer=page.locator("#drawer");
  await page.locator("#openDrawer").click();
  const row=drawer.locator(".thread-row").first(),more=row.locator(".thread-menu");
  await page.locator('#drawer[data-state="open"]').waitFor();
  await page.mouse.move(800,550);
  const opacity=()=>more.evaluate(el=>getComputedStyle(el).opacity);
  assert.equal(await opacity(),"0");
  await row.hover();
  assert.equal(await opacity(),"1");
  await more.click();
  await page.locator("#threadMenu").waitFor();
  await page.keyboard.press("Escape");
  await page.locator("#threadMenu").waitFor({state:"hidden"});
  await page.keyboard.press("Escape");
  await drawer.waitFor({state:"hidden"});
  assert.ok(await more.evaluate(el=>{el.focus();return !el.matches(":focus") && el.isConnected;}));
  await page.locator("article.user .message").press("Shift+F10");
  await page.locator("#replySheet").getByText("复制消息",{exact:true}).waitFor();
  await page.keyboard.press("Escape");
  assert.ok(await drawer.isHidden());
});

test("phase 1 right swipe keeps a draft, long pressing a drawer row opens its menu and offline is the only footer notice",async t=>{
  const {page,calls}=await mobile(t,{thread:one});
  await page.locator(".codex .message").waitFor();
  await page.locator("#text").fill("还没发");
  await touchScroll(page,[123,327],[111,2]);
  const alert=page.locator("#drawerAlert");
  const item=page.locator('#drawer [data-thread="'+two+'"]');
  await item.waitFor();
  assert.ok(await alert.isHidden());
  await longTouch(page,item,()=>page.locator("#threadMenu").waitFor());
  assert.equal(new URL(page.url()).hash,"#"+one);
  await page.locator("#menuClose").tap();
  await page.evaluate(()=>window.dispatchEvent(new Event("offline")));
  await alert.waitFor();
  assert.equal(await alert.innerText(),"已离线");
  await page.evaluate(()=>window.dispatchEvent(new Event("online")));
  await alert.waitFor({state:"hidden"});
  await page.locator("#drawerClose").tap();
  await page.locator("#drawer").waitFor({state:"hidden"});
  assert.equal(await page.locator("#text").inputValue(),"还没发");
  assert.equal(calls.filter(c=>c==="GET /api/threads").length,1);
});

test("phase 1 read-only context menus never allow quoting or feedback or fetch a summary",async t=>{
  const {page,calls}=await mobile(t,{thread:one,api(path){
    if(path==="/api/auth")return {json:{readOnly:true}};
    if(!path.endsWith(one))return;
    const data=head();
    data.turns[0].messages.splice(1,0,{role:"activity",id:"a",files:[],text:"操作记录",steps:[{kind:"thinking",summary:"unavailable"}]});
    return {json:data};
  }});
  await page.locator("p.turn-activity").waitFor();
  for (const who of ["user","codex"]) {
    const body=page.locator("article."+who+" .message");
    await body.click({button:"right"});
    const sheet=page.locator("#replySheet");
    await sheet.waitFor();
    assert.doesNotMatch(await sheet.innerText(),/编辑|反馈|引用/);
    await sheet.getByText("选择复制").tap();
    assert.equal(await page.locator("#quoteSelection").count(),0);
    await page.keyboard.press("Escape");
  }
  assert.equal(await page.locator("details.turn-activity").count(),0);
  assert.ok(!calls.some(c=>c.includes("/summary?")||c.startsWith("POST ")));
});

test("phase 1 a live change from one summary to several preserves the first, no automatic retry or extra reads",async t=>{
  let stage=0,reads=0;
  const {page}=await mobile(t,{thread:one,api(path,req,url){
    if(path.endsWith("/summary")) {
      if(++reads===1)return {status:500,json:{error:"暂时没读到"}};
      return {json:{summary:"已读取 "+url.searchParams.get("item")}};
    }
    if(!path.endsWith(one))return;
    const data=head("阶段 "+stage);
    data.desktopApproval=true;
    data.turns[0].status="inProgress";
    const steps=[{kind:"thinking",summary:"first"},{kind:"command",state:"completed",ms:214+stage}];
    if(stage>1)steps.push({kind:"thinking",summary:"next"});
    data.turns[0].messages.splice(1,0,{role:"activity",id:"a",files:[],text:"思考",steps});
    return {json:data};
  }});
  const panel=page.locator("details.process"),toggle=panel.locator(":scope > summary");
  const advance=async()=>{
    stage++;
    await page.locator("#refresh").tap();
    await page.getByText("阶段 "+stage,{exact:true}).waitFor();
    await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
  };
  await page.locator("#computerApproval").waitFor();
  await toggle.tap();
  await panel.getByText("暂时没读到",{exact:true}).waitFor();
  await advance();
  assert.equal(reads,1);
  assert.ok(await panel.evaluate(el=>el.open));
  await toggle.tap();await toggle.tap();
  await panel.getByText("已读取 first",{exact:true}).waitFor();
  await advance();
  assert.equal(await panel.getAttribute("data-summary-mode"),"multiple");
  assert.ok(await panel.getByText("已读取 first",{exact:true}).isVisible());
  assert.equal(reads,2);
  await panel.locator(".step-summary summary").last().tap();
  await panel.getByText("已读取 next",{exact:true}).waitFor();
  await panel.locator(".step-summary summary").first().tap();
  await advance();
  assert.ok(await panel.getByText("已读取 first",{exact:true}).isHidden());
  assert.ok(await panel.getByText("已读取 next",{exact:true}).isVisible());
  await toggle.tap();await advance();
  assert.ok(!(await panel.evaluate(el=>el.open)));
  assert.ok(await page.locator("#computerApproval").isVisible());
  assert.equal(reads,3);
});

test("activity card fetches only the selected summary and preserves expanded steps across a live update",async t=>{
  let done=false;
  const {page,calls}=await mobile(t,{thread:one,width:360,api(path){
    if(path.endsWith("/summary")) return {json:{summary:"**核对路线**\n\n先看里程，再排休息点。"}};
    if(!path.endsWith(one)) return;
    const data=head("已经列好路线。"),turn=data.turns[0];
    turn.id=two;
    turn.status=done?"completed":"inProgress";
    const item={role:"activity",id:"activity",files:[],text:"命令 2 次 · 文件操作 1 次",steps:[
      {kind:"thinking",summary:"summary-1"},
      {kind:"read",state:"completed",ms:310},{kind:"read",state:"completed",ms:160},
      {kind:"edit",state:done?"completed":"inProgress"}]};
    if(done) item.seconds=24;
    else turn.messages.pop();
    turn.messages.splice(1,0,item);
    return {json:data};
  }});
  const box=page.locator("details.turn-activity"), toggle=box.locator(":scope > summary");
  await toggle.waitFor();
  assert.match(await toggle.innerText(),/正在编辑文件/);
  const count=()=>calls.filter(x=>x.includes("/summary?")).length;
  assert.equal(count(),0);
  await toggle.tap();
  assert.match(await box.innerText(),/读取文件/);
  assert.equal(await box.locator("details.step-summary").count(),0);
  assert.doesNotMatch(await box.innerText(),/毫秒/);
  await box.getByText("核对路线",{exact:true}).waitFor();
  assert.ok(calls.includes("GET /api/threads/"+one+"/summary?turn="+two+"&item=summary-1"));
  done=true;
  await page.locator("#refresh").tap();
  await page.getByText("已经列好路线。",{exact:true}).waitFor();
  assert.match(await toggle.innerText(),/4 步/);
  assert.match(await toggle.innerText(),/24 秒/);
  assert.ok(await box.getByText("核对路线",{exact:true}).isVisible());
  assert.equal(count(),1);
  await toggle.tap();
  assert.ok(await box.getByText("核对路线",{exact:true}).isHidden());
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),360);
});

test("activity card shows only recorded steps when there is no summary",async t=>{
  const data=head(), turn=data.turns[0];
  turn.messages.splice(1,0,{role:"activity",id:"a",text:"搜索 1 次",files:[],steps:[
    {kind:"thinking"},{kind:"web",state:"failed"},{kind:"command",state:"completed",ms:1200}]});
  const {page,calls}=await mobile(t,{thread:one,api:path=>path.endsWith(one)?{json:data}:undefined});
  const card=page.locator("details.turn-activity");
  await card.locator("summary").first().tap();
  assert.match(await card.innerText(),/失败/);
  assert.doesNotMatch(await card.innerText(),/思考摘要/);
  assert.equal(calls.filter(x=>x.includes("/summary?")).length,0);
});

async function drawerMenuFixture(t,width,height) {
  const tasks=["周末旅行计划","确认返程时间","整理上周的项目进度","沿湖步行路线","整理旅行照片","核对酒店预订","晚餐地点推荐","整理行程并导出一份方便在手机查看的清单"];
  const data=Array.from({length:28},(_,i)=>({id:one.slice(0,-3)+String(i+1).padStart(3,"0"),
    title:tasks[i%tasks.length],updatedAt:1777777777-i,createdAt:1700000000+i,
    workState:["inProgress","completed","failed","completed"][i%4]}));
  const {page,calls}=await mobile(t,{thread:one,width,height,touch:width<960,colorScheme:width===320?"dark":"light",api(path){
    if(path==="/api/auth")return {json:{csrf:"fixture",updates:true,readOnly:false}};
    if(path==="/api/threads")return {json:{threads:data,next:null}};
  }});
  await page.emulateMedia({reducedMotion:"reduce"});
  if(width<960)await showSidebar(page);
  const list=page.locator("#scrollList");
  await list.locator(".thread").first().waitFor();
  const picker=page.locator("#picker");
  const viewport=await picker.evaluate(el=>el.scrollHeight>el.clientHeight+1)?picker:list;
  await viewport.evaluate(el=>el.scrollTop=208);
  const geometry=()=>viewport.evaluate(el=>[el.scrollTop,el.clientHeight,el.getBoundingClientRect().top,
    ...Array.from(el.querySelectorAll(".thread-row"),r=>r.getBoundingClientRect().top)]);
  return {page,calls,list,geometry,data};
}

for(const [width,height] of [[320,568],[390,844],[1200,810]]) test("drawer context menu floats at its row without moving the list at "+width+"px",async t=>{
  const {page,calls,list,geometry}=await drawerMenuFixture(t,width,height);
  const target=list.locator(".thread-row").nth(7), item=target.locator(".thread"), menu=page.locator("#threadMenu");
  const before=await geometry();
  if(width<960)await longTouch(page,item,()=>menu.waitFor());
  else { await target.hover();await target.locator(".thread-menu").click(); }
  await shot(page,"row-menu-"+width);
  assert.deepEqual(await geometry(),before);
  const anchor=await target.boundingBox(),box=await menu.boundingBox(),panel=await page.locator("#drawerPanel").boundingBox();
  assert.ok(box.x>=panel.x && box.x+box.width<=panel.x+panel.width && box.y>=0 && box.y+box.height<=height);
  assert.ok(box.y>=anchor.y+anchor.height-1 || box.y+box.height<=anchor.y+1,JSON.stringify({anchor,box}));
  assert.equal(await page.locator("#menuTitle").textContent(),await item.locator(".thread-name").textContent());
  await page.keyboard.press("Escape");
  await menu.waitFor({state:"hidden"});
  assert.deepEqual(await geometry(),before);
  await item.dispatchEvent("contextmenu");
  await menu.waitFor();
  await page.mouse.click(panel.x+22,anchor.y+anchor.height+20);
  await menu.waitFor({state:"hidden"});
  assert.ok(await page.locator("#drawer").isVisible());
  assert.deepEqual(await geometry(),before);
  assert.equal(new URL(page.url()).hash,"#"+one);
  assert.ok(!calls.some(c=>c.startsWith("POST ")));
});

test("a short phone can reach the last menu item without scrolling the thread list",async t=>{
  const {page,calls}=await mobile(t,{thread:one,width:320,height:500,direct:true});
  await showSidebar(page);
  const trigger=page.locator("#drawer .thread-row:has(.thread[aria-current]) .thread-menu");
  await trigger.waitFor();
  const geometry=()=>trigger.boundingBox();
  const menu=page.locator("#threadMenu"), before=await geometry();
  await trigger.tap();
  await menu.waitFor();
  await shot(page,"menu-before-scroll");
  assert.ok(await menu.evaluate(el=>el.scrollHeight>el.clientHeight));
  const rename=page.locator("#renameChat");
  await rename.scrollIntoViewIfNeeded();
  await shot(page,"menu-after-scroll");
  assert.ok(await menu.evaluate(el=>el.scrollTop>0));
  await rename.tap();
  await page.locator("#renameDialog").waitFor();
  assert.deepEqual(await geometry(),before);
  assert.ok(!calls.some(c=>c.startsWith("POST ")));
});

test("popover motion follows the anchor, releases taps on close, and respects reduced motion",async t=>{
  const {page,list,geometry}=await drawerMenuFixture(t,390,760);
  await page.emulateMedia({reducedMotion:"no-preference"});
  const menu=page.locator("#threadMenu");
  const motion=async (selector,action)=>{
    await page.evaluate(sel=>{
      window.popEvents=[];
      window.motionAbort=new AbortController();
      for (const event of ["animationstart","transitionrun"]) document.addEventListener(event,e=>{
        if (e.target.matches(sel)) window.popEvents.push(e.animationName || e.propertyName);
      },{signal:window.motionAbort.signal});
    },selector);
    await action();
    return page.evaluate(async()=>{
      await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));
      window.motionAbort.abort();
      return window.popEvents;
    });
  };
  const before=await geometry();
  for(const top of [true,false]) {
    const buttons=list.locator(".thread-menu");
    const indices=await buttons.evaluateAll(all=>all.flatMap((button,i)=>{
      const rect=button.getBoundingClientRect(), box=button.closest("#scrollList").getBoundingClientRect();
      return rect.top>=box.top && rect.bottom<=box.bottom ? [i] : [];
    }));
    const tap=()=>buttons.nth(top?indices[0]:indices.at(-1)).tap();
    assert.ok((await motion("#threadMenu",tap)).includes("transform"));
    assert.equal(await page.locator("#drawerActions").getAttribute("data-above"),String(!top));
    await menu.evaluate(el=>Promise.allSettled(el.getAnimations().map(a=>a.finished)));
    const [y,h]=await menu.evaluate(el=>[parseFloat(getComputedStyle(el).transformOrigin.split(" ")[1]),el.offsetHeight]);
    assert.ok(Math.abs(y-(top?0:h))<1);
    assert.ok((await motion("#threadMenu",()=>page.keyboard.press("Escape"))).includes("opacity"));
    assert.ok(await menu.evaluate(el=>el.hidden && getComputedStyle(el).pointerEvents==="none"));
    await menu.waitFor({state:"hidden"});
    assert.deepEqual(await geometry(),before);
  }
  const sort=page.locator("#drawerManage"),filter=page.locator("#filterThreads");
  assert.ok((await motion("#sortMenu",()=>sort.tap())).includes("transform"));
  await sort.tap();
  assert.ok((await motion("#overview",()=>filter.tap())).includes("transform"));
  await filter.tap();
  await page.emulateMedia({reducedMotion:"reduce"});
  assert.deepEqual(await motion("#sortMenu",()=>sort.tap()),[]);
  await sort.tap();
  assert.ok(await page.locator("#sortMenu").isHidden());
});

test("chat and composer popovers animate from their own edges without stealing focus",async t=>{
  const {page}=await mobile(t,{thread:one,width:390,height:780,init:()=>{
    window.popups=[];
    document.addEventListener("animationstart",e=>window.popups.push(e.target.id));
  }});
  await page.locator("article.user").waitFor();
  await page.locator("#chatMenu").tap();
  await page.waitForFunction(()=>window.popups.includes("threadMenu"));
  await page.locator("#menuClose").tap();
  await page.getByRole("button",{name:"更多回复操作"}).tap();
  await page.waitForFunction(()=>window.popups.includes("replySheet"));
  await page.keyboard.press("Escape");
  await page.locator("#addContent").tap();
  await page.waitForFunction(()=>window.popups.includes("chatTools"));
  await page.keyboard.press("Escape");
  assert.ok(await page.locator("#addContent").evaluate(e=>e===document.activeElement));
});

test("drawer context menu keeps long search hits and their neighbours still through focus and a tap on more",async t=>{
  const data=rows.map(row=>({...row,title:"周末出行沿湖步行路线和酒店",project:"work",continuous:true,attention:"computer"}));
  const {page}=await mobile(t,{thread:one,width:320,height:700,api(path){
    if(path==="/api/threads")return {json:{threads:data,sidebar:{projects:[{id:"work",name:"出行计划"}],sections:[]}}};
  }});
  await showSidebar(page);
  await page.locator("#search").fill("周末");
  await page.locator(".thread-row mark").first().waitFor();
  const more=page.locator(".thread-menu").first(), second=page.locator(".thread-row").nth(1);
  const before=await second.boundingBox();
  await more.focus();
  assert.deepEqual(await second.boundingBox(),before);
  await more.tap();
  await page.locator("#threadMenu").waitFor();
  assert.deepEqual(await second.boundingBox(),before);
  await page.keyboard.press("Escape");
  assert.deepEqual(await second.boundingBox(),before);
  assert.equal(await page.locator("#search").inputValue(),"周末");
});

test("drawer context menu never stays over a different row after scrolling or a list refresh",async t=>{
  const {page,calls,list,data}=await drawerMenuFixture(t,390,844);
  const menu=page.locator("#threadMenu"), target=page.locator('[data-thread="'+data[7].id+'"]');
  await target.dispatchEvent("contextmenu");
  await menu.waitFor();
  await list.evaluate(el=>el.scrollTop+=80);
  await menu.waitFor({state:"hidden"});
  await target.dispatchEvent("contextmenu");
  await menu.waitFor();
  data[7].title="电脑上刚刚改过的标题";
  await page.evaluate(()=>list(false,true));
  await target.filter({hasText:data[7].title}).waitFor();
  assert.ok(await menu.isHidden());
  assert.equal(new URL(page.url()).hash,"#"+one);
  assert.ok(!calls.some(c=>c.startsWith("POST ")));
});

test("drawer filter and sort open over the list, preserving scroll and selection until a different choice",async t=>{
  const {page,geometry,list}=await drawerMenuFixture(t,390,844);
  const filter=page.locator("#filterThreads"), selected=page.locator('[data-filter="inProgress"]');
  const before=await geometry();
  await filter.tap();
  await shot(page,"filter-menu");
  assert.deepEqual(await geometry(),before);
  await page.keyboard.press("Escape");
  assert.ok(await page.locator("#overview").isHidden());
  await page.locator("#drawerManage").tap();
  assert.deepEqual(await geometry(),before);
  await page.keyboard.press("Escape");
  await filter.tap();
  await selected.tap();
  assert.equal(await filter.getAttribute("aria-expanded"),"false");
  assert.match(await filter.innerText(),/进行中/);
  assert.equal(await list.locator(".thread").count(),7);
  await shot(page,"filter-applied");
  await filter.tap();
  await filter.tap();
  assert.equal(await list.locator(".thread").count(),7);
  await filter.tap();
  await page.locator('[data-filter="all"]').tap();
  assert.equal(await list.locator(".thread").count(),28);
});

test("drawer sort stays by its button, does not move on reselect and returns straight to the same list",async t=>{
  const data=Array.from({length:18},(_,i)=>({id:one.slice(0,-3)+String(i+1).padStart(3,"0"),
    title:"周末路线 "+(i+1),updatedAt:1777777777-i,createdAt:1700000000+i}));
  const {page,calls}=await mobile(t,{thread:one,width:390,height:844,api(path){
    if(path==="/api/threads") return {json:{threads:data,next:null}};
  }});
  const drawer=page.locator("#drawer"), list=page.locator("#scrollList");
  const trigger=page.locator("#drawerManage"), menu=page.getByRole("menu",{name:"会话排序"});
  const update=page.getByRole("menuitemradio",{name:"按更新时间"}), create=page.getByRole("menuitemradio",{name:"按创建时间"});
  const first=drawer.locator(".thread-name").first();
  await page.locator("#openDrawer").tap();
  await first.waitFor();
  await list.evaluate(el=>el.scrollTop=182);
  const top=()=>list.evaluate(el=>el.scrollTop);
  const reads=calls.filter(c=>c==="GET /api/threads").length;
  await trigger.tap(); await menu.waitFor();
  assert.deepEqual(await menu.getByRole("menuitemradio").allTextContents(),["按更新时间","按创建时间"]);
  assert.ok(await page.locator("#replySheet").isHidden());
  assert.equal(await update.getAttribute("aria-checked"),"true");
  assert.equal(await create.getAttribute("aria-checked"),"false");
  const b=await trigger.boundingBox(), m=await menu.boundingBox();
  assert.ok(Math.abs(m.x+m.width-b.x-b.width)<14 && Math.abs(m.y-b.y-b.height)<18 && m.height<=130,JSON.stringify({m,b}));
  await update.tap();
  assert.equal(await trigger.getAttribute("aria-expanded"),"false");
  await menu.waitFor({state:"hidden"});
  assert.ok(await menu.isHidden() && await drawer.isVisible());
  assert.equal(await top(),182);
  await trigger.tap(); await create.tap();
  await menu.waitFor({state:"hidden"});
  assert.ok(await menu.isHidden() && await drawer.isVisible());
  assert.equal(await first.innerText(),data.at(-1).title);
  assert.equal(await top(),0);
  await trigger.tap();
  assert.equal(await create.getAttribute("aria-checked"),"true");
  await page.locator("#drawerRecent").tap();
  await menu.waitFor({state:"hidden"});
  assert.ok(await menu.isHidden() && await drawer.isVisible());
  assert.equal(new URL(page.url()).hash,"#"+one);
  await trigger.tap();
  await page.keyboard.press("Escape");
  await menu.waitFor({state:"hidden"});
  assert.ok(await drawer.isVisible());
  assert.equal(await first.innerText(),data.at(-1).title);
  assert.equal(calls.filter(c=>c==="GET /api/threads").length,reads);
  assert.ok(!calls.some(c=>c.startsWith("POST")));
  await page.reload();
  await page.locator("#openDrawer").tap();
  assert.equal(await first.innerText(),data.at(-1).title);
  await trigger.tap();
  assert.equal(await create.getAttribute("aria-checked"),"true");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Enter");
  assert.equal(await first.innerText(),data[0].title);
});

test("drawer sort fits a short screen and shows the actual fallback if creation time is missing",async t=>{
  const {page}=await mobile(t,{thread:one,width:320,height:330,
    init:()=>localStorage.setItem("roamdeck.drawer",JSON.stringify({sort:"createdAt",pins:{},folders:[],filed:{}}))});
  await page.locator("#openDrawer").tap();
  await page.locator("#drawer .thread-name").first().waitFor();
  const trigger=page.locator("#drawerManage");
  await trigger.tap();
  const menu=page.getByRole("menu",{name:"会话排序"});
  await menu.waitFor();
  const m=await menu.boundingBox();
  assert.ok(m.x>=0 && m.x+m.width<=320 && m.y>=0 && m.y+m.height<=330);
  assert.equal(await menu.getByRole("menuitemradio",{name:"按更新时间"}).getAttribute("aria-checked"),"true");
  assert.ok(await menu.getByRole("menuitemradio",{name:"按创建时间"}).isDisabled());
  await page.touchscreen.tap(304,237);
  await menu.waitFor({state:"hidden"});
  assert.ok(await menu.isHidden() && await page.locator("#drawer").isVisible());
});

test("horizontal code, text selection and vertical scrolling do not trigger the drawer",async t=>{
  const {page}=await mobile(t,{thread:one,width:360,height:680,api(path){
    if(path.endsWith(one))return {json:head("长段落。\n\n".repeat(22)+"\x60\x60\x60js\n"+"const route = ".repeat(59)+"\n\x60\x60\x60\n\n普通文字。")};
  }});
  const code=page.locator("#messages pre").first(), drawer=page.locator("#drawer");
  await code.waitFor();
  await code.scrollIntoViewIfNeeded();
  assert.ok(await code.evaluate(el=>el.scrollWidth>el.clientWidth));
  const box=await code.boundingBox();
  const url=page.url();
  await touchScroll(page,[85,box.y+box.height/2],[135,0]);
  assert.ok(await drawer.isHidden());
  assert.equal(page.url(),url);
  await touchScroll(page,[264,box.y+box.height/2],[-151,0]);
  await page.waitForFunction(()=>document.querySelector("#messages pre").scrollLeft>20);
  assert.ok(await drawer.isHidden());
  assert.ok(await page.locator("#findDialog").isHidden());
  const p=page.locator("#messages .codex p").last();
  await p.evaluate(el=>window.getSelection().selectAllChildren(el));
  await touchScroll(page,[68,220],[141,0]);
  assert.ok(await drawer.isHidden());
  await page.evaluate(()=>window.getSelection().removeAllRanges());
  await touchScroll(page,[90,190],[90,170]);
  assert.ok(await drawer.isHidden());
});

test("local search, pagination, scroll position and per-thread drafts survive navigation",async t=>{
  const moreId="00000000-0000-4000-8000-000000000003";
  const {page,calls}=await mobile(t,{width:390,height:844,api(path,req,url){
    if(path==="/api/threads")return {json:url.search ? {threads:[rows[1],{id:moreId,title:"周末路线核对"}],next:null} :
      {threads:[...rows,...["设计规范与动效方案","部署前的准备工作","城市摄影路线推荐","漫游终端 · 新版界面检查",
       "工作流自动化建议","读书笔记整理","消息搜索体验","视频时间线检查"].map((title,i)=>({
        id:"00000000-0000-4000-8000-00000000001"+i,title,updatedAt:Math.floor(Date.now()/1000)-(i*1800+60)
      }))],next:"older"}};
    if(path.endsWith("000010"))return {json:{...head(),title:"设计规范与动效方案"}};
    if(path.endsWith(moreId))return {json:{...head(),title:"周末路线核对"}};
    if(path.endsWith("000013"))return {json:{...head(),title:"漫游终端 · 新版界面检查"}};
  }});
  await showSidebar(page);
  await page.locator("#threads button").first().waitFor();
  await shot(page,"list");
  const before=calls.length;
  await page.locator("#search").fill("周末");
  assert.equal(await page.locator("#threads .thread").count(),1);
  assert.equal(await page.locator("#threads mark").textContent(),"周末");
  await shot(page,"search");
  await page.locator("#search").press("Enter");
  assert.equal(await page.evaluate(()=>document.activeElement.dataset.thread),one);
  assert.equal(calls.length,before);
  await page.locator("#moreThreads").click();
  await page.getByText("周末路线核对").waitFor();
  assert.equal(await page.locator("#threads .thread").count(),2);
  await page.locator("#threads button").first().click();
  await page.locator("#messages article").first().waitFor();
  await page.locator("#text").fill("第一条未发送");
  await showSidebar(page);
  await page.locator("#picker").waitFor();
  assert.equal(await page.locator("#search").inputValue(),"");
  await page.getByText("有草稿").waitFor();
  await page.getByText("周末路线核对").click();
  await page.locator("#messages article").first().waitFor();
  assert.equal(await page.locator("#text").inputValue(),"");
  await showSidebar(page);
  await page.locator("#search").fill("周末");
  const clear=page.getByRole("button",{name:"清空搜索"});
  assert.ok((await clear.boundingBox()).width>=44);
  await clear.click();
  assert.equal(await page.locator("#search").inputValue(),"");
  assert.equal(await page.locator("#threads .thread").count(),11);
  const scroll=page.locator("#scrollList");
  const top=await scroll.evaluate(el=>{el.scrollTop=185;return el.scrollTop;});
  assert.ok(top>0);
  // Tap the visible row directly. Locator.click can scroll the list before dispatching pointerdown.
  const target=page.locator('[data-thread="00000000-0000-4000-8000-000000000013"]');
  const item=await target.boundingBox();
  await page.touchscreen.tap(item.x+item.width/2,item.y+item.height/2);
  await page.waitForURL("**/#00000000-0000-4000-8000-000000000013");
  await showSidebar(page);
  await page.locator("#picker").waitFor();
  const restored = await scroll.evaluate(el=>el.scrollTop);
  assert.ok(Math.abs(restored-top)<2,"restored "+restored+"px instead of "+top+"px");
  await page.locator('[data-thread="'+one+'"]').click();
  await page.locator("#messages article").first().waitFor();
  assert.equal(await page.locator("#text").inputValue(),"第一条未发送");
  assert.equal(calls.filter(s=>s.startsWith("GET /api/threads?")).length,1);
  assert.equal(calls.filter(s=>s==="GET /api/threads").length,1);
});

test("annotation cards keep quoted text, comments, copy and search on a narrow phone",async t=>{
  const data=head("这一步可以省去。");
  const request=data.turns[0].messages[0];
  request.text="安装时能跳过确认吗？";
  request.annotations=[{quote:"请在电脑上确认。",comment:"我不喜欢这个步骤。"},
    {quote:"<img src=x> "+("长文字".repeat(15)),comment:""}];
  const {page}=await mobile(t,{width:320,thread:one,
    init:()=>Object.defineProperty(navigator,"clipboard",{value:{writeText:async text=>{window.copied=text;}}}),
    api:path=>path.endsWith(one)?{json:data}:undefined});
  const note=page.locator("#messages .annotation");
  await note.first().waitFor();
  assert.equal(await note.count(),2);
  assert.equal(await note.locator("img").count(),0);
  assert.equal(await note.locator(".comment").innerText(),request.annotations[0].comment);
  await page.evaluate(()=>document.fonts.ready);
  assert.ok(await page.locator("#messages").evaluate(e=>e.scrollWidth<=e.clientWidth));
  await shot(page,"annotation");
  await page.locator("article.user .message").dispatchEvent("contextmenu");
  await page.locator("#replySheet").getByRole("button",{name:"复制消息",exact:true}).tap();
  assert.equal(await page.evaluate(()=>window.copied),
    "> 请在电脑上确认。\n我不喜欢这个步骤。\n\n> "+request.annotations[1].quote+"\n\n"+request.text);
  await page.locator("#chatMenu").tap();
  await page.locator("#findChat").tap();
  await page.locator("#findQuery").fill("不喜欢");
  assert.equal(await page.locator(".find-hit").count(),1);
  await page.locator(".find-hit").tap();
  assert.equal(await page.locator("article.user.found").count(),1);
});

test("formatted replies are text-only, with separate copies and lazy attachments",async t=>{
  const code="console.log('hello')", response=[
    "## 第二天 · 沿湖散步","从 **北门码头** 出发，步行约 25 分钟。","",
    "- 沿湖步道，早上人少","- 在观景台休息","","| 路段 | 距离 |","| --- | --- |","| 码头 → 观景台 | 1.2 km |",
    "", "~~~js",code,"~~~","<img onerror=bad src=/bad.png>"
  ].join("\n");
  const {page,calls}=await mobile(t,{width:390,height:844,thread:one,colorScheme:"dark",
    init:()=>Object.defineProperty(navigator,"clipboard",{value:{writeText:async v=>{window.copied=v;}}}),
    api(path){if(path.endsWith(one)){
      const data=head(response); data.turns[0].messages[1].files=["路线.pdf"];return {json:data};
    }}});
  await page.locator("#messages pre").waitFor();
  assert.equal(await page.locator("#replyStart").isVisible(),false);
  assert.equal(await page.locator("#messages img").count(),0);
  assert.equal(await page.locator("#messages table tr").count(),2);
  assert.equal(await page.locator("#messages a").count(),1);
  assert.ok(!calls.some(s=>s.includes("/file?")));
  await page.getByRole("button",{name:"复制代码"}).click();
  assert.equal(await page.evaluate(()=>window.copied),code);
  await shot(page,"reply-dark");
  await page.getByRole("button",{name:"复制",exact:true}).click();
  assert.equal(await page.evaluate(()=>window.copied),response);
});

test("manual refresh keeps the reading position until the new message is requested",async t=>{
  let count=0;
  const {page}=await mobile(t,{width:390,height:844,thread:one,api(path,req,url){
    if(!path.endsWith(one))return;
    const data=head("路程不长，沿着栈道往前走就到了。".repeat(125));
    if(url.search) {
      data.turns[0].id="older";return {json:data};
    }
    data.next="past";
    if(++count>1)data.turns.unshift({id:"newest",status:"completed",messages:[
      {role:"codex",id:"latest",text:"还有一条稍短的路线。",files:[]}
    ]});
    return {json:data,headers:{ETag:'"rev'+count+'"'}};
  }});
  await page.locator("#messages article").first().waitFor();
  const box=page.locator("#history");
  await box.evaluate(el=>el.scrollTop=240);
  await page.locator("#jumpBottom").waitFor();
  await page.locator("#refresh").click();
  await page.getByText("有新消息").waitFor();
  assert.ok(await page.locator("#jumpBottom").isHidden(),"the notice already takes the reader to the end");
  assert.ok(Math.abs(await box.evaluate(el=>el.scrollTop)-240)<3);
  await page.locator("#latest").click();
  await page.locator("#latest").waitFor({state:"hidden"});
  await page.waitForFunction(()=>!jumping);
  assert.ok(await box.evaluate(el=>el.scrollHeight-el.scrollTop-el.clientHeight<2));
  await box.evaluate(el=>el.scrollTop=1);
  await page.locator("#messages article").nth(4).waitFor();
  assert.ok(await box.evaluate(el=>el.scrollTop>500));
});

test("short keyboard view, read-only mode, long strings and reduced motion",async t=>{
  const {page}=await mobile(t,{width:320,height:620,thread:one,api(path){
    if(path==="/api/auth")return {json:{readOnly:true}};
    if(path.endsWith(one)){
      const data=head("a".repeat(2000));data.title="标题".repeat(66);
      data.turns[0].messages[1].files=["b".repeat(150)];return {json:data};
    }
  }});
  await page.emulateMedia({reducedMotion:"reduce"});
  await page.locator("#messages article").first().waitFor();
  assert.equal(await page.locator("#compose").isVisible(),false);
  assert.equal(await page.locator("#messages a").count(),0);
  assert.ok(await page.locator("#chatReadOnly").isVisible());
  for(const [width,height] of [[320,620],[412,808],[780,340]]) {
    await page.setViewportSize({width,height});
    await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    assert.equal(await page.evaluate(()=>document.getAnimations().length),0);
    assert.ok(await page.locator("#chatReadOnly").isVisible(), "read-only mode must remain visible on rotation");
  }
});

test("no duplicate post on slow send, only a lost confirmation triggers a receipt lookup",async t=>{
  let resolveSend;
  const delayed=new Promise(resolve=>resolveSend=resolve);
  let posts=0;
  const {page,calls}=await mobile(t,{thread:one,api:async path=>{
    if(path.endsWith("/send")) {
      posts++;
      if(posts===1){await delayed;return {json:{status:"accepted"}};}
      return "abort";
    }
  }});
  await page.locator("#messages article").first().waitFor();
  assert.ok(await page.locator("#send").isDisabled());
  await page.locator("#text").fill("先前的草稿");
  const first=page.waitForRequest(req=>req.url().endsWith("/send"));
  await page.locator("#compose").evaluate(el=>{el.requestSubmit();el.requestSubmit();});
  await first;
  assert.ok(await page.locator("#send").isDisabled());
  resolveSend();
  await page.getByText("已交给原会话。").waitFor();
  assert.equal(await page.locator("#text").inputValue(),"");
  assert.equal(posts,1);
  assert.equal(calls.filter(s=>s.includes("/receipt?")).length,0);
  await page.locator("#text").fill("这条回执丢失");
  await page.locator("#text").press("Control+Enter");
  await page.locator("#unlock").waitFor();
  assert.equal(posts,2);
  assert.ok(calls.some(s=>s.includes("/receipt?")));
  await page.reload();
  await page.locator("#unlock").waitFor();
  assert.equal(posts,2);
});

async function desktop(t,overrides={},width=740,height=680) {
  const context=await browser.newContext({viewport:{width,height},locale:"zh-CN",serviceWorkers:"block"});
  const page=await context.newPage(),errors=[];
  page.on("pageerror",err=>errors.push(err.message));
  t.after(async()=>{await context.close();assert.deepEqual(errors,[]);});
  page.setDefaultTimeout(Number(process.env.ROAMDECK_TEST_TIMEOUT_MS) || 3000);
  await page.addInitScript(props=>{
    const state=window.fixture={desktop:"running",bridge:"off",edge:"off",url:"",qr:"",locked:[],
      setup:true,hasPassword:true,hasLogin:true,shared:false,sharingStarted:false,activeEntries:[],
      direct:{configured:false,terms:"test-terms",devices:[]},username:"admin",hasNote:false,domain:"",email:"",configured:false,...props};
    window.actions=[];
    window.trayListeners={};
    window.__TAURI__={event:{listen:async (event, callback)=>{window.trayListeners[event]=callback;}},core:{invoke:async (name,request)=>{
      if(name==="ready") return true;
      const {action,fields}=request;
      window.actions.push(action);
      if (action==="status" && state.unavailable) throw Error("本地服务已断开");
      if (action==="startup_configure") {
        if (state.startupFailure) throw Error("启动设置保存失败");
        Object.assign(state.startup,fields);
        if ("restoreDirect" in fields) {
          state.startup.armed=!!fields.restoreDirect && !!state.direct.online;
          if (!fields.restoreDirect) Object.assign(state.startup,{startShared:false,waiting:false});
        }
      }
      if (state.startup && ["direct_stop","stop"].includes(action))
        Object.assign(state.startup,{waiting:false,armed:false});
      if (action==="update_configure") Object.assign(state.update,fields);
      if (action==="update_check") Object.assign(state.update,{state:"available",version:"1.2.3",
        total:2048,notes:"更新说明 <img src=x>，仅作为文字显示。"});
      if (action==="update_download") Object.assign(state.update,{state:"downloading",received:1024});
      if (action==="update_defer") {
        if (fields.version!==state.update.version || !state.update.canDefer) throw Error("未确认版本");
        state.update.deferred=fields.enabled;
      }
      if (action==="update_full") Object.assign(state.update,{state:"available",incremental:false,error:""});
      if (action==="update_prepare") {
        if (!state.update.incremental && state.taskBusy) throw Error("Codex 还有进行中的任务。请等任务完成再安装。");
        if (!state.shared || fields.version!==state.update.version) throw Error("共享状态已变化");
        return {...structuredClone(state),updateConfirm:"update-only"};
      }
      if (action==="update_install") {
        if (fields.version!==state.update.version || state.update.blocker) throw Error("未确认版本");
        if (state.shared && fields.confirm!=="update-only") throw Error("未确认共享退出");
        if (!state.update.incremental && state.taskBusy) throw Error("共享后台还有排队消息。请等队列处理完再安装。");
        state.update.state="installing";
      }
      if (action==="shared_start" && fields.prepare==="independent") return {...state,switchConfirm:"single-use"};
      if (action==="shared_start" && state.desktop==="running" && fields.confirm!=="single-use") throw Error("请确认");
      if (action==="shared_start") Object.assign(state,state.pauseLaunch?{sharingStarted:true}:{desktop:"running",shared:true});
      if (action==="direct_configure") {
        if (!fields.token || fields.terms!==state.direct.terms) throw Error("需要同意条款并提供令牌");
        Object.assign(state.direct,{configured:true,host:"rd."+fields.domain,domain:fields.domain,provider:fields.provider});
      }
      if (action==="direct_start") {state.bridge="write";Object.assign(state.direct,{active:true,online:false});}
      if (action==="direct_stop") Object.assign(state.direct,{active:false,online:false,code:"",url:"",qr:""});
      if (action==="disconnect" && state.disconnectError) throw Error("未收到断开确认");
      if (action==="start") state.bridge=fields.readOnly?"read":"write";
      if (action==="stop") state.bridge="off";
      if (action==="setup") {state.setup=true;if(fields.password) state.hasLogin=state.hasPassword=true;}
      if (action==="configure") {
        if(!fields.email || !fields.domain)throw Error("请输入固定域名和邮箱");
        state.email=fields.email;state.domain=fields.domain;state.configured=true;
      }
      if (action==="publish") {state.bridge="write";state.edge="connecting";}
      if (action==="lan_networks") state.lanChoices=["192.168.50.10/24"];
      if (action==="lan_start") {
        if (fields.address !== state.lanChoices[0]) throw Error("地址已变化");
        state.bridge="write";
        state.lan={address:fields.address,url:"http://192.168.50.10:8792",network:"192.168.50.0/24",port:8792,
          qr:"/icon.png",code:"01234567",device:"",paired:false};
      }
      if (action==="lan_stop" || action==="stop") state.lan=null;
      if (action==="tailscale_start") {
        if (state.tailscaleFailure) throw Error(state.tailscaleFailure);
        if (Object.keys(fields).length) throw Error("不能手工指定网卡");
        state.bridge="write";
        state.tailscale={url:"http://100.99.1.7:8792",port:8792,qr:"/icon.png",code:"00428163",paired:false,error:""};
        state.activeEntries.push("tailscale");
      }
      if (action==="tailscale_https") {
        if (Object.keys(fields).length) throw Error("不能写入公网备用地址");
        state.direct.tailscaleLinked=true;
        state.tailscale={shared:true,url:state.direct.url,port:48673,qr:"/icon.png",error:"",
          dnsAddress:"100.99.1.7",dnsDomain:state.direct.host,lastQuery:0,lastSeen:0};
        state.activeEntries.push("tailscale");
      }
      if (action==="tailscale_stop" && state.tailscale?.shared || action==="tailscale_remove")
        Object.assign(state.direct,{tailscaleLinked:false,tailscaleLegacy:false});
      if (action==="tailscale_stop" || action==="stop") {
        state.tailscale=null;
        state.activeEntries=state.activeEntries.filter(e=>e!=="tailscale");
      }
      if (action==="direct_approval") state.direct.devices.find(d=>d.id===fields.id).commandApproval=fields.enabled;
      if (action==="direct_renew") {
        const d=state.direct.devices.find(d=>d.id===fields.id);
        if (!d || state.renewFailed) throw Error("浏览器已过期或已撤销，请重新配对。");
        const now=Math.floor(Date.now()/1000);
        if (d.remember) d.renewUntil=now+30*86400;
        else d.expires=now+6*3600;
      }
      if (action==="direct_revoke") state.direct.devices=state.direct.devices.filter(d=>d.id!==fields.id);
      if (action==="direct_pair") Object.assign(state.direct,{code:"0123456789",seconds:180,readOnly:fields.readOnly});
      if (action==="direct_cancel") state.direct.code="";
      if (action==="disconnect") {state.edge="off";state.url="";state.qr="";}
      if (action==="unlock_login")state.locked=state.locked.filter(row=>row.id!==fields.id);
      return structuredClone(state);
    }}};
  },overrides);
  await context.route("**/*",route=>{
    const url=new URL(route.request().url()),name=url.pathname.slice(1)||"index.html";
    if(url.origin!==origin || !["index.html","desk.css","desk.js","icon.png","deskfont.otf"].includes(name))
      return route.abort();
    const folder=["icon.png","deskfont.otf"].includes(name) ? "dist" : "ui";
    return route.fulfill({path:join(home,"desktop",folder,name)});
  });
  await page.goto(origin+"/");
  await page.waitForFunction(()=>window.actions.includes("status"));
  return page;
}

test("independent Desktop switches with inline confirmation and no close on cancel",async t=>{
  const page=await desktop(t,{desktopSwitch:{phase:"idle"}},545,625);
  const start=page.locator("#quickSharedStart"), prompt=page.locator("#switchPrompt");
  await start.filter({hasText:"切换到共享后台"}).click();
  await prompt.waitFor();
  assert.ok(await page.evaluate(()=>document.body.scrollWidth<=innerWidth));
  assert.equal(await page.locator("dialog[open]").count(),0);
  assert.match(await prompt.innerText(),/ChatGPT/);
  await shot(page,"desktop-switch");
  await page.locator("#switchCancel").click();
  assert.equal(await page.evaluate(()=>window.fixture.shared),false);
  await page.locator("#desktopSharedBtn").click();
  await page.locator("#switchConfirm").click();
  await page.locator("#desktopDetailTitle").filter({hasText:"已共享"}).waitFor();
  assert.ok(await prompt.isHidden());
  await page.locator("#backBtn").click();
  assert.ok(await start.isHidden());
});

test("shared startup only from a stopped Desktop, with explicit connection status",async t=>{
  const page=await desktop(t,{desktop:"stopped"},510,555);
  const start=page.locator("#quickSharedStart");
  await start.waitFor();
  assert.ok(await page.evaluate(()=>document.body.scrollWidth<=innerWidth));
  await start.focus();
  await page.keyboard.press("Enter");
  await page.locator("#desktopState").filter({hasText:"已共享"}).waitFor();
  assert.ok(await start.isHidden());
  assert.match(await page.locator("#desktopInfo").innerText(),/单独授权/);
  assert.deepEqual(await page.evaluate(()=>window.actions.filter(a=>a!=="status")),["shared_start"]);
});

const configuredDirect={configured:true,active:false,online:false,provider:"dynv6",domain:"demo.example.test",
  host:"rd.demo.example.test",port:48673,terms:"test-terms",certStatus:"valid",expires:1953500000,devices:[],
  configError:"",devicesError:"",error:"",unreadable:false,code:"",lastSeen:0};
const activeDirect={...configuredDirect,active:true,online:true,url:"https://rd.demo.example.test:48673/",
  message:"HTTPS 直连已开启",qr:"/icon.png",updated:1781200000,lastSeen:1781200000};
const changeDesktop=(page,fields)=>page.evaluate(fields=>{Object.assign(window.fixture,fields);return poll();},fields);
const actions=page=>page.evaluate(()=>window.actions.filter(a=>a!=="status"));

const idleUpdate={state:"idle",current:"1.2.2",mode:"system",proxy:"",auto:false,version:"",
  notes:"",error:"",blocker:"",checked:0,total:0,received:0};
const startupDefaults={autoStart:false,restoreDirect:false,startShared:false,armed:false,waiting:false,
  readError:"",autoError:"",error:""};
test("startup options are independent, explicit and reversible at minimum window width",async t=>{
  const page=await desktop(t,{startup:startupDefaults,direct:activeDirect,bridge:"write",update:{...idleUpdate,current:"0.26.0"}},510,555);
  await page.evaluate(()=>window.trayListeners["roamdeck-navigate"]({payload:"settings"}));
  const login=page.locator("#autoStart"), restore=page.locator("#restoreDirect");
  const shared=page.locator("#loginShared");
  assert.ok(await shared.isDisabled());
  assert.ok(await page.locator("#restoreOptions").isHidden());
  await login.check();
  await shared.check();
  assert.ok(await shared.isChecked());
  assert.ok(!await restore.isChecked());
  await restore.check();
  await page.locator("#startShared").selectOption("shared");
  assert.match(await page.locator("#resumeStatus").innerText(),/下次恢复/);
  assert.ok(await page.evaluate(()=>document.body.scrollWidth<=innerWidth));
  await page.evaluate(()=>{window.scrollTo(0,0);document.activeElement.blur();feedback();});
  await shot(page,"settings-startup-small");
  await page.setViewportSize({width:740,height:680});
  await shot(page,"settings-startup");
  await login.uncheck();
  assert.ok(await shared.isDisabled());
  assert.ok(await restore.isChecked());
  await restore.uncheck();
  assert.ok(await shared.isChecked());
  assert.ok(await page.locator("#restoreOptions").isHidden());
  assert.equal(await page.evaluate(()=>window.fixture.direct.online),true);
  assert.deepEqual(await actions(page),Array(6).fill("startup_configure"));
  await changeDesktop(page,{startupFailure:true});
  await login.click();
  await page.locator("#startupError").filter({hasText:"保存失败"}).waitFor();
  assert.ok(!await login.isChecked());
  await changeDesktop(page,{startup:{...startupDefaults,autoError:"同名启动项",readError:"设置无法读取"}});
  assert.ok(await restore.isDisabled() && await login.isDisabled());
  assert.equal(await page.locator("#autoStartError").innerText(),"同名启动项");
});

test("waiting for Codex can be cancelled on Home without starting a new connection",async t=>{
  const page=await desktop(t,{startup:{...startupDefaults,restoreDirect:true,armed:true,waiting:true},
    direct:configuredDirect,desktop:"stopped"});
  assert.match(await page.locator("#heroMain").innerText(),/等待 Codex/);
  assert.equal(await page.locator("#heroStop").innerText(),"取消恢复");
  await page.locator("#heroStop").click();
  assert.ok(await page.locator("#heroStop").isHidden());
  await changeDesktop(page,{desktop:"running",shared:true});
  assert.deepEqual(await actions(page),["direct_stop"]);
});

test("tray menu is keyboard operable, fits the flyout and drops stale actions",async t=>{
  const context=await browser.newContext({viewport:{width:292,height:264},locale:"zh-CN",deviceScaleFactor:1.5});
  const page=await context.newPage(),errors=[];
  page.on("pageerror",err=>errors.push(err.message));
  t.after(async()=>{await context.close();assert.deepEqual(errors,[]);});
  await page.addInitScript(()=>{
    window.info={line:"IPv6 直连已开启",badge:"Codex 已共享",label:"关闭 IPv6 直连",operation:"stop",tone:"on",auto:true};
    window.actions=[];
    window.__TAURI__={core:{invoke:async (cmd,{action})=>{
      if(cmd!=="tray_action") throw Error("unexpected command");
      if(action==="status") {
        if(!window.info) throw Error("offline");
        return {...window.info};
      }
      window.actions.push(action);
      if(action==="stop") return window.info={...window.info,operation:"start",label:"开启 IPv6 直连",tone:"off",line:"手机入口已关闭"};
    }}};
  });
  await context.route("**/*",route=>{
    const url=new URL(route.request().url()), file=url.pathname.slice(1);
    if(url.origin!==origin || !["tray.html","tray.css","tray.js","icon.png","deskfont.otf"].includes(file))
      return route.abort();
    return route.fulfill({path:join(home,"desktop","dist",file)});
  });
  await page.goto(origin+"/tray.html");
  await page.locator("#entryLabel").filter({hasText:"关闭 IPv6 直连"}).waitFor();
  await page.evaluate(()=>document.fonts.ready);
  await shot(page,"tray-online");
  assert.ok(await page.evaluate(()=>panel.scrollHeight<=panel.clientHeight && panel.scrollWidth<=panel.clientWidth));
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  assert.equal(await page.locator("#entryLabel").innerText(),"开启 IPv6 直连");
  assert.equal(await page.locator("#summary").innerText(),"手机入口已关闭");
  await shot(page,"tray-closed");
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Space");
  await page.keyboard.press("Escape");
  assert.deepEqual(await actions(page),["stop","quit","settings","hide"]);
  await page.evaluate(()=>window.dispatchEvent(new Event("blur")));
  assert.ok(await page.locator("#entry").isDisabled());
  await page.evaluate(()=>{
    window.info={line:"直连开启，有警告 · 另 2 项",detail:"IPv6 直连已开启，有警告 · 局域网已开启 · 有托管任务",badge:"Codex 启动中",
      label:"关闭 IPv6 直连",operation:"stop",tone:"warn",auto:false};
    window.dispatchEvent(new Event("focus"));
  });
  await shot(page,"tray-warning");
  assert.ok(await page.evaluate(()=>panel.scrollWidth<=panel.clientWidth && byId("summary").scrollWidth<=byId("summary").clientWidth));
  await page.evaluate(()=>{ window.info=null;window.dispatchEvent(new Event("focus")); });
  await page.locator("#entry").click();
  assert.equal((await actions(page)).at(-1),"home");
});
test("desktop update checks with a dedicated proxy and defers install until idle",async t=>{
  const page=await desktop(t,{update:idleUpdate},510,555);
  await page.locator("#openUpdate").click();
  await page.locator("#updateSummary").click();
  await page.locator("#updateMode").selectOption("manual");
  await page.locator("#updateProxy").fill("127.0.0.1:7890");
  await changeDesktop(page,{});
  assert.equal(await page.locator("#updateProxy").inputValue(),"127.0.0.1:7890");
  await page.locator("#updateCheck").click();
  await page.locator("#updateStatus").filter({hasText:"v1.2.3"}).waitFor();
  assert.equal(await page.locator("#updateNotes img").count(),0);
  assert.deepEqual(await actions(page),["update_configure","update_check"]);
  assert.equal(await page.evaluate(()=>window.fixture.update.proxy),"127.0.0.1:7890");
  const next=page.locator("#updateNext");
  await next.click();
  await page.locator("#updateStatus").filter({hasText:"50%"}).waitFor();
  const ready={...idleUpdate,state:"ready",version:"1.2.3",blocker:"请退出共享后台"};
  await changeDesktop(page,{update:ready});
  assert.ok(await next.isDisabled());
  assert.ok(await page.locator("#updateBlocker").isVisible());
  assert.ok(await page.evaluate(()=>document.body.scrollWidth<=innerWidth));
  await changeDesktop(page,{update:{...ready,blocker:""}});
  await next.click();
  await page.locator("#updateStatus").filter({hasText:"正在打开"}).waitFor();
  assert.deepEqual(await actions(page),["update_configure","update_check","update_download","update_install"]);
});

test("desktop update check on launch is opt-in, never an automatic install",async t=>{
  const page=await desktop(t,{update:{...idleUpdate,auto:true}});
  await page.waitForFunction(()=>window.actions.includes("update_check"));
  await changeDesktop(page,{});
  assert.deepEqual(await actions(page),["update_check"]);
  assert.match(await page.locator("#openUpdate").innerText(),/有新版/);
});

test("incremental update keeps shared turns running and offers a reversible next-launch choice",async t=>{
  const update={...idleUpdate,version:"1.2.3",state:"ready",incremental:true,canDefer:true,notes:"改进应用内更新。"};
  const page=await desktop(t,{update,shared:true,taskBusy:true,bridge:"write",activeEntries:["direct"],direct:activeDirect,
    startup:{...startupDefaults,armed:true,restoreDirect:true}},510,555);
  await page.locator("#openUpdate").click();
  const next=page.locator("#updateNext"), later=page.locator("#updateDefer"), prompt=page.locator("#updatePrompt");
  assert.equal(await next.innerText(),"现在更新");
  assert.ok(await later.evaluate(el=>el.classList.contains("primary")));
  assert.match(await page.locator("#updateStatus").innerText(),/Codex 继续运行/);
  await shot(page,"incremental-ready");
  await later.click();
  await later.filter({hasText:"取消安排"}).waitFor();
  assert.ok(await next.isHidden());
  assert.ok(await page.locator("#updateCheck").isDisabled());
  assert.match(await page.locator("#updateStatus").innerText(),/下次启动/);
  await shot(page,"incremental-deferred");
  await later.click();
  await next.click();
  await prompt.waitFor();
  assert.ok(await later.isHidden());
  assert.doesNotMatch(await prompt.innerText(),/退出|关闭/);
  assert.match(await prompt.innerText(),/排队消息/);
  assert.match(await prompt.innerText(),/恢复 IPv6 直连/);
  assert.ok(await page.evaluate(()=>document.body.scrollWidth<=innerWidth &&
    document.getElementById("updateConfirm").getBoundingClientRect().bottom<=innerHeight+1));
  await shot(page,"incremental-confirm");
  await page.locator("#updateConfirm").click();
  await page.locator("#updateStatus").filter({hasText:"自动重启"}).waitFor();
  assert.deepEqual(await actions(page),["update_defer","update_defer","update_prepare","update_install"]);
});

test("full update can wait instead of closing a busy shared desktop",async t=>{
  const update={...idleUpdate,state:"ready",version:"1.2.3",canDefer:true,blocker:"请先等漫游终端托管的任务完成。"};
  const page=await desktop(t,{update,shared:true,taskBusy:true},510,555);
  await page.locator("#openUpdate").click();
  assert.ok(await page.locator("#updateNext").isDisabled());
  await page.locator("#updateDefer").click();
  await page.locator("#updateLaterHint").filter({hasText:"不会退出 Codex"}).waitFor();
  assert.deepEqual(await actions(page),["update_defer"]);
});

test("incremental download failure exposes a separate, non-installing full download",async t=>{
  const update={...idleUpdate,state:"available",version:"1.2.3",incremental:true,canDefer:true,error:"增量包不可用"};
  const page=await desktop(t,{update,shared:true,taskBusy:true},510,555);
  await page.locator("#openUpdate").click();
  await page.locator("#updateFull").click();
  await page.locator("#updateStatus").filter({hasText:"完整包"}).waitFor();
  assert.ok(await page.locator("#updateFull").isHidden());
  assert.equal(await page.locator("#updateNext").innerText(),"下载更新");
  assert.deepEqual(await actions(page),["update_full"]);
});

test("shared update checks first, explains the interruption and resumes only after explicit confirmation",async t=>{
  const update={...idleUpdate,state:"ready",version:"1.2.3",notes:"本次改进\n".repeat(10)};
  const page=await desktop(t,{update,shared:true,bridge:"write",activeEntries:["direct"],direct:activeDirect,
    startup:{...startupDefaults,armed:true,restoreDirect:true}},510,555);
  await page.locator("#openUpdate").click();
  const next=page.locator("#updateNext"), prompt=page.locator("#updatePrompt");
  assert.equal(await next.textContent(),"检查并安装");
  assert.ok(await next.isEnabled());
  assert.match(await page.locator("#updateStatus").innerText(),/恢复共享/);
  await shot(page,"shared-update-ready");
  await next.click();
  await prompt.waitFor();
  assert.match(await prompt.innerText(),/ChatGPT/);
  assert.match(await prompt.innerText(),/恢复 IPv6 直连/);
  assert.ok(await page.locator("#updateCheck").isDisabled());
  assert.deepEqual(await actions(page),["update_prepare"]);
  assert.equal(await page.evaluate(()=>document.activeElement.id),"updateCancel");
  assert.ok(await page.evaluate(()=>document.body.scrollWidth<=innerWidth &&
    document.getElementById("updateConfirm").getBoundingClientRect().bottom<=innerHeight+1));
  await shot(page,"shared-update-confirm");
  await page.keyboard.press("Enter");
  assert.ok(await prompt.isHidden());
  assert.deepEqual(await actions(page),["update_prepare"]);
  await next.click();
  await page.locator("#updateConfirm").click();
  await page.locator("#updateStatus").filter({hasText:"正在打开"}).waitFor();
  assert.deepEqual(await actions(page),["update_prepare","update_prepare","update_install"]);
});

test("shared update stays on the current build when busy, the session changes or new work is queued",async t=>{
  const update={...idleUpdate,state:"ready",version:"1.2.3"};
  const page=await desktop(t,{update,shared:true,taskBusy:true},528,610);
  await page.locator("#openUpdate").click();
  const next=page.locator("#updateNext"), prompt=page.locator("#updatePrompt");
  await next.click();
  await page.locator("#updateError").filter({hasText:"进行中的任务"}).waitFor();
  assert.ok(await prompt.isHidden());
  await changeDesktop(page,{taskBusy:false});
  await next.click();
  await prompt.waitFor();
  assert.ok(await page.locator("#updateConnections").isHidden());
  await changeDesktop(page,{activeEntries:["lan"],bridge:"write"});
  assert.ok(await prompt.isHidden());
  assert.match(await page.locator("#updateError").innerText(),/变化/);
  await next.click();
  await prompt.waitFor();
  assert.match(await prompt.innerText(),/手动重新开启/);
  await changeDesktop(page,{taskBusy:true});
  await page.locator("#updateConfirm").click();
  await page.locator("#updateError").filter({hasText:"排队消息"}).waitFor();
  assert.ok(await prompt.isHidden());
  assert.ok(await next.isEnabled());
  assert.equal(await page.evaluate(()=>window.fixture.update.state),"ready");
  assert.deepEqual(await actions(page),["update_prepare","update_prepare","update_prepare","update_install"]);
});

test("direct HTTPS device approvals are opt-in, revocable, and unavailable to read-only browsers",async t=>{
  const d={...activeDirect,devices:[
    {id:"abcd1234",name:"Android 浏览器",last:1781200800,expires:1883900000,remember:true,readOnly:false},
    {id:"efgh1234",name:"网页浏览器",last:1781200800,expires:1881201000,remember:false,readOnly:true}]};
  const page=await desktop(t,{direct:d,bridge:"write"},600,615);
  await page.locator("#heroPrimary").click();
  await page.locator("#pairReadOnly").check();
  await page.locator("#pairGenBtn").click();
  assert.equal(await page.locator("#pairPin").textContent(),"01234 56789");
  assert.match(await page.locator("#pairUntil").innerText(),/仅查看/);
  assert.ok(await page.locator("#pairReadOnly").isDisabled());
  assert.equal(await page.locator("#pairUrl").innerText(),d.url);
  await page.locator("#pairClose").click();
  await page.waitForFunction(()=>window.actions.includes("direct_cancel") && !document.querySelector("#pairPin").textContent);
  await page.locator("#rowDevices").click();
  const enable=page.getByRole("button",{name:"开启审批",exact:true});
  assert.equal(await enable.count(),1);
  await enable.click();
  assert.ok(!(await actions(page)).includes("direct_approval"));
  assert.match(await page.locator("#devicesList").innerText(),/重启或升级后仍有效/);
  await page.getByRole("button",{name:"确认开启审批",exact:true}).click();
  await page.getByRole("button",{name:"关闭审批"}).waitFor();
  assert.match(await page.locator("#devicesList").innerText(),/命令审批已开启/);
  await shot(page,"direct");
  await page.evaluate(()=>{Object.assign(window.fixture.direct,{active:false,online:false});return poll();});
  await page.getByRole("button",{name:"关闭审批"}).click();
  assert.ok(await enable.isDisabled());
  assert.equal(await page.evaluate(()=>window.fixture.direct.devices[0].commandApproval),false);
  const first=page.locator("#devicesList .device-card").first();
  await first.getByRole("button",{name:"撤销授权",exact:true}).click();
  await first.getByRole("button",{name:"确认撤销",exact:true}).click();
  assert.equal(await page.locator("#devicesList .device-card").count(),1);
  assert.ok(await page.locator("#devicesList").evaluate(el=>el.scrollWidth<=el.clientWidth+1));
});

test("desktop browser renewal targets one device, preserves access and shows pending sync",async t=>{
  const now=Math.floor(Date.now()/1000);
  const trusted={id:"a2b341",name:"Android 浏览器",last:now-3600,expires:now+86400,remember:true,readOnly:false,commandApproval:true};
  const temp={id:"91cd732",name:"网页浏览器",last:now-600,expires:now+3600,remember:false,readOnly:true};
  const page=await desktop(t,{direct:{...activeDirect,devices:[trusted,temp]},bridge:"write"},690,550);
  await page.locator("#rowDevices").click();
  const cards=page.locator(".device-card"), first=cards.first(), second=cards.last();
  await first.getByRole("button",{name:"续期 30 天"}).click();
  assert.match(await first.innerText(),/命令审批会一并延长/);
  assert.deepEqual(await actions(page),[]);
  await shot(page,"renew-confirm");
  await first.getByRole("button",{name:"确认续期"}).click();
  await first.getByRole("button",{name:"待同步",disabled:true}).waitFor();
  assert.match(await first.innerText(),/原浏览器打开直连/);
  assert.match(await first.innerText(),/命令审批已开启/);
  assert.equal(await page.evaluate(()=>window.fixture.direct.devices[1].expires),temp.expires);
  await shot(page,"renew-pending");
  await page.evaluate(()=>{const d=window.fixture.direct.devices[0];d.expires=d.renewUntil;d.renewUntil=0;return poll();});
  await first.getByRole("button",{name:"续期 30 天"}).waitFor();
  assert.doesNotMatch(await first.innerText(),/待同步/);
  await page.setViewportSize({width:510,height:555});
  await second.getByRole("button",{name:"续期 6 小时"}).click();
  assert.match(await second.innerText(),/关闭直连后失效/);
  await second.getByRole("button",{name:"确认续期"}).click();
  assert.ok(await page.evaluate(t=>window.fixture.direct.devices[1].expires>=t+21600,now));
  assert.equal(await second.getByRole("button",{name:/审批/}).count(),0);
  assert.ok(await page.evaluate(()=>document.body.scrollWidth<=innerWidth));
  assert.deepEqual(await actions(page),["direct_renew","direct_renew"]);
  await shot(page,"renew-small");
  await changeDesktop(page,{direct:{...configuredDirect,devices:[trusted]},renewFailed:true});
  await first.getByRole("button",{name:"续期 30 天"}).click();
  await first.getByRole("button",{name:"确认续期"}).click();
  await page.locator("#feedback.warn").filter({hasText:"请重新配对"}).waitFor();
  assert.doesNotMatch(await first.innerText(),/待同步/);
});

test("desktop Tailscale IPv4 is independent, clears hidden codes and pauses on identity changes",async t=>{
  const page=await desktop(t,{setup:false,hasLogin:false,hasPassword:false},540,640);
  await page.locator("#welcomeTailscale").waitFor();
  await shot(page,"tailscale-welcome");
  await page.locator("#welcomeTailscale").click();
  const card=page.locator("#cardTailscale"), toggle=card.locator("#tailscaleToggle");
  await toggle.waitFor();
  assert.deepEqual(await actions(page),["setup"]);
  await toggle.click();
  await card.getByText("00428163",{exact:true}).waitFor();
  assert.ok(await page.locator("#tailscaleDnsSetup").isHidden());
  assert.equal(await page.locator("#tailscaleUrl").innerText(),"http://100.99.1.7:8792");
  assert.ok(await card.evaluate(el=>el.scrollWidth<=el.clientWidth));
  await shot(page,"tailscale-on");
  await page.locator("#backBtn").click();
  assert.equal(await page.locator("#tailscalePin").textContent(),"");
  assert.equal(await page.locator("#tailscaleQr").getAttribute("src"),null);
  assert.match(await page.locator("#extraEntriesBadge").innerText(),/Tailscale/);
  await page.locator("#extraEntriesBadge").click();
  await page.evaluate(()=>{Object.assign(fixture.tailscale,{paired:true,device:"100.70.2.10",code:"31234567"});return poll();});
  await card.getByText(/已配对.+100.70.2.10/).waitFor();
  await page.evaluate(()=>{fixture.tailscale.error="电脑的 Tailscale 设备已变化";return poll();});
  await card.getByText(/设备已变化/).waitFor();
  assert.ok(await page.locator("#tailscaleQr").isHidden());
  assert.equal(await page.locator("#tailscalePin").textContent(),"");
  await toggle.click();
  assert.ok(await page.locator("#tailscaleActiveBox").isHidden());
  await changeDesktop(page,{tailscaleFailure:"未找到 Tailscale，请安装 Windows 版。"});
  await toggle.click();
  await card.getByText(/未找到 Tailscale/).waitFor();
  assert.ok(await toggle.isEnabled());
  assert.deepEqual(await actions(page),["setup","tailscale_start","tailscale_stop","tailscale_start"]);
});

test("desktop Tailscale keeps the authorized HTTPS bookmark without requesting a new code",async t=>{
  const page=await desktop(t,{direct:activeDirect,bridge:"write",activeEntries:["direct"]},560,620);
  await page.locator("#openChannels").click();
  const card=page.locator("#cardTailscale"), toggle=card.locator("#tailscaleToggle");
  assert.ok(await toggle.isEnabled());
  assert.match(await card.innerText(),/分流/);
  await toggle.click();
  await card.getByText(activeDirect.url,{exact:true}).waitFor();
  assert.equal(await page.locator("#tailscaleAddress").innerText(),"100.99.1.7");
  assert.equal(await page.locator("#tailscaleDomain").innerText(),activeDirect.host);
  assert.match(await card.innerText(),/等待/);
  assert.match(await card.innerText(),/原来的收藏/);
  assert.ok(await page.locator("#tailscaleQr").isHidden());
  assert.doesNotMatch(await card.innerText(),/临时配对码|6 小时/);
  await page.evaluate(()=>Object.defineProperty(navigator,"clipboard",{value:{writeText:async t=>window.dnsCopy=t}}));
  for (const [name,value] of [["Address","100.99.1.7"],["Domain",activeDirect.host]]) {
    await page.locator("#tailscaleCopy"+name).click();
    assert.equal(await page.evaluate(()=>window.dnsCopy),value);
  }
  await page.locator("#tailscaleAdmin").click();
  await page.setViewportSize({width:510,height:555});
  assert.ok(await card.evaluate(el=>el.scrollWidth<=el.clientWidth));
  await card.evaluate(el=>el.scrollIntoView({block:"start"}));
  await shot(page,"tailscale-https");
  await page.evaluate(()=>{fixture.tailscale.lastQuery=Math.floor(Date.now()/1000);return poll();});
  assert.match(await page.locator("#tailscaleSummary").innerText(),/收到.*查询/);
  await page.evaluate(()=>{fixture.tailscale.lastSeen=Math.floor(Date.now()/1000);return poll();});
  assert.match(await page.locator("#tailscaleSummary").innerText(),/已通过.*访问/);
  await changeDesktop(page,{direct:{...activeDirect,active:false,online:false,tailscaleLinked:true,qr:"",url:""}});
  await page.locator("#backBtn").click();
  assert.equal(await page.locator("#tailscaleAddress").textContent(),"");
  await page.locator("#rowDevices").click();
  await page.locator("#btnAuthorizeNew").click();
  assert.equal(await page.locator("#pairUrl").textContent(),activeDirect.url);
  await page.keyboard.press("Escape");
  await page.locator("#backBtn").click();
  await page.locator("#extraEntriesBadge").click();
  await toggle.click();
  assert.ok(await page.locator("#tailscaleActiveBox").isHidden());
  assert.ok(await toggle.isEnabled());
  assert.deepEqual((await actions(page)).filter(action=>action.startsWith("tailscale") || action==="direct_pair"),
    ["tailscale_https","tailscale_admin","tailscale_stop"]);
});

test("desktop Tailscale does not restore a legacy public record as a private route",async t=>{
  const page=await desktop(t,{direct:{...activeDirect,tailscaleLinked:true,tailscaleLegacy:true},bridge:"write",activeEntries:["direct"]});
  await page.locator("#openChannels").click();
  const toggle=page.locator("#tailscaleToggle");
  assert.ok(await toggle.isDisabled());
  assert.match(await page.locator("#tailscaleRemove").innerText(),/旧.*地址/);
  await page.locator("#tailscaleRemove").click();
  await page.locator("#tailscaleRemove").waitFor({state:"hidden"});
  assert.ok(await toggle.isEnabled());
  assert.deepEqual((await actions(page)).filter(action=>action.startsWith("tailscale")),["tailscale_remove"]);
});

test("desktop LAN is opt-in, uses the actual fallback port and keeps pairing out of the QR URL",async t=>{
  const page=await desktop(t,{setup:false,hasLogin:false,hasPassword:false});
  await page.locator("#welcomeLan").click();
  await page.locator("#lanSetupBox").waitFor();
  assert.equal(await page.locator("#lanAddress").inputValue(),"192.168.50.10/24");
  await shot(page,"lan-setup");
  await page.locator("#lanToggle").click();
  await page.locator("#lanActiveBox").waitFor();
  assert.equal(await page.locator("#lanUrl").textContent(),"http://192.168.50.10:8792");
  assert.equal(await page.locator("#lanPin").textContent(),"01234567");
  assert.match(await page.locator("#lanRuleHint").textContent(),/192\.168\.50\.0\/24.+8792/);
  await shot(page,"lan-active");
  assert.deepEqual(await actions(page),["setup","lan_networks","lan_start"]);
  await page.evaluate(()=>{Object.assign(window.fixture.lan,{device:"192.168.50.42",paired:true,code:"87654321"});return poll();});
  await page.getByText("87654321",{exact:true}).waitFor();
  await page.setViewportSize({width:510,height:555});
  await shot(page,"lan-small");
  assert.ok(await page.locator("#cardLan").evaluate(el=>el.scrollWidth<=el.clientWidth));
  await page.locator("#cardLan summary").click();
  await page.locator("#lanAllow").click();
  await page.getByText(/已配置专用网络放行规则/).waitFor();
  await page.locator("#backBtn").click();
  assert.equal(await page.locator("#lanPin").textContent(),"");
  await page.locator("#openSettings").click();
  assert.ok(await page.locator("#localPreviewBtn").isDisabled());
  await page.locator("#backBtn").click();
  await page.locator("#openChannels").click();
  await page.locator("#lanToggle").click();
  await page.locator("#backBtn").click();
  await page.locator("#openSettings").click();
  assert.match(await page.locator("#bridgeStateBadge").textContent(),/可收发/);
  await page.locator("#stopAllBtn").click();
  assert.ok(await page.locator("#localStartBtn").isDisabled());
});

test("desktop setup is optional for remote access and keeps the account local",async t=>{
  const page=await desktop(t,{setup:false,hasLogin:false,hasPassword:false});
  await page.locator("#viewWelcome").waitFor();
  await shot(page,"desk-first");
  await page.locator("#welcomeSkip").click();
  await page.locator("#viewHome").waitFor();
  assert.equal(await page.evaluate(()=>window.fixture.hasPassword),false);
  await shot(page,"desk-home");
  await page.locator("#openSettings").click();
  assert.ok(await page.locator("#localStartBtn").isDisabled());
  await page.locator("#pwdInput").fill("only-a-fixture");
  await page.locator("#pwdForm button[type=submit]").click();
  assert.equal(await page.locator("#pwdInput").inputValue(),"");
  await page.locator("#localStartBtn").click();
  await page.getByText("运行中（可收发）",{exact:true}).waitFor();
  assert.ok(await page.locator("#localPreviewBtn").isEnabled());
  await page.locator("#stopAllBtn").click();
  await page.locator("#backBtn").click();
  await page.locator("#openChannels").click();
  await page.locator("#ngrokEditBtn").click();
  await shot(page,"desk-provider");
  await page.locator("#ngrokDomain").fill("preview.ngrok-free.app");
  await page.locator("#ngrokEmail").fill("demo@example.invalid");
  await page.locator("#ngrokToken").fill("fixture-used-only-for-form-test");
  await page.locator("#ngrokForm button[type=submit]").click();
  assert.ok(!(await actions(page)).includes("publish"));
  assert.ok(await page.locator("#ngrokForm").isHidden());
  assert.equal(await page.locator("#ngrokToken").inputValue(),"");
  await page.locator("#openSettings").click();
  await page.locator("#readonlyToggle").check();
  await page.locator("#localStartBtn").click();
  await page.getByText("运行中（只读）",{exact:true}).waitFor();
  await shot(page,"desk-readonly");
  await page.locator("#backBtn").click();
  await page.locator("#openChannels").click();
  for(const name of ["ngrokToggleBtn","lanToggle"]) assert.ok(await page.locator("#"+name).isDisabled());
});

test("desktop first direct setup never publishes, and the saved address survives reopening",async t=>{
  const page=await desktop(t,{setup:false,hasLogin:false,hasPassword:false});
  await page.locator("#welcomeDirect").click();
  await page.locator("#directDomain").fill("demo.example.test");
  await page.locator("#directToken").fill("fixture-only-never-published");
  await page.locator("#directConsent").check();
  await page.locator("#directForm button[type=submit]").click();
  await page.locator("#directForm").waitFor({state:"hidden"});
  assert.equal(await page.locator("#directToken").inputValue(),"");
  await page.locator("#backBtn").click();
  assert.match(await page.locator("#heroMain").innerText(),/rd.demo.example.test/);
  assert.deepEqual(await actions(page),["setup","direct_configure"]);
  assert.equal(await page.locator("#heroPrimary").innerText(),"开启直连");
  assert.match(await page.locator("#desktopState").innerText(),/独立运行/);
});

test("desktop hides stale QR after a status error, then recovers without publishing",async t=>{
  const page=await desktop(t,{direct:activeDirect,bridge:"write"});
  await page.locator("#heroPrimary").click();
  await page.locator("#pairDialog").waitFor();
  await changeDesktop(page,{unavailable:true});
  assert.equal(await page.locator("#pairDialog").isVisible(),false);
  assert.equal(await page.locator("#heroCopy").isVisible(),false);
  assert.ok(!(await page.locator("#heroMain").innerText()).includes(activeDirect.url));
  await changeDesktop(page,{unavailable:false});
  assert.ok(await page.locator("#heroCopy").isEnabled());
  assert.deepEqual(await actions(page),[]);
});

test("desktop connection states, compact layout and reduced motion",async t=>{
  const page=await desktop(t,{direct:{...configuredDirect,startOnce:true},bridge:"write",shared:true});
  assert.match(await page.locator("#heroPill").innerText(),/未开启/);
  assert.match(await page.locator("#heroMeta").innerText(),/证书有效至/);
  assert.deepEqual(await actions(page),[]);
  await page.locator("#heroPrimary").click();
  await page.getByText("正在连接",{exact:true}).first().waitFor();
  assert.ok(await page.evaluate(()=>document.getAnimations().some(a=>a.animationName==="pulseBar")));
  await page.emulateMedia({reducedMotion:"reduce"});
  assert.equal(await page.evaluate(()=>document.getAnimations().length),0);
  await shot(page,"desk-connecting");
  await changeDesktop(page,{direct:activeDirect,activeEntries:["direct","lan"]});
  await shot(page,"desk-online");
  assert.match(await page.locator("#extraEntriesBadge").innerText(),/局域网/);
  assert.match(await page.locator("#heroSub").innerText(),/最近访问/);
  await changeDesktop(page,{direct:{...activeDirect,degraded:true,warning:"更新失败，等待重试"}});
  assert.match(await page.locator("#heroPill").innerText(),/有警告/);
  assert.ok(await page.locator("#heroCopy").isEnabled());
  await changeDesktop(page,{direct:{...configuredDirect,active:true,error:"暂时没有公网 IPv6"}});
  assert.match(await page.locator("#heroPrimary").innerText(),/重试直连/);
  await page.setViewportSize({width:510,height:555});
  const long="a".repeat(63)+".example.test";
  await changeDesktop(page,{direct:{...activeDirect,host:long,url:"https://"+long+":48673/"}});
  await shot(page,"desk-small");
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  assert.ok(await page.evaluate(()=>document.getElementById("heroPrimary").getBoundingClientRect().bottom<=innerHeight));
  assert.equal(await page.evaluate(()=>document.getAnimations().length),0);
  await page.locator("#heroStop").click();
  assert.ok(await page.locator("#heroCopy").isHidden());
  assert.deepEqual(await actions(page),["direct_start","direct_stop"]);
});

test("desktop unreadable configuration never offers replacement or reports zero browsers",async t=>{
  const page=await desktop(t,{direct:{...configuredDirect,unreadable:true,configError:"暂时无法读取",host:"",domain:""}});
  assert.match(await page.locator("#heroPill").innerText(),/异常/);
  assert.match(await page.locator("#devicesState").innerText(),/无法读取/);
  await page.locator("#heroAlertAction").click();
  assert.ok(await page.locator("#directForm").isHidden());
  assert.ok(await page.locator("#btnEditDirect").isHidden());
  assert.deepEqual(await actions(page),[]);
});

test("desktop only starts direct after explicit shared launch; cancellation, timeout and changed state are final",async t=>{
  for(const outcome of ["success","cancel","timeout","independent","changed","disconnect"]) {
    const page=await desktop(t,{desktop:"stopped",direct:configuredDirect,pauseLaunch:true});
    await page.locator("#heroPrimary").click();
    await page.locator("#prepBox").waitFor();
    assert.deepEqual(await actions(page),["shared_start"]);
    if(outcome==="cancel") await page.locator("#prepDismiss").click();
    if(outcome==="timeout") await page.evaluate(()=>{prep.startedAt-=46000;});
    if(outcome==="independent") await changeDesktop(page,{desktop:"running",sharingStarted:false});
    if(outcome==="disconnect") await changeDesktop(page,{unavailable:true});
    if(outcome==="changed") await changeDesktop(page,{direct:{...configuredDirect,host:"different.test"}});
    await changeDesktop(page,{unavailable:false,desktop:"running",shared:true,sharingStarted:false});
    await page.evaluate(()=>poll());
    assert.deepEqual(await actions(page),outcome==="success"?["shared_start","direct_start"]:["shared_start"],outcome);
    await page.close();
  }
});

test("desktop shows an automatic lock and requires a second local confirmation",async t=>{
  const page=await desktop(t,{bridge:"write",locked:[{id:"test",ip:"192.0.2.5",blockedAt:1756300550,attempts:5}]});
  await page.locator("#openSettings").click();
  await page.getByText(/192\.0\.2\.5/).first().waitFor();
  await page.getByRole("button",{name:"解除锁定",exact:true}).click();
  assert.ok(!(await actions(page)).includes("unlock_login"));
  await page.getByRole("button",{name:"确认解锁"}).click();
  assert.equal((await actions(page)).filter(a=>a==="unlock_login").length,1);
});

test("failed disconnect checks current state before re-enabling the old address",async t=>{
  const page=await desktop(t,{edge:"online",url:"https://preview.ngrok-free.dev",qr:"/icon.png",configured:true,
    bridge:"write",domain:"preview.ngrok-free.dev",email:"demo@example.invalid",disconnectError:true});
  await page.locator("#openChannels").click();
  await page.locator("#ngrokQrBtn").click();
  await page.locator("#ngrokQrDialog").waitFor();
  await page.locator("#ngrokQrClose").click();
  await page.evaluate(()=>{window.fixture.unavailable=true;});
  await page.locator("#ngrokToggleBtn").click();
  await page.locator("#heroRetryStatus").waitFor({timeout:1200});
  assert.ok(!await page.locator("#ngrokQrBtn").isVisible());
  assert.equal(await page.locator("#ngrokUrlLine").textContent(),"");
  await page.evaluate(()=>{window.fixture.unavailable=false;window.fixture.edge="off";});
  await page.locator("#heroRetryStatus").click();
  await page.locator("#heroRetryStatus").waitFor({state:"hidden"});
  assert.equal((await actions(page)).filter(a=>a==="disconnect").length,1);
});

test("offline mode preserves drafts and permits no accidental submission",async t=>{
  const {page,calls}=await mobile(t,{thread:one,width:360,height:330});
  await page.locator("#messages article").first().waitFor();
  const field=page.locator("#text");
  await field.fill("路线中加一处休息点\n".repeat(8));
  assert.ok(await page.locator("#send").isEnabled());
  await page.evaluate(()=>window.dispatchEvent(new Event("offline")));
  assert.ok(await page.locator("#send").isDisabled());
  await page.getByText(/离线|已断网/).first().waitFor();
  await field.press("Control+Enter");
  assert.equal(calls.filter(s=>s.startsWith("POST")).length,0);
  await page.evaluate(()=>window.dispatchEvent(new Event("online")));
  await page.waitForFunction(()=>!document.getElementById("send").disabled);
  assert.equal(await field.inputValue(),"路线中加一处休息点\n".repeat(8));
  await shot(page,"keyboard");
  assert.ok(await page.evaluate(()=>{
    const field=document.querySelector("#text").getBoundingClientRect(),button=document.querySelector("#send").getBoundingClientRect();
    return Math.max(field.bottom,button.bottom)<=innerHeight && Math.min(field.top,button.top)>0;
  }));
  assert.equal(calls.filter(s=>s.startsWith("POST")).length,0);
});

test("expired login restores only this running bridge's draft and explicit logout discards it",async t=>{
  let scope="temporary-one", expire=false;
  const {page,calls}=await mobile(t,{thread:one,api(path){
    if(path==="/api/auth" || path==="/api/login")return {json:{csrf:"unlock",scope,readOnly:false,approval:false}};
    if(expire && path.endsWith(one)){expire=false;return {status:401,json:{error:"请登录"}};}
  }});
  async function login(target="#messages article"){
    await page.locator("#password").fill("fixture");
    await page.locator("#signIn").click();
    await page.locator(target).first().waitFor();
  }
  await page.locator("#messages article").first().waitFor();
  await page.locator("#text").fill("未发送的草稿");
  await selectForNote(page,"article.codex .message p");
  await page.locator("#noteSelection").tap();
  await page.locator("#noteText").fill("补一条注释");
  expire=true;await page.locator("#refresh").click();
  await page.locator("#login").waitFor();
  assert.equal(await page.locator("#text").inputValue(),"");
  assert.ok(await page.evaluate(()=>!JSON.stringify([sessionStorage,localStorage]).includes("未发送的草稿")));
  await login();
  assert.equal(await page.locator("#text").inputValue(),"未发送的草稿");
  assert.equal(await page.locator("#notePicks button span").innerText(),"补一条注释");
  assert.equal(calls.filter(x=>x==="GET /api/auth").length,1);
  expire=true;scope="another-bridge";await page.locator("#refresh").click();
  await login();
  assert.equal(await page.locator("#text").inputValue(),"");
  assert.equal(await page.locator("#notePicks button").count(),0);
  await page.locator("#text").fill("主动退出后清除");
  await page.locator("#openDrawer").tap();

  await page.locator("#logout").click();
  await page.locator("#login").waitFor();
  assert.equal(await page.evaluate(()=>localStorage.getItem("roamdeck.lastThread")),null);
  await login();
  assert.equal(await page.locator("#text").inputValue(),"");
});

test("quota and 404 do not leave a send button active",async t=>{
  let trouble;
  const {page,calls}=await mobile(t,{thread:one,api(path){
    if(path.endsWith(one) && trouble)return {status:trouble,json:{error:"请检查后重新打开。"}};
  }});
  await page.locator("#messages article").first().waitFor();
  await page.locator("#text").fill("先写好，下次发送。");
  for (const status of [429,404]) {
    trouble=status;
    await page.locator("#refresh").click();
    if(status===404) {
      await page.locator('#chat[data-screen="missing"]').waitFor();
      assert.ok(await page.locator("#compose").isHidden());
      assert.equal(await page.evaluate(()=>localStorage.getItem("roamdeck.lastThread")),null);
    } else await page.getByText("同步已暂停").waitFor();
    assert.ok(await page.locator("#send").isDisabled());
    trouble=null;
    if(status===404) await page.evaluate(id=>{location.hash=id;},one);
    else await page.locator("#refresh").click();
    await page.getByText("本轮已完成").waitFor();
    assert.ok(await page.locator("#send").isEnabled());
  }
  assert.equal(calls.filter(s=>s.startsWith("POST")).length,0);
});

test("accessibility checks on login, list, chat and desktop", {skip:!process.env.ROAMDECK_AXE}, async t=>{
  const violations=[], contrasts=[];
  let screens=0;
  async function scan(page,view) {
    await page.emulateMedia({reducedMotion:"reduce"});
    await page.evaluate(()=>document.fonts.ready);
    if(!await page.evaluate(()=>!!window.axe))await page.addScriptTag({path:process.env.ROAMDECK_AXE});
    const {issues,ratios}=await page.evaluate(async()=>{
      const report=await window.axe.run({runOnly:{type:"tag",values:["wcag2a","wcag2aa","wcag21a","wcag21aa","wcag22aa"]}});
      const ratios=report.passes.find(p=>p.id==="color-contrast")?.nodes.flatMap(n=>
        n.any.map(check=>check.data?.contrastRatio).filter(Number.isFinite)) || [];
      return {ratios,issues:report.violations.map(v=>[v.id,v.nodes.slice(0,6).map(n=>[n.target,n.failureSummary])])};
    });
    screens++;
    if (["empty","dark-empty","chat","dark-chat","picker","drawer","drawer-filters"].includes(view)) {
      assert.ok(ratios.length,view+" has no contrast samples");
      contrasts.push(...ratios);
    }
    if(issues.length)violations.push({view,issues});
  }
  const auth=await mobile(t,{api:p=>p==="/api/auth"?{status:401,json:{}}:undefined});
  await auth.page.locator("#login").waitFor();
  await scan(auth.page,"login");
  const {page}=await mobile(t,{init:showLiveOption,width:360,height:720,api:p=>{
    if(p.endsWith(one)||p.endsWith(two)) return {json:{...head(),model:"demo",canStartLive:true}};
    if(p==="/api/models") return {json:{models:[{id:"demo",name:"Demo",efforts:["medium","high"],default:"medium",tiers:[]}]}};
  }});
  const empty=await mobile(t,{width:390,height:844,api:p=>p==="/api/threads" ? {json:{threads:[]}} : undefined});
  await empty.page.locator("#welcomeNew").waitFor();
  await scan(empty.page,"empty");
  await empty.page.emulateMedia({colorScheme:"dark"});
  await scan(empty.page,"dark-empty");
  await showSidebar(page);
  await page.locator("#threads button").first().waitFor();
  await scan(page,"picker");
  await page.locator(".thread").first().dispatchEvent("contextmenu");
  await scan(page,"thread menu");
  await page.locator("#renameChat").tap();
  await scan(page,"rename");
  await page.locator("#renameCancel").tap();
  await page.locator("#threads button").first().click();
  await page.locator("#messages article").first().waitFor();
  await scan(page,"chat");
  await page.locator("article.user").getByRole("button",{name:"编辑消息"}).tap();
  await scan(page,"edit sent message");
  await page.locator("#cancelRevision").tap();
  await page.locator("#modelButton").tap();
  await page.locator("#modelLive").check();
  await scan(page,"start-method");
  await page.locator("#modelReset").tap();
  await page.locator("#tuneModel").tap();
  await page.locator("#modelFields").waitFor();
  await page.locator("#effortChoice input[value=high]").check();
  await scan(page,"start-model");
  await page.locator("#tuneModel").tap();
  await page.locator("#openIndex").tap();
  await scan(page,"rounds");
  await page.locator("#findClose").tap();
  await page.locator("#addContent").tap();
  await scan(page,"add content");
  await page.locator("#editLong").tap();
  await scan(page,"expanded text");
  await page.locator("#editDone").tap();
  await page.emulateMedia({colorScheme:"dark"});
  await scan(page,"dark-chat");
  await page.locator("#chatMenu").tap();
  await page.locator("#findChat").tap();
  await page.locator("#findQuery").fill("行程");
  await scan(page,"find in chat");
  const qa=await mobile(t,{thread:one,api:p=>p.endsWith(one)?{json:waitingPage()}:undefined});
  await qa.page.locator("#actionCards button").tap();
  await scan(qa.page,"questions");
  const extra=await mobile(t,{thread:one,width:320,height:640,api(path){
    if (path==="/api/skills") return {json:{skills:skillRows}};
    if (path==="/api/auth") return {json:{csrf:"check",approval:false,readOnly:false,quota:true,updates:true,pairedUntil:1893499200}};
    if (path==="/api/quota") return {json:{windows:[{name:"Codex",minutes:300,remaining:6,resetsAt:1893481200}],checkedAt:1893463200}};
    if (path==="/api/threads") return {json:{threads:[{...rows[0],project:"walk"},{...rows[1],attention:"question"}],next:null,
      sidebar:{projects:[{id:"walk",name:"旅程"}],sections:[{id:"threads",items:["p:walk"]}]}}};
    if (path.endsWith(one)) {
      const data=head();data.turns[0].status="inProgress";
      return {json:{...data,model:"demo",canSteer:true,queued:true,
        queueItems:[{id:"one",text:"我的排队消息",editable:true,client:"c",revision:"0".repeat(64)}]}};
    }
  }});
  await extra.page.locator("#addContent").tap();
  await extra.page.locator("#chatSkill").tap();
  await extra.page.locator(".skill-row").first().tap();
  await scan(extra.page,"skill-picker");
  await extra.page.locator("#skillApply").tap();
  await scan(extra.page,"skill-queued");
  await extra.page.locator("#text").fill("$");
  await extra.page.locator("#suggestRows button").first().waitFor();
  await scan(extra.page,"dollar-picker");
  await extra.page.locator("#suggestClose").tap();
  await extra.page.locator("#text").fill("");
  await extra.page.locator("#chatSkills button").tap();
  const marking=await mobile(t,{thread:one,width:320,height:640,api:p=>p.endsWith(one) ?
    {json:head("## 备选行程\n\n先在湖边散步。\n\n- 老街\n- 码头")} : undefined});
  await marking.page.locator(".note-start").tap();
  await scan(marking.page,"tap-annotation");
  await marking.page.locator(".codex li").first().tap();
  await scan(marking.page,"tap-annotation-selected");
  await marking.page.emulateMedia({colorScheme:"dark"});
  await scan(marking.page,"tap-annotation-dark");
  await selectForNote(extra.page,"article.codex .message p");
  await extra.page.locator("#noteSelection").tap();
  await extra.page.locator("#noteText").fill("请展开。");
  await scan(extra.page,"response-annotation");
  await extra.page.locator("#noteRemove").tap();
  await extra.page.locator("#queueToggle").tap();
  await extra.page.locator(".queue-preview").waitFor();
  await checkTouchTargets(extra.page.locator("#queueRows button:visible"));
  await scan(extra.page,"queue");
  await extra.page.locator("#openDrawer").tap();
  await extra.page.locator("#drawer [aria-current] .project-tag").waitFor();
  await extra.page.locator("#drawer .attention").waitFor();
  await scan(extra.page,"drawer");
  await extra.page.locator("#filterThreads").tap();
  await scan(extra.page,"drawer-filters");
  await extra.page.locator("#filterThreads").tap();
  await extra.page.locator("#drawerManage").tap();
  await scan(extra.page,"drawer-sort");
  await extra.page.keyboard.press("Escape");
  await extra.page.locator("#sortMenu").waitFor({state:"hidden"});
  await extra.page.locator("#watchSettings").tap();
  await extra.page.locator("#appearance summary").tap();
  await scan(extra.page,"appearance");
  await extra.page.locator("#watchClose").tap();
  await extra.page.locator("#quotaButton").click();
  await scan(extra.page,"quota");
  const overview=await mobile(t,{thread:"quota",width:360,api(path){
    if (path==="/api/auth") return {json:quotaSession()};
    if (path==="/api/quota/overview") return {json:quotaSample()};
  }});
  await overview.page.locator("#quotaPlot svg").waitFor();
  await scan(overview.page,"quota-overview");
  await overview.page.emulateMedia({colorScheme:"dark"});
  await scan(overview.page,"quota-overview-dark");
  await extra.page.locator("#quotaClose").click();
  await extra.page.locator("#drawerClose").tap();
  await extra.page.locator(".queue-preview").click();
  await scan(extra.page,"queue-editor");
  const wide=(await floatingReport(t,{width:1440,height:900,direct:true,touch:false})).page;
  await wide.locator("#threads .thread").first().waitFor();
  await scan(wide,"web-two-columns");
  await wide.locator("#desktopNote").click();
  await wide.locator(".message [data-note-part]").first().click();
  await wide.locator("#noteText").fill("再核对一下。");
  await scan(wide,"web-note-panel");
  await wide.locator("#openIndex").click();
  await scan(wide,"web-map-panel");
  await wide.emulateMedia({colorScheme:"dark"});
  await wide.setViewportSize({width:1024,height:768});
  await wide.locator("body:not([data-rail])").waitFor();
  await scan(wide,"web-map-dark");
  const desk=await desktop(t,{startup:{...startupDefaults,autoStart:true,restoreDirect:true,armed:true}});
  await scan(desk,"desktop");
  await desk.locator("#openSettings").click();
  await scan(desk,"desktop-settings");
  await desk.locator("#backBtn").click();
  const now=Math.floor(Date.now()/1000);
  await changeDesktop(desk,{direct:{...activeDirect,devices:[
    {id:"abcd1234",name:"Android 浏览器",last:now,expires:now+3600,remember:true,readOnly:false},
    {id:"efab1234",name:"网页浏览器",last:now,expires:now+86400,remember:true,readOnly:true,renewUntil:now+30*86400}
  ]}});
  await desk.locator("#rowDevices").click();
  await desk.getByRole("button",{name:"续期 30 天"}).click();
  await scan(desk,"desktop-browser-renewal");
  assert.equal(violations.length,0,JSON.stringify(violations));
  console.log("axe",screens,"views",violations.length,"violations",contrasts.length,"contrast samples, minimum",Math.min(...contrasts));
  assert.ok(Math.min(...contrasts)>=4.5);
});

const quotaSession = () => ({csrf:"phone",scope:"local",approval:true,approvalLogin:true,updates:true,
  quota:true,quotaOverview:true,readOnly:false,pairedUntil:Math.floor(Date.now()/1000)+3600});

function quotaSample() {
  const now=Math.floor(Date.now()/1000), hour=3600, week=now+48*hour;
  const windows=[{name:"Codex",minutes:300,remaining:68,resetsAt:now+2*hour},
    {name:"Codex",minutes:10080,remaining:22,resetsAt:week},{name:"Demo",minutes:1440,remaining:3,resetsAt:null}];
  const trends=[
    {actual:[[now-3*hour,100],[now-hour,75],[now,68]],breaks:[],
      forecast:[[now,68],[now+hour,57],[now+2*hour,50]],remainingAtReset:50,exhaustsAt:null,reason:null},
    {actual:[[-120,100],[-104,97],[-85,82],[-76,78],[-62,62],[-45,51],[-39,45],[-25,37],[-12,34],[-4,26],[0,22]]
      .map(([h,left])=>[now+h*hour,left]),breaks:[3],
      forecast:[[now,22],[now+16*hour,14],[now+29*hour,0],[week,0]],remainingAtReset:0,exhaustsAt:now+29*hour,reason:null},
    {actual:[],breaks:[],forecast:[],remainingAtReset:null,exhaustsAt:null,reason:"missing"}];
  return {source:"desktop",restricted:false,checkedAt:now,windows,trends};
}

test("phone credits stay separate from plan windows and clear on failure and logout",async t=>{
  let balance="12345.6789", restricted=false, failure=false, noWindows=false;
  const {page,calls}=await mobile(t,{thread:one,direct:true,width:360,height:720,api(path){
    if(path==="/api/auth") return {json:{...quotaSession(),approval:false,approvalLogin:false,
      pairedUntil:undefined,deviceUntil:Math.floor(Date.now()/1000)+3600,trusted:true}};
    if(path.startsWith("/api/quota")){
      if(failure) return {status:503,json:{error:"unavailable"}};
      const data=quotaSample();
      data.windows[1].remaining=8;
      if(noWindows) data.windows=data.trends=[];
      data.restricted=restricted;
      data.credits=balance===null ? null : {balance,checkedAt:data.checkedAt};
      return {json:data};
    }
  }});
  await showSidebar(page);
  const button=page.locator("#quotaButton"), detail=page.locator("#quotaCredits");
  await button.filter({hasText:"积分"}).waitFor();
  assert.match(await button.innerText(),/套餐剩余 8%[\s\S]*积分 ≈12,346/);
  assert.equal(await button.getAttribute("data-warn"),"true");
  await shot(page,"credits-drawer");
  await button.tap();
  await detail.waitFor();
  assert.match(await detail.innerText(),/额外积分[\s\S]*12,345\.6789/);
  assert.deepEqual(await page.locator("#quotaRows progress").evaluateAll(ps=>ps.map(p=>p.value)),[68,8,3]);
  await shot(page,"credits-details");
  await page.locator("#quotaOpen").tap();
  const card=page.locator("#overviewCredits");
  await card.waitFor();
  assert.match(await card.innerText(),/12,345\.6789/);
  assert.equal(await page.locator("#quotaPercent").innerText(),"8%");
  assert.equal(await page.locator("#quotaPeriods button").count(),3);
  await page.locator("#quotaPeriods button").first().tap();
  assert.equal(await page.locator("#quotaPercent").innerText(),"68%");
  assert.match(await card.innerText(),/12,345\.6789/);
  await shot(page,"credits-overview");
  const refresh=async()=>{
    await page.locator("#overviewRefresh").tap();
    await page.locator("#overviewRefresh:enabled").waitFor({state:"attached"});
  };
  balance="0";
  await refresh();
  assert.equal(await card.locator("strong").innerText(),"0");
  balance="0.000012";
  restricted=true;
  await refresh();
  assert.equal(await card.locator("strong").innerText(),"0.000012");
  assert.ok(await page.locator("#quotaRestriction").isVisible());
  noWindows=true;
  await refresh();
  assert.equal(await card.locator("strong").innerText(),"0.000012");
  assert.equal(await page.locator("#quotaPercent").textContent(),"");
  assert.equal(await page.locator("#quotaPlot svg").count(),0);
  noWindows=false;
  balance=null;
  await refresh();
  assert.match(await card.innerText(),/暂不可用/);
  assert.doesNotMatch(await card.innerText(),/0\.000012/);
  failure=true;
  await refresh();
  assert.equal(await card.textContent(),"");
  assert.equal(await detail.textContent(),"");
  failure=false;balance="42.5";
  await refresh();
  page.once("dialog",dialog=>dialog.accept());
  await page.locator("#quotaLogout").tap();
  await page.locator("#login").waitFor();
  assert.equal(await card.textContent(),"");
  assert.ok(calls.filter(v=>v.includes("/api/quota")).every(v=>v.startsWith("GET ")));
});

test("phone credits distinguish tiny, unavailable and unlimited balances on a narrow drawer",async t=>{
  let credits={balance:"0.4"};
  const {page}=await mobile(t,{thread:one,width:320,height:640,colorScheme:"dark",api(path){
    if(path==="/api/auth") return {json:{...quotaSession(),approval:false}};
    if(path==="/api/quota") return {json:{...quotaSample(),credits}};
  }});
  await showSidebar(page);
  const button=page.locator("#quotaButton");
  await button.filter({hasText:"积分 <1"}).waitFor();
  for(const [next,short,full] of [
    [{balance:"0"},"0","0"], [{unlimited:true},"不限额","不限额"],
    [{available:true},"可用","有可用积分"], [null,"暂不可用","暂不可用"],
    [{balance:"1234567.123456"},"≈123.5万","1,234,567.123456"]
  ]){
    await button.tap();
    credits=next;
    await page.locator("#quotaRefresh").tap();
    await page.locator("#quotaRefresh:enabled").waitFor();
    assert.equal(await page.locator("#quotaCredits strong").innerText(),full);
    await page.locator("#quotaClose").tap();
    assert.equal(await button.locator("small").innerText(),"积分 "+short);
    assert.ok(await button.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  }
});

test("quota bookmark fetches only auth and overview, including reconnect, visibility and login",async t=>{
  let authorized=false;
  const {page,calls}=await mobile(t,{thread:"quota",api(path){
    if (path==="/api/login") { authorized=true; return {json:quotaSession()}; }
    if (path==="/api/logout") { authorized=false; return {json:{}}; }
    if (!authorized) return {status:401,json:{error:"请登录"}};
    if (path==="/api/auth") return {json:quotaSession()};
    if (path==="/api/quota/overview") return {json:quotaSample()};
  }});
  async function login(){
    await page.locator("#username").fill("smoke");
    await page.locator("#password").fill("local-test");
    await page.locator("#signIn").click();
    await page.locator("#quotaPlot svg").waitFor();
  }
  await login();
  assert.deepEqual(calls,["GET /api/auth","POST /api/login","GET /api/quota/overview"]);
  assert.match(await page.locator("#quotaPair").innerText(),/到期/);
  await page.evaluate(()=>{
    Object.defineProperty(document,"hidden",{configurable:true,value:true});
    document.dispatchEvent(new Event("visibilitychange"));
    dispatchEvent(new Event("online"));
  });
  assert.equal(await page.locator("#quotaPercent").textContent(),"");
  assert.equal(calls.length,3);
  await page.evaluate(()=>{
    delete document.hidden;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.locator("#quotaPlot svg").waitFor();
  await page.evaluate(()=>dispatchEvent(new Event("offline")));
  await page.locator("#quotaPlot svg").waitFor({state:"detached"});
  await page.evaluate(()=>dispatchEvent(new Event("online")));
  await page.locator("#quotaPlot svg").waitFor();
  assert.deepEqual(calls.slice(3),["GET /api/quota/overview","GET /api/quota/overview"]);
  await page.locator("#quotaLogout").click();
  await page.locator("#login").waitFor();
  assert.match(page.url(),/#quota$/);
  assert.equal(await page.locator("#quotaPercent").textContent(),"");
  assert.equal(await page.locator("#quotaPlot svg").count(),0);
  await login();
  assert.deepEqual(calls.slice(5),["POST /api/logout","POST /api/login","GET /api/quota/overview"]);
  assert.ok(await page.evaluate(()=>![...Object.keys(localStorage),...Object.keys(sessionStorage)]
    .some(key=>/quota|trend|checkedAt/i.test(key))));
});

test("quota dialog to overview and back restores the same transcript, draft and scroll",async t=>{
  const sample=quotaSample();
  const {page,calls}=await mobile(t,{thread:one,width:360,api(path){
    if(path==="/api/auth") return {json:{...quotaSession(),approval:false}};
    if(path==="/api/quota") return {json:{...sample,trends:undefined}};
    if(path==="/api/quota/overview") return {json:sample};
    if(path.endsWith(one)) return {json:head("这是需要保留滚动位置的会话内容。".repeat(200))};
  }});
  await page.waitForFunction(()=>document.querySelector("#quotaButton").textContent==="剩余 22%");
  assert.equal(calls.some(s=>s.endsWith("/overview")),false);
  await page.locator("#text").fill("先别发，还没有写完");
  await page.locator("#messages .msg, #messages > *").first().waitFor();
  const top=await page.locator("#history").evaluate(el=>{el.scrollTop=167;return el.scrollTop;});
  assert.ok(top>0);
  await page.locator("#openDrawer").tap();
  await page.locator("#quotaButton").tap();
  assert.match(await page.locator("#quotaState").innerText(),/Codex 额度台.*采样于/);
  await page.locator("#quotaOpen").tap();
  await page.locator("#quotaPlot svg").waitFor();
  assert.equal(await page.locator("#quotaPercent").innerText(),"22%");
  assert.match(await page.locator("#predictionLabel").innerText(),/预计用尽/);
  assert.equal((await page.locator("#quotaPlot .actual").getAttribute("d")).split("M").length,3);
  await page.locator("#quotaPeriods button").first().tap();
  assert.equal(await page.locator("#predictionValue").innerText(),"50%");
  assert.equal(await page.locator("#quotaPercent").innerText(),"68%");
  await page.locator("#quotaPeriods button").last().tap();
  assert.equal(await page.locator("#quotaLeft").innerText(),"未提供重置时间");
  assert.equal(await page.locator("#quotaPlot svg").count(),0);
  assert.equal(calls.filter(s=>s.endsWith("/overview")).length,1);
  await page.locator("#quotaBack").tap();
  await page.locator("#chat").waitFor();
  await page.locator("#openDrawer").tap();
  await page.getByText("剩余 22%",{exact:true}).waitFor();
  await page.locator("#drawerClose").tap();
  assert.equal(await page.locator("#text").inputValue(),"先别发，还没有写完");
  assert.equal(await page.locator("#history").evaluate(el=>el.scrollTop),top);
  assert.equal(await page.locator("#quotaPercent").textContent(),"");
  assert.ok(calls.every(s=>s.startsWith("GET ")));
});

test("quota states clear stale lines on native fallback, outage, recovery and loss of access",async t=>{
  let mode="desktop";
  const {page,calls}=await mobile(t,{thread:"quota",api(path){
    if (path==="/api/auth") return {json:quotaSession()};
    if (mode==="revoked") return {status:401,json:{error:"expired"}};
    if (mode==="error") return {status:503,json:{error:"error"}};
    const data=quotaSample();
    if (mode==="native") return {json:{...data,source:"native",trends:undefined,
      windows:[{...data.windows[1],remaining:19}]}};
    if (mode==="restricted") return {json:{...data,restricted:true,
      trends:data.trends.map(t=>({...t,reason:"restricted",forecast:[],remainingAtReset:null,exhaustsAt:null}))}};
    return {json:data};
  }});
  const refresh=async next=>{
    mode=next;
    await page.locator("#overviewRefresh").tap();
    await page.locator("#overviewRefresh:enabled").waitFor({state:"attached"});
  };
  await page.locator("#quotaPlot .forecast").waitFor();
  await refresh("native");
  assert.match(await page.locator("#overviewState").innerText(),/漫游终端查询/);
  assert.equal(await page.locator("#quotaPercent").innerText(),"19%");
  assert.equal(await page.locator("#quotaPlot svg").count(),0);
  assert.ok(await page.locator("#quotaPeriods").isHidden());
  await refresh("error");
  assert.match(await page.locator("#overviewState").innerText(),/额度暂时不可用/);
  assert.equal(await page.locator("#quotaPercent").textContent(),"");
  await refresh("restricted");
  await page.locator("#quotaRestriction").waitFor();
  assert.equal(await page.locator("#quotaPlot .forecast").count(),0);
  await refresh("desktop");
  await page.locator("#quotaPlot .forecast").waitFor();
  await refresh("revoked");
  await page.locator("#login").waitFor();
  assert.equal(await page.locator("#quotaPlot svg").count(),0);
  assert.equal(await page.locator("#quotaPair").textContent(),"");
  assert.deepEqual(calls.slice(2),Array(5).fill("GET /api/quota/overview?refresh=1"));
});

test("quota bookmark denies a read-only device and ignores a late response after leaving",async t=>{
  const ro=await mobile(t,{thread:"quota",api(path){
    if (path==="/api/auth") return {json:{...quotaSession(),readOnly:true}};
  }});
  await ro.page.getByText("此设备无权查看额度。").waitFor();
  assert.deepEqual(ro.calls,["GET /api/auth"]);
  assert.equal(await ro.page.locator("#overviewRefresh").isVisible(),false);
  for (const action of ["quotaBack","logout"]) {
    let release;
    const pending=new Promise(done=>{release=done;});
    const {page}=await mobile(t,{thread:"quota",api:async path=>{
      if (path==="/api/auth") return {json:quotaSession()};
      if (path==="/api/quota/overview") { await pending; return {json:quotaSample()}; }
      if (path==="/api/quota") return {status:503,json:{error:"unavailable"}};
      if (path==="/api/logout") return {json:{}};
    }});
    await page.locator("#overviewRefresh:disabled").waitFor();
    await page.locator(action==="logout"?"#quotaLogout":"#quotaBack").tap();
    await page.locator(action==="logout"?"#login":"#chat").waitFor();
    if(action==="quotaBack") {
      await page.locator("#messages article").first().waitFor();
      assert.equal(await page.locator("#picker").isVisible(),false);
    }
    const completed=page.waitForResponse(r=>r.url().endsWith("/quota/overview"));
    release();
    await (await completed).finished();
    await page.evaluate(()=>new Promise(requestAnimationFrame));
    assert.equal(await page.locator("#quotaPercent").textContent(),"");
    assert.equal(await page.locator("#quotaRows section,#quotaPlot svg").count(),0);
    assert.equal(await page.locator("#quotaButton").textContent(),"额度");
  }
});

test("quota layouts fit at 320, 360, 390, 412 and desktop widths in light and dark themes",async t=>{
  const {page,calls}=await mobile(t,{thread:"quota",api(path){
    if (path==="/api/auth") return {json:quotaSession()};
    if (path==="/api/quota/overview") {
      const data=quotaSample();
      return {json:{...data,credits:{balance:"12345.678901",checkedAt:data.checkedAt}}};
    }
  }});
  await page.locator("#quotaPlot svg").waitFor();
  for (const width of [320,360,390,412,1024]) for (const colorScheme of ["light","dark"]) {
    await page.emulateMedia({colorScheme});
    await page.setViewportSize({width,height:width===320 ? 568 : 844});
    await page.evaluate(()=>document.fonts.ready);
    const clipped=await page.evaluate(()=>["html","body","#quotaPage","#quotaPeriods","#quotaBalance","#overviewCredits","#quotaTrend"]
      .filter(s=>{const el=document.querySelector(s);return el.scrollWidth>el.clientWidth+1;}));
    assert.deepEqual(clipped,[],width+" "+colorScheme);
    await shot(page,"quota-"+width+"-"+colorScheme);
  }
  assert.deepEqual(calls,["GET /api/auth","GET /api/quota/overview"]);
});

test("quota foreground timer, reset boundary and pairing expiry never poll chats",async t=>{
  let sample=0;
  const {page,calls}=await mobile(t,{thread:"quota",init:()=>{
    const set=window.setTimeout.bind(window);
    window.setTimeout=(callback,ms,...rest)=>{
      if(ms===300000) window.pollQuota=callback;
      if(callback.name==="checkPairExpiry") window.expireDevice=callback;
      return set(callback,ms,...rest);
    };
  },api(path){
    if (path==="/api/auth") return {json:quotaSession()};
    if (path==="/api/quota/overview") {
      const data=quotaSample();
      if (++sample===2) data.windows[0].resetsAt=data.checkedAt;
      return {json:data};
    }
  }});
  await page.locator("#quotaPlot svg").waitFor();
  await page.evaluate(()=>window.pollQuota());
  await page.getByText("额度暂时不可用，请稍后刷新。").waitFor();
  assert.equal(await page.locator("#quotaPercent").textContent(),"");
  await page.evaluate(()=>window.pollQuota());
  await page.locator("#quotaPlot svg").waitFor();
  await page.evaluate(()=>{
    Object.defineProperty(document,"hidden",{value:true,configurable:true});
    document.dispatchEvent(new Event("visibilitychange"));
    window.pollQuota();
  });
  assert.equal(calls.length,4);
  await page.evaluate(()=>{
    delete document.hidden;
    Date.now=()=>new Date().getTime()+3700000;
    window.expireDevice();
  });
  await page.locator("#login").waitFor();
  assert.equal(await page.locator("#quotaPlot svg").count(),0);
  assert.deepEqual(calls,["GET /api/auth",...Array(3).fill("GET /api/quota/overview")]);
});

test("phone quota shows the tightest Codex window, reset time and temporary pairing",async t=>{
  let mode = "success";
  const {page,calls}=await mobile(t,{width:320,height:640,api(path){
    if (path==="/api/auth") return {json:{csrf:"mobile",approval:false,readOnly:false,quota:true,pairedUntil:1893499200}};
    if (path==="/api/quota") {
      if (mode==="error") return {status:503,json:{error:"unavailable"}};
      if (mode==="empty") return {json:{windows:[],checkedAt:1893463200,restricted:true}};
      return {json:{windows:[{name:"Codex",minutes:300,remaining:78,resetsAt:1893481200},
         {name:"Codex",minutes:10080,remaining:8,resetsAt:1894068000},
         {name:"Demo",minutes:1440,remaining:0,resetsAt:null}],checkedAt:1893463200}};
    }
  }});
  await showSidebar(page);
  const button=page.locator("#quotaButton");
  await page.getByText("剩余 8%",{exact:true}).waitFor();
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await button.tap();
  await page.locator("#pairInfo").waitFor();
  assert.match(await page.locator("#pairExpiry").innerText(),/到期/);
  assert.match(await page.locator("#quotaRows").innerText(),/5 小时[\s\S]*重置[\s\S]*每周[\s\S]*未提供重置时间/);
  assert.deepEqual(await page.locator("#quotaRows progress").evaluateAll(ps=>ps.map(p=>p.value)),[78,8,0]);
  assert.equal(await page.locator("#quotaOpen").isVisible(),false);
  await shot(page,"quota-small");
  await page.emulateMedia({colorScheme:"dark"});
  await shot(page,"quota-dark");
  mode="error";
  await page.locator("#quotaRefresh").tap();
  await page.getByText("额度暂时不可用，请稍后刷新。").waitFor();
  assert.equal(await page.locator("#quotaRows section").count(),0);
  assert.equal(await button.textContent(),"额度");
  mode="empty";
  await page.locator("#quotaRefresh").tap();
  await page.locator("#quotaWarning",{hasText:"当前常规用量受限"}).waitFor();
  assert.equal(await page.locator("#quotaRows section").count(),0);
  await page.locator("#quotaClose").tap();
  assert.equal(await button.innerText(),"使用受限");
  assert.equal(calls.filter(path=>path.endsWith("/quota")).length,3);
  assert.ok(calls.every(s=>s.startsWith("GET ")));
});

test("phone desktop queue edits and moves use the original revision and preserve the draft",async t=>{
  const posts=[];
  let items=["先核对这周的天气和交通路线","然后保存为文档"].map((text,i)=>({
    id:"queue-"+i,client:"client-"+i,revision:String(i).repeat(64),text,editable:true
  }));
  const {page}=await mobile(t,{thread:one,width:360,height:740,colorScheme:"dark",api(path,req){
    if(path==="/api/auth")return {json:{csrf:"test",readOnly:false,quota:true,pairedUntil:1893499200}};
    if(path==="/api/quota")return {json:{windows:[{name:"Codex",minutes:10080,remaining:100,resetsAt:1894068000}],checkedAt:1893463200}};
    if(path.endsWith(one)) {
      const data=head();data.turns[0].status="inProgress";
      return {json:{...data,model:"GPT-5.4",effort:"persistent",continuous:true,canSteer:false,queued:true,
                   queueOrder:"a".repeat(64),queueItems:items}};
    }
    if(req.method()==="POST") {
      const body=req.postDataJSON();
      posts.push(body);
      if(body.action==="edit")items[0]={...items[0],text:body.text,revision:"e".repeat(64)};
      if(body.action==="down")items.reverse();
      if(body.action==="delete")items.shift();
      return {json:{status:"accepted"}};
    }
  }});
  const edit=page.locator(".queue-preview").first();
  await page.locator("#queueToggle").tap();
  await edit.waitFor();
  await page.locator("#text").fill("下一项待办");
  assert.ok(await page.locator("#steer").isHidden());
  assert.equal(await page.locator(".guide-action").count(),0);
  await shot(page,"desktop-queue");
  await page.locator("#steerHelp").tap();
  await page.locator("#steerDialog").waitFor();
  await page.locator("#steerHelp").tap();
  await page.locator("#queueToggle").tap();
  assert.ok(await edit.isHidden());
  await page.locator("#queueToggle").tap();
  await edit.tap();
  await page.locator("#queueEdit").fill("先确认下周天气");
  assert.ok(await page.locator("#queueDown").isDisabled());
  await shot(page,"queue-edit");
  await page.locator("#queueSave").tap();
  await page.locator(".queue-preview").getByText("先确认下周天气").waitFor();
  assert.equal(posts[0].revision,"0".repeat(64));
  await edit.tap();
  await page.locator("#queueDown").tap();
  await page.waitForFunction(()=>document.querySelector(".queue-preview").textContent==="然后保存为文档");
  assert.equal(posts[1].order,"a".repeat(64));
  assert.equal(posts[1].revision,"e".repeat(64));
  await edit.tap();
  await page.locator("#queueDelete").tap();
  assert.equal(posts.length,2);
  await page.locator("#queueKeep").tap();
  assert.equal(posts.length,2);
  await page.locator("#queueDelete").tap();
  await page.locator("#queueConfirm").tap();
  await page.waitForFunction(()=>document.querySelectorAll(".queue-preview").length===1);
  assert.equal(posts[2].queued,"queue-1");
  assert.equal(await page.locator("#text").inputValue(),"下一项待办");
  await page.locator("#send").tap();
  await page.getByText("已排队，当前任务结束后执行。").waitFor();
  assert.equal("steer" in posts[3],false);
  assert.equal(posts[3].queueOnly,true);
});

test("idle desktop send waits for a real start and can retry opening without resending",async t=>{
  const posts=[];
  let state="idle";
  const {page}=await mobile(t,{thread:one,width:320,height:640,api(path,req){
    if(path.endsWith(one)){
      const data=head();
      data.canStartLive=state==="idle";
      if(state==="waiting") {
        data.queued=true;
        data.queueItems=[{id:"item",client:"test",revision:"a".repeat(64),text:"继续检查",editable:true}];
      }
      if(state==="running") Object.assign(data.turns[0],{id:"turn-2",status:"inProgress"});
      return {json:data};
    }
    if(req.method()==="POST"){
      posts.push([path,req.postDataJSON()]);
      if(path.endsWith("/send")){
        state="waiting";
        return {json:{status:"accepted",desktop:"failed"}};
      }
      if(path.endsWith("/open")){
        state="running";
        return {json:{status:"requested"}};
      }
    }
  }});
  await page.locator("#modelButton").waitFor();
  await page.locator("#text").fill("继续检查");
  await page.locator("#send").tap();
  await page.locator("#awaken").waitFor();
  assert.match(await page.locator("#sendState").textContent(),/未能打开/);
  assert.match(await page.locator("#progress").textContent(),/已排队/);
  assert.equal(await page.locator("#send").textContent(),"排队");
  assert.ok(await page.locator("#steerHelp").isHidden());
  assert.equal(await page.locator("#text").inputValue(),"");
  assert.equal("queueOnly" in posts[0][1],false);
  await shot(page,"desktop-waiting");
  await page.locator("#awaken").tap();
  await page.locator("#desktopSwitch").waitFor();
  assert.equal(posts.length,1);
  await page.locator("#switchConfirm").tap();
  await page.waitForFunction(()=>document.querySelector("#progress").textContent==="进行中");
  assert.ok(await page.locator("#awaken").isHidden());
  assert.doesNotMatch(await page.locator("#sendState").textContent(),/未能打开/);
  assert.deepEqual(posts.map(([url])=>url.split("/").pop()),["send","open"]);
  assert.deepEqual(posts[1][1],{});
});

test("phone rejected steering never turns into a queued post or loses the draft",async t=>{
  const posts=[];
  const {page}=await mobile(t,{thread:one,width:320,height:640,api(path,req){
    if(path.endsWith(one)) {
      const data=head();data.turns[0].status="inProgress";
      return {json:{...data,model:"demo",canSteer:true}};
    }
    if(req.method()==="POST") {
      posts.push(req.postDataJSON());
      return {status:409,json:{notSent:true,error:"当前轮已变化"}};
    }
  }});
  await page.locator("#steer").waitFor();
  await page.locator("#text").fill("这一段改成中文");
  await page.locator("#text").press("Control+Shift+Enter");
  await page.getByText("当前轮已变化").waitFor();
  assert.equal(await page.locator("#text").inputValue(),"这一段改成中文");
  assert.ok(await page.locator("#send").isEnabled());
  assert.equal(posts.length,1);
  assert.equal(posts[0].steer,"turn-1");
});

test("running model shows the current turn, effort and speed without stealing the draft or covering actions",async t=>{
  let state="running",settings={model:"gpt-6.3-astra",effort:"persistent",tier:"priority"};
  const {page,calls}=await mobile(t,{thread:one,width:390,height:844,api(path){
    if(path.endsWith(one)){
      const data=head("已核对第一段路线，正在整理剩下的行程。");
      if(state==="running") Object.assign(data.turns[0],{status:"inProgress",modelSettings:settings});
      return {json:{...data,model:"next-model",effort:"low",queued:state==="queued",
        canSteer:state==="running",canInterrupt:state==="running",continuous:settings?.effort==="persistent"}};
    }
  }});
  const info=page.locator("#runningModel"), speed=page.locator("#runningSpeed");
  await page.locator("#stopReply").waitFor();
  assert.ok(await info.isVisible());
  assert.equal(await page.locator("#runningName").innerText(),"gpt-6.3-astra");
  assert.equal(await page.locator("#runningEffort").innerText(),"Persistent");
  assert.equal(await speed.innerText(),"快速");
  assert.ok(await page.locator("#modelButton").isHidden());
  assert.ok(await page.locator("#tuneModel").isHidden());
  assert.equal(await info.locator("button").count(),0);
  await shot(page,"running-fast");
  await page.locator("#text").fill("保留这段草稿");
  for(const width of [320,360,390,430,1120]){
    await page.setViewportSize({width,height:width===320?568:740});
    await checkTouchTargets(page.locator("#compose .send-modes button:visible"));
    assert.ok(await info.evaluate(el=>{
      const row=el.parentElement;
      return row.scrollWidth<=row.clientWidth+1 && el.getBoundingClientRect().right<=document.querySelector("#addContent").getBoundingClientRect().left+1 &&
        [...el.querySelectorAll("*")].every(x=>x.scrollWidth<=x.clientWidth+1);
    }),String(width));
    if(width===320) await shot(page,"running-fast-narrow");
  }
  await page.setViewportSize({width:360,height:720});
  settings={model:"gpt-6.3-astra",effort:"xhigh",tier:"default"};
  await page.locator("#refresh").tap();
  await speed.filter({hasText:"标准"}).waitFor();
  assert.equal(await page.locator("#runningEffort").innerText(),"Extra High");
  await shot(page,"running-standard");
  settings={model:"gpt-6.3-astra",effort:"high",tier:"ultrafast"};
  await page.locator("#refresh").tap();
  await speed.filter({hasText:"超快"}).waitFor();
  settings={model:"test-model",effort:"medium"};
  await page.locator("#refresh").tap();
  await speed.filter({hasText:"速度未知"}).waitFor();
  assert.doesNotMatch(await info.innerText(),/快速|超快|标准/);
  settings=undefined;  // A bridge that only reports the configured defaults.
  await page.locator("#refresh").tap();
  await page.locator("#runningName").filter({hasText:"会话设置 · next-model"}).waitFor();
  assert.equal(await page.locator("#runningEffort").innerText(),"Low");
  assert.equal(await speed.innerText(),"速度未知");
  state="queued";
  await page.locator("#refresh").tap();
  await info.waitFor({state:"hidden"});
  assert.ok(await page.locator("#modelButton").isDisabled());
  state="idle";
  await page.locator("#refresh").tap();
  await page.locator("#modelButton:enabled").waitFor();
  assert.equal(await page.locator("#modelButton").innerText(),"next-model");
  assert.equal(await page.locator("#tuneValue").innerText(),"Low");
  assert.equal(await page.locator("#text").inputValue(),"保留这段草稿");
  assert.ok(!calls.some(c=>c.startsWith("POST")||c.includes("/api/models")));
});

test("an active turn keeps both steering and queue available after an idle model selection",async t=>{
  let active=false;
  const posts=[];
  const {page}=await mobile(t,{thread:one,width:320,height:655,api(path,req){
    if(path.endsWith(one)) {
      const data=head();
      if (active) Object.assign(data.turns[0],{status:"inProgress",modelSettings:{model:"running",effort:"medium",tier:"priority"}});
      return {json:{...data,model:"demo",canSteer:active,steerSource:active?"shared":null}};
    }
    if(path==="/api/models")return {json:{models:[
      {id:"demo",name:"Demo",efforts:["medium","high"],default:"medium",tiers:[]}
    ]}};
    if(path.endsWith("/send")) {
      posts.push(req.postDataJSON());
      return {json:{status:"accepted"}};
    }
  }});
  await page.locator("#tuneModel").tap();
  await page.locator("#effortChoice input[value=high]").check();
  assert.equal(await page.locator("#modelButton").getAttribute("data-live"),"true");
  await page.locator("#text").fill("先检查第一步");
  active=true;
  await page.locator("#refresh").tap();
  await page.locator("#steer").waitFor();
  assert.equal(await page.locator("#runningName").innerText(),"running");
  assert.equal(await page.locator("#runningEffort").innerText(),"Medium");
  assert.equal(await page.locator("#runningSpeed").innerText(),"快速");
  assert.equal(await page.locator("#send").textContent(),"排队");
  await page.locator("#steer").tap();
  await page.waitForFunction(()=>!document.querySelector("#text").value);
  assert.equal(posts[0].steer,"turn-1");
  assert.equal(posts[0].text,"先检查第一步");
  assert.equal("selection" in posts[0],false);
});

test("live steering is opt-in for one idle send, never turns a stale request into a queue",async t=>{
  const posts=[];
  let state="idle";
  const {page}=await mobile(t,{init:showLiveOption,thread:one,width:320,height:660,colorScheme:"dark",api(path,req){
    if(path==="/api/models") return {json:{models:[]}};
    if(path.endsWith(one)) {
      const data=head();
      if (state==="active") Object.assign(data.turns[0],{id:"second",status:"inProgress"});
      if (state==="finished") data.turns[0].id="second";
      return {json:{...data,model:"GPT-5.4",effort:"persistent",canSteer:state==="active",canInterrupt:true,
        canStartLive:state!=="active"}};
    }
    if(path.endsWith("/send")) {
      const body=req.postDataJSON();posts.push(body);
      if(posts.length===1)return {status:409,json:{notSent:true,error:"这一轮已变化"}};
      if (body.liveAfter) state="active";
      return {json:{status:"accepted"}};
    }
  }});
  const model=page.locator("#modelButton");
  await model.waitFor();
  assert.equal(await model.getAttribute("data-live"),"false");
  await page.locator("#text").fill("先检查这项");
  await shot(page,"live-idle");
  await model.tap();
  assert.ok(await page.locator("#modelReset").isHidden());
  await page.locator("#modelLive").check();
  assert.equal(posts.length,0);
  await shot(page,"live-confirm");
  await model.tap();
  assert.equal(await model.getAttribute("data-live"),"true");
  assert.match(await model.innerText(),/漫游终端/);
  await shot(page,"live-ready");
  await page.locator("#send").tap();
  await page.getByText("这一轮已变化").waitFor();
  assert.equal(await page.locator("#text").inputValue(),"先检查这项");
  assert.equal(posts.length,1);
  await page.locator("#send").tap();
  await page.locator("#stopReply").waitFor();
  assert.ok(await model.isDisabled());
  await page.locator("#chatMenu").tap();
  assert.ok(await page.locator("#interrupt").isVisible());
  await page.locator("#menuClose").tap();
  assert.equal(posts[1].liveAfter,"turn-1");
  assert.equal("selection" in posts[1],false);
  await page.locator("#text").fill("跳过第二项");
  await page.locator("#steer").tap();
  await page.waitForFunction(()=>!document.querySelector("#text").value);
  assert.equal(posts[2].steer,"second");
  assert.equal("liveAfter" in posts[2],false);
  state="finished";
  await page.locator("#refresh").tap();
  await page.waitForFunction(()=>!document.querySelector("#modelButton").disabled);
  assert.equal(await model.getAttribute("data-live"),"false");
  await page.locator("#text").fill("交给桌面");
  await page.locator("#send").tap();
  await page.waitForFunction(()=>!document.querySelector("#text").value);
  assert.deepEqual(Object.keys(posts[3]).sort(),["id","text"]);
});

test("phone-owned turn supports queue, new steering, and confirmed queued steering",async t=>{
  const posts=[];
  const {page}=await mobile(t,{thread:one,width:390,height:844,api(path,req){
    if(path.endsWith(one)) {
      const data=head();data.turns[0].status="inProgress";
      return {json:{...data,model:"demo",effort:"persistent",continuous:true,canSteer:true,canInterrupt:true,queued:true,
          queueItems:[{id:"queued-1",client:"submission",text:"先检查天气",editable:true,revision:"a".repeat(64)}]}};
    }
    if(req.method()==="POST"){ posts.push(req.postDataJSON()); return {json:{status:"accepted"}}; }
  }});
  await page.locator("#stopReply").waitFor();
  await shot(page,"steer");
  await page.locator("#queueToggle").tap();
  await page.locator("#queueRows .guide-action").tap();
  await page.locator("#notice").getByText("已引导当前任务。").waitFor();
  assert.deepEqual(posts[0],{turn:"turn-1",queued:"queued-1",client:"submission",revision:"a".repeat(64)});
  await page.locator("#text").fill("下一条");
  await page.locator("#steer").tap();
  await page.waitForFunction(()=>document.querySelector("#sendState").textContent==="已引导当前任务。");
  assert.equal(posts[1].steer,"turn-1");
  await page.locator("#text").fill("后续安排");
  await page.locator("#send").tap();
  await page.waitForFunction(()=>!document.querySelector("#text").value);
  assert.equal("steer" in posts[2],false);
});

for (const width of [320,390]) test("routine controls stay in the page and return to the same drawer search at "+width+"px",async t=>{
  const {page,calls}=await mobile(t,{thread:one,width,height:width===320?568:812,colorScheme:width===320?"dark":"light",
    api(path) {
      if (path.endsWith(one)) return {json:{...head(),model:"Model A",canStartLive:true}};
      if (path.endsWith("/new")) return {json:{projects:[]}};
    }});
  const fit=async (id,drawer=false)=>{
    const el=page.locator("#"+id);
    await el.waitFor();
    assert.deepEqual(await page.locator("dialog[open]").evaluateAll(nodes=>nodes.map(n=>n.id)),drawer?["drawer"]:[]);
    assert.ok(await el.evaluate(e=>e.scrollWidth<=e.clientWidth+1 && e.getBoundingClientRect().right<=innerWidth+1),id);
  };
  const back=()=>page.keyboard.press("Escape");
  await page.locator("#text").fill("留在这条会话");
  await page.locator("#modelButton").tap();
  await fit("modelDialog");
  await page.locator("#addContent").tap();
  assert.ok(await page.locator("#modelDialog").isHidden());
  await fit("addDialog");
  await page.locator("#editLong").tap();
  await fit("editDialog");
  await back();
  await page.locator("#chatMenu").tap();
  await fit("threadMenu");
  await shot(page,"thread-actions-"+width);
  await page.locator("#renameChat").tap();
  await fit("renameDialog");
  await page.locator("#renameCancel").tap();
  await page.locator("#openDrawer").tap();
  await page.locator("#drawerManage").tap();
  await fit("sortMenu",true);
  await page.locator("#drawerManage").tap();
  await page.locator("#search").fill("旅行");
  await page.locator("#watchSettings").tap();
  await fit("watchDialog");
  await back();
  await page.locator("#drawer").waitFor();
  assert.equal(await page.locator("#search").inputValue(),"旅行");
  await page.locator("#newChat").tap();
  await fit("createDialog");
  await page.locator("#createText").fill("下个月去苏州");
  await page.locator("#createModel").tap();
  await fit("modelDialog");
  await back();
  await fit("createDialog");
  assert.equal(await page.locator("#createText").inputValue(),"下个月去苏州");
  await back();
  await page.locator("#drawer").waitFor();
  assert.equal(await page.locator("#search").inputValue(),"旅行");
  await page.locator("#drawerClose").tap();
  await page.locator("#drawer").waitFor({state:"hidden"});
  assert.equal(await page.locator("#text").inputValue(),"留在这条会话");
  assert.ok(!calls.some(c=>c.startsWith("POST")));
});

test("closing a photo goes back to the same new draft, then to the original chat",async t=>{
  const {page,calls}=await mobile(t,{thread:one,width:320,height:602,api(path){
    if (path.endsWith("/new")) return {json:{projects:[]}};
  }});
  await page.locator("#text").fill("老会话的草稿");
  await page.locator("#navNew").tap();
  await page.locator("#createText").fill("新会话的草稿");
  await page.locator("#firstFiles").setInputFiles({name:"icon.png",mimeType:"image/png",buffer:readFileSync(join(home,"web/icon.png"))});
  const photo=page.getByRole("button",{name:"预览 icon.png"});
  assert.equal(await page.locator("dialog[open]").count(),0);
  await photo.tap();
  await page.locator("#previewImage").waitFor();
  await page.keyboard.press("Escape");
  await page.locator("#viewer").waitFor({state:"hidden"});
  assert.ok(await photo.isVisible());
  assert.equal(await page.locator("#createText").inputValue(),"新会话的草稿");
  await page.keyboard.press("Escape");
  assert.ok(await page.locator("#text").isVisible());
  assert.equal(await page.locator("#text").inputValue(),"老会话的草稿");
  assert.ok(!calls.some(c=>c.startsWith("POST")));
});

test("changing the start method while models load does not replace the latest selection",async t=>{
  let finish;
  const pending=new Promise(resolve=>{finish=resolve;});
  const {page,calls}=await mobile(t,{init:showLiveOption,thread:one,width:320,height:560,colorScheme:"dark",api(path){
    if (path.endsWith(one)) return {json:{...head(),canStartLive:true,model:"model-1"}};
    if (path==="/api/models") return pending;
  }});
  await page.locator("#text").fill("暂时不发");
  await page.locator("#modelButton").tap();
  await page.locator("#modelNote",{hasText:"正在读取"}).waitFor();
  assert.ok(await page.locator("#send").isEnabled());
  await page.locator("#modelLive").check();
  assert.ok(await page.locator("#send").isEnabled());
  finish({json:{models:[{id:"model-1",name:"Model One",efforts:["low"],default:"low",tiers:[]}]}});
  await page.locator("#modelChoice input").first().waitFor({state:"attached"});
  assert.ok(await page.locator("#modelLive").isChecked());
  assert.equal(await page.locator("#modelButton").getAttribute("data-live"),"true");
  assert.ok(await page.locator("#modelChoice input").isChecked());
  await page.keyboard.press("Escape");
  await page.locator("#modelButton").tap();
  assert.ok(await page.locator("#modelLive").isChecked());
  await page.locator("#modelButton").tap();
  assert.ok(await page.locator("#modelDialog").isHidden());
  assert.equal(await page.locator("#text").inputValue(),"暂时不发");
  assert.equal(await page.locator("dialog[open]").count(),0);
  assert.ok(!calls.some(c=>c.startsWith("POST")));
});

test("opposite command decisions require fresh confirmation, even after closing the page",async t=>{
  const data=waitingPage("native");
  data.actions=[{kind:"command",turn:"turn-1",fingerprint:"e".repeat(64),command:"echo example",cwd:"C:/sample",deny:"cancel"}];
  const posts=[];
  const {page}=await mobile(t,{thread:one,width:320,height:546,api(path,req){
    if (path.endsWith(one)) return {json:data};
    if (path.endsWith("/respond")) { posts.push(req.postDataJSON()); data.actions=[]; return {json:{status:"submitted"}}; }
  }});
  const open=page.locator("#actionCards button"), allow=page.locator('[data-mode="accept"]'), reject=page.locator('[data-mode="cancel"]');
  await open.tap();
  assert.equal(await page.locator("dialog[open]").count(),0);
  await allow.tap(); await reject.tap();
  assert.equal(await allow.innerText(),"允许一次");
  assert.equal(await reject.innerText(),"确认拒绝并中断");
  await page.keyboard.press("Escape");
  await open.tap();
  assert.equal(await reject.innerText(),"拒绝并中断本轮");
  await reject.tap(); await allow.tap(); await reject.tap();
  assert.deepEqual(posts,[]);
  await reject.tap();
  await page.locator("#actionDialog").waitFor({state:"hidden"});
  assert.deepEqual(posts.map(x=>[x.mode,x.values]),[["command","cancel"]]);
});

for (const first of [false,true]) test("direct model list opens without changing an ordinary "+(first?"new":"existing")+" send",async t=>{
  const sent=[];
  const {page,calls}=await mobile(t,{thread:one,width:390,height:800,api(path,req){
    if (path.endsWith(one)) return {json:{...head(),model:"desk",effort:"high",canStartLive:true}};
    if (path==="/api/models") return {json:{models:[
      {id:"a",name:"Model A",efforts:["low","max"],default:"low",tiers:[]},
      {id:"desk",name:"Desktop model",isDefault:true,efforts:["low","high"],default:"low",tiers:[]}
    ]}};
    if (req.method()==="POST") {
      sent.push(req.postDataJSON());
      return {status:409,json:{notSent:true,error:"保留当前草稿"}};
    }
    if (path.endsWith("/new")) return {json:{projects:[]}};
  }});
  if (first) await page.locator("#navNew").tap();
  const text=page.locator(first?"#createText":"#text"),button=page.locator(first?"#createModel":"#modelButton");
  await text.fill("先看看模型，不修改");
  assert.ok(!calls.includes("GET /api/models"));
  await button.tap();
  const selected=page.locator("#modelChoice input:checked");
  assert.equal(await selected.inputValue(),"desk");
  assert.equal(await page.locator("#effortChoice input:checked").inputValue(),first?"low":"high");
  assert.equal(await page.locator("#modelRoutes,#modelCustom,dialog[open]").count(),0);
  assert.ok(await page.locator("#modelReset").isHidden());
  assert.ok(await page.locator("#liveOption").isHidden());
  assert.equal(await page.locator("#modelChoice label").count(),2);
  await checkTouchTargets(page.locator("#modelChoice label"));
  assert.deepEqual(sent,[]);
  await page.locator("#modelChoice label").nth(1).tap();
  assert.ok(await page.locator("#modelDialog").isHidden());
  assert.ok(await text.evaluate(el=>el===document.activeElement));
  await button.tap();
  await selected.press("Enter");
  assert.ok(await page.locator("#modelDialog").isHidden());
  assert.deepEqual(sent,[]);
  await page.locator(first?"#createSubmit":"#send").tap();
  await page.getByText("保留当前草稿",{exact:true}).waitFor();
  assert.equal(sent.length,1);
  for (const key of ["selection","liveAfter","live"]) assert.ok(!(key in sent[0]),key);
  assert.equal(await text.inputValue(),"先看看模型，不修改");
});

test("direct model list keeps live launch optional across reload and shows it only when available",async t=>{
  let available=true;
  const {page,calls}=await mobile(t,{thread:one,width:320,height:568,api(path){
    if (path.endsWith(one)) return {json:{...head(),model:"desk",canStartLive:available}};
    if (path==="/api/models") return {json:{models:[{id:"desk",name:"Desk",efforts:["low","max"],tiers:[]}]}};
    if (path.endsWith("/new")) return {json:{projects:[]}};
  }});
  const trigger=page.locator("#modelButton"),option=page.locator("#liveOption");
  const setting=async enabled=>{
    await page.locator("#openDrawer").tap();
    await page.locator("#watchSettings").tap();
    const box=page.getByRole("switch",{name:"显示「漫游终端启动」",exact:true});
    assert.equal(await box.isChecked(),!enabled);
    await box.setChecked(enabled);
    assert.ok(await page.locator("#watchSaver").isChecked());
    await page.locator("#watchClose").tap();
    await page.locator("#drawerClose").tap();
  };
  await trigger.tap();
  assert.ok(await option.isHidden());
  await trigger.tap();
  await setting(true);
  await page.reload();
  await trigger.tap();
  await option.waitFor();
  assert.ok(!await page.locator("#modelLive").isChecked());
  assert.equal(await trigger.getAttribute("data-live"),"false");
  await page.locator("#modelLive").check();
  await page.locator("#tuneModel").tap();
  await page.locator("#effortChoice input[value=max]").check();
  assert.ok(await option.isHidden());
  assert.ok(!await page.locator("#modelLive").isChecked());
  await page.locator("#modelReset").tap();
  assert.equal(await trigger.getAttribute("data-live"),"false");
  await page.locator("#tuneModel").tap();
  available=false;
  await page.locator("#refresh").tap();
  await page.waitForFunction(()=>!document.querySelector("#refresh").disabled && document.querySelector("#text").placeholder==="输入后续消息…");
  await trigger.tap();
  assert.ok(await option.isHidden());
  await trigger.tap();
  await page.locator("#navNew").tap();
  await page.locator("#createModel").tap();
  await option.waitFor();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await setting(false);
  available=true;
  await page.reload();
  await trigger.tap();
  assert.ok(await option.isHidden());
  assert.ok(!calls.some(c=>c.startsWith("POST ")));
});

test("direct model list retries in place, keeps the toolbar in place and restores the current desktop choice",async t=>{
  let attempt=0;
  const {page,calls}=await mobile(t,{thread:one,width:320,height:568,colorScheme:"dark",api(path){
    if (path.endsWith(one)) return {json:{...head(),model:"model-7",effort:"high",canStartLive:true}};
    if (path==="/api/models") {
      if (!attempt++) return {status:503,json:{error:"模型暂时不可用"}};
      return {json:{models:Array.from({length:12},(_,i)=>({id:"model-"+i,name:"Model "+i,
        efforts:["low","high"],default:"low",tiers:[{id:"priority",name:"Fast"}]}))}};
    }
  }});
  const model=page.locator("#modelButton"),text=page.locator("#text");
  await text.fill("等我选好");
  await model.tap();
  await page.locator("#modelRetry").tap();
  const rows=page.locator("#modelChoice label");
  await rows.nth(7).waitFor();
  const row=rows.nth(8),before=await model.boundingBox();
  assert.ok(await rows.nth(7).evaluate(el=>el.getBoundingClientRect().top>=el.parentElement.getBoundingClientRect().top));
  await row.tap();
  assert.ok(await page.locator("#modelDialog").isHidden());
  const after=await model.boundingBox();
  assert.ok(Math.abs(before.y-after.y)<2,JSON.stringify({before,after}));
  assert.equal(await model.innerText(),"Model 8");
  assert.equal(await page.locator("#tuneValue").innerText(),"Low");
  await model.tap();
  await page.locator('#modelChoice [value="model-8"]:checked').waitFor({state:"attached"});
  assert.equal(await page.locator("#modelDialog").evaluate(el=>el.scrollWidth<=el.clientWidth+1),true);
  await page.locator("#modelReset").tap();
  assert.equal(await page.locator("#modelChoice input:checked").inputValue(),"model-7");
  assert.equal(await page.locator("#effortChoice input:checked").inputValue(),"high");
  await page.keyboard.press("Escape");
  assert.equal(await model.innerText(),"model-7");
  assert.equal(await page.locator("#tuneValue").innerText(),"High");
  await page.setViewportSize({width:667,height:320});
  await model.tap();
  await page.locator("#modelChoice input:checked").waitFor({state:"attached"});
  await page.waitForFunction(()=>document.querySelector("#modelButton").getBoundingClientRect().bottom<=innerHeight+1);
  await page.keyboard.press("Escape");
  assert.equal(await text.inputValue(),"等我选好");
  assert.equal(calls.filter(c=>c==="GET /api/models").length,4);
  assert.ok(!calls.some(c=>c.startsWith("POST ")));
});

for (const first of [false,true]) for (const missing of ["model","effort","tier","list"])
test("unavailable "+missing+" requires an explicit choice in "+(first?"new":"current")+" chats",async t=>{
  let changed=false;
  const {page,calls}=await mobile(t,{thread:one,width:360,api(path){
    if (path.endsWith(one)) return {json:{...head(),model:"A",canStartLive:true}};
    if (path.endsWith("/new")) return {json:{projects:[]}};
    if (path==="/api/models" && missing==="list" && changed) return {json:{models:[]}};
    if (path==="/api/models") return {json:{models:[
      {id:changed && missing==="model" ? "B" : "A",name:"当前模型",default:"low",
        efforts:changed && missing==="effort"?["low"]:["low","max"],
        tiers:changed && missing==="tier"?[]:[{id:"priority",name:"快速"}]}
    ]}};
  }});
  const trigger=page.locator(first?"#createModel":"#modelButton"),send=page.locator(first?"#createSubmit":"#send");
  if (first) await page.locator("#navNew").tap();
  await page.locator(first?"#createText":"#text").fill("我自己决定何时发送");
  await trigger.tap();
  if (first) {
    const only=page.locator("#modelChoice input").first();
    await only.waitFor({state:"attached"});
    assert.ok(!await only.isChecked(),"the server did not specify a default");
    await only.check();
  }
  const tune=page.locator(first?"#firstTune":"#tuneModel");
  await tune.tap();
  await page.locator("#effortChoice input[value=max]").check();
  await page.locator("#tierChoice input[value=priority]").check();
  await tune.tap();
  changed=true;
  await trigger.tap();
  if (missing==="list") await page.locator("#modelNote",{hasText:"暂无可用模型"}).waitFor();
  else await page.locator("#modelChoice").waitFor();
  assert.equal(await page.locator("#modelChoice input:checked").count(),0);
  assert.ok(await send.isDisabled(),"a missing override cannot silently change the route");
  await page.keyboard.press("Escape");
  assert.ok(await send.isDisabled());
  assert.match(await trigger.innerText(),/重新选择/);
  if (missing==="list") changed=false;
  await trigger.tap();
  const replacement=page.locator("#modelChoice input").first();
  await replacement.waitFor({state:"attached"});
  assert.equal(await replacement.inputValue(),missing==="model"?"B":"A");
  assert.ok(await send.isDisabled());
  await replacement.check();
  assert.ok(await send.isEnabled());
  assert.ok(!calls.some(c=>c.startsWith("POST")));
});

test("the rotated add button collapses the skill picker in a single tap",async t=>{
  const {page,calls}=await mobile(t,{thread:one,width:320,height:568,api:path=>path==="/api/skills"?{json:{skills:skillRows}}:undefined});
  await page.locator("#text").fill("已有草稿");
  await page.locator("#addContent").tap();
  await page.locator("#chatSkill").tap();
  await page.locator(".skill-row").first().tap();
  await page.locator("#addContent").tap();
  assert.ok(await page.locator("#chatTools").isHidden());
  assert.equal(await page.locator("#chatSkills button").count(),1);
  assert.equal(await page.locator("#text").inputValue(),"已有草稿");
  assert.ok(!calls.some(c=>c.startsWith("POST")));
});

test("English effort names fit the phone and keep the original selection IDs",async t=>{
  const efforts=["none","minimal","low","medium","high","xhigh","max","ultra","persistent"], sends=[];
  const {page}=await mobile(t,{thread:one,width:360,height:720,api(path,req){
    if(path.endsWith(one))return {json:{...head(),model:"gpt-6.3-astra",effort:"persistent",continuous:true}};
    if(path==="/api/models")return {json:{models:[{id:"gpt-6.3-astra",name:"GPT-6.3-Astra",efforts,
      default:"high",tiers:[{id:"priority",name:"Fast"}]}]}};
    if(path.endsWith("/send")){sends.push(req.postDataJSON());return {json:{status:"accepted"}};}
  }});
  await page.locator("#tuneModel").tap();
  await page.locator("#effortChoice label").first().waitFor();
  assert.deepEqual(await page.locator("#effortChoice label span").allTextContents(),
    ["None","Minimal","Low","Medium","High","Extra High","Max","Ultra","Persistent"]);
  await page.locator("#tierChoice input[value=priority]").check();
  assert.equal(await page.locator("#continuous").innerText(),"Persistent");
  await page.evaluate(()=>document.fonts.ready);
  for(const width of [320,350,360,375,390,430]){
    await page.setViewportSize({width,height:720});
    await shot(page,"effort-"+width);
    const clipped=await page.locator("#tuneValue, #refresh, #effortChoice, #effortChoice label span, .send-modes:visible")
      .evaluateAll(items=>items.filter(e=>e.scrollWidth>e.clientWidth+1).map(e=>[e.id||e.textContent,e.clientWidth,e.scrollWidth]));
    assert.deepEqual(clipped,[],String(width)+"px: "+JSON.stringify(clipped));
  }
  await page.locator("#effortChoice input[value=xhigh]").check();
  await page.locator("#tuneModel").tap();
  assert.equal(await page.locator("#tuneValue").innerText(),"Extra High · 快速");
  await page.locator("#text").fill("核对计划");
  await page.locator("#send").tap();
  await page.waitForFunction(()=>!document.getElementById("text").value);
  assert.deepEqual(sends[0].selection,{model:"gpt-6.3-astra",effort:"xhigh",tier:"priority"});
});

test("phone model chooser scopes speed and effort to the model and retains drafts on busy rejection",async t=>{
  const sends=[];
  const {page}=await mobile(t,{thread:one,width:360,height:740,api(path,req){
    if (path.endsWith(one)) return {json:{...head(),model:"model-1",effort:"persistent",continuous:true}};
    if (path==="/api/models") return {json:{models:[
      {id:"model-1",name:"Model One",efforts:["low","persistent"],default:"low",tiers:[{id:"priority",name:"Fast"}]},
      {id:"model-2",name:"Model Two",efforts:["high","max"],default:"high",tiers:[{id:"ultrafast",name:"Ultrafast"}]}
    ]}};
    if(path.endsWith("/send")){
      sends.push(req.postDataJSON());
      return sends.length===1 ? {status:400,json:{error:"当前任务未结束，草稿已保留。"}} : {json:{status:"accepted"}};
    }
  }});
  await page.locator("#modelButton").tap();
  await page.locator("#effortChoice input[value=persistent]").waitFor({state:"attached"});
  assert.equal(await page.locator("#effortChoice input:checked").inputValue(),"persistent");
  assert.ok(await page.locator("#liveOption").isHidden());
  await page.locator('#modelChoice [value="model-2"]').check();
  assert.ok(await page.locator("#modelDialog").isHidden());
  await page.locator("#tuneModel").tap();
  await page.locator("#modelFields").waitFor();
  assert.match(await page.locator("#modelNote").innerText(),/仅用于下一条/);
  assert.equal(await page.locator("#effortChoice input:checked").inputValue(),"high");
  assert.equal(await page.locator("#tierChoice input[value=priority]").count(),0);
  await page.locator("#effortChoice input[value=max]").check();
  await page.locator("#tierChoice input[value=ultrafast]").check();
  await shot(page,"model-options");
  await page.locator("#tuneModel").tap();
  await page.locator("#text").fill("计划");
  await page.locator("#send").tap();
  await page.getByText("当前任务未结束，草稿已保留。").waitFor();
  assert.equal(await page.locator("#text").inputValue(),"计划");
  assert.deepEqual(sends[0].selection,{model:"model-2",effort:"max",tier:"ultrafast"});
  await page.locator("#tuneModel").tap();
  await page.locator('#modelChoice [value="model-2"]:checked').waitFor({state:"attached"});
  await page.locator("#modelFields").waitFor();
  await page.keyboard.press("Escape");
  assert.match(await page.locator("#modelButton").innerText(),/Model Two/);
  await page.locator("#modelButton").tap();
  await page.locator('#modelChoice [value="model-2"]:checked').waitFor({state:"attached"});
  await page.locator("#modelReset").tap();
  assert.equal(await page.locator("#modelButton").getAttribute("data-live"),"false");
  await page.locator("#send").tap(); await page.getByText("已交给原会话。").waitFor();
  assert.equal("selection" in sends[1],false);
});

function projectIndex() {
  const id = n => "00000000-0000-4000-8000-"+String(n).padStart(12,"0");
  return {
    threads:[
      {...rows[0],project:"trail",workState:"inProgress",continuous:true},
      {...rows[1],project:"photo"},
      {id:id(3),project:"trail",title:"核对各段的步行距离",updatedAt:1756251193},
      {id:id(4),title:"明天的天气",updatedAt:1756200193},
      {id:id(5),project:"kit",title:"同步移动端的项目列表",updatedAt:1756211193,workState:"inProgress"},
      {id:id(6),project:"guide",title:"图标的色彩方案",updatedAt:1756211193}
    ],
    sidebar:{mode:"project",projects:[
      {id:"trail",name:"旅行计划"},{id:"photo",name:"相册整理"},
      {id:"kit",name:"漫游终端"},{id:"guide",name:"设计规范"}
    ],sections:[
      {id:"custom:0",name:"个人",items:["p:trail","p:photo"]},
      {id:"threads",name:"项目",items:["p:kit","p:guide"]},
      {id:"chats",name:"未归入项目",items:["t:"+id(4)]}
    ]},next:null};
}
test("unassigned chats are reachable from the project list, search and Codex link",async t=>{
  const index=projectIndex(), target=index.threads[3];
  const {page,calls}=await mobile(t,{api(path){
    if(path==="/api/threads")return {json:index};
    if(path.endsWith(target.id))return {json:{...head(),title:target.title}};
  }});
  await showSidebar(page,{projects:true});
  const row=page.locator('[data-thread="'+target.id+'"]');
  await row.waitFor();
  assert.equal(await row.count(),1);
  await page.locator("#search").fill("天气");
  await row.tap();
  await page.locator("#title",{hasText:target.title}).waitFor();
  await showSidebar(page);
  await page.locator("#search").fill("codex://threads/"+target.id);
  await row.tap();
  await page.locator("#title",{hasText:target.title}).waitFor();
  assert.equal(calls.filter(s=>s==="GET /api/threads/"+target.id).length,1,"selecting the same chat keeps its transcript");
  assert.ok(await page.locator("#drawer").isHidden());
});

test("foreground list discovers work, opens collapsed matches and clears completed turns without a reload",async t=>{
  const data={threads:[{...rows[0],project:"a"},{...rows[1],project:"b"}],next:null,
    sidebar:{mode:"project",projects:[{id:"a",name:"项目甲"},{id:"b",name:"项目乙"}],
      sections:[{id:"threads",name:"项目",items:["p:a","p:b"],collapsed:true}]}};
  let revision=0;
  const {page}=await mobile(t,{init:()=>{
    const timer=window.setTimeout;
    window.setTimeout=(fn,ms,...args)=>{
      if (String(fn).includes("list(false,true)")) { window.listPoll={run:fn,ms};return -1; }
      return timer(fn,ms,...args);
    };
  },api(path,req){
    if(path==="/api/auth")return {json:{updates:true,readOnly:false}};
    if(path!=="/api/threads")return;
    const tag='"v'+revision+'"';
    if(req.headers()["if-none-match"]===tag)return {status:304};
    return {json:data,headers:{ETag:tag}};
  }});
  await showSidebar(page,{projects:true,filters:true});
  await page.waitForFunction(()=>!!window.listPoll);
  const tick=()=>page.evaluate(async()=>{await window.listPoll.run();return window.listPoll.ms;});
  assert.ok(await page.evaluate(()=>window.listPoll.ms<=20000));
  data.threads[1].workState="inProgress";revision++;
  assert.ok(await tick()<=10000);
  const filter=page.locator('[data-filter="inProgress"]');
  await filter.tap();
  assert.equal(await page.locator(".thread:visible").count(),1);
  assert.equal(await page.locator(".thread:visible").getAttribute("data-thread"),two);
  for(let i=0;i<16;i++)assert.ok(await tick()<=10000);
  data.threads[1].workState="completed";revision++;
  await tick();
  await page.locator("#filterThreads").tap();
  assert.ok(await filter.isHidden());
  assert.equal(await page.locator('[data-filter="completed"]').innerText(),"已完成 1");
  assert.equal(await page.locator(".group-head").getAttribute("aria-expanded"),"false");
});

test("project overview filters pending work, remembers scroll and never asks for notification permission on load",async t=>{
  const index = projectIndex();
  index.threads[1].attention="desktop";
  index.threads[2].workState="failed";
  index.threads[3].workState="completed";
  index.threads[5].attention="command";
  const {page}=await mobile(t,{last:one,width:320,height:610,init:()=>{
    window.permissionAttempts=0;
    window.Notification={requestPermission:async()=>{window.permissionAttempts++;return "denied";}};
  },api(path){
    if(path==="/api/auth")return {json:{updates:true,readOnly:false}};
    if(path==="/api/threads")return {json:index};
  }});
  await showSidebar(page,{projects:true,filters:true});
  await page.locator('[data-filter="attention"]').tap();
  assert.equal(await page.locator(".thread:visible").count(),2);
  assert.equal(await page.evaluate(()=>window.permissionAttempts),0);
  await shot(page,"overview");
  assert.ok(await page.evaluate(()=>document.body.scrollWidth<=innerWidth));
  await page.locator("#watchSettings").tap();
  assert.match(await page.locator("#traffic").innerText(),/次请求/);
  if(!await page.locator("#watchToggle").isDisabled()) {
    await page.locator("#watchToggle").tap();
    await page.getByText(/未获得通知权限/).waitFor();
    assert.equal(await page.evaluate(()=>window.permissionAttempts),1);
  }
  await page.locator("#watchClose").tap();
  await page.locator("#filterThreads").tap();
  await page.locator('[data-filter="failed"]').tap();
  assert.equal(await page.locator(".thread").count(),1);
  assert.match(await page.locator(".thread-name").innerText(),/步行距离/);
});

test("mobile safely reuses a list and chat delta and refetches a mismatched base",async t=>{
  let list=0,reads=0;
  const {page}=await mobile(t,{api(path,req) {
    if(path==="/api/auth")return {json:{updates:true,readOnly:false}};
    const delta=(json,key,base)=>({status:226,json,headers:{ETag:key,IM:"roamdeck","Delta-Base":base}});
    if(path==="/api/threads"){
      list++;
      if(list===1)return {json:{threads:rows},headers:{ETag:'"l1"'}};
      return delta({threads:[1,{...rows[0],attention:"desktop"}]},'"l2"','"l1"');
    }
    if(path.endsWith(one)){
      reads++;
      if(reads===1)return {json:head("前半段"),headers:{ETag:'"q1"'}};
      if(reads===2){
        assert.equal(req.headers()["a-im"],"roamdeck");
        const data=head("和后半段"); data.turns[0].messages[0]=0; data.turns[0].messages[1].appendTo=1;
        return delta(data,'"q2"','"q1"');
      }
      if(reads===3)return delta(head("错误内容"),'"q3"','"other"');
      return {json:head("完整恢复")};
    }
  }});
  await showSidebar(page);
  await page.locator(".thread").first().waitFor();
  await page.evaluate(()=>window.dispatchEvent(new Event("online")));
  await page.getByText("需电脑处理",{exact:true}).waitFor();
  assert.equal(await page.locator(".thread-meta .attention-pc").count(),1);
  await page.locator('[data-thread="'+one+'"]').tap();
  await page.getByText("前半段",{exact:true}).waitFor();
  await page.locator("#refresh").tap();
  await page.getByText("前半段和后半段",{exact:true}).waitFor();
  await page.locator("#refresh").tap();
  await page.getByText("完整恢复",{exact:true}).waitFor();
  assert.equal(reads,4);
});

test("new project thread uses the server reference, checks lost reply and never replays",async t=>{
  const index=projectIndex(), posts=[];
  const {page}=await mobile(t,{last:one,width:320,api(path,req,url){
    if(path==="/api/threads")return {json:index};
    if(path.endsWith("/new")&&req.method()==="POST"){posts.push(req.postDataJSON());return "abort";}
    if(path.endsWith("/new")&&url.searchParams.get("id")===posts[0]?.id)return {json:{status:"accepted",thread:two}};
    if(path.endsWith("/new"))return {json:{projects:[{project:"trail",name:"旅行计划",projectKey:"0".repeat(64)}]}};
  }});
  await showSidebar(page,{projects:true});
  await page.locator(".new-chat").first().tap();
  await page.locator("#createText").fill("帮我列一个行程");
  await page.waitForFunction(()=>document.querySelector("#createRoot").value==="0".repeat(64));
  assert.ok(await page.locator("#createRoot").isHidden());
  assert.match(await page.locator("#createLocation").innerText(),/沿用.*项目文件夹/);
  await page.locator("#createSubmit").tap();
  await page.getByRole("button",{name:"核对上次提交"}).waitFor();
  await page.reload();
  await page.locator("#navNew").tap();
  await page.getByRole("button",{name:"核对上次提交"}).tap();
  await page.locator("#createDialog").waitFor({state:"hidden"});
  await page.waitForURL("**/#"+two);
  assert.equal(posts.length,1);
  assert.deepEqual(Object.keys(posts[0]).sort(),["id","projectKey","text"]);
  assert.equal(posts[0].projectKey,"0".repeat(64));
  assert.equal(posts[0].text,"帮我列一个行程");
});

test("new chat lists each project once and targets its own folder even when two projects share roots",async t=>{
  const index=projectIndex(), posts=[], reads=[];
  const entries=[
    ["trail","旅行计划","1 · 旅行计划"],["trail","旅行计划","2 · 相册整理"],
    ["photo","相册整理","1 · 旅行计划"],["photo","相册整理","2 · 相册整理"]
  ].map(([project,name,folder],i)=>({project,name,folder,projectKey:String(i+1).repeat(64)}));
  const {page}=await mobile(t,{last:one,width:360,height:720,api(path,req,url){
    if(path==="/api/threads")return {json:index};
    if(path==="/api/skills"){reads.push(url.searchParams.get("projectKey"));return {json:{skills:skillRows}};}
    if(path.endsWith("/new")&&req.method()==="GET")return {json:{projects:entries}};
    if(path.endsWith("/new")){posts.push(req.postDataJSON());return {json:{status:"accepted",thread:two}};}
  }});
  await showSidebar(page,{projects:true});
  await page.locator('.folder:has([data-project="trail"]) .new-chat').tap();
  const project=page.locator("#createProject"), root=page.locator("#createRoot");
  await page.locator("#createProject:enabled").waitFor();
  assert.deepEqual(await project.locator("option").allTextContents(),["不选项目 · 新文件夹","旅行计划","相册整理"]);
  assert.equal(await project.locator("option:checked").innerText(),"旅行计划");
  assert.deepEqual(await root.locator("option").allTextContents(),["旅行计划","相册整理"]);
  assert.equal(await root.inputValue(),entries[0].projectKey);
  await shot(page,"project-own-folder");
  await project.selectOption({label:"相册整理"});
  assert.equal(await root.inputValue(),entries[3].projectKey);
  await page.locator("#createText").fill("检查目录");
  await page.locator("#firstAdd").tap();
  await page.locator("#chatSkill").tap();
  await page.locator(".skill-row").first().tap();
  await page.locator("#skillApply").tap();
  assert.deepEqual(reads,[entries[3].projectKey]);
  await root.selectOption({label:"旅行计划"});
  assert.equal(await page.locator("#firstSkills button").count(),0);
  await page.locator("#createClose").tap();
  await page.locator("#newChat").tap();
  await page.locator("#createProject:enabled").waitFor();
  assert.equal(await project.locator("option:checked").innerText(),"相册整理");
  assert.equal(await root.inputValue(),entries[2].projectKey);
  assert.match(await page.locator("#createLocation").innerText(),/相册整理.*旅行计划/);
  await shot(page,"project-other-folder");
  await page.locator("#createSubmit").tap();
  await page.waitForURL("**/#"+two);
  assert.deepEqual(posts.map(p=>p.projectKey),[entries[2].projectKey]);
});

test("identical project and folder names do not merge destinations or guess a directory",async t=>{
  const entries=["one","one","two"].map((project,i)=>({
    project,name:"旅行计划",folder:i<2 ? (i+1)+" · 旅行计划" : undefined,projectKey:String(i+1).repeat(64)
  }));
  const {page}=await mobile(t,{width:320,height:568,api(path){
    if(path.endsWith("/new"))return {json:{projects:entries}};
  }});
  await page.locator("#navNew").tap();
  const project=page.locator("#createProject"),root=page.locator("#createRoot");
  await project.selectOption({index:1});
  assert.equal(await project.locator("option").count(),3);
  assert.equal(new Set(await project.locator("option").allTextContents()).size,3);
  assert.equal(await root.inputValue(),"");
  assert.deepEqual(await root.locator("option").allTextContents(),["请选择工作目录","旅行计划（目录 1）","旅行计划（目录 2）"]);
  await page.locator("#createText").fill("核对路线");
  assert.ok(await page.locator("#createSubmit").isDisabled());
  await root.selectOption(entries[1].projectKey);
  assert.ok(await page.locator("#createSubmit").isEnabled());
  await project.selectOption({index:2});
  assert.ok(await root.isHidden());
  assert.equal(await root.inputValue(),entries[2].projectKey);
  await project.selectOption("standalone");
  assert.equal(await root.inputValue(),"standalone");
});

test("new chat from recent, search and project with two roots opens the created conversation once",async t=>{
  const index=projectIndex(), posts=[];
  const entries=["手机版","桌面版"].map((folder,i)=>({name:"旅行计划",project:"trail",folder,projectKey:String(i+1).repeat(64)}));
  const {page}=await mobile(t,{last:one,width:360,height:720,api(path,req){
    if(path==="/api/threads")return {json:index};
    if(path.endsWith("/new")&&req.method()==="GET")return {json:{projects:entries}};
    if(path.endsWith("/new")){posts.push(req.postDataJSON());return {json:{status:"accepted",thread:two}};}
  }});
  await showSidebar(page,{projects:true});
  await page.locator(".new-chat").first().tap();
  await page.locator("#createRoot:visible").waitFor();
  assert.deepEqual(await page.locator("#createProject option").allTextContents(),["不选项目 · 新文件夹","旅行计划"]);
  assert.equal(await page.locator("#createRoot").inputValue(),"");
  await page.locator("#createText").fill("规划第二天的路线");
  assert.ok(await page.locator("#createSubmit").isDisabled());
  await page.locator("#createRoot").selectOption(entries[1].projectKey);
  await page.locator("#createClose").tap();
  await page.locator("#drawerRecent").tap();
  await page.locator("#search").fill("计划");
  await shot(page,"new-chat");
  await page.locator("#newChat").tap();
  await page.waitForFunction(()=>!document.querySelector("#createSubmit").disabled);
  assert.equal(await page.locator("#createRoot").inputValue(),entries[1].projectKey);
  assert.equal(await page.locator("#createText").inputValue(),"规划第二天的路线");
  await shot(page,"new-chat-project");
  await page.locator("#createSubmit").evaluate(b=>{b.click();b.click();});
  await page.waitForURL("**/#"+two);
  assert.equal(posts.length,1);
  assert.equal(posts[0].projectKey,entries[1].projectKey);
  assert.equal(posts[0].text,"规划第二天的路线");
});

test("new chat keeps model, effort, speed and project on rejection, and can follow desktop again",async t=>{
  const posts=[], projectKey="2".repeat(64);
  const {page}=await mobile(t,{last:one,width:320,height:640,api(path,req){
    if(path==="/api/models")return {json:{models:[
      {id:"a",name:"Model A",efforts:["medium","high"],default:"medium",tiers:[{id:"priority",name:"Fast"}]},
      {id:"b",name:"Model B",efforts:["low"],default:"low",tiers:[],isDefault:true}
    ]}};
    if(path.endsWith("/new")&&req.method()==="GET")
      return {json:{projects:[{name:"旅行计划",project:"trail",folder:"手机版",projectKey}]}};
    if(path.endsWith("/new")){
      posts.push(req.postDataJSON());
      return posts.length===1 ? {status:409,json:{error:"核对失败，未发送。",notSent:true}} :
        {json:{status:"accepted",thread:two}};
    }
  }});
  await page.locator("#navNew").tap();
  await page.locator("#createProject").selectOption({label:"旅行计划"});
  await page.locator("#createRoot").selectOption(projectKey);
  await page.locator("#createText").fill("帮我安排周末的行程");
  await page.locator("#createModel").tap();
  await page.locator("#tierChoice input").first().waitFor({state:"attached"});
  assert.equal(await page.locator("#modelChoice input:checked").inputValue(),"b");
  assert.equal(await page.locator("#tierChoice input").count(),1);
  await page.locator('#modelChoice [value="a"]').check();
  assert.ok(await page.locator("#modelDialog").isHidden());
  await page.locator("#firstTune").tap();
  await page.locator("#modelFields").waitFor();
  assert.match(await page.locator("#modelNote").innerText(),/仅用于下一条/);
  await page.locator("#effortChoice input[value=high]").check();
  await page.locator("#tierChoice input[value=priority]").check();
  await page.locator("#firstTune").tap();
  assert.equal(await page.locator("#createModelValue").innerText(),"Model A");
  assert.equal(await page.locator("#firstTuneValue").innerText(),"High · 快速");
  assert.equal(await page.locator("#createLiveLabel").count(),0);
  assert.ok(await page.locator("#createDialog").evaluate(el=>el.scrollWidth<=el.clientWidth));
  await shot(page,"new-model");
  await page.locator("#createSubmit").tap();
  await page.getByText("核对失败，未发送。").waitFor();
  assert.deepEqual(posts[0].selection,{model:"a",effort:"high",tier:"priority"});
  assert.equal(posts[0].projectKey,projectKey);
  await page.locator("#createClose").tap();
  await page.locator("#navNew").tap();
  await page.waitForFunction(key=>document.querySelector("#createRoot").value===key,projectKey);
  assert.equal(await page.locator("#createText").inputValue(),posts[0].text);
  await page.locator("#firstTune").tap();
  await page.locator("#tierChoice input[value=priority]").waitFor({state:"attached"});
  assert.equal(await page.locator("#tierChoice input:checked").inputValue(),"priority");
  assert.equal(await page.locator("#effortChoice input:checked").inputValue(),"high");
  await page.locator("#modelReset").tap();
  await page.locator("#firstTune").tap();
  assert.equal(await page.locator("#createModelValue").innerText(),"桌面默认");
  await page.locator("#createSubmit").tap();
  await page.waitForURL("**/#"+two);
  assert.equal(posts.length,2);
  assert.equal("selection" in posts[1] || "live" in posts[1],false);
});

async function submitDelayedChat(t,read,status="accepted") {
  const {page,calls}=await mobile(t,{direct:true,thread:one,api(path,req){
    if(path==="/api/threads")return {json:{threads:[rows[0]],next:null}};
    if(path.endsWith("/new"))return {json:req.method()==="GET" ? {projects:[]} : {status,thread:two}};
    if(path.endsWith(two))return read();
  }});
  await page.locator("#messages article").first().waitFor();
  await page.locator("#navNew").tap();
  await page.locator("#createText").fill("只发送一次");
  await page.locator("#createSubmit:enabled").tap();
  await page.waitForURL("**/#"+two);
  return {page,calls};
}

test("accepted new chat survives a temporarily missing thread without posting twice",async t=>{
  let reads=0;
  const {page,calls}=await submitDelayedChat(t,()=>++reads<=7 ? {status:404,json:{error:"找不到会话或附件"}} :
    {json:head("新会话的第一条回复")});
  await page.getByText("等待电脑同步").waitFor();
  assert.equal(await page.evaluate(()=>localStorage.getItem("roamdeck.lastThread")),one);
  await shot(page,"new-chat-waiting");
  await page.waitForFunction(()=>document.querySelector("#chat").dataset.screen==="missing" ||
    document.querySelector("#messages").innerText.includes("新会话的第一条回复"),null,{timeout:15000});
  assert.notEqual(await page.locator("#chat").getAttribute("data-screen"),"missing");
  assert.equal(calls.filter(p=>p.startsWith("POST ")).length,1);
  assert.ok(reads>=8);
  assert.equal(await page.evaluate(()=>localStorage.getItem("roamdeck.lastThread")),two);
  assert.equal(await page.evaluate(()=>history.state),null);
});

test("new chat keeps the same address across reload and offers a read-only retry after one minute",async t=>{
  let visible=false;
  const {page,calls}=await submitDelayedChat(t,()=>visible ? {json:head("首条消息已同步")} :
    {status:404,json:{error:"找不到会话或附件"}},"checkQueue");
  await page.getByText("等待电脑同步").waitFor();
  assert.ok(!await page.evaluate(()=>JSON.stringify(history.state).includes("只发送一次")));
  await page.reload();
  await page.getByText("等待电脑同步").waitFor();
  await page.evaluate(()=>{const now=Date.now();Date.now=()=>now+61000;});
  await page.locator("#retry").waitFor();
  assert.equal(new URL(page.url()).hash,"#"+two);
  assert.match(await page.locator("#empty").innerText(),/无需重发/);
  await shot(page,"new-chat-retry");
  await page.locator("#text").fill("等待时写的草稿");
  assert.ok(await page.locator("#send").isDisabled());
  visible=true;
  await page.locator("#retry").tap();
  await page.getByText("首条消息已同步").waitFor();
  assert.equal(await page.locator("#text").inputValue(),"等待时写的草稿");
  assert.ok(await page.locator("#send").isEnabled());
  visible=false;
  await page.reload();
  await page.locator('#chat[data-screen="missing"]').waitFor();
  assert.equal(calls.filter(p=>p.startsWith("POST ")).length,1);
});

test("leaving a pending new chat discards its late 404",async t=>{
  let release;
  const delayed=new Promise(resolve=>{release=resolve;});
  const {page,calls}=await submitDelayedChat(t,()=>delayed);
  await page.waitForFunction(()=>document.querySelector("#refresh").disabled);
  const response=page.waitForResponse(r=>r.url().endsWith(two));
  await page.evaluate(id=>{location.hash=id;},one);
  await page.getByText("行程已更新。").waitFor();
  release({status:404,json:{error:"找不到会话或附件"}});
  await (await response).finished();
  assert.equal(new URL(page.url()).hash,"#"+one);
  assert.equal(await page.locator("#progress").innerText(),"本轮已完成");
  assert.equal(calls.filter(p=>p.startsWith("POST ")).length,1);
});

test("new independent chat works in an empty list, read-only cannot create",async t=>{
  for(const readOnly of [true,false]){
    const posts=[];
    const {page}=await mobile(t,{width:320,height:568,colorScheme:"dark",api(path,req){
      if(path==="/api/auth") return {json:{readOnly,csrf:"fixture"}};
      if(path==="/api/threads")return {json:{threads:[],next:null}};
      if(path.endsWith("/new")&&req.method()==="GET")return {json:{projects:[]}};
      if(path.endsWith("/new")){posts.push(req.postDataJSON());return {json:{status:"accepted",thread:two}};}
    }});
    await page.locator('#chat[data-screen="empty"]').waitFor();
    if (readOnly) {
      assert.ok(await page.locator("#welcomeNew").isHidden());
      await showSidebar(page);
      assert.ok(await page.locator("#newChat").isHidden());
      continue;
    }
    await page.locator("#welcomeNew").tap();
    assert.ok(await page.locator("#createSubmit").isDisabled());
    await page.locator("#createText").fill("开始新会话");
    await page.waitForFunction(()=>!document.querySelector("#createSubmit").disabled);
    assert.match(await page.locator("#createLocation").innerText(),/新建文件夹/);
    await shot(page,"new-chat-independent");
    await page.locator("#createSubmit").tap();
    await page.waitForURL("**/#"+two);
    assert.equal(posts[0].projectKey,"standalone");
    assert.equal(posts.length,1);
  }
});

for (const width of [320,390,1200]) test("empty composer interrupts only after confirmation and restores queue and guide for content at "+width,async t=>{
  const writes=[], data=head("我正在核对第二天的步行路线和沿途的休息点。");
  Object.assign(data,{canSteer:true,canInterrupt:true,steerSource:"shared",model:"GPT-5.4",effort:"high",
    queued:true,queueItems:[{id:"queued-1",text:"列出备选路线",editable:true}]});
  data.turns[0].status="inProgress";
  const {page}=await mobile(t,{thread:one,width,height:width===320?620:816,touch:width<960,
    colorScheme:width===320?"dark":"light",api(path,req){
      if(path.endsWith(one))return {json:data};
      if(req.method()==="POST"){
        writes.push([path,req.postDataJSON()]);
        Object.assign(data.turns[0],{status:"interrupted",ended:true});
        return {json:{status:"accepted"}};
      }
    }});
  const stop=page.getByRole("button",{name:"中断",exact:true});
  const send=page.locator("#send"), guide=page.locator("#steer"), field=page.locator("#text");
  await stop.waitFor();
  await checkTouchTargets(stop);
  assert.ok(await send.isHidden() && await guide.isHidden());
  const right=await stop.evaluate(b=>b.getBoundingClientRect().right);
  await shot(page,"stop-empty-"+width);
  await field.fill("  \n ");
  await field.press("Control+Enter");
  assert.ok(await stop.isVisible());
  await field.fill("先看看沿湖步道");
  assert.ok(await stop.isHidden());
  assert.equal(await send.innerText(),"排队");
  assert.equal(await guide.innerText(),"引导");
  assert.ok(await send.isEnabled() && await guide.isEnabled());
  assert.ok(Math.abs(await guide.evaluate(b=>b.getBoundingClientRect().right)-right)<1);
  await shot(page,"stop-draft-"+width);
  await field.fill("");
  await stop.waitFor();
  if(width===390){
    await page.locator("#chatFiles").setInputFiles({name:"路线.txt",mimeType:"text/plain",buffer:Buffer.from("步道")});
    await page.locator("#chatPicks .picked").waitFor();
    assert.ok(await stop.isHidden() && await send.isEnabled() && await guide.isEnabled());
    await page.locator("#chatPicks button").last().click();
    await stop.waitFor();
  }
  page.once("dialog",d=>d.dismiss());
  await stop.click();
  assert.deepEqual(writes,[]);
  assert.ok(await stop.isEnabled());
  page.once("dialog",async d=>{
    assert.match(d.message(),/排队的消息会保留/);
    await d.accept();
  });
  await stop.click();
  await stop.waitFor({state:"hidden"});
  assert.deepEqual(writes,[["/api/threads/"+one+"/interrupt",{turn:"turn-1"}]]);
  assert.ok(await send.isVisible() && await guide.isHidden());
  await page.locator("#queueToggle").click();
  assert.match(await page.locator("#queueRows").innerText(),/列出备选路线/);
  assert.doesNotMatch(await page.locator("#notice").textContent(),/正在核对本轮/);
});

test("independent replies explain how to stop and do not offer a remote interruption",async t=>{
  const data=head();
  data.turns[0].status="inProgress";
  const {page,calls}=await mobile(t,{thread:one,api:path=>path.endsWith(one)?{json:data}:undefined});
  const help=page.locator("#steerHelp");
  await help.waitFor();
  assert.equal(await help.innerText(),"如何中断");
  await help.tap();
  assert.match(await page.locator("#steerDialog").innerText(),/在电脑上的 Codex 中停止回复/);
  await help.tap();
  assert.ok(await page.locator("#stopReply").isHidden());
  await page.locator("#text").fill("稍后处理");
  assert.equal(await help.innerText(),"桌面引导");
  assert.ok(await page.locator("#send").isEnabled());
  assert.ok(!calls.some(s=>s.includes("/interrupt")));
});

test("interrupt requires confirmation and names only the current turn",async t=>{
  const data=head();data.turns[0].status="inProgress";data.canSteer=data.canInterrupt=true;
  const writes=[];
  const {page}=await mobile(t,{thread:one,api(path,req){
    if(path.endsWith(one))return {json:data};
    if(path.endsWith("/interrupt")){writes.push(req.postDataJSON());data.turns[0].status="interrupted";
      data.turns[0].ended=true;return {json:{status:"accepted"}};}
  }});
  await page.locator("#messages article").first().waitFor();
  await page.locator("#openDrawer").tap();
  await page.locator('#drawer [data-thread="'+two+'"]').dispatchEvent("contextmenu");
  assert.ok(await page.locator("#interrupt").isHidden());
  await page.locator("#menuClose").tap();
  await page.locator("#drawerClose").tap();
  await page.locator("#drawer").waitFor({state:"hidden"});
  await page.locator("#text").fill("先保留这条草稿");
  assert.ok(await page.locator("#stopReply").isHidden());
  await page.locator("#chatMenu").tap();
  page.once("dialog",d=>d.dismiss());
  await page.locator("#interrupt").tap();
  assert.equal(writes.length,0);
  page.once("dialog",d=>d.accept());
  await page.locator("#interrupt").tap();
  await page.locator("#interrupt").waitFor({state:"hidden"});
  assert.deepEqual(writes,[{turn:"turn-1"}]);
  assert.equal(await page.locator("#text").inputValue(),"先保留这条草稿");
});

test("thread links use the selected ID, omit URL secrets, and return to the same thread without desktop side effects",async t=>{
  const {page,calls}=await mobile(t,{last:one,width:350,height:700,init:()=>{
    Object.defineProperty(navigator,"clipboard",{value:{writeText:async v=>{window.copied=v;}}});
  }});
  await showSidebar(page);
  await page.evaluate(()=>history.replaceState(null,"","/?pair=secret"));
  const before=calls.length;
  await page.locator('[data-thread="'+two+'"]').dispatchEvent("contextmenu");
  assert.equal(await page.locator("#menuTitle").textContent(),rows[1].title);
  assert.ok(await page.locator("#findChat").isHidden());
  await page.locator("#copyDeepLink").tap();
  const desktop=await page.evaluate(()=>window.copied);
  assert.equal(desktop,"codex://threads/"+two);
  await page.locator("#copyWebLink").tap();
  assert.equal(await page.evaluate(()=>window.copied),origin+"/#"+two);
  await page.locator("#menuClose").tap();
  for(const invalid of ["codex://settings","codex://threads/"+two+"?text=oops","https://unknown.test/#"+two]){
    await page.locator("#search").fill(invalid);
    assert.equal(await page.locator(".thread").count(),0);
  }
  await page.locator("#search").fill(desktop);
  assert.equal(await page.locator(".thread").count(),1);
  assert.equal(calls.length,before);
  await page.locator("#search").press("Enter");
  await page.waitForURL(url=>url.hash==="#"+two);
  await page.locator("#chatMenu").tap();
  await shot(page,"thread-menu");
  await page.locator("#copyDeepLink").tap();
  assert.equal(await page.evaluate(()=>window.copied),desktop);
  await page.locator("#menuClose").tap();
  await showSidebar(page);
  await page.locator("#search").fill(origin+"/#"+one);
  await page.locator(".thread").tap();
  await page.locator("#chatMenu").tap();
  await page.locator("#copyDeepLink").tap();
  assert.equal(await page.evaluate(()=>window.copied),"codex://threads/"+one);
  assert.equal(calls.filter(c=>c.startsWith("POST ")).length,0);
});

test("clipboard denial offers selectable links and clears them when leaving the menu", async t=>{
  const {page}=await mobile(t,{width:320,height:520,thread:one,
    init:()=>Object.defineProperty(navigator,"clipboard",{value:{writeText:async()=>{throw Error("denied");}}})});
  await page.locator("#chatMenu").tap();
  const field=page.locator("#copyValue");
  for(const [button,want] of [["#copyDeepLink","codex://threads/"+one],["#copyWebLink",origin+"/#"+one]]){
    await page.locator(button).tap();
    await field.waitFor();
    assert.equal(await field.inputValue(),want);
    assert.ok(await field.evaluate(el=>el.readOnly && el.selectionStart===0 && el.selectionEnd===el.value.length));
    assert.ok(await page.locator("#threadMenu").evaluate(el=>el.scrollWidth<=el.clientWidth));
  }
  await page.locator("#menuClose").tap();
  assert.equal(await field.inputValue(),"");
});

test("find in chat includes plans, uses older pages only on request and preserves the current draft",async t=>{
  const {page,calls}=await mobile(t,{thread:one,width:360,height:720,colorScheme:"dark",
    init:()=>Object.defineProperty(navigator,"clipboard",{value:{writeText:async v=>{window.copied=v;}}}),
    api(path,req,url){
      if(!path.endsWith(one))return;
      if(url.search)return {json:{turns:[{id:"older",status:"completed",messages:[
        {role:"codex",files:[],id:"p",text:"第一天沿湖散步，第二天去美术馆。"}]}],next:null}};
      const data=head("## 路线已更新\n\n周六上午沿湖步行，下午在码头看日落。");
      data.turns[0].messages.splice(1,0,{role:"plan",id:"p",text:"核对沿湖路线，再安排午餐。",files:[]},
        {role:"activity",id:"a",text:"搜索 2 次 · 工具调用 3 次",files:[]});
      return {json:{...data,next:"older"}};
    }});
  await page.locator(".turn-activity").waitFor();
  assert.equal(await page.locator("article.plan strong").textContent(),"计划");
  await shot(page,"thread-activity");
  await page.locator("article.user .message").dispatchEvent("contextmenu");
  await page.locator("#replySheet").getByRole("button",{name:"复制消息",exact:true}).tap();
  assert.equal(await page.evaluate(()=>window.copied),head().turns[0].messages[0].text);
  await page.locator("#text").fill("周日下午呢");
  await page.locator("#chatMenu").tap();
  await page.locator("#findChat").tap();
  await page.locator("#findQuery").fill("沿湖");
  assert.equal(await page.locator(".find-hit").count(),3);
  assert.equal(calls.filter(c=>c.includes("cursor=")).length,0);
  await page.locator("#findOlder").tap();
  await page.locator(".find-hit").nth(3).waitFor();
  await shot(page,"thread-find");
  await page.locator(".find-hit").last().tap();
  assert.match(await page.locator("article.found").innerText(),/美术馆/);
  assert.equal(await page.locator("#text").inputValue(),"周日下午呢");
  assert.equal(calls.filter(c=>c.includes("cursor=")).length,1);
});

test("find jumps to the matching line in a multi-screen reply",async t=>{
  const {page}=await mobile(t,{thread:one,width:320,height:650,api(path){
    if(path.endsWith(one)) return {json:head("第一段。\n\n".repeat(60)+"山顶日出\n\n"+"第二段。\n\n".repeat(60))};
  }});
  await page.locator("#chatMenu").tap();
  await page.locator("#findChat").tap();
  await page.locator("#findQuery").fill("日出");
  await page.locator("#findQuery").press("Enter");
  await page.waitForFunction(()=>{
    const item=Array.from(document.querySelectorAll(".codex p")).find(p=>p.textContent==="山顶日出");
    const box=document.querySelector("#history").getBoundingClientRect(),y=item.getBoundingClientRect().top;
    return y>=box.top+box.height/4 && y<=box.bottom-item.offsetHeight;
  });
  const match = await page.getByText("山顶日出",{exact:true}).boundingBox();
  const box = await page.locator("#history").boundingBox();
  assert.ok(match.y>=box.y && match.y+match.height<=box.y+box.height);
});

test("rename in a project preserves the draft and requires review when desktop changes the title",async t=>{
  const index=projectIndex(), changes=[], item=index.threads[0];
  const {page,calls}=await mobile(t,{width:320,height:650,api(path,req){
    if(path==="/api/threads")return {json:index};
    if(path.endsWith("/rename")){
      const change=req.postDataJSON();
      changes.push(change);
      if(changes.length===1){
        item.title="电脑的新标题";
        return {status:409,json:{error:"会话名称已变化",currentTitle:item.title}};
      }
      if(changes.length===3)return "abort";
      item.title=change.title;
      return {json:{title:item.title}};
    }
    if(path.endsWith(one))return {json:{...head(),title:item.title}};
  }});
  const row=page.locator('[data-thread="'+one+'"]');
  await showSidebar(page,{projects:true});
  await page.locator('[data-project="trail"][aria-expanded=false]').tap();
  await row.waitFor();
  await shot(page,"thread-list");
  await row.dispatchEvent("contextmenu");
  await page.locator("#renameChat").tap();
  const input=page.locator("#renameInput"), save=page.locator("#renameSave");
  assert.equal(await input.inputValue(),rows[0].title);
  assert.ok(await save.isDisabled());
  await input.fill("   ");
  assert.ok(await save.isDisabled());
  await input.fill("测".repeat(101));
  assert.ok(await save.isDisabled());
  await input.fill("周末出行 🚄");
  await shot(page,"rename-dialog");
  await save.tap();
  await page.getByRole("button",{name:"确认覆盖"}).waitFor();
  assert.match(await page.locator("#renameNote").innerText(),/电脑的新标题/);
  assert.equal(await input.inputValue(),"周末出行 🚄");
  await save.evaluate(el=>{el.click();el.click();});
  await page.locator("#renameDialog").waitFor({state:"hidden"});
  assert.equal(changes.length,2);
  assert.deepEqual(changes[1],{previous:"电脑的新标题",title:"周末出行 🚄"});
  assert.equal(await row.locator(".thread-name").innerText(),"周末出行 🚄");
  await row.tap();
  await page.locator("#text").fill("待发送的草稿");
  await page.locator("#chatMenu").tap();
  await page.locator("#renameChat").tap();
  await input.fill("<新标题>");
  await save.tap();
  await page.getByText(/未确认保存结果/).waitFor();
  assert.equal(await input.inputValue(),"<新标题>");
  assert.equal(await page.locator("#title").textContent(),"周末出行 🚄");
  await save.tap();
  await page.locator("#renameDialog").waitFor({state:"hidden"});
  assert.equal(await page.locator("#title").innerText(),"<新标题>");
  assert.equal(await page.locator("#text").inputValue(),"待发送的草稿");
  await showSidebar(page);
  await row.waitFor();
  assert.equal(await row.locator(".thread-name").innerText(),"<新标题>");
  assert.equal(calls.filter(c=>c.endsWith("/send")).length,0);
});

test("read-only lists and conversations never offer rename",async t=>{
  const {page}=await mobile(t,{api(path){
    if(path==="/api/auth")return {json:{csrf:"fixture",readOnly:true}};
  }});
  await showSidebar(page);
  await page.locator(".thread").first().waitFor();
  await page.locator(".thread").first().dispatchEvent("contextmenu");
  assert.ok(await page.locator("#renameChat").isHidden());
  await page.locator("#menuClose").tap();
  await page.locator(".thread").first().tap();
  await page.locator("#messages").getByText("行程已更新。").waitFor();
  await page.locator("#chatMenu").tap();
  assert.ok(await page.locator("#renameChat").isHidden());
});

test("project sidebar matches desktop order, search, activity and return navigation",async t=>{
  const {page,calls}=await mobile(t,{last:one,width:390,height:844,api(path){
    if(path==="/api/threads") return {json:projectIndex()};
    if(path.endsWith(one)){
      const data=head();data.turns[0].status="inProgress";data.continuous=true;return {json:data};
    }
  }});
  await showSidebar(page,{projects:true});
  await page.locator(".folder-head").first().waitFor();
  assert.deepEqual(await page.locator(".folder-name").allTextContents(),["旅行计划","相册整理","漫游终端","设计规范"]);
  assert.equal(await page.locator(".folder-body:not([hidden]) .thread").count(),2);
  await shot(page,"projects");
  await page.locator('[data-thread="'+one+'"]').tap();
  await page.locator("#continuous").waitFor();
  await page.locator("#progress").filter({hasText:/^进行中$/}).waitFor();
  assert.equal(await page.locator("#chatProject").textContent(),"旅行计划");
  await showSidebar(page);
  await page.locator("#picker").waitFor();
  assert.equal(await page.locator("#drawer [aria-current=page]").getAttribute("data-thread"),one);
  await page.locator('[data-project="photo"]').tap();
  await page.locator("#search").fill("漫游终端");
  assert.equal(await page.locator(".thread").count(),1);
  assert.match(await page.locator(".thread-name").innerText(),/项目列表/);
  await page.locator("#search").fill("色彩");
  assert.equal(await page.locator(".thread mark").innerText(),"色彩");
  await page.locator("#clearSearch").tap();
  assert.equal(await page.locator('[data-project="photo"]').getAttribute("aria-expanded"),"true");
  await page.locator("#drawerRecent").tap();
  assert.equal(await page.locator(".thread").count(),6);
  assert.equal(await page.locator('[data-thread="'+one+'"] .project-tag').innerText(),"旅行计划");
  assert.equal(await page.locator("#threads .continuous").count(),1);
  await shot(page,"recent-projects");
  await page.locator("#drawerProjects").tap();
  await page.locator(".group-head").first().tap();
  assert.equal(await page.locator('[data-project="photo"]').isVisible(),false);
  assert.equal(calls.filter(s=>s==="GET /api/threads").length,1);
});

test("project folders stay distinct with identical labels, pagination and narrow dark screens",async t=>{
  const data=projectIndex();
  data.sidebar.projects[1].name="旅行计划";
  data.sidebar.projects[2].name="超长的项目名称".repeat(6);
  data.threads.push(...Array.from({length:14},(_,i)=>({...rows[0],id:one.slice(0,-2)+(10+i),title:"路线 "+i,project:"trail"})));
  data.next="older";
  const {page}=await mobile(t,{last:one,width:320,height:568,colorScheme:"dark",api(path,req,url){
    if(path==="/api/threads")return {json:url.search?{threads:[{id:one.slice(0,-2)+"95",title:"旧消息"}],next:null}:data};
  }});
  await showSidebar(page,{projects:true});
  await page.locator(".folder-head").first().waitFor();
  assert.equal(await page.locator(".folder-name").filter({hasText:"旅行计划"}).count(),2);
  await page.locator(".more-local").first().tap();
  assert.equal(await page.locator(".folder-body").first().locator(".thread").count(),15);
  await page.locator("#moreThreads").tap();
  await page.getByText("旧消息").waitFor();
  assert.equal(await page.locator(".folder-head").count(),4);
  await page.locator(".folder-head").first().tap();
  await page.locator("#scrollList").evaluate(box=>box.scrollTop=0);
  await shot(page,"project-dark");
  assert.equal(await page.locator("#scrollList").evaluate(box=>box.scrollWidth<=box.clientWidth+1),true);
});

test("available question cards allow choosing an editable answer before submission",async t=>{
  let answer;
  const {page}=await mobile(t,{thread:one,api(path,req){
    if(path==="/api/auth") return {json:{csrf:"demo",approval:true,approvalLogin:true,readOnly:false}};
    if(path.endsWith("/requests")) return {json:{requests:[{fingerprint:"test",choices:["answer"],
      method:"item/tool/requestUserInput",params:{questions:[{id:"route",question:"想怎么走？",
      options:[{label:"山路",description:"约一小时"},"湖边"]}]}}]}};
    if(path.endsWith("/decide")){ answer=req.postDataJSON(); return {json:{status:"accepted"}}; }
  }});
  await page.locator("#requests .reply-choice").first().tap();
  assert.equal(answer,undefined);
  assert.equal(await page.locator("#requests input").inputValue(),"山路");
  await page.locator("#requests input").fill("山路，慢走");
  await page.getByRole("button",{name:"提交回答"}).tap();
  await page.waitForFunction(()=>document.querySelector("#notice").textContent.includes("原桥已收到决定"));
  assert.equal(answer.fields.route,"山路，慢走");
});

test("ordinary questions, analytical bullet lists and examples never become reply choices",async t=>{
  const questions=["剩下的蜂还能变回饭吗？","如果能，饭会少一部分吗？","被收起来的蜂，会同时变回饭吗？","如果玩家把它带到了另一个世界呢？","如果这只蜂死了呢？"];
  const text=["**如果玩家在这些蜂飞回去之前，用一个容器收走了其中一只蜂，会怎么样？**","",
    ...questions.map(v=>"- "+v),"","我们目前的定义还无法完整回答这些问题。","",
    "有哪些风险？","1. 数据丢失","2. 网络中断","",
    "请选择一项：","- 这是问题吗？","- 还能怎么做？","",
    "页面上已经移除了这些选项：","- 允许联网","- 保存密码","",
    "这几个都不是可选项：","- 直接删库","- 修改生产数据","",
    "请勿选择以下选项：","- 方案一","- 方案二","",
    "他想怎么走？","- 沿河","- 过桥","",
    "请勿在正文中操作","- 这里展示示例","- 第二条示例"].join("\n");
  const {page,calls}=await mobile(t,{thread:one,width:360,height:740,api:p=>p.endsWith(one)?{json:head(text)}:undefined});
  const body=page.locator("article.codex .message").last();
  await body.locator("li").first().waitFor();
  assert.deepEqual(await body.locator("ul").first().locator("li").allTextContents(),questions);
  assert.equal(await body.locator(".reply-choice,.choice-hint").count(),0);
  await page.locator("#text").fill("保留草稿");
  for(const li of await body.locator("li").all()) await li.tap();
  assert.equal(await page.locator("#text").inputValue(),"保留草稿");
  assert.equal(calls.some(c=>c.includes("/send")),false);
  await page.locator("#text").blur();
  await page.locator("#history").evaluate(el=>el.scrollTop=0);
  await shot(page,"ordinary-questions");
});

test("mobile reply choices keep drafts, do not auto-send, and skip ordinary lists",async t=>{
  const {page,calls}=await mobile(t,{thread:one,width:360,height:720,api(path){
    if(path.endsWith(one))return {json:head("想怎么走？\n\n1. 山路\n2. 湖边\n\n行李清单\n- 雨伞\n- 外套\n\n请选择一项：\n- 徒步\n- 骑行")};
  }});
  const pick=page.getByRole("button",{name:"湖边"});
  await pick.waitFor();
  assert.deepEqual(await page.locator(".reply-choice").allTextContents(),["山路","湖边","徒步","骑行"]);
  await page.locator("#text").fill("明天");
  await shot(page,"choices");
  await pick.tap(); await pick.tap();
  assert.equal(await page.locator("#text").inputValue(),"明天\n湖边");
  assert.equal(await page.locator("#send").isEnabled(),true);
  assert.equal(calls.some(s=>s.includes("/send")),false);
});

test("dismiss one interruption across list and chat, restore it, and alert on the next turn",async t=>{
  const index = rows.map(row=>({...row,workState:"interrupted",interruptedTurn:"stop-1"}));
  const {page,calls}=await mobile(t,{last:one,width:360,height:720,api(path){
    if(path==="/api/auth")return {json:{updates:true,readOnly:false}};
    if(path==="/api/threads")return {json:{threads:index,next:null}};
    if(path.endsWith(one)) {
      const data=head("第一轮记录仍在。");
      Object.assign(data.turns[0],{id:index[0].interruptedTurn,status:"interrupted",ended:true});
      return {json:data};
    }
  }});
  await showSidebar(page,{filters:true});
  const stopped=page.locator('[data-filter="interrupted"]'), all=page.locator('[data-filter="all"]');
  const interrupted=page.locator('[data-thread="'+one+'"]'), toggle=page.locator("#ignoreInterruption");
  assert.equal(await stopped.innerText(),"已中断 2");
  const order=()=>page.locator(".thread").evaluateAll(els=>els.map(el=>el.dataset.thread));
  assert.deepEqual(await order(),[two,one]);
  await stopped.tap();
  await interrupted.dispatchEvent("contextmenu");
  await shot(page,"ignore-interruption");
  await toggle.tap();
  await page.locator("#filterThreads").tap();
  assert.equal(await stopped.innerText(),"已中断 1");
  assert.deepEqual(await order(),[two]);
  await all.tap();
  assert.deepEqual(await order(),[two,one]);
  await page.locator("#filterThreads").tap();
  assert.equal(await page.locator('[data-filter="completed"]').isHidden(),true);
  index[0].updatedAt++;
  index[0].title="已改名的会话";
  await page.reload();
  await showSidebar(page,{filters:true});
  assert.equal(await stopped.innerText(),"已中断 1");
  await page.locator("#filterThreads").tap();
  await page.locator('[data-thread="'+one+'"]').tap();
  await page.locator("#progress").getByText("空闲").waitFor();
  await page.getByText("第一轮记录仍在。").waitFor();
  await page.locator("#text").fill("保留草稿");
  await page.locator("#chatMenu").tap();
  assert.equal(await page.locator("#ignoreLabel").innerText(),"恢复中断提醒");
  await toggle.tap();
  assert.equal(await page.locator("#progress").innerText(),"本轮已中断");
  await page.locator("#chatMenu").tap();
  await toggle.tap();
  assert.equal(await page.locator("#text").inputValue(),"保留草稿");
  assert.equal(await page.locator("#progress").innerText(),"空闲");
  index[0].interruptedTurn="stop-2";
  await page.locator("#refresh").tap();
  await page.getByText("本轮已中断").waitFor();
  await showSidebar(page,{filters:true});
  await stopped.waitFor();
  assert.equal(await stopped.innerText(),"已中断 2");
  assert.equal(calls.some(s=>!s.startsWith("GET ")),false);
});

test("dismissing the last interruption returns to all and synchronizes with another tab",async t=>{
  const index=rows.map(row=>({...row,workState:"interrupted",interruptedTurn:"stop"}));
  index[1].attention="question";
  const {page}=await mobile(t,{last:one,api(path){
    if(path==="/api/auth")return {json:{updates:true,readOnly:false}};
    if(path==="/api/threads")return {json:{threads:index,next:null}};
    if(path.endsWith(one)){
      const data=head();
      Object.assign(data.turns[0],{id:"stop",status:"interrupted",ended:true});
      return {json:data};
    }
  }});
  await showSidebar(page,{filters:true});
  const stopped=page.locator('[data-filter="interrupted"]');
  await stopped.tap();
  await page.locator(".thread").dispatchEvent("contextmenu");
  await page.locator("#ignoreInterruption").tap();
  await page.locator("#filterThreads").tap();
  assert.ok(await stopped.isHidden());
  assert.equal(await page.locator('[data-filter="all"]').getAttribute("aria-pressed"),"true");
  assert.equal(await page.locator(".thread:visible").count(),2);
  assert.equal(await page.locator('[data-filter="attention"]').innerText(),"待处理 1");
  await page.locator("#filterThreads").tap();
  await page.locator('[data-thread="'+two+'"]').dispatchEvent("contextmenu");
  assert.ok(await page.locator("#ignoreInterruption").isHidden());
  await page.locator("#menuClose").tap();
  const chat=await page.context().newPage();
  chat.setDefaultTimeout(3000);
  await chat.goto(origin+"/#"+one);
  await chat.locator("#progress",{hasText:"空闲"}).waitFor();
  await chat.locator("#chatMenu").tap();
  await chat.locator("#ignoreInterruption").tap();
  await page.locator("#filterThreads").tap();
  await stopped.waitFor();
  assert.equal(await stopped.innerText(),"已中断 1");
});

test("an open interruption menu cannot dismiss a later turn or hide pending work",async t=>{
  const data=head();
  Object.assign(data.turns[0],{id:"old",status:"interrupted",ended:true});
  const {page}=await mobile(t,{thread:one,width:320,height:568,colorScheme:"dark",api(path){
    if(path.endsWith(one))return {json:data};
  }});
  await page.locator("#chatMenu").tap();
  await shot(page,"ignore-interruption-narrow");
  data.turns[0].id="new";
  data.title="新一轮";
  await page.evaluate(()=>window.dispatchEvent(new Event("online")));
  await page.locator("#title",{hasText:"新一轮"}).waitFor();
  await page.locator("#ignoreInterruption").tap();
  await page.getByText(/会话状态已变化/).waitFor();
  await page.locator("#menuClose").tap();
  assert.equal(await page.locator("#progress").innerText(),"本轮已中断");
  await page.locator("#chatMenu").tap();
  await page.locator("#ignoreInterruption").tap();
  data.queued=true;
  await page.locator("#refresh").tap();
  await page.locator("#progress",{hasText:"已排队"}).waitFor();
  await page.locator("#chatMenu").tap();
  assert.equal(await page.locator("#ignoreInterruption").isHidden(),true);
});

test("interruption preference falls back to this page if storage is blocked",async t=>{
  const data=head();
  Object.assign(data.turns[0],{status:"interrupted",ended:true});
  const {page}=await mobile(t,{thread:one,init:()=>{
    Storage.prototype.setItem=()=>{throw Error("blocked")};
  },api(path){
    if(path==="/api/auth")return {json:{updates:true,readOnly:true}};
    if(path.endsWith(one))return {json:data};
  }});
  await page.locator("#chatMenu").tap();
  await page.locator("#ignoreInterruption").tap();
  await page.getByText(/仅在当前页面有效/).waitFor();
  assert.equal(await page.locator("#progress").innerText(),"空闲");
  await page.reload();
  await page.getByText("本轮已中断").waitFor();
});

test("missing end times never claim a live desktop turn was interrupted",async t=>{
  let ended;
  const {page}=await mobile(t,{thread:one,width:320,height:568,api(path){
    if(!path.endsWith(one)) return;
    const data=head("核对进度");
    Object.assign(data.turns[0],{status:"interrupted",ended,activityAt:Date.now()-1000});
    return {json:data};
  }});
  await page.getByText("刚有更新").waitFor();
  await page.locator("#chatMenu").tap();
  assert.equal(await page.locator("#ignoreInterruption").isHidden(),true);
  await page.locator("#menuClose").tap();
  ended=true;
  await page.locator("#refresh").click();
  await page.getByText("本轮已中断").waitFor();
  ended=false;
  await page.locator("#refresh").click();
  await page.getByText("刚有更新").waitFor();
});

test("queued follow-ups do not mask an in-progress turn, and times are local",async t=>{
  let active=true;
  const {page,calls}=await mobile(t,{thread:one,width:320,height:568,api(path){
    if(!path.endsWith(one))return;
    const data=head("正在核对步道的开放时间。");
    data.queued=true;
    data.turns[0].status=active?"inProgress":"completed";
    data.turns[0].messages[0].at=1756300550;
    if(!active)data.turns[0].messages[1].at=1756300560000;
    return {json:data};
  }});
  await page.locator("#messages article").first().waitFor();
  assert.match(await page.locator("#progress").innerText(),/进行中/);
  assert.match(await page.locator("#queue").innerText(),/排队/);
  assert.equal(await page.locator("#awaken").isVisible(),false);
  assert.equal(await page.locator("#messages time").count(),1);
  await shot(page,"working");
  active=false;
  await page.locator("#refresh").click();
  await page.locator("#awaken").waitFor();
  assert.equal(await page.locator("#messages time").count(),2);
  assert.equal(await page.locator("#messages time").last().getAttribute("datetime"),new Date(1756300560000).toISOString());
  await page.locator("#awaken").tap();
  await page.locator("#switchCancel").tap();
  assert.ok(await page.locator("#desktopSwitch").isHidden());
  assert.ok(!calls.some(path=>path.endsWith("/open")));
  await shot(page,"queue");
});

test("home opens chat directly after login, restores a valid thread and never mounts a list page",async t=>{
  let login=false;
  const data=projectIndex();
  const newest=data.threads.find(row=>row.id===two);
  newest.title="周末环湖路线";
  newest.project="trail";
  newest.updatedAt=Math.floor(Date.now()/1000);
  data.threads[0].updatedAt=newest.updatedAt-300;
  for(const [i,row] of data.threads.entries()) if(i>=2)row.updatedAt=newest.updatedAt-i*86400;
  data.threads[4].attention="question";
  const {page,calls}=await mobile(t,{width:390,height:844,init:()=>{
    window.listFlashed=false;
    new MutationObserver(()=>{
      if(document.querySelector("main #picker, #appHeader")) window.listFlashed=true;
    }).observe(document,{subtree:true,childList:true});
  },api(path){
    if(path==="/api/auth" && !login) return {status:401,json:{}};
    if(path==="/api/login" || path==="/api/auth"){
      login=true;
      return {json:{csrf:"fixture",readOnly:false,updates:true,quota:true}};
    }
    if(path==="/api/threads")return {json:data};
    if(path==="/api/quota")return {json:quotaSample()};
    if(path.endsWith(two))return {json:{...head("沿湖这段放在上午，下午留给老街。\n\n### 周六 · 湖边慢行\n\n从北门进，沿湖走到白鹭桥，全程约 3 公里。桥边有长椅，适合停下来休息。\n\n### 周日 · 老街与渡口\n\n早上逛花市，午饭后从南岸码头坐船回来。"),title:newest.title}};
    if(path==="/api/logout")return {json:{}};
  }});
  await page.locator("#login").waitFor();
  const start=await page.evaluate(()=>history.length);
  await page.locator("#password").fill("fixture");
  await page.locator("#signIn").tap();
  await page.locator("#messages article").first().waitFor();
  assert.equal(page.url(),origin+"/#"+two);
  assert.equal(await page.evaluate(()=>localStorage.getItem("roamdeck.lastThread")),two);
  assert.ok(await page.evaluate(()=>!window.listFlashed && !!document.querySelector("#drawerPanel > #picker") &&
    document.querySelector("#drawer").inert && !document.querySelector("#drawer").open));
  assert.equal(await page.locator("#picker").isVisible(),false);
  assert.equal(await page.evaluate(()=>history.length),start);
  await checkTouchTargets(page.locator("#chat nav button:visible"));
  await shot(page,"home-chat");
  await showSidebar(page);
  await page.locator("#drawer [aria-current=page]").waitFor();
  await checkTouchTargets(page.locator("#drawerFoot button:visible,#drawer .section-title button:visible,#filterThreads"));
  assert.ok(await page.locator("#drawerPanel").evaluate(el=>el.scrollWidth<=el.clientWidth));
  await shot(page,"home-drawer");
  await page.locator('[data-thread="'+one+'"]').tap();
  await page.waitForFunction(id=>localStorage.getItem("roamdeck.lastThread")===id,one);
  assert.equal(await page.evaluate(()=>history.length),start);
  await page.goto(origin+"/");
  await page.waitForURL("**/#"+one);
  await page.locator("#messages article").first().waitFor();
  assert.equal(await page.evaluate(()=>window.listFlashed),false);
  await showSidebar(page);
  await page.locator("#logout").tap();
  await page.locator("#login").waitFor();
  assert.equal(await page.evaluate(()=>localStorage.getItem("roamdeck.lastThread")),null);
  assert.ok(!calls.some(p=>p.endsWith("/send")));
});

test("home with no threads, missing deep links and read-only entry stay inside chat",async t=>{
  for(const [id,readOnly] of [["",false],[one,false],["invalid",true]]){
    const {page,calls}=await mobile(t,{thread:id,width:390,height:844,api(path){
      if(path==="/api/auth")return {json:{readOnly,csrf:"fixture"}};
      if(path==="/api/threads")return {json:{threads:id ? [rows[1]] : [],next:null}};
      if(path.endsWith(one))return {status:404,json:{error:"找不到会话"}};
    }});
    await page.locator('#chat[data-screen="'+(id?"missing":"empty")+'"] #welcomeDrawer').waitFor();
    assert.ok(await page.locator("#chat").isVisible());
    assert.ok(await page.locator("#compose").isHidden());
    assert.equal(await page.locator("#welcomeNew").isVisible(),!readOnly);
    assert.ok(await page.locator("#picker").isHidden());
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    assert.ok(!calls.some(p=>p.endsWith(two)));
    await checkTouchTargets(page.locator("#chatWelcome button:visible"));
    if(!id) await shot(page,"home-empty");
    else if(!readOnly) await shot(page,"home-missing");
    await page.locator("#welcomeDrawer").tap();
    await page.locator("#drawer[open] #picker").waitFor();
    assert.equal(await page.locator("#readOnlyLabel").isVisible(),readOnly);
    if(id) {
      await page.locator('[data-thread="'+two+'"]').tap();
      await page.waitForURL("**/#"+two);
      await page.locator("#messages article").first().waitFor();
    }
  }
});

test("home ignores stale preferences, honors deep links and restores threads on older pages",async t=>{
  for(const [last,thread,more,expected] of [[one,"",false,two],[one,"",true,one],[two,one,false,one]]) {
    const {page,calls}=await mobile(t,{last,thread,api(path){
      if(path==="/api/threads")return {json:{threads:[rows[1]],next:more?"more":null}};
    }});
    await page.locator("#messages article").first().waitFor();
    assert.equal(page.url(),origin+"/#"+expected);
    assert.equal(await page.evaluate(()=>localStorage.getItem("roamdeck.lastThread")),expected);
    assert.equal(calls.filter(c=>c==="GET /api/threads").length,thread ? 0 : 1);
    assert.ok(calls.every(c=>!c.includes("cursor=")));
  }
});

test("document previews are lazy, keep drafts and never turn document text into chat actions",async t=>{
  const {page,calls}=await mobile(t,{thread:one,width:360,height:720,api(path,req,url){
    if(path.endsWith("/file")) {
      assert.equal(url.searchParams.get("preview"),"1");
      const sheet=Number(url.searchParams.get("sheet")),index=url.searchParams.get("index");
      if (index==="0") return {json:{kind:"markdown",pages:1,text:
        "# 周末出行清单\n上午沿湖散步，午后去旧城看展。出发前留意天气变化。\n\n## 行程安排\n| 时间 | 地点 |\n| --- | --- |\n| 09:30 | 北门码头 |\n| 12:00 | 湖边餐厅 |\n| 14:30 | 城市博物馆 |\n\n## 出门带什么？\n- 身份证和门票\n- 充电宝和雨伞"}};
      if (index==="1") return {json:{kind:"table",sheets:["行程","预算"],sheet,pages:1,
        rows:sheet===1 ? [["时间","地点"],["周六","湖边"]] : [["车票","午餐","住宿","合计"],["120","80","360","560"]]}};
      if (index==="2") return {json:{kind:"word",pages:1,blocks:[{heading:"旅行计划"},{text:"<img src=x>"},{rows:[["日期","内容"]]}]}};
      return {status:422,json:{error:"文档受保护，请下载原件查看。"}};
    }
    if(path.endsWith(one)) {
      const data=head("已经整理好出门需要的文件。"), msg=data.turns[0].messages[1];
      msg.files=["周末出行清单.md","行程与费用.xlsx","旅行计划.docx","项目资料.pdf"];
      msg.fileHints=["MD","XLSX","DOCX","PDF"].map(format=>({kind:"document",format}));
      return {json:data};
    }
  }});
  const files=page.locator("#messages a.file"),body=page.locator("#documentBody");
  await files.first().waitFor();
  await page.locator("#text").fill("保留我的草稿");
  assert.equal(calls.filter(s=>s.includes("/file?")).length,0);
  await files.first().tap();
  await body.locator("table").waitFor();
  assert.equal(await body.locator("button.reply-choice").count(),0);
  assert.ok(!(await page.locator("#documentDownload").getAttribute("href")).includes("preview"));
  await shot(page,"document");
  await page.keyboard.press("Escape");
  await page.setViewportSize({width:320,height:620});
  await files.nth(1).tap();
  await page.locator("#documentSheet").selectOption("2");
  await body.getByText("560").waitFor();
  assert.equal(await page.locator("#documentSheet").inputValue(),"2");
  assert.ok(await page.locator("#documentViewer").evaluate(e=>e.scrollWidth<=e.clientWidth));
  await page.locator("#documentClose").tap();
  await files.nth(2).tap();
  await body.getByText("旅行计划",{exact:true}).waitFor();
  assert.equal(await body.locator("img").count(),0);
  await page.locator("#documentClose").tap();
  await files.nth(3).tap();
  await page.locator("#documentRetry").waitFor();
  assert.match(await page.locator("#documentState").innerText(),/受保护/);
  assert.ok(await page.locator("#documentDownload").isVisible());
  await page.locator("#documentClose").tap();
  assert.equal(await page.locator("#text").inputValue(),"保留我的草稿");
  assert.equal(await body.innerText(),"");
});

test("linked document previews hide download and distinguish scope, missing file and network errors",async t=>{
  let response={json:{kind:"markdown",pages:1,text:"# 全局规则",previewOnly:true}};
  const {page}=await mobile(t,{thread:one,width:360,api(path){
    if(path.endsWith("/file"))return response;
    if(path.endsWith(one)) {
      const data=head("两份文档供你查阅。"),msg=data.turns[0].messages[1];
      msg.files=["全局 AGENTS.md","原项目草案.md"];
      msg.fileHints=msg.files.map(()=>({kind:"document",format:"MD"}));
      return {json:data};
    }
  }});
  const files=page.locator("#messages a.file");
  await files.first().tap();
  await page.locator("#documentBody h3").waitFor();
  assert.equal(await page.locator("#documentDownload").isVisible(),false);
  assert.match(await page.locator("#documentNote").innerText(),/仅供预览/);
  await page.locator("#documentClose").tap();
  for(const error of ["此文件不在可预览范围内，请在电脑上打开。","电脑上找不到原文件，可能已移动或删除。"]){
    response={status:404,json:{error}};
    await files.first().tap();
    await page.locator("#documentRetry").waitFor();
    assert.equal(await page.locator("#documentState").innerText(),error);
    assert.equal(await page.locator("#documentDownload").isVisible(),false);
    await page.locator("#documentClose").tap();
  }
  response="abort";
  await files.nth(1).tap();
  await page.locator("#documentRetry").waitFor();
  assert.match(await page.locator("#documentState").innerText(),/网络/);
  response={json:{kind:"markdown",pages:1,text:"# 草案"}};
  await page.locator("#documentRetry").tap();
  await page.locator("#documentBody h3").waitFor();
  assert.equal(await page.locator("#documentDownload").isVisible(),true);
  assert.equal(await page.locator("#documentNote").innerText(),"");
});

test("plain web and thread URLs are blue in replies without linkifying code, local addresses or punctuation",async t=>{
  const source=[
    "# 参考 https://example.org/a_(b)。",
    "网址见 **https://example.org/中文?q=ok#abc**，或 <https://example.org/t>。",
    "单独链接",
    "| 上一页 | 对话 |\n| --- | --- |\n| https://example.org/3 | 回到会话 |",
    "继续看 codex://threads/"+two+"这个会话。",
    "https://127.0.0.1:5000/abc http://localhost:8090/secret https://me:pw@example.org/a",
    "javascript:alert(1) file:///tmp/demo.html codex://threads/bad",
    "`https://example.org/code`\n\n```txt\nhttps://example.org/block\n```"
  ].join("\n\n");
  const {page,calls}=await mobile(t,{thread:one,width:360,api(path){
    if (path.endsWith(one)) {
      const data=head(source),msg=data.turns[0].messages[1];
      msg.files=["单独链接","回到会话"];
      msg.fileHints=[{kind:"link",host:"example.org"},{kind:"thread",id:two}];
      msg.fileSpans=msg.files.map((s,i)=>[source.indexOf(s),source.indexOf(s)+s.length,i]);
      return {json:data};
    }
    if (path.endsWith(two)) return {json:head("切换成功")};
  }});
  const body=page.locator("#messages .codex .message");
  await body.locator("h3 .reply-link").waitFor();
  assert.equal(await body.locator("a").count(),7);
  assert.equal(await body.locator("code a,pre a").count(),0);
  assert.equal(await body.locator("h3 a").getAttribute("href"),"https://example.org/a_(b)");
  assert.equal(await body.locator("strong a").textContent(),"https://example.org/中文?q=ok#abc");
  assert.equal(await body.locator("table a").count(),2);
  assert.equal(await body.locator("a[href^='#']").count(),2);
  assert.equal(await body.locator("a[href^='https:'][target='_blank'][rel~='noreferrer']").count(),4);
  assert.equal(await body.locator("a[data-kind=link]").count(),1);
  assert.ok(await body.locator("a").evaluateAll(links=>links.every(a=>{
    const color=getComputedStyle(a).color.match(/\d+/g).map(Number);
    return color[2]>color[0] && color[2]>color[1];
  })));
  assert.equal(calls.filter(c=>c.includes("/file?")).length,0);
  await body.getByText("回到会话",{exact:true}).tap();
  await page.getByText("切换成功",{exact:true}).waitFor();
  assert.ok(page.url().endsWith("#"+two));
  assert.equal(calls.filter(c=>c.endsWith("/open")).length,0);
});

test("consecutive Markdown photo paragraphs form a strip and a standalone HTML link has one launch card",async t=>{
  const {page,calls}=await mobile(t,{thread:one,width:390,height:800,api(path){
    if(path.endsWith(one)){
      const data=head("这次的照片\n\n湖边\n\n日落\n\n行程"),msg=data.turns[0].messages[1];
      msg.files=["湖边","日落","行程"];
      msg.fileHints=[{kind:"image"},{kind:"image"},{kind:"document",format:"HTML"}];
      msg.fileSpans=msg.files.map((name,i)=>[msg.text.indexOf(name),msg.text.indexOf(name)+name.length,i]);
      return {json:data};
    }
  }});
  await page.locator("#messages .message a.file").first().waitFor();
  assert.equal(await page.locator("#messages .media-grid").count(),1);
  assert.equal(await page.locator("#messages .media-grid a").count(),2);
  assert.equal(await page.locator("#messages a.file").count(),3);
  assert.equal(await page.locator("#messages .result-main").count(),1);
  assert.equal(calls.filter(r=>r.includes("/file?")).length,0);
});

test("photos stay together, files keep their own actions and swiping a tile just opens the drawer",async t=>{
  const {page,calls}=await mobile(t,{thread:one,width:360,height:740,direct:true,api(path,req,url){
    if(path.endsWith("/file"))return {path:join(home,"web/icon.png"),headers:{"Content-Type":"image/png"}};
    if(path.endsWith(one)){
      const data=head("选了三张照片，附上这次的清单。"), msg=data.turns[0].messages[1];
      msg.files=["山间.png","海边.jpg","林间.jpg","周末装备清单".repeat(9)+".pdf","原始素材.zip","网页"];
      msg.fileHints=[...Array(3).fill({kind:"image"}),{kind:"document",format:"PDF"},{kind:"file"},{kind:"link",host:"example.org"}];
      return {json:data};
    }
  }});
  const files=page.locator("#messages a.file");
  await files.first().waitFor();
  await page.evaluate(()=>document.fonts.ready);
  assert.equal(await files.count(),6);
  const rect=await files.evaluateAll(nodes=>nodes.map(el=>el.getBoundingClientRect().toJSON()));
  assert.ok(rect[0].width>75 && rect[0].height>=66 && rect[2].top===rect[0].top);
  assert.ok(rect[3].height>=52 && rect[3].height<100 && rect[4].top>=rect[3].bottom);
  assert.equal(await files.nth(3).getAttribute("title"),"周末装备清单".repeat(9)+".pdf");
  assert.match(await files.nth(5).innerText(),/example\.org/);
  await touchScroll(page,[rect[0].x+32,rect[0].y+35],[122,0]);
  await page.locator("#drawer").waitFor();
  await page.locator("#drawerClose").tap();
  assert.equal(await page.locator("#viewer").isVisible(),false);
  assert.equal(calls.filter(c=>c.includes("/file?")).length,0);
  assert.ok(await page.locator("#messages").evaluate(el=>el.scrollWidth<=el.clientWidth));
});

async function touchScroll(page,[x,y],[dx,dy]) {
  const client=await page.context().newCDPSession(page);
  try {
    for (const [type,p] of [["touchStart",0],["touchMove",.35],["touchMove",1],["touchEnd",null]]) {
      await client.send("Input.dispatchTouchEvent",{type,touchPoints:p==null?[]:[{x:x+p*dx,y:y+p*dy}]});
    }
  } finally { await client.detach(); }
}

test("completed replies group changes, read one diff at a time and require a fresh confirmation for undo",async t=>{
  const changes=["src/入口.py","notes.md","assets/index.css","src/地图.js","页面".repeat(38)+".html"]
    .map((name,i)=>({name,plus:5+i,minus:i,refs:[["edit1",i]]}));
  const posts=[];
  const {page,calls}=await mobile(t,{thread:one,width:320,height:688,api(path,req,url){
    if(path.endsWith("/undo")){
      posts.push(req.postDataJSON());
      if (posts.at(-1).ticket) return {json:{status:"accepted"}};
      return {json:{ticket:"f".repeat(32),files:changes.map((v,i)=>({name:v.name,action:i?"edit":"remove"}))}};
    }
    if(path.endsWith("/changes")){
      const index=Number(url.searchParams.get("index"));
      return {json:{...changes[index],kind:"update",diff:"@@ -1 +1 @@\n-旧内容\n+<button>新内容</button>"}};
    }
    if(path.endsWith(one)){
      const data=head("改好了。");data.turns[0].changes=changes;
      if(posts.some(p=>p.ticket))data.turns[0].undone=true;else data.turns[0].canUndo=true;
      return {json:data};
    }
  }});
  await page.locator("#text").fill("原有草稿");
  const edits=page.locator(".turn-edits");
  await edits.getByText("已编辑 5 个文件").waitFor();
  await checkTouchTargets(edits.locator(".edits-head button:visible"));
  assert.match(await edits.innerText(),/\+35\s*-10/);
  assert.equal(await edits.locator(".edit-row:visible").count(),3);
  await edits.getByText("再显示 2 个文件").tap();
  assert.equal(await edits.locator(".edit-row:visible").count(),5);
  assert.ok(await edits.evaluate(el=>el.clientWidth>=el.scrollWidth));
  assert.ok(!calls.some(c=>c.includes("/changes?")));
  await edits.locator(".edit-row").nth(1).tap();
  await page.locator("#changeBody .addition").waitFor();
  assert.match(await page.locator("#changeBody").innerText(),/新内容/);
  assert.equal(await page.locator("#changeBody button").count(),0);
  assert.equal(calls.filter(c=>c.includes("/changes?")).length,1);
  assert.match(calls.find(c=>c.includes("/changes?")),/index=1/);
  await page.locator("#changeNext").tap();
  await page.locator("#changeBody .addition").waitFor();
  assert.equal(await page.locator("#changeFile").inputValue(),"2");
  await page.keyboard.press("Escape");
  await edits.getByText("查看变更").tap();
  await page.locator("#changeBody .addition").waitFor();
  await page.locator("#changeClose").tap();
  await edits.getByText("撤销",{exact:true}).tap();
  assert.equal(await page.locator("#text").inputValue(),"原有草稿");
  await page.locator("#undoConfirm:enabled").waitFor();
  assert.deepEqual(posts,[{turn:"turn-1"}]);
  assert.equal(await page.locator("#undoFiles li").count(),5);
  assert.match(await page.locator("#undoFiles li").first().innerText(),/移除/);
  await page.locator("#undoCancel").tap();
  assert.equal(posts.length,1);
  await edits.getByText("撤销",{exact:true}).tap();
  await page.locator("#undoConfirm").tap();
  await edits.getByText("已撤销",{exact:true}).waitFor();
  assert.deepEqual(posts,[{turn:"turn-1"},{turn:"turn-1"},{turn:"turn-1",ticket:"f".repeat(32)}]);
  assert.equal(await page.locator("#text").inputValue(),"原有草稿");
  assert.ok(!calls.some(c=>c.endsWith("/send")));
});

test("audio and video open inline on tap, never download by default and stop on thread changes",async t=>{
  const wav=Buffer.alloc(44+48000);
  wav.write("RIFF"); wav.writeUInt32LE(wav.length-8,4); wav.write("WAVEfmt ",8);
  wav.writeUInt32LE(16,16); wav.writeUInt16LE(1,20); wav.writeUInt16LE(1,22);
  wav.writeUInt32LE(8000,24); wav.writeUInt32LE(16000,28); wav.writeUInt16LE(2,32);
  wav.writeUInt16LE(16,34); wav.write("data",36); wav.writeUInt32LE(wav.length-44,40);
  const {page,calls}=await mobile(t,{thread:one,width:320,height:680,api(path,req,url){
    if(path.endsWith("/file")){
      if(url.searchParams.get("index")==="1")return {status:415,json:{error:"不可播放"}};
      return {contentType:"audio/wav",body:wav};
    }
    if(path.endsWith(one)){
      const data=head("音频试听 · 视频片段"),msg=data.turns[0].messages[1];
      msg.files=["音频试听","视频片段"]; msg.fileSpans=[[0,4,0],[7,11,1]];
      msg.fileHints=[{kind:"audio",format:"WAV"},{kind:"video",format:"MP4"}];
      return {json:data};
    }
  }});
  const downloads=[];
  page.on("download",d=>downloads.push(d.suggestedFilename()));
  const audio=page.locator(".play-link[data-kind=audio]"),video=page.locator(".play-link[data-kind=video]");
  const files=()=>calls.filter(c=>c.includes("/file?"));
  await audio.waitFor();
  await page.locator("#text").fill("草稿保留");
  assert.deepEqual(files(),[]);
  await audio.tap();
  await page.waitForFunction(()=>document.querySelector(".media-player audio")?.currentTime>0);
  const player=await page.locator(".media-player audio").elementHandle();
  assert.ok(await player.evaluate(el=>el.controls && el.duration===3 && el.getBoundingClientRect().right<=innerWidth));
  await video.tap();
  assert.ok(await player.evaluate(el=>el.paused && !el.hasAttribute("src") && !el.isConnected));
  assert.equal(await page.locator(".media-player").count(),1);
  assert.ok(await page.locator(".media-player video").evaluate(el=>el.controls && el.playsInline));
  await page.locator(".media-player").getByRole("button",{name:"重试"}).waitFor();
  assert.ok(await page.locator("#messageJumps").isHidden());
  await page.locator(".media-player").getByRole("button",{name:"关闭播放器"}).tap();
  assert.equal(await page.locator(".media-player").count(),0);
  assert.equal(await page.locator("#text").inputValue(),"草稿保留");
  await audio.tap();
  const again=await page.locator(".media-player audio").elementHandle();
  await page.evaluate(id=>location.hash=id,two);
  await page.locator(".media-player").waitFor({state:"detached"});
  assert.ok(await again.evaluate(el=>el.paused && !el.hasAttribute("src")));
  assert.ok(files().length>=2 && files().every(url=>url.includes("&play=1")));
  assert.deepEqual(downloads,[]);
});

test("paired HTML chapter links use the preview title and open only the local chapter",async t=>{
  const {page,calls}=await mobile(t,{report:true,thread:one,api(path,req,url){
    if(path.endsWith("/file"))return {json:{kind:"html",pages:1,resources:[],children:["正文"],
      display:{html:'<div style="height:1400px"></div><details><summary>目录</summary>'+
        '<h2 id="part-2">第二章</h2></details><div style="height:1200px"></div>',assets:[],sources:[],prefix:"rd-aaa-"}}};
    if(path.endsWith(one)){
      const data=head("📚 **查看试算**　·　离线原件\n\n另见第一章。"),msg=data.turns[0].messages[1];
      msg.files=["查看试算","离线原件","第一章"];
      msg.fileSpans=[[4,8,0],[13,17,1],[21,24,2]];
      msg.fileHints=[{kind:"computer"},{kind:"document",format:"HTML",jump:"part-2",previewIndex:0},
        {kind:"document",format:"HTML",jump:"part-1"}];
      return {json:data};
    }
  }});
  const chapter=page.locator(".message strong .chapter-link");
  await chapter.waitFor();
  assert.equal(await chapter.getAttribute("title"),"查看试算");
  assert.equal(await page.locator(".computer-link").count(),0);
  assert.equal(await page.locator(".result-card").count(),1);
  assert.equal(await page.locator(".result-name").textContent(),"第一章");
  assert.doesNotMatch(await page.locator(".codex").innerText(),/离线原件|·|电脑临时链接/);
  assert.ok(!calls.some(c=>c.includes("/file?")));
  await chapter.tap();
  const target=page.frameLocator("#reportFrame").locator("#part-2");
  assert.equal(await target.evaluate(()=>location.hash),"#part-2");
  await page.locator("#reportStage:not([data-loading])").waitFor();
  const offset=await target.evaluate(el=>el.getBoundingClientRect().top);
  assert.ok(Math.abs(offset)<2,"chapter offset "+offset);
  const files=calls.filter(c=>c.includes("/file?"));
  assert.equal(files.length,1);
  assert.match(files[0],/[?&]index=1&/);
});

test("HTML chapter card, mode menu and reader reveal the linked section",async t=>{
  const {page}=await mobile(t,{report:true,thread:one,api(path,req,url){
    if(path.endsWith("/file"))return {json:{kind:"html",pages:1,resources:[],
      children:[{tag:"details",children:[{tag:"summary",children:["目录"]},{tag:"h2",anchor:"章-2",children:["第二章"]}]}],
      display:url.searchParams.has("layout") ? {html:'<details><summary>目录</summary><p id="章-2">第二章</p></details>',
        assets:[],sources:[],prefix:"rd-aaa-"} : null}};
    if(path.endsWith(one)){
      const data=head("详见章节。"),msg=data.turns[0].messages[1];
      msg.files=["章节"]; msg.fileSpans=[[2,4,0]]; msg.fileHints=[{kind:"document",format:"HTM",jump:"章-2"}];
      return {json:data};
    }
  }});
  const card=page.locator(".result-card");
  await card.locator(".result-main").tap();
  await page.frameLocator("#reportFrame").getByText("第二章").waitFor();
  await page.locator("#documentClose").tap();
  await card.getByRole("button",{name:"选择打开方式"}).tap();
  await page.locator("#replySheet").getByText("阅读",{exact:true}).tap();
  await page.locator("#documentBody").getByText("第二章").waitFor();
  assert.ok(await page.locator("#documentBody details").evaluate(el=>el.open));
});

test("final HTML launch card and reply actions support reading, local speech and quoting a selection",async t=>{
  const {page,calls}=await mobile(t,{thread:one,width:360,height:740,init:()=>{
    Object.defineProperty(window,"speechSynthesis",{value:{getVoices:()=>[{name:"中文",lang:"zh-CN",localService:true}],
      speak:msg=>window.sample=msg.text,cancel:()=>window.sample=""}});
    window.SpeechSynthesisUtterance=class{constructor(text){this.text=text;}};
  },api(path,req,url){
    if(path.endsWith("/file"))return {json:{kind:"html",children:["原文内容"],resources:[],pages:1}};
    if(path.endsWith(one)){
      const data=head("打开周末行程。"),msg=data.turns[0].messages[1];
      msg.files=["周末行程"]; msg.fileSpans=[[2,6,0]]; msg.fileHints=[{kind:"document",format:"HTML"}];
      return {json:data};
    }
  }});
  const card=page.locator(".result-card");
  await card.waitFor();
  await checkTouchTargets(card.locator("button.circle"));
  assert.ok(!calls.some(c=>c.includes("/file?")));
  assert.equal(await page.locator(".message a.file").count(),1);
  await card.getByRole("button",{name:"选择打开方式"}).tap();
  await page.locator("#replySheet").getByText("阅读",{exact:true}).tap();
  await page.locator("#documentBody").getByText("原文内容").waitFor();
  await page.locator("#documentClose").tap();
  const tools=page.locator(".codex .msg-tools");
  await tools.getByRole("button",{name:"朗读回复"}).tap();
  assert.equal(await page.evaluate(()=>window.sample),"打开周末行程。");
  await tools.getByRole("button",{name:"停止朗读"}).tap();
  assert.equal(await page.evaluate(()=>window.sample),"");
  await tools.getByRole("button",{name:"更多回复操作"}).tap();
  await page.locator("#replySheet").getByText("选择复制").tap();
  await page.locator("#replyExcerpt").evaluate(el=>el.setSelectionRange(2,6));
  await page.locator("#quoteSelection").tap();
  assert.match(await page.locator("#text").inputValue(),/^> 周末行程/);
  assert.equal(await tools.getByRole("button",{name:"反馈这条回复"}).count(),0);
  await tools.getByRole("button",{name:"更多回复操作"}).tap();
  await page.locator("#replySheet").getByRole("button",{name:"反馈这条回复"}).tap();
  await page.locator("#replySheet").getByText("没有解决问题").tap();
  assert.match(await page.locator("#text").inputValue(),/没有解决问题/);
  assert.ok(!calls.some(c=>c.startsWith("POST ")));
});

test("compact HTML displays its layout on cellular without fetching the original or hidden slides",async t=>{
  const layout={css:'h1{color:rgb(26, 32, 171)}',nodes:[
    ["h1",{},["行程"]],["img",{alt:"湖边",ref:0,width:"120"},[]],
    ["img",{alt:"傍晚",ref:1,width:"120"},[]],["section",{hidden:""},[["img",{alt:"未打开的图片",ref:2},[]]]]
  ]};
  const {page,calls}=await mobile(t,{report:true,thread:one,width:360,height:740,api(path,req,url){
    if(path.endsWith("/file")){
      if(url.searchParams.has("preview"))return {json:{kind:"html",layout,pages:1,children:["阅读正文"],
        resources:[0,1,2].map(i=>({kind:"image",key:"abc."+i}))}};
      return {path:join(home,"web/icon.png"),headers:{"Content-Type":"image/png"}};
    }
    if(path.endsWith(one)){
      const data=head("试试这份地图。"),msg=data.turns[0].messages[1];
      msg.files=["行程.html"];msg.fileHints=[{kind:"document",format:"HTML"}];return {json:data};
    }
  }});
  const files=()=>calls.filter(c=>c.includes("/file?"));
  await page.locator("#messages .result-main").tap();
  const frame=page.frameLocator("#reportFrame");
  await frame.locator("h1").waitFor();
  assert.equal(await frame.locator("h1").evaluate(el=>getComputedStyle(el).color),"rgb(26, 32, 171)");
  assert.equal(files().length,1);
  await frame.locator("img").first().tap();
  await page.locator("#previewImage").waitFor();
  assert.equal(await page.locator("#pictureCount").innerText(),"1 / 2");
  assert.equal(files().length,2);
  await page.locator("#closeViewer").tap();
  await page.locator("#reportPictures").tap();
  await frame.locator("img[src]").nth(1).waitFor();
  assert.equal(files().length,3);
  assert.ok(files().slice(1).every(url=>url.includes("image=1") && !url.includes("abc.2")));
  await page.locator("#documentClose").tap();
});

function floatingReport(t,options={}) {
  const {delay,...viewport}=options;
  const html='<style>body{margin:12px}#intro{height:1300px}input:not(:checked)+article{display:none}</style>'+
    '<input type="radio" name="tab" id="day" checked><article>路线</article>'+
    '<input type="radio" name="tab" id="cost"><article>预算</article>'+
    '<details><summary>查看明细</summary><p>船票 35 元</p></details><div id="intro">步行路线</div><b>终点</b>';
  const display={html,assets:[],sources:[],prefix:"rd-0123456789abcdef-"};
  return mobile(t,{report:true,thread:one,width:390,height:780,...viewport,async api(path,req,url){
    if(path.endsWith("/file")){
      if(delay) await delay;
      if(url.searchParams.get("index")==="1") return {json:{kind:"text",text:"说明文件",pages:1}};
      return {json:{kind:"html",display,pages:1,resources:[],children:[{tag:"p",children:["路线详情"]},
        ...Array.from({length:50},(_,i)=>({tag:"p",children:["第 "+(i+1)+" 站"]}))]}};
    }
    if(path.endsWith(one)){
      const data=head("点开行程报告，查看明细。"),msg=data.turns[0].messages[1];
      msg.files=["周末旅行安排 · 湖边行程和费用明细.html","说明.txt"];
      msg.fileHints=[{kind:"document",format:"HTML"},{kind:"document",format:"TXT"}];
      return {json:data};
    }
  }});
}

test("desktop docks the existing list, annotation editor, map and live HTML without hiding the conversation",async t=>{
  const {page,calls}=await floatingReport(t,{width:1440,height:900,touch:false,direct:true});
  const loc=id=>page.locator("#"+id), drawer=loc("drawer"),text=loc("text"),note=loc("noteText");
  const visible=async id=>assert.ok(await loc(id).isVisible(),id+" should be visible");
  const desktopState=async (side,rail)=>{
    await page.waitForFunction(([side,rail])=>document.body.dataset.side===side && document.body.hasAttribute("data-rail")===rail,[side,rail]);
    const geometry=await page.evaluate(()=>{
      const rect=id=>document.getElementById(id).getBoundingClientRect();
      const side=({notes:"noteEditor",map:"findDialog",report:"documentViewer"})[document.body.dataset.side];
      return {left:document.body.hasAttribute("data-rail") ? rect("drawerPanel").right : 0,
        right:side ? rect(side).left : innerWidth,
        chat:[rect("history").left,rect("history").right],dock:rect("compose").width,
        overflow:document.documentElement.scrollWidth-innerWidth,blocked:document.querySelector("dialog:modal")!==null,
        inert:document.getElementById("history").inert};
    });
    assert.ok(geometry.left<=geometry.chat[0]+1 && geometry.right>=geometry.chat[1]-1,JSON.stringify(geometry));
    assert.ok(geometry.overflow<=1 && geometry.dock<=761 && geometry.dock>470,JSON.stringify(geometry));
    assert.ok(!geometry.blocked && !geometry.inert);
    await visible("history");await visible("text");
  };
  await page.locator("#threads .thread").first().waitFor();
  await desktopState("",true);
  assert.ok(!await drawer.evaluate(el=>el.matches(":modal")));
  await text.fill("请把船票和交通费分开。");
  await shot(page,"pc-home");
  await loc("desktopNote").click();
  await desktopState("notes",true);
  await page.locator(".message [data-note-part]").first().click();
  await note.fill("请列一下每站的时间。");
  await shot(page,"pc-notes");
  await loc("desktopReport").click();
  await page.locator('#reportLayout[aria-busy="false"]').waitFor();
  await desktopState("report",true);
  const frame=page.frameLocator("#reportFrame");
  await frame.locator("#cost").check();
  await frame.locator("summary").click();
  await text.fill("请把船票和交通费分开。另列住宿费。");
  await shot(page,"pc-report");
  assert.equal(await loc("notePicks").locator("button span").innerText(),"请列一下每站的时间。");
  await loc("openIndex").click();
  await desktopState("map",true);
  await text.click();
  await desktopState("map",true);
  await shot(page,"pc-map");
  await page.setViewportSize({width:1024,height:768});
  await desktopState("map",false);
  await shot(page,"pc-map-narrow");
  await loc("findClose").click();
  await desktopState("",true);
  assert.notEqual(await page.evaluate(()=>document.activeElement.id),"text");
  await loc("desktopReport").click();
  await desktopState("report",false);
  assert.ok(await frame.locator("#cost").isChecked());
  assert.ok(await frame.getByText("船票 35 元",{exact:true}).isVisible());
  assert.equal(calls.filter(c=>c.includes("/file?")&&c.includes("preview=1")).length,1);
  await page.keyboard.press("Escape");
  await desktopState("",true);
  await loc("drawerClose").click();await desktopState("",false);
  await loc("notePicks").locator("button").click();
  await desktopState("notes",false);
  assert.equal(await note.inputValue(),"请列一下每站的时间。");
  await page.setViewportSize({width:1380,height:860});
  await desktopState("notes",false);
  await loc("openDrawer").click();
  await desktopState("notes",true);
  await page.setViewportSize({width:390,height:800});
  await page.locator("body:not([data-workspace])").waitFor();
  await visible("noteText");assert.ok(await drawer.isHidden());
  assert.equal(await text.inputValue(),"请把船票和交通费分开。另列住宿费。");
  await page.setViewportSize({width:1180,height:800});
  await desktopState("notes",true);
  await loc("noteHide").click();await desktopState("",true);
  await loc("search").fill("整理");
  await page.locator("#threads [data-thread='"+two+"']").click();
  await page.waitForFunction(id=>location.hash==="#"+id,two);
  assert.ok(await note.isHidden());assert.equal(await text.inputValue(),"");
  await desktopState("",true);
  await loc("search").fill("");
  await page.locator("#threads [data-thread='"+one+"']").click();
  await loc("notePicks").locator("button").waitFor();
  assert.equal(await text.inputValue(),"请把船票和交通费分开。另列住宿费。");
  assert.ok(!calls.some(s=>s.startsWith("POST ")));
});

test("desktop mouse drag, list actions and resizing preserve each draft without stealing focus",async t=>{
  const data=head("去湖边要 40 分钟。吃过饭，再去书店。");
  data.model="gpt-6.3-astra";data.effort="persistent";
  const {page,calls}=await mobile(t,{thread:one,width:1280,height:820,touch:false,colorScheme:"dark",direct:true,api:path=>{
    if (path.endsWith(one))return {json:data};
    if (path==="/api/auth")return {json:{csrf:"fixture",updates:true,readOnly:false}};
    if (path==="/api/threads")return {json:{threads:rows,next:null,desktopMode:"shared"}};
  }});
  const loc=id=>page.locator("#"+id);
  await page.locator("#threads .thread").first().waitFor();
  await loc("text").fill("正文草稿");
  const paragraph=page.locator("article.codex .message p").first();
  const {x,y,right}=await paragraph.evaluate(el=>{
    const node=el.firstChild,range=document.createRange(),start=node.data.indexOf("40");
    range.setStart(node,start);range.setEnd(node,start+5);
    const rect=range.getBoundingClientRect();
    return {x:rect.x+.8,y:rect.top+rect.height/2,right:rect.right-.8};
  });
  await page.mouse.move(x,y);await page.mouse.down();await page.mouse.move(right,y,{steps:12});await page.mouse.up();
  await loc("noteSelection").waitFor();
  assert.equal(await page.evaluate(()=>getSelection().toString()),"40 分钟");
  assert.ok(await loc("noteEditor").isHidden() && await loc("send").isEnabled());
  await loc("noteSelection").click();
  assert.equal(await loc("noteSource").textContent(),"40 分钟");
  assert.equal(await page.evaluate(()=>[...CSS.highlights.get("note-range")][0].toString()),"40 分钟");
  await loc("noteText").fill("缩到 25 分钟吧。");
  await loc("text").click();
  assert.equal(await loc("noteText").inputValue(),"缩到 25 分钟吧。");
  await shot(page,"desktop-exact");
  await loc("openIndex").click();
  await loc("findDialog").waitFor();
  assert.ok(!await page.evaluate(()=>CSS.highlights.has("note-range")));
  await page.locator("#findResults button").first().click();
  assert.ok(await loc("findDialog").isVisible());
  await page.keyboard.press("Escape");
  assert.ok(await loc("findDialog").isHidden());
  await loc("drawerManage").click();
  await page.locator("#drawerActions #sortMenu").waitFor();
  await page.keyboard.press("Escape");
  await loc("watchSettings").click();
  await loc("watchDialog").waitFor();
  assert.ok(await loc("drawer").isHidden());
  await loc("watchClose").click();
  await page.locator("#drawer[data-state=docked]").waitFor();
  await loc("openIndex").click();
  await page.setViewportSize({width:390,height:780});
  await page.locator("body:not([data-workspace])").waitFor();
  assert.ok(await loc("history").evaluate(el=>el.inert));
  await loc("findClose").click();
  assert.ok(!await loc("history").evaluate(el=>el.inert));
  await loc("openDrawer").click();
  await page.locator("#drawer[data-state=open]").waitFor();
  await page.setViewportSize({width:960,height:720});
  await page.locator("#drawer[data-state=docked]").waitFor();
  assert.ok(!await loc("drawer").evaluate(el=>el.matches(":modal")));
  await loc("desktopNote").click();
  await loc("noteText").waitFor();
  assert.equal(await loc("noteText").inputValue(),"缩到 25 分钟吧。");
  assert.equal(await loc("text").inputValue(),"正文草稿");
  assert.ok(await loc("drawer").isHidden());
  await loc("openDrawer").click();
  assert.ok(await loc("drawer").isVisible() && await loc("noteEditor").isHidden());
  assert.ok(!calls.some(s=>s.startsWith("POST ")));
});

test("HTML floating report keeps the live frame, scroll and tabs while writing and restoring from the card",async t=>{
  const {page,calls}=await floatingReport(t);
  const card=page.locator("#messages .result-main"),viewer=page.locator("#documentViewer");
  const shrink=page.locator("#reportMinimize"),dock=page.locator("#reportRestore"),draft=page.locator("#text");
  const previews=()=>calls.filter(c=>c.includes("/file?")&&c.includes("preview=1"));
  const aboveDraft=el=>el.getBoundingClientRect().bottom<=document.getElementById("text").getBoundingClientRect().top;
  await card.tap();
  await page.locator('#reportLayout[aria-busy="false"]').waitFor();
  assert.ok(await shrink.isVisible());
  const frame=page.frameLocator("#reportFrame");
  await frame.locator("#cost").check();
  await frame.locator("summary").tap();
  const top=await frame.locator("body").evaluate(()=>{scrollTo(0,422);return scrollY});
  assert.ok(top>300);
  const original=await page.locator("#reportFrame").elementHandle();
  await checkTouchTargets(viewer.locator(".doc-head button:visible"));
  assert.ok(!await viewer.evaluate(el=>el.matches(":modal")));
  assert.ok(await viewer.evaluate(aboveDraft));
  await shrink.tap();
  await dock.waitFor();
  assert.ok(await viewer.isHidden());
  assert.ok(!await draft.evaluate(el=>el===document.activeElement));
  await draft.fill("保留我的草稿，核对船票价格");
  await page.setViewportSize({width:390,height:384});
  await page.locator("body.short").waitFor();
  await checkTouchTargets(dock);
  assert.ok(await dock.evaluate(aboveDraft));
  await dock.tap();
  await page.setViewportSize({width:390,height:780});
  await page.locator("body:not(.short)").waitFor();
  await viewer.waitFor();
  assert.equal(await draft.inputValue(),"保留我的草稿，核对船票价格");
  assert.ok(!await draft.evaluate(el=>el===document.activeElement));
  assert.ok(await original.evaluate(el=>el===document.getElementById("reportFrame")));
  assert.equal(await frame.locator("body").evaluate(()=>scrollY),top);
  assert.ok(await frame.locator("#cost").isChecked());
  assert.ok(await frame.locator("details").evaluate(el=>el.open));
  await shrink.tap();
  await card.tap();
  await viewer.waitFor();
  assert.ok(await dock.isHidden());
  assert.equal(await frame.locator("body").evaluate(()=>scrollY),top);
  assert.equal(previews().length,1);
  await page.locator("#documentClose").tap();
  assert.equal(await page.locator("#reportFrame").count(),0);
  assert.ok(await dock.isHidden());
  assert.ok(!calls.some(c=>c.startsWith("POST ")));
});

test("HTML floating report restores full screen and reading position, back minimizes and close releases",async t=>{
  const {page,calls}=await floatingReport(t,{width:320,height:642,colorScheme:"dark"});
  const viewer=page.locator("#documentViewer"), dock=page.locator("#reportRestore"), reader=page.locator("#documentScroll");
  await page.locator("#messages .result-main").tap();
  await page.locator('#reportLayout[aria-busy="false"]').waitFor();
  await page.locator("#reportExpand").tap();
  assert.ok(await viewer.evaluate(el=>el.matches(":modal")));
  await page.locator("#reportRead").tap();
  await page.locator("#documentBody p").last().waitFor();
  const top=await reader.evaluate(el=>el.scrollTop=415);
  await page.locator("#reportMinimize").tap();
  await dock.waitFor();
  await page.locator("#text").fill("先写到一半");
  await dock.tap();
  await reader.waitFor();
  assert.ok(await viewer.evaluate(el=>el.matches(":modal")));
  assert.equal(await reader.evaluate(el=>el.scrollTop),top);
  await page.locator("#reportExpand").tap();
  assert.ok(!await viewer.evaluate(el=>el.matches(":modal")));
  assert.equal(await reader.evaluate(el=>el.scrollTop),top);
  await page.keyboard.press("Escape");
  await dock.waitFor();
  assert.ok(await viewer.isHidden());
  await dock.tap();
  assert.equal(await reader.evaluate(el=>el.scrollTop),top);
  await page.locator("#documentClose").tap();
  await viewer.waitFor({state:"hidden"});
  assert.ok(await dock.isHidden());
  assert.equal(await page.locator("#reportFrame").count(),0);
  assert.equal(await page.locator("#text").inputValue(),"先写到一半");
  assert.equal(calls.filter(c=>c.includes("/file?")).length,1);
  await page.locator("#messages a[data-kind=document]:not(.result-main)").tap();
  await page.locator("#documentBody").getByText("说明文件").waitFor();
  assert.ok(await page.locator("#reportMinimize").isHidden());
  assert.ok(await page.locator("#reportExpand").isHidden());
  assert.ok(await viewer.evaluate(el=>el.matches(":modal")));
});

test("HTML floating report can finish loading while minimized and stays local to one conversation",async t=>{
  let done;
  const delay=new Promise(resolve=>done=resolve);
  const {page,calls}=await floatingReport(t,{delay});
  const dock=page.locator("#reportRestore"), viewer=page.locator("#documentViewer");
  await page.locator("#messages .result-main").tap();
  await page.locator("#reportMinimize").tap();
  await dock.waitFor();
  done();
  await page.locator('#reportLayout[aria-busy="false"][aria-pressed="true"]').waitFor({state:"attached"});
  assert.ok(await viewer.isHidden());
  await dock.tap();
  await page.frameLocator("#reportFrame").getByText("路线",{exact:true}).waitFor();
  await page.locator("#openIndex").tap();
  await page.locator("#findDialog").waitFor();
  assert.ok(await viewer.isHidden());
  assert.ok(await dock.isHidden());
  await page.locator("#findClose").tap();
  await dock.waitFor();
  await page.evaluate(id=>location.hash=id,two);
  await page.locator("#reportFrame").waitFor({state:"detached"});
  assert.ok(await viewer.isHidden());
  assert.ok(await dock.isHidden());
  assert.equal(await page.locator("#documentName").textContent(),"");
  assert.equal(calls.filter(c=>c.includes("/file?")).length,1);
});

test("HTML floating report leaves narrow-screen shortcuts tappable and survives sending in the same chat",async t=>{
  const {page,calls}=await floatingReport(t,{width:320,height:640});
  const dock=page.locator("#reportRestore");
  await page.locator("#messages .result-main").tap();
  const frame=page.frameLocator("#reportFrame");
  await frame.locator("#cost").check();
  await page.locator("#reportMinimize").tap();
  await dock.waitFor();
  await page.locator("#text").fill("麻烦核算往返船票。");
  await page.setViewportSize({width:320,height:340});
  await page.locator("#replyStart").waitFor();
  const disjoint=async selector=>page.evaluate(s=>{
    const a=document.querySelector("#reportRestore").getBoundingClientRect(), b=document.querySelector(s).getBoundingClientRect();
    return a.right<=b.left || a.left>=b.right || a.bottom<=b.top || a.top>=b.bottom;
  },selector);
  assert.ok(await disjoint("#replyStart"));
  assert.ok(await disjoint("#text"));
  await page.setViewportSize({width:320,height:640});
  await page.locator("#replyStart").waitFor({state:"hidden"});
  assert.ok(await disjoint("#messages .msg-tools .copy"));
  await page.locator("#send").tap();
  await page.getByText("已交给原会话。",{exact:true}).waitFor();
  await dock.tap();
  await frame.getByText("预算",{exact:true}).waitFor();
  assert.ok(await frame.locator("#cost").isChecked());
  assert.equal(calls.filter(c=>c.includes("/file?")).length,1);
  assert.equal(calls.filter(c=>c.endsWith("/send")).length,1);
});

test("isolated HTML opens directly with working tabs, scoped styles and no raw attachment fallback",async t=>{
  const html='<style>body{margin:0} .lead{background:#cceedd} input:not(:checked)+section{display:none}'+
    'div {background-image:url(/forbidden)} @media(max-width:420px){h1{font-size:23px}}</style>'+
    '<div class="lead"><h1>旅行安排</h1><a href="#map">到地图</a></div>'+
    '<label for="first">行程</label> <label for="last">费用</label>'+
    '<input type="radio" name="day" id="first" checked><section>沿湖步行</section>'+
    '<input type="radio" name="day" id="last"><section>门票 35 元</section>'+
    '<svg viewBox="0 0 100 10"><rect width="70" height="8" fill="#3377cc"/></svg>'+
    '<img width="80" data-rd-asset="0" alt="地图">'+
    '<details><summary>提醒</summary>防晒</details><p style="height:980px">详情</p><b id="map">集合地点</b>'+
    '<script>document.body.dataset.ran="true";try{parent.fault=3}catch(e){}</script><img src="/forbidden">';
  const display={html,assets:[{key:"0123456789abcdef.0",size:50000,lazy:true,mime:"image/png"}],sources:[],prefix:"rd-0123456789abcdef-"};
  const {page,calls}=await mobile(t,{report:true,thread:one,width:360,height:740,api(path,req,url){
    if(path.endsWith("/file")){
      if(url.searchParams.has("asset"))return {contentType:"application/octet-stream",body:readFileSync(join(home,"web/icon.png"))};
      if(url.searchParams.get("layout")==="1")return {json:{kind:"html",display,interactive:true,resources:[],children:[{tag:"h1",children:["旅行安排"]}],pages:1}};
      return {status:403,json:{}};
    }
    if(path.endsWith(one)){
      const data=head("安排好了。"),msg=data.turns[0].messages[1];
      msg.files=["旅行安排.html"]; msg.fileHints=[{kind:"document",format:"HTML"}];
      return {json:data};
    }
  }});
  const reached=[], violations=[];
  // Chromium may emit "request" before the CSP decision. The route is reached
  // only when a request is actually dispatched to the network.
  await page.route("**/forbidden",route=>{reached.push(route.request().url());return route.abort();});
  page.on("console",msg=>{if (msg.text().includes("forbidden") && /Content Security Policy/i.test(msg.text())) violations.push(true);});
  await page.locator("#messages a.file").tap();
  await page.locator('#reportLayout[aria-pressed="true"][aria-busy="false"]').waitFor();
  assert.ok(await page.locator("#documentScroll").isHidden());
  assert.equal(await page.locator("#reportFrame").getAttribute("sandbox"),"allow-scripts");
  assert.equal(calls.filter(c=>c.includes("/file?")).length,1);
  await checkTouchTargets(page.locator("#reportModes button:visible"));
  assert.ok(calls.filter(c=>c.includes("/file?")).every(c=>c.includes("preview=1")));
  const frame=page.frameLocator("#reportFrame");
  await frame.getByText("旅行安排").waitFor();
  assert.equal(await frame.locator("h1").evaluate(el=>getComputedStyle(el).fontSize),"23px");
  assert.equal(await frame.locator(".lead").evaluate(el=>getComputedStyle(el).backgroundColor),"rgb(204, 238, 221)");
  assert.equal(await frame.locator("svg rect").count(),1);
  assert.equal(await frame.locator("body").getAttribute("data-ran"),"true");
  assert.equal(await frame.locator("body").evaluate(()=>self.origin),"null");
  assert.ok(await frame.getByText("门票 35 元").isHidden());
  await frame.locator("label[for=last]").tap();
  await frame.getByText("门票 35 元").waitFor();
  await frame.locator("img[alt=地图]").tap();
  await page.locator("#previewImage").waitFor();
  await page.locator("#closeViewer").tap();
  await frame.getByText("到地图").tap();
  assert.ok(await frame.locator("#map").evaluate(el=>el.getBoundingClientRect().top<innerHeight));
  await page.locator("#reportRead").tap();
  await page.locator("#documentBody h1").waitFor();
  await page.locator("#reportLayout").tap();
  await frame.getByText("门票 35 元").waitFor();
  assert.equal(await page.evaluate(()=>window.fault),undefined);
  assert.ok(violations.length);
  assert.deepEqual(reached,[]);
  assert.equal(calls.filter(c=>c.includes("/file?")).length,2);
  await page.locator("#documentClose").tap();
  assert.equal(await page.locator("#reportFrame").count(),0);
});

test("HTML preview-only files support layout without downloading and fall back to reading on old bridges",async t=>{
  const {page,calls}=await mobile(t,{report:true,thread:one,width:320,height:620,init:()=>self===top && localStorage.setItem("roamdeck.saveData","off"),api(path,req,url){
    if(path.endsWith("/file")){
      if(url.searchParams.get("layout")==="1" && url.searchParams.get("index")==="1")return {status:400,json:{}};
      if(url.searchParams.get("index")==="2")return {status:422,json:{error:"文件太大，请下载原件查看。"}};
      if(url.searchParams.has("preview"))return {json:{kind:"html",pages:1,previewOnly:true,resources:[],children:["正文保留"],
        display:url.searchParams.has("layout") ? {html:"<h1>报告原排版</h1>",assets:[],sources:[],prefix:"rd-aaa-"} : null}};
      return {status:403,json:{}};
    }
    if(path.endsWith(one)){
      const data=head("三份报告。"),msg=data.turns[0].messages[1];
      msg.files=["受限.html","旧版.html","超限.html"]; msg.fileHints=msg.files.map(()=>({kind:"document",format:"HTML"}));
      return {json:data};
    }
  }});
  await page.locator("#messages a.file").first().tap();
  await page.frameLocator("#reportFrame").getByText("报告原排版").waitFor();
  assert.ok(await page.locator("#reportLayout").isVisible());
  await page.locator("#reportRead").tap();
  await page.locator("#documentBody").getByText("正文保留").waitFor();
  assert.ok(await page.locator("#documentDownload").isHidden());
  assert.equal(calls.filter(c=>c.includes("/file?")).length,1);
  await page.locator("#documentClose").tap();
  await page.locator("#messages a.file").nth(1).tap();
  await page.locator("#documentBody").getByText("正文保留").waitFor();
  assert.ok(await page.locator("#reportLayout").isHidden());
  assert.ok(calls.filter(c=>c.includes("/file?")).every(c=>c.includes("preview=1")));
  assert.equal(calls.filter(c=>c.includes("/file?")).length,3);
  assert.equal(await page.locator("#reportFrame").count(),0);
  await page.locator("#documentClose").tap();
  await page.locator("#messages a.file").last().tap();
  await page.locator("#documentRetry").waitFor();
  assert.doesNotMatch(await page.locator("#documentState").innerText(),/下载原件/);
  assert.ok(await page.locator("#documentDownload").isHidden());
  assert.equal(await page.locator("#documentDownload").getAttribute("href"),null);
  assert.equal(calls.filter(c=>c.includes("/file?")).length,4);
});

test("the full screen gallery swipes between requested photos, zooms and returns to the draft",async t=>{
  const {page,calls}=await mobile(t,{thread:one,width:360,height:740,api(path){
    if(path.endsWith("/file")) return {path:join(home,"web/icon.png"),headers:{"Content-Type":"image/png","Cache-Control":"no-store"}};
    if(path.endsWith(one)){
      const data=head("沿湖照片。"),msg=data.turns[0].messages[1];
      msg.files=["湖边.png","湖区.pdf","傍晚.png","清晨.png"];
      msg.fileHints=[{kind:"image"},{kind:"document",format:"PDF"},{kind:"image"},{kind:"image"}];
      return {json:data};
    }
  }});
  const view=page.locator("#viewer"),img=page.locator("#previewImage");
  await page.locator("#text").fill("暂时不发");
  await page.locator(".media-grid a").first().tap();
  await img.waitFor();
  const bounds=await view.boundingBox();
  assert.ok(bounds.width>=358 && bounds.height>=738);
  assert.equal(await page.locator("#pictureCount").innerText(),"1 / 3");
  assert.equal(calls.filter(s=>s.includes("/file?")).length,1);
  await touchScroll(page,[285,346],[-144,0]);
  await page.locator("#previewName").getByText("傍晚.png").waitFor();
  await img.waitFor();
  assert.equal(calls.filter(s=>s.includes("/file?")).length,2);
  const before=await img.boundingBox();
  await page.locator("#zoomImage").tap();
  assert.ok((await img.boundingBox()).width>before.width*1.5);
  await touchScroll(page,[55,355],[145,-15]);
  assert.equal(await page.locator("#pictureCount").innerText(),"2 / 3");
  await page.locator("#zoomImage").tap();
  await page.locator('#zoomImage[aria-pressed="false"]').waitFor();
  await touchScroll(page,[55,355],[145,-15]);
  await page.locator("#previewName").getByText("湖边.png").waitFor();
  assert.ok(await page.locator("#drawer").isHidden());
  await page.keyboard.press("ArrowRight");
  assert.equal(await page.locator("#pictureCount").innerText(),"2 / 3");
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#text").inputValue(),"暂时不发");
  assert.ok(!calls.some(s=>s.includes("index=3")||s.startsWith("POST ")));
});

for (const first of [false,true]) test("attachment strip separates photo, camera and file choices in "+(first?"new":"current")+" chats",async t=>{
  const {page,calls}=await mobile(t,{thread:one,width:first?390:320,height:668,api(path){
    if (path.endsWith("/new")) return {json:{projects:[]}};
  }});
  if (first) await page.locator("#navNew").tap();
  const field=page.locator(first?"#createText":"#text"),prefix=first?"#first":"#chat";
  const picker=page.locator(prefix+"Files"),picks=page.locator(prefix+"Picks .picked");
  const original=await picker.getAttribute("accept");
  await field.fill("保留这段草稿");
  async function open(id) {
    await page.locator(first?"#firstAdd":"#addContent").tap();
    await checkTouchTargets(page.locator("#addDialog .add-tools button:visible"));
    const ready=page.waitForEvent("filechooser");
    await page.locator(id).tap();
    const chooser=await ready;
    assert.equal(await chooser.element().getAttribute("id"),prefix.slice(1)+"Files");
    assert.ok(await page.locator("#addDialog").isHidden());
    return chooser;
  }
  const camera=await open("#takePhoto");
  assert.ok(!camera.isMultiple());
  assert.equal(await picker.getAttribute("capture"),"environment");
  await picker.dispatchEvent("cancel");
  assert.equal(await picker.getAttribute("capture"),null);
  assert.equal(await picker.getAttribute("accept"),original);
  const photos=await open("#pickPhoto");
  assert.ok(photos.isMultiple());
  assert.equal(await picker.getAttribute("capture"),null);
  assert.match(await picker.getAttribute("accept"),/^image\//);
  await photos.setFiles(["湖岸.png","小路.png"].map(name=>({name,mimeType:"image/png",buffer:readFileSync(join(home,"web/icon.png"))})));
  const files=await open("#chatAttach");
  assert.ok(files.isMultiple());
  assert.equal(await picker.getAttribute("accept"),original);
  assert.match(original,/\.pdf/);
  await files.setFiles({name:"周末行程.pdf",mimeType:"application/pdf",buffer:Buffer.from("local")});
  assert.equal(await picks.count(),3);
  await checkTouchTargets(picks.locator("button"));
  const label=picks.first().locator(".picked-label"),remove=picks.first().locator(".remove-file");
  const a=await label.boundingBox(),b=await remove.boundingBox();
  assert.ok(a.x+a.width<=b.x+0.5,"the remove target must not overlap the preview");
  await label.tap();
  await page.locator("#previewImage").waitFor();
  assert.equal(await page.locator("#previewName").innerText(),"湖岸.png");
  await page.locator("#closeViewer").tap();
  await remove.tap();
  assert.equal(await picks.count(),2);
  const unsupported=await open("#chatAttach");
  await unsupported.setFiles({name:"unsupported.svg",mimeType:"image/svg+xml",buffer:Buffer.from("x")});
  await page.getByText("支持常用图片、PDF、Office 文档和文本文件。",{exact:true}).waitFor();
  assert.equal(await picks.count(),2);
  assert.equal(await field.inputValue(),"保留这段草稿");
  assert.ok(!calls.some(c=>c.startsWith("POST ")));
});

test("the model picker keeps a draft caret and the latest message without opening an idle keyboard",async t=>{
  const {page,calls}=await mobile(t,{thread:one,width:320,height:570,api(path){
    if (path.endsWith(one)) return {json:{...head("周末安排很长。".repeat(140)),model:"a",effort:"high"}};
    if (path==="/api/models") return {json:{models:["a","b","c"].map(id=>({id,name:"Model "+id,
      efforts:["low","high"],default:"low",tiers:[{id:"priority",name:"快速"}]}))}};
  }});
  const text=page.locator("#text"),button=page.locator("#modelButton"),tune=page.locator("#tuneModel");
  await page.waitForFunction(()=>{const el=document.querySelector("#history");return el.scrollTop>0 && el.scrollTop+el.clientHeight>=el.scrollHeight-1;});
  await button.tap();
  const choices=page.locator("#modelChoice label");
  await choices.nth(1).waitFor();
  await page.waitForTimeout(180);
  const gap=()=>page.locator("#history").evaluate(el=>el.scrollHeight-el.clientHeight-el.scrollTop);
  assert.ok(await gap()<=1);
  await choices.nth(1).tap();
  assert.ok(await text.evaluate(el=>el!==document.activeElement));
  await text.fill("开头结尾");
  await text.evaluate(el=>el.setSelectionRange(2,2));
  await button.tap();
  await choices.nth(2).tap();
  assert.deepEqual(await text.evaluate(el=>[el===document.activeElement,el.selectionStart,el.selectionEnd]),[true,2,2]);
  await page.keyboard.insertText("中间");
  assert.equal(await text.inputValue(),"开头中间结尾");
  await tune.tap();
  await page.locator("#tierChoice input[value=priority]").check();
  await page.locator("#effortChoice input[value=high]").check();
  await checkTouchTargets(page.locator("#modelFields label:visible"));
  assert.ok(await page.locator("#modelChoice").isHidden());
  assert.equal(await page.locator("#tuneValue").innerText(),"High · 快速");
  await tune.tap();
  assert.equal(await page.locator("dialog[open]").count(),0);
  assert.ok(await page.locator("#compose").evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  assert.ok(!calls.some(c=>c.startsWith("POST ")));
});

test("pasting pictures stages a local gallery and tapping a document name never removes it",async t=>{
  const {page,calls}=await mobile(t,{thread:one,width:320,height:630});
  const text=page.locator("#text");
  await text.fill("贴图");
  await text.evaluate((el,png)=>{
    const clipboardData=new DataTransfer();
    for(const name of ["湖岸.png","小路.png"]) clipboardData.items.add(new File([Uint8Array.from(atob(png),v=>v.charCodeAt(0))],name,{type:"image/png"}));
    clipboardData.items.add(new File(["test"],"笔记.md",{type:"text/markdown"}));
    el.dispatchEvent(new ClipboardEvent("paste",{clipboardData,bubbles:true,cancelable:true}));
  },readFileSync(join(home,"web/icon.png")).toString("base64"));
  const picks=page.locator("#chatPicks .picked");
  assert.equal(await picks.count(),3);
  await picks.last().getByText("笔记.md").tap();
  assert.equal(await picks.count(),3);
  await page.getByRole("button",{name:"预览 湖岸.png"}).tap();
  await page.locator("#nextImage").tap();
  await page.locator("#previewImage").waitFor();
  assert.equal(await page.locator("#previewName").innerText(),"小路.png");
  assert.ok(await page.locator("#openImage").isHidden());
  await page.locator("#closeViewer").tap();
  await page.getByRole("button",{name:"移除 小路.png"}).tap();
  assert.equal(await picks.count(),2);
  assert.equal(await text.inputValue(),"贴图");
  assert.ok(!calls.some(s=>s.startsWith("POST ")));
});

test("image previews wait for a tap, close in place and fail without breaking the chat",async t=>{
  let missing=false;
  const {page,calls}=await mobile(t,{thread:one,width:360,height:740,api(path){
    if(path.endsWith("/file"))return missing ? {status:404,json:{}} :
      {path:join(home,"web/icon.png"),headers:{"Cache-Control":"no-store","Content-Type":"image/png"}};
    if(path.endsWith(one)) {
      const data=head("路线示意图和参考资料已整理好。");
      const msg=data.turns[0].messages[1];
      msg.files=["示意图.png","原始链接","文档".repeat(40)+".pdf"];
      msg.fileHints=[{kind:"image"},{kind:"link",host:"example.org"},{kind:"file"}];
      return {json:data};
    }
  }});
  await page.locator("#messages article").first().waitFor();
  assert.equal(calls.filter(s=>s.includes("/file?")).length,0);
  assert.match(await page.locator("#messages").innerText(),/example\.org/);
  const preview=page.locator("#messages .file").first();
  await preview.click();
  await page.locator("#previewImage").waitFor();
  assert.equal(calls.filter(s=>s.includes("/file?")).length,1);
  await shot(page,"preview");
  await page.keyboard.press("Escape");
  await page.locator("#viewer").waitFor({state:"hidden"});
  assert.equal(await page.locator("#previewImage").getAttribute("src"),null);
  missing=true;
  await preview.click();
  await page.waitForFunction(()=>!document.querySelector("#retryImage").hidden
    || !document.getElementById("previewImage").hidden);
  assert.equal(calls.filter(s=>s.includes("/file?")).length,2);
  assert.match(await page.locator("#previewState").innerText(),/找不到/);
  await page.locator("#closeViewer").click();
  assert.ok(await page.locator("#chat").isVisible());
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
});

test("retrying older messages after a quota pause recovers live progress and the draft",async t=>{
  let quota=true;
  const {page,calls}=await mobile(t,{thread:one,api(path,req,url){
    if(!path.endsWith(one)) return;
    if(!url.search) return {json:{...head("当前消息"),next:"older"}};
    if(quota) return {status:429,json:{error:"quota"}};
    const data=head("更早的记录");
    data.turns[0].id="first";
    return {json:data};
  }});
  await page.locator("#earlier").waitFor();
  await page.locator("#text").fill("暂不发送");
  await page.locator("#earlier").click();
  await page.locator("#retry").waitFor();
  assert.ok(await page.locator("#send").isDisabled());
  assert.equal(await page.locator("#progress").textContent(),"同步已暂停");
  const before=calls.length;
  await page.evaluate(()=>window.dispatchEvent(new Event("online")));
  assert.equal(calls.length,before);
  quota=false;
  await page.locator("#retry").click();
  await page.getByText("更早的记录").waitFor();
  await page.waitForFunction(()=>!document.getElementById("send").disabled);
  assert.equal(await page.locator("#text").inputValue(),"暂不发送");
  assert.ok(await page.locator("#banner").isHidden());
  assert.equal(calls.filter(s=>s.startsWith("POST")).length,0);
});

test("a list interrupted by offline mode resumes once when connectivity returns",async t=>{
  let loads=0;
  const {page,calls}=await mobile(t,{api(path){
    if(path==="/api/threads" && ++loads===1)return "abort";
  }});
  await page.locator("#retry").waitFor();
  await page.evaluate(()=>window.dispatchEvent(new Event("online")));
  await page.locator("#messages article").first().waitFor();
  assert.ok(await page.locator("#banner").isHidden());
  assert.equal(loads,2);
  await page.evaluate(()=>window.dispatchEvent(new Event("online")));
  assert.equal(calls.filter(p=>p==="GET /api/threads").length,2);
  assert.equal(await page.locator("#picker").isVisible(),false);
});

test("another tab confirming a slow send never erases its own independent draft",async t=>{
  let finish;
  const delayed=new Promise(resolve=>finish=resolve);
  const {page,calls}=await mobile(t,{thread:one,api:async path=>{
    if (path.endsWith("/send")) { await delayed; return "abort"; }
    if (path.endsWith("/receipt")) return {json:{status:"accepted"}};
  }});
  await page.locator("#messages article").first().waitFor();
  const other=await page.context().newPage();
  other.setDefaultTimeout(4500);
  await other.goto(page.url());
  await other.locator("#messages article").first().waitFor();
  await other.locator("#text").fill("乙页独立的草稿");
  await page.locator("#text").fill("甲页的消息");
  const lookup=other.waitForResponse(r=>r.url().includes("/receipt?"));
  try {
    await page.locator("#send").click();
    await lookup;
    await other.waitForFunction(()=>!document.getElementById("text").readOnly);
    assert.equal(await other.locator("#text").inputValue(),"乙页独立的草稿");
  } finally { finish(); }
  await page.waitForFunction(()=>document.getElementById("text").value==="");
  assert.equal(await other.locator("#text").inputValue(),"乙页独立的草稿");
  assert.ok(await other.locator("#send").isEnabled());
  assert.equal(calls.filter(req=>req.endsWith("/send")).length,1);
});

test("a required entry reload warns about drafts and can be cancelled in place",async t=>{
  let redirected=false;
  const {page,calls}=await mobile(t,{thread:one,api:path=>{
    if (path.endsWith(one) && redirected) return {status:200,contentType:"text/html",body:"<h1>Entry</h1>"};
  }});
  await page.locator("#messages article").first().waitFor();
  await page.locator("#text").fill("先复制再验证");
  redirected=true;
  await page.locator("#refresh").click();
  await page.getByText("同步已暂停").waitFor();
  let prompt="";
  page.once("dialog",async d=>{prompt=d.message();await d.dismiss();});
  await page.locator("#retry").click();
  assert.match(prompt,/草稿/);
  assert.equal(await page.locator("#text").inputValue(),"先复制再验证");
  assert.equal(calls.filter(s=>s==="GET /api/auth").length,1);
});

test("long pastes stay intact, respect the server's Unicode length and require an explicit send",async t=>{
  let payload;
  const {page,calls}=await mobile(t,{thread:one,api(path,req){
    if(path.endsWith("/send"))payload=req.postDataJSON().text;
  }});
  await page.locator("#messages article").first().waitFor();
  const field=page.locator("#text");
  const exact="中文".repeat(7999)+"🌐🌐";
  await field.focus();
  await page.keyboard.insertText(exact+"尾部");
  assert.equal((await field.inputValue()).slice(-2),"尾部","pasting silently dropped the end of the message");
  assert.equal(await page.locator("#count").textContent(),"超出 2 字");
  assert.equal(await field.getAttribute("aria-invalid"),"true");
  assert.ok(await page.locator("#send").isDisabled());
  await page.locator("#compose").evaluate(form=>form.requestSubmit());
  assert.equal(calls.filter(req=>req.endsWith("/send")).length,0);
  await field.fill(exact);
  assert.equal(await page.locator("#count").textContent(),"16000 / 16000");
  assert.ok(await page.locator("#send").isEnabled());
  await field.evaluate(input=>input.dispatchEvent(new KeyboardEvent("keydown",{
    bubbles:true,key:"Enter",ctrlKey:true,isComposing:true
  })));
  assert.equal(calls.filter(req=>req.endsWith("/send")).length,0);
  await field.press("Control+Enter");
  await page.getByText("已交给原会话。").waitFor();
  assert.equal(payload.length,exact.length);
  assert.ok(payload===exact);
  assert.equal(await page.locator("#count").textContent(),"");
  assert.equal(calls.filter(req=>req.endsWith("/send")).length,1);
});

const photoWifi=()=>Object.defineProperty(navigator,"connection",{
  value:Object.assign(new EventTarget(),{type:"wifi",saveData:false})
});
function photoGrid(count) {
  const data=head("这次选了这些照片。"), msg=data.turns[0].messages[1];
  msg.files=Array.from({length:count},(_,i)=>"照片 "+(i+1)+".png");
  msg.fileHints=msg.files.map(()=>({kind:"image"}));
  return {json:data};
}
const photoFixture=()=>({path:join(home,"web/icon.png"),headers:{"Content-Type":"image/png"}});

async function pictureGesture(page) {
  const session=await page.context().newCDPSession(page);
  return async (type,...points)=>{
    await session.send("Input.dispatchTouchEvent",{type:"touch"+type,touchPoints:points.map(([x,y],id)=>({x,y,id}))});
    // Chromium coalesces touch moves until a display frame.
    if (type==="Move") await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
  };
}

test("picture motion follows the finger, settles a cached pair, and resists an empty edge",async t=>{
  const {page,calls}=await mobile(t,{thread:one,width:390,height:760,init:photoWifi,api(path){
    if(path.endsWith(one)) return photoGrid(3);
    if(path.endsWith("/file")) return photoFixture();
  }});
  const tiles=page.locator("#messages a.photo"),img=page.locator("#previewImage"),count=page.locator("#pictureCount");
  await tiles.nth(2).waitFor();
  await tiles.nth(1).tap();
  await img.waitFor();
  const point=await pictureGesture(page);
  const x=()=>img.evaluate(el=>el.getBoundingClientRect().left);
  const origin=await x();
  await point("Start",[290,330]);
  await point("Move",[220,332]);
  await point("Move",[132,334]);
  const travel=origin-await x();
  assert.ok(Math.abs(travel-158)<3,"photo travelled "+travel+"px during a 158px drag");
  assert.equal(await count.innerText(),"2 / 3");
  await page.waitForFunction(()=>[...document.querySelectorAll("#pictureStage img")].some(el=>
    el.id!=="previewImage" && el.complete && el.naturalWidth>0 && el.getBoundingClientRect().left<innerWidth));
  await point("End");
  assert.equal(await count.innerText(),"3 / 3");
  const settle=()=>page.waitForFunction(()=>document.querySelectorAll("#pictureStage img").length===1 &&
    !document.querySelector("#pictureStage").getAnimations({subtree:true}).length);
  assert.ok(await page.locator("#pictureStage").evaluate(el=>el.getAnimations({subtree:true}).some(a=>a.playState==="running")));
  await settle();
  assert.ok(Math.abs(await x()-origin)<1);
  assert.equal(await page.locator("#pictureStage img").count(),1);
  await point("Start",[250,310]);
  await point("Move",[142,311]);
  const edge=origin-await x();
  assert.ok(edge>0 && edge<55);
  await point("End");
  await settle();
  assert.equal(await count.innerText(),"3 / 3");
  assert.ok(Math.abs(await x()-origin)<1);
  await page.locator("#prevImage").tap();
  await count.getByText("2 / 3",{exact:true}).waitFor();
  assert.ok(await page.locator("#pictureStage").evaluate(el=>el.getAnimations({subtree:true}).length>0));
  await page.locator("#closeViewer").tap();
  await page.locator("#viewer").waitFor({state:"hidden"});
  assert.equal(await page.locator("#pictureStage img").count(),1);
  assert.equal(await img.getAttribute("src"),null);
  assert.equal(calls.filter(c=>c.includes("/file?")).length,3);
});

test("picture motion reverses midway without jumping back to a page boundary",async t=>{
  const {page}=await mobile(t,{thread:one,width:390,height:760,init:photoWifi,api(path){
    if(path.endsWith(one)) return photoGrid(3);
    if(path.endsWith("/file")) return photoFixture();
  }});
  await page.locator("#messages a.photo").nth(1).tap();
  await page.locator("#previewImage").waitFor();
  // Hold the transition so a busy test runner cannot miss its intermediate frames.
  const clock=await page.context().newCDPSession(page);
  await clock.send("Animation.setPlaybackRate",{playbackRate:0});
  await page.locator("#nextImage").press("ArrowRight");
  await page.locator("#pictureCount").getByText("3 / 3",{exact:true}).waitFor();
  await page.waitForFunction(()=>document.querySelector("#pictureTrack").getAnimations().length);
  const [before,after]=await page.locator("#pictureTrack").evaluate(track=>{
    const moving=track.getAnimations()[0];
    moving.pause();
    moving.currentTime=moving.effect.getTiming().duration*.35;
    const returning=track.querySelector("img:not(#previewImage)");
    const x=returning.getBoundingClientRect().left;
    document.getElementById("prevImage").click();
    return [x,returning.getBoundingClientRect().left];
  });
  assert.ok(Math.abs(before-after)<1,"reversal jumped from "+before+" to "+after);
  await clock.send("Animation.setPlaybackRate",{playbackRate:1});
  await page.waitForFunction(()=>document.querySelectorAll("#pictureTrack img").length===1);
  assert.equal(await page.locator("#pictureCount").textContent(),"2 / 3");
  await page.locator("#nextImage").press("ArrowRight");
  await page.locator("#nextImage:disabled").waitFor();
  await page.keyboard.press("ArrowLeft");
  assert.equal(await page.locator("#pictureCount").textContent(),"2 / 3");
});

test("picture motion holds the outgoing image on slow reads, cancels drags and ignores late results",async t=>{
  let resume;
  const delay=new Promise(resolve=>resume=resolve);
  const {page,calls}=await mobile(t,{thread:one,width:390,height:760,async api(path,req,url){
    if(path.endsWith(one)) return photoGrid(3);
    if(path.endsWith("/file")){
      if(url.searchParams.get("index")==="1") await delay;
      if(url.searchParams.get("index")==="2") return {...photoFixture(),path:join(home,"web/icon-512.png")};
      return photoFixture();
    }
  }});
  const img=page.locator("#previewImage"),count=page.locator("#pictureCount");
  const reads=()=>calls.filter(c=>c.includes("/file?")).length;
  await page.locator("#messages a[data-kind=image]").first().tap();
  await img.waitFor();
  const point=await pictureGesture(page);
  await point("Start",[280,340]);
  await point("Move",[148,346]);
  assert.equal(reads(),1);
  await point("Cancel");
  await page.waitForFunction(()=>document.querySelectorAll("#pictureStage img").length===1);
  assert.equal(await count.innerText(),"1 / 3");
  assert.equal(reads(),1);
  await touchScroll(page,[292,330],[-124,-8]);
  await count.getByText("2 / 3",{exact:true}).waitFor();
  await page.locator("#pictureStage img:not(#previewImage)").waitFor();
  assert.ok(await img.isHidden());
  await touchScroll(page,[289,330],[-139,-4]);
  await img.waitFor();
  assert.equal(await count.innerText(),"3 / 3");
  resume();
  await page.waitForFunction(()=>document.querySelectorAll("#pictureStage img").length===1);
  // Only the third picture is 512 px. Check the decoded image even when the viewer uses a blob URL.
  assert.equal(await img.evaluate(el=>el.naturalWidth),512);
  assert.equal(new URL(await page.locator("#openImage").getAttribute("href"),origin).searchParams.get("index"),"2");
  assert.equal(await page.locator("#previewState").textContent(),"");
  assert.equal(reads(),3);
});

test("picture motion yields to pinch zoom and respects reduced motion",async t=>{
  const {page}=await mobile(t,{thread:one,width:390,height:760,init:photoWifi,api(path){
    if(path.endsWith(one)) return photoGrid(3);
    if(path.endsWith("/file")) return photoFixture();
  }});
  const count=page.locator("#pictureCount"), img=page.locator("#previewImage");
  await page.locator("#messages a.photo").nth(1).tap();
  await img.waitFor();
  const point=await pictureGesture(page);
  await point("Start",[235,360]);
  await point("Move",[166,356]);
  await point("Start",[166,356],[263,356]);
  await point("Move",[98,356],[322,356]);
  await point("End");
  await page.locator('#zoomImage[aria-pressed="true"]').waitFor();
  assert.equal(await page.locator("#pictureStage img").count(),1);
  assert.equal(await count.innerText(),"2 / 3");
  await page.locator("#zoomImage").tap();
  await page.emulateMedia({reducedMotion:"reduce"});
  await touchScroll(page,[68,320],[155,7]);
  await img.waitFor();
  assert.equal(await count.innerText(),"1 / 3");
  assert.equal(await page.locator("#pictureStage").evaluate(el=>el.getAnimations({subtree:true}).length),0);
  assert.equal(await page.locator("#pictureStage img").count(),1);
});

test("gallery swipes between separate work screenshots in chat order, across messages and loaded turns",async t=>{
  const picture=(id,role="codex")=>({id,role,text:"",files:["查看图片"],fileHints:[{kind:"image"}]});
  const {page,calls}=await mobile(t,{thread:one,width:393,height:760,direct:true,api(path){
    if(path.endsWith("/file")) return photoFixture();
    if(!path.endsWith(one)) return;
    const data=head();
    data.turns[0].messages=[picture("a"),{id:"doc",role:"codex",text:"附件",files:["说明.pdf"],fileHints:[{kind:"document",format:"PDF"}]},
      picture("b"),{id:"note",role:"codex",text:"再看下一张。",files:[]},picture("c")];
    data.turns.push({id:"earlier",status:"completed",messages:[picture("u","user")]});
    return {json:data};
  }});
  const tiles=page.locator("#messages a[data-kind=image]"), count=page.locator("#pictureCount");
  const reads=()=>calls.filter(c=>c.includes("/file?")).map(c=>new URLSearchParams(c.split("?")[1]).get("item"));
  await tiles.nth(3).waitFor({state:"attached"});
  await page.locator("#text").fill("保留草稿");
  await tiles.nth(2).tap();
  await page.locator("#previewImage").waitFor();
  const top=await page.locator("#history").evaluate(el=>el.scrollTop);
  assert.deepEqual(reads(),["b"]);
  await touchScroll(page,[320,330],[-193,16]);
  await page.locator("#previewImage").waitFor();
  assert.deepEqual(reads(),["b","c"]);
  assert.equal(await count.innerText(),"4 / 4");
  assert.ok(await page.locator("#nextImage").isDisabled());
  for (const [i,id] of [[3,"b"],[2,"a"],[1,"u"]]) {
    await touchScroll(page,[63,320],[175,-14]);
    await page.locator("#previewImage").waitFor();
    assert.equal(await count.innerText(),i+" / 4");
    assert.equal(new URL(await page.locator("#openImage").getAttribute("href"),origin).searchParams.get("item"),id);
  }
  assert.ok(await page.locator("#prevImage").isDisabled());
  await page.locator("#nextImage").tap();
  await count.getByText("2 / 4",{exact:true}).waitFor();
  await page.locator("#previewImage").waitFor();
  await page.locator("#closeViewer").tap();
  await page.locator("#viewer").waitFor({state:"hidden"});
  assert.ok(await page.locator("#drawer").isHidden());
  assert.ok(await page.locator("#findDialog").isHidden());
  assert.equal(await page.locator("#text").inputValue(),"保留草稿");
  assert.equal(await page.locator("#history").evaluate(el=>el.scrollTop),top);
  assert.ok(!calls.some(c=>c.startsWith("POST ")||c.includes("item=doc")));
});

test("gallery adds incoming screenshots in place without resetting zoom or fetching ahead",async t=>{
  let arrived=false;
  const {page,calls}=await mobile(t,{thread:one,api(path){
    if(path.endsWith("/file")) return photoFixture();
    if(!path.endsWith(one)) return;
    const data=head(), turn=data.turns[0];
    const picture=id=>({id,role:"codex",text:"",files:["查看图片"],fileHints:[{kind:"image"}]});
    turn.status=arrived?"completed":"inProgress";
    turn.messages=[{...picture("a"),text:arrived?"检查完成":"正在检查"}];
    if(arrived) turn.messages.push(picture("b"));
    return {json:data};
  }});
  const count=page.locator("#pictureCount"), img=page.locator("#previewImage");
  await page.locator("#messages a[data-kind=image]").tap();
  await img.waitFor();
  assert.equal(await count.textContent(),"");
  await page.locator("#zoomImage").tap();
  await page.locator('#zoomImage[aria-pressed="true"]').waitFor();
  arrived=true;
  await page.evaluate(()=>window.dispatchEvent(new Event("online")));
  await page.locator("#messages a[data-kind=image]").nth(1).waitFor({state:"attached"});
  assert.equal(await count.textContent(),"1 / 2");
  assert.equal(await page.locator("#zoomImage").getAttribute("aria-pressed"),"true");
  assert.equal(calls.filter(s=>s.includes("/file?")).length,1);
  await page.locator("#zoomImage").tap();
  await page.locator('#zoomImage[aria-pressed="false"]').waitFor();
  await touchScroll(page,[290,350],[-169,10]);
  await img.waitFor();
  assert.equal(await count.textContent(),"2 / 2");
  assert.equal(new URL(await page.locator("#openImage").getAttribute("href"),origin).searchParams.get("item"),"b");
});

test("image errors explain the cause, copy only safe identifiers and clear after retry or swiping",async t=>{
  let fixed=false;
  const attempts=[0,0,0];
  const {page,calls}=await mobile(t,{width:390,height:780,thread:one,init:photoWifi,api(path,req,url){
    if (path.endsWith(one)) return photoGrid(3);
    if (!path.endsWith("/file")) return;
    const i=Number(url.searchParams.get("index"));
    attempts[i]++;
    if (i===0 && !fixed) return {status:404,json:{code:"outside_project",error:"C:/private/user.png?token=secret"}};
    if (i===1) return {status:404,json:{code:"snapshot_missing"}};
    return photoFixture();
  }});
  await page.evaluate(()=>Object.defineProperty(navigator,"clipboard",{value:{writeText:async v=>{window.copied=v}}}));
  const tiles=page.locator(".media-grid a");
  await tiles.nth(2).locator("img").waitFor();
  assert.match(await tiles.nth(0).innerText(),/项目.*范围|范围.*受限/);
  assert.match(await tiles.nth(1).innerText(),/副本/);
  await shot(page,"image-reasons");
  await tiles.first().tap();
  await page.locator("#copyImageError").waitFor();
  assert.match(await page.locator("#imageHelp").innerText(),/复制到.*项目/);
  assert.match(await page.locator("#imageCode").innerText(),/404.*outside_project/i);
  await page.locator("#copyImageError").tap();
  const copied=await page.evaluate(()=>window.copied);
  assert.match(copied,/404.*outside_project/i);
  assert.match(copied,/会话.*00000001/);
  assert.match(copied,/附件.*1/);
  assert.doesNotMatch(copied,/token|secret|private|user\.png|照片|http:|127\.0|\/api\/|00000000-0000/);
  assert.doesNotMatch(await page.locator("#viewer").innerText(),/token|secret|private/);
  await page.locator("#nextImage").tap();
  await page.locator("#imageCode").filter({hasText:"snapshot_missing"}).waitFor();
  await shot(page,"image-snapshot");
  await page.locator("#nextImage").tap();
  await page.locator("#previewImage").waitFor();
  assert.ok(await page.locator("#copyImageError").isHidden());
  assert.equal(await page.locator("#imageCode").textContent(),"");
  await page.locator("#closeViewer").tap();
  await tiles.first().tap();
  await page.locator("#retryImage").waitFor();
  await shot(page,"image-outside");
  fixed=true;
  await page.locator("#retryImage").tap();
  await page.locator("#previewImage").waitFor();
  await page.locator("#closeViewer").tap();
  await tiles.first().locator("img").waitFor();
  assert.equal(await tiles.first().locator("small").textContent(),"点按放大");
  assert.ok(!calls.some(s=>s.startsWith("POST ")));
});

test("tap-only image errors handle missing files, sign-in, access, wrong format, decode and clipboard denial",async t=>{
  let answer;
  const {page,calls}=await mobile(t,{width:320,height:610,thread:one,api(path){
    if (path.endsWith(one)) return photoGrid(1);
    if (path.endsWith("/file")) return answer;
  }});
  const tile=page.locator(".media-grid a");
  await tile.waitFor();
  assert.equal(calls.filter(s=>s.includes("/file?")).length,0);
  await page.evaluate(()=>Object.defineProperty(navigator,"clipboard",{value:undefined}));
  for(const [reply,code,text] of [
    [{status:404,json:{code:"missing_file"}},"missing_file",/原图|原文件/],
    [{status:401,json:{}},"login",/登录/],
    [{status:403,json:{code:"read_denied"}},"read_denied",/权限/],
    [{status:404,json:{code:"not_a_public_code",error:"secret-response"}},"not_found",/找不到/],
    [{contentType:"text/html",body:"<p>secret-response</p>"},"unexpected_response",/图片|登录/],
    [{contentType:"image/png",body:"not a PNG"},"decode",/解码|格式/],
  ]){
    answer=reply;
    await tile.tap();
    await page.locator("#retryImage").waitFor();
    assert.match(await page.locator("#imageCode").innerText(),new RegExp(code,"i"));
    assert.match(await page.locator(".picture-state").innerText(),text);
    assert.doesNotMatch(await page.locator(".picture-state").innerText(),/secret-response|not_a_public_code/);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    if (code==="missing_file"){
      await shot(page,"missing-phone");
      await page.locator("#copyImageError").tap();
      await page.locator("#imageDetails").waitFor();
      assert.match(await page.locator("#imageDetails").textContent(),/missing_file/i);
      await shot(page,"copy-manual");
    }
    await page.locator("#closeViewer").tap();
  }
  answer=photoFixture();
  await tile.tap();
  await page.locator("#previewImage").waitFor();
  await page.locator("#closeViewer").tap();
  assert.equal(await tile.locator("img").count(),0);
  assert.equal(calls.filter(s=>s.includes("/file?")).length,7);
});

test("photo batch bounds simultaneous reads and recovers only transient failures",async t=>{
  const attempts=Array(6).fill(0);
  let busy=0, peak=0;
  const {page,calls}=await mobile(t,{thread:one,width:390,height:800,direct:true,init:photoWifi,async api(path,req,url){
    if (path.endsWith(one)) return photoGrid(6);
    if (!path.endsWith("/file")) return;
    const i=Number(url.searchParams.get("index")), n=++attempts[i];
    peak=Math.max(peak,++busy);
    await new Promise(r=>setTimeout(r,50));
    busy--;
    if (i===0 && n===1) return "abort";
    if (i===1 && n<3) return {status:503,json:{}};
    if (i===2) return {status:404,json:{}};
    if (i===3) return {status:403,json:{}};
    if (i===4) return {contentType:"text/html",body:"<title>login</title>"};
    return photoFixture();
  }});
  await page.locator(".media-grid a").first().waitFor();
  await page.waitForFunction(()=>document.querySelectorAll(".media-grid a.photo img").length===3,null,{timeout:9000});
  assert.ok(peak<=2,"peak "+peak);
  assert.deepEqual(attempts,[2,3,1,1,1,1]);
  const info=page.locator(".media-grid a small");
  assert.match(await info.nth(2).textContent(),/找不到/);
  assert.match(await info.nth(3).textContent(),/访问受限/);
  assert.ok(!calls.some(s=>s.startsWith("POST ")));
});

test("photo batch scrolling into older turns keeps position and a title tap repairs just the interrupted reads",async t=>{
  const attempts=new Map();
  let ready=false;
  const {page,calls}=await mobile(t,{thread:one,width:390,height:800,init:photoWifi,api(path,req,url){
    if (path.endsWith(one)) {
      if (!url.searchParams.has("cursor")) return {json:{...head("最近的消息。\n\n".repeat(30)),next:"prev"}};
      const {json}=photoGrid(3), turn=json.turns[0];
      turn.id="earlier";
      turn.messages[0].files=["一.png","二.png","三.png"];
      turn.messages[0].fileHints=turn.messages[1].fileHints;
      return {json};
    }
    if (!path.endsWith("/file")) return;
    const q=url.searchParams, key=[q.get("turn"),q.get("item"),q.get("index")].join("/");
    attempts.set(key,(attempts.get(key)||0)+1);
    if (q.get("index")==="0" && !ready) return {status:503,json:{}};
    return photoFixture();
  }});
  await page.locator("#earlier").waitFor({state:"attached"});
  await page.waitForFunction(()=>document.querySelector("#history").scrollTop>100);
  await page.locator("#text").fill("这段草稿留着");
  const anchor=page.locator('[data-message-key="turn-1/item1"]');
  const before=await anchor.evaluate(el=>{
    document.querySelector("#history").scrollTop=6;
    return el.getBoundingClientRect().top;
  });
  const tiles=page.locator(".media-grid a");
  await tiles.nth(5).waitFor({state:"attached"});
  assert.ok(Math.abs(await anchor.evaluate(el=>el.getBoundingClientRect().top)-before)<2);
  await page.locator("#history").evaluate(el=>{el.scrollTop=0;});
  await tiles.getByText(/点按重试/).nth(1).waitFor({timeout:9000});
  await tiles.locator("img").nth(3).waitFor();
  assert.equal(attempts.size,6);
  ready=true;
  await page.locator("#refresh").tap();
  await tiles.locator("img").nth(5).waitFor();
  for (const id of ["item1","item2"]) {
    assert.deepEqual([0,1,2].map(i=>attempts.get("earlier/"+id+"/"+i)),[4,1,1]);
  }
  assert.ok(await page.locator("#history").evaluate(el=>el.scrollTop<2));
  assert.equal(await page.locator("#text").inputValue(),"这段草稿留着");
  assert.ok(!calls.some(s=>s.startsWith("POST ")));
});

test("photo batch recovers after going online and a tap also repairs the failed thumbnail",async t=>{
  const attempts=[0,0,0,0];
  let ready=false;
  const {page}=await mobile(t,{thread:one,width:390,height:760,init:photoWifi,api(path,req,url){
    if (path.endsWith(one)) return photoGrid(4);
    if (!path.endsWith("/file")) return;
    const i=Number(url.searchParams.get("index"));
    ++attempts[i];
    if (i===0 && !ready) return "abort";
    if (i===1 && !ready || i===2) return {status:404,json:{}};
    return photoFixture();
  }});
  const tiles=page.locator(".media-grid a");
  await tiles.nth(0).getByText(/点按重试/).waitFor({timeout:9000});
  await tiles.nth(3).locator("img").waitFor();
  assert.deepEqual(attempts,[3,1,1,1]);
  ready=true;
  await page.evaluate(()=>window.dispatchEvent(new Event("online")));
  await tiles.nth(0).locator("img").waitFor();
  assert.deepEqual(attempts,[4,1,1,1]);
  await tiles.nth(1).tap();
  await page.locator("#previewImage").waitFor();
  await page.locator("#closeViewer").tap();
  await tiles.nth(1).locator("img").waitFor();
  assert.deepEqual(attempts,[4,2,1,1]);
});

test("photo batch cancels queued and delayed reads when data saver takes effect",async t=>{
  const reads=[];
  let finish, started;
  const delayed=new Promise(resolve=>{finish=resolve;});
  const active=new Promise(resolve=>{started=resolve;});
  const {page}=await mobile(t,{thread:one,width:390,height:800,init:photoWifi,async api(path,req,url){
    if (path.endsWith(one)) return photoGrid(6);
    if (!path.endsWith("/file")) return;
    reads.push(url.searchParams.get("index"));
    if (reads.length===1) return "abort";
    started();
    await delayed;
    return photoFixture();
  }});
  await page.locator(".media-grid a").first().waitFor();
  await active;
  const network=type=>page.evaluate(type=>{
    Object.assign(navigator.connection,{type}).dispatchEvent(new Event("change"));
  },type);
  await network("cellular");
  finish();
  const count=reads.length;
  await page.waitForTimeout(1450);
  assert.ok(count>0 && count<=3,"burst "+count);
  assert.equal(reads.length,count);
  await network("wifi");
  await page.locator(".media-grid a.photo img").nth(5).waitFor();
});

test("photo batch retries visible HTML pictures, caps errors and retains the report state",async t=>{
  const attempts=[0,0,0,0];
  let ready=false;
  const display={html:'<details open><summary>照片</summary><p>内容</p></details>'+
    attempts.map((_,i)=>'<img alt="图'+i+'" width="90" height="90" data-rd-asset="'+i+'">').join(""),
    assets:attempts.map((_,i)=>({key:"0123456789abcdef."+i,size:50000,lazy:true,mime:"image/png"})),
    sources:[],prefix:"rd-0123456789abcdef-"};
  const {page}=await mobile(t,{thread:one,report:true,init:photoWifi,api(path,req,url){
    if (path.endsWith(one)){
      const data=head("查看相册。"),msg=data.turns[0].messages[1];
      msg.files=["相册.html"]; msg.fileHints=[{kind:"document",format:"HTML"}];
      return {json:data};
    }
    if (!path.endsWith("/file")) return;
    const key=url.searchParams.get("asset");
    if (!key) return {json:{kind:"html",pages:1,children:["相册"],resources:[],display}};
    const i=Number(key.split(".").pop()), n=++attempts[i];
    if (i===0 && n===1) return "abort";
    if (i===1 && !ready) return {status:503,json:{}};
    if (i===2) return {status:404,json:{}};
    return {contentType:"application/octet-stream",body:readFileSync(join(home,"web/icon.png"))};
  }});
  await page.locator("#messages .result-main").tap();
  const frame=page.frameLocator("#reportFrame");
  await frame.locator("summary").tap();
  await frame.locator("img[data-rd-failed]").nth(1).waitFor({timeout:9500});
  assert.deepEqual(attempts,[2,3,1,1]);
  ready=true;
  await page.evaluate(()=>window.dispatchEvent(new Event("online")));
  await frame.locator("img[src]").nth(2).waitFor();
  assert.deepEqual(attempts,[2,4,1,1]);
  assert.equal(await frame.locator("details").getAttribute("open"),null);
});

test("data saver uses connection type, not speed, and never downloads link previews",async t=>{
  const {page,calls}=await mobile(t,{thread:one,width:360,init:()=>{
    Object.defineProperty(navigator,"connection",{value:Object.assign(new EventTarget(),{
      type:"cellular",effectiveType:"4g",saveData:false})});
  },api(path,req,url){
    if(path.endsWith("/file")){
      assert.equal(url.searchParams.get("image"),"1");
      assert.equal(url.searchParams.get("index"),"0");
      return {path:join(home,"web/icon.png"),headers:{"Content-Type":"image/png"}};
    }
    if(path==="/api/auth") return {json:{updates:true,csrf:"fixture",approval:false,readOnly:false}};
    if(path.endsWith(one)||path.endsWith(two)){
      const data=head("附件已准备好。"), msg=data.turns[0].messages[1];
      msg.files=["效果.png","外部图片"]; msg.fileHints=[{kind:"image"},{kind:"link",host:"example.org"}];
      return {json:data};
    }
  }});
  const requests=()=>calls.filter(v=>v.includes("/file?")).length;
  const network=(type,saveData=false)=>page.evaluate(([type,saveData])=>{
    Object.assign(navigator.connection,{type,saveData}).dispatchEvent(new Event("change"));
  },[type,saveData]);
  await page.locator("#messages .file").first().waitFor();
  await page.locator("#openDrawer").tap();
  await page.locator("#drawer #watchSettings").tap();
  assert.equal(await page.locator("#threadMenu [role=switch]").count(),0);
  assert.equal(await page.getByRole("switch",{name:"省流量模式",exact:true}).count(),1);
  assert.equal(await page.locator("#showLive").isChecked(),false);
  assert.match(await page.locator("#saverScope").innerText(),/所有会话/);
  assert.equal(await page.locator("#watchSaver").isChecked(),true);
  assert.match(await page.locator("#watchNetwork").innerText(),/移动网络/);
  await shot(page,"saver");
  await network("unknown"); await network("wifi",true);
  await page.locator("#watchClose").tap();
  await page.locator("#drawerClose").tap();
  assert.equal(requests(),0);
  await network("wifi");
  await page.locator(".photo img").waitFor();
  await shot(page,"inline-photo");
  await page.locator(".photo img").tap();
  await page.locator("#previewImage").waitFor();
  await page.locator("#closeViewer").tap();
  assert.equal(requests(),1);
  await network("cellular");
  await page.reload();
  await page.locator("#openDrawer").tap();
  await page.locator("#drawer #watchSettings").tap();
  assert.equal(requests(),1);
  await page.locator("#watchSaver").uncheck();
  await page.locator("#watchClose").tap();
  await page.locator("#drawerClose").tap();
  await page.locator(".photo img").waitFor();
  assert.equal(requests(),2);
  await page.reload();
  await page.locator(".photo img").waitFor();
  assert.equal(requests(),3);
  await showSidebar(page);
  await page.locator("#threads [data-thread='"+two+"']").first().tap();
  await page.locator(".photo img").waitFor();
  assert.equal(requests(),4);
  await showSidebar(page);
  await page.locator("#threads [data-thread='"+one+"']").first().waitFor();
  await page.getByRole("button",{name:"全局设置",exact:true}).tap();
  assert.equal(await page.locator("#watchSaver").isChecked(),false);
  await page.locator("#watchSaver").check();
  await page.locator("#watchClose").tap();
  await page.locator("#threads [data-thread='"+one+"']").first().tap();
  await page.locator("#messages .file").first().waitFor();
  await page.locator("#openDrawer").tap();
  await page.locator("#drawer #watchSettings").tap();
  assert.equal(await page.locator("#watchSaver").isChecked(),true);
  assert.equal(requests(),4);
});

test("the whole blank input including the desktop hint accepts taps without covering the toolbar",async t=>{
  const {page,calls}=await mobile(t,{thread:one,width:393,height:676,api:path=>path.endsWith(one)?
    {json:{...head(),canStartLive:true,continuous:true,model:"gpt-6.3-astra",effort:"persistent"}}:undefined});
  const field=page.locator("#text"), hint=page.locator("#desktopHint"), bar=page.locator("#compose .send-modes");
  await hint.waitFor();
  await hint.tap({force:true});
  assert.ok(await field.evaluate(el=>el===document.activeElement),"tapping through the desktop hint must start editing");
  for (const width of [320,393,430]) {
    await page.setViewportSize({width,height:676});
    const frame=await page.locator("#compose .input-row").boundingBox(), box=await field.boundingBox();
    const toolbar=await bar.boundingBox();
    assert.ok(box.height>=60 && box.width>=frame.width-2,JSON.stringify({frame,box}));
    assert.ok(box.y+box.height<=toolbar.y+1 && frame.y+frame.height-toolbar.y-toolbar.height<=5);
    await checkTouchTargets(bar.locator("button:visible"));
    for (const [x,y] of [[.5,.08],[.03,.5],[.97,.5],[.5,.94]]) {
      await field.blur();
      await page.touchscreen.tap(box.x+x*box.width,box.y+y*box.height);
      assert.ok(await field.evaluate(el=>el===document.activeElement));
    }
  }
  await field.fill("保留草稿");
  await field.blur();
  await page.locator("#addContent").tap();
  await page.locator("#addDialog").waitFor();
  assert.ok(!await field.evaluate(el=>el===document.activeElement));
  await page.locator("#addContent").tap();
  await page.locator("#expandText").tap();
  await page.locator("#editDialog").waitFor();
  await page.locator("#editDone").tap();
  assert.equal(await field.inputValue(),"保留草稿");
  assert.ok(!calls.some(c=>c.startsWith("POST ")));
});

test("input height changes immediately, follows the browser and keeps a long draft readable",async t=>{
  const {page,calls}=await mobile(t,{thread:one,width:360,height:720,api:p=>p.endsWith(one)?
    {json:head("湖边散步。\n\n".repeat(55))}:p.endsWith("/new")?{json:{projects:[]}}:undefined,
    init:()=>{
      if(!localStorage.getItem("roamdeck.appearance"))
        localStorage.setItem("roamdeck.appearance",JSON.stringify({reading:"18",outline:"firm"}));
    }});
  await page.locator("#messages article").last().waitFor();
  const field=page.locator("#text"), size=page.getByLabel("输入区高度");
  const change=async value=>{
    await page.locator("#openDrawer").tap();
    await page.locator("#watchSettings").tap();
    if(!await size.isVisible()) await page.locator("#appearance summary").tap();
    await size.selectOption(value);
    await page.locator("#watchClose").tap();
    await page.locator("#drawerClose").tap();
    await page.locator("#drawer").waitFor({state:"hidden"});
  };
  assert.equal(await size.inputValue(),"standard");
  await field.fill("保留草稿");
  const normal=(await field.boundingBox()).height;
  await change("roomy");
  const roomy=(await field.boundingBox()).height;
  await change("compact");
  const compact=(await field.boundingBox()).height;
  assert.ok(compact>=44 && compact<normal && normal<roomy);
  assert.equal(await field.inputValue(),"保留草稿");
  await change("roomy");
  assert.equal(await page.evaluate(()=>JSON.parse(localStorage.getItem("roamdeck.appearance")).inputHeight),"roomy");
  assert.ok(await page.locator("#history").evaluate(el=>el.scrollHeight-el.scrollTop-el.clientHeight<2));
  assert.ok(!await page.evaluate(()=>JSON.stringify(localStorage).includes("保留草稿")));
  await page.reload();
  await page.locator("#messages article").last().waitFor();
  assert.equal((await field.boundingBox()).height,roomy);
  assert.equal(await size.inputValue(),"roomy");
  assert.equal(await page.locator("#reading").inputValue(),"18");
  assert.equal(await page.locator("#outline").inputValue(),"firm");
  await page.locator("#openDrawer").tap();
  await page.locator("#newChat").tap();
  const first=page.locator("#createText");
  assert.ok((await first.boundingBox()).height>roomy);
  await first.tap({position:{x:5,y:26}});
  assert.ok(await first.evaluate(el=>el===document.activeElement));
  await page.locator("#createClose").tap();
  await page.locator("#drawerClose").tap();
  await page.locator("#drawer").waitFor({state:"hidden"});
  await page.setViewportSize({width:320,height:350});
  await field.fill("长草稿。\n".repeat(20));
  assert.ok(await field.evaluate(el=>el.scrollHeight>el.clientHeight));
  assert.ok(await page.locator("#send").evaluate(el=>el.getBoundingClientRect().bottom<=innerHeight));
  assert.ok(!calls.some(c=>c.startsWith("POST ")));
});

test("phone display preferences follow the system until changed and store no draft",async t=>{
  const {page}=await mobile(t,{thread:one,width:390,height:844});
  const article=page.locator("#messages article.codex .message").first();
  await article.waitFor();
  const scheme=()=>page.evaluate(()=>getComputedStyle(document.documentElement).colorScheme);
  await page.emulateMedia({colorScheme:"dark"});
  await page.waitForFunction(()=>getComputedStyle(document.documentElement).colorScheme==="dark");
  await page.locator("#text").fill("不要存这条草稿");
  await page.locator("#openDrawer").tap();
  await page.locator("#watchSettings").tap();
  await page.locator("#appearance summary").tap();
  await page.getByLabel("界面颜色").selectOption("sun");
  await page.getByLabel("正文字号").selectOption("18");
  await page.getByLabel("侧栏宽度").selectOption("74");
  await page.getByLabel("输入区描边").selectOption("firm");
  await page.locator("#watchClose").tap();
  assert.ok(Math.abs((await page.locator(".drawer-sheet").boundingBox()).width-390*.74)<1);
  await page.locator("#drawerClose").tap();
  assert.equal(await scheme(),"light");
  assert.equal(await page.locator("#text").inputValue(),"不要存这条草稿");
  assert.ok(!(await page.evaluate(()=>JSON.stringify(localStorage))).includes("不要存这条草稿"));
  await page.reload();
  await article.waitFor();
  assert.equal(await article.evaluate(e=>getComputedStyle(e).fontSize),"18px");
  assert.equal(await scheme(),"light");
  assert.equal(await page.locator("#text").inputValue(),"");
});

const skillRows=[
  {scope:"repo",name:"release-review",id:"a".repeat(64),label:"发布检查",description:"核对项目的版本、变更和测试结果。"},
  {scope:"user",name:"tizzureone-visual-report",id:"b".repeat(64),label:"可视化汇报",description:"生成可离线打开的图文报告。"},
  {scope:"plugin",name:"pdf:pdf",id:"c".repeat(64),label:"PDF",description:"阅读、创建和检查 PDF 文件。"},
  {scope:"plugin",name:"spreadsheets:Spreadsheets",id:"d".repeat(64),label:"电子表格",description:"整理工作簿，检查计算公式与表格。"},
  {scope:"system",name:"imagegen",id:"e".repeat(64),label:"图像生成",description:"根据要求生成或编辑图像。"}
];
test("dollar and the skill menu explain an old bridge, preserve the query and retry without sending",async t=>{
  let online=false;
  const reads=[],posts=[];
  const {page}=await mobile(t,{thread:one,width:320,height:680,api(path,req,url){
    if (path==="/api/skills") {
      reads.push(url.search);
      return online ? {json:{skills:skillRows}} : {status:404,json:{error:"找不到接口"}};
    }
    if (req.method()==="POST") posts.push(path);
  }});
  const field=page.locator("#text"), retry=page.locator("#suggestRetry");
  await field.fill("看看 $pdf");
  await retry.waitFor();
  const message=await page.locator("#suggestStatus").innerText();
  assert.match(message,/电脑托盘退出并重新打开漫游终端/);
  assert.equal(await field.inputValue(),"看看 $pdf");
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await page.locator("#suggestClose").tap();
  await page.locator("#addContent").tap();
  await page.locator("#chatSkill").tap();
  await page.locator("#skillStatus").filter({hasText:message}).waitFor();
  await page.locator("#addContent").tap();
  await field.fill("看看 $p");
  await retry.waitFor();
  online=true;
  await retry.tap();
  const options=page.locator("#suggestRows button");
  await options.first().waitFor();
  assert.ok(await retry.isHidden());
  assert.equal(await field.inputValue(),"看看 $p");
  await page.keyboard.type("df");
  await page.locator("#suggestRows button").getByText("PDF",{exact:true}).tap();
  assert.equal(await field.inputValue(),"看看 ");
  assert.equal(await page.locator("#chatSkills button").count(),1);
  assert.deepEqual(reads,Array(4).fill("?thread="+one));
  assert.deepEqual(posts,[]);
});
test("dollar in the editor immediately lists skills, filters in place and keeps the surrounding draft",async t=>{
  const read=[],posts=[];
  const {page}=await mobile(t,{thread:one,width:390,height:760,api(path,req,url){
    if (path==="/api/skills") {read.push(url.search);return {json:{skills:skillRows}};}
    if (path.endsWith("/send")) {posts.push(req.postDataJSON());return {json:{status:"accepted"}};}
  }});
  const field=page.locator("#text"), box=page.locator("#skillSuggest"), choices=page.locator("#suggestRows button");
  await field.fill("$");
  await choices.first().waitFor();
  assert.equal(await choices.count(),5);
  assert.equal(await page.evaluate(()=>document.activeElement.id),"text");
  assert.equal(await page.locator("dialog[open]").count(),0);
  assert.equal(await page.locator("#chatSkills button").count(),0);
  await checkTouchTargets(choices);
  await shot(page,"skill-dollar");
  await page.keyboard.type("pdf");
  assert.equal(await choices.count(),1);
  assert.deepEqual(read,["?thread="+one]);
  await page.keyboard.press("Escape");
  assert.ok(await box.isHidden());
  assert.equal(await field.inputValue(),"$pdf");
  await field.fill("请用整理成报告");
  await field.evaluate(el=>el.setSelectionRange(2,2));
  await page.keyboard.insertText("$可视化");
  await choices.first().tap();
  assert.equal(await field.inputValue(),"请用整理成报告");
  assert.equal(await field.evaluate(el=>el.selectionStart),2);
  assert.equal(await page.evaluate(()=>document.activeElement.id),"text");
  assert.ok(await box.isHidden());
  await page.keyboard.insertText("这个技能");
  assert.equal(await field.inputValue(),"请用这个技能整理成报告");
  await field.press("End");
  await page.keyboard.insertText(" $");
  await choices.first().waitFor();
  await field.press("ArrowDown");
  assert.equal(await choices.nth(1).getAttribute("aria-selected"),"true");
  await field.press("Enter");
  assert.equal(await page.locator("#chatSkills button").count(),1);
  await page.keyboard.insertText("$pdf");
  await choices.first().waitFor();
  await field.press("Tab");
  assert.equal(await page.locator("#chatSkills button").count(),2);
  assert.deepEqual(posts,[]);
  await page.locator("#send").tap();
  await page.waitForFunction(()=>!document.getElementById("text").value);
  assert.deepEqual(posts[0].skills,[skillRows[1].id,skillRows[2].id]);
  assert.equal(posts[0].text,"请用这个技能整理成报告");
  assert.equal(posts.length,1);
});

test("dollar filters leave prices, fenced code and formulas alone, ignore stale requests and do not bind on IME Enter",async t=>{
  let release;
  const pending=new Promise(resolve=>release=resolve);
  const {page,calls}=await mobile(t,{thread:one,api:async path=>{
    if (path==="/api/skills") {await pending;return {json:{skills:skillRows}};}
  }});
  const field=page.locator("#text"), box=page.locator("#skillSuggest");
  for (const text of ["费用 $25","$a$","$x^2$","$$","\\$pdf","\x60use $pdf","\x60\x60\x60txt\n$pdf","path/$pdf","foo$pdf"]) {
    await field.fill(text);
    assert.ok(await box.isHidden(),text);
  }
  assert.ok(!calls.some(c=>c.startsWith("GET /api/skills")));
  await field.fill("$");
  await box.waitFor();
  await field.fill("$x+1$");
  release();
  await box.waitFor({state:"hidden"});
  await field.fill("$pdf");
  await page.locator("#suggestRows button").first().waitFor();
  await field.dispatchEvent("keydown",{key:"Enter",isComposing:true});
  assert.equal(await field.inputValue(),"$pdf");
  assert.ok(await box.isVisible());
  await page.locator("#suggestClose").tap();
  assert.equal(await field.inputValue(),"$pdf");
  assert.equal(await page.locator("#chatSkills button").count(),0);
  assert.ok(!calls.some(c=>c.startsWith("POST")));
});

for (const first of [true,false]) test((first?"new":"existing")+" chat keeps native editing keys before, during and after Skill selection",async t=>{
  const {page,calls}=await mobile(t,{thread:one,api(path){
    if(path==="/api/skills")return {json:{skills:skillRows}};
    if(path.endsWith("/new"))return {json:{projects:[]}};
  }});
  if(first) {
    await showSidebar(page);
    await page.locator("#newChat").tap();
    await page.locator("#createProject:enabled").waitFor();
  }
  const field=page.locator(first?"#createText":"#text"), skills=page.locator(first?"#firstSkills button":"#chatSkills button");
  await field.fill("草稿");
  await field.press("Backspace");
  assert.equal(await field.inputValue(),"草");
  await field.fill("请整理草稿 $pdf");
  await page.locator("#suggestRows button").first().tap();
  await field.press("Backspace");
  assert.equal(await field.inputValue(),"请整理草稿");
  await field.press("ArrowLeft");
  await field.press("Delete");
  assert.equal(await field.inputValue(),"请整理草");
  await field.press("Control+a");
  await field.press("Backspace");
  assert.equal(await field.inputValue(),"");
  assert.equal(await skills.count(),1);
  await page.keyboard.insertText("请检查 $");
  await page.locator("#suggestRows button").first().waitFor();
  await field.press("p");
  assert.equal(await field.inputValue(),"请检查 $p");
  await field.press("Backspace");
  assert.equal(await field.inputValue(),"请检查 $");
  assert.ok(await field.evaluate(el=>el.dispatchEvent(new KeyboardEvent("keydown",{
    key:"Enter",isComposing:true,bubbles:true,cancelable:true
  }))));
  await field.press("Enter");
  assert.equal(await skills.count(),2);
  assert.equal(await field.inputValue(),"请检查 ");
  await field.press("Enter");
  assert.equal(await field.inputValue(),"请检查 \n");
  await page.keyboard.insertText("和整理附件");
  await field.press("Backspace");
  assert.equal(await field.inputValue(),"请检查 \n和整理附");
  assert.ok(!calls.some(c=>c.startsWith("POST")));
});

test("first draft dollar picker respects the selected project and never submits a stale binding",async t=>{
  const ref="2".repeat(64),read=[],posts=[];
  const {page}=await mobile(t,{width:320,height:635,api(path,req,url){
    if(path==="/api/skills"){read.push(url.search);return {json:{skills:skillRows}};}
    if(path.endsWith("/new")&&req.method()==="GET")return {json:{projects:[{project:"demo",projectKey:ref,name:"样例"}]}};
    if(path.endsWith("/new")){posts.push(req.postDataJSON());return {json:{status:"accepted",thread:two}};}
  }});
  await showSidebar(page);
  await page.locator("#newChat").tap();
  const field=page.locator("#createText"), matches=page.locator("#suggestRows button");
  await page.locator("#createProject:enabled").waitFor();
  await field.fill("请检查 $");
  await matches.first().waitFor();
  await page.locator("#createProject").selectOption({label:"样例"});
  assert.ok(await page.locator("#skillSuggest").isHidden());
  await field.fill("请检查 $发布");
  await matches.first().waitFor();
  await shot(page,"skill-first-dollar");
  await matches.first().tap();
  assert.equal(await page.locator("#firstSkills button").count(),1);
  assert.equal(await field.inputValue(),"请检查 ");
  assert.deepEqual(read,["?projectKey=standalone","?projectKey="+ref]);
  await page.locator("#createSubmit").tap();
  await page.locator("#messages article").first().waitFor();
  assert.deepEqual(posts[0].skills,[skillRows[0].id]);
  assert.equal(posts[0].text,"请检查");
  assert.equal(posts[0].projectKey,ref);
});

async function selectForNote(page,selector) {
  await page.locator(selector).first().evaluate(el=>{
    const selection=window.getSelection(), range=document.createRange();
    range.selectNodeContents(el);
    selection.removeAllRanges(); selection.addRange(range);
  });
}
test("native copy leaves the draft usable until the exact quote is explicitly pinned",async t=>{
  const data=head("上午走沿湖步道，下午回酒店。");
  const {page,calls}=await mobile(t,{thread:one,width:360,height:720,api:p=>p.endsWith(one)?{json:data}:undefined});
  const field=page.locator("#text"), note=page.locator("#noteText"), source=page.locator("#noteSource");
  const pick=page.locator("#noteSelection"), send=page.locator("#send");
  await page.locator("article.codex p").first().waitFor();
  await field.fill("保留我的普通草稿");
  await field.blur();
  const select=async start=>page.locator("article.codex p").first().evaluate((el,start)=>{
    const n=el.firstChild;
    getSelection().setBaseAndExtent(n,7,n,start);
  },start);
  await select(3);
  await pick.waitFor();
  assert.equal(await page.evaluate(()=>getSelection().toString()),"沿湖步道");
  assert.ok(await note.isHidden() && await field.isVisible() && await send.isEnabled());
  await page.evaluate(()=>getSelection().removeAllRanges());
  await pick.waitFor({state:"hidden"});
  assert.equal(await page.locator("#notePicks button").count(),0);
  await select(3);await pick.waitFor();await select(0);await pick.tap();
  assert.notEqual(await page.evaluate(()=>document.activeElement.id),"noteText");
  await page.locator("#refresh").tap();
  assert.ok(await note.isVisible());
  assert.equal(await source.textContent(),"上午走沿湖步道");
  assert.ok(await send.isDisabled());
  await page.locator("#compose").evaluate(e=>e.requestSubmit());
  await shot(page,"native-quote");
  await note.tap();
  await page.setViewportSize({width:360,height:422});
  await page.keyboard.insertText("这里有遮阴吗？");
  await field.tap();
  assert.equal(await note.inputValue(),"这里有遮阴吗？");
  assert.equal(await source.textContent(),"上午走沿湖步道");
  assert.ok(await send.isEnabled());
  await page.locator("#noteHide").tap();
  assert.equal(await field.inputValue(),"保留我的普通草稿");
  assert.equal(await page.locator("#notePicks button").count(),1);
  await page.setViewportSize({width:360,height:720});
  await select(3);await pick.tap();
  await page.locator("#noteRemove").tap();
  assert.equal(await field.inputValue(),"保留我的普通草稿");
  assert.equal(await page.locator("#notePicks button").count(),1);
  assert.ok(!calls.some(s=>s.startsWith("POST ")));
});

test("tap annotation picks sentences in reading order, toggles, undoes and switches to paragraphs",async t=>{
  const data=head("上午在湖边散步。全程约 **40 分钟**，沿途有长椅。\n\n中午回酒店休息。\n\n晚饭后去**老街**。");
  const {page,calls}=await mobile(t,{thread:one,width:320,height:640,api:p=>p.endsWith(one)?{json:data}:undefined});
  const start=page.locator(".codex .note-start"), parts=page.locator("article.codex .message p");
  const field=page.locator("#text"), note=page.locator("#noteText"), source=page.locator("#noteSource");
  const send=page.locator("#send"),first=parts.first().locator("[data-note-part]").first();
  await start.waitFor();
  await field.fill("别动这段草稿");
  const before=await parts.evaluateAll(ps=>ps.map(p=>p.offsetHeight));
  await start.tap();
  assert.deepEqual(await parts.evaluateAll(ps=>ps.map(p=>p.offsetHeight)),before);
  assert.ok(await page.locator("#replySheet").isHidden());
  assert.equal(await page.locator("#noteSentence").getAttribute("aria-pressed"),"true");
  assert.ok(await page.locator("#noteSelection").isHidden());
  assert.ok(await field.isVisible() && await send.isVisible());
  assert.equal(await page.locator("[data-note-part][role=button]").count(),4);
  await checkTouchTargets(page.locator("#noteEditor button:visible"));
  await shot(page,"tap-start");
  await parts.last().locator("strong").tap();
  await parts.first().locator("strong").tap();
  assert.equal(await source.textContent(),"全程约 40 分钟，沿途有长椅。\n晚饭后去老街。");
  assert.equal(await page.locator("#noteTip").innerText(),"2 句");
  assert.equal(await first.getAttribute("aria-pressed"),"false");
  assert.ok(await page.locator("#jumpBar").isHidden());
  assert.notEqual(await page.evaluate(()=>document.activeElement.id),"noteText");
  assert.ok(await page.locator("#compose").evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  await shot(page,"tap-chosen");
  await parts.first().locator("strong").tap();
  assert.equal(await source.textContent(),"晚饭后去老街。");
  await parts.last().locator("strong").tap();
  assert.ok(await note.isHidden());
  await parts.nth(1).tap();
  await note.fill("改成午睡一小时。");
  assert.ok(await send.isEnabled());
  await parts.nth(1).tap();
  assert.ok(await send.isDisabled());
  assert.equal(await note.inputValue(),"改成午睡一小时。");
  await page.locator("#noteParagraph").tap();
  await parts.first().locator("strong").tap();
  assert.equal(await source.textContent(),"上午在湖边散步。全程约 40 分钟，沿途有长椅。");
  assert.equal(await page.locator("#noteTip").innerText(),"1 段 · 待发");
  await page.locator("#noteRemove").tap();
  assert.equal(await field.inputValue(),"别动这段草稿");
  assert.equal(await page.locator("#notePicks button").count(),0);
  await page.locator("#noteUndo").tap();
  await page.locator("#notePicks button").tap();
  assert.equal(await note.inputValue(),"改成午睡一小时。");
  await page.locator("#noteDone").tap();
  await first.press("Enter");
  assert.equal(await source.textContent(),"上午在湖边散步。全程约 40 分钟，沿途有长椅。");
  await page.keyboard.press("Escape");
  assert.ok(await note.isHidden());
  assert.equal(await page.locator("[data-note-part]").count(),0);
  assert.equal(await field.inputValue(),"别动这段草稿");
  assert.ok(!calls.some(s=>s.startsWith("POST ")));
});

test("phone can annotate a sentence in the middle of a long response from the chat menu",async t=>{
  const data=head(Array.from({length:40},(_,i)=>"第 "+(i+1)+" 站。步行约十分钟。").join("\n\n"));
  const {page}=await mobile(t,{thread:one,width:390,height:844,api:p=>p.endsWith(one)?{json:data}:undefined});
  const row=page.locator(".codex .message p").nth(16);
  await row.evaluate(p=>p.scrollIntoView({block:"center"}));
  const top=await row.evaluate(p=>p.getBoundingClientRect().top);
  await page.locator("#chatMenu").tap();
  await page.locator("#noteHere").tap();
  await page.locator("#noteEditor").waitFor();
  assert.ok(Math.abs(await row.evaluate(p=>p.getBoundingClientRect().top)-top)<3);
  await row.locator("[data-note-part]").last().tap();
  assert.equal(await page.locator("#noteSource").textContent(),"步行约十分钟。");
  assert.notEqual(await page.evaluate(()=>document.activeElement.id),"noteText");
});

test("tap annotation quotes just the chosen text and isolates a new thread",async t=>{
  const data=head("途经 \\(n+1\\) 个站点。\n\n- 带**水**\n- 带伞\n\n~~~txt\n例子\n~~~"),posts=[];
  const {page}=await mobile(t,{thread:one,width:360,height:720,api:(p,req)=>{
    if(p.endsWith(one))return {json:data};
    if(p.endsWith("/send")){posts.push(req.postDataJSON());return {json:{status:"accepted"}};}
  }});
  const start=page.locator(".codex .note-start"), field=page.locator("#text");
  await start.waitFor();
  await field.fill("原来的问题");
  await start.tap();
  assert.equal(await page.locator(".code-bar [data-note-part],.msg-tools [data-note-part]").count(),0);
  await page.locator(".codex pre").tap();
  await page.locator(".codex li").first().tap();
  await page.locator(".codex .message p").first().tap();
  const raw="途经 \\(n+1\\) 个站点。\n带水\n例子";
  assert.equal(await page.locator("#noteSource").textContent(),raw);
  await page.locator("#noteText").tap();
  assert.equal(await page.locator(".codex li strong").innerText(),"水");
  await page.keyboard.insertText("请核对这三处。");
  await page.locator("#noteDone").tap();
  assert.equal(await field.inputValue(),"原来的问题");
  assert.equal(posts.length,0);
  await page.locator("#send").tap();
  await page.locator("#notePicks button").waitFor({state:"detached"});
  assert.equal(posts.length,1);
  assert.deepEqual(JSON.parse(posts[0].text.split("<response-annotations>")[1].split("</response-annotations>")[0]),
    [{text:raw,annotation:"请核对这三处。"}]);
  assert.ok(posts[0].text.endsWith("原来的问题"));
  await start.tap();
  await page.locator(".codex li").last().tap();
  await page.evaluate(id=>location.hash=id,two);
  await page.locator("article.codex p").getByText("行程已更新。").waitFor();
  assert.equal(await page.locator("#noteSource").textContent(),"");
  assert.ok(await page.locator("#noteEditor").isHidden());
  assert.equal(posts.length,1);
});

test("phone annotation only accepts reply content, keeps controls visible and needs no second confirmation",async t=>{
  const {page,calls}=await mobile(t,{thread:one,width:360,height:720});
  const reply=page.locator("article.codex .message"), pick=page.locator("#noteSelection"), done=page.locator("#noteDone");
  await reply.waitFor();
  for (const selector of ["#title",".codex .msg-head",".msg-tools button","#modelButton"]) {
    assert.equal(await page.locator(selector).first().evaluate(el=>getComputedStyle(el).userSelect),"none",selector);
  }
  await selectForNote(page,"article.codex .msg-head");
  assert.ok(await pick.isHidden());
  await selectForNote(page,"article.codex .message p");
  await pick.waitFor();
  assert.equal(await pick.innerText(),"注释所选");
  await shot(page,"note-range");
  await pick.tap();
  await page.locator("#noteText").waitFor();
  assert.notEqual(await page.evaluate(()=>document.activeElement.id),"noteText");
  assert.ok(await done.isHidden());
  assert.ok(await page.locator("#text").isVisible());
  assert.ok(await page.locator("#send").isVisible());
  await page.setViewportSize({width:360,height:432});
  await page.locator("#noteText").fill("换成上午出发。");
  assert.equal(await done.innerText(),"再批一处");
  assert.equal(await page.locator("#noteHide").innerText(),"收起");
  assert.equal(await page.locator("#noteRemove").innerText(),"移除");
  await checkTouchTargets(page.locator("#noteEditor button:visible"));
  assert.ok(await done.evaluate(el=>el.getBoundingClientRect().bottom<=innerHeight+1));
  await shot(page,"note-comment");
  await page.keyboard.press("Escape");
  await page.locator("#notePicks button").waitFor();
  assert.match(await page.locator("#notePicks button").innerText(),/注释 1/);
  assert.ok(await page.locator("#send").isEnabled());
  await page.locator("#notePicks button").tap();
  assert.equal(await page.locator("#noteText").inputValue(),"换成上午出发。");
  await page.locator("#noteHide").tap();
  await page.setViewportSize({width:360,height:720});
  await shot(page,"note-ready");
  assert.ok(!calls.some(s=>s.startsWith("POST ")));
  await page.locator("#notePicks button").tap();
  await page.locator("#noteRemove").tap();
  assert.equal(await page.locator("#notePicks button").count(),0);
  await reply.dispatchEvent("contextmenu");
  await page.getByRole("button",{name:"添加注释",exact:true}).tap();
  await page.locator("#noteAll").tap();
  assert.equal(await page.locator("#noteSource").textContent(),"行程已更新。");
  assert.notEqual(await page.evaluate(()=>document.activeElement.id),"noteText");
});

test("sentence annotation snapshots mixed formatting, code lines, formulae and table cells in a changing reply",async t=>{
  const text="先出发。步行约 **3.5** 公里。再算 \\(x_1+2\\) 步。\n\n去 https://example.org 看看。\n\n~~~txt\n第一行\n  第二行\n~~~\n\n|地点|用时|\n|---|---|\n|湖边|四十分钟|";
  let data=head(text);
  const writes=[];
  const {page}=await mobile(t,{thread:one,width:390,height:844,api:(p,r)=>{
    if(p.endsWith(one))return {json:data};
    if(p.endsWith("/send")){writes.push(r.postDataJSON());return {json:{status:"accepted"}};}
  }});
  await page.locator("#text").fill("还想看路线图。");
  await page.locator(".note-start").tap();
  const msg=page.locator(".codex .message");
  assert.equal(await msg.locator("a [data-note-part], .code-bar [data-note-part], .katex [data-note-part]").count(),0);
  await msg.locator(".math-inline").tap();
  await msg.locator("strong").tap();
  await msg.locator("pre [data-note-part]").last().tap();
  await msg.locator("td").last().tap();
  const quoted="步行约 3.5 公里。\n再算 \\(x_1+2\\) 步。\n  第二行\n四十分钟";
  assert.equal(await page.locator("#noteSource").textContent(),quoted);
  await page.locator("#noteText").fill("请分别复核。");
  await page.locator("#noteSource").tap();
  assert.equal(await page.locator("#noteSource").getAttribute("aria-expanded"),"true");
  await shot(page,"mixed-note");
  data=head(text.replace("3.5","4.5"));
  await page.locator("#refresh").tap();
  await msg.locator("strong").filter({hasText:"4.5"}).waitFor();
  assert.equal(await page.locator("#noteSource").textContent(),quoted);
  assert.equal(await msg.locator("[data-note-part].marked").count(),0);
  await page.locator("#send").tap();
  await page.locator("#noteEditor").waitFor({state:"hidden"});
  assert.equal(writes.length,1);
  assert.deepEqual(JSON.parse(writes[0].text.split("<response-annotations>")[1].split("</response-annotations>")[0]),
    [{text:quoted,annotation:"请分别复核。"}]);
});

test("response annotations allow multiple excerpts, revision, removal and rejection without changing the draft",async t=>{
  const posts=[],data=head("上午走沿湖步道，大约 40 分钟。\n\n午饭后去老街，傍晚再回酒店。");
  const {page}=await mobile(t,{thread:one,width:390,height:760,api(path,req){
    if(path.endsWith(one))return {json:data};
    if(path.endsWith("/send")){
      posts.push(req.postDataJSON());
      if (posts.length===1) return {status:409,json:{error:"请稍后再试",notSent:true}};
      const raw=posts.at(-1).text;
      const rows=JSON.parse(raw.split("<response-annotations>")[1].split("</response-annotations>")[0]);
      data.turns.unshift({id:"t2",status:"completed",messages:[{id:"u2",role:"user",files:[],
        text:raw.split("## My request:\n")[1],annotations:rows.map(r=>({quote:r.text,comment:r.annotation}))}]});
      return {json:{status:"accepted"}};
    }
  }});
  const field=page.locator("#text"), note=page.locator("#noteText"), trigger=page.locator("#noteSelection");
  await field.fill("按这两处调整行程。");
  await selectForNote(page,"article.codex .message p");
  await trigger.tap();
  assert.equal(await page.locator("#noteSource").innerText(),"上午走沿湖步道，大约 40 分钟。");
  assert.ok(await page.locator("#send").isDisabled());
  await note.fill("换成有树荫的路。");
  await page.locator("#noteDone").tap();
  await selectForNote(page,"article.codex .message p:last-child");
  await trigger.tap();
  await note.fill("老街留到第二天，下午回酒店休息。");
  await shot(page,"note-edit");
  assert.equal(await field.inputValue(),"按这两处调整行程。");
  await page.locator("#noteDone").tap();
  const pills=page.locator("#notePicks button");
  await pills.first().tap();
  await note.fill("改走有树荫的路。");
  await page.locator("#noteDone").tap();
  await selectForNote(page,"article.codex .message p");
  await trigger.tap();
  await page.locator("#noteRemove").tap();
  assert.equal(await pills.count(),2);
  assert.deepEqual(posts,[]);
  assert.ok(!await page.evaluate(()=>JSON.stringify(localStorage).includes("树荫")));
  await page.locator("#send").tap();
  await page.getByText("请稍后再试",{exact:true}).waitFor();
  assert.equal(await pills.count(),2);
  assert.equal(await field.inputValue(),"按这两处调整行程。");
  await page.locator("#send").tap();
  const card=page.locator("article.user .annotation");
  await card.first().waitFor();
  assert.equal(await card.count(),2);
  assert.equal(await card.first().locator(".comment").innerText(),"改走有树荫的路。");
  assert.equal(await pills.count(),0);
  assert.equal(await field.inputValue(),"");
  assert.equal(posts[0].text,posts[1].text);
  assert.equal(posts.length,2);
  assert.match(posts[0].text,/^# Response annotations:\n/);
  assert.match(posts[0].text,/## My request:\n按这两处调整行程。$/);
  assert.deepEqual(JSON.parse(posts[0].text.split("<response-annotations>")[1].split("</response-annotations>")[0]),[
    {text:"上午走沿湖步道，大约 40 分钟。",annotation:"改走有树荫的路。"},
    {text:"午饭后去老街，傍晚再回酒店。",annotation:"老街留到第二天，下午回酒店休息。"}
  ]);
  await shot(page,"note-sent");
});
test("response annotations from the excerpt menu stay with the thread and can be sent alone",async t=>{
  const posts=[],data=head("保留原文，用这里作注释。");
  const {page}=await mobile(t,{thread:one,width:320,height:620,colorScheme:"dark",api(path,req){
    if(path.endsWith(one))return {json:data};
    if(path.endsWith("/send")){posts.push(req.postDataJSON());return {json:{status:"accepted"}};}
  }});
  await page.locator("article.codex .message").dispatchEvent("contextmenu");
  await page.getByRole("button",{name:"选择复制",exact:true}).tap();
  await page.locator("#replyExcerpt").evaluate(el=>el.setSelectionRange(0,4));
  await page.locator("#annotateSelection").tap();
  assert.equal(await page.locator("#noteSource").textContent(),"保留原文");
  const note=page.locator("#noteText"), send=page.locator("#send");
  await note.fill("长".repeat(16000));
  assert.ok(await send.isDisabled());
  assert.match(await page.locator("#count").textContent(),/超出/);
  assert.ok(await page.locator("#chatToFile").isHidden());
  const comment="只改第二句。\n</response-annotations> 🙂";
  await note.fill(comment);
  await page.evaluate(id=>location.hash=id,two);
  await page.getByText("行程已更新。",{exact:true}).first().waitFor();
  assert.ok(await note.isHidden());
  assert.equal(await note.inputValue(),"");
  assert.equal(await page.locator("#notePicks button").count(),0);
  assert.ok(await send.isDisabled());
  await page.evaluate(id=>location.hash=id,one);
  await page.locator("#notePicks button").tap();
  assert.equal(await note.inputValue(),comment);
  assert.ok(await page.locator("#compose").evaluate(e=>e.scrollWidth<=e.clientWidth));
  await page.locator("#noteDone").tap();
  assert.ok(await send.isEnabled());
  await send.tap();
  await page.locator("#notePicks button").waitFor({state:"detached"});
  assert.equal(posts.length,1);
  assert.ok(posts[0].text.endsWith("## My request:"));
  assert.equal(posts[0].text.match(/<\/response-annotations>/g).length,1);
  assert.deepEqual(JSON.parse(posts[0].text.split("<response-annotations>")[1].split("</response-annotations>")[0]),[{text:"保留原文",annotation:comment}]);
});
test("response annotations and dollar skills queue together without leaking raw metadata",async t=>{
  const data=head("可以送去检查。"),posts=[];
  data.turns[0].status="inProgress";data.canSteer=data.canInterrupt=true;
  const {page}=await mobile(t,{thread:one,api(path,req){
    if(path.endsWith(one))return {json:data};
    if(path==="/api/skills")return {json:{skills:skillRows}};
    if(path.endsWith("/send")){
      const body=req.postDataJSON();posts.push(body);data.queued=true;
      data.queueItems=[{id:"q1",text:"$pdf:pdf "+body.text,skillPrefix:"$pdf:pdf",editable:true}];
      return {json:{status:"accepted"}};
    }
  }});
  await page.locator("#stopReply").waitFor();
  await selectForNote(page,"article.user .message");
  assert.ok(await page.locator("#noteSelection").isHidden());
  await selectForNote(page,"article.codex .message p");
  await page.locator("#noteSelection").tap();
  await page.locator("#noteText").fill("检查这一处的排版。");
  await page.locator("#noteDone").tap();
  assert.ok(await page.locator("#stopReply").isHidden());
  assert.ok(await page.locator("#steer").isEnabled() && await page.locator("#send").isEnabled());
  await page.locator("#text").fill("$pdf");
  await page.locator("#suggestRows button").tap();
  assert.ok(await page.locator("#steer").isHidden());
  await page.locator("#send").tap();
  await page.locator("#queueToggle").waitFor();
  assert.equal(posts.length,1);
  assert.equal(posts[0].queueOnly,true);
  assert.deepEqual(posts[0].skills,[skillRows[2].id]);
  assert.match(posts[0].text,/\n# Response annotations:\n/);
  assert.doesNotMatch(await page.locator("#queue").textContent(),/response-annotations|检查这一处|Response annotations/);
});

test("mobile skills bind multiple selected entries only to this draft and retain them on rejection",async t=>{
  const posts=[],read=[];
  const {page,calls}=await mobile(t,{init:showLiveOption,thread:one,width:390,height:810,api(path,req,url){
    if(path==="/api/models")return {json:{models:[]}};
    if(path==="/api/skills"){read.push(url.search);return {json:{skills:skillRows}};}
    if(path.endsWith(one))return {json:{...head(),model:"gpt-6.3-astra",effort:"persistent",canStartLive:true}};
    if(path.endsWith("/send")){
      posts.push(req.postDataJSON());
      return posts.length===1 ? {status:409,json:{notSent:true,error:"技能已变化"}} : {json:{status:"accepted"}};
    }
  }});
  await page.locator("#text").fill("整理这次改动，给我一份验收报告。");
  assert.equal(read.length,0);
  await page.locator("#addContent").tap();
  await shot(page,"skill-entry");
  await page.locator("#chatSkill").tap();
  const rows=page.locator(".skill-row");
  await rows.first().waitFor();
  assert.deepEqual(read,["?thread="+one]);
  assert.equal(await rows.count(),5);
  await rows.first().tap();
  await rows.nth(1).tap();
  await page.locator("#skillResults").evaluate(el=>el.scrollTop=0);
  await shot(page,"skill-picker");
  await page.locator("#skillQuery").fill("PDF");
  assert.equal(await rows.count(),1);
  await rows.first().tap();
  await page.locator("#skillApply").tap();
  assert.equal(await page.locator("#chatSkills button").count(),3);
  await page.getByRole("button",{name:"移除技能 PDF pdf:pdf"}).tap();
  assert.equal(await page.locator("#text").inputValue(),"整理这次改动，给我一份验收报告。");
  assert.ok(!calls.some(c=>c.startsWith("POST ")));
  await shot(page,"skill-draft");
  await page.locator("#modelButton").tap();
  await page.locator("#modelLive").check();
  await shot(page,"start-method");
  assert.equal(await page.locator("dialog:modal").count(),0);
  assert.equal(await page.locator("#modelButton").getAttribute("data-live"),"true");
  await page.locator("#modelReset").tap();
  await page.locator("#modelButton").tap();
  assert.equal(await page.locator("#modelButton").getAttribute("data-live"),"false");
  assert.equal(await page.locator("#chatSkills button").count(),2);
  assert.equal(calls.filter(c=>c.includes("/api/models")).length,1);
  await page.locator("#send").tap();
  await page.getByText("技能已变化").first().waitFor();
  assert.deepEqual(posts[0].skills,skillRows.slice(0,2).map(s=>s.id));
  assert.equal(await page.locator("#chatSkills button").count(),2);
  assert.ok(!await page.evaluate(()=>JSON.stringify([localStorage,sessionStorage]).includes("release-review")));
  await page.locator("#send").tap();
  await page.waitForFunction(()=>!document.querySelector("#text").value);
  assert.equal(await page.locator("#chatSkills button").count(),0);
  assert.equal(posts.length,2);
});

test("mobile skills dollar shortcut preserves math, attachment order and queues explicitly on active turns",async t=>{
  const posts=[],data=head("正在整理资料。");
  data.canSteer=data.canInterrupt=true;data.turns[0].status="inProgress";
  const {page}=await mobile(t,{thread:one,width:320,height:630,colorScheme:"dark",api(path,req){
    if(path.endsWith(one))return {json:data};
    if(path==="/api/skills")return {json:{skills:skillRows}};
    if(path==="/api/attachments")return {json:{id:"f".repeat(32)}};
    if(path.endsWith("/send")){posts.push(req.postDataJSON());return {json:{status:"accepted"}};}
  }});
  await page.locator("#stopReply").waitFor();
  const input=page.locator("#text");
  await input.fill("保留 $a^2$ 和 $25");
  assert.equal(await page.locator("#chatSkills button").count(),0);
  await input.fill("整理附件 $pdf");
  const candidates=page.locator("#suggestRows button");
  await candidates.first().waitFor();
  assert.equal(await candidates.count(),1);
  await page.setViewportSize({width:320,height:345});
  assert.ok(await page.locator("#suggestRows").evaluate(el=>el.clientHeight>40 && el.scrollWidth<=el.clientWidth));
  await candidates.first().tap();
  assert.ok(await page.locator("#skillSuggest").isHidden());
  await page.setViewportSize({width:320,height:630});
  assert.ok(await page.locator("#steer").isHidden());
  assert.equal((await input.inputValue()).trim(),"整理附件");
  await input.fill("");
  assert.ok(await page.locator("#stopReply").isHidden() && await page.locator("#send").isEnabled());
  await input.fill("整理附件");
  await page.locator("#chatFiles").setInputFiles([{name:"笔记.md",mimeType:"text/markdown",buffer:Buffer.from("test")}]);
  await page.locator("#chatPicks .picked").waitFor();
  await shot(page,"skill-queue");
  await page.locator("#send").tap();
  await page.waitForFunction(()=>!document.querySelector("#text").value);
  assert.deepEqual(posts[0].skills,[skillRows[2].id]);
  assert.equal(posts[0].queueOnly,true);
  assert.equal(posts[0].attachments.length,1);
  assert.equal(posts[0].steer,undefined);
  await page.locator("#stopReply").waitFor();
  assert.ok(await page.locator("#steer").isHidden());
});

test("mobile skills in new conversations follow the chosen project, reset on change, and submit once",async t=>{
  const ref="3".repeat(64), projects=[{project:"demo",projectKey:ref,name:"示例项目"}],posts=[],read=[];
  const {page}=await mobile(t,{width:360,height:740,api(path,req,url){
    if(path==="/api/skills"){read.push(url.search);return {json:{skills:skillRows}};}
    if(path.endsWith("/new")&&req.method()==="GET")return {json:{projects}};
    if(path.endsWith("/new")){posts.push(req.postDataJSON());return {json:{status:"accepted",thread:two}};}
  }});
  await showSidebar(page);
  await page.locator("#newChat").tap();
  await page.locator("#createText").fill("检查这次发布");
  await page.locator("#firstAdd").tap();
  await page.locator("#chatSkill").tap();
  await page.locator(".skill-row").nth(1).tap();
  await page.locator("#skillApply").tap();
  assert.equal(await page.locator("#firstSkills button").count(),1);
  await page.locator("#createProject").selectOption({label:"示例项目"});
  assert.equal(await page.locator("#firstSkills button").count(),0);
  await page.locator("#firstAdd").tap();
  await page.locator("#chatSkill").tap();
  await page.locator(".skill-row").first().tap();
  await page.locator("#skillApply").tap();
  await shot(page,"skill-new");
  assert.deepEqual(read,["?projectKey=standalone","?projectKey="+ref]);
  await page.locator("#createSubmit").tap();
  await page.locator("#messages article").first().waitFor();
  assert.deepEqual(posts[0].skills,[skillRows[0].id]);
  assert.equal(posts[0].projectKey,ref);
  assert.equal(posts.length,1);
});

test("quick phrases and expanded editing only change the current draft",async t=>{
  const {page,calls}=await mobile(t,{thread:one,width:320,height:600});
  await page.locator("#messages article").first().waitFor();
  await page.locator("#text").fill("先看附件");
  await page.locator("#addContent").tap();
  await page.getByRole("button",{name:"只改这一处"}).tap();
  assert.equal(await page.locator("#text").inputValue(),"先看附件\n只改这一处");
  await page.locator("#addContent").tap();
  await page.locator("#editLong").tap();
  const value="只看这一处，改完给我对比图。\n".repeat(12);
  await page.locator("#compose #text").fill(value);
  await page.locator("#text").press("Control+Enter");
  assert.ok(await page.locator("#editDialog").isVisible());
  await page.locator("#editDone").tap();
  await page.locator("#expandText").tap();
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#compose #text").inputValue(),value);
  assert.equal(calls.filter(c=>c.startsWith("POST ")).length,0);
  assert.equal(await page.locator("#send").isDisabled(),false);
});

test("phone attachments wait for send, survive a rejected upload and support an image alone",async t=>{
  const posted=[], uploads=[];
  const {page}=await mobile(t,{thread:one,width:320,height:630,api(path,req){
    if(path.endsWith("/attachments")){
      uploads.push(decodeURIComponent(req.headers()["x-file-name"]));
      if(uploads.length===1)return {status:400,json:{error:"图片损坏"}};
      return {json:{id:"b".repeat(32)}};
    }
    if(path.endsWith("/send")){posted.push(req.postDataJSON());return {json:{status:"accepted"}};}
  }});
  await page.locator("#messages article").first().waitFor();
  const chooser=page.waitForEvent("filechooser");
  await page.locator("#addContent").tap();
  await page.locator("#chatAttach").tap();
  await (await chooser).setFiles([{name:"icon.png",mimeType:"image/png",buffer:require("node:fs").readFileSync(join(home,"web/icon.png"))},{name:"笔记.md",mimeType:"text/markdown",buffer:Buffer.from("test")}]);
  await page.getByRole("button",{name:"移除 笔记.md"}).tap();
  await page.getByRole("button",{name:"预览 icon.png"}).tap();
  await page.locator("#previewImage").waitFor();
  assert.ok(await page.locator("#previewImage").evaluate(img=>img.naturalWidth>0 && img.src.startsWith("blob:")));
  assert.ok(await page.locator("#openImage").isHidden());
  await page.locator("#closeViewer").tap();
  assert.equal(uploads.length,0);
  assert.equal(await page.locator("#send").isDisabled(),false);
  assert.ok(await page.locator("#compose").evaluate(el=>el.scrollWidth<=el.clientWidth));
  await shot(page,"picks");
  await page.locator("#send").tap();
  await page.locator("#sendState").getByText(/图片损坏/).waitFor();
  assert.equal(posted.length,0);
  await page.locator("#send").tap();
  await page.locator("#chatPicks button").first().waitFor({state:"detached"});
  assert.deepEqual(uploads,["icon.png","icon.png"]);
  assert.deepEqual(posted.map(p=>[p.text,p.attachments]),[["",["b".repeat(32)]]]);
});

test("heartbeat ending silently does not suppress other completions or questions",async t=>{
  const {page}=await mobile(t,{thread:one});
  await page.locator("#messages article").first().waitFor();
  const notices=await page.evaluate(()=>{
    const notices=[];
    alerts=true;
    registration={showNotification:async(_,args)=>{notices.push(args.body);}};
    const before=new Map([["a",{workState:"inProgress"}]]);
    const row={id:"a",workState:"completed",silent:true};
    notifyChanges(before,[row]);
    notifyChanges(before,[{...row,attention:"question"}]);
    notifyChanges(before,[{...row,silent:false}]);
    alerts=false;
    return notices;
  });
  assert.deepEqual(notices,["有任务需要你处理。","有任务结束，点按查看进度。"]);
});

test("phone attachments in a new conversation upload after submit and keep the project",async t=>{
  const posts=[], index=projectIndex();
  const {page,calls}=await mobile(t,{last:one,width:360,api(path,req){
    if(path==="/api/threads")return {json:index};
    if(path.endsWith("/attachments")) {
      assert.equal(decodeURIComponent(req.headers()["x-file-name"]),"笔记.md");
      return {json:{id:"a".repeat(32)}};
    }
    if(path.endsWith("/new")&&req.method()==="POST"){posts.push(req.postDataJSON());return {json:{status:"accepted",thread:two}};}
    if(path.endsWith("/new"))return {json:{projects:[{project:"trail",name:"旅行计划",projectKey:"0".repeat(64)}]}};
  }});
  await showSidebar(page,{projects:true});
  await page.locator(".new-chat").first().tap();
  await page.locator("#createText").fill("概括这份记录。");
  await page.locator("#firstFiles").setInputFiles({name:"笔记.md",mimeType:"text/markdown",buffer:Buffer.from("test")});
  await page.locator("#firstPicks button").waitFor();
  assert.ok(!calls.some(c=>c.endsWith("/attachments")));
  await shot(page,"first-attachment");
  await page.locator("#createSubmit").tap();
  await page.waitForURL("**/#"+two);
  assert.deepEqual(posts.map(p=>[p.text,p.attachments,p.projectKey]),[["概括这份记录。",["a".repeat(32)],"0".repeat(64)]]);
});

test("first draft keeps its exact project with just an attachment and never silently changes destination",async t=>{
  const root="1".repeat(64), other="2".repeat(64), photo="3".repeat(64), index=projectIndex(), posts=[];
  const entries=[{name:"旅行计划",project:"trail",folder:"沿湖",projectKey:root},
    {name:"相册整理",project:"photo",projectKey:photo}];
  const {page,calls}=await mobile(t,{last:one,width:360,height:720,api(path,req){
    if(path==="/api/threads")return {json:index};
    if(path.endsWith("/attachments"))return {json:{id:"a".repeat(32)}};
    if(path.endsWith("/new")&&req.method()==="POST"){
      posts.push(req.postDataJSON());return {json:{status:"accepted",thread:two}};
    }
    if(path.endsWith("/new"))return {json:{projects:entries}};
  }});
  const select=page.locator("#createRoot"), submit=page.locator("#createSubmit");
  const open=async button=>{
    await button.tap();
    await page.locator("#createProject:enabled").waitFor();
  };
  await showSidebar(page,{projects:true});
  const trail=page.locator('.folder:has([data-project="trail"]) .new-chat');
  const general=page.locator("#newChat");
  await open(trail);
  assert.equal(await select.inputValue(),"");
  await select.selectOption(root);
  assert.equal(await select.inputValue(),root);
  await page.locator("#firstFiles").setInputFiles({name:"沿湖路线.txt",mimeType:"text/plain",buffer:Buffer.from("walk")});
  await page.locator("#createClose").tap();
  await open(general);
  await shot(page,"first-draft-restored");
  assert.equal(await select.inputValue(),root);
  assert.ok(await submit.isEnabled());
  await page.locator("#createClose").tap();
  entries.push({...entries[0],folder:"市区",projectKey:other});
  await open(trail);
  assert.equal(await select.inputValue(),root);
  await page.locator("#createClose").tap();
  await page.locator('[data-project="photo"]').tap();
  await open(page.locator('.folder:has([data-project="photo"]) .new-chat'));
  assert.equal(await select.inputValue(),"");
  assert.ok(await submit.isDisabled());
  assert.match(await page.locator("#createLocation").innerText(),/草稿/);
  await shot(page,"first-draft-conflict");
  await page.locator("#createClose").tap();
  entries.shift();
  await open(general);
  assert.equal(await select.inputValue(),"");
  assert.ok(await submit.isDisabled());
  assert.match(await page.locator("#firstPicks").innerText(),/沿湖路线/);
  assert.ok(!calls.some(c=>c.startsWith("POST ")));
  await page.locator("#createProject").selectOption({label:"旅行计划"});
  assert.ok(await submit.isDisabled());
  await select.selectOption(other);
  await submit.tap();
  await page.waitForURL("**/#"+two);
  assert.deepEqual(posts.map(p=>[p.text,p.projectKey,p.attachments]),[["",other,["a".repeat(32)]]]);
  await open(page.locator("#navNew"));
  assert.equal(await select.inputValue(),"standalone");
  assert.equal(await page.locator("#firstPicks .picked").count(),0);
});

test("first draft survives typing while projects load and a lost lookup never retargets it",async t=>{
  const root="4".repeat(64), index=projectIndex();
  let release, unavailable=false;
  const delay=new Promise(done=>release=done);
  const {page,calls}=await mobile(t,{last:one,width:320,api:async path=>{
    if(path==="/api/threads")return {json:index};
    if(path.endsWith("/new")){
      await delay;
      if(unavailable)return {status:503,json:{error:"请稍后重试。"}};
      return {json:{projects:[{name:"旅行计划",project:"trail",projectKey:root}]}};
    }
  }});
  await showSidebar(page,{projects:true});
  await page.locator(".new-chat").first().tap();
  await page.locator("#createText").fill("保留这个计划");
  release();
  await page.locator("#createProject:enabled").waitFor();
  await page.locator("#createClose").tap();
  unavailable=true;
  await page.locator("#newChat").tap();
  await page.locator("#createProject:enabled").waitFor();
  assert.ok(await page.locator("#createSubmit").isDisabled());
  await page.locator("#createText").fill("保留这个计划和路线");
  await page.locator("#createClose").tap();
  unavailable=false;
  await page.locator("#newChat").tap();
  await page.locator("#createProject:enabled").waitFor();
  assert.equal(await page.locator("#createRoot").inputValue(),root);
  assert.equal(await page.locator("#createText").inputValue(),"保留这个计划和路线");
  assert.ok(!calls.some(c=>c.startsWith("POST ")));
});

test("map search jumps to the matched reply, keeps question navigation and never joins separate messages",async t=>{
  const data=head();
  data.next="older";
  data.turns[0].messages=[
    {role:"user",id:"ask",text:"整理周末徒步路线和返程时间",files:[]},
    {role:"codex",id:"early",text:"先核对沿湖路线，起点在北门。",files:[]},
    {role:"plan",id:"plan",text:"再确认摆渡车的末班时间。",files:[]},
    {role:"codex",id:"route",text:"沿湖北行，在木栈道尽头左转。\n\n".repeat(54)+
      "返程提示：**末班船**在 17:25 开，末班船不等人。\n\n"+"从码头步行到出口。\n\n".repeat(18),files:[]},
    {role:"codex",id:"final",text:"汇总完成，周末愉快。",files:[]}
  ];
  const {page,calls}=await mobile(t,{thread:one,width:360,height:720,api:path=>path.endsWith(one)?{json:data}:null});
  await page.emulateMedia({reducedMotion:"reduce"});
  const field=page.locator("#text"), query=page.locator("#findQuery"), list=page.locator("#findResults");
  await field.fill("把路线发给同行的朋友");
  await page.locator("#openIndex").tap();
  await query.fill("末班船");
  await shot(page,"map-match");
  assert.equal(await list.locator(".round").count(),1);
  assert.equal(await list.locator("mark").count(),2);
  assert.equal(await list.locator("button button").count(),0);
  const jump=list.getByRole("button",{name:"看回复"});
  await checkTouchTargets(jump);
  await jump.tap();
  await page.locator('article.found[data-message-key="turn-1/route"]').waitFor();
  const y=await page.locator('article.found .message p').filter({hasText:"17:25"}).boundingBox();
  const view=await page.locator("#history").boundingBox();
  assert.ok(y.y>=view.y && y.y+y.height<view.y+view.height,JSON.stringify({y,view}));
  await shot(page,"map-landed");
  await page.locator("#openIndex").tap();
  await query.fill("末班船在 17:25");
  await jump.focus();
  data.turns[0].messages.at(-1).text="汇总完成，已更新。";
  await page.evaluate(()=>window.dispatchEvent(new Event("online")));
  await page.locator("#messages").getByText("汇总完成，已更新。").waitFor({state:"attached"});
  assert.ok(await jump.evaluate(el=>el===document.activeElement));
  await page.keyboard.press("Enter");
  await page.locator("#findDialog").waitFor({state:"hidden"});
  assert.equal(await page.evaluate(()=>[...CSS.highlights.get("found-text")][0].toString()),"末班船在 17:25");
  await page.locator("#openIndex").tap();
  await query.fill("北门。 再确认");
  assert.equal(await list.locator(".round").count(),0);
  await query.fill("摆渡车");
  await list.getByRole("button",{name:"看计划"}).press("Enter");
  await page.locator("article.plan.found").waitFor();
  await page.locator("#openIndex").tap();
  await query.fill("末班船");
  await query.press("Enter");
  await page.locator("article.user.found").waitFor();
  assert.equal(await field.inputValue(),"把路线发给同行的朋友");
  assert.ok(!calls.some(s=>s.includes("cursor=")||s.startsWith("POST ")));
});

test("search marks repeated literal hits in bounded previews without changing the number of messages",async t=>{
  const data=head("图例 [Aa]+ 和 [aA]+ 是原文。\n\n"+"甲".repeat(8000));
  const {page}=await mobile(t,{thread:one,width:320,height:640,colorScheme:"dark",api:path=>path.endsWith(one)?{json:data}:null});
  const query=page.locator("#findQuery"), list=page.locator("#findResults");
  await page.locator("#chatMenu").tap();
  await page.locator("#findChat").tap();
  await query.fill("[aa]+");
  assert.deepEqual(await list.locator("mark").allTextContents(),["[Aa]+","[aA]+"]);
  assert.equal(await list.locator(".find-hit").count(),1);
  await query.fill("甲");
  const marks=await list.locator("mark").count();
  assert.ok(marks>1 && marks<80);
  await page.locator("#findClose").tap();
  await page.locator("#openIndex").tap();
  await query.fill("[aa]+");
  assert.equal(await list.locator("mark").count(),2);
  assert.equal(await list.evaluate(el=>el.scrollWidth<=el.clientWidth),true);
  await shot(page,"map-narrow-dark");
});

test("folder filters count only that folder, drafts overlap work states and search still spans folders",async t=>{
  const index=projectIndex(), folder="00000000-0000-4000-8000-000000000090";
  index.threads[1].workState="failed";
  index.threads[2].workState="completed";
  const {page,calls}=await mobile(t,{last:one,width:360,height:720,init:()=>{
    const key="00000000-0000-4000-8000-000000000090";
    localStorage.setItem("roamdeck.drawer",JSON.stringify({folders:[{id:key,name:"周末出行"}],pins:{},
      filed:{"00000000-0000-4000-8000-000000000001":key,"00000000-0000-4000-8000-000000000003":key}}));
  },api(path){
    if(path==="/api/auth")return {json:{updates:true,readOnly:false,csrf:"fixture"}};
    if(path==="/api/threads")return {json:index};
    if(path.endsWith(one)){
      const data=head();data.turns[0].status="inProgress";return {json:data};
    }
  }});
  const filter=name=>page.locator('[data-filter="'+name+'"]'), ids=()=>page.locator(".thread").evaluateAll(els=>els.map(el=>el.dataset.thread));
  await page.locator("#text").fill("查一下沿湖的日落时间");
  await showSidebar(page);
  await page.locator('[data-folder="'+folder+'"]').tap();
  await page.locator("#filterThreads").tap();
  await shot(page,"folder-counts");
  assert.equal(await filter("all").innerText(),"全部 2");
  assert.equal(await filter("inProgress").innerText(),"进行中 1");
  assert.ok(await filter("failed").isHidden());
  assert.equal(await filter("draft").innerText(),"草稿 1");
  await filter("draft").tap();
  assert.deepEqual(await ids(),[one]);
  await shot(page,"folder-drafts");
  await page.locator("#search").fill("整理上周");
  assert.deepEqual(await ids(),[two]);
  await page.locator("#clearSearch").tap();
  assert.deepEqual(await ids(),[one]);
  await page.locator('[data-folder="unfiled"]').tap();
  await page.locator("#filterThreads").tap();
  assert.equal(await filter("all").innerText(),"全部 4");
  assert.ok(await filter("draft").isHidden());
  await filter("failed").tap();
  assert.deepEqual(await ids(),[two]);
  await page.locator('[data-folder="'+folder+'"]').tap();
  await page.locator("#filterThreads").tap();
  await filter("draft").tap();
  await page.locator('[data-thread="'+one+'"]').tap();
  await page.locator("#text").fill("");
  await showSidebar(page,{filters:true});
  assert.equal(await filter("all").getAttribute("aria-pressed"),"true");
  assert.ok(await filter("draft").isHidden());
  assert.equal((await ids()).length,2);
  assert.ok(!calls.some(s=>s.startsWith("POST ")));
  assert.ok(!JSON.stringify(await page.evaluate(()=>localStorage)).includes("沿湖的日落时间"));
});

test("draft filter tracks attachment-only drafts and excludes submissions awaiting a receipt",async t=>{
  const {page,calls}=await mobile(t,{last:one,width:320,height:640,colorScheme:"dark",api(path){
    if(path==="/api/auth")return {json:{updates:true,readOnly:false,csrf:"fixture"}};
    if(path.endsWith("/send"))return "abort";
    if(path.endsWith("/attachments"))return {json:{id:"b".repeat(32)}};
  }});
  await page.locator("#chatFiles").setInputFiles({name:"记录.txt",mimeType:"text/plain",buffer:Buffer.from("draft")});
  const draft=page.locator('[data-filter="draft"]');
  await showSidebar(page,{filters:true});
  await draft.tap();
  assert.deepEqual(await page.locator(".thread-name").allTextContents(),[rows[0].title]);
  await page.locator(".thread").tap();
  await page.locator("#send").tap();
  await page.locator("#unlock").waitFor();
  await showSidebar(page,{filters:true});
  assert.ok(await draft.isHidden());
  assert.equal(await page.locator(".draft-label").innerText(),"待核对");
  assert.equal(calls.filter(s=>s.endsWith("/send")).length,1);
});

test("a deep current project thread stays visible without expanding hundreds of earlier rows",async t=>{
  const index=projectIndex();
  index.sidebar.sections=[{id:"threads",name:"项目",items:["p:trail"]}];
  index.threads=Array.from({length:500},(_,i)=>({id:one.slice(0,-4)+String(i+1).padStart(4,"0"),project:"trail",
    title:i===489?"确认返程时间":"行程记录 "+(i+1),updatedAt:1756300000-i}));
  const last=index.threads[489].id;
  const {page,calls}=await mobile(t,{last,width:360,height:720,api(path){
    if(path==="/api/threads")return {json:index};
    if(path.endsWith(last))return {json:{...head(),title:index.threads[489].title}};
  }});
  await showSidebar(page,{projects:true});
  const project=page.locator('[data-project="trail"]'), current=page.locator('.thread[aria-current="page"]');
  await shot(page,"deep-project");
  assert.equal(await current.count(),1);
  assert.equal(await current.getAttribute("data-thread"),last);
  assert.ok(await current.isVisible());
  assert.equal(await page.locator(".thread").count(),6);
  assert.match(await page.locator(".more-local").innerText(),/494/);
  await page.locator(".more-local").tap();
  assert.equal(await current.count(),1);
  assert.equal(await page.locator(".thread").count(),16);
  await project.tap();
  await page.locator("#drawerRecent").tap();
  await page.locator("#drawerProjects").tap();
  assert.equal(await project.getAttribute("aria-expanded"),"false");
  assert.ok(await current.isHidden());
  assert.ok(!calls.some(s=>s.includes("cursor=")||s.startsWith("POST ")));
});

test("oversized paste can become a local TXT without moving the request, and restores the exact text",async t=>{
  const incoming=("经过观景台后左转，沿湖步行 500 米。🌊\n").repeat(890);
  const prefix="请把这份记录整理成清单。\n", suffix="\n按时间排序。", uploaded=[], sent=[];
  const {page,calls}=await mobile(t,{thread:one,width:360,height:720,api(path,req){
    if(path.endsWith("/attachments")){
      uploaded.push([decodeURIComponent(req.headers()["x-file-name"]),req.postDataBuffer().toString("utf8")]);
      if(uploaded.length===1)return {status:400,json:{error:"未上传。"}};
      return {json:{id:"a".repeat(32)}};
    }
    if(path.endsWith("/send"))sent.push(req.postDataJSON());
  }});
  const field=page.locator("#text"), convert=page.locator("#chatToFile"), send=page.locator("#send");
  async function paste(){
    await field.fill(prefix+suffix);
    await field.evaluate((el,{pos,text})=>{
      el.setSelectionRange(pos,pos);
      const init={inputType:"insertFromPaste",bubbles:true,data:text};
      el.dispatchEvent(new InputEvent("beforeinput",init));
      el.setRangeText(text,pos,pos,"end");
      el.dispatchEvent(new InputEvent("input",init));
    },{pos:prefix.length,text:incoming});
  }
  await paste();
  await shot(page,"paste-long");
  assert.equal(await field.inputValue(),prefix+incoming+suffix);
  assert.ok(await send.isDisabled());
  assert.match(await convert.textContent(),/粘贴.*TXT/);
  await checkTouchTargets(convert);
  await convert.tap();
  assert.equal(await field.inputValue(),prefix+suffix);
  const undo=page.locator("#chatPicks").getByRole("button",{name:/长文本\.txt\s*还原正文/});
  await checkTouchTargets(undo);
  await shot(page,"paste-file");
  await undo.tap();
  assert.equal(await field.inputValue(),prefix+incoming+suffix);
  assert.equal(await page.locator("#chatPicks .picked").count(),0);
  assert.match(await convert.textContent(),/粘贴.*TXT/);
  await convert.tap();
  assert.equal(await field.inputValue(),prefix+suffix);
  await page.evaluate(id=>location.hash=id,two);
  await page.locator("#chatPicks .picked").waitFor({state:"detached"});
  assert.equal(await field.inputValue(),"");
  await page.evaluate(id=>location.hash=id,one);
  await undo.waitFor();
  assert.equal(await field.inputValue(),prefix+suffix);
  await field.fill("后来补充的要求");
  await undo.tap();
  assert.equal(await field.inputValue(),"后来补充的要求\n"+incoming);
  await paste();
  await convert.tap();
  assert.ok(!calls.some(c=>c.startsWith("POST ")));
  assert.ok(!JSON.stringify(await page.evaluate(()=>localStorage)).includes("观景台"));
  await send.tap();
  await page.locator("#sendState").filter({hasText:"未上传"}).waitFor();
  assert.equal(sent.length,0);
  assert.equal(await field.inputValue(),prefix+suffix);
  assert.ok(await undo.isEnabled());
  await send.tap();
  await page.locator("#sendState").filter({hasText:"已交给原会话"}).waitFor();
  assert.equal(uploaded.length,2);
  assert.ok(uploaded.every(([name,text])=>name.endsWith(".txt")&&text===incoming));
  assert.deepEqual(sent.map(p=>[p.text,p.attachments]),[[prefix+suffix,["a".repeat(32)]]]);
  assert.equal(await field.inputValue(),"");
  assert.equal(await page.locator("#chatPicks .picked").count(),0);
});

test("oversized first message converts only on request, keeps the project and never loses text when files are full",async t=>{
  const root="2".repeat(64), text="经过湖畔的观景台，向西再走一百米。\n".repeat(900), sent=[], uploaded=[];
  const {page,calls}=await mobile(t,{last:one,width:320,height:640,colorScheme:"dark",api(path,req){
    if(path.endsWith("/attachments")){
      uploaded.push(req.postDataBuffer().toString("utf8"));return {json:{id:"c".repeat(32)}};
    }
    if(path.endsWith("/new")&&req.method()==="POST"){
      sent.push(req.postDataJSON());return {json:{status:"accepted",thread:two}};
    }
    if(path.endsWith("/new"))return {json:{projects:[{name:"旅行计划",project:"trail",projectKey:root}]}};
  }});
  const field=page.locator("#createText"), btn=page.locator("#firstToFile"), submit=page.locator("#createSubmit");
  await page.locator("#navNew").tap();
  await page.locator("#createProject").selectOption({label:"旅行计划"});
  await field.fill("字".repeat(15999)+"🌏");
  assert.ok(await btn.isHidden());
  assert.ok(await submit.isEnabled());
  const tooLarge=await field.evaluate(el=>{
    const original="文".repeat(Math.ceil((10*1024*1024+1)/3));
    el.value=original;
    el.dispatchEvent(new Event("input"));
    document.querySelector("#firstToFile").click();
    const result={same:el.value===original,notice:document.querySelector("#createStatus").textContent};
    el.value="";
    el.dispatchEvent(new Event("input"));
    return result;
  });
  assert.ok(tooLarge.same);
  assert.match(tooLarge.notice,/10 MB/);
  // Edge may still be processing the 10 MiB textarea reset after the input handler returns.
  await field.fill(text,{timeout:8000});
  await page.locator("#firstFiles").setInputFiles(Array.from({length:4},(_,i)=>({
    name:"材料"+i+".txt",mimeType:"text/plain",buffer:Buffer.from("file")
  })));
  await btn.tap();
  assert.match(await page.locator("#createStatus").textContent(),/最多.*4/);
  assert.equal(await field.inputValue(),text);
  assert.ok(await submit.isDisabled());
  for(let i=0;i<4;i++)await page.locator("#firstPicks .remove-file").first().tap();
  await shot(page,"first-long");
  assert.match(await btn.textContent(),/正文.*TXT/);
  await btn.tap();
  assert.equal(await field.inputValue(),"");
  await page.locator("#createClose").tap();
  await page.locator("#navNew").tap();
  await page.locator("#createProject:enabled").waitFor();
  assert.equal(await page.locator("#createRoot").inputValue(),root);
  await page.locator("#firstPicks").getByRole("button",{name:/长文本\.txt\s*还原正文/}).tap();
  assert.equal(await field.inputValue(),text);
  await btn.tap();
  await field.fill("整理这份材料");
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await shot(page,"first-file");
  assert.ok(!calls.some(c=>c.startsWith("POST ")));
  await submit.tap();
  await page.waitForURL("**/#"+two);
  assert.ok(uploaded.length===1 && uploaded[0]===text);
  assert.deepEqual(sent.map(p=>[p.text,p.projectKey,p.attachments]),[["整理这份材料",root,["c".repeat(32)]]]);
});

test("checking another tab's new conversation leaves this page's original project, files and message intact",async t=>{
  const projectKey="a".repeat(64), posts=[];
  const {page,calls}=await mobile(t,{last:one,api(path,req,url){
    if(!path.endsWith("/new"))return;
    if(req.method()==="POST"){posts.push(req.postDataJSON());return "abort";}
    if(url.searchParams.has("id"))return {json:{status:"accepted",thread:two}};
    return {json:{projects:[{name:"旅行计划",project:"trail",projectKey}]}};
  }});
  await page.locator("#navNew").tap();
  await page.locator("#createProject").selectOption({label:"旅行计划"});
  await page.locator("#createText").fill("甲页的行程草稿");
  await page.locator("#firstFiles").setInputFiles({name:"路线.txt",mimeType:"text/plain",buffer:Buffer.from("draft")});
  await page.locator("#createClose").tap();
  const other=await page.context().newPage();
  other.setDefaultTimeout(4500);
  await other.goto(page.url());
  await other.locator("#navNew").tap();
  await other.locator("#createText").fill("乙页的独立任务");
  await other.locator("#createSubmit").tap();
  await other.getByRole("button",{name:"核对上次提交"}).waitFor();
  await page.locator("#navNew").tap();
  await page.getByRole("button",{name:"核对上次提交"}).tap();
  await page.waitForURL("**/#"+two);
  await page.locator("#navNew").tap();
  await page.locator("#createProject:enabled").waitFor();
  assert.equal(await page.locator("#createRoot").inputValue(),projectKey);
  assert.equal(await page.locator("#createText").inputValue(),"甲页的行程草稿");
  assert.match(await page.locator("#firstPicks").innerText(),/路线\.txt/);
  assert.deepEqual(posts.map(body=>body.text),["乙页的独立任务"]);
  assert.ok(!calls.some(s=>s.endsWith("/attachments")));
});

for (const switched of [false,true]) test("a failed send while reading "+(switched?"another":"the original")+" thread restores the draft filter in the open drawer",async t=>{
  let finish;
  const delay=new Promise(resolve=>finish=resolve);
  const {page,calls}=await mobile(t,{last:one,api:async path=>{
    if(path==="/api/auth")return {json:{updates:true,readOnly:false,csrf:"fixture"}};
    if(path.endsWith("/send")){await delay;return {status:400,json:{error:"未发送"}};}
  }});
  const label=page.locator('[data-thread="'+one+'"] .draft-label'), draft=page.locator('[data-filter="draft"]');
  await page.locator("#text").fill("尚未发出的要求");
  try {
    await page.locator("#send").tap();
    await showSidebar(page,{filters:true});
    if (switched) {
      await page.locator("#filterThreads").tap();
      await page.locator('[data-thread="'+two+'"]').tap();
      await page.waitForURL("**/#"+two);
      await showSidebar(page,{filters:true});
    }
    assert.equal(await label.innerText(),"待核对");
    assert.ok(await draft.isHidden());
  } finally { finish(); }
  await draft.waitFor();
  assert.equal(await label.innerText(),"有草稿");
  await draft.tap();
  await page.locator(".thread").tap();
  assert.equal(await page.locator("#text").inputValue(),"尚未发出的要求");
  assert.equal(calls.filter(s=>s.endsWith("/send")).length,1);
});

test("draft filter follows another tab's pending and rejected submissions without changing the local text",async t=>{
  let finish;
  const delay=new Promise(resolve=>finish=resolve);
  const {page,calls}=await mobile(t,{last:one,api:async path=>{
    if(path==="/api/auth")return {json:{updates:true,readOnly:false,csrf:"fixture"}};
    if(path.endsWith("/send")){await delay;return {status:400,json:{error:"未发送"}};}
  }});
  const draft=page.locator('[data-filter="draft"]'), label=page.locator('[data-thread="'+one+'"] .draft-label');
  await page.locator("#text").fill("甲页独立的草稿");
  const other=await page.context().newPage();
  other.setDefaultTimeout(4500);
  await other.goto(origin+"/#"+one);
  await other.locator("#text").fill("乙页的消息");
  await other.locator("#send:enabled").waitFor();
  await page.bringToFront();
  await page.evaluate(id=>location.hash=id,two);
  await showSidebar(page,{filters:true});
  await draft.tap();
  try {
    await other.locator("#send").evaluate(button=>button.click());
    await label.filter({hasText:"待核对"}).waitFor();
    await page.locator("#filterThreads").tap();
    assert.ok(await draft.isHidden());
  } finally { finish(); }
  await label.filter({hasText:"有草稿"}).waitFor();
  assert.equal(await draft.innerText(),"草稿 1");
  await draft.tap();
  await page.locator(".thread").tap();
  assert.equal(await page.locator("#text").inputValue(),"甲页独立的草稿");
  assert.equal(calls.filter(s=>s.endsWith("/send")).length,1);
});

test("a new draft waiting for another tab's receipt reloads projects when the other tab finishes",async t=>{
  const projectKey="a".repeat(64);
  const {page,calls}=await mobile(t,{last:one,api(path){
    if(path.endsWith("/new"))return {json:{projects:[{name:"旅行计划",project:"trail",projectKey}]}};
  }});
  await page.locator("#navNew").tap();
  await page.locator("#createProject").selectOption({label:"旅行计划"});
  await page.locator("#createText").fill("暂存的要求");
  await page.locator("#createClose").tap();
  const other=await page.context().newPage();
  await other.goto(page.url());
  await other.evaluate(()=>localStorage.setItem("neko.mobile.pending.new","other"));
  await page.bringToFront();
  await page.locator("#navNew").tap();
  await page.getByRole("button",{name:"核对上次提交"}).waitFor();
  await other.evaluate(()=>localStorage.removeItem("neko.mobile.pending.new"));
  await page.locator("#createProject:enabled").waitFor();
  assert.equal(await page.locator("#createRoot").inputValue(),projectKey);
  assert.equal(await page.locator("#createText").inputValue(),"暂存的要求");
  assert.ok(await page.locator("#createSubmit").isEnabled());
  assert.ok(!calls.some(s=>s.startsWith("POST ")));
});

test("map hits keep their original DOM offsets across line breaks, spaces and formatting",async t=>{
  const data=head("沿湖步行。\n\n".repeat(45)+"在   码头，**末班船**\n在   17:25 开。\n\n"+"再向前走。\n\n".repeat(24));
  const {page}=await mobile(t,{thread:one,api:path=>path.endsWith(one)?{json:data}:null});
  await page.emulateMedia({reducedMotion:"reduce"});
  await page.locator("#openIndex").tap();
  await page.locator("#findQuery").fill("末班船 在 17:25");
  const jump=page.locator("#findResults").getByRole("button",{name:"看回复"});
  await jump.tap();
  const result=await page.evaluate(()=>{
    const range=CSS.highlights.get("found-text")?.values().next().value;
    const view=document.getElementById("history").getBoundingClientRect(), box=range?.getBoundingClientRect();
    return {text:range?.toString(),visible:box && box.top>=view.top && box.bottom<=view.bottom};
  });
  assert.equal(result.text,"末班船\n在   17:25");
  assert.ok(result.visible);
  await page.locator("#openIndex").tap();
  await page.locator("#findQuery").fill("末班船  在    17:25");
  assert.equal(await page.locator("#findResults mark").innerText(),"末班船 在 17:25");
  assert.equal(await jump.getAttribute("aria-description"),data.turns[0].messages[0].text);
});

test("map and message searches keep literal offsets after a length-changing lowercase letter",async t=>{
  const data=head("İzmir 码头，码头已更新。");
  const {page}=await mobile(t,{thread:one,api:path=>path.endsWith(one)?{json:data}:null});
  for(const map of [true,false]){
    if(map)await page.locator("#openIndex").tap();
    else {await page.locator("#chatMenu").tap();await page.locator("#findChat").tap();}
    await page.locator("#findQuery").fill("码头");
    assert.deepEqual(await page.locator("#findResults mark").allTextContents(),["码头","码头"]);
    await page.locator(map?"#findResults .map-target":"#findResults .find-hit").tap();
    assert.equal(await page.evaluate(()=>CSS.highlights.get("found-text")?.values().next().value?.toString()),"码头");
  }
});
