// Called by mobile_acceptance.py against its two temporary loopback gateways.
const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {homedir} = require("node:os");
const {join} = require("node:path");
const {chromium, devices} = require(require.resolve("playwright-core", {paths: [
  __dirname, join(homedir(), ".cache/codex-runtimes/codex-primary-runtime/dependencies/node")
]}));

async function checkMode(browser, test, readOnly) {
  const origin = "http://127.0.0.1:" + (readOnly ? test.reader : test.writer);
  const thread = "/api/threads/" + test.sid;
  const context = await browser.newContext({...devices["Pixel 5"], serviceWorkers: "block"});
  const sends = [], blocked = [];
  let receiptReads = 0;
  try {
    await context.route("**/*", async route => {
      const request = route.request(), url = new URL(request.url());
      if (url.origin === origin) {
        if (request.method() === "POST" && url.pathname === thread + "/send") {
          // Lose this browser request before the wire. No new Desktop messages or focus changes.
          sends.push({body: request.postDataJSON(), csrf: Boolean(request.headers()["x-csrf-token"])});
          return route.abort("internetdisconnected");
        }
        if (request.method() === "POST" && url.pathname === "/api/login") return route.continue();
        if (request.method() === "GET") {
          if (url.pathname === "/api/quota" && !readOnly)
            return route.fulfill({json:{windows:[],checkedAt:Math.floor(Date.now()/1000)}});
          if (url.pathname === thread + "/receipt") receiptReads++;
          if (!url.pathname.startsWith("/api/") || url.pathname === "/api/auth" ||
              url.pathname === thread || url.pathname === thread + "/receipt") return route.continue();
        }
      }
      blocked.push(request.method() + " " + url.pathname);
      return route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    await page.goto(origin + "/#" + test.sid);
    assert.equal(await page.title(), "漫游终端 · RoamDeck");
    const login = page.locator("#login");
    await login.locator("[name=username]").fill("smoke");
    await login.locator("[name=password]").fill(test.password);
    await login.getByRole("button", {name: "登录"}).click();
    await page.getByText(test.reply, {exact: true}).waitFor({timeout: 22000});
    await page.getByText("如需审批，请在电脑的 Codex 中处理。", {exact: true}).waitFor();
    assert.equal(await page.locator("#compose").isVisible(), !readOnly);
    assert.equal(await page.locator("#approvalLogin").isVisible(), false);
    assert.ok(await page.locator("#title").isVisible());
    assert.equal(await page.locator("#chatReadOnly").isVisible(), readOnly);
    assert.equal(await page.locator("#openDrawer").isVisible(), true);
    for (const width of [320, 360, 412]) {
      await page.setViewportSize({width, height: 740});
      const dimensions = await page.evaluate(async () => {
        await document.fonts.ready;
        const selectors = ["#history", "#progress", "#approvalState", "#compose", "#text", "#send"];
        return {viewport: innerWidth, width: document.documentElement.scrollWidth,
          fits: selectors.every(selector => {
            const box = document.querySelector(selector).getBoundingClientRect();
            return box.left >= -1 && box.right <= innerWidth + 1;
          })};
      });
      assert.equal(dimensions.viewport, width);
      assert.ok(dimensions.fits && dimensions.width <= width, "Horizontal overflow at " + width);
    }
    if (!readOnly) {
      const message = "仅验收发送按钮，本次请求在测试浏览器内断开";
      await page.locator("#text").fill(message);
      await page.locator("#send").click();
      await page.locator("#unlock").waitFor();
      assert.equal(sends.length, 1);
      assert.equal(sends[0].body.text, message);
      assert.match(sends[0].body.id, /^[a-f0-9-]{36}$/);
      assert.ok(sends[0].csrf);
      const receipt = thread + "/receipt?id=" + sends[0].body.id;
      const reconnected = page.waitForResponse(r => new URL(r.url()).pathname +
        new URL(r.url()).search === receipt && r.status() === 200);
      await context.setOffline(true);
      await context.setOffline(false);
      assert.equal((await (await reconnected).json()).status, "missing");
      await page.reload();
      await page.locator("#unlock").waitFor();
      assert.equal(sends.length, 1);
      assert.ok(receiptReads >= 3, "Missing initial, online or reload receipt check");
    } else {
      assert.equal(sends.length, 0);
      assert.equal(receiptReads, 0);
    }
    assert.deepEqual(blocked, []);
    console.log("PASS " + (readOnly ? "read-only" : "writable") +
      " Android viewport 320/360/412, login, original reply, Desktop approval notice" +
      (readOnly ? "" : ", locally dropped send, online + reload, one POST attempt"));
  } finally {
    await context.close();
  }
}

async function main(test) {
  const browser = await chromium.launch({channel: "msedge", headless: true, chromiumSandbox: true,
    args: ["--disable-background-networking", "--disable-sync", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"]});
  try {
    await checkMode(browser, test, true);
    await checkMode(browser, test, false);
  } finally {
    await browser.close();
  }
}
const test = JSON.parse(readFileSync(0, "utf8"));
main(test).catch(err => { console.error(err.message.replaceAll(test.password, "[redacted]")); process.exitCode = 1; });
