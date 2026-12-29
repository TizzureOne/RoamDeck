const {test} = require("node:test");
const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {join} = require("node:path");
const vm = require("node:vm");

test("idle, background, slow-changing active turns, quota and identity redirect", async () => {
  const elements=new Map(), listeners={}, jobs=new Map(), calls=[];
  let next=0, mode="completed", reloads=0;
  function node() {
    return {children:[],dataset:{},style:{},value:"",append(...items){this.children.push(...items);},
      replaceChildren(...items){this.children=items;}};
  }
  const doc={hidden:false,createElement:node,addEventListener:(k,v)=>{listeners[k]=v;},
    getElementById(id){if(!elements.has(id))elements.set(id,node());return elements.get(id);}};
  const app={document:doc,window:{addEventListener:(k,v)=>{listeners[k]=v;}},
    location:{hash:"#00000000-0000-4000-8000-000000000001",reload(){reloads++;}},
    localStorage:{getItem:()=>null},setTimeout:(f,ms)=>{jobs.set(++next,{f,ms});return next;},
    clearTimeout:id=>jobs.delete(id),fetch:async(path,opt)=>{
      assert.equal(opt.redirect,"manual"); assert.equal(opt.method,"GET"); calls.push(path);
      if(path.endsWith("/auth"))return Response.json({csrf:"fixture",readOnly:false,approval:false});
      if(mode==="quota")return new Response("busy",{status:429});
      if(mode==="login")return {type:"opaqueredirect"};
      if(mode==="same")return new Response(null,{status:304});
      return Response.json({turns:[{id:"test",status:mode,messages:[]}],next:null,queued:mode==="queue"},{headers:{ETag:'"a"'}});
    }};
  vm.runInNewContext(readFileSync(join(__dirname,"../web/app.js"),"utf8"),app);
  const flush=()=>new Promise(r=>setImmediate(r));
  async function tick(){
    await flush();const [k,v]=[...jobs.entries()].at(-1);jobs.delete(k);await v.f();await flush();
  }
  const delay=()=>[...jobs.values()].at(-1)?.ms;
  await tick();assert.ok(delay()>0 && delay()<=30000);
  doc.hidden=true;listeners.visibilitychange();assert.equal(jobs.size,0);
  let count=calls.length;await flush();assert.equal(calls.length,count);
  doc.hidden=false;listeners.visibilitychange();mode="inProgress";
  await tick();assert.ok(delay()>0 && delay()<=5000);
  mode="same";for(let i=0;i<10;i++)await tick();
  assert.ok(delay()>0 && delay()<=10000);
  for(let i=0;i<10;i++)await tick();
  assert.ok(delay()>0 && delay()<=10000);
  mode="completed";await tick();assert.equal(elements.get("progress").textContent,"本轮已完成");
  mode="queue";await tick();assert.ok(delay()>0 && delay()<=10000);
  assert.equal(elements.get("awaken").hidden,false);
  mode="same";for(let i=0;i<20;i++)await tick();
  assert.ok(delay()>0 && delay()<=10000);
  elements.get("refresh").onclick();await tick();assert.ok(delay()>0 && delay()<=5000);
  mode="quota";await tick();assert.equal(jobs.size,0);
  listeners.online();listeners.visibilitychange();assert.equal(jobs.size,0);
  mode="login";elements.get("refresh").onclick();await tick();assert.equal(jobs.size,0);
  listeners.online();listeners.visibilitychange();assert.equal(jobs.size,0);
  elements.get("refresh").onclick();assert.equal(reloads,1);
});

for (const entrance of ["lan","direct"]) test(entrance+" retries reads promptly without losing drafts or repeating submissions",async()=>{
  const elements=new Map(), jobs=new Map(), calls=[];
  let counter=0, mode="ready";
  const node=()=>({children:[],value:"",style:{},dataset:{},
    append(...items){this.children.push(...items);},replaceChildren(...items){this.children=items;}});
  const get=id=>{
    if (!elements.has(id)) elements.set(id,node());
    return elements.get(id);
  };
  const app={document:{documentElement:{dataset:{[entrance]:"true"}},querySelector:get,hidden:false,createElement:node,getElementById:get,addEventListener(){}},
    window:{addEventListener(){}},location:{hash:"#00000000-0000-4000-8000-000000000001"},
    localStorage:{getItem:()=>null},setTimeout:(fn,ms)=>{jobs.set(++counter,{fn,ms});return counter;},clearTimeout:i=>jobs.delete(i),
    fetch:async(path,opts)=>{
      calls.push(opts.method);
      if (path==="/api/auth") return Response.json({csrf:"demo",readOnly:false,approval:false});
      if (mode==="drop") throw new TypeError("failed to fetch");
      if (mode==="timeout") throw new DOMException("timeout","TimeoutError");
      if (mode==="server") return Response.json({error:"原生连接中断"},{status:503});
      if (mode==="same") return new Response(null,{status:304});
      if (mode==="blocked") return new Response("busy",{status:429});
      return Response.json({turns:[{id:"test",status:"inProgress",messages:[]}],next:null},{headers:{ETag:'"one"'}});
    }};
  vm.runInNewContext(readFileSync(join(__dirname,"../web/app.js"),"utf8"),app);
  await new Promise(r=>setImmediate(r));
  const tick=async next=>{
    mode=next;
    const [id,job]=[...jobs.entries()].at(-1);
    jobs.delete(id);
    await job.fn();
    return [...jobs.values()].at(-1)?.ms;
  };
  await tick("ready");
  get("text").value="保留当前输入";
  get("text").oninput();
  assert.equal(await tick("drop"),2000);
  assert.match(get("progress").textContent,/连接失败/);
  assert.equal(get("send").disabled,true);
  assert.equal(await tick("timeout"),4000);
  assert.match(get("progress").textContent,/读取超时/);
  assert.equal(await tick("server"),8000);
  assert.match(get("progress").textContent,/电脑端暂不可用/);
  for (const ms of [16000,30000,30000]) assert.equal(await tick("drop"),ms);
  await tick("same");
  assert.equal(get("progress").textContent,"进行中");
  assert.equal(get("text").value,"保留当前输入");
  assert.equal(get("send").disabled,false);
  assert.equal(await tick("drop"),2000);
  assert.equal(await tick("blocked"),undefined);
  assert.ok(calls.every(m=>m==="GET"));
});

for (const expired of [false,true]) test("logout ends ngrok OAuth only for a provider origin, expired=" + expired, async () => {
  for (const host of ["127.0.0.1","test.ngrok-free.dev","test.ngrok-free.app","test.ngrok-free.app.example"]) {
    const calls=[], elements=new Map();
    const get=id=>{
      if(!elements.has(id)) elements.set(id,{children:[],dataset:{},replaceChildren(){}});
      return elements.get(id);
    };
    const marks=new Set(["data-unread","aria-description"]);
    get("openDrawer").toggleAttribute=(key,on)=>on ? marks.add(key) : marks.delete(key);
    get("openDrawer").removeAttribute=key=>marks.delete(key);
    const app={document:{getElementById:get,addEventListener(){}},window:{addEventListener(){}},
      location:{hostname:host,protocol:host==="127.0.0.1"?"http:":"https:",hash:"",replace(url){calls.push(url);}},
      clearTimeout(){},fetch:async(path,opt)=>{
        if(path==="/api/auth")return Response.json({csrf:"xyz",readOnly:true});
        if(path==="/api/threads")return Response.json({threads:[]});
        calls.push([path,opt.method,opt.headers["X-CSRF-Token"]]);
        if(expired)return Response.json({error:"请登录"},{status:401});
        return Response.json({});
      }};
    vm.runInNewContext(readFileSync(join(__dirname,"../web/app.js"),"utf8"),app);
    await new Promise(r=>setImmediate(r));await get("logout").onclick();
    const expected=[["/api/logout","POST","xyz"]];
    if (host==="test.ngrok-free.dev" || host==="test.ngrok-free.app") expected.push("/ngrok/logout");
    assert.deepEqual(calls,expected);
    assert.equal(marks.size,0);
    assert.equal(get("markAllRead").hidden,true);
  }
});
