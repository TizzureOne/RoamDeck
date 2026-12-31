// Run via report_flow.py against a disposable loopback server and synthetic thread.
const assert=require("node:assert/strict"), fs=require("node:fs");
const {homedir}=require("node:os"), {join}=require("node:path");
const {chromium}=require(require.resolve("playwright-core",{paths:[
  __dirname,join(homedir(),".cache/codex-runtimes/codex-primary-runtime/dependencies/node")
]}));
const test=JSON.parse(fs.readFileSync(0,"utf8")), origin=test.origin || "http://127.0.0.1:"+test.port;
const shots=process.env.ROAMDECK_SHOTS;

async function viaLoopbackTLS(route,url) {
  const https=require("node:https"),request=route.request();
  assert.equal(url.hostname,"rd.phone.example.test");
  assert.equal(url.protocol,"https:");
  const headers={...await request.allHeaders(),host:url.host};
  const reply=await new Promise((resolve,reject)=>{
    const req=https.request({host:"::1",port:url.port,method:request.method(),path:url.pathname+url.search,
      servername:url.hostname,ca:test.certificate,headers,agent:false},res=>{
      const body=[];
      res.on("data",chunk=>body.push(chunk));
      res.on("end",()=>resolve({status:res.statusCode,body:Buffer.concat(body),
        headers:Object.fromEntries(Object.entries(res.headers).map(([k,v])=>[k,[v].flat().join("\n")]))}));
      res.on("error",reject);
    });
    req.on("error",reject);
    req.setTimeout(8000,()=>req.destroy(new Error("fixture timeout")));
    req.end(request.postDataBuffer());
  });
  return route.fulfill(reply);
}

async function run() {
  const browser=await chromium.launch({channel:"msedge",headless:true,chromiumSandbox:true,
    args:["--disable-background-networking","--disable-sync","--no-proxy-server","--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"]});
  const ctx=await browser.newContext({viewport:{width:390,height:844},locale:"zh-CN",isMobile:true,hasTouch:true,
    permissions:[],colorScheme:"light",reducedMotion:"reduce",acceptDownloads:false});
  const page=await ctx.newPage(), blocked=[],files=[], downloads=[],errors=[];
  const relative=[], failures=[];
  let framePolicy="", layout;
  page.setDefaultTimeout(8000);
  async function shot(name) {
    if (!shots) return;
    fs.mkdirSync(shots,{recursive:true});
    await page.screenshot({path:join(shots,name+".png"),animations:"disabled"});
  }
  try {
    page.on("download",d=>downloads.push(d.suggestedFilename()));
    page.on("pageerror",e=>errors.push(e.message.slice(0,150)));
    page.on("response",r=>{
      const path=new URL(r.url()).pathname;
      if (path==="/report-frame.html") framePolicy=r.headers()["content-security-policy"];
      if (path.endsWith("/file") && new URL(r.url()).searchParams.get("layout")==="1") layout=r.json();
      if (r.status()>=400 && ![401,304].includes(r.status())) console.log("status",r.status(),path);
      if (new URL(r.url()).searchParams.has("dynamic")) {
        if (r.status()!==200 || r.headers()["content-type"]!=="application/octet-stream" ||
            !/^(image|video)\//.test(r.headers()["x-report-type"])) failures.push(r.status());
      }
    });
    await ctx.route("**/*",async route=>{
      const request=route.request(),u=new URL(request.url());
      if (u.origin!==origin || u.pathname.includes("boundary-probe")) {
        blocked.push(u.origin+u.pathname.slice(0,70));
        return route.abort();
      }
      if (u.pathname.endsWith("/file")) files.push(u.searchParams);
      if (u.searchParams.has("dynamic")) {
        const key=decodeURIComponent(request.headers()["x-report-path"]);
        relative.push(key);
        assert.equal(u.pathname.endsWith("/file"),true);
        assert.equal(u.searchParams.get("preview"),"1");
        assert.equal(u.searchParams.has("asset"),false);
        if (key.endsWith("old.png")) await new Promise(resolve=>setTimeout(resolve,130));
      }
      return test.certificate ? viaLoopbackTLS(route,u) : route.continue();
    });
    const card=name=>page.locator(".result-main").filter({has:page.getByText(test.labels[name],{exact:true})}).first();
    const root=await page.goto(origin+"/");
    const mainPolicy=root.headers()["content-security-policy"];
    assert.ok(mainPolicy.includes("frame-src "+origin+"/report-frame.html"));
    assert.ok(!mainPolicy.includes("unsafe-inline"));
    const manifest=await page.evaluate(async()=>{
      const res=await fetch(document.querySelector('link[rel="manifest"]').href);
      return {data:await res.json(),type:res.headers.get("content-type")};
    });
    assert.match(manifest.type,/application\/manifest\+json/);
    assert.equal(manifest.data.display,"standalone");
    assert.equal(manifest.data.name,"漫游终端");
    for (const icon of manifest.data.icons) {
      const size=await page.evaluate(async url=>{
        const img=new Image(); img.src=url; await img.decode();
        return img.naturalWidth+"x"+img.naturalHeight;
      },icon.src);
      assert.equal(size,icon.sizes);
    }
    assert.ok(await page.evaluate(()=>document.querySelector('meta[name="apple-mobile-web-app-capable"]').content==="yes"));
    console.log("PASS manifest, icons and application CSP");
    if (test.certificate) {
      assert.equal(root.headers()["cross-origin-resource-policy"],"same-origin");
      assert.equal(await page.evaluate(()=>window.isSecureContext),true);
    } else await page.locator("#username").fill("demo");
    await page.locator("#password").fill(test.password);
    await page.locator("#signIn").click();
    await page.locator('#chat[data-screen="thread"]').waitFor();
    await page.locator(".result-main").first().waitFor();
    if (test.certificate) {
      const cookies=await ctx.cookies();
      assert.ok(cookies.some(c=>c.name==="__Host-RoamDeckDevice" && c.httpOnly && c.secure && c.sameSite==="Strict"));
      console.log("PASS paired over IPv6 HTTPS with per-test CA and restricted device cookie");
    }
    assert.equal(files.length,0);
    assert.equal(await page.locator(".computer-link").count(),2);
    assert.equal(await page.locator(".computer-link:is([href],.inline-ref)").count(),0);
    const hints=await page.locator(".computer-link").allTextContents();
    assert.ok(hints.some(text=>text.includes("请打开")) && hints.some(text=>text.includes("请让 Codex 附上")));
    await page.locator(".computer-link").first().evaluate(el=>el.scrollIntoView({block:"start",behavior:"instant"}));
    await shot("cards");
    await page.locator("#text").fill("报告验收草稿");
    const frame=page.frameLocator("#reportFrame");
    const chart=page.locator(".message .result-main").filter({hasText:"交互图"});
    assert.equal(await chart.count(),1);
    assert.equal(await page.locator(".result-main").filter({hasText:"交互图"}).count(),1);
    assert.doesNotMatch(await page.locator("#messages").innerText(),/visualize|local-chart\.html/);
    assert.match(await chart.evaluate(el=>el.closest(".message").innerText),/切换状态[\s\S]*交互图[\s\S]*图表下方/);
    await chart.tap();
    const toggle=frame.getByRole("button",{name:"切换"});
    await toggle.waitFor();
    assert.equal(files.length,1);
    assert.equal(files[0].get("layout"),"1");
    assert.equal(await frame.locator("circle").evaluate(el=>getComputedStyle(el).fill!=="rgb(0, 0, 0)"),true);
    assert.ok((await toggle.boundingBox()).height>=40);
    await toggle.tap();
    assert.equal(await toggle.getAttribute("aria-pressed"),"true");
    await page.locator("#documentClose").tap();
    console.log("PASS visualization at original position, themed SVG, on-demand interaction");
    // Default saver on an unknown network. Only the style and script
    // dependencies may be fetched before pictures are enabled.
    const saver=test.reports.includes("rikka") ? "rikka" : "sample";
    await card(saver).tap();
    await page.locator("#reportPictures").waitFor();
    assert.match(await page.locator("#documentNote").innerText(),/点图单独加载/);
    const display=(await layout).display;
    const deferred=display.assets.filter(ref=>ref.lazy).map(ref=>ref.key);
    assert.ok(deferred.length);
    assert.equal(files.filter(q=>deferred.includes(q.get("asset"))).length,0);
    assert.equal(files.filter(q=>q.get("image")==="1").length,0);
    await frame.locator("body").evaluate(()=>document.fonts.ready.then(()=>true));
    await shot("saver");
    const eager=files.length;
    const initialBytes=await page.evaluate(()=>performance.getEntriesByType("resource")
      .filter(r=>new URL(r.name).pathname.endsWith("/file")).reduce((sum,entry)=>sum+entry.encodedBodySize,0));
    console.log("initial preview body bytes",initialBytes);
    await page.locator("#reportPictures").tap();
    await frame.locator("img[data-rd-asset]:not([width])").first().scrollIntoViewIfNeeded();
    await frame.locator("img[data-rd-asset]:not([width])[src]").first().waitFor();
    assert.ok(files.length>eager);
    await page.locator("#documentClose").tap();
    console.log("PASS saver",saver,"initial requests",eager,"deferred",deferred.length,"lazy requests before enable 0");
    // Opening an interactive report in saver mode must still satisfy
    // script-driven decode(), without activating a passive static picture.
    await card("dynamic").tap();
    await frame.getByText("逐帧 1",{exact:true}).waitFor();
    const dynamic=(await layout).display;
    assert.match(dynamic.dynamic,/^[0-9a-f]{16}$/);
    assert.ok(dynamic.assets.some(a=>a.rawJSON && a.size>1024*1024));
    assert.equal(await frame.locator("#still").getAttribute("src"),null);
    assert.equal(await frame.locator("#pair img").count(),2);
    const sizes=()=>frame.locator("#pair img").evaluateAll(nodes=>nodes.map(im=>im.naturalWidth));
    assert.deepEqual(await sizes(),[192,512]);
    await frame.locator("#switch").tap();
    await frame.getByText("逐帧 2",{exact:true}).waitFor();
    assert.deepEqual(await sizes(),[512,192]);
    await frame.locator("#generated img").evaluate(im=>im.decode());
    await frame.locator("#original").tap();
    await page.locator("#previewImage:visible").waitFor();
    assert.equal(await page.locator("#previewImage").evaluate(im=>im.naturalWidth),512);
    await page.locator("#closeViewer").tap();
    await page.waitForTimeout(180);
    const safe=await frame.locator("body").evaluate(async()=>{
      await changed.decode();
      return [changed.naturalWidth,...[...probe].map(el=>el.getAttribute("src")?.startsWith("blob:")),
        ...[...document.querySelectorAll("svg image")].map(el=>el.href.baseVal.startsWith("blob:"))];
    });
    assert.deepEqual(safe,[512,true,true,true,true]);
    assert.equal(await frame.locator("#still").getAttribute("src"),null);
    assert.deepEqual(relative.slice().sort(),["before.png","改后 2.png","clip.mp4","old.png"].map(name=>"../media/"+name).sort());
    assert.deepEqual(failures,[]);
    await shot("dynamic");
    await page.locator("#documentClose").tap();
    console.log("PASS dynamic decode, src races, innerHTML, SVG, media, originals, 4 unique reads, saver");
    await page.locator("#openDrawer").tap();
    await page.locator("#drawer #watchSettings").tap();
    await page.locator("#watchSaver").uncheck();
    await page.locator("#watchClose").tap();
    await page.locator("#drawerClose").tap();
    for (const name of test.reports) {
      console.log("opening",name);
      const n=files.length;
      await card(name).tap();
      await page.locator('#reportLayout[aria-pressed="true"][aria-busy="false"]').waitFor();
      assert.equal(await page.locator("#reportFrame").getAttribute("sandbox"),"allow-scripts");
      assert.match(framePolicy,/sandbox allow-scripts/);
      assert.match(framePolicy,/connect-src 'none'/);
      assert.doesNotMatch(framePolicy,/allow-same-origin/);
      assert.equal(await frame.locator("body").evaluate(()=>self.origin),"null");
      assert.equal(await page.locator("#documentScroll").isVisible(),false);
      const floating=await page.locator("#reportFrame").boundingBox();
      assert.ok(floating.height>340 && floating.y+floating.height<(await page.locator("#text").boundingBox()).y);
      await page.locator("#reportExpand").tap();
      await page.locator('#reportExpand[aria-pressed="true"]').waitFor();
      assert.ok((await page.locator("#reportFrame").boundingBox()).height>600);
      if (name==="sample") {
        assert.equal(await page.locator("#documentDownload").isVisible(),false);
        assert.equal(await page.locator("#documentDownload").getAttribute("href"),null);
        await frame.locator("img[src]").nth(1).waitFor();
        await frame.locator("img").evaluateAll(imgs=>Promise.all(imgs.map(img=>img.decode())));
        await shot("sample-walk");
        await frame.getByText("湖岸骑行").tap();
        await frame.getByText("8.6 公里").waitFor();
        await frame.locator("#stop").fill("码头");
        assert.equal(await frame.locator("li:visible").count(),1);
        assert.equal(await frame.locator("li:visible").innerText(),"南岸码头");
        assert.equal(await frame.locator("body").evaluate(el=>getComputedStyle(el).backgroundColor),"rgb(243, 247, 246)");
        assert.ok(await frame.locator("body").evaluate(async()=>{await document.fonts.ready;return [...document.fonts].some(f=>f.family==="Sample" && f.status==="loaded")}));
        await frame.locator("#stop").blur();
        const opens=()=>files.filter(q=>q.get("layout")==="1").length;
        const before=opens();
        await page.locator("#reportMinimize").tap();
        await page.locator("#reportRestore").waitFor();
        await page.locator("#text").fill("记下南岸码头");
        await page.locator("#reportRestore").tap();
        await frame.getByText("8.6 公里").waitFor();
        assert.equal(await frame.locator("#stop").inputValue(),"码头");
        assert.equal(await frame.locator("li:visible").innerText(),"南岸码头");
        assert.equal(await page.locator("#text").inputValue(),"记下南岸码头");
        assert.equal(opens(),before);
        await page.locator("#reportMinimize").tap();
        await page.locator("#text").fill("报告验收草稿");
        await page.locator("#reportRestore").tap();
        await frame.locator("img[src]").nth(1).waitFor();
        await frame.locator("img").evaluateAll(imgs=>Promise.all(imgs.map(img=>img.decode())));
        assert.deepEqual(await frame.locator("img").evaluateAll(imgs=>imgs.map(i=>i.naturalWidth)),[192,340]);
      } else if (name==="dynamic") {
        await frame.getByText("逐帧 1",{exact:true}).waitFor();
        await frame.locator("#still[src]").evaluate(im=>im.decode());
        assert.deepEqual(await sizes(),[192,512]);
      } else if (name==="boundary") {
        const result=JSON.parse(await frame.locator("#state").textContent());
        assert.deepEqual(result,{origin:"null",dom:"SecurityError",cookie:"SecurityError",storage:"SecurityError"});
        await frame.locator("button").tap();
        await page.waitForTimeout(200);
        assert.deepEqual(blocked,[]);
        console.log("PASS opaque origin",result);
      } else {
        await frame.locator("body").evaluate(async b=>{
          await document.fonts.ready;
          if (b.innerText.trim().length<20) throw Error("no report body");
          if (![...document.fonts].some(f=>f.status==="loaded")) throw Error("font did not load");
        });
        if(name==="phase"){
          await frame.locator("#categories [data-option='侧栏']").tap();
          assert.equal(await frame.locator(".block:visible").count(),5);
        }
        if(name==="ui5"){
          await frame.locator(".photos img[src]").first().waitFor();
          await frame.locator(".photos button").first().tap();
          await frame.locator("dialog[open] img").evaluate(img=>img.decode());
          await shot("ui5-zoom");
          await frame.locator("dialog button").tap();
          await frame.locator("dialog").waitFor({state:"hidden"});
          await frame.locator("body").evaluate(()=>scrollTo({top:0,behavior:"instant"}));
        }
      }
      await frame.locator("body").evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
      await shot(name);
      assert.ok(files.slice(n).every(q=>q.get("preview")==="1"),"layout only uses preview requests");
      if(name==="boundary") {
        await frame.locator("body").evaluate(()=>{location.href="/api/boundary-probe"}).catch(()=>{});
        await page.waitForTimeout(250);
        assert.equal(page.url().split("#")[0],origin+"/");
        assert.deepEqual(blocked,[]);
      } else {
        if(name==="rikka"){
          await frame.locator("[data-demo=sidebar]:visible").first().tap();
          await frame.locator("dialog[open],.drawer-wrap:visible").first().waitFor();
          await shot("rikka-demo");
        }
        await page.locator("#reportRead").tap();
        await page.locator("#documentBody").waitFor();
        await page.locator("#reportLayout").tap();
        await page.locator("#reportFrame").waitFor();
        if(name==="sample")await frame.getByText("8.6 公里").waitFor();
      }
      assert.ok(files.slice(n).every(q=>q.get("preview")==="1" || q.has("resource") && q.get("image")==="1"),
        "reading may load only versioned media");
      assert.equal(files[n].get("layout"),"1");
      console.log("PASS",name,"file requests",files.length-n,"downloads",downloads.length);
      await page.locator("#documentClose").tap();
      assert.equal(await page.locator("#reportFrame").count(),0);
    }
    assert.equal(await page.locator("#text").inputValue(),"报告验收草稿");
    assert.deepEqual(failures,[]);
    assert.deepEqual(downloads,[]);
    assert.deepEqual(errors,[]);
    assert.deepEqual(blocked,[]);
    console.log("PASS 390x844, no original downloads, outside calls, unexpected scripts or lost drafts");
  } catch(e) {
    await shot("failure");
    console.error("frame",page.frames().map(f=>f.url().split("?")[0].slice(0,60)),await page.locator("#documentState").textContent().catch(()=>""),
      "errors",errors.slice(0,4),"blocked",blocked.slice(0,5));
    throw e;
  } finally {await browser.close();}
}
run().catch(e=>{console.error(e);process.exitCode=1});
