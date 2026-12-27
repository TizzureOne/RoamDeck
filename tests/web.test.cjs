// Run the shipped browser script against an in-memory DOM and a dropped HTTP reply.
const {test} = require("node:test");
const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {resolve} = require("node:path");
const vm = require("node:vm");
const {webcrypto} = require("node:crypto");

test("returning online and reopening the page reconcile by GET, without submitting again", async () => {
  const id = webcrypto.randomUUID(), persisted = new Map(), posts = [];
  const page = {turns:[{id:"t",status:"completed",messages:[{id:"m",role:"codex",text:"ok",files:["照片"]}]}],next:"older"};
  const code = readFileSync(resolve(__dirname, "../web/app.js"), "utf8");
  const flush = () => new Promise(done => setImmediate(done));
  function open() {
    const elements = new Map(), listeners = {}, scheduled = new Map(), paths = [];
    let ticket = 0;
    function element(tag) {
      return {tag, children:[], value:"", hidden:false, dataset:{}, style:{}, textContent:"",
        setAttribute(name,value) { this[name]=value; },
        append(...children) { this.children.push(...children); },
        insertBefore(item,before) { this.children.splice(before ? this.children.indexOf(before) : this.children.length,0,item); },
        replaceChildren(...children) { this.children = children; }};
    }
    const context = {document:{hidden:false,createElement:element,
      getElementById(key) { if (!elements.has(key)) elements.set(key, element(key)); return elements.get(key); },
      addEventListener(key, cb) { listeners[key] = cb; }},
      window:{addEventListener(key, cb) { listeners[key] = cb; }}, location:{hash:"#"+id},
      localStorage:{getItem:key=>persisted.get(key),setItem:(k,v)=>persisted.set(k,v),removeItem:key=>persisted.delete(key)},
      fetch:async (path, init) => {
        paths.push(path);
        if (init.method === "POST") { posts.push(JSON.parse(init.body)); throw Error("connection dropped"); }
        const data = path === "/api/auth" ? {csrf:"fixture",approval:false} :
          path.includes("/receipt?") ? {status:"accepted"} :
          path.endsWith("?cursor=older") ? {turns:[{id:"old",status:"completed",messages:[]}],next:null} : page;
        return new Response(JSON.stringify(data), {headers:{"Content-Type":"application/json","ETag":'"fixture"'}});
      }, crypto:webcrypto, URLSearchParams, confirm:()=>false,
      setTimeout:cb=>{ scheduled.set(++ticket, cb); return ticket; }, clearTimeout:t=>scheduled.delete(t)};
    vm.runInNewContext(code, context);
    async function tick() {
      await flush();
      const next = [...scheduled.entries()].at(-1);
      if (next) { scheduled.delete(next[0]); await next[1](); }
      await flush();
    }
    return {elements,listeners,paths,tick};
  }
  const first = open(); await first.tick();
  assert.equal(first.paths.some(url=>url.includes("cursor=") || url.includes("/file?")), false);
  first.elements.get("text").value = "synthetic";
  await first.elements.get("compose").onsubmit({preventDefault(){}});
  assert.equal(posts.length, 1);
  assert.equal(persisted.get("neko.mobile.pending."+id),posts[0].id);
  const recovered = open(); await recovered.tick();
  recovered.listeners.online(); await recovered.tick();
  recovered.listeners.visibilitychange(); await recovered.tick();
  assert.ok(recovered.paths.some(path=>path.endsWith("/receipt?id="+posts[0].id)));
  assert.deepEqual([...persisted],[["roamdeck.lastThread",id]]);
  await recovered.elements.get("earlier").onclick();
  assert.ok(recovered.paths.some(path=>path.endsWith("?cursor=older")));
  assert.equal(recovered.paths.some(path=>path.includes("/file?")), false);
  assert.equal(posts.length, 1);
});
