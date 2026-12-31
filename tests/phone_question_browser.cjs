// Only for the ephemeral loopback servers passed by phone_question_browser.py.
// Forward the actual browser requests over verified TLS, with the
// temporary certificate trusted by this test process only.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const https = require("node:https");
const {chromium} = require("playwright-core");
const {origin, certificate, code, sid,mode,dnsPort} = JSON.parse(fs.readFileSync(0,"utf8"));
const target = new URL(origin);
assert.equal(target.hostname,"rd.phone.example.test");
assert.equal(target.protocol,"https:");
assert.ok(target.port);
async function run() {
  const errors = [], submissions = [];
  const browser = await chromium.launch({channel:"msedge",headless:true,chromiumSandbox:true,
    args:["--disable-background-networking","--disable-sync","--no-proxy-server","--host-resolver-rules=MAP * ~NOTFOUND"]});
  try {
    const context = await browser.newContext({isMobile:true,hasTouch:true,viewport:{width:360,height:720},
      locale:"zh-CN",serviceWorkers:"block"});
    const page = await context.newPage();
    if (mode==="new-live") await page.addInitScript(()=>localStorage.setItem("roamdeck.showLive","on"));
    if (mode==="rename") await page.addInitScript(()=>Object.defineProperty(navigator,"clipboard",{
      value:{writeText:async text=>{window.copied=text;}}
    }));
    page.setDefaultTimeout(4900);
    page.on("pageerror",e=>errors.push(e.message));
    let address="::1", logins=0;
    await context.route("**/*",async route=>{
      const r=route.request(), url=new URL(r.url());
      if (url.origin!==target.origin) {
        errors.push("Unexpected origin");
        return route.abort();
      }
      if (url.pathname.endsWith("/respond")) submissions.push(r.postDataJSON());
      if (url.pathname==="/api/login") logins++;
      try {
        const headers=await r.allHeaders();
        headers.host = target.host;
        const result = await new Promise((resolve,reject)=>{
          const req=https.request({method:r.method(),host:address,port:target.port,path:url.pathname+url.search,
            servername:target.hostname,ca:certificate,headers,agent:false},res=>{
            const body=[];
            res.on("data",chunk=>body.push(chunk));
            res.on("end",()=>resolve({status:res.statusCode,
              headers:Object.fromEntries(Object.entries(res.headers).map(([k,v])=>[k,[v].flat().join("\n")])),
              body:Buffer.concat(body)}));
            res.on("error",reject);
          });
          req.on("error",reject);
          req.setTimeout(4200,()=>req.destroy(new Error("fixture timeout")));
          req.end(r.postDataBuffer());
        });
        await route.fulfill(result);
      } catch (err) {
        if (!page.isClosed()) {
          errors.push(err.message);
          await route.abort().catch(()=>{});
        }
      }
    });
    await page.goto(origin+"/");
    await page.locator("#password").fill(code);
    await page.locator("#trustDevice").check();
    await page.locator("#signIn").tap();
    await page.locator("#chat").waitFor();
    const cookies=await context.cookies();
    assert.ok(cookies.some(c=>c.name==="__Host-RoamDeckDevice" && c.httpOnly && c.secure && c.sameSite==="Strict"));
    if (mode==="tailscale") {
      const url=origin+"/#"+sid;
      await page.goto(url);
      await page.locator('#chat[data-screen="thread"]').waitFor();
      const stored=cookies.find(c=>c.name==="__Host-RoamDeckDevice");
      assert.ok(Number.isInteger(dnsPort) && dnsPort > 0);
      const resolver = new (require("node:dns").promises.Resolver)({timeout:1500, tries:1});
      resolver.setServers(["127.0.0.1:"+dnsPort]);
      const answers = await resolver.resolve4(target.hostname);
      assert.deepEqual(answers, ["127.0.0.1"]);
      await assert.rejects(resolver.resolve6(target.hostname), {code:"ENODATA"});
      for (const next of [answers[0],"::1"]) {
        await page.goto("about:blank");
        address=next;
        await page.goto(url);
        await page.locator('#chat[data-screen="thread"]').waitFor();
        assert.ok(await page.locator("#login").isHidden());
        assert.equal(await page.locator("html").getAttribute("data-tailscale"),next==="::1"?null:"true");
        assert.equal(await page.locator("html").getAttribute("data-direct"),"true");
        assert.match(await page.locator("#watchTransport").textContent(),next==="::1"?/IPv6/:/Tailscale IPv4/);
        assert.equal(logins,1);
        assert.deepEqual((await context.cookies()).find(c=>c.name===stored.name),stored);
        if (next!=="::1" && process.env.ROAMDECK_SHOTS)
          await page.screenshot({path:require("node:path").join(process.env.ROAMDECK_SHOTS,"switched.png"),animations:"disabled"});
      }
      assert.deepEqual(errors,[]);
      console.log("PASS one trusted browser, same HTTPS bookmark, IPv6 -> split DNS + Tailscale IPv4 -> IPv6, one login");
      return;
    }
    await page.reload();
    // The project fixture lists a synthetic member without a backing thread.
    // Its 404 navigates to the missing screen, closing any drawer opened earlier.
    if (mode==="new-project") await page.locator('#chat[data-screen="missing"]').waitFor();
    const openSidebar=async()=>{
      await page.locator('#chat:not([data-screen="loading"]) #openDrawer').tap();
      await page.locator('#drawer[data-state="open"] #picker').waitFor();
    };
    await openSidebar();
    if (mode==="rename") {
      const target=page.locator('[data-thread="'+sid+'"]');
      await target.dispatchEvent("pointerdown",{pointerType:"touch",isPrimary:true});
      await page.locator("#threadMenu").waitFor();
      await target.dispatchEvent("pointerup",{pointerType:"touch",isPrimary:true});
      await page.locator("#copyDeepLink").tap();
      assert.equal(await page.evaluate(()=>window.copied),"codex://threads/"+sid);
      await page.locator("#renameChat").tap();
      assert.equal(await page.locator("#renameInput").inputValue(),"待命名");
      await page.locator("#renameInput").fill("旅行路线 🧭");
      await page.locator("#renameSave").tap();
      await target.getByText("旅行路线 🧭",{exact:true}).waitFor();
      await target.tap();
      await page.locator("#chatMenu").tap();
      await page.locator("#copyWebLink").tap();
      const webLink=await page.evaluate(()=>window.copied);
      assert.equal(webLink,origin+"/#"+sid);
      await page.locator("#renameChat").tap();
      assert.equal(await page.locator("#renameInput").inputValue(),"旅行路线 🧭");
      await page.locator("#renameInput").fill("周末旅行 🧭");
      await page.locator("#renameInput").press("Enter");
      await page.locator("#title").filter({hasText:"周末旅行 🧭"}).waitFor();
      await page.goto("about:blank");
      await page.goto(webLink);
      await page.locator("#title").filter({hasText:"周末旅行 🧭"}).waitFor();
      await openSidebar();
      await page.locator("#search").fill("周末旅行");
      await target.waitFor();
      assert.equal(await target.locator(".thread-name").textContent(),"周末旅行 🧭");
      assert.deepEqual(errors,[]);
      console.log("PASS HTTPS browser: Codex deep link, rename from list and chat, reopen web link and search");
      return;
    }
    if (["new-project","new-independent","new-live","new-model"].includes(mode)) {
      await page.locator("#newChat").tap();
      await page.waitForFunction(()=>!document.querySelector("#createProject").disabled);
      const select=page.locator("#createProject");
      assert.equal(await select.inputValue(),"standalone");
      if (mode==="new-project") {
        assert.equal(await select.locator("option").count(),2);
        await select.selectOption({label:"临时项目"});
        await page.locator("#createRoot").selectOption({label:"extra"});
      }
      await page.locator("#createText").fill("ROAM-NEW 新建会话测试");
      assert.equal(await page.locator("#createModelValue").innerText(),"桌面默认");
      if(mode==="new-live") {
        await page.locator("#createModel").tap();
        await page.locator("#modelLive").check();
        await page.keyboard.press("Escape");
      }
      if(mode==="new-model") {
        await page.locator("#createModel").tap();
        await page.locator("#modelChoice input").first().tap();
        assert.ok(await page.locator("#modelDialog").isHidden());
        await page.locator("#firstTune").tap();
        await page.locator("#modelFields").waitFor();
        await page.locator("#effortChoice input[value=high]").check();
        await page.locator("#tierChoice input[value=priority]").check();
        await page.keyboard.press("Escape");
        assert.equal(await page.locator("#firstTuneValue").innerText(),"High · 快速");
        assert.equal(await page.locator("#createText").inputValue(),"ROAM-NEW 新建会话测试");
      }
      const sent=page.waitForResponse(r=>r.url().endsWith("/api/threads/new") && r.request().method()==="POST");
      await page.locator("#createSubmit").tap();
      const result=await (await sent).json();
      assert.equal(result.status,"accepted",result.error);
      await page.waitForURL("**/#"+result.thread);
      await page.locator("#messages").getByText("ROAM-NEW 新建会话测试").first().waitFor();
      if(mode==="new-model"){
        await page.locator("#runningModel").waitFor();
        assert.equal(await page.locator("#runningName").innerText(),(await sent).request().postDataJSON().selection.model);
        assert.equal(await page.locator("#runningEffort").innerText(),"High");
        assert.equal(await page.locator("#runningSpeed").innerText(),"快速");
      }
      if(mode==="new-live"){
        const send=async(text,button)=>{
          await page.locator("#text").fill(text);
          await page.locator(button).tap();
          await page.waitForFunction(()=>!document.querySelector("#text").value);
        };
        await page.locator("#stopReply").waitFor();
        await send("ROAM-STEER","#steer");
        await send("ROAM-QUEUED","#send");
        await page.locator("#queueToggle").tap();
        await page.locator(".guide-action").tap();
        await page.getByText("已引导当前任务。",{exact:true}).waitFor();
        await page.locator("#queue").waitFor({state:"hidden"});
        await page.locator("#messages").getByText("ROAM-QUEUED",{exact:true}).waitFor();
        page.once("dialog",dialog=>dialog.accept());
        await page.locator("#stopReply").tap();
        await page.locator("#modelButton:enabled").tap();
        await page.locator("#modelLive").check();
        await page.keyboard.press("Escape");
        await send("ROAM-RESUME","#send");
        await page.locator("#stopReply").waitFor();
        await send("ROAM-SECOND","#steer");
        await page.locator("#messages").getByText("ROAM-SECOND",{exact:true}).waitFor();
      }
      assert.deepEqual(errors,[]);
      console.log("PASS HTTPS touch, create and open correct new conversation",mode);
      return;
    }
    if (!["shared-steer","shared-stop"].includes(mode)) await page.locator("#drawerPending").tap();
    if (mode==="async") {
      await page.locator('[data-thread="'+sid+'"] .attention-mobile').filter({hasText:"可回答"}).waitFor();
    }
    await page.locator('[data-thread="'+sid+'"]').tap();
    if (mode === "shared-stop") {
      page.once("dialog",dialog=>dialog.accept());
      await page.locator("#stopReply").tap();
      await page.getByText("本轮已中断",{exact:true}).waitFor();
      assert.ok(await page.locator("#stopReply").isHidden());
      assert.deepEqual(errors,[]);
      console.log("PASS shared turn stopped from the empty HTTPS composer");
      return;
    }
    if (mode === "shared-steer") {
      await page.locator("#stopReply").waitFor();
      await page.locator("#text").fill("ROAM-STEER");
      await page.locator("#steer").tap();
      await page.waitForFunction(()=>!document.querySelector("#text").value);
      await page.locator("#text").fill("ROAM-QUEUE");
      await page.locator("#send").tap();
      await page.locator("#queueToggle").tap();
      await page.locator(".guide-action").tap();
      await page.getByText("已引导当前任务。",{exact:true}).waitFor();
      await page.locator("#queue").waitFor({state:"hidden"});
      assert.deepEqual(errors,[]);
      console.log("PASS shared turn: HTTPS touch steer, queue, guide queued");
      return;
    }
    await page.locator("#actionCards button").tap();
    const submit=page.locator('[data-mode="'+(mode==="desktop"?"queue":mode==="async"?"desktop":mode)+'"]');
    if (["accept","cancel"].includes(mode)) {
      assert.match(await page.locator("#actionFields").innerText(),/Write-Output ROAM-FIXTURE/);
      assert.equal(await page.locator('[data-mode="decline"]').count(),0);
      if (mode==="cancel") {
        assert.match(await submit.innerText(),/中断本轮/);
        await submit.tap();
        assert.equal(await submit.innerText(),"确认拒绝并中断");
      } else {
        await submit.tap();
        assert.equal(await submit.innerText(),"确认执行一次");
      }
      assert.equal(submissions.length,0);
      await submit.tap();
      await page.getByText("原请求已结束",{exact:false}).waitFor();
      assert.equal(submissions.length,1);
      assert.equal(submissions[0].mode,"command");
      assert.equal(submissions[0].values,mode);
      assert.deepEqual(errors,[]);
      console.log("PASS shared turn: per-browser HTTPS one-off command",mode);
      return;
    }
    assert.ok(await submit.isDisabled());
    if (mode==="phone") {
      const boxes=page.locator("#actionFields input[type=checkbox]");
      assert.equal(await boxes.count(),2);
      await boxes.first().tap();
      await boxes.last().tap();
      await page.locator("#actionFields textarea").fill("九点");
    } else {
      await page.locator("#actionFields label").filter({hasText:"松绿"}).tap();
      if (mode==="async") {
        assert.ok(await submit.isDisabled());
        const second=page.locator("#actionFields fieldset").nth(1);
        await second.getByText("自己填写").tap();
        await second.locator("textarea").fill("丝绸");
      }
      if (mode==="desktop") {
        assert.ok(!(await page.locator('[data-mode="native"]').count()));
        await page.locator("#actionFields textarea:visible").fill("无");
      }
    }
    await submit.tap();
    const result={native:"原请求已结束",desktop:"回答已排队。桌面原卡仍需单独处理。",async:"已将回答发给当前任务。",phone:"电脑上的提问工具已收到回答。"};
    await page.getByText(result[mode]).waitFor();
    assert.equal(submissions.length,1);
    const expected={phone:{"0":["山路","湖边"],"1":"九点"},native:{style:"松绿"},async:{"0":"松绿","1":"丝绸"},desktop:{"0":"松绿","1":"无"}};
    assert.deepEqual(submissions[0].values,expected[mode]);
    assert.deepEqual(errors,[]);
    console.log("PASS mobile browser on IPv6 TLS fixture: pair, trust, reload, pending filter, touch, one submission",mode);
  } finally {
    await browser.close();
  }
}
run().catch(err=>{console.error(err.message);process.exitCode=1;});
