// Exercise our own hidden release WebView and its packaged stdio backend. No desktop takeover.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const {spawn} = require("node:child_process");
const {randomBytes} = require("node:crypto");
const {setTimeout: wait} = require("node:timers/promises");
const {chromium} = require(require.resolve("playwright-core", {paths:[__dirname,
  path.join(os.homedir(), ".cache/codex-runtimes/codex-primary-runtime/dependencies/node")]}));

const app = path.resolve(process.argv[2]);
const frameOnly = process.argv.includes("--frame");
const isRoamDeck = path.basename(app).toLowerCase() === "roamdeck.exe";
const root = fs.mkdtempSync(path.join(os.tmpdir(),"roamdeck-window-test-"));
const password = randomBytes(24).toString("hex"), token = randomBytes(32).toString("hex");
const isolated = process.argv.includes("--isolated");
const trayTest = process.argv.includes("--tray");
if (trayTest) assert.ok(isolated && frameOnly,"Use a separately identified offline test with both windows hidden");
if (isolated) assert.ok(fs.readFileSync(app).includes("local.neko.relay.validation"),"Use a separately identified test build");
let port=8791;
const origin = () => "http://127.0.0.1:"+port;
async function until(fn, label, timeout = 18000) {
  const start = Date.now();
  while (Date.now()-start < timeout) { const value = await fn(); if (value) return value; await wait(100); }
  throw Error("Timed out: " + label);
}
function portOpen() {
  return new Promise(resolve => {
    const s = net.connect(port,"127.0.0.1");
    s.on("connect", () => {s.destroy(); resolve(true);});
    s.on("error", () => resolve(false));
  });
}
function devtoolsFile(folder, depth=0) {
  if (!fs.existsSync(folder) || depth>3) return;
  const file=path.join(folder,"DevToolsActivePort");
  if(fs.existsSync(file)) return file;
  for(const f of fs.readdirSync(folder,{withFileTypes:true})) if(f.isDirectory() && !f.isSymbolicLink()) {
    const match=devtoolsFile(path.join(folder,f.name),depth+1);
    if(match) return match;
  }
}
async function windowTest(profileName, test) {
  const profile=path.join(root,profileName);
  const env={...process.env,LOCALAPPDATA:path.join(root,"local"),ROAMDECK_DIRECT_ONCE:"0",
    [isRoamDeck ? "ROAMDECK_TEST_HIDDEN" : "NEKO_RELAY_TEST_HIDDEN"]:"1",
    WEBVIEW2_USER_DATA_FOLDER:profile,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:"--remote-debugging-port=0 --remote-debugging-address=127.0.0.1 --disable-background-networking --disable-sync"};
  fs.mkdirSync(env.LOCALAPPDATA,{recursive:true});
  if(trayTest) delete env.ROAMDECK_TEST_HIDDEN;
  const proc=spawn(app,trayTest?["--autostart"]:[],{cwd:path.dirname(app),env,windowsHide:true,stdio:"ignore"});
  const ended=new Promise(resolve => proc.once("exit",resolve));
  let browser;
  try {
    const active=await until(()=> {if(proc.exitCode!==null) throw Error("Desktop exited before opening its isolated WebView");return devtoolsFile(profile);},"private WebView readiness");
    const [port,wsPath]=fs.readFileSync(active,"utf8").trim().split(/\r?\n/);
    assert.match(port,/^\d+$/);assert.match(wsPath,/^\/devtools\/browser\/[\w-]+$/);
    browser=await chromium.connectOverCDP("ws://127.0.0.1:"+port+wsPath);
    const page=await until(()=>browser.contexts().flatMap(c=>c.pages()).find(p=>/^https?:\/\/tauri\.localhost\/?(?:index\.html)?$/.test(p.url())),"packaged local page");
    const get=id=>page.evaluate(id=>document.getElementById(id)?.textContent,id);
    const click=id=>page.evaluate(id=>{const b=document.getElementById(id);if(b.disabled)throw Error("control disabled: "+id);b.click();},id);
    const set=(id,value)=>page.evaluate(([id,v])=>{document.getElementById(id).value=v;},[id,value]);
    const modern=await page.evaluate(()=>!!document.getElementById("viewWelcome"));
    await until(async()=>modern ? /已共享|独立运行/.test(await get("desktopState")) :
      await get("desktopState")==="运行中","native IPC and real Desktop detection");
    if(isRoamDeck) {
      assert.equal(await page.title(),"漫游终端 · RoamDeck");
      assert.equal(await page.locator(".brand strong").textContent(),"漫游终端 RoamDeck");
      assert.equal(await page.evaluate(()=>window.__TAURI__.window.getCurrentWindow().title()),"漫游终端 · RoamDeck");
      if (frameOnly) {
        if (trayTest) {
          const menu=await until(()=>browser.contexts().flatMap(c=>c.pages()).find(p=>p.url().endsWith("/tray.html")),"packaged tray page");
          const current=await menu.evaluate(()=>window.__TAURI__.core.invoke("tray_action",{action:"status"}));
          assert.equal(current.operation,"home");
          assert.equal(current.line,"手机入口已关闭");
          assert.deepEqual(Object.keys(current).sort(),["auto","badge","detail","label","line","operation","tone"]);
          await assert.rejects(menu.evaluate(()=>window.__TAURI__.core.invoke("control",{action:"status",fields:{}})));
          await assert.rejects(page.evaluate(()=>window.__TAURI__.core.invoke("tray_action",{action:"status"})));
          await assert.rejects(page.evaluate(()=>window.__TAURI__.core.invoke("control",{action:"startup_begin",fields:{}})));
          const startupState=await page.evaluate(async()=>{
            const app=window.__TAURI__, control=(action,fields={})=>app.core.invoke("control",{action,fields});
            const before=await control("status");
            const on=await control("startup_configure",{restoreDirect:true});
            const off=await control("startup_configure",{restoreDirect:false});
            return [await app.window.getCurrentWindow().isVisible(),before.startup.restoreDirect,
              on.startup.restoreDirect, on.startup.armed, off.startup.restoreDirect, off.activeEntries];
          });
          assert.deepEqual(startupState,[false,false,true,false,false,[]]);
          console.log("PASS hidden sign-in launch, packaged tray and command isolation, opt-in preference round trip");
        }
        const frame = await page.evaluate(async()=>{
          const win = window.__TAURI__.window.getCurrentWindow();
          return {forced:matchMedia("(forced-colors: active)").matches,
            styled:document.documentElement.classList.contains("dark-caption"),
            controls:await Promise.all([win.isDecorated(),win.isResizable(),win.isMinimizable(),
              win.isMaximizable(),win.isClosable()])};
        });
        assert.deepEqual(frame.controls,[true,true,true,true,true]);
        if (Number(os.release().split(".")[2])>=22000) {
          assert.equal(frame.styled,!frame.forced,"DWM must accept the caption, text and border settings");
        }
      }
      if (frameOnly || /-r[56]-win-x64/i.test(app)) {
        if(modern) assert.equal(await page.locator("#heroCard").count(),1);
        else assert.equal(await page.locator("svg.devices .route").count(),1);
        const client=await page.context().newCDPSession(page);
        await client.send("DOM.enable");
        await client.send("CSS.enable");
        const {root}=await client.send("DOM.getDocument");
        const {nodeId}=await client.send("DOM.querySelector",{nodeId:root.nodeId,selector:".brand strong"});
        await page.evaluate(()=>document.fonts.ready);
        const {fonts}=await client.send("CSS.getPlatformFontsForNode",{nodeId});
        assert.ok(fonts.some(f=>/Source Han Sans|思源黑体/.test(f.familyName) && f.glyphCount>=4),
          "Expected the release to render its Chinese branding in Source Han Sans CN");
        await client.detach();
      }
    }
    await test({page,get,click,set,modern});
  } finally {
    if(proc.exitCode===null) proc.kill();
    await Promise.race([ended,wait(5000)]);
    if(browser) await browser.close().catch(()=>{});
  }
}
async function request(route, body, session={}) {
  return fetch(origin()+route,{method:body===undefined ? "GET":"POST", redirect:"manual",
    headers:{Origin:origin(),"Content-Type":"application/json",...session},body:body===undefined ? undefined:JSON.stringify(body)});
}
async function main() {
  if (frameOnly) {
    await windowTest("frame",async({page})=>{
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    });
    console.log("PASS native window controls, frame styling, running Desktop, Source Han Sans CN, no gateway opened");
    return;
  }
  const fixture = path.join(__dirname,"desktop-fixture.local.json");
  assert.ok(fs.existsSync(fixture),"Missing tests/desktop-fixture.local.json. See docs/开发与测试.md");
  const {thread:sid,reply} = JSON.parse(fs.readFileSync(fixture,"utf8").replace(/^\uFEFF/,""));
  assert.match(sid,/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i);
  assert.ok(typeof reply==="string" && reply.trim());
  const thread = "/api/threads/"+sid;
  if (!isolated) assert.equal(await portOpen(),false,"Existing gateway left alone; test requires a free 8791");
  await windowTest("first",async({page,get,click,set,modern})=>{
    if (modern) {
      assert.ok(await page.evaluate(()=>!document.getElementById("viewWelcome").hidden));
      await click("welcomeSkip");
      await until(()=>page.evaluate(()=>!document.getElementById("viewHome").hidden),"skip without credentials");
      assert.deepEqual(await page.evaluate(async()=>{
        const s=await window.__TAURI__.core.invoke("control",{action:"status",fields:{}});
        return [s.setup,s.hasPassword,s.activeEntries,s.bridge];
      }),[true,false,[],"off"]);
      await click("openSettings");
      assert.ok(await page.locator("#localStartBtn").isDisabled());
      await set("pwdInput",password);
      await page.evaluate(()=>document.querySelector("#pwdForm").requestSubmit());
      await until(()=>page.evaluate(()=>document.querySelector("#pwdForm").hidden),"password saved");
      await click("localStartBtn");
      await until(async()=>/可收发/.test(await get("bridgeStateBadge")),"local preview ready");
      const refreshPort = async()=> {
        port = await page.evaluate(async()=>(await window.__TAURI__.core.invoke("control",{action:"status",fields:{}})).localPort);
        if(isolated) assert.ok(port>0 && ![8791,8792,48673].includes(port));
      };
      await refreshPort();
      assert.equal((await request(thread)).status,401);
      const login=await request("/api/login",{username:"admin",password});
      assert.equal(login.status,200);
      const session={Cookie:login.headers.get("set-cookie").split(";")[0],"X-CSRF-Token":(await login.json()).csrf};
      const response=await request(thread,undefined,session);
      assert.equal(response.status,200);
      assert.ok((await response.json()).turns.some(t=>t.status==="completed" && t.messages.some(m=>m.text===reply)));
      assert.equal((await request(thread+"/decide",{choice:"decline"},session)).status,503);
      assert.equal((await request("/api/raw",{},session)).status,404);
      assert.equal((await request(thread+"/send",{id:"invalid",text:""},session)).status,400);
      assert.equal((await request(thread+"/send",{}, {Cookie:session.Cookie})).status,403);
      await click("stopAllBtn"); await until(async()=>await get("bridgeStateBadge")==="已停止","stop releases listener");
      assert.equal(await portOpen(),false);
      await click("readonlyToggle"); await click("localStartBtn");
      await until(async()=>/只读/.test(await get("bridgeStateBadge")),"read-only start");
      await refreshPort();
      const ro=await request("/api/login",{username:"admin",password});
      assert.equal(ro.status,200);
      const roSession={Cookie:ro.headers.get("set-cookie").split(";")[0],"X-CSRF-Token":(await ro.json()).csrf};
      assert.equal((await request(thread+"/send",{},roSession)).status,403);
      await click("stopAllBtn"); await until(async()=>await get("bridgeStateBadge")==="已停止","read-only stop");
      await click("backBtn"); await click("openChannels");
      await until(()=>page.evaluate(()=>!document.querySelector("#ngrokEditBtn").disabled),"channels");
      await click("ngrokEditBtn");
      await set("ngrokDomain","unrelated.example");await set("ngrokEmail","owner@example.invalid");await set("ngrokToken",token);
      await page.evaluate(()=>document.querySelector("#ngrokForm").requestSubmit());
      await until(async()=>Boolean(await get("ngrokError")),"invalid provider rejected");
      await set("ngrokDomain","acceptance-fixture.ngrok-free.app");
      await page.evaluate(()=>document.querySelector("#ngrokForm").requestSubmit());
      await until(()=>page.evaluate(()=>document.querySelector("#ngrokForm").hidden),"save only");
      const encrypted=fs.readFileSync(path.join(root,"local/NekoCodexMobile/desktop-settings.bin"));
      assert.ok(!encrypted.includes(token) && !encrypted.includes("owner@example.invalid"));
      assert.equal(await portOpen(),false);
      return;
    }
    assert.ok(await page.evaluate(()=>document.getElementById("wizard").open));
    await set("password",password);await click("later");
    await until(()=>page.evaluate(()=>!document.getElementById("wizard").open),"first-run password");
    if (/-r6-win-x64/i.test(app)) {
      await click("lanButton");
      await until(()=>page.evaluate(()=>document.querySelector("#lanDialog").open &&
        !document.getElementById("lanRefresh").disabled),"private network discovery");
      assert.equal(await page.evaluate(()=>document.querySelector("#lanActive").hidden),true);
      assert.equal(await portOpen(),false);
      await click("lanClose");
    }
    await click("localAction");
    await until(async()=>await get("bridgeState")==="可收发","one-click start");
    assert.equal((await request(thread)).status,401);
    assert.equal((await request(thread+"/send",{})).status,401);
    const login=await request("/api/login",{username:"admin",password});
    assert.equal(login.status,200);
    const session={Cookie:login.headers.get("set-cookie").split(";")[0],"X-CSRF-Token":(await login.json()).csrf};
    const response=await request(thread,undefined,session);assert.equal(response.status,200);
    assert.ok((await response.json()).turns.some(t=>t.status==="completed" && t.messages.some(m=>m.text===reply)));
    assert.equal((await request(thread+"/decide",{choice:"decline"},session)).status,503);
    assert.equal((await request("/api/raw",{},session)).status,404);
    assert.equal((await request(thread+"/send",{id:"invalid",text:""},session)).status,400);
    assert.equal((await request(thread+"/send",{}, {Cookie:session.Cookie})).status,403);
    await click("localAction");await until(async()=>!(await portOpen()),"stop releases 8791");
    await until(async()=>await get("bridgeState")==="已停止","stopped status");
    await click("readonly");await click("localAction");
    await until(async()=>await get("bridgeState")==="只读","read-only start");
    const ro=await request("/api/login",{username:"admin",password});
    const roSession={Cookie:ro.headers.get("set-cookie").split(";")[0],"X-CSRF-Token":(await ro.json()).csrf};
    assert.equal((await request(thread+"/send",{},roSession)).status,403);
    await click("localAction");await until(async()=>await get("bridgeState")==="已停止","read-only stop");
    await click("edgeAction");
    await set("domain","https://unrelated.example");await set("email","owner@example.invalid");await set("token",token);await click("next");
    await until(async()=>Boolean(await get("formError")),"invalid provider hostname rejected");
    await set("domain","acceptance-fixture.ngrok-free.app");await click("next");
    await until(()=>page.evaluate(()=>!document.getElementById("wizard").open),"save without publishing");
    assert.equal(await get("edgeState"),"未开启");assert.equal(await portOpen(),false);
    assert.equal(await page.evaluate(()=>document.getElementById("edgeAction").disabled),true);
    await click("readonly");
    assert.equal(await page.evaluate(()=>document.getElementById("edgeAction").disabled),false);
    const encrypted=fs.readFileSync(path.join(root,"local/NekoCodexMobile/desktop-settings.bin"));
    assert.ok(!encrypted.includes(token) && !encrypted.includes("owner@example.invalid"));
    const dims=await page.evaluate(async()=>{
      await document.fonts.ready;
      const brand=document.querySelector(".brand strong");
      return [document.documentElement.scrollWidth<=innerWidth,document.fonts.check(getComputedStyle(brand).font,brand.textContent),document.getElementById("copy").disabled];
    });assert.deepEqual(dims,[true,true,true]);
  });
  await windowTest("second",async({page,get,click,modern})=>{
    if (modern) {
      const status=await page.evaluate(()=>window.__TAURI__.core.invoke("control",{action:"status",fields:{}}));
      assert.deepEqual([status.hasPassword,status.configured,status.activeEntries,status.bridge],[true,true,[],"off"]);
      assert.equal(status.domain,"acceptance-fixture.ngrok-free.app");
      await click("openSettings"); await click("localStartBtn");
      await until(async()=>/可收发/.test(await get("bridgeStateBadge")),"second launch");
      port=await page.evaluate(async()=>(await window.__TAURI__.core.invoke("control",{action:"status",fields:{}})).localPort);
      assert.equal(await portOpen(),true);
      return;
    }
    assert.equal(await page.evaluate(()=>document.getElementById("wizard").open),false);
    assert.equal(await get("edgeAction"),"开启外网");
    assert.equal(await get("edgeState"),"未开启");
    await click("localAction");await until(async()=>await get("bridgeState")==="可收发","second launch");
  });
  await until(async()=>!(await portOpen()),"window exit releases bridge");
  console.log("PASS real hidden Tauri/WebView2, two ordinary-user launches, setup/DPAPI, real Desktop detection, original completed turn, authenticated controls, local/readonly start-stop, closed on exit, no tunnel");
}
main().catch(err=>{console.error(String(err.message).replaceAll(password,"[redacted]").replaceAll(token,"[redacted]"));process.exitCode=1;}).finally(async()=>{
  await wait(400);
  const real=fs.realpathSync(root), temp=fs.realpathSync(os.tmpdir());
  // WebView2 may still hold profile files briefly after the desktop process exits.
  if(path.dirname(real)===temp && path.basename(real).startsWith("roamdeck-window-test-"))
    await fs.promises.rm(real,{recursive:true,force:true,maxRetries:10,retryDelay:200});
});
