// Used only by bridge_flow.py with a temporary fixture server.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const {homedir} = require("node:os");
const {join} = require("node:path");
const {chromium} = require(require.resolve("playwright-core", {paths:[
  __dirname, join(homedir(), ".cache/codex-runtimes/codex-primary-runtime/dependencies/node")
]}));
const test = JSON.parse(fs.readFileSync(0,"utf8"));
const origin = "http://"+test.host+":" + test.port;

async function run() {
  const browser = await chromium.launch({channel:"msedge",headless:true,chromiumSandbox:true,
    args:["--disable-background-networking","--disable-sync","--no-proxy-server",
      "--host-resolver-rules="+(test.host==="phone.test"?"MAP phone.test 127.0.0.1, MAP * ~NOTFOUND":"MAP * ~NOTFOUND, EXCLUDE "+test.host)]});
  const context = await browser.newContext({viewport:{width:390,height:844},locale:"zh-CN",
    isMobile:true,hasTouch:true,permissions:[],colorScheme:"dark"});
  try {
    const page = await context.newPage();
    const requests = [], errors = [];
    context.on("request",r=>{
      const u = new URL(r.url());
      if (u.protocol === "edge:") return; // Edge's built-in download panel.
      if (u.origin !== origin && u.protocol!=="blob:" && u.protocol!=="data:") errors.push("unexpected " + u.protocol + " " + u.hostname);
      requests.push(u.pathname);
    });
    page.on("pageerror",e=>errors.push(e.message));
    page.setDefaultTimeout(8500);
    const client=await context.newCDPSession(page);
    await client.send("DOM.enable");
    await client.send("CSS.enable");
    await client.send("CSS.setLocalFontsEnabled",{enabled:false});
    await page.goto(origin+"/");
    if (test.host==="127.0.0.1") await page.locator("#username").fill("demo");
    else {
      await page.getByText(test.tailscale?"Tailscale 配对":"局域网配对",{exact:true}).waitFor();
      if (test.tailscale) {
        assert.match(await page.locator(".welcome p").innerText(),/IPv4/);
        assert.doesNotMatch(await page.locator("#login").innerText(),/局域网|同一 Wi-Fi|IPv6/);
        assert.ok(await page.locator("#trustOption").isHidden());
      }
      assert.equal(await page.evaluate(()=>isSecureContext),false);
      assert.ok(await page.locator("#username").isHidden());
      assert.equal(await page.locator("#password").getAttribute("inputmode"),"numeric");
      if (process.env.ROAMDECK_SHOTS) {
        fs.mkdirSync(process.env.ROAMDECK_SHOTS,{recursive:true});
        await page.screenshot({path:join(process.env.ROAMDECK_SHOTS,"pair.png"),animations:"disabled"});
      }
    }
    await page.locator("#password").fill(test.password);
    await page.locator("#signIn").click();
    await page.locator('#chat[data-screen="thread"]').waitFor();
    await page.locator("#messages table").waitFor();
    await page.evaluate(()=>document.fonts.ready);
    assert.equal(await page.locator("#messages .question-reply dd .katex").count(),1);
    assert.equal(await page.locator("#messages .math-block .katex-display").count(),2);
    assert.equal(await page.locator("#messages .katex-error").count(),0);
    assert.ok(await page.evaluate(()=>[...document.fonts].some(f=>f.family==="KaTeX_Main" && f.status==="loaded")));
    const doc=await client.send("DOM.getDocument");
    const {nodeId}=await client.send("DOM.querySelector",{nodeId:doc.root.nodeId,selector:"#title"});
    const {fonts}=await client.send("CSS.getPlatformFontsForNode",{nodeId});
    assert.ok(fonts.some(f=>f.familyName==="RoamDeck Mobile UI" && f.glyphCount>0));
    assert.equal(requests.filter(p=>p.endsWith("/file")).length,0);
    assert.equal(requests.filter(p=>p==="/api/auth").length,1);
    const bytes=()=>page.evaluate(()=>performance.getEntriesByType("resource")
      .filter(e=>!/\/api\//.test(e.name)).reduce((n,e)=>n+e.transferSize,0));
    const cold=await bytes();
    if (process.env.ROAMDECK_SHOTS) {
      fs.mkdirSync(process.env.ROAMDECK_SHOTS,{recursive:true});
      await page.screenshot({path:join(process.env.ROAMDECK_SHOTS,"chat.png"),animations:"disabled"});
    }
    await page.locator("#messages .file").first().click();
    await page.locator("#previewImage").waitFor();
    assert.equal(await page.locator("#previewImage").evaluate(e=>e.naturalWidth),192);
    await page.locator("#closeViewer").click();
    await page.locator("#messages .file").nth(1).click();
    const canvas=page.locator("#documentBody canvas");
    await canvas.waitFor();
    assert.ok(await canvas.evaluate(c=>c.height>c.width));
    await page.locator("#documentZoom").click();
    assert.ok(await page.locator("#documentScroll").evaluate(el=>el.scrollWidth>el.clientWidth));
    await page.locator("#documentNext").click();
    await page.getByText("2 / 2",{exact:true}).waitFor();
    assert.ok(await canvas.evaluate(c=>c.width>c.height));
    await page.locator("#documentClose").click();
    await page.locator("#messages .file").nth(2).click();
    await page.locator("#documentBody").filter({hasText:/^OK$/}).waitFor();
    assert.equal(requests.filter(p=>p.endsWith("/file")).length,4);
    const download=page.waitForEvent("download");
    await page.locator("#documentDownload").click();
    const docFile=await download;
    assert.equal(docFile.suggestedFilename(),"检查记录.txt");
    assert.equal(fs.readFileSync(await docFile.path(),"utf8"),"OK");
    await page.locator("#documentClose").click();
    const inline=page.locator("#messages .message a.file"), report=page.locator("#documentBody");
    const tabs=()=>context.pages().map(p=>new URL(p.url())).filter(u=>u.protocol!=="edge:").map(u=>u.origin);
    assert.equal(await inline.count(),5);
    assert.equal(await page.locator("#messages article > .file").count(),0);
    const beforeReport=requests.filter(p=>p.endsWith("/file")).length;
    await page.locator("#text").fill("保留草稿");
    await inline.last().tap();
    await page.locator("#notice").filter({hasText:"文件不在当前项目的可读范围内。请把文件复制到项目里"}).waitFor();
    assert.deepEqual(tabs(),[origin]);
    await page.locator("#messages .message strong a.file").tap();
    const frame=page.frameLocator("#reportFrame");
    await frame.locator('body[data-interactive="ready"] table').waitFor();
    assert.equal(await page.locator("#reportFrame").getAttribute("sandbox"),"allow-scripts");
    await page.locator("#reportRead").tap();
    await report.locator("table").waitFor();
    assert.equal(await report.locator("script,style,iframe").count(),0);
    assert.equal(requests.filter(p=>p.endsWith("/file")).length,beforeReport+2);
    await report.locator(".report-jump").first().tap();
    await report.locator(".report-photo").first().tap();
    await page.locator("#pictureFrame ellipse").waitFor();
    await page.locator("#toggleOverlay").tap();
    assert.ok(await page.locator("#pictureFrame svg").isHidden());
    await page.locator("#closeViewer").tap();
    await report.locator(".report-tabs button").last().tap();
    await report.locator(".report-tabs .report-photo").tap();
    await page.locator("#previewImage").waitFor();
    assert.equal(await page.locator("#previewImage").evaluate(e=>e.naturalWidth),192);
    await page.locator("#closeViewer").tap();
    await report.getByText("加载对比图").tap();
    await report.locator(".compare-stage").waitFor();
    await report.locator(".compare-stage").tap({position:{x:30,y:30}});
    assert.ok(Number(await report.locator("input[type=range]").inputValue())<30);
    await report.getByText("之后原图").tap();
    await page.locator("#previewImage").waitFor();
    await page.locator("#closeViewer").tap();
    await report.locator(".report-link").tap();
    await report.getByText("全部通过").waitFor();
    assert.ok(await page.locator("#documentDownload").isHidden());
    await page.locator("#documentBack").tap();
    await report.getByText("测试报告").waitFor();
    await page.locator("#documentClose").tap();
    assert.equal(await page.locator("#text").inputValue(),"保留草稿");
    assert.deepEqual(tabs(),[origin]);
    for (const [i,message] of ["测试消息一","测试消息二"].entries()) {
      await page.locator("#text").fill(message);
      if (i===1) {
        await page.getByText("测试回信 1",{exact:true}).evaluate(e=>getSelection().selectAllChildren(e));
        await page.locator("#noteSelection").tap();
        await page.locator("#noteText").fill("请检查这句。");
        assert.ok(await page.locator("#send").isEnabled());
      }
      await page.locator("#send").click();
      await page.getByText("测试回信 "+(i+1),{exact:true}).waitFor();
      await page.waitForFunction(()=>document.querySelector("#text").value==="");
      assert.equal(await page.getByText(message,{exact:true}).count(),1);
      assert.equal(requests.filter(p=>p.endsWith("/receipt")).length,i);
    }
    await page.reload();
    await page.getByText("测试回信 2",{exact:true}).waitFor();
    assert.equal(await page.locator("article.user .annotation blockquote").innerText(),"测试回信 1");
    assert.equal(await page.locator("article.user .annotation .comment").innerText(),"请检查这句。");
    assert.equal(await page.locator("#notePicks button").count(),0);
    await page.evaluate(()=>document.fonts.ready);
    const warm=await bytes();
    assert.equal(requests.filter(p=>p.endsWith("/send")).length,2);
    await page.locator("#openDrawer").click();

    await page.locator("#logout").click();
    await page.locator("#login").waitFor();
    assert.equal(await page.locator("#messages article").count(),0);
    assert.deepEqual([...new Set(errors)],[]);
    console.log("PASS loaded bundled UI font, preview/download, clean + lost confirmation, reload, logout");
    console.log("Static asset transferSize (including headers) first load / reload",cold,warm);
  } finally { await browser.close(); }
}
run().catch(err=>{console.error(err.stack.replaceAll(test.password,"[redacted]"));process.exitCode=1;});
