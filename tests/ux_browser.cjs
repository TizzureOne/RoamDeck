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
    {id:"item1",role:"user",text:"把第二天的步行路线换成沿湖的那条。",files:[]},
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
async function mobile(t, {api,init,thread="",width=360,height=720,colorScheme="light",direct=false}={}) {
  const context = await browser.newContext({viewport:{width,height}, colorScheme, locale:"zh-CN",
    isMobile:true, hasTouch:true, serviceWorkers:"block"});
  const page = await context.newPage(), calls = [], errors = [];
  t.after(async()=>{
    await context.close();
    assert.deepEqual(errors,[]);
  });
  page.on("pageerror",err=>errors.push(err.message));
  page.setDefaultTimeout(2400);
  if (init) await page.addInitScript(init);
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
    if (!["/","/app.js","/style.css","/ui.woff","/icon.png"].includes(path)) return route.abort();
    if (direct && path === "/") return route.fulfill({contentType:"text/html; charset=utf-8",
      body:readFileSync(join(home,"web","index.html"),"utf8").replace('<html lang="zh-CN">','<html lang="zh-CN" data-direct="true">')});
    return route.fulfill({path:join(home,"web",path === "/" ? "index.html" : path.slice(1))});
  });
  await page.goto(origin + "/" + (thread ? "#"+thread : ""));
  return {page,calls};
}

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
  assert.match(await card.innerText(),/管理直连.*开启审批/);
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
  await page.locator("#threads button").first().waitFor();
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
  const started=page.waitForRequest(r=>r.url().endsWith(one));
  await page.locator("#threads button").first().click();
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
  const offset=await page.evaluate(()=>document.querySelector("#messages .codex").getBoundingClientRect().top-
    document.getElementById("history").getBoundingClientRect().top);
  assert.ok(offset>=0 && offset<=16,"answer should line up with the visible region");
  await page.getByRole("button",{name:"回到最新"}).click();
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
  await page.locator("#threads button").first().waitFor();
  assert.equal(calls.filter(s=>s==="POST /api/login").length,2);
  assert.equal(await page.locator("#password").inputValue(),"");
});

test("local search, pagination, scroll position and per-thread drafts survive navigation",async t=>{
  const moreId="00000000-0000-4000-8000-000000000003";
  const {page,calls}=await mobile(t,{width:390,height:844,api(path,req,url){
    if(path==="/api/threads")return {json:url.search ? {threads:[rows[1],{id:moreId,title:"周末路线核对"}],next:null} :
      {threads:[...rows,...["设计规范与动效方案","部署前的准备工作","城市摄影路线推荐","漫游终端 · 新版界面检查",
       "工作流自动化建议","读书笔记整理","消息搜索体验","视频时间线检查"].map((title,i)=>({
        id:"00000000-0000-4000-8000-00000000001"+i,title,updatedAt:Math.floor(Date.now()/1000)-(i*1800+60)
      }))],next:"older"}};
  }});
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
  await page.locator("#back").click();
  await page.locator("#picker").waitFor();
  assert.equal(await page.locator("#search").inputValue(),"周末");
  await page.getByText("有草稿").waitFor();
  await page.getByText("周末路线核对").click();
  await page.locator("#messages article").first().waitFor();
  assert.equal(await page.locator("#text").inputValue(),"");
  await page.locator("#back").click();
  const clear=page.getByRole("button",{name:"清空搜索"});
  assert.ok((await clear.boundingBox()).width>=44);
  await clear.click();
  assert.equal(await page.locator("#search").inputValue(),"");
  assert.equal(await page.locator("#threads .thread").count(),11);
  const scroll=page.locator("#scrollList");
  const top=await scroll.evaluate(el=>{el.scrollTop=185;return el.scrollTop;});
  assert.ok(top>0);
  // Tap the visible row directly. Locator.click can scroll the list before dispatching pointerdown.
  const item=await page.locator("#threads .thread").nth(5).boundingBox();
  await page.touchscreen.tap(item.x+item.width/2,item.y+item.height/2);
  await page.waitForURL("**/#00000000-0000-4000-8000-000000000013");
  await page.locator("#back").click();
  await page.locator("#picker").waitFor();
  const restored = await scroll.evaluate(el=>el.scrollTop);
  assert.ok(Math.abs(restored-top)<2,"restored "+restored+"px instead of "+top+"px");
  await page.locator("#threads button").first().click();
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
  await page.getByRole("button",{name:"复制消息",exact:true}).tap();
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
  await page.getByText("回到最新").waitFor();
  await page.locator("#refresh").click();
  await page.getByText("有新消息").waitFor();
  assert.ok(Math.abs(await box.evaluate(el=>el.scrollTop)-240)<3);
  await page.locator("#latest").click();
  await page.locator("#latest").waitFor({state:"hidden"});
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
  assert.ok(await page.locator("#readOnlyLabel").isVisible());
  for(const [width,height] of [[320,620],[412,808],[780,340]]) {
    await page.setViewportSize({width,height});
    await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    assert.equal(await page.evaluate(()=>document.getAnimations().length),0);
    assert.ok(await page.locator("#readOnlyLabel").isVisible(), "read-only mode must remain visible on rotation");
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
  page.setDefaultTimeout(3000);
  await page.addInitScript(props=>{
    const state=window.fixture={desktop:"running",bridge:"off",edge:"off",url:"",qr:"",locked:[],
      setup:true,hasPassword:true,hasLogin:true,shared:false,sharingStarted:false,activeEntries:[],
      direct:{configured:false,terms:"test-terms",devices:[]},username:"admin",hasNote:false,domain:"",email:"",configured:false,...props};
    window.actions=[];
    window.__TAURI__={core:{invoke:async (name,request)=>{
      if(name==="ready") return true;
      const {action,fields}=request;
      window.actions.push(action);
      if (action==="status" && state.unavailable) throw Error("本地服务已断开");
      if (action==="update_configure") Object.assign(state.update,fields);
      if (action==="update_check") Object.assign(state.update,{state:"available",version:"1.2.3",
        total:2048,notes:"更新说明 <img src=x>，仅作为文字显示。"});
      if (action==="update_download") Object.assign(state.update,{state:"downloading",received:1024});
      if (action==="update_install") {
        if (fields.version!==state.update.version || state.update.blocker) throw Error("未确认版本");
        state.update.state="installing";
      }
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
      if (action==="direct_approval") state.direct.devices.find(d=>d.id===fields.id).commandApproval=fields.enabled;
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
  expire=true;await page.locator("#refresh").click();
  await page.locator("#login").waitFor();
  assert.equal(await page.locator("#text").inputValue(),"");
  assert.ok(await page.evaluate(()=>!JSON.stringify([sessionStorage,localStorage]).includes("未发送的草稿")));
  await login();
  assert.equal(await page.locator("#text").inputValue(),"未发送的草稿");
  assert.equal(calls.filter(x=>x==="GET /api/auth").length,1);
  expire=true;scope="another-bridge";await page.locator("#refresh").click();
  await login();
  assert.equal(await page.locator("#text").inputValue(),"");
  await page.locator("#text").fill("主动退出后清除");
  await page.locator("#logout").click();
  await page.locator("#login").waitFor();
  await login("#threads button");
  await page.locator("#threads button").first().click();
  await page.locator("#messages article").first().waitFor();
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
    await page.getByText("同步已暂停").waitFor();
    assert.ok(await page.locator("#send").isDisabled());
    trouble=null;
    await page.locator("#refresh").click();
    await page.getByText("本轮已完成").waitFor();
    assert.ok(await page.locator("#send").isEnabled());
  }
  assert.equal(calls.filter(s=>s.startsWith("POST")).length,0);
});

test("accessibility checks on login, list, chat and desktop", {skip:!process.env.ROAMDECK_AXE}, async t=>{
  const violations=[];
  async function scan(page,view) {
    await page.emulateMedia({reducedMotion:"reduce"});
    await page.evaluate(()=>document.fonts.ready);
    if(!await page.evaluate(()=>!!window.axe))await page.addScriptTag({path:process.env.ROAMDECK_AXE});
    const issues=await page.evaluate(async()=>{
      const report=await window.axe.run({runOnly:{type:"tag",values:["wcag2a","wcag2aa","wcag21a","wcag21aa","wcag22aa"]}});
      return report.violations.map(v=>[v.id,v.nodes.slice(0,6).map(n=>[n.target,n.failureSummary])]);
    });
    if(issues.length)violations.push({view,issues});
  }
  const auth=await mobile(t,{api:p=>p==="/api/auth"?{status:401,json:{}}:undefined});
  await auth.page.locator("#login").waitFor();
  await scan(auth.page,"login");
  const {page}=await mobile(t,{width:360,height:720});
  await page.locator("#threads button").first().waitFor();
  await scan(page,"picker");
  await page.locator(".thread-menu").first().tap();
  await scan(page,"thread menu");
  await page.locator("#renameChat").tap();
  await scan(page,"rename");
  await page.locator("#renameCancel").tap();
  await page.locator("#threads button").first().click();
  await page.locator("#messages article").first().waitFor();
  await scan(page,"chat");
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
    if (path==="/api/auth") return {json:{csrf:"check",approval:false,readOnly:false,quota:true,pairedUntil:1893499200}};
    if (path==="/api/quota") return {json:{windows:[{name:"Codex",minutes:300,remaining:6,resetsAt:1893481200}],checkedAt:1893463200}};
    if (path.endsWith(one)) {
      const data=head();data.turns[0].status="inProgress";
      return {json:{...data,model:"demo",canSteer:true,queued:true,
        queueItems:[{id:"one",text:"我的排队消息",editable:true,client:"c",revision:"0".repeat(64)}]}};
    }
  }});
  await extra.page.locator(".queue-preview").waitFor();
  await scan(extra.page,"queue");
  await extra.page.locator("#quotaButton").click();
  await scan(extra.page,"quota");
  await extra.page.locator("#quotaClose").click();
  await extra.page.locator(".queue-preview").click();
  await scan(extra.page,"queue-editor");
  const desk=await desktop(t);
  await scan(desk,"desktop");
  await desk.locator("#openSettings").click();
  await scan(desk,"desktop-settings");
  assert.equal(violations.length,0,JSON.stringify(violations));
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
  const button=page.locator("#quotaButton");
  await page.getByText("剩余 8%",{exact:true}).waitFor();
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await button.tap();
  await page.locator("#pairInfo").waitFor();
  assert.match(await page.locator("#pairExpiry").innerText(),/到期/);
  assert.match(await page.locator("#quotaRows").innerText(),/5 小时[\s\S]*重置[\s\S]*每周[\s\S]*未提供重置时间/);
  assert.deepEqual(await page.locator("progress").evaluateAll(ps=>ps.map(p=>p.value)),[78,8,0]);
  await shot(page,"quota-small");
  await page.emulateMedia({colorScheme:"dark"});
  await shot(page,"quota-dark");
  mode="error";
  await page.locator("#quotaRefresh").tap();
  await page.getByText("刷新失败，显示上次结果").waitFor();
  assert.equal(await button.innerText(),"额度");
  mode="empty";
  await page.locator("#quotaRefresh").tap();
  await page.getByText("使用受限",{exact:true}).waitFor();
  assert.equal(await page.locator("#quotaRows section").count(),0);
  await page.locator("#quotaClose").tap();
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
  await edit.waitFor();
  await page.locator("#text").fill("下一项待办");
  assert.ok(await page.locator("#steer").isHidden());
  assert.equal(await page.locator(".guide-action").count(),0);
  await shot(page,"desktop-queue");
  await page.locator("#steerHelp").tap();
  await page.locator("#steerDialog").waitFor();
  await page.locator("#steerClose").tap();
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
  page.once("dialog",dialog=>dialog.accept());
  await page.locator("#queueDelete").tap();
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
  await page.locator("#liveMode").waitFor();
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
  page.once("dialog",dialog=>dialog.accept());
  await page.locator("#awaken").tap();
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

test("an active turn keeps both steering and queue available after an idle model selection",async t=>{
  let active=false;
  const posts=[];
  const {page}=await mobile(t,{thread:one,width:320,height:655,api(path,req){
    if(path.endsWith(one)) {
      const data=head();
      if (active) data.turns[0].status="inProgress";
      return {json:{...data,model:"demo",canSteer:active,steerSource:active?"shared":null}};
    }
    if(path==="/api/models")return {json:{models:[
      {id:"demo",name:"Demo",efforts:["medium"],default:"medium",tiers:[]}
    ]}};
    if(path.endsWith("/send")) {
      posts.push(req.postDataJSON());
      return {json:{status:"accepted"}};
    }
  }});
  await page.locator("#modelButton").tap();
  await page.locator("#modelApply").tap();
  await page.locator("#text").fill("先检查第一步");
  active=true;
  await page.locator("#refresh").tap();
  await page.locator("#steer").waitFor();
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
  const {page}=await mobile(t,{thread:one,width:320,height:660,colorScheme:"dark",api(path,req){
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
  const live=page.locator("#liveMode");
  await live.waitFor();
  assert.equal(await live.getAttribute("aria-pressed"),"false");
  await page.locator("#text").fill("先检查这项");
  await shot(page,"live-idle");
  await live.tap();
  await shot(page,"live-confirm");
  await page.locator("#liveApply").tap();
  assert.equal(await live.getAttribute("aria-pressed"),"true");
  await shot(page,"live-ready");
  await page.locator("#send").tap();
  await page.getByText("这一轮已变化").waitFor();
  assert.equal(await page.locator("#text").inputValue(),"先检查这项");
  assert.equal(posts.length,1);
  await page.locator("#send").tap();
  await page.locator("#steer").waitFor();
  assert.ok(await live.isHidden());
  assert.ok(await page.locator("#interrupt").isVisible());
  assert.equal(posts[1].liveAfter,"turn-1");
  assert.equal("selection" in posts[1],false);
  await page.locator("#text").fill("跳过第二项");
  await page.locator("#steer").tap();
  await page.waitForFunction(()=>!document.querySelector("#text").value);
  assert.equal(posts[2].steer,"second");
  assert.equal("liveAfter" in posts[2],false);
  state="finished";
  await page.locator("#refresh").tap();
  await live.waitFor();
  assert.equal(await live.getAttribute("aria-pressed"),"false");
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
  await page.locator("#steer").waitFor();
  await shot(page,"steer");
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
  await page.locator("#effortChoice option[value=persistent]").waitFor({state:"attached"});
  assert.equal(await page.locator("#effortChoice").inputValue(),"persistent");
  assert.match(await page.locator("#modelRouteHint").innerText(),/即使模型相同/);
  await page.locator("#modelChoice").selectOption("model-2");
  assert.match(await page.locator("#modelRouteHint").innerText(),/可在手机引导/);
  assert.equal(await page.locator("#effortChoice").inputValue(),"high");
  assert.equal(await page.locator("#tierChoice option[value=priority]").count(),0);
  await page.locator("#effortChoice").selectOption("max");
  await page.locator("#tierChoice").selectOption("ultrafast");
  await shot(page,"model-options");
  await page.locator("#modelApply").tap();
  await page.locator("#text").fill("计划");
  await page.locator("#send").tap();
  await page.getByText("当前任务未结束，草稿已保留。").waitFor();
  assert.equal(await page.locator("#text").inputValue(),"计划");
  assert.deepEqual(sends[0].selection,{model:"model-2",effort:"max",tier:"ultrafast"});
  await page.locator("#modelButton").tap(); await page.locator("#modelReset").tap();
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
test("project overview filters pending work, remembers scroll and never asks for notification permission on load",async t=>{
  const index = projectIndex();
  index.threads[1].attention="desktop";
  index.threads[2].workState="failed";
  index.threads[3].workState="completed";
  index.threads[5].attention="command";
  const {page}=await mobile(t,{width:320,height:610,init:()=>{
    window.permissionAttempts=0;
    window.Notification={requestPermission:async()=>{window.permissionAttempts++;return "denied";}};
  },api(path){
    if(path==="/api/auth")return {json:{updates:true,readOnly:false}};
    if(path==="/api/threads")return {json:index};
  }});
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
  const {page}=await mobile(t,{width:320,api(path,req,url){
    if(path==="/api/threads")return {json:index};
    if(path.endsWith("/new")&&req.method()==="POST"){posts.push(req.postDataJSON());return "abort";}
    if(path.endsWith("/new")&&url.searchParams.get("id")===posts[0]?.id)return {json:{status:"accepted",thread:two}};
    if(path.endsWith("/new"))return {json:{projects:[{project:"trail",name:"旅行计划",projectKey:"0".repeat(64)}]}};
  }});
  await page.locator(".new-chat").first().tap();
  await page.locator("#createText").fill("帮我列一个行程");
  await page.waitForFunction(()=>document.querySelector("#createProject").value==="0".repeat(64));
  assert.match(await page.locator("#createLocation").innerText(),/沿用.*项目文件夹/);
  await page.locator("#createSubmit").tap();
  await page.getByRole("button",{name:"核对上次提交"}).waitFor();
  await page.reload();
  await page.locator("#newChat").tap();
  await page.getByRole("button",{name:"核对上次提交"}).tap();
  await page.locator("#createDialog").waitFor({state:"hidden"});
  await page.waitForURL("**/#"+two);
  assert.equal(posts.length,1);
  assert.deepEqual(Object.keys(posts[0]).sort(),["id","projectKey","text"]);
  assert.equal(posts[0].projectKey,"0".repeat(64));
  assert.equal(posts[0].text,"帮我列一个行程");
});

test("new chat from recent, search and project with two roots opens the created conversation once",async t=>{
  const index=projectIndex(), posts=[];
  const entries=["手机版","桌面版"].map((folder,i)=>({name:"旅行计划",project:"trail",folder,projectKey:String(i+1).repeat(64)}));
  const {page}=await mobile(t,{width:360,height:720,api(path,req){
    if(path==="/api/threads")return {json:index};
    if(path.endsWith("/new")&&req.method()==="GET")return {json:{projects:entries}};
    if(path.endsWith("/new")){posts.push(req.postDataJSON());return {json:{status:"accepted",thread:two}};}
  }});
  await page.locator(".new-chat").first().tap();
  await page.waitForFunction(()=>document.querySelector("#createProject").options.length===4);
  await page.locator("#createText").fill("规划第二天的路线");
  assert.ok(await page.locator("#createSubmit").isDisabled());
  await page.locator("#createProject").selectOption(entries[1].projectKey);
  await page.locator("#createClose").tap();
  await page.locator("#byRecent").tap();
  await page.locator("#search").fill("计划");
  await shot(page,"new-chat");
  await page.locator("#newChat").tap();
  await page.waitForFunction(()=>!document.querySelector("#createSubmit").disabled);
  assert.equal(await page.locator("#createProject").inputValue(),entries[1].projectKey);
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
  const {page}=await mobile(t,{width:320,height:640,api(path,req){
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
  await page.locator("#newChat").tap();
  await page.locator("#createProject").selectOption(projectKey);
  await page.locator("#createText").fill("帮我安排周末的行程");
  await page.locator("#createModel").tap();
  await page.locator("#tierChoice option").first().waitFor({state:"attached"});
  assert.equal(await page.locator("#modelChoice").inputValue(),"b");
  assert.equal(await page.locator("#tierChoice option").count(),1);
  await page.locator("#modelChoice").selectOption("a");
  assert.match(await page.locator("#modelRouteHint").innerText(),/首轮/);
  await page.locator("#effortChoice").selectOption("high");
  await page.locator("#tierChoice").selectOption("priority");
  await page.locator("#modelApply").tap();
  assert.equal(await page.locator("#createModelValue").innerText(),"Model A · 高 · 快速");
  assert.ok(await page.locator("#createLiveLabel").isHidden());
  assert.ok(await page.locator("#createDialog").evaluate(el=>el.scrollWidth<=el.clientWidth));
  await shot(page,"new-model");
  await page.locator("#createSubmit").tap();
  await page.getByText("核对失败，未发送。").waitFor();
  assert.deepEqual(posts[0].selection,{model:"a",effort:"high",tier:"priority"});
  assert.equal(posts[0].projectKey,projectKey);
  await page.locator("#createClose").tap();
  await page.locator("#newChat").tap();
  await page.waitForFunction(key=>document.querySelector("#createProject").value===key,projectKey);
  assert.equal(await page.locator("#createText").inputValue(),posts[0].text);
  await page.locator("#createModel").tap();
  await page.locator("#tierChoice option[value=priority]").waitFor({state:"attached"});
  assert.equal(await page.locator("#tierChoice").inputValue(),"priority");
  assert.equal(await page.locator("#effortChoice").inputValue(),"high");
  await page.locator("#modelReset").tap();
  assert.equal(await page.locator("#createModelValue").innerText(),"跟随桌面");
  await page.locator("#createSubmit").tap();
  await page.waitForURL("**/#"+two);
  assert.equal(posts.length,2);
  assert.equal("selection" in posts[1] || "live" in posts[1],false);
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
    await page.locator("#picker").waitFor();
    if (readOnly) {
      assert.ok(await page.locator("#newChat").isHidden());
      continue;
    }
    await page.locator("#newChat").tap();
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

test("interrupt requires confirmation and names only the current turn",async t=>{
  const data=head();data.turns[0].status="inProgress";data.canSteer=data.canInterrupt=true;
  const writes=[];
  const {page}=await mobile(t,{thread:one,api(path,req){
    if(path.endsWith(one))return {json:data};
    if(path.endsWith("/interrupt")){writes.push(req.postDataJSON());data.turns[0].status="interrupted";
      data.turns[0].ended=true;return {json:{status:"accepted"}};}
  }});
  page.once("dialog",d=>d.dismiss());
  await page.locator("#interrupt").tap();
  assert.equal(writes.length,0);
  page.once("dialog",d=>d.accept());
  await page.locator("#interrupt").tap();
  await page.locator("#interrupt").waitFor({state:"hidden"});
  assert.deepEqual(writes,[{turn:"turn-1"}]);
});

test("thread links use the selected ID, omit URL secrets, and return to the same thread without desktop side effects",async t=>{
  const {page,calls}=await mobile(t,{width:350,height:700,init:()=>{
    Object.defineProperty(navigator,"clipboard",{value:{writeText:async v=>{window.copied=v;}}});
  }});
  await page.locator(".thread-menu").nth(1).waitFor();
  await page.evaluate(()=>history.replaceState(null,"","/?pair=secret"));
  const before=calls.length;
  await page.locator(".thread-menu").nth(1).tap();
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
  await page.locator("#back").tap();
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
  await page.locator("article.user .copy").tap();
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
  const menu=row.locator("..").locator(".thread-menu");
  await menu.waitFor();
  await shot(page,"thread-list");
  await menu.tap();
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
  await page.locator("#back").tap();
  await row.waitFor();
  assert.equal(await row.locator(".thread-name").innerText(),"<新标题>");
  assert.equal(calls.filter(c=>c.endsWith("/send")).length,0);
});

test("read-only lists and conversations never offer rename",async t=>{
  const {page}=await mobile(t,{api(path){
    if(path==="/api/auth")return {json:{csrf:"fixture",readOnly:true}};
  }});
  await page.locator(".thread").first().waitFor();
  await page.locator(".thread-menu").first().tap();
  assert.ok(await page.locator("#renameChat").isHidden());
  await page.locator("#menuClose").tap();
  await page.locator(".thread").first().tap();
  await page.locator("#messages").getByText("行程已更新。").waitFor();
  await page.locator("#chatMenu").tap();
  assert.ok(await page.locator("#renameChat").isHidden());
});

test("project sidebar matches desktop order, search, activity and return navigation",async t=>{
  const {page,calls}=await mobile(t,{width:390,height:844,api(path){
    if(path==="/api/threads") return {json:projectIndex()};
    if(path.endsWith(one)){
      const data=head();data.turns[0].status="inProgress";data.continuous=true;return {json:data};
    }
  }});
  await page.locator(".folder-head").first().waitFor();
  assert.deepEqual(await page.locator(".folder-name").allTextContents(),["旅行计划","相册整理","漫游终端","设计规范"]);
  assert.equal(await page.locator(".folder-body:not([hidden]) .thread").count(),2);
  await shot(page,"projects");
  await page.locator('[data-thread="'+one+'"]').tap();
  await page.locator("#continuous").waitFor();
  await page.getByText("进行中",{exact:true}).last().waitFor();
  assert.equal(await page.locator("#chatProject").textContent(),"旅行计划");
  await page.locator("#back").tap();
  await page.locator("#picker").waitFor();
  assert.equal(await page.evaluate(()=>document.activeElement.dataset.thread),one);
  await page.locator('[data-project="photo"]').tap();
  await page.locator("#search").fill("漫游终端");
  assert.equal(await page.locator(".thread").count(),1);
  assert.match(await page.locator(".thread-name").innerText(),/项目列表/);
  await page.locator("#search").fill("色彩");
  assert.equal(await page.locator(".thread mark").innerText(),"色彩");
  await page.locator("#clearSearch").tap();
  assert.equal(await page.locator('[data-project="photo"]').getAttribute("aria-expanded"),"true");
  await page.locator("#byRecent").tap();
  assert.equal(await page.locator(".thread").count(),6);
  assert.equal(await page.locator(".project-tag").first().innerText(),"旅行计划");
  assert.equal(await page.locator("#threads .continuous").count(),1);
  await shot(page,"recent-projects");
  await page.locator("#byProject").tap();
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
  const {page}=await mobile(t,{width:320,height:568,colorScheme:"dark",api(path,req,url){
    if(path==="/api/threads")return {json:url.search?{threads:[{id:one.slice(0,-2)+"95",title:"旧消息"}],next:null}:data};
  }});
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

test("mobile reply choices keep drafts, do not auto-send, and skip ordinary lists",async t=>{
  const {page,calls}=await mobile(t,{thread:one,width:360,height:720,api(path){
    if(path.endsWith(one))return {json:head("想怎么走？\n\n1. 山路\n2. 湖边\n\n行李清单\n- 雨伞\n- 外套")};
  }});
  const pick=page.getByRole("button",{name:"湖边"});
  await pick.waitFor();
  assert.equal(await page.locator(".reply-choice").count(),2);
  await page.locator("#text").fill("明天");
  await shot(page,"choices");
  await pick.tap(); await pick.tap();
  assert.equal(await page.locator("#text").inputValue(),"明天\n湖边");
  assert.equal(await page.locator("#send").isEnabled(),true);
  assert.equal(calls.some(s=>s.includes("/send")),false);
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
  await page.locator("#awaken").click(); // Dismissed without a confirmation handler.
  assert.ok(!calls.some(path=>path.endsWith("/open")));
  await shot(page,"queue");
});

test("app back returns to list without adding a duplicate page to browser history",async t=>{
  const {page}=await mobile(t);
  await page.locator("#threads button").first().waitFor();
  const start=await page.evaluate(()=>history.length);
  await page.locator("#threads button").first().click();
  await page.locator("#back").click();
  await page.locator("#picker").waitFor();
  assert.equal(await page.evaluate(()=>history.length),start+1);
  await page.goForward();
  await page.locator("#messages article").first().waitFor();
  await page.goBack();
  await page.locator("#picker").waitFor();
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
  await page.waitForFunction(()=>document.querySelector("#previewState").textContent.startsWith("图片暂时")
    || !document.getElementById("previewImage").hidden);
  assert.equal(calls.filter(s=>s.includes("/file?")).length,2);
  assert.match(await page.locator("#previewState").innerText(),/图片暂时无法显示/);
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
  await page.locator("#threads button").first().waitFor();
  assert.ok(await page.locator("#banner").isHidden());
  assert.equal(loads,2);
  await page.evaluate(()=>window.dispatchEvent(new Event("online")));
  assert.equal(calls.length,3);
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
  await page.locator("header #watchSettings").tap();
  assert.equal(await page.locator("#threadMenu [role=switch]").count(),0);
  assert.equal(await page.locator("[role=switch]").count(),1);
  assert.match(await page.locator("#saverScope").innerText(),/所有会话/);
  assert.equal(await page.locator("#watchSaver").isChecked(),true);
  assert.match(await page.locator("#watchNetwork").innerText(),/移动网络/);
  await shot(page,"saver");
  await network("unknown"); await network("wifi",true);
  await page.locator("#watchClose").tap();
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
  await page.locator("header #watchSettings").tap();
  assert.equal(requests(),1);
  await page.locator("#watchSaver").uncheck();
  await page.locator("#watchClose").tap();
  await page.locator(".photo img").waitFor();
  assert.equal(requests(),2);
  await page.reload();
  await page.locator(".photo img").waitFor();
  assert.equal(requests(),3);
  await page.locator("#back").tap();
  await page.locator("#threads [data-thread='"+two+"']").first().tap();
  await page.locator(".photo img").waitFor();
  assert.equal(requests(),4);
  await page.locator("#back").tap();
  await page.locator("#threads [data-thread='"+one+"']").first().waitFor();
  await page.getByRole("button",{name:"全局设置",exact:true}).tap();
  assert.equal(await page.locator("#watchSaver").isChecked(),false);
  await page.locator("#watchSaver").check();
  await page.locator("#watchClose").tap();
  await page.locator("#threads [data-thread='"+one+"']").first().tap();
  await page.locator("#messages .file").first().waitFor();
  await page.locator("header #watchSettings").tap();
  assert.equal(await page.locator("#watchSaver").isChecked(),true);
  assert.equal(requests(),4);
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
  await page.locator("#chatAttach").tap();
  await (await chooser).setFiles([{name:"icon.png",mimeType:"image/png",buffer:require("node:fs").readFileSync(join(home,"web/icon.png"))},{name:"笔记.md",mimeType:"text/markdown",buffer:Buffer.from("test")}]);
  await page.getByRole("button",{name:"移除 笔记.md"}).tap();
  assert.equal(uploads.length,0);
  assert.equal(await page.locator("#send").isDisabled(),false);
  assert.ok(await page.locator("#compose").evaluate(el=>el.scrollWidth<=el.clientWidth));
  await shot(page,"picks");
  await page.locator("#send").tap();
  await page.locator("#sendState").getByText(/图片损坏/).waitFor();
  assert.equal(posted.length,0);
  await page.locator("#send").tap();
  await page.locator("#chatPicks button").waitFor({state:"detached"});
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
  const {page,calls}=await mobile(t,{width:360,api(path,req){
    if(path==="/api/threads")return {json:index};
    if(path.endsWith("/attachments")) {
      assert.equal(decodeURIComponent(req.headers()["x-file-name"]),"笔记.md");
      return {json:{id:"a".repeat(32)}};
    }
    if(path.endsWith("/new")&&req.method()==="POST"){posts.push(req.postDataJSON());return {json:{status:"accepted",thread:two}};}
    if(path.endsWith("/new"))return {json:{projects:[{project:"trail",name:"旅行计划",projectKey:"0".repeat(64)}]}};
  }});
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
