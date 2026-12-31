"use strict";
const $ = id => document.getElementById(id);
const node = (tag, text = "", className = "") => Object.assign(document.createElement(tag), {textContent:text, className});
const sessionId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const labels = {accept:"批准本次", decline:"拒绝", cancel:"取消", answer:"提交回答", implement:"执行计划", revise:"提交修改意见"};
const desktopApproval = "如需审批，请在电脑的 Codex 中处理。";
const tailscale = document.documentElement?.dataset.tailscale === "true";
const direct = document.documentElement?.dataset.direct === "true";
let httpsNetwork = tailscale ? "tailscale" : "ipv6";
const lan = !direct && (tailscale || document.documentElement?.dataset.lan === "true");
const signInText = direct || lan ? "配对并登录" : "登录";
if (direct) {
  document.querySelector(".welcome h2").textContent = "连接家中电脑";
  document.querySelector(".welcome p").textContent = tailscale ? "Tailscale IPv4 · HTTPS" : "IPv6 直连 · HTTPS 加密";
  document.querySelector("label[for=username]").hidden = $("username").hidden = true;
  $("username").value = "direct";
  $("username").disabled = true;
  document.querySelector("label[for=password]").textContent = "10 位一次性授权码";
  Object.assign($("password"),{inputMode:"numeric",autocomplete:"one-time-code",minLength:10,maxLength:10,
    pattern:"[0-9]{10}",placeholder:tailscale ? "新浏览器请在电脑上授权" : "在电脑的 IPv6 直连窗口查看"});
  $("trustOption").hidden = false;
  document.querySelector(".login-help").textContent = "在电脑上点「授权新手机」。仅在自己的浏览器勾选信任，未勾选时最多使用 6 小时。退出即撤销。";
  $("signIn").textContent = signInText;
  $("logout").ariaLabel = $("logout").title = $("quotaLogout").textContent = "退出并撤销";
}
if (lan) {
  document.querySelector(".welcome h2").textContent = tailscale ? "Tailscale 配对" : "局域网配对";
  document.querySelector(".welcome p").textContent = tailscale ? "IPv4 · 请保持两端在线" : "与电脑连接同一可信网络。";
  document.querySelector("label[for=username]").hidden = $("username").hidden = true;
  $("username").value = "lan";
  $("username").disabled = true;
  document.querySelector("label[for=password]").textContent = "8 位临时配对码";
  Object.assign($("password"),{inputMode:"numeric",autocomplete:"one-time-code",
    minLength:8,maxLength:8,pattern:"[0-9]{8}",placeholder:"输入电脑上显示的数字"});
  document.querySelector(".login-help").textContent = tailscale
    ? "请核对电脑「Tailscale IPv4」显示的网址，只输入配对码。网页使用 HTTP，设备间由 Tailscale 加密。"
    : "在电脑端点「局域网」查看新码。此 HTTP 连接未加密，请勿输入桥接密码，仅在可信网络下使用。";
  $("signIn").textContent = signInText;
}
// A desktop turn can start while the phone is looking at an idle page.
// Unchanged responses save bytes, but do not prove a task has stopped.
const idleInterval = 20000;
// Local and direct entrances do not consume a hosted tunnel's request quota.
const retryBase = lan || direct ? 2000 : 8000;
const maxRetryInterval = lan || direct ? 30000 : 600000;
const messageLimit = 16000;
const shortClock = new Intl.DateTimeFormat("zh-CN",{hour:"2-digit",minute:"2-digit",hourCycle:"h23"});
const fullClock = new Intl.DateTimeFormat("zh-CN",{hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"});
const thisYear = new Intl.DateTimeFormat("zh-CN",{month:"short",day:"numeric"});
const fullDate = new Intl.DateTimeFormat("zh-CN",{year:"numeric",month:"short",day:"numeric"});
const drafts = new Map(), threads = new Map(), sending = new Set();
const revisions = new Map();
const projects = new Map(), sections = new Map(), expansion = new Map(), limits = new Map();
const selections = new Map();
let options = [], desktopModel = "", desktopEffort = "";
let activeTurn = "", canSteer = false;
let liveAvailable = "", liveAfter = "";
let quotaTimer, quotaTime = 0, queuePanel = null, queueFolded = true;
let quotaPage = false, quotaReturn = null, quotaAllowed = false, quotaOverview = false;
let quotaData = null, quotaIndex = 0, quotaClock, quotaRequest = 0, pairTimer, pairUntil = 0, deviceCheck;
const queueBusy = new Set();
const efforts = {none:"None",minimal:"Minimal",low:"Low",medium:"Medium",high:"High",xhigh:"Extra High",max:"Max",ultra:"Ultra",persistent:"Persistent"};
const tiers = {priority:"快速",fast:"快速",ultrafast:"超快"};
let initialProject = "";
// Tabs share receipt IDs, but only the submitting tab owns the matching draft.
const submitted = new Map();
const pendingPrefix = "neko.mobile.pending.";
const pendingKey = id => pendingPrefix + id;
if (window.history) window.history.scrollRestoration = "manual";
let csrf, scope, logged, hasApproval, approvalReady, readOnly = true, group = 0;
let sid, nextList, nextPage, headTag, approvalTag, timer;
let turns = new Map(), busyOlder = false, headBusy = false, listBusy = false, listLoaded = false;
let lastStatus = "", lastActivity = 0, unchanged = 0, failures = 0, followUntil = 0;
let openingSince = 0, quickSyncUntil = 0;
let paused = false, renewEntry = false, refreshAgain = false, loaded = false, storageBlocked = false;
let lastTop = 0, unseen = false, startupFailed = false;
let offline = false, stale = false, listFailed = false;
let desktopMode = "", canSwitch = false;
let shareOp = null, shareTimer, shareHint = "";
let updates = false, headBase = null, listBase = null, listTag = null, listTimer, listQuiet = 0;
let statusFilter = "all", alerts = false, registration = null, trackedState = null;
let paginated = false, firstPage = new Set();
let renaming = null, titleRevision = 0;
let menuThread = null;
const codexPrefix = "codex://threads/";
const traffic = {calls:0,sent:0,received:0};

function notice(text = "", retry = null, reconnect = false) {
  $("notice").textContent = text;
  $("banner").hidden = !text;
  $("reconnect").hidden = !reconnect;
  $("retry").hidden = !retry;
  $("retry").textContent = renewEntry ? "重新验证" : reconnect ? "重新连接" : "重试";
  $("retry").onclick = retry;
  $("dismiss").hidden = !!retry;
}
$("dismiss").onclick = () => notice();

function expandUpdate(diff, base) {
  if (!base) throw Error();
  if (diff.threads) {
    diff.threads = diff.threads.map(row => {
      if (typeof row !== "number") return row;
      if (!base.threads[row]) throw Error();
      return base.threads[row];
    });
    if (diff.reuseSidebar) diff.sidebar = base.sidebar;
  } else for (const turn of diff.turns) {
    const prior = base.turns.find(t => t.id === turn.id);
    turn.messages = turn.messages.map(item => {
      if (typeof item === "number") {
        if (!prior?.messages[item]) throw Error();
        return prior.messages[item];
      }
      if (item.appendTo !== undefined) {
        if (!prior?.messages[item.appendTo]) throw Error();
        item.text = prior.messages[item.appendTo].text + item.text;
        delete item.appendTo;
      }
      return item;
    });
  }
  return diff;
}

async function api(path, {body, upload, tag, sync, snapshot, previewSignal} = {}) {
  const current = group, headers = {};
  if (tag) headers["If-None-Match"] = tag;
  if (updates && sync && !body) headers["A-IM"] = "roamdeck";
  if (body || upload) {
    headers["Content-Type"] = upload ? "application/octet-stream" : "application/json";
    if (upload) headers["X-File-Name"] = encodeURIComponent(upload.name);
    if (csrf) headers["X-CSRF-Token"] = csrf;
  }
  const payload = upload || (body ? JSON.stringify(body) : undefined);
  traffic.calls++;
  if (upload) traffic.sent += upload.size;
  else if (payload && globalThis.TextEncoder) traffic.sent += new TextEncoder().encode(payload).length;
  let response;
  try {
    response = await fetch(path, {method:body || upload ? "POST" : "GET", headers, credentials:"same-origin",
      cache:"no-store", redirect:"manual", signal:previewSignal || globalThis.AbortSignal?.timeout?.(upload ? 120000 : 30000),
      body:payload});
  } catch (err) {
    const timeout=err.name==="TimeoutError";
    throw Object.assign(Error(timeout ? "电脑响应超时，请稍后重试。" : "连不上电脑，请检查网络和漫游终端。"),
      {syncIssue:timeout ? "读取超时" : "连接失败"});
  }
  if (direct && current === group && (response.ok || response.status === 304)) {
    const network = response.headers?.get("X-RoamDeck-Network");
    if ((network === "ipv6" || network === "tailscale") && network !== httpsNetwork) {
      httpsNetwork = network;
      showNetwork();
    }
  }
  // Even an unchanged thread can carry a desktop renewal. Only /api/auth
  // supplies the new deadline and refreshes the browser's HttpOnly cookie.
  if (direct && logged && current === group && path !== "/api/auth" && (response.ok || response.status === 304)
      && Number(response.headers?.get("X-RoamDeck-Until")) > pairUntil) {
    checkDevice().catch(()=>{}); // Retry on the next successful poll.
  }
  if (response.status === 304) return {same:true};
  traffic.received += Number(response.headers?.get("Content-Length")) || 0;
  const json = (response.headers?.get("Content-Type") || "").includes("application/json");
  if (previewSignal && response.ok && response.headers.get("Content-Type") === "image/png") {
    return {value:{kind:"pdf",pages:Number(response.headers.get("X-Preview-Pages")),previewOnly:response.headers.get("X-Preview-Only") === "1",image:await response.blob()}};
  }
  if (response.type === "opaqueredirect" || (response.ok && !json)) {
    if (current === group) renewEntry = true;
    throw Object.assign(Error("入口登录已过期，请刷新页面。"), {pause:true});
  }
  if (response.status === 429 || (response.status === 403 && !json))
    throw Object.assign(Error("入口暂时拒绝访问，请核对登录或用量后刷新。"), {pause:true});
  if (response.status === 401) {
    // A late response from another view has no authority over this view.
    if (current === group) showLogin(logged && path !== "/api/logout");
    throw Object.assign(Error("请重新登录。"), {status:401});
  }
  if (!json) throw Object.assign(Error("电脑没有返回预期的内容，请检查连接。"),{syncIssue:"响应异常"});
  let value;
  try { value = await response.json(); }
  catch (err) {
    throw Object.assign(Error("响应不完整，请刷新重试。"),{syncIssue:err.name==="TimeoutError" ? "读取超时" : "响应不完整"});
  }
  if (!response.ok) {
    const error = Error(typeof value.error === "string" ? value.error : "请求未完成。");
    // Older gateways still name the former desktop tab in the writer-busy hint.
    if (error.message.includes("改选「交给桌面」")) error.message=error.message.replace("改选「交给桌面」","在模型列表点「恢复默认」");
    error.status = response.status;
    if (typeof value.code==="string") error.fileCode=value.code;
    if (previewSignal) error.previewOnly = value.previewOnly === true;
    if (typeof value.currentTitle === "string") error.currentTitle = value.currentTitle;
    error.notSent = value.notSent === true;
    error.pause = [403,404].includes(response.status);
    throw error;
  }
  if (response.status === 226 && sync && !body) {
    try {
      if (!tag || response.headers.get("Delta-Base") !== tag || response.headers.get("IM") !== "roamdeck") throw Error();
      value = expandUpdate(value,snapshot);
    } catch {
      if (current !== group) throw Error("会话已切换。");
      return api(path);
    }
  }
  return {value, tag:response.headers.get("ETag")};
}

function passwordVisible(visible) {
  $("password").type = visible ? "text" : "password";
  $("showPassword").textContent = visible ? "隐藏" : "显示";
  $("showPassword").ariaPressed = String(visible);
}
$("showPassword").onclick = () => passwordVisible($("password").type === "password");

// Skill bindings belong to the unsent draft. No paths or skill contents are
// accepted from the phone, and no skill metadata is saved to browser storage.
const pickedSkills=new Map();
const hasSkills=key=>!!pickedSkills.get(key)?.length;
const skillIds=key=>pickedSkills.get(key)?.map(s=>s.id);
const skillKinds={repo:"当前项目",user:"个人",plugin:"插件",system:"系统",admin:"管理员"};
let skillPanel=null;
function characterCount(text) {
  // An oversized paste may contain megabytes. Count code points without allocating an array.
  let count=0;
  for (let i=0; i<text.length; i++,count++) if (text.codePointAt(i)>0xffff) i++;
  return count;
}
function skillLength(key,text) {
  const picked=pickedSkills.get(key);
  return (text.length>=15000 || picked ? characterCount(text) : text.length)+
    (picked ? picked.reduce((n,s)=>n+s.name.length+2,0)-(text ? 0 : 1) : 0);
}
// A $ query lives only in the active editor. Typing never binds a skill.
let suggestion=null;
function skillShortcut(field) {
  const end=field.selectionEnd;
  if (end!==field.selectionStart) return;
  const before=field.value.slice(0,end);
  const match=before.match(/(?:^|[\s（(【[，,。；;：:、！？\p{Script=Han}])\$([\p{L}\p{M}_][\p{L}\p{M}\d_.:+-]*)?$/u);
  if (!match) return;
  const term=match[1] || "", start=end-term.length-1;
  const prefix=before.slice(0,start);
  // Don't open in fenced/inline code, or on a closing math delimiter.
  if ((prefix.match(/^[ \t]*(?:\x60{3,}|~{3,})/gm)||[]).length%2 ||
      (prefix.slice(prefix.lastIndexOf("\n")+1).match(/(?<!\\)\x60+/g)||[]).length%2 ||
      /^\$/.test(field.value.slice(end)) || /\$[^$\n\s]*\p{Script=Han}$/u.test(prefix)) return;
  return {start,end,term};
}
async function skillCatalog(key,project) {
  const ref=project ? "projectKey="+encodeURIComponent(project) : "thread="+encodeURIComponent(key);
  const {value}=await api("/api/skills?"+ref);
  if (!Array.isArray(value.skills)) throw Error("请先重新打开电脑端漫游终端。");
  return value.skills;
}
function skillFailure(err) {
  if (err.status===404 && err.message==="找不到接口")
    return "电脑端还未加载技能。请在电脑托盘退出并重新打开漫游终端。";
  return err.message || "读取失败，请重试。";
}
function skillMatches(skill,term) {
  return [skill.name,skill.label,skill.description,skillKinds[skill.scope]].join(" ").toLocaleLowerCase().includes(term);
}
function closeSuggest() {
  if (!suggestion) return;
  const {field}=suggestion;
  suggestion=null;
  $("skillSuggest").hidden=true;
  $("suggestRows").replaceChildren();
  $("suggestStatus").textContent="";
  for (const name of ["aria-controls","aria-autocomplete","aria-activedescendant"]) field.removeAttribute(name);
  watchBack();
}
function highlightSkill(index,scroll=false) {
  const panel=suggestion, rows=$("suggestRows").children;
  if (!rows.length) return;
  if (rows[panel.index]) rows[panel.index].ariaSelected="false";
  panel.index=(index+rows.length)%rows.length;
  const active=rows[panel.index];
  active.ariaSelected="true";
  panel.field.setAttribute("aria-activedescendant",active.id);
  if (scroll) active.scrollIntoView({block:"nearest"});
}
function chooseSkill(panel,skill) {
  if (panel!==suggestion || panel.group!==group) return;
  const {field,key,project,start,end,term}=panel;
  const here=skillShortcut(field);
  if (readOnly || field.readOnly || (project ? !creating || project!==$("createRoot").value : sid!==key) ||
      here?.start!==start || here.end!==end || here.term!==term) return closeSuggest();
  closeSuggest();
  field.setRangeText("",start,end,"end");
  const picked=pickedSkills.get(key) || [];
  selectSkills(key,picked.some(row=>row.id===skill.id) ? picked : [...picked,skill]);
  field.oninput();
  field.focus({preventScroll:true});
}
function renderSuggestions() {
  const panel=suggestion, list=$("suggestRows");
  list.replaceChildren();
  panel.field.removeAttribute("aria-activedescendant");
  if (!panel.rows) return;
  const term=panel.term.toLocaleLowerCase(), selected=new Set(skillIds(panel.key));
  const rows=panel.rows.filter(skill=>skillMatches(skill,term));
  if (term) {
    const rank=s=>[s.name,s.label].some(v=>v.toLocaleLowerCase().startsWith(term)) ? 0 : 1;
    rows.sort((a,b)=>rank(a)-rank(b));
  }
  $("suggestStatus").textContent=!panel.rows.length ? "没有已启用的技能" :
    !rows.length ? "没有匹配的技能" : "Skill · "+rows.length+" 项";
  rows.forEach((skill,i)=>{
    const option=node("button");
    option.type="button"; option.id="skill-option-"+i; option.tabIndex=-1;
    option.setAttribute("role","option"); option.ariaSelected="false";
    option.append(node("strong",skill.label),node("span",selected.has(skill.id) ? "已选" : skillKinds[skill.scope]),
      node("small","$"+skill.name+(skill.description ? " · "+skill.description : "")));
    option.onclick=()=>chooseSkill(panel,skill);
    list.append(option);
  });
  list.scrollTop=0;
  highlightSkill(0);
}
async function suggestSkills(key,event) {
  const first=key==="new", field=$(first?"createText":"text"), project=first ? $("createRoot").value : null;
  if (event?.isComposing) return;
  const match=event && skillShortcut(field);
  if (!match || !key || readOnly || !logged || field.readOnly || offline || document.activeElement!==field ||
      (first ? !project || !creating || creating.loading : !loaded)) return closeSuggest();
  if (suggestion?.field===field && suggestion.project===project && suggestion.key===key) {
    Object.assign(suggestion,match);
    renderSuggestions();
    return;
  }
  if (draftTool?.panel!==$("editDialog")) closeEditing();
  if (!first && editingNote) finishNote();
  const panel=suggestion={field,project,key,group,...match};
  const box=$("skillSuggest");
  (first ? field : field.parentElement).before(box);
  box.hidden=false;
  field.setAttribute("aria-controls","suggestRows");
  field.setAttribute("aria-autocomplete","list");
  $("suggestRetry").hidden=true;
  $("suggestStatus").textContent="正在读取技能…";
  watchBack();
  try {
    const rows=await skillCatalog(key,project);
    if (suggestion!==panel || group!==panel.group) return;
    panel.rows=rows;
    renderSuggestions();
    if (first) field.scrollIntoView({block:"nearest"});
  } catch (err) {
    if (suggestion!==panel || group!==panel.group) return;
    $("suggestStatus").textContent=skillFailure(err);
    $("suggestRetry").hidden=false;
  }
}
function skillKey(event) {
  if (!suggestion || event.currentTarget!==suggestion.field || event.isComposing || event.keyCode===229 ||
      event.shiftKey || event.metaKey || event.altKey || event.ctrlKey) return false;
  const {key}=event, list=$("suggestRows");
  if (!list.children.length) return false;
  if (key==="ArrowDown" || key==="ArrowUp") highlightSkill(suggestion.index+(key==="ArrowDown"?1:-1),true);
  else if (key==="Tab" || key==="Enter") list.children[suggestion.index].click();
  else return false;
  event.preventDefault();
  return true;
}
$("suggestRetry").onclick=e=>{
  const panel=suggestion;
  if (!panel || panel.group!==group) return;
  closeSuggest();
  panel.field.focus({preventScroll:true});
  suggestSkills(panel.key,e);
};
$("suggestClose").onclick=()=>{ const field=suggestion?.field; closeSuggest(); field?.focus({preventScroll:true}); };
$("skillSuggest").onmousedown=e=>e.preventDefault();
for (const id of ["text","createText"]) {
  const field=$(id);
  field.oncompositionend=e=>suggestSkills(id==="text" ? sid : "new",e);
  field.onselectionchange=()=>{
    if (suggestion?.field!==field) return;
    const match=skillShortcut(field);
    if (!match || match.start!==suggestion.start || match.end!==suggestion.end) closeSuggest();
  };
}
// Don't return skillKey's false to the browser: it would cancel native editing.
$("createText").onkeydown=event=>{ skillKey(event); };
function showSkills(key,locked) {
  const first=key==="new", prefix=first ? "first" : "chat", box=$(prefix+"Skills");
  const rows=pickedSkills.get(key);
  const queue=!first && !!activeTurn && !!rows;
  const signature=JSON.stringify([key,locked,queue,skillIds(key)]);
  if (box.skillView===signature) return;
  box.skillView=signature;
  box.replaceChildren();
  if (queue) box.append(node("small","技能随下轮执行"));
  for (const row of rows || []) {
    const button=node("button");
    button.type="button"; button.disabled=locked;
    button.ariaLabel="移除技能 "+row.label+(row.name===row.label ? "" : " "+row.name); button.title=row.name;
    button.innerHTML='<svg aria-hidden="true"><use href="#i-skill"/></svg>';
    button.append(node("span",row.label));
    const close=node("b","×");
    close.setAttribute("aria-hidden","true");
    button.append(close);
    button.onclick=()=>selectSkills(key,rows.filter(s=>s.id!==row.id));
    box.append(button);
  }
}
function selectSkills(key,rows) {
  if (rows.length) pickedSkills.set(key,rows); else pickedSkills.delete(key);
  if (key==="new") createControls();
  else {
    const keep=canFollow() && atBottom();
    modelLabel(); updateComposer(); fitText();
    if (keep) toBottom();
  }
}
function skillCounts() {
  const panel=skillPanel, count=panel.selected.size;
  $("skillClear").disabled=!count;
  $("skillApply").textContent=count ? "收起 · "+count : "收起";
}
function filterSkills() {
  const panel=skillPanel;
  if (!panel?.rows) return;
  const term=$("skillQuery").value.trim().replace(/^\$/,"").toLocaleLowerCase();
  const box=$("skillResults");
  box.replaceChildren();
  let total=0;
  for (const [scope,label] of Object.entries(skillKinds)) {
    const matches=panel.rows.filter(s=>s.scope===scope &&
      skillMatches(s,term));
    if (!matches.length) continue;
    total+=matches.length;
    box.append(node("h3",label));
    for (const skill of matches) {
      const button=node("button","","skill-row");
      button.type="button"; button.ariaPressed=String(panel.selected.has(skill.id));
      button.append(node("strong",skill.label));
      if (skill.name!==skill.label) button.append(node("small","$"+skill.name));
      if (skill.description) button.append(node("span",skill.description));
      button.onclick=()=>{
        if (panel.selected.has(skill.id)) panel.selected.delete(skill.id);
        else panel.selected.set(skill.id,skill);
        button.ariaPressed=String(panel.selected.has(skill.id));
        applySkills();
      };
      box.append(button);
    }
  }
  box.scrollTop=0;
  $("skillStatus").textContent=!panel.rows.length ? "没有已启用的技能" :
    term ? total ? "找到 "+total+" 个技能" : "没有匹配的技能" : total+" 个可用 · 仅加入本条消息";
  skillCounts();
}
async function fetchSkills() {
  const panel=skillPanel;
  if (!panel || panel.loading) return;
  panel.loading=true; panel.rows=null;
  $("skillReload").disabled=true;
  $("skillStatus").textContent="正在读取电脑上的技能…";
  $("skillResults").replaceChildren(); skillCounts();
  try {
    const rows=await skillCatalog(panel.key,panel.project);
    if (panel!==skillPanel || panel.group!==group) return;
    panel.rows=rows;
    filterSkills();
  } catch (err) {
    if (panel!==skillPanel) return;
    panel.rows=null;
    $("skillStatus").textContent=skillFailure(err);
  } finally {
    if (panel===skillPanel) {
      panel.loading=false; $("skillReload").disabled=false; skillCounts();
    }
  }
}
function openSkills(key) {
  const first=key==="new", field=$(first?"createText":"text");
  const project=first ? $("createRoot").value : null;
  if (!key || readOnly || !logged || field.readOnly || (first && (!project || creating?.loading))) return;
  if (!toggleTool("skillDialog",$(first?"firstAdd":"addContent"),first)) return;
  skillPanel={key,project,field,group,selected:new Map((pickedSkills.get(key)||[]).map(s=>[s.id,s]))};
  $("skillQuery").value="";
  fetchSkills();
}
function applySkills() {
  const panel=skillPanel;
  if (!panel || panel.group!==group || panel.field.readOnly || readOnly ||
      (panel.project ? panel.project!==$("createRoot").value || !creating : sid!==panel.key)) return;
  const {key}=panel;
  selectSkills(key,[...panel.selected.values()]);
  skillCounts();
}
$("skillQuery").oninput=filterSkills;
$("skillQuery").onkeydown=e=>{
  if (e.key==="Enter" && !e.isComposing) { e.preventDefault(); e.currentTarget.blur(); }
};
$("skillReload").onclick=fetchSkills;
$("skillClear").onclick=()=>{ skillPanel.selected.clear(); applySkills(); filterSkills(); };
$("chatSkill").onclick=()=>openSkills(draftTool?.first ? "new" : sid);
$("skillApply").onclick=()=>closeEditing(true);

const pickedFiles = new Map(), uploadedFiles = new WeakMap();
const textFiles=new WeakMap();
const hasFiles = key => !!pickedFiles.get(key)?.length;
function offerTextFile(key,locked,tooLong) {
  const first=key==="new", field=$(first?"createText":"text"), button=$(first?"firstToFile":"chatToFile");
  // Annotations and skills count towards the limit but must never be moved into a document.
  button.hidden=locked || !tooLong || characterCount(field.value.trim())<=messageLimit;
  if (button.hidden) { field.pasted=null; return; }
  if (field.pasted && (field.pasted.key!==key || field.pasted.length!==field.value.length)) field.pasted=null;
  button.lastElementChild.textContent=field.pasted ? "粘贴内容转 TXT" : "正文转 TXT";
}
function restoreTextFile(key,file) {
  const first=key==="new", field=$(first?"createText":"text"), files=pickedFiles.get(key);
  if (readOnly || field.readOnly || (first ? !creating : key!==sid) || !files?.includes(file)) return;
  const {text,start,rest}=textFiles.get(file);
  const unchanged=field.value===rest, at=unchanged ? start : field.value.length;
  const prefix=unchanged || !at || field.value.endsWith("\n") ? "" : "\n";
  field.setRangeText(prefix+text,at,at,"end");
  setPickedFiles(key,files.filter(item=>item!==file));
  if (unchanged && rest) field.pasted={key,start,end:start+text.length,length:field.value.length};
  field.oninput();
  field.focus({preventScroll:true});
}
function setPickedFiles(key, files) {
  if (files.length) pickedFiles.set(key,files); else pickedFiles.delete(key);
  if (key === "new") return createControls();
  // Keep an already pinned reply in view in the same update as the attachment tray.
  const keep = canFollow() && atBottom();
  sendHint();
  updateComposer();
  if (keep) toBottom();
}
function showFiles(key, locked) {
  const prefix = key === "new" ? "first" : "chat", box = $(prefix+"Picks");
  const files = pickedFiles.get(key) || [];
  $(prefix+"Files").disabled = locked;
  if (box.filesShown === files && box.locked === locked) return;
  if (!files.length && !box.filesShown?.length) return;
  for (const url of box.previewUrls || []) URL.revokeObjectURL(url);
  box.previewUrls = [];
  box.filesShown = files; box.locked = locked;
  box.replaceChildren();
  const images = [];
  for (const file of files) {
    const picked = node("span","","picked");
    const image = /^image\/(png|jpeg|webp|gif)$/.test(file.type) && /\.(png|jpe?g|webp|gif)$/i.test(file.name);
    if (image) picked.classList.add("picture");
    const converted=textFiles.has(file);
    const label = node(image || converted ? "button" : "span","","picked-label");
    label.title = file.name;
    if (image) {
      const img = node("img");
      label.type = "button";
      label.ariaLabel = "预览 "+file.name;
      img.alt = "";
      const url = URL.createObjectURL(file);
      box.previewUrls.push(url);
      const index = images.push({name:file.name,local:url})-1;
      img.src = url;
      label.append(img);
      label.onclick = () => showPicture(images,index);
    } else label.append(fileBadge(file.name));
    const info = node("span","","picked-info");
    info.append(node("span",file.name),node("small",file.size < 1048576 ?
      Math.ceil(file.size/1024)+" KB" : (file.size/1048576).toFixed(1)+" MB"));
    if (converted) {
      label.type="button"; label.disabled=locked;
      label.classList.add("restore-text");
      label.title="还原到原位，正文已改时追加到末尾";
      info.lastElementChild.textContent="还原正文";
      label.onclick=()=>restoreTextFile(key,file);
    }
    label.append(info);
    const button = node("button","","remove-file");
    button.type = "button"; button.disabled = locked;
    button.ariaLabel = "移除 "+file.name;
    button.innerHTML = '<svg aria-hidden="true"><use href="#i-close"/></svg>';
    button.onclick = () => setPickedFiles(key,files.filter(item => item !== file));
    picked.append(label,button);
    box.append(picked);
  }
}
function chooseAttachment(kind) {
  if (draftTool?.panel!==$("addDialog") || readOnly) return;
  const first=draftTool.first, input=$(first ? "firstFiles" : "chatFiles");
  if (input.disabled || (first ? !creating : !sid)) return;
  closeEditing();
  input.pickTarget=first ? "new" : sid;
  input.accept=kind==="file" ? input.fileTypes : "image/png,image/jpeg,image/webp,image/gif";
  input.multiple=kind!=="camera";
  if (kind==="camera") input.setAttribute("capture","environment");
  else input.removeAttribute("capture");
  input.click();
}
$("pickPhoto").onclick=()=>chooseAttachment("photo");
$("takePhoto").onclick=()=>chooseAttachment("camera");
$("chatAttach").onclick=()=>chooseAttachment("file");
for (const prefix of ["first","chat"]) {
  const input = $(prefix+"Files");
  input.fileTypes=input.accept;
  const message = text => prefix === "first" ? createControls(text) : sendHint(text,true);
  function resetPicker() {
    input.value="";
    input.accept=input.fileTypes;
    input.multiple=true;
    input.removeAttribute("capture");
    input.pickTarget=null;
  }
  input.oncancel=resetPicker;
  function stage(added,expected) {
    const key = prefix === "first" ? "new" : sid;
    if (readOnly || !key || (expected && expected !== key) || !added.length || input.disabled) return;
    const files = pickedFiles.get(key) || [];
    if (files.length + added.length > 4) return message("每条消息最多添加 4 个附件。");
    for (const file of added) {
      if (!file.size || file.size > 10*1024*1024) return message("每个附件须非空且不超过 10 MB。");
      if (!input.fileTypes.split(",").includes(file.name.slice(file.name.lastIndexOf(".")).toLowerCase()))
        return message("支持常用图片、PDF、Office 文档和文本文件。");
    }
    setPickedFiles(key,files.concat(added));
    return true;
  }
  input.onchange = () => {
    const added = Array.from(input.files), target=input.pickTarget;
    resetPicker();
    stage(added,target);
  };
  const first=prefix==="first", field=$(first?"createText":"text"), convert=$(prefix+"ToFile");
  let beforePaste;
  field.onbeforeinput=event=>{
    beforePaste=event.inputType==="insertFromPaste" ? {start:field.selectionStart,tail:field.value.length-field.selectionEnd} : null;
  };
  field.addEventListener?.("input",event=>{
    field.pasted=null;
    if (event.inputType==="insertFromPaste" && beforePaste) {
      const {start,tail}=beforePaste, length=field.value.length;
      if (start+tail>0 && start+tail<length &&
          (start+tail<=messageLimit || characterCount(field.value.slice(0,start)+field.value.slice(length-tail))<=messageLimit))
        field.pasted={key:first?"new":sid,start,end:length-tail,length};
    }
    beforePaste=null;
  });
  convert.onclick=()=>{
    const key=first?"new":sid;
    if (readOnly || convert.hidden || input.disabled || field.readOnly || (first ? !creating : !sid)) return;
    const value=field.value, span=field.pasted;
    if (span && (span.key!==key || span.length!==value.length)) return;
    const {start,end}=span || {start:0,end:value.length};
    const text=value.slice(start,end), files=pickedFiles.get(key) || [];
    let name="长文本.txt", n=1;
    while (files.some(file=>file.name===name)) name="长文本 "+(++n)+".txt";
    const file=new File([text],name,{type:"text/plain;charset=utf-8"});
    textFiles.set(file,{text,start,rest:value.slice(0,start)+value.slice(end)});
    if (!stage([file],key)) return;
    field.setRangeText("",start,end,"start");
    field.pasted=null;
    field.oninput();
    if (!first && !field.value.trim()) sendHint("TXT 将作为附件发送，可在正文补充要求。");
    field.focus({preventScroll:true});
  };
  field.onpaste = event => {
    const files = event.clipboardData?.files;
    if (!files?.length || readOnly || input.disabled) return;
    event.preventDefault();
    stage(Array.from(files));
  };
}
async function uploadFiles(key) {
  const files = pickedFiles.get(key);
  if (!files?.length) return undefined;
  const ids = [], current = group;
  try {
    for (const file of files) {
      const note = "上传附件 "+(ids.length+1)+" / "+files.length+"…";
      if (key === "new") createControls(note); else sendHint(note);
      const saved = uploadedFiles.get(file);
      if (saved && saved.until > Date.now()) { ids.push(saved.id); continue; }
      const {value} = await api("/api/attachments",{upload:file});
      if (current !== group || !logged || readOnly) throw Error("页面已切换，请重新发送。");
      if (!/^[a-f0-9]{32}$/.test(value.id)) throw Error("未收到附件回执。");
      uploadedFiles.set(file,{id:value.id,until:Date.now()+300000});
      ids.push(value.id);
    }
    return ids;
  } catch (err) {
    throw Object.assign(Error("附件未发送。"+err.message),{notSent:true});
  }
}

function saveDraft() {
  if (!sid || readOnly) return;
  const draft = $("text").value;
  if (draft) drafts.set(sid,draft); else drafts.delete(sid);
}
function reopen() {
  saveDraft();
  const count = [...drafts.values(),newDraft].filter(value => value.trim()).length;
  if ((count || revisions.size || pickedFiles.size || pickedSkills.size || noteDrafts.size) && !confirm("刷新将清空草稿、注释、附件和已选技能。需要保留时，请先取消并复制内容。仍要刷新吗？")) return;
  location.reload();
}
function showLogin(expired) {
  dismissActions();
  closePage(undefined,false);
  closeEditing();
  closeDrawer();
  drawerObserver?.disconnect();
  drawerObserver=null;
  if (expired) rememberThread(null);
  filingNew=null;
  drawerTab = "recent"; drawerTops.clear(); lastListRead = 0;
  locatedThread={}; searchTop=null; shelf=null; draftMatches.clear(); $("drawerFolders").replaceChildren();
  readingPositions.clear();
  closeAction(true);
  closeRename();
  closeThreadMenu();
  closeFind();
  pickedFiles.clear(); showFiles("new",true); showFiles(sid,true);
  pickedSkills.clear(); showSkills("new",true); showSkills(sid,true);
  creating = newSelection = modelPanel = null; newLocation = newDraft = $("createText").value = "";
  newLive = false;
  $("createProject").replaceChildren();
  $("createRoot").replaceChildren();
  $("createRootField").hidden=true;
  $("newChat").hidden = true;
  clearTimeout(listTimer);
  alerts = updates = false;
  listBase = headBase = listTag = trackedState = null;
  showComputerApproval();
  firstPage.clear(); paginated = false;
  statusFilter = "all";
  $("overview").hidden=true;
  $("filterThreads").ariaExpanded="false";
  liveAfter = liveAvailable = "";
  closeQueueDialogs();
  stopQuota();
  clearTimeout(pairTimer); pairUntil = 0; deviceCheck = null;
  $("watchDevice").hidden = true;
  $("watchDeviceState").textContent = "";
  quotaPage = quotaAllowed = quotaOverview = false;
  quotaReturn = null;
  $("quotaPage").hidden = $("quotaOpen").hidden = $("pairInfo").hidden = true;
  document.title = "漫游终端 · RoamDeck";
  $("quotaButton").hidden = true;
  $("pairExpiry").textContent = $("quotaPair").textContent = "";
  selections.clear(); options = [];
  closePreview();
  if ($("revisionDialog").open) $("revisionDialog").close();
  if (expired && scope) {
    saveDraft();
    for (const saved of revisions.values()) saved.files=saved.skills=saved.selection=undefined;
  } else { drafts.clear(); revisions.clear(); noteDrafts.clear(); submitted.clear(); scope = null; }
  $("revisionBar").hidden=true;
  ++group; clearTimeout(timer); logged = false; csrf = null; sid = null;
  canSwitch = false;
  clearShareAction();
  resetNoteView();
  syncDesktop();
  prunePhotos(true); turns.clear(); cards.clear(); threads.clear(); listLoaded = listFailed = false;
  updateUnread();
  $("readResult").textContent="";
  messageStops=[]; latestReply=null; hideMessageJumps();
  projects.clear(); sections.clear(); expansion.clear(); limits.clear(); initialProject = "";
  $("chatProject").textContent = "";
  $("queueRows").replaceChildren();
  $("continuous").hidden = true;
  nextList = null; $("moreThreads").hidden = $("clearSearch").hidden = true;
  $("messages").replaceChildren(); $("threads").replaceChildren(); $("requests").replaceChildren();
  for (const id of ["search","text","password"]) $(id).value = "";
  $("approvalLogin").reset?.();
  $("title").textContent = ""; $("sendState").textContent = "";
  if (direct) $("trustDevice").checked = false;
  $("loginError").textContent = expired ? (direct ? "授权已失效，请在电脑上重新配对。" : lan ? "配对已过期，请在电脑上查看新码。" : "桥接登录已过期，请重新登录。") : "";
  passwordVisible(false);
  $("boot").hidden = true; $("login").hidden = false;
  for (const id of ["logout","watchSettings","chat","readOnlyLabel"]) $(id).hidden = true;
  notice();
}

async function session(initial) {
  startupFailed = false;
  $("boot").hidden = false; $("login").hidden = true; notice();
  try {
    const value = initial?.csrf && typeof initial.readOnly === "boolean" ? initial : (await api("/api/auth")).value;
    if (!value.scope || value.scope !== scope) { drafts.clear(); revisions.clear(); noteDrafts.clear(); submitted.clear(); }
    scope = value.scope; offline = false; renewEntry = false;
    desktopMode = value.desktopMode || "";
    shelf=readShelf();
    csrf = value.csrf; hasApproval = value.approval; approvalReady = value.approvalLogin; logged = true;
    readOnly = value.readOnly === true;
    updates = value.updates === true;
    canSwitch = !readOnly && value.desktopSwitch === true;
    clearShareAction();
    if (canSwitch && value.switching) {
      shareOp={submitted:true,retries:0};
      shareDesktop(shareOp);
    }
    $("readOnlyLabel").hidden = $("chatReadOnly").hidden = !readOnly;
    $("compose").hidden = readOnly;
    $("newChat").hidden = readOnly;
    $("boot").hidden = true; $("logout").hidden = $("watchSettings").hidden = false;
    quotaAllowed = !readOnly && value.quota === true;
    quotaOverview = quotaAllowed && value.quotaOverview === true;
    $("quotaButton").hidden = !quotaAllowed;
    $("quotaOpen").hidden = !quotaOverview;
    showPair(value);
    checkPairExpiry();
    if (!logged) return;
    $("quotaRefresh").disabled = false;
    await navigate();
    if (logged && !quotaPage) refreshQuota();
  } catch (err) {
    if (err.status === 401) return;
    $("boot").hidden = true; startupFailed = !err.pause;
    notice(err.pause ? err.message : "请检查手机网络，并确认电脑已唤醒、漫游终端和本地桥仍在运行。",
      () => renewEntry ? reopen() : session(), true);
  }
}

$("login").onsubmit = async event => {
  event.preventDefault();
  if ($("signIn").disabled) return;
  const form = event.target;
  $("signIn").disabled = true; $("signIn").textContent = "正在登录…";
  $("loginError").textContent = ""; notice();
  try {
    const body = {username:direct ? "direct" : lan ? "lan" : form.username.value,password:form.password.value};
    if (direct) body.remember = $("trustDevice").checked;
    const {value} = await api("/api/login", {body});
    form.password.value = ""; passwordVisible(false);
    await session(value);
  } catch (err) {
    $("loginError").textContent = err.message;
    if (renewEntry) notice("请重新打开手机入口。", reopen);
    else if (err.status === 403) { passwordVisible(false); form.password.select(); }
  } finally { $("signIn").disabled = false; $("signIn").textContent = signInText; }
};
$("quotaLogout").onclick = $("logout").onclick = async () => {
  if ($("logout").disabled) return;
  if (direct && !confirm("退出会撤销本设备授权，下次需要在电脑上配对。继续退出吗？")) return;
  $("logout").disabled = true;
  stopQuota();
  try {
    await api("/api/logout", {body:{}});
    showLogin(false);
  } catch (err) {
    if (err.status !== 401) return notice("退出未确认。" + err.message, reopen);
  } finally { $("logout").disabled = false; }
  rememberThread(null);
  if (location.hash && location.hash !== "#quota") window.history.replaceState(null,"",location.pathname);
  if (location.protocol === "https:" && /^[a-z0-9-]+\.ngrok(?:-free)?\.(?:app|dev)$/.test(location.hostname))
    location.replace("/ngrok/logout");
};

function updatedLabel(unix) {
  if (!unix) return "";
  const time = new Date(unix < 1e11 ? unix * 1000 : unix);
  if (Number.isNaN(time.getTime())) return "";
  const today = new Date();
  const short = shortClock.format(time);
  if (today.toDateString() === time.toDateString()) return "今天 " + short;
  today.setDate(today.getDate() - 1);
  if (today.toDateString() === time.toDateString()) return "昨天 " + short;
  return (time.getFullYear() === new Date().getFullYear() ? thisYear : fullDate).format(time);
}

function localTime(seconds) {
  const date = new Date(seconds * 1000);
  const day = date.toDateString() === new Date().toDateString() ? "今天" :
    (date.getFullYear() === new Date().getFullYear() ? thisYear : fullDate).format(date);
  return day + " " + shortClock.format(date);
}
function windowLabel(minutes) {
  if (!minutes) return "用量";
  if (minutes === 10080) return "每周";
  if (minutes === 1440) return "每日";
  if (minutes % 1440 === 0) return minutes / 1440 + " 天";
  return minutes % 60 === 0 ? minutes / 60 + " 小时" : minutes + " 分钟";
}
function showCredits(row, data) {
  row.replaceChildren();
  row.hidden = !("credits" in data);
  if (row.hidden) return;
  const credits = data.credits, raw = credits?.balance;
  let full = credits?.unlimited ? "不限额" : credits?.available ? "有可用积分" : "暂不可用";
  let short = credits?.available ? "可用" : full;
  if (typeof raw === "string" && /^[0-9]+(?:\.[0-9]+)?$/.test(raw)) {
    const [whole, fraction] = raw.split(".");
    full = whole.replace(/\B(?=(\d{3})+(?!\d))/g,",") + (fraction ? "."+fraction : "");
    const value = Number(raw);
    if (value >= 100000) short = "≈"+value.toLocaleString("zh-CN",{notation:"compact",maximumFractionDigits:1});
    else if (value > 0 && value < 1) short = "<1";
    else short = fraction ? "≈"+Math.round(value).toLocaleString("zh-CN") : full;
  }
  row.append(node("h3","额外积分"),node("strong",full));
  if (credits?.checkedAt) row.append(node("small","漫游终端查询 · "+localTime(credits.checkedAt)));
  return {full,short};
}

function displayQuota(data) {
  const rows = $("quotaRows"), button = $("quotaButton");
  const credits = showCredits($("quotaCredits"),data);
  rows.replaceChildren();
  let lowest = null;
  for (const item of data.windows) {
    const line = node("section"), heading = node("h3");
    const label = (credits && item.name==="Codex" ? "套餐" : item.name) + " · " + windowLabel(item.minutes);
    heading.append(node("span",label), node("strong",item.remaining+"%"));
    const meter = node("progress");
    meter.max = 100; meter.value = item.remaining;
    meter.ariaLabel = label + "剩余额度";
    line.dataset.low = String(item.remaining <= 10);
    line.append(heading,meter,node("p",item.resetsAt ? localTime(item.resetsAt)+" 重置" : "未提供重置时间"));
    rows.append(line);
    if (item.name === "Codex" && (!lowest || item.remaining < lowest.remaining)) lowest = item;
  }
  const plan = data.restricted ? (credits ? "套餐受限" : "使用受限") :
    lowest ? (credits ? "套餐剩余 " : "剩余 ") + lowest.remaining + "%" : "额度";
  if (credits) button.replaceChildren(node("span",plan),node("small","积分 "+credits.short));
  else button.textContent = plan;
  button.dataset.warn = String(data.restricted || !!lowest && lowest.remaining <= 10);
  button.ariaLabel = "剩余额度详情，" + (lowest && !data.restricted ? windowLabel(lowest.minutes) : "") +
    plan + (credits ? "，额外积分 "+credits.full : "");
  $("quotaWarning").textContent = data.restricted ? "当前常规用量受限，请在桌面查看账号状态。" :
    !data.windows.length ? "当前账号未提供套餐余量。" : "";
  $("quotaState").textContent = quotaSource(data);
}
function quotaSource(data) {
  return (data.source === "desktop" ? "Codex 额度台" : "漫游终端查询") + " · 采样于 " + localTime(data.checkedAt);
}
function quotaCountdown(reset) {
  if (!reset) return "未提供重置时间";
  const mins = Math.ceil((reset*1000 - Date.now())/60000);
  if (mins <= 0) return "正在核对新周期";
  const hours = Math.floor(mins/60), days = Math.floor(hours/24);
  const parts = [days && days+" 天",hours%24 && hours%24+" 小时",!days && mins%60 && mins%60+" 分钟"];
  return "距重置 " + parts.filter(Boolean).join(" ");
}

function plotQuota(item, trend) {
  const {actual,forecast,breaks} = trend;
  const start = item.resetsAt - item.minutes*60;
  const x = time => 37 + 273*(time-start)/(item.minutes*60);
  const y = remaining => 128 - 1.16*remaining;
  const shape = (tag, attributes, label) => {
    const part = document.createElementNS("http://www.w3.org/2000/svg",tag);
    for (const [key,value] of Object.entries(attributes)) part.setAttribute(key,value);
    if (label) part.textContent = label;
    return part;
  };
  const svg = shape("svg",{viewBox:"0 0 320 158",role:"img",
    "aria-label":"本周期实测剩余额度从 "+actual[0][1]+"% 到 "+item.remaining+"%"});
  for (const amount of [100,75,50,25,0]) {
    const top = y(amount);
    svg.append(shape("path",{d:"M37 "+top+"H310",class:"grid"}));
    if (amount%50 === 0) svg.append(shape("text",{x:0,y:top+4},amount+"%"));
  }
  svg.append(shape("text",{x:37,y:151},localTime(start)),
    shape("text",{x:310,y:151,"text-anchor":"end"},localTime(item.resetsAt)));
  function trace(rows, gaps, type) {
    const d = rows.map(([time,left],i) =>
      (i === 0 || gaps.includes(i) ? "M" : "L") + x(time).toFixed(2)+" "+y(left).toFixed(2)).join(" ");
    svg.append(shape("path",{d,class:"trace "+type}));
  }
  trace(actual,breaks,"actual");
  if (forecast.length) trace(forecast,[],"forecast");
  for (const index of new Set([actual.length-1,...breaks,...breaks.map(i=>i-1)])) {
    const [time,left] = actual[index];
    svg.append(shape("circle",{cx:x(time),cy:y(left),r:index === actual.length-1 ? 4.4 : 2.6}));
  }
  $("quotaPlot").append(svg);
}

function selectPeriod(index) {
  const data = quotaData, item = data.windows[index];
  const trend = data.source === "desktop" ? data.trends?.[index] : null;
  quotaIndex = index;
  Array.from($("quotaPeriods").children).forEach((button,i)=>button.setAttribute("aria-pressed",String(i === index)));
  const label = "credits" in data && item.name==="Codex" ? "套餐" : item.name;
  $("quotaPeriod").textContent = label + " · " + windowLabel(item.minutes) + "剩余";
  $("quotaPercent").textContent = item.remaining+"%";
  $("quotaBalance").dataset.warn = String(data.restricted || item.remaining <= 10);
  $("quotaMeter").value = item.remaining;
  $("quotaRestriction").hidden = !data.restricted;
  $("quotaLeft").textContent = quotaCountdown(item.resetsAt);
  $("quotaWhen").textContent = item.resetsAt ? localTime(item.resetsAt)+" 重置" : "";
  const predicted = !data.restricted && !!trend?.forecast.length;
  $("quotaPlot").replaceChildren();
  $("quotaLegend").hidden = !trend?.actual.length;
  $("quotaDashed").hidden = $("quotaPrediction").hidden = !predicted;
  if (trend?.actual.length) plotQuota(item,trend);
  const exhausts = predicted && trend.exhaustsAt;
  $("quotaPrediction").dataset.warn = String(!!exhausts);
  $("predictionLabel").textContent = !predicted ? "" : exhausts ? "预计用尽" : "重置前预计剩余";
  $("predictionValue").textContent = !predicted ? "" : exhausts ? localTime(exhausts) :
    Number(trend.remainingAtReset.toFixed(1))+"%";
  const reasons = {
    missing:"缺少完整的周期时间，暂时无法绘制走势。",
    empty:"余量已显示为 0%，暂停预测。",
    restricted:"常规用量受限，暂停预测。",
    insufficient:"本周期连续采样不足 1 小时，积累更多数据后再预测。",
    gap:"最近采样中断，连续采样恢复后再预测。"
  };
  $("quotaReason").textContent = !trend ? "本次由漫游终端直接查询，暂无额度台走势和预测。" :
    reasons[trend.reason] || "按额度台自动模式估算，实际余量会随用量变化。";
}

function displayOverview(data) {
  if (!data.windows.length) {
    clearQuota("使用受限，当前账号未提供可显示的额度。");
    if (!data.credits) return;
  }
  const old = quotaData?.windows[quotaIndex];
  quotaData = data;
  $("overviewState").textContent = quotaSource(data);
  $("overviewState").dataset.warn = "false";
  $("quotaContent").hidden = false;
  showCredits($("overviewCredits"),data);
  $("quotaBalance").hidden = $("quotaTrend").hidden = !data.windows.length;
  const choices = $("quotaPeriods");
  choices.replaceChildren();
  choices.hidden = data.windows.length < 2;
  if (!data.windows.length) {
    $("overviewState").textContent = data.restricted ? "当前常规用量受限。" : "当前账号未提供套餐余量。";
    return;
  }
  data.windows.forEach((item,i) => {
    const label = (item.name === "Codex" ? "" : item.name+" · ") + windowLabel(item.minutes);
    const button = node("button",label+"  "+item.remaining+"%");
    button.type = "button";
    button.onclick = () => selectPeriod(i);
    choices.append(button);
  });
  let selected = data.windows.findIndex(w=>w.minutes === old?.minutes && w.name === old?.name);
  if (selected < 0) {
    selected = 0;
    data.windows.forEach((w,i)=>{
      const best = data.windows[selected];
      if (w.name === "Codex" && (best.name !== "Codex" || w.remaining < best.remaining)) selected = i;
    });
  }
  selectPeriod(selected);
}

function clearQuota(message = "") {
  clearTimeout(quotaClock);
  quotaData = null; quotaTime = 0;
  $("quotaButton").textContent = "额度";
  $("quotaButton").ariaLabel = "剩余额度详情";
  $("quotaButton").dataset.warn = "false";
  $("quotaContent").hidden = true;
  for (const id of ["quotaCredits","overviewCredits"]) {
    $(id).replaceChildren();
    $(id).hidden = true;
  }
  $("quotaMeter").value = 0;
  for (const id of ["quotaRows","quotaPeriods","quotaPlot"]) $(id).replaceChildren();
  for (const id of ["quotaWarning","quotaPeriod","quotaPercent","quotaLeft","quotaWhen",
                    "predictionLabel","predictionValue","quotaReason"]) $(id).textContent = "";
  $("overviewState").dataset.warn = String(!!message);
  $("overviewState").textContent = quotaPage ? message : "";
  $("quotaState").textContent = quotaPage ? "" : message;
}

function stopQuota(message) {
  ++quotaRequest;
  clearTimeout(quotaTimer);
  $("overviewRefresh").disabled = $("quotaRefresh").disabled = false;
  clearQuota(message);
}

function showNetwork() {
  const route = httpsNetwork === "tailscale" ? "Tailscale IPv4" : "IPv6 直连";
  $("watchTransport").textContent = route + " · HTTPS";
  $("pairInfo").lastElementChild.textContent = route + " · HTTPS。可在电脑「已授权浏览器」中续期或撤销。";
}

function showPair(value) {
  pairUntil = value.deviceUntil || value.pairedUntil || 0;
  $("pairInfo").hidden = !pairUntil;
  $("watchDevice").hidden = !value.deviceUntil;
  $("pairHeading").textContent = value.deviceUntil ? value.trusted ? "已信任此浏览器" : "本次直连" : "本机已临时配对";
  if (value.deviceUntil) {
    const until = (value.trusted ? "信任至 " : "临时授权至 ") + localTime(pairUntil);
    $("watchDeviceState").textContent = (readOnly ? "仅查看 · " : "可收发 · ") + until +
      "。可在电脑「已授权浏览器」中续期。";
    showNetwork();
    $("pairExpiry").textContent = until + "。退出登录会立即撤销。";
  }
  if (value.pairedUntil) {
    $("pairExpiry").textContent = "最晚 " + localTime(pairUntil) +
      (tailscale ? " 到期。关闭 Tailscale 入口、退出登录或重启漫游终端会提前结束配对。"
        : " 到期。关闭局域网、退出登录或重启漫游终端会提前结束配对。");
    if (tailscale) $("pairInfo").lastElementChild.textContent = "通过 Tailscale IPv4 连接。换设备时，请在电脑上关闭再开启此入口。";
  }
  $("quotaPair").textContent = $("pairExpiry").textContent;
}

function checkDevice() {
  if (deviceCheck) return deviceCheck;
  const key = csrf;
  const request = api("/api/auth").then(({value}) => {
    if (!logged || key !== csrf || value.csrf !== key) return;
    if (value.deviceUntil > pairUntil) {
      showPair(value);
      checkPairExpiry();
    }
    return value;
  }).finally(()=>{ if (deviceCheck === request) deviceCheck = null; });
  return deviceCheck = request;
}

async function checkPairExpiry() {
  clearTimeout(pairTimer);
  if (!logged || !pairUntil) return;
  const ms = pairUntil*1000 - Date.now();
  if (ms <= 0) {
    // Another tab may have collected a renewal while this page was asleep.
    const key = csrf;
    if (direct && !offline) await checkDevice().catch(()=>{});
    if (logged && csrf === key && pairUntil*1000 <= Date.now()) showLogin(true);
    return;
  }
  pairTimer = setTimeout(checkPairExpiry,Math.min(ms,2147483647));
}

function tickQuota(expires) {
  clearTimeout(quotaClock);
  const delay = expires-Date.now();
  if (delay <= 0) {
    clearQuota();
    refreshQuota();
    return;
  }
  if (quotaData?.windows.length) $("quotaLeft").textContent = quotaCountdown(quotaData.windows[quotaIndex].resetsAt);
  quotaClock = setTimeout(()=>tickQuota(expires),quotaData ? Math.min(60000,delay) : delay);
}

async function refreshQuota(manual = false) {
  if (!logged || !quotaAllowed || $("quotaRefresh").disabled || document.hidden || offline) return;
  const page = quotaPage, request = ++quotaRequest;
  const active = () => logged && request === quotaRequest && page === (location.hash === "#quota");
  clearTimeout(quotaTimer);
  $("overviewRefresh").disabled = $("quotaRefresh").disabled = true;
  const status = $(page ? "overviewState" : "quotaState");
  if (!quotaTime) status.textContent = "正在查询额度…";
  try {
    const route = page && quotaOverview ? "/api/quota/overview" : "/api/quota";
    const {value} = await api(route + (manual && quotaOverview ? "?refresh=1" : ""));
    if (!active()) return;
    const expires = Math.min(value.checkedAt+360,(value.credits?.checkedAt || Infinity)+360,
      ...value.windows.map(w=>w.resetsAt || Infinity))*1000;
    if ((!value.windows.length && !value.restricted && !value.credits) || !(expires > Date.now())) throw Error();
    if (page) displayOverview(value);
    else displayQuota(value);
    quotaTime = Date.now();
    tickQuota(expires);
  } catch (err) {
    if (!active()) return;
    if (err.status === 403) {
      quotaAllowed = false;
      $("quotaButton").hidden = $("quotaOpen").hidden = $("overviewRefresh").hidden = true;
      clearQuota("此设备无权查看额度。");
    } else clearQuota("额度暂时不可用，请稍后刷新。");
  } finally {
    if (active()) {
      $("overviewRefresh").disabled = $("quotaRefresh").disabled = false;
      if (quotaAllowed && !document.hidden && !offline) quotaTimer = setTimeout(refreshQuota,300000);
    }
  }
}
$("overviewRefresh").onclick = $("quotaRefresh").onclick = () => refreshQuota(true);
// A separate page keeps the conversation laid out at its reading position.
// Return to the same search, folder and scroll offset when opened from the drawer.
let taskPage=null;
function openPage(id) {
  if (taskPage?.id===id) return;
  dismissActions();
  const page=$(id+"Dialog");
  taskPage={id,trigger:document.activeElement,drawer:drawerOpen,top:drawerOpen ? drawerScroll().scrollTop : 0};
  closeEditing();
  closeDrawer(true);
  $("mainScreen").inert=true;
  syncDesktop();
  page.hidden=false;
  watchBack();
  page.scrollTop=0;
  $(id+"Close").focus({preventScroll:true});
}
function closePage(id=taskPage?.id,restore=true) {
  if (!taskPage || taskPage.id!==id) return;
  const {drawer,trigger,top}=taskPage;
  taskPage=null;
  watchBack();
  if (id==="create") { closeEditing(); creating=null; }
  $(id+"Dialog").hidden=true;
  $("mainScreen").inert=false;
  syncDesktop();
  checkReading();
  if (!restore) {
    if (drawer && $("search").value) { $("search").value=""; $("search").oninput(); }
    return;
  }
  if (drawer) { openDrawer(); drawerScroll().scrollTop=top; }
  if (trigger?.isConnected) trigger.focus({preventScroll:true});
}
$("quotaClose").onclick = () => closePage("quota");
$("quotaButton").onclick = () => {
  openPage("quota");
  if (Date.now()-quotaTime > 30000) refreshQuota();
};
$("quotaOpen").onclick = () => closePage("quota",false);
$("quotaBack").onclick = () => {
  if (quotaReturn) window.history.back();
  else {
    window.history.replaceState(null,"",location.pathname);
    navigate();
  }
};

function setLayout(layout, append) {
  if (!append) { projects.clear(); sections.clear(); }
  if (!layout?.projects?.length) return;

  for (const p of layout.projects) projects.set(p.id,p.name);
  for (const section of layout.sections) {
    const old = sections.get(section.id);
    sections.set(section.id,{...section,items:[...new Set([...(old?.items || []),...section.items])]});
  }
  if (!initialProject || !projects.has(initialProject))
    initialProject = [...threads.values()].find(row=>projects.has(row.project))?.project || "";
}


const filters = {all:"全部",draft:"草稿",attention:"待处理",inProgress:"进行中",failed:"失败",completed:"已完成",interrupted:"已中断"};
const waitLabel = {question:"可回答",desktop:"需电脑处理",command:"可审批",computer:"需电脑审批"};
const mobileAttention = new Set(["question","command"]);
// Keep the server's state intact. Only the matching interruption is dismissed.
const ignoredPrefix = "roamdeck.ignoredInterruption.";
const temporaryIgnores = new Map();
function interruptedTurn(row) {
  const turn = row?.interruptedTurn;
  return row?.workState === "interrupted" && !row.attention && typeof turn === "string" && turn.length <= 160 ? turn : "";
}
function ignored(row) {
  const turn = interruptedTurn(row);
  if (!turn) return false;
  if (temporaryIgnores.has(row.id)) return temporaryIgnores.get(row.id) === turn;
  try { return localStorage.getItem(ignoredPrefix + row.id) === turn; }
  catch { return false; }
}
const bucket = row => row.attention ? "attention" : ignored(row) ? undefined : row.workState;
const draftMatches=new Set();
const hasDraft=id=>!!(drafts.get(id)?.trim() || revisions.has(id) || hasFiles(id) || hasSkills(id) || noteDrafts.has(id));
const editableDraft=id=>!readOnly && hasDraft(id) && !pendingId(id);
function inDrawerFolder(id) {
  if (drawerTab==="unfiled") return !shelf.filed[id];
  return !sessionId.test(drawerTab) || shelf.filed[id]===drawerTab;
}

function overview() {
  const show=updates && drawerTab!=="attention" && !$("search").value;
  $("filterThreads").hidden=!show;
  if (!show) {
    $("search").placeholder="搜索项目或会话";
    if (!$("overview").hidden) dismissActions();
    return;
  }
  const counts = {all:0};
  draftMatches.clear();
  for (const row of threads.values()) {
    if (!inDrawerFolder(row.id)) continue;
    counts.all++;
    if (editableDraft(row.id)) draftMatches.add(row.id);
    const status = bucket(row);
    if (status) counts[status] = (counts[status] || 0) + 1;
  }
  counts.draft=draftMatches.size;
  if (!counts[statusFilter]) statusFilter = "all";
  const label=statusFilter==="all" ? "" : filters[statusFilter];
  $("filterLabel").textContent=label;
  $("filterThreads").ariaLabel=label ? "筛选会话状态，当前"+label : "筛选会话状态";
  $("search").placeholder=label ? "搜索会话" : "搜索项目或会话";
  const box = $("filters");
  for (const [id,label] of Object.entries(filters)) {
    let button = box.querySelector('[data-filter="'+id+'"]');
    if (!button) {
      button = node("button");
      button.type = "button";
      button.dataset.filter = id;
      button.onclick = () => {
        dismissActions(true);
        if (statusFilter === id) return;
        statusFilter = id;
        renderList();
        drawerScroll().scrollTop = 0;
      };
      box.append(button);
    }
    button.hidden = !counts[id] && id !== "all";
    button.textContent = label + " " + (counts[id] || 0);
    button.ariaPressed = String(statusFilter === id);
  }
}
$("filterThreads").onclick=()=>{
  if (!$("overview").hidden) return dismissActions(true);
  showActions("overview",$("filterThreads"));
  $("filters").querySelector('[aria-pressed="true"]').focus({preventScroll:true});
};

// Appearance belongs to this browser. Drafts and selected files stay in memory.
const appearanceKey = "roamdeck.appearance";
const darkSystem = globalThis.matchMedia?.("(prefers-color-scheme: dark)");
function applyAppearance() {
  const root = document.documentElement.dataset;
  const theme = $("theme").value;
  root.theme = theme === "system" ? darkSystem?.matches ? "night" : "blue" : theme;
  root.reading = $("reading").value;
  root.drawerWidth = $("drawerWidth").value;
  root.inputHeight = $("inputHeight").value;
  root.outline = $("outline").value;
}
if (document.documentElement?.dataset && $("appearance").querySelectorAll) {
  const controls = [...$("appearance").querySelectorAll("select")];
  let saved;
  try { saved = JSON.parse(localStorage.getItem(appearanceKey)); } catch {}
  for (const control of controls) {
    if ([...control.options].some(option => option.value === saved?.[control.id])) control.value = saved[control.id];
  }
  applyAppearance();
  darkSystem?.addEventListener("change",applyAppearance);
  $("appearance").onchange = event => {
    const resize = (event.target === $("reading") || event.target === $("inputHeight")) && sid && loaded && !quotaPage;
    if (resize) rememberReading();
    applyAppearance();
    if (resize) {
      if (!readOnly) fitText();
      if (!restoreReading()) toBottom();
    }
    const values = Object.fromEntries(controls.map(control => [control.id,control.value]));
    try { localStorage.setItem(appearanceKey,JSON.stringify(values)); }
    catch { $("appearanceScope").textContent = "浏览器禁止保存设置，本次更改仅对本页生效。"; }
  };
}

const showLiveKey="roamdeck.showLive";
try { $("showLive").checked=localStorage.getItem(showLiveKey)==="on"; } catch {}
$("showLive").onchange=()=>{
  try { localStorage.setItem(showLiveKey,$("showLive").checked ? "on" : "off"); }
  catch { $("liveScope").textContent="浏览器禁止保存设置，本次更改仅对本页生效。"; }
};
const saverKey = "roamdeck.saveData";
const connection = globalThis.navigator?.connection || globalThis.navigator?.mozConnection || globalThis.navigator?.webkitConnection;
let documentView = null;
const photos = new Map();
let saving = true;
try { saving = localStorage.getItem(saverKey) !== "off"; } catch {}
const onWifi = () => connection?.type === "wifi" && !connection.saveData;
const autoPhotos = () => !quotaPage && !offline && !document.hidden && globalThis.navigator?.onLine !== false && (!saving || onWifi());
const observePictures = root => globalThis.IntersectionObserver && new IntersectionObserver(entries => {
  for (const entry of entries) {
    const photo = photos.get(entry.target);
    if (!photo) continue;
    photo.visible = entry.isIntersecting;
    if (photo.visible) {
      if (photo.failed==="temporary") photo.failed=null;
      loadPhoto(photo);
    } else pendingPhotos.delete(photo);
  }
}, {root});
const photoObserver = observePictures($("history"));
const reportObserver = observePictures($("documentScroll"));

// Never display an upstream error body or copy a private path into diagnostics.
const imageProblems = {
  missing_file:["找不到原图","请在电脑上确认图片是否移动或删除。可以恢复到原位置，或重新附图。"],
  snapshot_missing:["缺少会话副本","原图无法读取，会话里也没有能核对的预览。请让 Codex 重新生成或附上这张图。"],
  outside_project:["超出项目范围","图片位置受限，也没有可用的会话副本。请将图片复制到当前项目，再让 Codex 重新附上。"],
  report_scope:["报告配图受限","请在电脑上检查报告和配图的相对位置，或重新导出带图的报告。"],
  attachment_changed:["附件已变化","请点会话标题更新记录。如果原消息已撤回，请重新附图。"],
  read_denied:["没有读取权限","请在电脑上检查文件权限，关闭可能独占文件的程序后重试。"],
  read_failed:["电脑读取失败","请检查电脑上的磁盘、共享目录或云盘文件是否可用。"],
  not_image:["附件类型不符","请在电脑上检查原文件，另存为 PNG 或 JPG 后重新附上。"],
  preview_unavailable:["报告预览失败","请先确认电脑能打开原报告。配图过大时，可以缩小图片后重新导出。"],
  login:["需要重新登录","登录已失效。请先留好草稿，回到漫游终端重新登录。"],
  denied:["访问受限","请检查手机是否已配对、设备权限是否允许查看附件。"],
  not_found:["找不到附件","电脑没有返回这张图的具体原因。请点会话标题更新记录，再检查电脑上的原文件。"],
  busy:["电脑暂时忙","请确认电脑上的 Codex 和漫游终端仍在运行，稍后重新加载。"],
  limited:["请求过于频繁","请稍等片刻，再单独加载这张图片。"],
  timeout:["读取超时","请检查手机和电脑的网络。如果只有大图超时，可先在电脑上缩小图片。"],
  offline:["网络已断开","恢复网络后再加载。已经写好的消息会保留在本页。"],
  network:["连接中断","请检查手机网络和电脑端的连接状态。点会话标题可补载失败的图片。"],
  unexpected_response:["未收到图片","入口返回了其他内容。请检查是否需要重新登录，或确认图片格式受支持。"],
  decode:["图片解码失败","浏览器无法识别图片内容。请检查原图是否完整，或另存为 PNG 或 JPG 后重新附上。"],
  invalid_request:["附件请求无效","请先留好草稿，再刷新网页，确保使用电脑端提供的最新页面。"],
  unknown:["图片读取失败","请重新加载。若仍失败，可复制下方的诊断信息。"]
};
function imageProblem(err) {
  const status=err.status || 0;
  const code=Object.hasOwn(imageProblems,err.fileCode) ? err.fileCode :
    ({400:"invalid_request",401:"login",403:"denied",404:"not_found",408:"timeout",415:"not_image",
      422:"preview_unavailable",429:"limited",502:"busy",503:"busy",504:"timeout"})[status] || "unknown";
  const [title,help]=imageProblems[code];
  return {status,code,title,help,temporary:!!err.temporary};
}
function photoFailed(photo,problem) {
  photo.problem=problem;
  photo.failed=problem.temporary ? "temporary" : "unavailable";
  photo.link.dataset.failed="true";
  photo.info.textContent=problem.title+(problem.temporary ? "，点按重试" : "");
}
async function failedMedia(response) {
  const status=response.status, temporary=[408,502,503,504].includes(status);
  let fileCode=response.type==="opaqueredirect" ? "login" : null;
  if (response.headers.get("Content-Type")?.includes("application/json") &&
      Number(response.headers.get("Content-Length"))<=8192) {
    try {
      const value=await response.json();
      if (typeof value?.code==="string" && Object.hasOwn(imageProblems,value.code)) fileCode=value.code;
    } catch { /* The HTTP status still identifies a failed or truncated response. */ }
  }
  return Object.assign(Error(),{status,temporary,fileCode});
}

// Retry only idempotent media reads. A timeout starts when the request
// leaves the queue and covers the response body, not just the headers.
async function mediaRead(url,signal,{headers,expected,retry=true,visible}={}) {
  const delays=[0,350,1100];
  for (const [attempt,delay] of delays.entries()) {
    if (delay && !signal.aborted) await new Promise(resolve=>{
      const timer=setTimeout(done,delay);
      function done() {
        clearTimeout(timer);
        signal.removeEventListener("abort",done);
        resolve();
      }
      signal.addEventListener("abort",done,{once:true});
    });
    if (signal.aborted) throw Error();
    // An old row can leave the viewport while waiting to retry.
    if (delay && (offline || document.hidden || globalThis.navigator?.onLine===false || (visible && !visible())))
      throw Object.assign(Error(),{temporary:true,fileCode:offline || globalThis.navigator?.onLine===false ? "offline" : "network"});
    const controller=new AbortController(), cancel=()=>controller.abort();
    const timer=setTimeout(cancel,30000);
    signal.addEventListener("abort",cancel,{once:true});
    try {
      const response=await fetch(url,{headers,signal:controller.signal,cache:"no-store",
        mode:"same-origin",redirect:"manual",credentials:"same-origin"});
      if (!response.ok) throw await failedMedia(response);
      const type=(response.headers.get("Content-Type") || "").split(";")[0].trim();
      if (expected ? type!==expected : !/^image\/(png|jpeg|webp|gif)$/i.test(type))
        throw Object.assign(Error(),{status:response.status,fileCode:"unexpected_response"});
      return {blob:await response.blob(),mime:response.headers.get("X-Report-Type")};
    } catch (err) {
      if (signal.aborted) throw err;
      const disconnected=offline || globalThis.navigator?.onLine===false;
      if (controller.signal.aborted || err.name==="TypeError") {
        const fileCode=disconnected ? "offline" : controller.signal.aborted ? "timeout" : "network";
        err=Object.assign(Error(),{temporary:true,fileCode});
      }
      if (!retry || !err.temporary || attempt+1===delays.length || disconnected || document.hidden ||
          (visible && !visible())) throw err;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort",cancel);
    }
  }
}

const pendingPhotos=new Set();
let photoReads=0, photosEnabled=false;
function loadPhoto(photo,explicit=false) {
  if (photo.url || photo.request || !photo.link.isConnected || !autoPhotos()) return;
  if (!explicit) {
    if (!photo.visible || photo.failed) return;
    if (photo.report && documentView?.layout && (!$("reportStage").hidden || !documentView.layout.ready)) return;
    if (photoReads>=2) { pendingPhotos.add(photo); return; }
  }
  pendingPhotos.delete(photo);
  photoReads++;
  const {link,info}=photo, controller=new AbortController();
  photo.failed=photo.problem=null;
  delete link.dataset.failed;
  photo.controller=controller;
  info.textContent="加载中…";
  photo.request=mediaRead(link.href+"&image=1",controller.signal,{visible:()=>explicit || photo.visible}).then(({blob})=>{
    if (controller.signal.aborted || !link.isConnected || !autoPhotos()) return;
    const image = node("img");
    image.alt = ""; image.decoding = "async";
    image.onload = () => {
      if (!link.isConnected || !photo.url) return;
      const near = !photo.report && atBottom();
      link.classList.add("photo");
      if (photo.overlay) {
        const frame = node("span","","report-frame");
        frame.append(image,reportRings(photo.overlay));
        link.prepend(frame);
      } else link.prepend(image);
      if (photo.report && image.naturalWidth<=192 && image.naturalHeight<=192 && !link.closest("figure"))
        link.classList.add("small-photo");
      info.textContent = "点按放大";
      if (near) toBottom();
    };
    image.onerror = () => {
      if (photo.url!==image.src) return;
      photoFailed(photo,imageProblem({status:200,fileCode:"decode"}));
      URL.revokeObjectURL(photo.url);
      photo.url=null;
    };
    image.src = photo.url = URL.createObjectURL(blob);
  }).catch(err=>{
    if (controller.signal.aborted || !link.isConnected) return;
    photoFailed(photo,imageProblem(err));
  }).finally(()=>{
    photo.request=photo.controller=null;
    photoReads--;
    if (!photo.url && !photo.failed && link.isConnected) {
      info.textContent="点按查看";
      if (photo.visible && autoPhotos()) pendingPhotos.add(photo);
    }
    while (photoReads<2 && pendingPhotos.size) {
      const next=pendingPhotos.values().next().value;
      pendingPhotos.delete(next);
      loadPhoto(next);
    }
  });
}

function prunePhotos(all = false) {
  for (const [link,photo] of photos) {
    if (!all && link.isConnected) continue;
    (photo.report ? reportObserver : photoObserver)?.unobserve(link);
    pendingPhotos.delete(photo);
    photo.controller?.abort();
    if (photo.url) URL.revokeObjectURL(photo.url);
    photos.delete(link);
  }
}
function networkChanged(recover=false) {
  const type = connection?.type;
  const network = globalThis.navigator?.onLine === false ? "已离线" : type === "wifi" ? "Wi-Fi" :
    type === "cellular" ? "移动网络" : type === "ethernet" ? "有线网络" : "网络类型未知";
  const mode = saving ? (onWifi() ? "自动显示图片" : "点按加载图片") : "所有网络自动显示图片";
  $("watchSaver").checked = saving;
  $("watchNetwork").textContent = network+" · "+mode;
  const enabled=autoPhotos();
  if (!enabled) pendingPhotos.clear();
  for (const photo of photos.values()) {
    if (!enabled) photo.controller?.abort();
    else {
      if ((!photosEnabled || recover===true) && photo.failed==="temporary") photo.failed=null;
      loadPhoto(photo);
    }
  }
  photosEnabled=enabled;
  const layout=documentView?.layout;
  if (layout?.ready && !$("reportStage").hidden) reportMode(true,layout.note,recover===true);
}
$("watchSaver").onchange = event => {
  saving = event.target.checked;
  try { localStorage.setItem(saverKey,saving ? "on" : "off"); }
  catch { $("saverScope").textContent = "浏览器禁止保存设置，本次更改只对本页的所有会话生效。"; }
  networkChanged();
};
connection?.addEventListener?.("change",networkChanged);
networkChanged();

function watchInfo(text) {
  const ready = updates && window.isSecureContext && "Notification" in window && "serviceWorker" in navigator;
  $("watchSettings").dataset.enabled = String(alerts);
  $("watchToggle").disabled = !ready;
  $("watchToggle").textContent = alerts ? "关闭提醒" : "开启本页提醒";
  $("watchStatus").textContent = text || (!ready ? "当前浏览器无法发送系统通知，仍可在列表中查看待办。" :
    alerts ? "已开启。仅显示有任务变化，不显示标题、正文或选项。关闭或刷新本页后停止。" :
      "提醒默认关闭。开启后仅提示任务变化，通知中不包含会话内容。");
  const amount = bytes => bytes < 1024 ? bytes+" B" : (bytes/1024).toFixed(1)+" KiB";
  $("traffic").textContent = traffic.calls+" 次请求 · 发送 "+amount(traffic.sent)+" · 接收 "+amount(traffic.received);
}
const approvalOff = "此浏览器未开启命令审批。可在电脑上点「已授权浏览器 → 开启审批」。";
$("watchSettings").onclick = async () => {
  watchInfo();
  $("watchApproval").hidden = !direct || readOnly;
  $("liveSetting").hidden = readOnly;
  openPage("watch");
  if (!direct) return;
  const current = group;
  const status = $("watchApprovalState");
  status.textContent = "正在核对权限…";
  try {
    const value = await checkDevice();
    if (current !== group || !value || readOnly) return;
    status.textContent = value.commandApproval !== true ? approvalOff :
      (value.trusted ? "已开启，信任期内重启或升级后仍有效。" : "已开启，仅本次直连有效。") +
      "每条命令都需手动确认。可在电脑「已授权浏览器」中关闭。";
  } catch {
    if (current === group) status.textContent = "未能核对权限，请重新打开设置。";
  }
};
$("watchClose").onclick = () => closePage("watch");
$("watchToggle").onclick = async () => {
  if (alerts) { alerts = false; watchInfo(); return; }
  const current = group;
  $("watchToggle").disabled = true;
  try {
    if (await Notification.requestPermission() !== "granted")
      return watchInfo("未获得通知权限，仍可在列表中查看待办。");
    if (!logged || group !== current) return;
    await navigator.serviceWorker.register("/notify.js");
    registration = await navigator.serviceWorker.ready;
    if (!logged || group !== current) return;
    alerts = true;
    watchInfo();
  } catch { watchInfo("通知不可用，仍可在列表中查看待办。"); }
};

function notifyChanges(before, after) {
  if (quotaPage || !alerts || document.hidden || !registration) return;
  let waiting = false, finished = false;
  for (const row of after) {
    const old = before.get(row.id);
    if (row.attention && row.attention !== old?.attention) waiting = true;
    if (!row.silent && !ignored(row) && (old?.workState === "inProgress" || old?.attention) &&
        ["completed","failed","interrupted"].includes(row.workState)) finished = true;
  }
  if (!waiting && !finished) return;
  registration.showNotification("漫游终端",{
    body:waiting ? "有任务需要你处理。" : "有任务结束，点按查看进度。",
    tag:"roamdeck-update",icon:"/icon.png"
  }).catch(() => {
    alerts = false;
    watchInfo("提醒未能送达，仍可在列表中查看待办。");
  });
}

function scheduleList(delay) {
  clearTimeout(listTimer);
  if (quotaPage || !updates || !logged || listBusy || paused || renewEntry || offline || document.hidden ||
      (!listLoaded && !(sid && loaded))) return;
  if (delay === undefined) {
    // Keep the drawer ready while reading. Reopening it must not postpone an
    // already due refresh, and loading an older page doesn't refresh the head.
    const active = [...threads.values()].some(r => r.attention || r.workState === "inProgress");
    const interval = active ? 5000 : listQuiet < 4 ? 10000 : idleInterval;
    delay = listLoaded ? Math.max(0,interval - Math.max(0,Date.now()-lastListRead)) : 0;
  }
  listTimer = setTimeout(() => list(false,true),delay);
}

let creating = null, newSelection = null, newLive = false, modelPanel = null, newDraft = "", newLocation = "", stoppingTurn = "";
const createPath = "/api/threads/new";
// The list lives in the drawer even when the chat has no active conversation.
let drawerOpen = false, drawerTab = "recent", lastListRead = 0;
// A docked list is not a modal drawer. It shares the same rows and polling,
// but never blocks reading, draft editing or navigation in the centre column.
const desktopWidth=globalThis.matchMedia?.("(min-width: 960px)");
const threeColumns=globalThis.matchMedia?.("(min-width: 1180px)");
const wideChat=()=>!!desktopWidth?.matches;
let railOpen=false, railCollapsed=false;
function desktopTool() {
  if ($("findDialog").open && $("findDialog").dataset.mode==="map") return "map";
  if ($("documentViewer").open && $("documentViewer").hasAttribute("data-floating")) return "report";
  return editingNote ? "notes" : "";
}
function syncDesktop() {
  if (!wideChat() && !railOpen && !document.body?.hasAttribute?.("data-workspace")) return;
  const body=document.body, drawer=$("drawer"), trigger=$("openDrawer");
  const enabled=wideChat() && logged && !quotaPage && !taskPage && !$("chat").hidden;
  const tool=enabled ? desktopTool() : "";
  const pin=!!enabled && !railCollapsed && (!tool || threeColumns.matches);
  const change=pin!==railOpen || body.dataset.side!==tool;
  if (!change && body.hasAttribute("data-workspace")===!!enabled) return;
  const follow=change && loaded && atBottom() && !jumping;
  const anchor=change && !follow && loaded && !jumping && readingAnchor();
  body.toggleAttribute("data-workspace",!!enabled);
  body.dataset.side=tool;
  body.toggleAttribute("data-rail",pin);
  trigger.setAttribute("aria-haspopup",wideChat() ? "false" : "dialog");
  trigger.ariaLabel=trigger.title=pin ? "收起侧边栏" : "打开侧边栏";
  trigger.ariaExpanded=String(pin || drawerOpen);
  $("desktopNote").ariaExpanded=String(tool==="notes");
  $("desktopReport").ariaExpanded=String(tool==="report");
  if (railOpen!==pin) {
    if (railOpen) {
      if (inlineAction?.drawer) dismissActions();
      drawerTops.set(drawerTab,drawerScroll().scrollTop);
      if (!shareOp?.submitted) clearShareAction();
    }
    railOpen=pin;
    // Native showModal() is reserved for the phone. Do not autofocus on resize.
    drawer.inert=!pin;
    drawer.open=pin;
    drawer.dataset.state=pin ? "docked" : "closed";
    if (pin) {
      updateDrawerAlert();
      drawerScroll().scrollTop=drawerTops.get(drawerTab) || 0;
      revealDrawerTab();
      locateDrawerThread();
      if (sid && loaded && !listLoaded && !listBusy && !offline && !paused) list(false);
    }
  }
  if (!enabled || !change || !loaded) return;
  fitText();
  if (follow) toBottom();
  else if (anchor) {
    const card=cards.get(anchor.key)?.card;
    if (card) alignReading(anchor,card);
  }
}
function deskBreakpoint() {
  if (drawerOpen) closeDrawer(true);
  if (swipeStart) cancelDrawerSwipe();
  if ($("findDialog").open && $("findDialog").dataset.mode==="map") {
    $("history").inert=!wideChat();
    $("history").style.transform=wideChat() ? "" : "translate3d(-100%,0,0)";
  }
  if (wideChat() && editingNote && desktopTool()!=="notes") finishNote();
  syncDesktop();
}
desktopWidth?.addEventListener("change",deskBreakpoint);
threeColumns?.addEventListener("change",deskBreakpoint);
function toggleRail() {
  if (!wideChat()) return openDrawer();
  if (!logged || quotaPage || taskPage) return;
  dismissActions();
  railCollapsed=railOpen;
  if (!railCollapsed && !threeColumns.matches) {
    if (desktopTool()==="map") closeFind();
    else if (desktopTool()==="report") minimizeReport();
    else if (editingNote) finishNote();
  }
  syncDesktop();
  if (!railOpen) $("openDrawer").focus({preventScroll:true});
}
$("noteHere").onclick=$("desktopNote").onclick=event=>{
  const fromMenu=event.currentTarget===$("noteHere");
  if (fromMenu) closeThreadMenu();
  if (!mayAnnotate()) return;
  if (editingNote) return finishNote(true);
  const pending=noteDrafts.get(sid)?.at(-1);
  if (pending && !fromMenu) return openNote(pending);
  const bounds=$("history").getBoundingClientRect();
  const replies=[...$("messages").querySelectorAll(".note-start")].map(b=>b.closest("article").querySelector(".message"));
  let body=replies.at(-1), best=0;
  for (const reply of replies) {
    const rect=reply.getBoundingClientRect();
    const visible=Math.min(rect.bottom,bounds.bottom)-Math.max(rect.top,bounds.top);
    if (visible>best) { body=reply; best=visible; }
  }
  if (body) {
    pickReply(body);
    if (body.getBoundingClientRect().top>=bounds.bottom || body.getBoundingClientRect().bottom<=bounds.top)
      jumpToMessage(body.parentElement);
  }
};
$("desktopReport").onclick=()=>{
  if (desktopTool()==="report") return minimizeReport();
  if (documentView && !$("reportRestore").hidden) return presentDocument(documentView);
  const reports=$("messages").querySelectorAll(".result-main");
  reports[reports.length-1]?.click();
};
// Edge can carry keyboard focus visibility into a subsequent tap or swipe.
// Only the two navigation targets change appearance. Tab restores the ring.
document.addEventListener("pointerdown",()=>document.documentElement.setAttribute("data-pointer-nav",""),true);
document.addEventListener("keydown",()=>document.documentElement.removeAttribute("data-pointer-nav"),true);
const drawerTops = new Map();
// Phone folders are independent of desktop projects. Persist only preferences,
// folder names chosen here and opaque IDs, never titles or chat text.
const drawerKey="roamdeck.drawer";
let shelf, drawerObserver, locatedThread={}, searchTop=null;
// Per-browser reading positions contain only opaque IDs and completion times.
const readKey="roamdeck.readReplies";
let readState=readReplies(), readCheck;
function readReplies() {
  try {
    const data=JSON.parse(localStorage.getItem(readKey));
    if (Number.isFinite(data?.since) && data.seen && typeof data.seen==="object") return data;
  } catch {}
  return {since:0,seen:{}};
}
function saveReads() {
  try { localStorage.setItem(readKey,JSON.stringify(readState)); } catch {}
}
function trackReplies(rows) {
  const first=!readState.since;
  if (first) readState.since=Math.floor(Date.now()/1000);
  let changed=first;
  for (const row of rows) {
    if (!sessionId.test(row.id) || Object.hasOwn(readState.seen,row.id)) continue;
    // Baseline existing history once, including chats still waiting for a first answer.
    if (first || !row.replyAt || row.replyAt<=readState.since) {
      readState.seen[row.id]=[row.replyAt || 0,row.replyTurn || ""];
      changed=true;
    }
  }
  if (changed) saveReads();
}
function hasUnread(row) {
  if (!row?.replyAt || !row.replyTurn || !readState.since) return false;
  const saved=readState.seen[row.id];
  const [at,turn]=Array.isArray(saved) ? saved : [readState.since,""];
  return row.replyAt>at || (row.replyAt===at && !!turn && row.replyTurn!==turn);
}
function unreadDot(button,unread) {
  button.toggleAttribute("data-unread",unread);
  if (unread) button.setAttribute("aria-description","有未读回复");
  else button.removeAttribute("aria-description");
}
function updateUnread() {
  const unread=[...threads.values()].some(hasUnread);
  unreadDot($("openDrawer"),unread);
  $("markAllRead").hidden=!unread;
  if (unread) $("readResult").textContent="";
  checkReading();
}
function refreshReadMarks() {
  for (const b of $("threads").querySelectorAll("[data-thread]")) unreadDot(b,hasUnread(threads.get(b.dataset.thread)));
  updateUnread();
}
$("markAllRead").onclick=()=>{
  if (!logged) return;
  // Include every loaded page, even when a search or folder hides most rows.
  // Only acknowledge the exact replies we have, never a future arrival.
  let count=0;
  for (const row of threads.values()) {
    if (!hasUnread(row)) continue;
    readState.seen[row.id]=[row.replyAt,row.replyTurn];
    count++;
  }
  if (!count) return;
  saveReads();
  if (document.activeElement===$("markAllRead")) $("drawerClose").focus({preventScroll:true});
  refreshReadMarks();
  $("readResult").textContent="已将 "+count+" 个会话标为已读";
};
function checkReading() {
  if (readCheck || !sid || !hasUnread(threads.get(sid))) return;
  readCheck=setTimeout(()=>{
    readCheck=null;
    const row=threads.get(sid);
    if (!hasUnread(row) || !logged || !loaded || document.hidden || drawerOpen || taskPage || quotaPage ||
        jumping || document.querySelector(wideChat() ? "dialog:modal" : "dialog[open]")) return;
    const turn=turns.get(row.replyTurn);
    if (turn?.status!=="completed") return;
    const answer=turn.messages.findLast(msg=>msg.role==="codex");
    const card=answer && cards.get(turn.id+"/"+answer.id)?.card;
    if (!card?.isConnected) return;
    const rect=(card.querySelector(".message") || card).getBoundingClientRect();
    const box=$("history").getBoundingClientRect();
    if (!rect.height || Math.min(rect.bottom,box.bottom)-Math.max(rect.top,box.top)<Math.min(32,rect.height/2)) return;
    readState.seen[sid]=[row.replyAt,row.replyTurn];
    saveReads();
    const button=$("threads").querySelector('[data-thread="'+sid+'"]');
    if (button) unreadDot(button,false);
    updateUnread();
  },220);
}
document.addEventListener("close",checkReading,true);
document.addEventListener("visibilitychange",checkReading);
window.addEventListener("storage",event=>{
  if (event.key!==readKey || !logged) return;
  readState=readReplies();
  refreshReadMarks();
});
function readShelf() {
  const empty={sort:"updatedAt",folders:[],pins:{},filed:{}};
  try {
    const data=JSON.parse(localStorage.getItem(drawerKey));
    if (!data) return empty;
    const folders=data.folders.filter(f=>sessionId.test(f.id) && typeof f.name==="string" && f.name.trim() && f.name.length<=32);
    const ids=new Set(folders.map(f=>f.id));
    const records=(values,test)=>Object.fromEntries(Object.entries(values).filter(([id,v])=>sessionId.test(id) && test(v)));
    return {sort:data.sort==="createdAt"?"createdAt":"updatedAt",folders,
      pins:records(data.pins,v=>typeof v==="boolean"),filed:records(data.filed,v=>ids.has(v))};
  } catch { return empty; }
}
function saveShelf(top=false) {
  let kept=true;
  try { localStorage.setItem(drawerKey,JSON.stringify(shelf)); }
  catch { kept=false; }
  if (drawerOpen || railOpen) {
    if (top) reorderList(0);
    else renderList();
  }
  if (!kept) {
    const warning="浏览器未能保存整理结果，本次只在当前页面有效。";
    if (drawerOpen || railOpen) $("listState").textContent=warning; else notice(warning);
  }
}
function pinnedThread(id) {
  return shelf.pins[id] ?? !!sections.get("pinned")?.items.includes("t:"+id);
}
function editFolder(folder,thread) {
  const name=node("input");
  name.id="folderName";
  name.maxLength=32;
  name.placeholder=name.ariaLabel="文件夹名称";
  name.value=folder?.name || "";
  const save=replyButton("保存",()=>{
    const label=name.value.trim();
    if (!label || shelf.folders.some(f=>f.name===label && f!==folder)) {
      $("replyHint").textContent=label?"这个文件夹名称已在使用。":"请输入文件夹名称。";
      name.focus();
      return;
    }
    if (!folder) {
      folder={id:submissionId(),name:label};
      shelf.folders.push(folder);
      if (thread) shelf.filed[thread]=folder.id;
      else if (drawerOpen || railOpen) selectDrawerTab(folder.id);
    } else folder.name=label;
    closeReply();
    saveShelf();
    if (drawerOpen || railOpen) revealDrawerTab(folder.id);
  });
  save.className="folder-save";
  name.onkeydown=event=>{ if (event.key==="Enter" && !event.isComposing) { event.preventDefault(); save.click(); } };
  replySheet(folder?"重命名文件夹":"新建文件夹",[name,save],"只在此浏览器保存，不改变电脑项目。");
  name.focus();
  name.select();
}
function folderOptions(folder,trigger) {
  replySheet(folder.name,[
    replyButton("重命名文件夹",()=>editFolder(folder)),
    replyButton("删除文件夹",()=>{
      const confirm=replyButton("确认删除文件夹",()=>{
        shelf.folders=shelf.folders.filter(f=>f!==folder);
        for (const [id,parent] of Object.entries(shelf.filed)) if (parent===folder.id) delete shelf.filed[id];
        drawerTops.delete(folder.id);
        if (drawerTab===folder.id) drawerTab="recent";
        closeReply();
        saveShelf(true);
      });
      confirm.className="folder-delete";
      replySheet("删除「"+folder.name+"」？",[confirm,replyButton("取消",closeReply)],"里面的会话回到未归类，聊天记录和电脑项目都会保留。");
    })
  ],"仅整理这个浏览器的会话列表。",trigger);
}
function moveToFolder(id) {
  function choose(folder) {
    if (folder) shelf.filed[id]=folder.id;
    else delete shelf.filed[id];
    closeReply();
    saveShelf();
    if (folder && (drawerOpen || railOpen)) revealDrawerTab(folder.id);
  }
  const buttons=shelf.folders.map(folder=>{
    const option=replyButton(folder.name,()=>choose(folder));
    option.ariaPressed=String(shelf.filed[id]===folder.id);
    return option;
  });
  if (shelf.filed[id]) buttons.unshift(replyButton("移出文件夹",()=>choose(null)));
  buttons.push(replyButton("新建文件夹",()=>editFolder(null,id)));
  replySheet("移至文件夹",buttons,"仅此浏览器生效。会话仍会出现在最近和原项目里。");
}
function hasCreationTime() {
  return [...threads.values()].some(row=>row.createdAt);
}
function drawerOrder() {
  return shelf.sort==="createdAt" && hasCreationTime() ? "createdAt" : "updatedAt";
}
// Drawer menus share one layer outside both scrolling lists. Keep the source
// row visible, even when the panel grows or the on-screen keyboard appears.
let inlineAction=null;
function placeDrawerMenu() {
  if (!inlineAction?.drawer) return;
  const {panel,trigger}=inlineAction;
  const layer=$("drawerActions"), bounds=layer.getBoundingClientRect();
  const anchor=(trigger.closest(".thread-row") || trigger).getBoundingClientRect();
  if (!anchor.width || !bounds.width) return;
  inlineAction.anchorTop ??= trigger.getBoundingClientRect().top;
  const above=anchor.top-bounds.top-4, below=bounds.bottom-anchor.bottom-4;
  const up=below<panel.scrollHeight+2 && above>below;
  const room=Math.min(bounds.height,Math.max(0,up ? above : below));
  // Align both list controls to the same edge. A narrow strip of the sort
  // button would otherwise remain tappable behind the open filter.
  const right=panel.id==="overview" ? bounds.right : Math.min(anchor.right,bounds.right);
  const left=Math.max(0,right-bounds.left-panel.offsetWidth);
  layer.style.setProperty("--menu-left",left+"px");
  layer.style.setProperty("--menu-room",room+"px");
  layer.dataset.above=String(up);
}
function hideActions(id,restore=false) {
  if (!inlineAction || inlineAction.panel.id!==id) return;
  const {panel,trigger}=inlineAction;
  inlineAction.observer?.disconnect();
  for (const button of inlineAction.covered || []) button.inert=false;
  inlineAction=null;
  watchBack();
  panel.inert=true;
  panel.hidden=true;
  if (trigger?.isConnected) {
    if (trigger.getAttribute("aria-controls")===id) trigger.ariaExpanded="false";
    if (restore) trigger.focus({preventScroll:true});
  }
}
// A closing popover is already inert. Clear its contents when it stops
// painting, unless another tap has reopened it in the meantime.
function clearAfterClose(id,clear) {
  const panel=$(id);
  const exit=panel.getAnimations?.().find(a=>a.transitionProperty==="display");
  if (!exit) return clear();
  const done=()=>{if (panel.hidden) clear();};
  exit.finished.then(done,done);
}
function dismissActions(restore=false) {
  if (!inlineAction) return;
  const {panel}=inlineAction;
  hideActions(panel.id,restore);
  if (panel.id==="threadMenu") closeThreadMenu();
  if (panel.id==="replySheet") closeReply();
  if (panel.id==="renameDialog") closeRename();
}
function showActions(id,trigger=document.activeElement) {
  if (inlineAction?.panel.contains(trigger)) trigger=inlineAction.trigger;
  const drawer=drawerOpen || (railOpen && $("drawer").contains(trigger));
  const panel=$(id), slot=$(drawer ? "drawerActions" : "chatActions");
  if (inlineAction?.panel!==panel) {
    dismissActions();
    closeEditing();
    inlineAction={panel,trigger,drawer};
    watchBack();
    slot.append(panel);
    panel.inert=false;
    panel.hidden=false;
    if (trigger?.getAttribute("aria-controls")===id) trigger.ariaExpanded="true";
    if (drawer && id==="threadMenu") {
      // While the menu is open, tapping another row only dismisses it. Don't
      // leave partially covered ellipses as tiny active targets underneath.
      inlineAction.covered=$("threads").querySelectorAll(".thread-menu:not([aria-expanded=true])");
      for (const button of inlineAction.covered) button.inert=true;
    }
    if (drawer && globalThis.ResizeObserver) {
      const observer=inlineAction.observer=new ResizeObserver(placeDrawerMenu);
      observer.observe(slot);
      observer.observe(panel);
    }
  }
  if (drawer) placeDrawerMenu();
  panel.scrollTop=0;
  panel.querySelector("button:enabled,input")?.focus({preventScroll:true});
  if (!drawer) panel.scrollIntoView({block:"nearest"});
}
document.addEventListener("click",event=>{
  if (!inlineAction || heldTouch || event.defaultPrevented) return;
  const {panel,trigger,drawer}=inlineAction;
  if (panel.contains(event.target) || (trigger?.matches("button") && trigger.contains(event.target))) return;
  if (panel.id==="renameDialog" || panel.querySelector("#folderName")) return;
  // A tap to dismiss must not switch chats or close the entire drawer.
  if (drawer && event.target.closest(".thread,#drawerShade")) {
    event.preventDefault();
    event.stopPropagation();
  }
  dismissActions();
},true);

function updateSortMenu() {
  const selected=drawerOrder();
  for (const item of $("sortMenu").querySelectorAll("button")) {
    item.disabled=item.value==="createdAt" && !hasCreationTime();
    item.title=item.disabled ? "当前列表没有创建时间" : "";
    item.setAttribute("aria-checked",String(item.value===selected));
    item.tabIndex=item.value===selected ? 0 : -1;
  }
}
$("drawerManage").onclick=()=>{
  if (!drawerOpen && !railOpen || drawerClosing) return;
  if (!$("sortMenu").hidden) return dismissActions(true);
  updateSortMenu();
  showActions("sortMenu",$("drawerManage"));
  $("sortMenu").querySelector('[aria-checked="true"]').focus({preventScroll:true});
};
$("sortMenu").onclick=event=>{
  const item=event.target.closest("button");
  if (!item) return;
  if (item.disabled) return;
  dismissActions(true);
  if (item.value===drawerOrder()) return;
  shelf.sort=item.value;
  drawerTops.clear();
  searchTop=null;
  locatedThread[drawerTab]=sid;
  saveShelf(true);
};
$("sortMenu").onkeydown=$("filters").onkeydown=event=>{
  if (!["ArrowDown","ArrowUp","ArrowLeft","ArrowRight","Home","End"].includes(event.key)) return;
  event.preventDefault();
  const items=[...event.currentTarget.querySelectorAll("button:enabled:not([hidden])")];
  const step=["ArrowDown","ArrowRight"].includes(event.key) ? 1 : -1;
  const next=event.key==="Home" ? items[0] : event.key==="End" ? items.at(-1) :
    items[(items.indexOf(document.activeElement)+step+items.length)%items.length];
  next.focus({preventScroll:true});
  next.scrollIntoView({block:"nearest"});
};
$("drawerAdd").onclick=()=>editFolder();
$("pinChat").onclick=()=>{
  if (!menuThread) return;
  const id=menuThread.id;
  shelf.pins[id]=!pinnedThread(id);
  closeThreadMenu();
  saveShelf(true);
};
$("folderChat").onclick=()=>{
  if (!menuThread) return;
  const id=menuThread.id;
  closeThreadMenu();
  moveToFolder(id);
};

function railEdges() {
  const rail=$("drawerRail"), left=rail.scrollLeft;
  rail.dataset.fadeLeft=String(left>1);
  rail.dataset.fadeRight=String(left+rail.clientWidth<rail.scrollWidth-1);
}
$("drawerRail").addEventListener?.("scroll",railEdges,{passive:true});
if (globalThis.ResizeObserver) new ResizeObserver(railEdges).observe($("drawerRail"));
function revealDrawerTab(tab) {
  const rail=$("drawerRail");
  const active=tab ? Array.from(rail.querySelectorAll("[data-folder]")).find(b=>b.dataset.folder===tab) :
    rail.querySelector('[aria-pressed="true"]');
  if (!active) return;
  const outer=rail.getBoundingClientRect(), item=active.getBoundingClientRect();
  if (item.right>outer.right) rail.scrollLeft+=item.right-outer.right+2;
  else if (item.left<outer.left) rail.scrollLeft+=item.left-outer.left-2;
  railEdges();
}
function renderDrawerTabs() {
  const hasFolder=shelf.folders.some(f=>f.id===drawerTab);
  if ((!projects.size && drawerTab==="project" && listLoaded) ||
      (drawerTab==="unfiled" && !shelf.folders.length) || (sessionId.test(drawerTab) && !hasFolder)) drawerTab="recent";
  $("drawerProjects").hidden=!projects.size;
  $("drawerPending").hidden=!updates;
  $("drawerRecent").ariaPressed=String(drawerTab==="recent");
  $("drawerProjects").ariaPressed=String(drawerTab==="project");
  $("drawerPending").ariaPressed=String(drawerTab==="attention");
  const count=[...threads.values()].filter(r=>r.attention).length;
  $("drawerCount").hidden=!count;
  $("drawerCount").textContent=count;
  const rail=$("drawerRail"), left=rail.scrollLeft;
  const folders=shelf.folders.length ? [...shelf.folders,{name:"未归类",id:"unfiled"}] : [];
  $("drawerFolders").replaceChildren(...folders.map(folder=>{
    const button=replyButton(folder.name,()=>selectDrawerTab(folder.id));
    button.dataset.folder=folder.id;
    button.ariaPressed=String(folder.id===drawerTab);
    return button;
  }));
  rail.scrollLeft=left;
  railEdges();
}

// Long-press, right click and keyboard share the same actions. A scroll,
// second finger, native selection or a horizontal drag wins over the timer.
let holding, heldTouch=false;
function stopHold() {
  if (holding) clearTimeout(holding.timer);
  holding=null;
}
function bindHold(area,match,action,context=true) {
  function fire(target) {
    heldTouch=!!holding;
    stopHold();
    swipeStart=null;
    action(target);
  }
  area.onpointerdown=event=>{
    stopHold();
    if (event.pointerType==="mouse" || !event.isPrimary) return;
    const target=match(event.target,event);
    if (!target) return;
    holding={x:event.clientX,y:event.clientY,timer:setTimeout(()=>{
      if (target.isConnected && match(target)) fire(target);
      else stopHold();
    },440)};
  };
  area.onpointermove=event=>{
    if (holding && Math.hypot(event.clientX-holding.x,event.clientY-holding.y)>8) stopHold();
  };
  area.onpointercancel=area.onpointerup=stopHold;
  area.oncontextmenu=event=>{
    const target=match(event.target,event);
    if (!target) return;
    event.preventDefault();
    if (context && !heldTouch && !inlineAction) fire(target);
  };
}
bindHold($("drawer"),target=>target.closest("[data-thread],[data-folder]"),item=>{
  const row=threads.get(item.dataset.thread);
  const folder=shelf.folders.find(f=>f.id===item.dataset.folder);
  if (row) openThreadMenu(row.id,row.title,item.parentElement.querySelector(".thread-menu") || item);
  else if (folder) folderOptions(folder,item);
});
function locateDrawerThread() {
  if (!$("drawer").open || !sid || locatedThread[drawerTab]===sid || $("search").value ||
      statusFilter!=="all" || (drawerTab!=="recent" && drawerTab!=="project")) return;
  const current=$("threads").querySelector('[aria-current="page"]');
  if (!current || current.closest("[hidden]")) return;
  locatedThread[drawerTab]=sid;
  const list=drawerScroll(), box=list.getBoundingClientRect(), row=current.getBoundingClientRect();
  if (row.top<box.top || row.bottom>box.bottom)
    list.scrollTop+=row.top-box.top-Math.max(0,(list.clientHeight-row.height)/2);
}
function drawerPage(event) {
  const area=event.target;
  // A deferred scroll event from before the tap must not close the new menu.
  if (inlineAction?.drawer && area.contains(inlineAction.trigger) &&
      inlineAction.trigger.getBoundingClientRect().top!==inlineAction.anchorTop &&
      !inlineAction.panel.querySelector("input")) dismissActions();
  if (!$("drawer").open || drawerClosing || area!==drawerScroll() || !nextList || !listLoaded || listBusy || offline || paused ||
      document.hidden || $("search").value || drawerTab!=="recent" || area.scrollTop<1 ||
      area.scrollHeight-area.scrollTop-area.clientHeight>96 || $("listState").dataset.disconnected==="true") return;
  list(true);
}
$("scrollList").addEventListener?.("scroll",drawerPage,{passive:true});
$("picker").addEventListener?.("scroll",drawerPage,{passive:true});
function drawerScroll() {
  return $("picker").scrollHeight > $("picker").clientHeight+1 ? $("picker") : $("scrollList");
}
let drawerMotion, shadeMotion, drawerClosing = false;
let panelWidth=0;
if (globalThis.ResizeObserver) new ResizeObserver(([entry])=>{
  panelWidth=entry.borderBoxSize?.[0]?.inlineSize || entry.target.offsetWidth;
}).observe($("drawerPanel"));
const drawerTransform = amount => "translate3d("+((amount-1)*100)+"%,0,0)";
function drawerPosition() {
  const panel = $("drawerPanel"), rect = panel.getBoundingClientRect();
  return rect.width ? 1+(rect.left-panel.offsetLeft)/rect.width : 0;
}
function placeDrawer(amount) {
  drawerMotion?.cancel();
  shadeMotion?.cancel();
  drawerMotion = shadeMotion = null;
  drawerClosing = false;
  $("drawerPanel").style.transform = drawerTransform(amount);
  $("drawerShade").style.opacity = String(amount);
}
function settleDrawer(show) {
  if (!drawerOpen) return;
  const dialog=$("drawer");
  const from = drawerPosition(), to = show ? 1 : 0, distance = Math.abs(to-from);
  dialog.dataset.state=show ? "opening" : "closing";
  if (show && !dialog.open) commitDrawer();
  placeDrawer(to);
  if (distance<.01 || globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches || !$("drawerPanel").animate) {
    if (show) dialog.dataset.state="open"; else closeDrawer();
    return;
  }
  const timing = {duration:Math.round(105+distance*115),easing:"cubic-bezier(.2,.78,.2,1)"};
  const move = drawerMotion = $("drawerPanel").animate([{transform:drawerTransform(from)},{transform:drawerTransform(to)}],timing);
  shadeMotion = $("drawerShade").animate([{opacity:from},{opacity:to}],timing);
  drawerClosing = !show;
  move.onfinish = ()=>{
    if (move!==drawerMotion) return;
    drawerMotion = shadeMotion = null;
    if (show) dialog.dataset.state="open"; else closeDrawer();
  };
}
// Remember only the opaque ID. A successful head read is required before saving it.
const lastThreadKey="roamdeck.lastThread";
function savedThread() {
  try {
    const id=localStorage.getItem(lastThreadKey);
    return sessionId.test(id) ? id : null;
  } catch { return null; }
}
function rememberThread(id) {
  try {
    if (id) localStorage.setItem(lastThreadKey,id);
    else localStorage.removeItem(lastThreadKey);
  } catch {} // Private browsing can disable storage. The hash still works.
}
function chatScreen(state) {
  const active=state==="thread", loading=state==="loading";
  $("chat").hidden=false;
  $("chat").dataset.screen=state;
  syncDesktop();
  $("chatWelcome").hidden=active;
  $("compose").hidden=!active || readOnly;
  if (!active) $("send").disabled=true;
  $("openIndex").hidden=!active;
  $("navNew").hidden=!active || readOnly;
  if (active) return;
  $("title").textContent="漫游终端";
  $("chatProject").hidden=$("continuous").hidden=true;
  $("refresh").disabled=loading;
  progress("");
  $("welcomeTitle").textContent=loading ? "正在打开会话…" : state==="missing" ? "找不到这条会话" :
    state==="error" ? "暂时连不上电脑" : "从这里开始";
  $("welcomeHint").textContent=loading ? "" : state==="missing" ? "打开侧边栏，选择其他会话。" :
    state==="error" ? "恢复连接后，点顶部标题重试。" :
    readOnly ? "这台设备只能查看会话。请先在电脑上新建。" : "在手机上开始，回到电脑也能接着聊。";
  $("welcomeNew").hidden=readOnly || loading || state==="error";
  $("welcomeDrawer").hidden=loading;
}
function prepareDrawer() {
  if (!$("drawerPanel").parentElement) return;
  if (listLoaded) renderList();
  else {
    renderDrawerTabs();
    $("listState").textContent="正在读取会话…";
  }
  drawerScroll().scrollTop=drawerTops.get(drawerTab) || 0;
  revealDrawerTab();
}
let resumeFallback=null;
async function openHome() {
  const current=group;
  chatScreen("loading");
  if (!listLoaded) await list(false);
  if (group!==current || !logged || sid || quotaPage || location.hash) return;
  if (!listLoaded) return chatScreen("error");
  const last=savedThread();
  let latest;
  for (const row of threads.values()) {
    if (sessionId.test(row.id) && (!latest || row.sortAt>latest.sortAt)) latest=row;
  }
  // A saved conversation can be on an older page. The thread endpoint
  // validates it against the same account without downloading every page.
  const id=last && (threads.has(last) || nextList) ? last : latest?.id;
  if (!id) {
    if (last && !nextList) rememberThread(null);
    return chatScreen("empty");
  }
  const fallback=id===last && id!==latest?.id ? latest?.id : null;
  openThread(id,{fallback});
}
function openDrawer(drag=false) {
  if (wideChat()) { if (!railOpen) toggleRail(); return; }
  if (!logged || quotaPage || taskPage || drawerOpen || document.querySelector("dialog[open]")) return;
  dismissActions();
  closeEditing();
  drawerOpen = true;
  if (!drag) settleDrawer(true);
}
function commitDrawer() {
  saveDraft();
  const dialog=$("drawer");
  dialog.inert=false;
  if (document.activeElement?.matches("textarea,input,[contenteditable]")) $("openDrawer").focus({preventScroll:true});
  dialog.showModal();
  $("openDrawer").ariaExpanded="true";
  $("drawerClose").focus({preventScroll:true});
  if (sid) refreshDraftLabel(sid);
  locateDrawerThread();
  updateDrawerAlert();
  if (!offline && !paused && !renewEntry && (!listLoaded || Date.now()-lastListRead>5000)) list(false,listLoaded);
  else scheduleList();
}
function clearShareAction(message="") {
  clearTimeout(shareTimer);
  shareOp = null;
  shareHint = message;
}

function renderShareControl(mode) {
  const box=$("shareControl"), hint=$("shareHint"), action=$("shareAction");
  const supported=canSwitch && ["independent","stopped"].includes(mode);
  if ((shareOp && !shareOp.submitted && shareOp.mode!==mode) ||
      (!shareOp && mode==="shared" && shareHint)) clearShareAction();
  const confirm=!!shareOp?.token, pending=shareOp && !confirm;
  box.hidden=!canSwitch || (!supported && !pending && !shareHint);
  box.toggleAttribute("data-confirm",confirm);
  hint.hidden=!shareHint;
  hint.textContent=shareHint;
  $("shareCancel").hidden=!confirm;
  action.hidden=!supported || !!pending;
  action.textContent=mode==="stopped" ? (confirm ? "确认启动" : "共享启动 Codex") :
    (confirm ? "确认关闭并切换" : "切换到共享后台");
}

async function shareDesktop(op,body) {
  try {
    const {value}=await api("/api/desktop/share",{body});
    if (op!==shareOp || !logged) return;
    desktopMode=value.desktopMode;
    if (value.switchConfirm && body?.prepare===desktopMode) {
      op.token=value.switchConfirm;
      shareHint=desktopMode==="stopped" ? "将在电脑上打开 Codex 并接入共享后台。" :
        "将退出电脑上的 Codex 和 ChatGPT，再以共享方式打开。请先保存草稿，等任务完成。";
      shareTimer=setTimeout(()=>{
        if (op===shareOp) { clearShareAction("确认已过期，请重新操作。"); updateDrawerAlert(); }
      },60000);
    } else if (value.running) {
      shareHint=value.message;
      shareTimer=setTimeout(()=>shareDesktop(op),900);
    } else {
      clearShareAction(value.phase==="failed" ? value.message : "");
    }
  } catch (err) {
    if (op!==shareOp || !logged) return;
    // A lost response may already have started the switch. Only poll, never re-submit.
    if (!body?.prepare && !err.status && op.retries++<2) {
      shareHint="正在重新核对后台状态…";
      shareTimer=setTimeout(()=>shareDesktop(op),1400);
    } else clearShareAction(err.message);
  }
  updateDrawerAlert();
}
$("shareCancel").onclick=()=>{ clearShareAction(); updateDrawerAlert(); };
$("shareAction").onclick=()=>{
  if (!canSwitch || (shareOp && !shareOp.token) || !["independent","stopped"].includes(desktopMode)) return;
  const token=shareOp?.token;
  clearShareAction("正在核对 Codex 状态…");
  shareOp={mode:desktopMode,submitted:!!token,retries:0};
  updateDrawerAlert();
  shareDesktop(shareOp,token ? {confirm:token} : {prepare:desktopMode});
};

const desktopLabels = {shared:"共享后台", independent:"独立后台", starting:"启动中", stopped:"未运行", missing:"未安装"};
function updateDrawerAlert() {
  const note=offline ? "已离线" : paused || renewEntry ? "同步已暂停" :
    stale || $("listState").dataset.disconnected==="true" ? "同步异常" : "";
  $("drawerAlert").hidden=!note;
  $("drawerAlert").textContent=note;
  const label=$("desktopMode");
  const mode=note ? "unknown" : desktopMode;
  label.hidden=!desktopMode;
  label.dataset.mode=mode;
  label.textContent=desktopMode ? (Object.hasOwn(desktopLabels,mode) ? desktopLabels[mode] : "状态未知") : "";
  renderShareControl(mode);
}
function closeDrawer(keepSearch=false) {
  if (!drawerOpen) return;
  if (!shareOp?.submitted) { clearShareAction(); updateDrawerAlert(); }
  const dialog=$("drawer");
  dismissActions();
  swipeStart = null;
  placeDrawer(0);
  stopHold();
  drawerOpen = false;
  checkReading();
  dialog.dataset.state="closed";
  if (dialog.inert) return;
  const top=searchTop ?? drawerScroll().scrollTop;
  drawerTops.set(drawerTab,top);
  if (!keepSearch) searchTop=null;
  dialog.inert=true;
  if (dialog.open) dialog.close();
  $("openDrawer").ariaExpanded="false";
  if (!keepSearch && $("search").value) {
    $("search").value="";
    renderList();
    drawerScroll().scrollTop=top;
  }
  $("openDrawer").focus({preventScroll:true});
}
function selectDrawerTab(tab) {
  if (!drawerOpen && !railOpen) return;
  if (drawerTab===tab && !$("search").value) return revealDrawerTab();
  drawerTops.set(drawerTab,searchTop ?? drawerScroll().scrollTop);
  searchTop=null;
  drawerTab = tab;
  statusFilter="all";
  $("search").value = "";
  renderList();
  drawerScroll().scrollTop = drawerTops.get(tab) || 0;
  revealDrawerTab();
  locateDrawerThread();
}
$("welcomeDrawer").onclick=()=>openDrawer();
$("openDrawer").onclick=toggleRail;
$("drawerClose").onclick=()=>railOpen ? toggleRail() : settleDrawer(false);
$("drawerShade").onclick=()=>settleDrawer(false);
$("drawer").oncancel = event=>{
  event.preventDefault();
  if (inlineAction) { if (!renaming?.busy) dismissActions(true); }
  else settleDrawer(false);
};
$("drawer").onclose = () => { if (!$("drawer").open && !$("drawer").inert) closeDrawer(); };
$("drawerRecent").onclick = () => selectDrawerTab("recent");
$("drawerProjects").onclick = () => selectDrawerTab("project");
$("drawerPending").onclick = () => selectDrawerTab("attention");

// Lock only after horizontal intent is clear. Until release the finger controls
// both the sheet and its shade. A cancelled peek never starts a list request.
let swipeStart;
function placeMap(amount) {
  mapMotion?.cancel();
  historyMotion?.cancel();
  mapMotion=historyMotion=null;
  $("findDialog").style.transform="translate3d("+(1-amount)*100+"%,0,0)";
  $("history").style.transform="translate3d("+(-amount*100)+"%,0,0)";
}
function showMap() {
  const dialog=$("findDialog");
  delete dialog.dataset.peek;
  dialog.inert=false;
  $("history").inert=!wideChat();
  const trigger=$("openIndex");
  trigger.ariaExpanded="true";
  // A tap or swipe can leave the draft focused. The dialog restores that
  // focus synchronously on close, before a message jump can focus history.
  if (document.activeElement?.matches("textarea,input,[contenteditable]")) trigger.focus({preventScroll:true});
  dialog.show();
  syncDesktop();
  watchBack();
}
function settleMap(show) {
  const dialog=$("findDialog"), history=$("history");
  const from=dialog.style.transform, old=history.style.transform;
  if (show && !dialog.open) {
    showMap();
    revealRound();
  }
  placeMap(show?1:0);
  const finish=()=>{
    if (show) dialog.style.transform="";
    else closeFind();
  };
  if (!from || !dialog.animate || globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return finish();
  const timing={duration:165,easing:"cubic-bezier(.2,.78,.2,1)"};
  historyMotion=history.animate([{transform:old},{transform:history.style.transform}],timing);
  const move=mapMotion=dialog.animate([{transform:from},{transform:dialog.style.transform}],timing);
  move.onfinish=()=>{
    if (mapMotion!==move) return;
    mapMotion=historyMotion=null;
    finish();
  };
}
function cancelDrawerSwipe() {
  const start = swipeStart;
  swipeStart = null;
  if (start?.moving) (start.map ? settleMap : settleDrawer)(start.open);
}
document.addEventListener("touchstart",event=>{
  cancelDrawerSwipe();
  heldTouch=false;
  if (event.touches.length!==1) stopHold();
  const target = event.target;
  // A quick reverse swipe can start over the outgoing history while the map is still moving.
  const inMap=$("findDialog").open && $("findDialog").dataset.mode==="map" && !!target.closest(".timeline");
  if (wideChat() || !logged || quotaPage || event.touches.length !== 1 || window.visualViewport?.scale > 1.05 ||
      (!inMap && !target.closest(drawerOpen ? "#drawer" : "#chat")) ||
      target.closest("input,textarea,select,audio,video,.compare-stage,#documentViewer,#reportRestore,#drawerActions") || window.getSelection()?.type === "Range") return;
  const scroller = target.closest("pre,.table-wrap,.math-block,.math-inline,.picks,#drawerRail,#filters");
  const p = event.touches[0];
  if (scroller && scroller.scrollWidth > scroller.clientWidth+1) {
    swipeStart={x:p.clientX,y:p.clientY,scroller};
    return;
  }
  const canMap=!inMap && !drawerOpen && sid && loaded && cards.size && $("mapSwipe").value!=="off" &&
    !!target.closest("#history") && !document.querySelector("dialog[open]");
  swipeStart = {x:p.clientX,y:p.clientY,open:inMap || (drawerOpen && !drawerClosing),time:event.timeStamp,peak:0,
    map:inMap,canMap,width:inMap ? $("findDialog").offsetWidth : panelWidth || $("drawerPanel").offsetWidth};
},{passive:true});
function drawerTravel(start,p) {
  const dx=p.clientX-start.x;
  if (start.canMap && !start.moving && dx < -6) start.map=true;
  return dx*(start.open ? -1 : 1)*(start.map ? -1 : 1);
}
function dragDrawer(event) {
  const start=swipeStart;
  if (!start || event.touches.length!==1) return;
  const point=event.touches[0], dx=drawerTravel(start,point), dy=Math.abs(point.clientY-start.y);
  if (start.scroller) {
    // Native horizontal scrolling owns this gesture, even at its boundary.
    // Some browsers otherwise turn an outward pull into Back / Forward.
    const area=start.scroller;
    if (dy>Math.abs(dx) || (dx>0 ? area.scrollLeft>1 : area.scrollLeft+area.clientWidth<area.scrollWidth-1)) {
      swipeStart=null;
    } else if (Math.abs(dx)>5 && event.cancelable) event.preventDefault();
    return;
  }
  if (!start.moving) {
    if (dx < -9 || (dy>8 && dy>Math.abs(dx)) || window.getSelection()?.type==="Range") {
      swipeStart = null;
      return;
    }
    if (dx<6 || dx<dy*1.12) return;
    stopHold();
    if (start.map) {
      if (!start.open) {
        openFind(true,true);
        start.width=$("findDialog").offsetWidth;
      }
      const panel=$("findDialog");
      start.from=start.open ? 1-(panel.getBoundingClientRect().left-panel.parentElement.getBoundingClientRect().left)/start.width : 0;
    } else {
      if (!drawerOpen) openDrawer(true);
      if (!drawerOpen) { swipeStart = null; return; }
      start.from=drawerMotion ? drawerPosition() : start.open ? 1 : 0;
      $("drawer").dataset.state="dragging";
    }
    start.moving=true;
  }
  if (event.cancelable) event.preventDefault();
  start.peak=Math.max(start.peak,dx);
  const progress = start.from + (point.clientX-start.x)*(start.map ? -1 : 1)/start.width;
  (start.map ? placeMap : placeDrawer)(Math.max(0,Math.min(1,progress)));
}
for (const area of [$("chat"),$("drawer")]) area.addEventListener?.("touchmove",dragDrawer,{passive:false});
document.addEventListener("touchend",event=>{
  if (heldTouch) {
    heldTouch=false;
    if (event.cancelable) event.preventDefault();
    return;
  }
  const start = swipeStart;
  swipeStart = null;
  if (!start || start.scroller || !event.changedTouches.length) return;
  const point = event.changedTouches[0], dx=drawerTravel(start,point);
  const reversed=start.peak-dx>18 && dx<start.width*.60;
  const flick=dx>=21 && dx/Math.max(1,event.timeStamp-start.time)>.24;
  const move=!reversed && (dx>=Math.min(36,innerWidth*.095) || flick);
  if (!start.moving && (!move || dx<Math.abs(point.clientY-start.y)*1.12)) return;
  if (window.getSelection()?.type==="Range") {
    if (start.moving) (start.map ? settleMap : settleDrawer)(start.open);
    return;
  }
  if (event.cancelable) event.preventDefault();
  const show = move ? !start.open : start.open;
  if (start.map) {
    if (!start.moving && show) return openFind(true);
    return settleMap(show);
  }
  if (!drawerOpen && show) return openDrawer();
  settleDrawer(show);
},{passive:false});
document.addEventListener("touchcancel",cancelDrawerSwipe);

function openThread(id,{fallback=null,created=false}={}) {
  if (!sessionId.test(id) || !logged) return;
  closeDrawer();
  if (sid === id) return;
  if (drawerTab === "attention") drawerTab = "recent";
  // Keep the acknowledgement across reloads of this entry, without storing the message.
  window.history.replaceState(created ? {newThread:id,createdAt:Date.now()} : null,"","#"+id);
  return navigate({fallback});
}

let filingNew=null;
// A project owns the conversation. Only a specific root's key can fetch skills or start it.
function showCreateRoots() {
  const project=$("createProject").value, select=$("createRoot");
  const roots=creating.projects.get(project) || [];
  select.replaceChildren();
  $("createRootField").hidden=roots.length<2 && !roots[0]?.folder;
  if (project==="standalone") {
    select.add(new Option("新文件夹","standalone"));
    return;
  }
  if (!roots.length) return;
  const saved=roots.find(item=>item.projectKey===newLocation);
  const matches=roots.filter(item=>item.folder===item.name);
  const target=saved || ($("createRootField").hidden ? roots[0] : matches.length===1 ? matches[0] : null);
  if (!target) {
    const hint=new Option("请选择工作目录","");
    hint.disabled=true;
    select.add(hint);
  }
  for (const item of roots) select.add(new Option(item.label,item.projectKey));
  select.value=target?.projectKey || "";
}

function createLocationText() {
  const key=$("createRoot").value;
  if (key==="standalone") return "将在电脑的「文档 / Codex / RoamDeck」下新建文件夹。要沿用已有目录，请选择项目。";
  const roots=creating.projects.get($("createProject").value);
  if (!roots) return "选好工作位置后再发送。";
  if (!key) return "请选择这次会话要使用的文件夹。";
  if ($("createRootField").hidden) return "沿用电脑上的项目文件夹，只新建会话。";
  const item=roots.find(row=>row.projectKey===key);
  if (item.label===item.name) return "已选与项目同名的文件夹。";
  return "会话归入「"+item.name+"」，在「"+item.label+"」中工作。";
}

async function newDialog(project = "") {
  if (readOnly || !logged || quotaPage || creating?.busy) return;
  const pending = pendingId("new");
  const folder=(drawerOpen || railOpen || taskPage?.drawer) && shelf.folders.some(f=>f.id===drawerTab) ? drawerTab : null;
  const panel = creating = {group, folder, project, projects:new Map(), waiting:!!pending, busy:false, loading:!pending, unlock:false, error:""};
  const select = $("createProject");
  select.replaceChildren(new Option(pending ? "正在核对的会话" : "正在读取项目…",""));
  showCreateRoots();
  $("createText").value = newDraft;
  const resume=!!newDraft || hasSkills("new") || hasFiles("new");
  if (!resume) { newLocation=""; newSelection=null; newLive=false; }
  createControls();
  openPage("create");
  if (pending) return;
  let entries = [];
  try {
    const {value} = await api(createPath);
    if (panel !== creating || panel.group !== group) return;
    entries = value.projects || [];
  } catch {
    if (panel !== creating || panel.group !== group) return;
    panel.error = "未能读取项目。可关闭后重试，或手动选择独立会话。";
  }
  select.replaceChildren(new Option("不选项目 · 新文件夹","standalone"));
  const names = new Map(), projects=panel.projects;
  for (const item of entries) {
    const id="p:"+item.project;
    if (!projects.has(id)) {
      projects.set(id,[]);
      names.set(item.name,(names.get(item.name) || 0)+1);
    }
    // The bridge prefixes multi-root folder names with their desktop position.
    const folder=(item.folder || "").replace(/^\d+ · /,"");
    projects.get(id).push({...item,folder,label:folder || item.name});
  }
  let previous;
  for (const [id,roots] of projects) {
    const {name,project}=roots[0];
    const title=name+(names.get(name)>1 ? " · "+project.slice(-6) : "");
    select.add(new Option(title,id));
    for (const [i,item] of roots.entries()) {
      if (roots.some(other=>other!==item && other.folder===item.folder)) item.label+="（目录 "+(i+1)+"）";
      if (item.projectKey===newLocation) previous={id,text:"「"+title+"」"+(item.folder ? "，工作目录为「"+item.label+"」" : "")};
    }
  }
  if (newLocation==="standalone") previous={id:"standalone",text:"「不选项目 · 新文件夹」"};
  const requested=project ? "p:"+project : "";
  // The location belongs to the whole draft. An empty/loading select is never a new choice.
  if (resume) {
    select.value=previous && (!requested || requested===previous.id) ? previous.id : "";
    if (!select.value && !panel.error) {
      panel.error=previous ? "草稿来自"+previous.text+"。请确认要使用的工作位置。" :
        "请为保留的草稿重新选择工作位置。";
    }
  } else {
    select.value=requested || (panel.error ? "" : "standalone");
  }
  if (!select.value) {
    const hint = new Option("请选择所属项目","");
    hint.disabled = true;
    select.add(hint,0);
    select.value = "";
    if (requested && !projects.has(requested) && !panel.error)
      panel.error = "这个项目暂无可用的本机目录，请选择其他位置。";
  }
  showCreateRoots();
  panel.loading = false;
  if ($("createRoot").value) newLocation=$("createRoot").value;
  createControls();
}
function createControls(note = "") {
  if (!creating) return;
  const {busy,loading,unlock,error} = creating;
  const pending = !!pendingId("new"), select = $("createRoot");
  const text = $("createText").value.trim(), tooLong = skillLength("new",text) > messageLimit;
  offerTextFile("new",pending || busy,tooLong);
  showFiles("new",pending || busy);
  showSkills("new",pending || busy || loading || !select.value);
  $("firstAdd").disabled=pending || busy;
  if (draftTool?.first) $("chatSkill").disabled=pending || busy || loading || !select.value || offline;
  $("createClose").disabled = busy;
  $("createText").readOnly = pending || busy;
  $("createModel").hidden = pending;
  $("createModel").disabled = busy || offline;
  modelControls(true,newSelection,newLive || !!newSelection);
  $("createProject").disabled = select.disabled = busy || loading || pending;
  $("createLocation").textContent = pending || loading ? "" : error || createLocationText();
  $("createSubmit").textContent = busy ? "正在处理…" : pending ? "核对上次提交" : "新建并发送";
  $("createSubmit").disabled = busy || offline || modelIncomplete(true) || (!pending && (loading || !select.value || (!text && !hasFiles("new") && !hasSkills("new")) || tooLong || storageBlocked));
  $("createUnlock").hidden = !pending || !unlock || busy;
  const problem = note || (offline ? "网络已断开，恢复连接后再试。" : storageBlocked ? "请允许浏览器使用网站存储后再新建。" :
    !pending && tooLong ? "消息最多 16000 字。" : "");
  $("createStatus").dataset.error = String(!!problem);
  $("createStatus").textContent = problem || (pending ? "上次提交仍需核对，不会自动重发。" :
    !text && pickedFiles.get("new")?.some(file=>textFiles.has(file)) ? "TXT 将作为附件发送，可在正文补充要求。" :
    newSelection || newLive ? "首轮可在手机上引导或中断。" :
    "发送后，桌面和手机会打开新会话。");
}
$("welcomeNew").onclick = $("navNew").onclick = $("newChat").onclick = () => newDialog();
$("createModel").onclick = () => { if (creating && !creating.busy && !pendingId("new")) openModels(creating); };
$("createText").oninput = event => {
  newDraft = $("createText").value;
  createControls();
  suggestSkills("new",event);
};
$("createProject").onchange = () => { showCreateRoots(); changeCreateLocation(); };
$("createRoot").onchange = changeCreateLocation;
function changeCreateLocation() {
  closeEditing();
  if (creating) creating.error = "";
  const removed=newLocation!==$("createRoot").value && pickedSkills.delete("new");
  newLocation = $("createRoot").value;
  createControls(removed ? "工作位置已更改，请重新选择技能。" : "");
}
$("createClose").onclick = () => { if (!creating?.busy) closePage("create"); };
$("createUnlock").onclick = () => {
  const op = pendingId("new");
  if (!op || !creating?.unlock || !confirm("已确认电脑上没有重复任务？解除后不会自动发送。")) return;
  if (clearPending("new",op)) {
    newDialog();
  }
};
$("createSubmit").onclick = async () => {
  if (modelIncomplete(true)) return;
  closeEditing();
  const panel = creating;
  if (!panel || panel.busy || readOnly || panel.group !== group || offline || $("createSubmit").disabled) return;
  const text = $("createText").value.trim(), projectKey = $("createRoot").value;
  const previous = pendingId("new");
  let id = previous;
  if (!id) {
    if (!projectKey || (!text && !hasFiles("new") && !hasSkills("new")) || skillLength("new",text) > messageLimit || panel.loading) return;
    try {
      id = submissionId();
      localStorage.setItem(pendingKey("new"),id);
      submitted.set("new",id);
      filingNew=panel.folder ? {id,folder:panel.folder} : null;
    } catch {
      storageBlocked = true;
      return createControls();
    }
  }
  panel.busy = true;
  panel.unlock = false;
  createControls();
  let note = "";
  try {
    const {value} = previous ? await api(createPath+"?id="+encodeURIComponent(id)) :
      await api(createPath,{body:{id,projectKey,text,skills:skillIds("new"),attachments:await uploadFiles("new"),selection:newSelection || undefined,
        live:newLive || undefined}});
    if (group !== panel.group) return;
    if (["accepted","checkQueue"].includes(value.status) && sessionId.test(value.thread)) {
      if (filingNew?.id===id && shelf.folders.some(f=>f.id===filingNew.folder)) {
        shelf.filed[value.thread]=filingNew.folder;
        saveShelf();
      }
      // Receipts are shared across tabs. The draft and its attachments belong to this tab.
      const own=submitted.get("new")===id;
      clearPending("new",id);
      if (own) {
        pickedFiles.delete("new"); showFiles("new",false);
        pickedSkills.delete("new");
        newSelection = null; newLive = false;
        newLocation = newDraft = $("createText").value = "";
      }
      closePage("create",false);
      listLoaded = false;
      openThread(value.thread,{created:true});
    } else {
      panel.unlock = true;
      note = value.status === "missing" ? "还未查到回执，请先核对电脑或最近列表。" :
        "还未确认新会话，请检查最近列表。不要重复提交。";
    }
  } catch (err) {
    if (group !== panel.group) {
      if (!previous && err.notSent) clearPending("new",id);
      return;
    }
    if (!previous && (err.notSent || [400,403,404].includes(err.status))) {
      clearPending("new",id);
      note = err.message;
    } else note = "提交结果未知，请点「核对上次提交」。";
  } finally {
    panel.busy = false;
    if (creating === panel) createControls(note);
  }
};
function canInterruptTurn() {
  return logged && !readOnly && !!sid && loaded && !!activeTurn && canSteer && headBase?.canInterrupt === true;
}
const interruptProgress="已请求中断，正在核对本轮状态。";
async function interruptTurn(fromMenu) {
  if (!canInterruptTurn() || offline || stale || paused || stoppingTurn) return;
  if (fromMenu ? menuThread?.id !== sid || menuThread.activeTurn !== activeTurn || $("interrupt").hidden :
                 $("stopReply").hidden) return;
  const turn=activeTurn, thread=sid, current=group;
  if (!confirm("中断「"+$("title").textContent+"」当前这一轮？已排队的消息会保留，之后可能继续执行。")) return;
  if (current!==group || turn!==activeTurn || !canInterruptTurn() || offline || stale || paused) return;
  if (fromMenu) closeThreadMenu();
  stoppingTurn = turn;
  $("interrupt").disabled = $("stopReply").disabled = true;
  try {
    const {value} = await api("/api/threads/"+thread+"/interrupt",{body:{turn}});
    if (group === current && turn === activeTurn) {
      quickSyncUntil = Date.now()+1800;
      notice(value.status === "accepted" ? interruptProgress : "中断结果未确认，请核对进度。");
    }
  } catch (err) { if (group === current) notice(err.message); }
  finally {
    stoppingTurn = "";
    updateComposer();
    if (group === current) schedule(0);
  }
}
$("interrupt").onclick=()=>interruptTurn(true);
$("stopReply").onclick=()=>interruptTurn(false);

function linkedThread(value) {
  const prefix = value.startsWith(codexPrefix) ? codexPrefix : location.origin+"/#";
  const id = value.slice(prefix.length);
  return value.startsWith(prefix) && sessionId.test(id) ? id : null;
}
function closeThreadMenu() {
  menuThread = null;
  hideActions("threadMenu",true);
  clearAfterClose("threadMenu",()=>{
    $("menuTitle").textContent = $("copyStatus").textContent = $("copyValue").value = "";
    $("copyValue").hidden = true;
  });
}
function menuRow(id) {
  if (sid === id) return lastStatus === "interrupted" ? trackedState : null;
  return threads.get(id);
}
function updateInterrupt() {
  $("interrupt").hidden = !canInterruptTurn() ||
    menuThread?.id !== sid || menuThread.activeTurn !== activeTurn;
}
function openThreadMenu(id, title, trigger) {
  if (!logged || !sessionId.test(id) || menuThread) return;
  const row = menuRow(id);
  menuThread = {id,title,request:0,turn:interruptedTurn(row),restore:ignored(row),
    activeTurn:id === sid ? activeTurn : ""};
  updateInterrupt();
  $("ignoreInterruption").hidden = !menuThread.turn;
  $("ignoreLabel").textContent = menuThread.restore ? "恢复中断提醒" : "忽略本次中断";
  $("ignoreInterruption").querySelector("use").setAttribute("href",menuThread.restore ? "#i-bell" : "#i-bell-off");
  $("menuTitle").textContent = title;
  $("copyValue").value="";
  $("copyValue").hidden=true;
  $("organizeThread").hidden=false;
  $("pinLabel").textContent=pinnedThread(id) ? "取消置顶" : "置顶";
  $("mapChat").hidden = $("findChat").hidden = sid !== id || !loaded;
  $("noteHere").hidden = wideChat() || drawerOpen || sid!==id || !loaded || !!editingNote || $("desktopNote").hidden;
  $("renameChat").hidden = readOnly;
  $("copyStatus").textContent = trigger ? "" : "网页链接包含当前入口地址，不含配对码。";
  showActions("threadMenu",trigger || (drawerOpen ? document.activeElement : $("chatMenu")));
}
function refreshInterruption() {
  if (!logged) return;
  if (sid && loaded && !paused && !offline && !stale && lastStatus === "interrupted") syncSummary(false);
  if (listLoaded) renderList();
}
$("ignoreInterruption").onclick = () => {
  if (!menuThread?.turn || !logged) return;
  const {id,turn,restore} = menuThread;
  const row = menuRow(id);
  // A poll or a second tab can change the target while the menu is open.
  if (turn !== interruptedTurn(row) || restore !== ignored(row)) {
    $("ignoreInterruption").hidden = true;
    $("copyStatus").textContent = "会话状态已变化，请重新打开菜单。";
    return;
  }
  closeThreadMenu();
  try {
    if (restore) localStorage.removeItem(ignoredPrefix + id);
    else localStorage.setItem(ignoredPrefix + id,turn);
    temporaryIgnores.delete(id);
  } catch {
    temporaryIgnores.set(id,restore ? "" : turn);
    if ($("banner").hidden) notice("浏览器无法保存偏好，本次操作仅在当前页面有效。");
  }
  refreshInterruption();
};
async function copyThreadLink(web) {
  const menu = menuThread;
  if (!menu || !logged) return;
  // Build from the origin and validated thread ID only. Never copy query strings.
  const link = (web ? location.origin+"/#" : codexPrefix) + menu.id;
  const ticket = ++menu.request;
  $("copyValue").hidden = true;
  $("copyValue").value = "";
  try {
    await navigator.clipboard.writeText(link);
    if (menuThread === menu && menu.request === ticket)
      $("copyStatus").textContent = web ? "已复制网页链接，打开时仍需授权。" : "已复制 Codex 会话深度链接。";
  } catch {
    if (menuThread !== menu || menu.request !== ticket) return;
    $("copyStatus").textContent = "浏览器未允许自动复制，请长按下方链接复制。";
    const field = $("copyValue");
    field.value = link;
    field.hidden = false;
    field.focus();
    field.select();
  }
}
$("chatMenu").onclick = () => {
  if (menuThread) closeThreadMenu();
  else if (sid && loaded) openThreadMenu(sid,$("title").textContent);
};
$("copyDeepLink").onclick = () => copyThreadLink(false);
$("copyWebLink").onclick = () => copyThreadLink(true);
$("menuClose").onclick = closeThreadMenu;
$("renameChat").onclick = () => {
  const menu = menuThread;
  if (!menu || readOnly) return;
  closeThreadMenu();
  openRename(menu.id,menu.title);
};

function closeRename() {
  renaming = null;
  hideActions("renameDialog",true);
  clearAfterClose("renameDialog",()=>{ $("renameInput").value = $("renameNote").textContent = ""; });
}
function renameControls(error = "") {
  if (!renaming) return;
  const {busy,previous,conflict} = renaming;
  const title = $("renameInput").value.trim().replace(/\s+/gu," ");
  const length = [...title].length;
  const problem = error || (length > 100 ? "会话名称最多 100 个字符。" :
    !title ? "请输入会话名称。" : conflict ? "当前名称为「"+previous+"」。请核对后再保存。" : "");
  $("renameInput").readOnly = busy;
  $("renameCancel").disabled = busy;
  $("renameSave").disabled = busy || !title || length > 100 || title === previous;
  $("renameSave").textContent = busy ? "保存中…" : conflict ? "确认覆盖" : "保存";
  $("renameNote").dataset.error = String(!!problem);
  $("renameNote").textContent = problem || "名称会同步到电脑，不影响当前任务。";
  return title;
}
function openRename(id, previous) {
  if (readOnly || renaming || !previous) return;
  renaming = {id, previous, group, busy:false};
  $("renameInput").value = previous;
  renameControls();
  showActions("renameDialog");
  $("renameInput").select();
}
$("renameInput").oninput = () => renameControls();
$("renameCancel").onclick = closeRename;
$("renameForm").onsubmit = async event => {
  event.preventDefault();
  const panel = renaming;
  if (!panel || panel.busy || panel.group !== group || readOnly) return;
  const title = renameControls();
  if ($("renameSave").disabled) return;
  panel.busy = true;
  renameControls();
  let current;
  try {
    const {value} = await api("/api/threads/"+panel.id+"/rename", {body:{title,previous:panel.previous}});
    if (value.title !== title) throw Error();
    current = value.title;
  } catch (err) {
    if (renaming !== panel) return;
    panel.busy = false;
    if (!err.currentTitle) {
      renameControls(err.status && err.status < 500 ? err.message : "未确认保存结果，可重试或刷新核对。");
      return;
    }
    current = panel.previous = err.currentTitle;
    panel.conflict = true;
  }
  if (renaming !== panel || group !== panel.group) return;
  // A list or conversation refresh started before the save may finish later.
  ++titleRevision;
  const row = threads.get(panel.id);
  if (row) row.title = current;
  if (sid === panel.id) $("title").textContent = current;
  if (listLoaded) {
    const top = $("scrollList").scrollTop;
    renderList();
    $("scrollList").scrollTop = top;
  }
  if (current === title) {
    closeRename();
    if (!sid || drawerOpen || railOpen) $("threads").querySelector('[data-thread="'+panel.id+'"]')?.focus({preventScroll:true});
  } else renameControls();
};

function refreshDraftLabel(id) {
  // Recount only on entering or leaving the draft set, never on every keystroke.
  if (!$("filterThreads").hidden && threads.has(id) && inDrawerFolder(id) && draftMatches.has(id)!==editableDraft(id)) {
    if (statusFilter==="draft") return renderList();
    overview();
  }
  const meta=$("threads").querySelector?.('[data-thread="'+id+'"] .thread-meta');
  if (meta) showDraftLabel(meta,id);
}
function showDraftLabel(meta,id) {
  const note=!readOnly && pendingId(id) ? "待核对" : hasDraft(id) ? "有草稿" : "";
  const current=meta.querySelector(".draft-label");
  if (current && current.textContent!==note) current.remove();
  if (note && current?.textContent!==note) meta.append(node("b",note,"draft-label"));
}
function drawerRowKey(row) {
  return [row.title,row.attention || "",row.workState || "",!!row.continuous,row.replyAt,row.replyTurn,row.sortAt];
}
function reorderList(top) {
  const scroll=drawerScroll();
  const anchor=inlineAction?.drawer && inlineAction.panel.id==="threadMenu" && inlineAction.trigger;
  const anchorTop=anchor && anchor.getBoundingClientRect().top;
  const move=(drawerOpen || railOpen) && $("drawer").open && !swipeStart && !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  const positions=()=>{
    const visible=new Map(), box=scroll.getBoundingClientRect();
    for (const b of $("threads").querySelectorAll(".thread-row .thread")) {
      const el=b.parentElement, rect=el.getBoundingClientRect();
      if (rect.height && rect.bottom>box.top && rect.top<box.bottom)
        visible.set(b.dataset.thread,{el,y:rect.top});
    }
    return visible;
  };
  const before=move && positions();
  renderList();
  if (top!=null) scroll.scrollTop=top;
  if (anchor && (!anchor.isConnected || Math.abs(anchor.getBoundingClientRect().top-anchorTop)>1)) dismissActions();
  if (!before?.size) return;
  const after=positions();
  if ([...before.keys()].join() === [...after.keys()].join()) return;
  for (const [id,{el,y}] of after) {
    const old=before.get(id), dy=old ? old.y-y : 16;
    if (Math.abs(dy)<1) continue;
    el.animate?.([{transform:"translateY("+dy+"px)",opacity:old ? 1 : 0},
                  {transform:"translateY(0)",opacity:1}],{duration:265,easing:"cubic-bezier(.22,.55,.28,1)"});
  }
}
function renderList() {
  updateUnread();
  const reusable=new Map(Array.from($("threads").querySelectorAll(".thread-row .thread"),
    button=>[button.dataset.thread,button.parentElement]));
  drawerObserver?.disconnect();
  drawerObserver=null;
  renderDrawerTabs();
  overview();
  const query = $("search").value.trim().toLocaleLowerCase();
  const filter = query ? "all" : drawerTab==="attention" ? "attention" : statusFilter;
  const folderFilter = !query && sessionId.test(drawerTab);
  const order = drawerOrder()==="createdAt" ? "createdAt" : "sortAt";
  if (!$("sortMenu").hidden) updateSortMenu();
  $("clearSearch").hidden = !$("search").value;
  const grouped = projects.size > 0 && !query && drawerTab==="project";
  const target = linkedThread(query);
  if (target) {
    const jump = node("button",threads.get(target)?.title || "打开链接中的会话","thread");
    jump.dataset.thread = target;
    jump.onclick = () => openThread(target);
    $("threads").replaceChildren(jump);
    $("listState").textContent = "已识别会话链接，点击在此浏览器中打开。";
    $("moreThreads").hidden = true;
    return;
  }
  const matched = new Map(), folders = new Map(), standalone = new Set();
  for (const section of sections.values())
    for (const key of section.items) if (key.startsWith("t:")) standalone.add(key.slice(2));
  const ordered=[...threads.values()];
  ordered.sort((a,b)=>(b[order]||0)-(a[order]||0));
  for (const row of ordered) {
    if (!query && !inDrawerFolder(row.id)) continue;
    const project = projects.get(row.project) || "";
    if (filter==="draft" ? !draftMatches.has(row.id) : filter!=="all" && bucket(row)!==filter) continue;
    if (query && !row.title.toLocaleLowerCase().includes(query) && !project.toLocaleLowerCase().includes(query)) continue;
    matched.set(row.id,row);
    if (standalone.has(row.id)) continue;
    if (!folders.has(row.project)) folders.set(row.project,[]);
    folders.get(row.project).push(row);
  }
  function threadButton(row, withProject = false) {
    const key=JSON.stringify([row.id===sid,query,withProject && projects.get(row.project),...drawerRowKey(row)]);
    const previous=reusable.get(row.id);
    if (previous && previous.rowKey===key) {
      reusable.delete(row.id);
      unreadDot(previous.querySelector(".thread"),hasUnread(row));
      showDraftLabel(previous.querySelector(".thread-meta"),row.id);
      return previous;
    }
    const match = row.title.toLocaleLowerCase().indexOf(query);
    const button = node("button", "", "thread");
    button.dataset.thread = row.id;
    unreadDot(button,hasUnread(row));
    if (row.id === sid) button.setAttribute("aria-current","page");
    button.title=row.title;
    const meta = node("span", "", "thread-meta");
    if (withProject && projects.has(row.project)) meta.append(node("span",projects.get(row.project),"project-tag"));
    if (row.continuous) meta.append(node("span",efforts.persistent,"continuous"));
    if (row.attention) meta.append(node("b",waitLabel[row.attention] || "待处理",
      "attention " + (mobileAttention.has(row.attention) ? "attention-mobile" : "attention-pc")));
    else if (row.workState === "inProgress") meta.append(node("b","进行中","running"));
    else if (row.workState === "failed") meta.append(node("b","失败","attention"));

    showDraftLabel(meta,row.id);
    const name = node("span","","thread-name");
    if (query && match>=0) name.append(row.title.slice(0,match),node("mark",row.title.slice(match,match+query.length)),
      row.title.slice(match+query.length));
    else name.textContent = row.title;
    button.append(name,meta);
    button.onclick = () => openThread(row.id);
    const line = node("div","","thread-row");
    const more = node("button","","plain circle thread-menu");
    more.type = "button";
    more.title = "会话操作";
    more.setAttribute("aria-label","会话操作「"+row.title+"」");
    more.setAttribute("aria-controls","threadMenu");
    more.innerHTML = '<svg aria-hidden="true"><use href="#i-more"/></svg>';
    more.ariaExpanded="false";
    more.onclick = () => inlineAction?.trigger===more ? dismissActions(true) : openThreadMenu(row.id,row.title,more);
    line.rowKey=key;
    line.append(button,more);
    return line;
  }
  function disclosure(button, target, key, open) {
    const filtered = filter === "inProgress" || filter === "attention" || filter === "draft";
    if (filtered) key = filter + ":" + key;

    open = query ? true : expansion.get(key) ?? (filtered || open);
    target.hidden = !open;
    button.setAttribute("aria-expanded",String(open));
    button.onclick = () => {
      target.hidden = !target.hidden;
      button.setAttribute("aria-expanded",String(!target.hidden));
      if (!query) expansion.set(key,!target.hidden);
    };
  }
  function appendRows(box, rows, key, size, withProject, previousDay) {
    const shown = query || !grouped ? rows.length : limits.get(key) || size;
    for (const row of rows.slice(0,shown)) {
      if (key==="recent" && !query) {
        const day = drawerDay(row);
        if (day !== previousDay) box.append(node("h3",day,"drawer-day"));
        previousDay = day;
      }
      box.append(threadButton(row,withProject));
    }
    if (shown >= rows.length) return;
    // Keep the current thread reachable past the fold without rendering all intervening rows.
    const tail=rows.slice(shown), current=tail.find(row=>row.id===sid);
    if (current) box.append(threadButton(current,withProject));
    const remaining=tail.length-(current ? 1 : 0);
    if (!remaining) return;
    const more = node("button","显示更多 · 还有 " + remaining + " 条","plain more-local");
    more.onclick = () => {
      limits.set(key,shown+Math.max(size,10));
      const y = $("scrollList").scrollTop;
      renderList();
      $("scrollList").scrollTop=y;
      const first=tail.find(row=>row!==current);
      $("threads").querySelector('[data-thread="' + first.id + '"]')?.focus({preventScroll:true});
    };
    box.append(more);
  }
  function drawerDay(row) {
    return updatedLabel(row[order]).split(" ")[0] || (order==="createdAt" ? "创建时间未知" : "更早");
  }
  function recentBatches(rows) {
    const count=18;
    if (rows.length<=count*2 || !globalThis.IntersectionObserver) {
      appendRows(results,rows,"recent",rows.length,true);
      return;
    }
    // The picker can return 500 index entries. Paint just the visible batches
    // ahead of the drag and reserve space for the rest without reading transcripts.
    const observer=drawerObserver=new IntersectionObserver(entries=>{
      if (drawerObserver!==observer) return;
      for (const entry of entries) if (entry.isIntersecting) {
        observer.unobserve(entry.target);
        fill(entry.target,Number(entry.target.dataset.start));
      }
    },{rootMargin:"450px 0px"});
    function fill(box,start) {
      box.style.height="";
      appendRows(box,rows.slice(start,start+count),"recent",count,true,start ? drawerDay(rows[start-1]) : "");
    }
    const current=rows.findIndex(r=>r.id===sid);
    const saved=searchTop ?? drawerTops.get(drawerTab) ?? 0;
    let y=0, previousDate;
    for (let i=0;i<rows.length;i+=count) {
      const box=node("div","","drawer-batch");
      box.dataset.start=i;
      const end=Math.min(i+count,rows.length);
      let height=0;
      for (let j=i;j<end;j++) {
        const row=rows[j];
        const stamp=row[order] || 0;
        const date=new Date(stamp<1e11 ? stamp*1000 : stamp).toDateString();
        if (!query && date!==previousDate) height+=41;
        previousDate=date;
        height+=row.project || row.attention || row.workState==="inProgress" || row.continuous ? 61 : 51;
      }
      results.append(box);
      if ((!query && current>=i && current<end) || (y<saved+innerHeight && y+height>saved) || !i) fill(box,i);
      else {
        box.style.height=(height-3)+"px";
        observer.observe(box);
      }
      y+=height;
    }
  }
  function projectBox(id, rows) {
    const box = node("div","","folder"), button=node("button","","folder-head");
    button.dataset.project = id;
    const name=node("span",projects.get(id),"folder-name");
    button.append(name);
    const waiting = rows.filter(r => r.attention).length;
    if (waiting) button.append(node("span",waiting+" 待处理","attention"));
    else if (rows.some(row=>row.continuous && row.workState==="inProgress")) button.append(node("span",efforts.persistent,"continuous"));
    else if (rows.some(row=>row.workState==="inProgress")) button.append(node("span","进行中","in-work"));
    button.append(node("span",String(rows.length),"folder-count"));
    const inner=node("div","","folder-body");
    disclosure(button,inner,"p:"+id,id === (threads.get(sid)?.project || initialProject));
    if (!readOnly && !query && statusFilter==="all") {
      const start = node("button","＋ 新建会话","plain new-chat");
      start.type = "button";
      start.onclick = () => newDialog(id);
      inner.append(start);
    }
    appendRows(inner,rows,"p:"+id,5,false);
    box.append(button,inner);
    return box;
  }
  const results = $("threads");
  results.replaceChildren();
  results.classList.toggle("grouped",grouped);
  if (!grouped) {
    const pinned=[], recent=[];
    for (const row of matched.values()) (pinnedThread(row.id) ? pinned : recent).push(row);
    if (pinned.length) {
      const box=node("div","","drawer-pins");
      const label=node("h3","置顶","drawer-day");
      label.insertAdjacentHTML("afterbegin",'<svg aria-hidden="true"><use href="#i-pin"/></svg>');
      box.append(label);
      appendRows(box,pinned,"pins",pinned.length,true);
      results.append(box);
    }
    recentBatches(recent);
  } else {
    const groups = new Map(sections);
    // A final page can contain only unassigned chats, without a sidebar.
    const loose = (folders.get(undefined)||[]).map(r=>"t:"+r.id);
    if (loose.length) {
      const chats = groups.get("chats") || {name:"未归入项目",items:[]};
      groups.set("chats",{...chats,items:[...chats.items,...loose]});
    }
    for (const [key,section] of groups) {
      const contents=node("div","","section-body"), direct=[];
      for (const token of section.items) {
        const id=token.slice(2);
        if (token.startsWith("p:")) {
          const rows=folders.get(id);
          if (rows?.length) contents.append(projectBox(id,rows));
        } else if (matched.has(id)) direct.push(matched.get(id));
      }
      if (direct.length) appendRows(contents,direct,"s:"+key,8,true);
      if (!contents.children.length) continue;
      const button=node("button",section.name,"plain group-head");
      disclosure(button,contents,"s:"+key,!section.collapsed);
      results.append(button,contents);
    }
  }
  $("moreThreads").hidden = !nextList;
  $("listState").textContent = query ? (matched.size ? "全部会话中找到 " + matched.size + " 个会话" :
    "已加载的会话中没有匹配结果。" + (nextList ? "可继续加载更早的会话。" : "试试其他关键词。")) :
    matched.size ? "" : folderFilter ? "文件夹是空的。回到最近，长按会话可移入。" :
    drawerTab==="unfiled" ? "已加载的会话都已归类。" :
    filter === "attention" ? "已加载的会话里没有待处理事项。" : filter!=="all" ? "没有符合筛选条件的会话。" :
    nextList ? "这一页没有桌面会话，可加载更早的会话。" :
    readOnly ? "还没有可打开的会话。在电脑上新建后，点刷新。" : "还没有会话。点右上角的「新建」开始。";
}
$("search").oninput = ()=>{

  searchTop ??= drawerScroll().scrollTop;
  renderList();
  const empty=!$("search").value;
  drawerScroll().scrollTop=empty ? searchTop : 0;
  if (empty) searchTop=null;
};
$("clearSearch").onclick = () => {
  $("search").value = "";
  $("search").oninput();
  $("search").focus();
};
$("search").onkeydown = event => {
  if (event.key !== "Enter" || event.isComposing) return;
  event.preventDefault();
  const target = linkedThread($("search").value.trim().toLocaleLowerCase());
  if (target) return openThread(target);
  const first = [...$("threads").querySelectorAll(".thread")].find(item=>!item.closest("[hidden]"));
  if (first) first.focus();
  else $("search").blur();
};

async function list(append,quiet = false) {
  const warm = sid && !$("drawer").open;
  if (quotaPage || listBusy || !logged || (warm && !(quiet && !append && updates && loaded))) return;
  if (quiet && (offline || document.hidden || paused || renewEntry)) return;
  clearTimeout(listTimer);
  if (renewEntry) return notice("入口登录已过期，请重新验证。", reopen);
  listBusy = true; listFailed = false;
  const current = group, revision = titleRevision, headAtStart = trackedState;
  if (!quiet && !sid) notice();
  $("refreshList").disabled = $("moreThreads").disabled = true;
  if (!append && !quiet) $("listState").textContent = "正在读取会话…";
  else if (append) $("moreThreads").textContent = "正在加载…";
  try {
    const result = await api("/api/threads" + (append ? "?cursor=" + encodeURIComponent(nextList) : ""),
      {sync:!append,tag:quiet && listLoaded ? listTag : null,snapshot:listBase});
    if (current !== group || revision !== titleRevision) return;
    if (!append) {
      lastListRead = Date.now();
      if (!result.same) desktopMode = result.value.desktopMode || "";
    }
    // Some bridges return an unchanged 200 instead of a conditional 304.
    if (result.same || (quiet && listLoaded && !append &&
        JSON.stringify(result.value)===JSON.stringify(listBase))) {
      if (!result.same) listTag=result.tag;
      listQuiet++;
      if ($("listState").dataset.disconnected === "true") {
        delete $("listState").dataset.disconnected;
        renderList();
      }
      return;
    }
    const {value} = result, top = drawerScroll().scrollTop;
    delete $("listState").dataset.disconnected;
    if (!append) {
      if (listLoaded && !sid) notifyChanges(threads,value.threads);
      listQuiet = 0;
      listTag = result.tag;
      listBase = value;
    }
    const extra = quiet && listLoaded && paginated ? [...threads.values()].filter(r=>!firstPage.has(r.id)) : [];
    if (!append) firstPage = new Set(value.threads.map(r=>r.id));
    const incoming=value.threads.map(row=>{
      const old=threads.get(row.id);
      // A send can arrive via the open conversation before the slower list.
      // Never use tool/progress update times in place of a known activity time.
      const sentAt=Math.max(row.sentAt || 0,old?.sentAt || 0);
      const sortAt=Math.max(sentAt,row.replyAt || 0) || old?.sortAt ||
        (row.replyAt===0 && row.createdAt) || row.updatedAt || 0;
      return {...row,sentAt,sortAt};
    });
    trackReplies(incoming);
    if (!append) threads.clear();
    for (const row of incoming) threads.set(row.id,row);
    for (const row of extra) if (!threads.has(row.id)) threads.set(row.id,row);
    setLayout(value.sidebar,append || extra.length > 0);
    if (!quiet || !listLoaded || !paginated) nextList = value.next;
    if (!quiet || !listLoaded) paginated = append;
    listLoaded = true;
    if (sid) {
      // A slower list read can arrive after the open chat has already changed.
      // Preserve that newer state without touching the server's delta base.
      const row = threads.get(sid);
      if (row && trackedState && trackedState !== headAtStart) {
        const sentAt=Math.max(row.sentAt || 0,trackedState.sentAt || 0);
        Object.assign(row,trackedState,{continuous:!!headBase?.continuous,sentAt});
        row.sortAt=Math.max(row.replyAt || 0,sentAt) || row.sortAt;
        if (headBase?.title) row.title=headBase.title;
      }
      $("chatProject").textContent = projects.get(threads.get(sid)?.project) || "";
      $("chatProject").hidden = !$("chatProject").textContent;
    }
    // A cold start immediately prepares the selected chat's drawer. Avoid
    // sorting and constructing a second list before that selection is known.
    if (sid || drawerOpen || !threads.size || $("chat").dataset.screen!=="loading") reorderList(quiet || append ? top : null);
    locateDrawerThread();
  } catch (err) {
    if (current !== group) return;
    if (sid && (!err.pause || (warm && !renewEntry))) {
      $("listState").dataset.disconnected = "true";
      $("listState").textContent = listLoaded ? "暂时无法更新，正在显示上次结果。" : "未能读取列表，请重试。";
      return;
    }
    if (quiet && !err.pause) {
      listQuiet++;
      $("listState").dataset.disconnected = "true";
      $("listState").textContent = "同步暂时中断，正在显示上次结果。";
      return;
    }
    if (sid) { closeDrawer(); pauseFor(err); return; }
    if (err.pause) paused = true;
    listFailed = !listLoaded && !err.pause;
    $("listState").textContent = "";
    notice(err.message, () => !sid && !listLoaded && !location.hash ? openHome() : list(append));
  } finally {
    if (current === group) {
      updateDrawerAlert();
      listBusy = false;
      $("refreshList").disabled = $("moreThreads").disabled = false;
      $("moreThreads").textContent = "加载更早的会话";
      scheduleList($("listState").dataset.disconnected === "true" ? 30000 : undefined);
    }
  }
}
$("refreshList").onclick = () => { paused = false; list(false); };
$("moreThreads").onclick = () => list(true);


$("steerHelp").onclick=()=>toggleTool("steerDialog",$("steerHelp"));
function offerDesktop(trigger) {
  if (readOnly || !sid || trigger.hidden || $("awaken").disabled || !toggleTool("desktopSwitch",trigger)) return;
  Object.assign(draftTool,{group,sid,turn:activeTurn});
}
$("steerOpen").onclick=()=>offerDesktop($("steerHelp"));
$("awaken").onclick=()=>offerDesktop($("awaken"));
$("switchCancel").onclick=()=>closeEditing(true);
$("switchConfirm").onclick = async () => {
  const tool=draftTool;
  if (tool?.panel!==$("desktopSwitch")) return;
  closeEditing(true);
  if (readOnly || !sid || tool.group!==group || tool.sid!==sid || tool.turn!==activeTurn || tool.trigger.hidden ||
      offline || stale || paused || $("awaken").disabled) return notice("会话已变化，请刷新后重试。");
  const current = group;
  $("awaken").disabled = true;
  try {
    await api("/api/threads/" + sid + "/open", {body:{}});
    if (current === group) {
      if ($("sendState").dataset.handoff === "true") sendHint();
      quickSyncUntil = Date.now()+2800;
      notice("已请求电脑打开此会话。"); schedule(0);
    }
  } catch (err) { if (current === group) notice(err.message); }
  finally { if (current === group) $("awaken").disabled = false; }
};

function copyButton(value, label, fallback, button=node("button", label, "copy plain")) {
  button.type = "button";
  let reset;
  button.onclick = async () => {
    const current = group;
    try {
      await navigator.clipboard.writeText(typeof value==="function" ? value() : value);
      clearTimeout(reset);
      button.textContent = "已复制"; button.dataset.done = "true";
      reset = setTimeout(() => { button.textContent = label; button.dataset.done = "false"; }, 1600);
    } catch {
      if (current!==group) return;
      if (fallback && button.isConnected) fallback();
      else notice("浏览器未允许复制，可长按选中文字。");
    }
  };
  return button;
}

// Keep TeX opaque while parsing Markdown. In particular, | in a formula is
// not a table separator and lines inside aligned are not lists or headings.
function markMath(text,formulas) {
  if (!window.katex || !/[\\$]/.test(text) || text.includes("\uE002")) return text;
  const start=/^ {0,3}(`{3,}|~{3,})[^\n]*|`[^`\n]*`|\\\\|\\\$|\\[(\[]|\$\$?|\\begin\{((?:equation|align|gather|alignat)\*?|aligned|alignedat|gathered|[pbBvV]?matrix|cases|split|multline)\}/gm;
  const parts=[];
  let offset=0,match;
  while ((match=start.exec(text))) {
    const [left,fence,env]=match;
    if (fence) {
      const end=new RegExp("^[ \\t]*"+fence+"[ \\t]*\\r?$","gm");
      end.lastIndex=start.lastIndex;
      const closing=end.exec(text);
      if (!closing) break;
      if (left.trim().slice(fence.length).trim().toLowerCase()==="math") {
        const tex=text.slice(start.lastIndex,closing.index).trim();
        if (tex && !tex.includes("\uE000")) {
          parts.push(text.slice(offset,match.index),"\uE002"+formulas.length+"\uE003");
          formulas.push({raw:text.slice(match.index,end.lastIndex),tex,display:true});
          offset=end.lastIndex;
        }
      }
      start.lastIndex=end.lastIndex;
      continue;
    }
    if (left[0]==="`" || left==="\\\\" || left==="\\$") continue;
    const dollar=left==="$";
    if (dollar && /\s/.test(text[start.lastIndex])) continue;
    const right=env ? "\\end{"+env+"}" : left==="\\(" ? "\\)" : left==="\\[" ? "\\]" : left;
    let end=start.lastIndex;
    while (end<text.length && !text.startsWith(right,end) && end-start.lastIndex<=16000) {
      if (text[end]==="\n" && (dollar || text[end+1]==="\n")) break;
      if (left!==right && text.startsWith(left,end)) break;
      end+=text[end]==="\\" ? 2 : 1;
    }
    if (!text.startsWith(right,end) ||
        (dollar && (/\s/.test(text[end-1]) || /[\d$]/.test(text[end+1])))) continue;
    const raw=text.slice(match.index,end+right.length);
    const tex=env ? raw : text.slice(start.lastIndex,end).trim();
    if (!tex || tex.includes("\uE000")) continue;
    parts.push(text.slice(offset,match.index),"\uE002"+formulas.length+"\uE003");
    formulas.push({raw,tex,display:!dollar && left!=="\\("});
    offset=start.lastIndex=end+right.length;
  }
  return parts.length ? parts.join("")+text.slice(offset) : text;
}

function insertMath(root,formulas) {
  if (!formulas.length) return;
  const walk=document.createTreeWalker(root,NodeFilter.SHOW_TEXT), marked=[];
  while (walk.nextNode()) if (walk.currentNode.data.includes("\uE002")) marked.push(walk.currentNode);
  for (const text of marked) {
    const pieces=text.data.split(/\uE002(\d+)\uE003/);
    for (let i=1;i<pieces.length;i+=2) {
      const {tex,raw,display}=formulas[pieces[i]];
      const span=node("span","",display ? "math-block" : "math-inline");
      try {
        window.katex.render(tex,span,{displayMode:display,trust:false,throwOnError:true,
          strict:"ignore",maxSize:12,maxExpand:500});
        if (display) {
          pieces[i-1]=pieces[i-1].replace(/\r?\n[ \t]*$/,"");
          pieces[i+1]=pieces[i+1].replace(/^[ \t]*\r?\n/,"");
        }
        pieces[i]=span;
      } catch {
        // Preserve incomplete or unsupported input without affecting nearby equations.
        pieces[i]=raw;
      }
    }
    text.replaceWith(...pieces);
  }
}

function mathText(element,text) {
  const formulas=[];
  element.textContent=markMath(text,formulas);
  insertMath(element,formulas);
  return element;
}

// Only construct text and known elements. Attachments always use the bridge's checked URL.
function inline(element, text) {
  let offset = 0;
  for (const match of text.matchAll(/`([^`\n]+)`|\*\*([^*\n]+)\*\*/g)) {
    if (match.index > offset) element.append(text.slice(offset, match.index));
    element.append(match[1] ? node("code",match[1]) : node("strong",match[2]));
    offset = match.index + match[0].length;
  }
  if (offset < text.length) element.append(text.slice(offset));
  return element;
}

function draftChoices(prompt,list) {
  if (!prompt?.matches("p,h3,h4") || list.children.length<2 || list.children.length>8) return false;
  // A question is often followed by examples, explanations or more questions.
  // A draft shortcut requires an invitation to choose and plain answer labels.
  const cue=prompt.textContent.trim();
  const asks=/^请(?:从(?:以下|下面)(?:选项|方案)中)?选择(?:其中)?(?:一项|一个|方案|路线)?[：:！!。]?$/.test(cue) ||
    /^(?:你|您)?(?:更想|想)?选哪一?[个种条项边组套款位](?:值|方案|路线|选项|版本|方式|方向|模型)?[?？]$/.test(cue) ||
    /^(?:你|您)?想怎么(?:走|选|继续|安排|处理)[?？]$/.test(cue);
  return asks && [...list.children].every(li=>{
    const text=li.textContent.trim();
    return text && text.length<=120 && !/[?？\uE000]/.test(text) && !li.querySelector("a,button,code");
  });
}

function richText(body, text, interactive = true) {
  const formulas=[];
  const lines = markMath(text,formulas).split(/\r?\n/);
  const cells = line => line.trim().replace(/^\||\|$/g,"").split("|").map(s => s.trim());
  const tableHead = i => lines[i].includes("|") && /^\s*\|?\s*:?-{3,}:?\s*\|[\s:|-]*$/.test(lines[i+1] || "");
  const bullet = /^\s*(?:[-*+] |(\d+)\. )(.+)/;
  const block = /^(?: {0,3}(?:```|~~~)|#{1,6} |[>] )/;
  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    const fence = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      const code = node("div","","code-block"), bar = node("div","","code-bar");
      const start = ++i;
      while (i < lines.length && lines[i].trim() !== fence[1]) i++;
      const value = lines.slice(start,i++).join("\n");
      bar.append(node("span",fence[2].trim() || "代码"), copyButton(value,"复制代码"));
      code.append(bar,node("pre",value)); body.append(code);
    } else if (tableHead(i)) {
      const wrap = node("div","","table-wrap"), table = node("table");
      function addRow(line, tag) {
        const tr = node("tr");
        for (const word of cells(line)) tr.append(inline(node(tag),word));
        table.append(tr);
      }
      addRow(line,"th"); i += 2;
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) addRow(lines[i++],"td");
      wrap.append(table); body.append(wrap);
    } else if (/^#{1,6} /.test(line)) {
      body.append(inline(node(line.startsWith("###") ? "h4" : "h3"),line.replace(/^#+ +/,""))); i++;
    } else if (bullet.test(line)) {
      let match = bullet.exec(line);
      const ordered = !!match[1], list = node(ordered ? "ol" : "ul");
      if (ordered) list.start = Number(match[1]);
      while (match && !!match[1] === ordered) {
        list.append(inline(node("li"),match[2])); match = bullet.exec(lines[++i] || "");
      }
      if (interactive && !readOnly && draftChoices(body.lastElementChild,list)) {
        const hint = node("small","点选填入草稿，确认后再发送","choice-hint");
        body.append(hint);
        for (const li of list.children) {
          const shown = li.textContent.trim();
          const label = formulas.length ? shown.replace(/\uE002(\d+)\uE003/g,(_,i)=>formulas[i].raw) : shown;
          const pick = node("button",shown,"reply-choice");
          pick.type = "button";
          pick.onclick = () => {
            const field = $("text");
            if (readOnly || field.readOnly || !sid || !loaded) return;
            if (!field.value.split("\n").includes(label)) {
              field.value += (field.value && !field.value.endsWith("\n") ? "\n" : "") + label;
              field.dispatchEvent(new Event("input",{bubbles:true}));
            }
            field.focus();
          };
          li.replaceChildren(pick);
        }
      }
      body.append(list);
    } else if (line.startsWith("> ")) {
      body.append(inline(node("blockquote"),line.slice(2))); i++;
    } else {
      const start = i++;
      while (i < lines.length && lines[i].trim() && !block.test(lines[i]) && !bullet.test(lines[i]) && !tableHead(i)) i++;
      body.append(inline(node("p"),lines.slice(start,i).join("\n")));
    }
  }
  insertMath(body,formulas);
}

function closeDocument() {
  if (!documentView) return;
  $("reportRestore").hidden = true;
  $("reportRestore").removeAttribute("title");
  clearLayout(documentView);
  documentView.request?.abort();
  documentView = null;
  if ($("documentViewer").open) $("documentViewer").close();
  $("documentBody").replaceChildren();
  prunePhotos();
  $("documentSheet").replaceChildren();
  $("documentName").textContent = $("documentState").textContent = "";
  $("documentDownload").removeAttribute("href");
  $("documentRetry").onclick = null;
  $("desktopReport").hidden=!$("messages").querySelector(".result-main");
  syncDesktop();
}

function previewTable(rows) {
  const wrap = node("div","","table-wrap"), table = node("table");
  for (const cells of rows) {
    const row = node("tr");
    for (const text of cells) row.append(node("td",text));
    table.append(row);
  }
  wrap.append(table);
  return wrap;
}

function reportRings(overlay) {
  const shape = tag => document.createElementNS("http://www.w3.org/2000/svg",tag);
  const svg = shape("svg");
  svg.setAttribute("viewBox",overlay.box);
  svg.setAttribute("aria-hidden","true");
  for (const [cx,cy,rx,ry,stroke,angle] of overlay.rings) {
    const circle = shape("ellipse");
    for (const [name,value] of Object.entries({cx,cy,rx,ry,stroke,fill:"none","stroke-width":4}))
      circle.setAttribute(name,value);
    if (angle) circle.setAttribute("transform","rotate("+angle+" "+cx+" "+cy+")");
    svg.append(circle);
  }
  for (const [d,stroke] of overlay.lines || []) {
    const path = shape("path");
    for (const [name,value] of Object.entries({d,stroke,fill:"none","stroke-width":4}))
      path.setAttribute(name,value);
    svg.append(path);
  }
  return svg;
}

function reportResource(view,ref) {
  const url = new URL(view.href), parent = url.searchParams.get("resource");
  url.searchParams.set("resource",parent ? parent+"~"+ref.key : ref.key);
  return url.href;
}

async function reportBlob(view,ref,signal) {
  const url = reportResource(view,ref)+(ref.kind==="video" ? "&video=1" : "&image=1");
  const options=ref.kind==="video" ? {expected:"video/mp4",retry:false} : {};
  return (await mediaRead(url,signal,options)).blob;
}

function reportMovie(view,ref,title,poster) {
  const box = node("div","","report-movie"), play = node("button","播放视频 · "+title);
  const signal = view.request.signal;
  box.append(play);
  if (poster) box.prepend(poster);
  play.onclick = async () => {
    play.disabled = true;
    play.textContent = "正在加载视频…";
    try {
      const blob = await reportBlob(view,ref,signal);
      if (signal.aborted || !box.isConnected) return;
      const video = node("video");
      video.controls = video.playsInline = true;
      video.setAttribute("aria-label",title);
      const url = URL.createObjectURL(blob);
      signal.addEventListener("abort",()=>URL.revokeObjectURL(url),{once:true});
      video.onerror = () => {
        URL.revokeObjectURL(url);
        play.textContent = "手机无法播放此视频，请在电脑查看";
        box.replaceChildren(play);
      };
      video.src = url;
      box.replaceChildren(video);
      prunePhotos();
      video.play().catch(()=>{});
    } catch {
      play.disabled = false;
      play.textContent = "视频加载失败，点按重试";
    }
  };
  return box;
}

function reportComparison(view,data,part) {
  const box = node("div","","report-comparison"), select = (name,labels) => {
    const menu = node("select");
    menu.setAttribute("aria-label",name);
    labels.forEach((label,i)=>menu.add(new Option(label,i)));
    menu.onchange = load;
    return menu;
  };
  const size = select("选择规格",part.sizes), angle = select("选择视角",part.views);
  size.selectedIndex = part.active;
  const control = node("div","","compare-options"), stage = node("div","","compare-stage");
  const action = node("button","加载对比图","primary"), slider = node("input"), modes = node("div","","compare-modes");
  const originals = node("div","","compare-modes");
  slider.type = "range"; slider.value = "50";
  slider.setAttribute("aria-label",part.labels[0]+"画面占比");
  function split(value) {
    slider.value = value;
    stage.style.setProperty("--split",slider.value+"%");
    [...modes.children].forEach((btn,i)=>btn.ariaPressed=String(Number(slider.value)===100-i*50));
  }
  function drag(event) {
    const rect = stage.getBoundingClientRect();
    split(100*(event.clientX-rect.left)/rect.width);
  }
  stage.onpointerdown = e => { stage.setPointerCapture(e.pointerId); drag(e); };
  stage.onpointermove = e => { if (stage.hasPointerCapture(e.pointerId)) drag(e); };
  slider.oninput = ()=>split(slider.value);
  for (const [i,text] of [part.labels[0],"左右对照",part.labels[1]].entries()) {
    const btn = node("button",text);
    btn.onclick = ()=>split(100-i*50);
    modes.append(btn);
  }
  let controller, urls = [];
  function clear() {
    controller?.abort();
    controller = null;
    urls.forEach(url=>URL.revokeObjectURL(url));
    urls = [];
    stage.replaceChildren();
    originals.replaceChildren();
    stage.hidden = slider.hidden = modes.hidden = true;
  }
  async function load() {
    clear();
    const request = controller = new AbortController();
    const timeout = setTimeout(()=>request.abort(),30000);
    action.hidden = false;
    action.disabled = true;
    action.textContent = "正在读取两张图…";
    try {
      const pair = part.pairs[size.selectedIndex][angle.selectedIndex];
      const blobs = await Promise.all(pair.map(i=>reportBlob(view,data.resources[i],request.signal)));
      if (request.signal.aborted) throw Error();
      const images = blobs.map((blob,i)=>{
        const image = node("img");
        image.alt = part.labels[i]; image.draggable = false;
        image.src = URL.createObjectURL(blob);
        urls.push(image.src);
        return image;
      });
      await Promise.all(images.map(image=>image.decode()));
      if (request.signal.aborted) throw Error();
      stage.append(images[1],images[0]);
      for (const [i,ref] of pair.entries()) {
        const original = node("button",part.labels[i]+"原图","plain");
        original.onclick = ()=>previewImage({href:reportResource(view,data.resources[ref])},part.labels[i],urls[i]);
        originals.append(original);
      }
      action.hidden = true;
      stage.hidden = slider.hidden = modes.hidden = false;
      split(slider.value);
    } catch {
      if (request!==controller) return;
      clear();
      action.disabled = false;
      action.textContent = "对比图加载失败，点按重试";
    } finally { clearTimeout(timeout); }
  }
  control.append(size,angle);
  box.append(control,action,stage,slider,modes,originals);
  action.onclick = load;
  view.request.signal.addEventListener("abort",clear,{once:true});
  clear();
  if (autoPhotos()) load();
  return box;
}
// Only the parent has credentials. A report can select an indexed asset or
// request a relative media name. The API URL and attachment are parent-owned.
function localMedia(id) {
  return typeof id==="string" && id.length<=2048 && !/^\/|[\\:\x00-\x1f?#]/.test(id) &&
    /\.(?:png|jpe?g|webp|gif|avif|svg|mp4|webm|mp3|ogg|woff2?|[ot]tf)$/i.test(id);
}
function clearLayout(view) {
  const layout=view?.layout;
  if (layout) {
    layout.request.abort();
    layout.port.close();
    for (const url of layout.urls.values()) URL.revokeObjectURL(url);
    view.layout=null;
  }
  $("reportStage").replaceChildren();
  delete $("reportStage").dataset.loading;
  $("reportStage").hidden=$("reportModes").hidden=$("reportPictures").hidden=true;
  $("documentScroll").hidden=false;
  $("reportLayout").ariaBusy="false";
}
function reportMode(original,note="",recover=false) {
  $("documentScroll").hidden=original;
  $("reportStage").hidden=!original;
  if (!original && documentView?.reading) {
    const view=documentView, data=view.reading;
    view.reading=null;
    const body=$("documentBody");
    renderReport(body,data,view);
    $("documentState").textContent=body.childNodes.length ? "" : "本页没有可预览的文字。";
    if (view.top!=null) {
      $("documentScroll").scrollTop=view.top;
      delete view.top;
    }
  }
  $("reportLayout").ariaPressed=String(original);
  $("reportRead").ariaPressed=String(!original);
  const layout=documentView?.layout;
  const pictures=original && layout?.ready && !layout.showImages && !autoPhotos() ?
    layout.assets.filter(r=>r.lazy && r.mime.startsWith("image/")) : [];
  const bytes=pictures.reduce((total,r)=>total+(r.size || 0),0);
  const total=bytes>=1048576 ? "配图约 "+(bytes/1048576).toFixed(1)+" MB" : "省流量";
  $("reportPictures").hidden=!pictures.length;
  $("documentNote").textContent=pictures.length ? total+" · 点图单独加载" : note;
  $("documentTools").hidden=!note && !pictures.length;
  if (layout?.ready) {
    const enabled=original && $("documentViewer").open && !offline && !document.hidden && (layout.showImages || autoPhotos());
    if (recover || enabled!==layout.imagesEnabled) layout.port.postMessage({type:"images",enabled});
    layout.imagesEnabled=enabled;
  }
}
$("reportPictures").onclick=()=>{
  const layout=documentView?.layout;
  if (!layout?.ready) return;
  layout.showImages=true;
  reportMode(true,layout.note);
};

function layoutAssets(view,layout) {
  const {signal}=layout.request;
  const waiting=[], cache=new Map(), recent=new Map(), names=new Set();
  let busy=0, bytes=0;
  async function fetchAsset(id) {
    const dynamic=typeof id==="string", ref=dynamic ? null : layout.assets[id];
    if (signal.aborted) throw Error();
    if (ref?.legacy) return reportBlob(view,ref.legacy,signal);
    const url=new URL(view.href), headers={};
    url.searchParams.set("preview","1");
    if (dynamic) {
      if (!localMedia(id) || !/^[a-f0-9]{16}$/.test(view.display.dynamic) ||
          (!names.has(id) && names.size>=2048)) throw Error();
      names.add(id);
      url.searchParams.set("dynamic",view.display.dynamic);
      headers["X-Report-Path"]=encodeURIComponent(id);
    } else {
      if (!ref || !/^[a-f0-9]{16}\.\d{1,4}$/.test(ref.key)) throw Error();
      url.searchParams.set("asset",ref.key);
    }
    const retry=dynamic ? /\.(png|jpe?g|webp|gif|avif|svg)$/i.test(id) : ref.mime.startsWith("image/");
    const {blob,mime:reported}=await mediaRead(url,signal,{headers,expected:"application/octet-stream",retry});
    const mime=dynamic ? reported : ref.mime;
    if (dynamic && !/^(?:image|audio|video|font)\//.test(mime)) throw Error();
    if (blob.size>32*1024*1024 || (ref && blob.size>ref.size)) throw Error();
    traffic.received+=blob.size;
    if (dynamic) {
      recent.set(id,blob.size);
      bytes+=blob.size;
      // Hold one full 81-frame before/after loop, with bounded memory.
      while (recent.size>256 || bytes>128*1024*1024) {
        const [old,size]=recent.entries().next().value;
        bytes-=size;
        cache.delete(old);
        recent.delete(old);
        if (layout.urls.has(old)) URL.revokeObjectURL(layout.urls.get(old));
        layout.urls.delete(old);
      }
    }
    return blob.slice(0,blob.size,mime);
  }
  function next() {
    while (busy<2 && waiting.length) {
      const {id,resolve}=waiting.shift();
      busy++;
      layout.temporary.delete(id);
      fetchAsset(id).catch(err=>{
        cache.delete(id);
        if (err.temporary && typeof id==="number") layout.temporary.add(id);
        return null;
      }).then(resolve).finally(()=>{busy--;next();});
    }
  }
  return id=>{
    if (recent.has(id)) {
      const size=recent.get(id);
      recent.delete(id);
      recent.set(id,size);
    }
    if (!cache.has(id)) {
      const dynamic=typeof id==="string";
      if (dynamic && waiting.length>=256) return Promise.resolve(null);
      cache.set(id,new Promise(resolve=>{
        // A scrubber can outpace the link. Serve its newest position first.
        if (dynamic) waiting.unshift({id,resolve});
        else waiting.push({id,resolve});
        next();
      }));
    }
    return cache.get(id);
  };
}

async function openLayout(view) {
  if (!view || view!==documentView || $("reportModes").hidden) return;
  view.mode="layout";
  if (view.layout) return reportMode(true,view.layout.note);
  if (!view.display) {
    return documentPage(1);
  }
  const display=view.display, channel=new MessageChannel(), port=channel.port1;
  const layout=view.layout={request:new AbortController(),urls:new Map(),temporary:new Set(),port,assets:display.assets,
    note:display.partial ? "部分本地资源不可用，仍可查看正文。" : view.note};
  const {signal}=layout.request, active=()=>view===documentView && view.layout===layout && !signal.aborted;
  const load=layoutAssets(view,layout);
  const valid=id=>Number.isInteger(id) && id>=0 && id<layout.assets.length;
  const relative=id=>!!display.dynamic && localMedia(id);
  const timeout=setTimeout(()=>layout.request.abort(),30000);
  const frame=node("iframe");
  frame.id="reportFrame";
  frame.title=view.label;
  frame.setAttribute("sandbox","allow-scripts");
  frame.referrerPolicy="no-referrer";
  // Some reports reveal a hidden tab from location.hash before scrolling.
  // Keep the chapter inside the sandbox, separate from the chat's thread ID.
  frame.src="/report-frame.html?v=0.27.2-ui52"+(view.jump ? "#"+encodeURIComponent(view.jump) : "");
  $("reportLayout").ariaBusy="true";
  $("reportStage").dataset.loading="true";
  reportMode(true,layout.note);
  try {
    await new Promise((resolve,reject)=>{
      signal.addEventListener("abort",reject,{once:true});
      frame.onerror=reject;
      frame.onload=()=>{
        frame.onload=null;
        if (active()) frame.contentWindow.postMessage("roamdeck-report","*",[channel.port2]);
      };
      let connected=false;
      port.onmessage=async({data})=>{
        if (!active() || !data) return;
        if (data.type==="connected" && !connected) {
          connected=true;
          const initial=await Promise.all(layout.assets.flatMap((ref,id)=>
            ref.lazy ? [] : [load(id).then(blob=>[id,blob])]));
          if (!active()) return;
          if (initial.some(([,blob])=>!blob)) layout.note="部分资源加载失败，仍可查看正文。";
          port.postMessage({type:"render",display,initial,auto:$("documentViewer").open && autoPhotos(),
            jump:view.jump,visualization:view.visualization});
        } else if (data.type==="ready") resolve();
        else if (data.type==="failed") reject();
        else if (data.type==="asset" && (valid(data.id) || relative(data.id))) {
          const blob=await load(data.id);
          if (active()) port.postMessage({type:"asset",id:data.id,blob,temporary:layout.temporary.has(data.id)});
        } else if (layout.ready && $("documentViewer").open && !$("reportStage").hidden && data.type==="zoom") {
          const {ids,index}=data;
          if (!Array.isArray(ids) || ids.length>1024 || !Number.isInteger(index) || !ids.every(id=>
              (valid(id) && layout.assets[id].mime.startsWith("image/")) ||
              (ids.length===1 && relative(id) && /\.(?:png|jpe?g|webp|gif|avif|svg)$/i.test(id)))) return;
          showPicture(ids.map(id=>({name:view.label,cached:()=>layout.urls.get(id),load:async()=>{
            const blob=await load(id);
            if (!active() || !blob || !blob.type.startsWith("image/")) throw Error();
            if (!layout.urls.has(id)) layout.urls.set(id,URL.createObjectURL(blob));
            return layout.urls.get(id);
          }})),index);
        } else if (layout.ready && $("documentViewer").open && !$("reportStage").hidden && data.type==="document" && Number.isInteger(data.id)) {
          const ref=view.resources[data.id];
          if (ref?.kind==="document") previewDocument({href:reportResource(view,ref)},"关联文档",ref.format,true);
        }
      };
      $("reportStage").replaceChildren(frame);
    });
    if (!active()) return;
    layout.ready=true;
    delete $("reportStage").dataset.loading;
    reportMode(true,layout.note);
  } catch {
    if (view!==documentView || view.layout!==layout) return;
    clearLayout(view);
    $("reportModes").hidden=false;
    reportMode(false,"原排版暂不可用，已切到阅读。");
  } finally {
    clearTimeout(timeout);
    if (active()) $("reportLayout").ariaBusy="false";
  }
}
$("reportLayout").onclick=()=>openLayout(documentView);
$("reportRead").onclick=()=>{
  const view=documentView;
  if (!view || $("reportModes").hidden) return;
  if (view.layout && !view.layout.ready) {
    clearLayout(view);
    $("reportModes").hidden=false;
  }
  view.mode="read";
  reportMode(false,view.note);
};

function renderReport(body,data,view) {
  const anchors = new Map();
  const allowed = new Set("p h1 h2 h3 h4 h5 h6 strong b em i u small mark span ul ol li code pre blockquote figure figcaption table thead tbody tfoot caption tr th td hr br details summary".split(" "));
  const jump = id => {
    const target = anchors.get(id);
    if (!target && id==="top") $("documentScroll").scrollTop = 0;
    if (!target) return;
    for (let p=target.parentElement; p && p!==body; p=p.parentElement) {
      if (p.tagName==="DETAILS") p.open = true;
      if (p.hidden && p.showPanel) p.showPanel();
    }
    target.scrollIntoView({block:"start"});
  };
  function build(part) {
    if (typeof part === "string") return document.createTextNode(part);
    const {tag,children} = part;
    let el;
    const ref = data.resources[part.ref];
    if (data.comparison && ((tag==="a" && part.anchor && !part.jump && !ref) ||
        (tag==="nav" && children.some(n=>n.tag==="label") && !children.some(n=>n.tag==="a"))))
      return document.createTextNode("");
    if (tag==="tabs") {
      el = node("div","","report-tabs");
      const bar = node("div","","report-nav"), panels = children.map(build);
      for (const [i,panel] of panels.entries()) {
        const button = node("button",part.labels[i],"report-jump");
        panel.showPanel = button.onclick = () => {
          panels.forEach((p,j)=>{p.hidden = j!==i; bar.children[j].ariaPressed = String(i===j);});
        };
        bar.append(button);
      }
      el.append(bar,...panels);
      panels[part.active].showPanel();
    } else if (tag==="compare") {
      el = reportComparison(view,data,part);
    } else if (ref?.kind==="video") {
      const label = children.filter(s=>typeof s==="string").join("").trim() || "MP4";
      el = reportMovie(view,ref,label,part.poster==null ? null :
        build({tag:"img",ref:part.poster,alt:"视频封面",children:[]}));
    } else if ((tag==="img" || tag==="a") && ref && !children.some(child=>child.tag==="img")) {
      const label = tag==="img" ? part.alt || "查看图片" : children.map(build).map(n=>n.textContent).join("").trim() || "打开附件";
      el = attachmentLink(reportResource(view,ref),label,{...ref,jump:part.jump},true);
      if (tag==="img") {
        el.classList.add("report-photo");
        if (part.overlay) photos.get(el).overlay = part.overlay;
      } else el.classList.add("report-link");
    } else if (tag==="img") {
      el = node("span",part.alt ? part.alt+" · 需在电脑查看" : "图片需在电脑查看","report-unavailable");
    } else {
      if (tag==="a" && part.jump) {
        el = node("button","","report-jump");
        el.type = "button";
        el.onclick = ()=>jump(part.jump);
      } else {
        el = node(allowed.has(tag) ? tag : tag==="a" ? "span" : "div");
        if (tag==="nav" || tag==="section") el.className = "report-"+tag;
        if (part.colspan) el.colSpan = part.colspan;
        if (part.rowspan) el.rowSpan = part.rowspan;
      }
      for (const child of children) el.append(build(child));
      if (tag==="table") {
        const wrap = node("div","","table-wrap");
        wrap.append(el); el = wrap;
      }
    }
    if (part.anchor) anchors.set(part.anchor,el);
    return el;
  }
  body.classList.add("report");
  for (const part of data.children) body.append(build(part));
  if (view.jump) jump(view.jump);
}

async function documentPage(page, sheet = documentView.sheet) {
  const view = documentView;
  view.request?.abort();
  const request = view.request = new AbortController();
  const timeout = setTimeout(()=>request.abort(),25000);
  const active = () => documentView === view && request === view.request;
  const body = $("documentBody"), status = $("documentState"), sheets = $("documentSheet");
  body.replaceChildren();
  view.reading=null;
  prunePhotos();
  body.className = "message";
  $("documentScroll").scrollTo(0,0);
  $("documentTools").hidden = $("documentPages").hidden = $("documentZoom").hidden = true;
  $("documentRetry").hidden = true;
  $("documentDownload").hidden = true;
  $("documentDownload").removeAttribute("href");
  $("documentZoom").textContent = "放大";
  const html=/^HTML?$/i.test(view.format);
  status.textContent = html ? "正在打开报告…" : "正在读取第 "+page+" 页…";
  try {
    const url = new URL(view.href);
    url.searchParams.set("preview","1");
    url.searchParams.set("page",String(page));
    url.searchParams.set("sheet",String(sheet));
    if (html && view.mode!=="read") url.searchParams.set("layout","1");
    const read=()=>api(url.pathname+url.search,{previewSignal:request.signal});
    let response;
    try { response=await read(); }
    catch (error) {
      // A still-running older bridge can serve a reading or compact view.
      if (!active() || error.status!==400 || !url.searchParams.has("layout")) throw error;
      url.searchParams.delete("layout");
      response=await read();
    }
    const data=response.value;
    if (!active()) return;
    $("documentDownload").hidden=!!view.previous || data.previewOnly===true;
    if (!$("documentDownload").hidden) $("documentDownload").href=view.href;
    if (data.kind === "pdf") {
      const image = await createImageBitmap(data.image);
      try {
        if (!active()) return;
        const canvas = node("canvas");
        canvas.width=image.width;
        canvas.height=image.height;
        canvas.setAttribute("role","img");
        canvas.setAttribute("aria-label","PDF 第 "+page+" 页");
        canvas.getContext("2d").drawImage(image,0,0);
        body.classList.add("pdf");
        body.append(canvas);
        $("documentZoom").hidden = false;
      } finally { image.close(); }
    } else if (data.kind === "html") {
      // Build the reading DOM only when it is shown. A hidden reader must
      // not request pictures or comparison pairs behind the original.
      view.reading=data;
    } else if (data.kind === "markdown") {
      try { richText(body,data.text,false); }
      catch { body.classList.add("plain-text"); body.textContent = data.text; }
    }
    else if (data.kind === "word") {
      for (const block of data.blocks)
        body.append(block.rows ? previewTable(block.rows) :
          block.heading ? node("h3",block.heading) : node("p",block.text));
    } else if (data.kind === "table") {
      if (data.rows.length) body.append(previewTable(data.rows));
    } else {
      body.classList.add("plain-text");
      body.textContent = data.text;
    }
    const note = data.mobileCopy ? "手机预览 · 原件在电脑上" : data.previewOnly && !view.previous ? "仅供预览" :
      data.kind === "word" || data.kind === "slide" ? "正文预览 · 图片和原排版请查看原件" :
      data.sheets ? "显示单元格保存的值，横滑可查看更多列" : "";
    $("documentNote").textContent = note;
    sheets.hidden = !data.sheets;
    if (data.sheets) {
      sheets.replaceChildren(...data.sheets.map((name,i)=>new Option(name,i+1)));
      sheets.value=String(sheet);
    }
    $("documentTools").hidden = !note && !data.sheets;
    view.page = page;
    view.sheet = sheet;
    $("documentPage").textContent = page+" / "+data.pages;
    $("documentPrev").disabled = page <= 1;
    $("documentNext").disabled = page >= data.pages;
    $("documentPages").hidden = data.pages <= 1;
    if (view.top != null && !view.reading) {
      $("documentScroll").scrollTop = view.top;
      delete view.top;
    }
    status.textContent = body.childNodes.length ? "" : "本页没有可预览的文字。";
    if (data.kind==="html") {
      view.resources=data.resources || [];
      view.note=note;
      view.display=data.display;
      if (!view.display && data.layout) {
        view.display={compact:data.layout,prefix:"rd-legacy-",sources:[],
          assets:view.resources.map(ref=>({legacy:ref,mime:ref.kind==="image" ? "image/png" : "",lazy:true}))};
      }
      $("reportModes").hidden=!view.display && view.mode!=="read";
      if (view.display && view.mode!=="read") openLayout(view);
      else reportMode(false,view.mode==="layout" ? "当前桥接服务仅支持阅读，请在电脑上重开漫游终端。" : note);
    }
  } catch (err) {
    if (!active()) return;
    $("documentDownload").hidden=!!view.previous || err.status!==422 || err.previewOnly || html;
    if (!$("documentDownload").hidden) $("documentDownload").href=view.href;
    const reason=html && err.status===404 && err.message.includes("不在可预览范围") ?
      "这份报告不在可预览范围内。可让 Codex 在电脑上准备手机预览，再点重试。" : html && err.status===422 ?
      err.message.replace(/请下载原件查看/g,"请在电脑上查看") : err.message;
    status.textContent = request.signal.aborted ? "预览超时，请检查连接后重试。" :
      [403,404,422].includes(err.status) ? reason :
      err.status === 503 ? "电脑暂时无法读取会话，请稍后重试。" :
      err.status ? "预览请求未完成，请刷新会话后重试。" : "预览中断，请检查网络和电脑连接后重试。";
    $("documentRetry").hidden = false;
    $("documentRetry").onclick = () => documentPage(page,sheet);
  } finally { clearTimeout(timeout); }
}

// Closing just the dialog leaves the sandboxed frame and its live document
// attached. Only a different document, explicit close or navigation tears it down.
function presentDocument(view) {
  const dialog=$("documentViewer"), html=/^HTML?$/i.test(view.format);
  const floating=html && !view.full;
  if (wideChat() && floating) {
    if ($("findDialog").open) closeFind();
    if (editingNote) finishNote();
  }
  if (dialog.open && dialog.hasAttribute("data-floating")!==floating) dialog.close();
  dialog.toggleAttribute("data-floating",floating);
  $("reportMinimize").hidden=$("reportExpand").hidden=!html;
  $("reportExpand").ariaPressed=String(!!view.full);
  $("reportExpand").ariaLabel=$("reportExpand").title=view.full ? "退出全屏" : "全屏查看";
  $("reportRestore").hidden=true;
  if (html) $("desktopReport").hidden=false;
  if (!dialog.open) {
    // Avoid returning focus to the keyboard when the report is minimized.
    if (document.activeElement?.matches("textarea,input,[contenteditable]")) document.activeElement.blur();
    if (floating) dialog.show();
    else dialog.showModal();
  }
  syncDesktop();
  if (view.layout?.ready && !$("reportStage").hidden) reportMode(true,view.layout.note);
}
function minimizeReport() {
  if (!$("documentViewer").open || $("reportMinimize").hidden) return;
  const follow=atBottom() && canFollow();
  $("documentViewer").close();
  const dock=$("reportRestore");
  dock.title=documentView.label;
  dock.hidden=false;
  syncDesktop();
  if (follow) toBottom();
  (wideChat() ? $("desktopReport") : dock).focus({preventScroll:true});
  if (documentView.layout?.ready && !$("reportStage").hidden) reportMode(true,documentView.layout.note);
}
$("reportMinimize").onclick=minimizeReport;
$("reportRestore").onclick=()=>presentDocument(documentView);
$("reportExpand").onclick=()=>{
  documentView.full=!documentView.full;
  presentDocument(documentView);
};
function showDocument(view) {
  clearLayout(documentView);
  documentView?.request?.abort();
  documentView = view;
  $("documentBack").hidden = !view.previous;
  $("documentType").textContent = view.format;
  $("documentName").textContent = view.label;
  $("documentDownload").removeAttribute("href");
  presentDocument(view);
  documentPage(view.page);
}
function previewDocument(link,label,format,nested=false,jump,mode) {
  if (!nested && !mode && !$("reportRestore").hidden && documentView?.href===link.href && documentView.jump===jump)
    return presentDocument(documentView);
  const previous = nested ? documentView : null;
  if (previous) {
    previous.top = $("documentScroll").scrollTop;
    if (!$("documentScroll").hidden) mode="read";
  }
  showDocument({href:link.href,label,format,page:1,sheet:1,previous,jump,mode,visualization:link.dataset?.visualization==="true"});
}
$("documentBack").onclick = () => { if (documentView?.previous) showDocument(documentView.previous); };
$("documentClose").onclick = closeDocument;
$("documentViewer").oncancel = event => {
  event.preventDefault();
  if (documentView?.previous) showDocument(documentView.previous);
  else if (!$("reportMinimize").hidden) minimizeReport();
  else closeDocument();
};
$("documentPrev").onclick = () => documentPage(documentView.page-1);
$("documentNext").onclick = () => documentPage(documentView.page+1);
$("documentSheet").onchange = event => documentPage(1,Number(event.target.value));
$("documentZoom").onclick = () => {
  $("documentZoom").textContent = $("documentBody").classList.toggle("zoom") ? "适应宽度" : "放大";
};

function closePreview() {
  closeReply();
  closeChanges();
  closeUndo();
  stopSpeaking();
  closePlayback();
  closePicture();
  closeDocument();
}
let gallery = null;
const pictureStage = $("pictureStage"), touches = new Map();
let pan, pinch, lastTap;
// Paging moves the track. Zooming and panning stay local to each image.
const pictureTrack = $("pictureTrack");
const picturePitch = ()=>pictureStage.clientWidth+12;
const pictureOffset = x=>"translate3d("+x+"px,0,0)";
const pictureReducedMotion = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)");
let peer, pictureMotion;
function dropPeer() {
  if (!peer) return;
  peer.img.onload=peer.img.onerror=null;
  peer.frame.remove();
  peer=null;
}
function resetTrack() {
  pictureMotion?.cancel();
  pictureMotion=null;
  dropPeer();
  pictureTrack.style.transform="";
  delete pictureTrack.dataset.waiting;
}
function settleTrack(from) {
  pictureMotion?.cancel();
  if (Math.abs(from)<1 || pictureReducedMotion?.matches || !pictureTrack.animate) return resetTrack();
  pictureTrack.style.transform="";
  const duration=180+110*Math.min(1,Math.abs(from)/picturePitch());
  const move=pictureMotion=pictureTrack.animate(
    [{transform:pictureOffset(from)},{transform:pictureOffset(0)}],
    {duration,easing:"cubic-bezier(.28,.38,.32,1)"});
  move.onfinish=()=>{ if (move===pictureMotion) resetTrack(); };
}
function fitPicture(frame,img) {
  frame.style.setProperty("--ratio",img.naturalWidth/img.naturalHeight);
  img.hidden=false;
}
function sidePicture(step) {
  const item=gallery.items[gallery.index+step];
  if (item && peer?.item===item) return peer;
  dropPeer();
  if (!item) return;
  const frame=node("div","","report-frame"), img=node("img");
  frame.setAttribute("aria-hidden","true");
  frame.style.translate=step*picturePitch()+"px";
  img.draggable=false;
  img.alt="";
  img.hidden=true;
  frame.append(img);
  pictureTrack.append(frame);
  peer={frame,img,item};
  // Only reuse local or already requested data while the gesture can be cancelled.
  const preview=()=>{
    if (peer?.img!==img) return;
    const url=item.local || item.url || item.cached?.();
    if (url) {
      img.onload=()=>fitPicture(frame,img);
      img.src=url;
    }
  };
  if (item.request) item.request.then(preview);
  else preview();
  return peer;
}
function switchFrames(step,offset) {
  // Reversing a button or keyboard step should start where the last one is now.
  if ((pictureMotion || pictureTrack.hasAttribute("data-waiting")) && peer?.item===gallery.items[gallery.index+step]) {
    offset=pictureTrack.getBoundingClientRect().left-pictureStage.getBoundingClientRect().left;
  }
  const next=sidePicture(step), frame=$("pictureFrame"), img=$("previewImage");
  if (gallery.scale>1) {
    // Keep a zoomed photo inside its old viewport as it slides away.
    const bounds=frame.getBoundingClientRect(), stage=pictureStage.getBoundingClientRect();
    const inset=px=>Math.max(0,px/gallery.scale)+"px";
    frame.style.clipPath="inset(0 "+inset(bounds.right-stage.right)+" 0 "+inset(stage.left-bounds.left)+")";
  }
  pictureMotion?.cancel();
  pictureMotion=null;
  img.onload=img.onerror=null;
  frame.removeAttribute("id");
  img.removeAttribute("id");
  frame.setAttribute("aria-hidden","true");
  frame.style.translate=-step*picturePitch()+"px";
  peer={frame,img,item:gallery.items[gallery.index]};
  next.frame.id="pictureFrame";
  next.frame.removeAttribute("aria-hidden");
  next.frame.style.translate="";
  next.frame.style.clipPath="";
  next.img.id="previewImage";
  // Rebase both frames at once so the exact pixels under the finger stay put.
  const from=offset+step*picturePitch();
  pictureTrack.style.transform=pictureOffset(from);
  pictureTrack.dataset.waiting="";
  return from;
}
function describeImageError(problem,item) {
  const {code,title,help,status}=problem;
  const label=(status ? "HTTP "+status+" · " : "")+code;
  $("previewState").textContent=title;
  $("imageHelp").textContent=help;
  $("imageCode").textContent=label;
  $("imageIssue").hidden=false;
  $("retryImage").hidden=$("copyImageError").hidden=false;

  // Keep only short record identifiers. Never copy a filename, URL, headers
  // or the text of a conversation, even for a proxy's custom error response.
  const lines=["漫游终端 · 图片诊断",title+" · "+label];
  const location=item.report || item.load ? "报告配图" : item.local ? "本地预览" : "会话图片";
  const trace=[location];
  if (item.link?.href) {
    const url=new URL(item.link.href), params=url.searchParams;
    const thread=url.pathname.split("/")[3];
    for (const [name,id] of [["会话",thread],["轮次",params.get("turn")],["消息",params.get("item")]]) {
      if (id && sessionId.test(id)) trace.push(name+"尾号 "+id.slice(-8));
    }
    const n=params.get("index");
    if (/^\d{1,6}$/.test(n)) trace.push("附件 "+(Number(n)+1));
  }
  if (gallery.items.length>1) trace.push("第 "+(gallery.index+1)+"/"+gallery.items.length+" 张");
  const version=document.querySelector('script[src^="/app.js"]')?.src;
  const build=version && new URL(version).searchParams.get("v");
  lines.push(trace.join(" · "),new Date().toISOString());
  if (build && /^[0-9.]+-ui\d+(?:-\d+)?$/.test(build)) lines.push("网页 "+build);
  $("imageDetails").textContent=lines.join("\n");
}
$("copyImageError").onclick=async()=>{
  const current=gallery, button=$("copyImageError"), details=$("imageDetails");
  try {
    await navigator.clipboard.writeText(details.textContent);
    if (current===gallery) button.textContent="已复制";
  } catch {
    if (current!==gallery) return;
    details.hidden=false;
    button.textContent="长按下方文字复制";
    const range=document.createRange();
    range.selectNodeContents(details);
    const selection=window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    details.scrollIntoView({block:"nearest"});
  }
};
function resetPictureControls() {
  gallery?.controller?.abort();
  if (gallery?.manualUrl) URL.revokeObjectURL(gallery.manualUrl);
  $("imageIssue").hidden=$("imageDetails").hidden=$("copyImageError").hidden=true;
  $("imageCode").textContent=$("imageHelp").textContent=$("imageDetails").textContent="";
  $("copyImageError").textContent="复制诊断";
  touches.clear();
  pan = pinch = lastTap = null;
  $("toggleOverlay").hidden = $("retryImage").hidden = $("openImage").hidden = true;
  $("toggleOverlay").onclick = null;
  $("openImage").removeAttribute?.("href");
  $("previewName").textContent = "";
}
function clearPicture() {
  if (gallery) resetTrack();
  resetPictureControls();
  gallery = null;
  const img = $("previewImage");
  img.onload = img.onerror = null;
  img.removeAttribute?.("src");
  img.alt = "";
  img.hidden = true;
  $("pictureFrame").querySelector?.("svg")?.remove();
  $("pictureFrame").removeAttribute?.("style");
}
function closePicture() {
  clearPicture();
  if ($("viewer").open) $("viewer").close();
}

function pictureItems(parent) {
  // Work screenshots can arrive in separate messages. Follow chat order,
  // but keep reports separate and skip their hidden slides.
  return [...parent.querySelectorAll("a.file")].map(a=>photos.get(a))
    .filter(photo=>photo && (!photo.report || photo.link.getClientRects().length));
}
function previewImage(link,name,local) {
  const parent = link.closest?.("#messages,.report");
  const items = parent ? pictureItems(parent) : [];
  const index = items.findIndex(item=>item.link === link);
  if (index < 0) showPicture([{link,name,local}],0);
  else showPicture(items,index);
}
function picturePosition(items,index) {
  const count = items.length;
  const changed = gallery.index !== index || gallery.items.length !== count;
  gallery.items = items;
  gallery.index = index;
  if (!changed) return;
  $("pictureCount").textContent = count > 1 ? (index+1)+" / "+count : "";
  $("prevImage").hidden = $("nextImage").hidden = count < 2;
  $("prevImage").disabled = !index;
  $("nextImage").disabled = index === count-1;
}
function refreshChatPictures(box) {
  if (!gallery) return;
  const photo = photos.get(gallery.items[gallery.index].link);
  if (!photo || photo.report) return;
  // A streaming update can rebuild a card. Its attachment URL stays stable.
  const items = pictureItems(box);
  const index = items.findIndex(item=>item.link.href === photo.link.href);
  if (index < 0) return closePicture();
  if (photo.request && photo !== items[index] && $("previewImage").hidden) return showPicture(items,index);
  picturePosition(items,index);
}
async function showPicture(items,index,step=0,offset=0) {
  if (!items[index]) return;
  let from=0;
  if (step && !pictureReducedMotion?.matches) {
    from=switchFrames(step,offset);
    resetPictureControls();
  } else clearPicture();
  const current = gallery = {x:0,y:0,scale:1};
  picturePosition(items,index);
  const {link,name,local,load} = items[index], photo = photos.get(link);
  const img = $("previewImage");
  $("previewName").textContent = img.alt = name;
  $("previewState").textContent = "正在读取图片…";
  $("zoomImage").hidden = true;
  const arrive=()=>{
    img.onload=img.onerror=null;
    if (pictureTrack.hasAttribute("data-waiting")) {
      delete pictureTrack.dataset.waiting;
      settleTrack(from);
    }
  };
  img.onload = () => {
    if (gallery !== current) return;
    arrive();
    fitPicture($("pictureFrame"),img);
    $("pictureFrame").querySelector("svg")?.remove();
    $("zoomImage").hidden = false;
    zoomPicture(1);
    if (photo?.overlay) {
      const overlay = reportRings(photo.overlay), toggle = $("toggleOverlay");
      $("pictureFrame").append(overlay);
      toggle.hidden = false;
      toggle.textContent = "隐藏标注";
      toggle.onclick = () => {
        toggle.textContent = overlay.toggleAttribute("hidden") ? "显示标注" : "隐藏标注";
      };
    }
    $("openImage").hidden = !link;
    $("previewState").textContent = "";
    if (photo && !photo.url && photo.problem) {
      photo.failed=photo.problem=null;
      delete link.dataset.failed;
      photo.info.textContent="点按查看";
    }
  };
  const fail=problem=>{
    if (gallery!==current) return;
    arrive();
    img.hidden=true;
    if (photo && !photo.url && !photo.request) photoFailed(photo,problem);
    describeImageError(problem,items[index]);
  };
  img.onerror=()=>fail(imageProblem({fileCode:"decode",status:local ? 0 : 200}));
  if (link) $("openImage").href = photo?.report || link.dataset?.previewOnly || local || load ? link.href+"&image=1" : link.href;
  if (!$("viewer").open) {
    $("viewer").showModal();
    $("closeViewer").focus({preventScroll:true});
  }
  if (img.hasAttribute("src")) {
    if (img.complete) img.naturalWidth ? img.onload() : img.onerror();
    return;
  }
  if (load) {
    try {
      const url = await load();
      if (gallery === current) img.src = url;
    } catch (err) { fail(imageProblem(err)); }
    return;
  }
  if (photo && !photo.url && !photo.request && autoPhotos()) loadPhoto(photo,true);
  if (photo?.request) {
    await photo.request;
    if (gallery!==current) return;
    if (!photo.url) return fail(photo.problem || imageProblem({fileCode:"network",temporary:true}));
  }
  if (local || photo?.url) {
    img.src=local || photo.url;
    return;
  }
  // On tap-only networks the browser's <img> error event hides the status.
  // Fetch just the selected picture and release it when the viewer moves on.
  current.controller=new AbortController();
  try {
    const {blob}=await mediaRead(link.href+"&image=1",current.controller.signal,{retry:false});
    if (gallery===current) img.src=current.manualUrl=URL.createObjectURL(blob);
  } catch (err) { fail(imageProblem(err)); }
}
function zoomPicture(scale,x=0,y=0) {
  if (!gallery || $("previewImage").hidden) return;
  if (scale>1 && pictureMotion) resetTrack();
  const frame = $("pictureFrame");
  scale = Math.min(5,Math.max(1,scale));
  const limit = (value,size,space)=>{
    const max = Math.max(0,(size*scale-space)/2);
    return Math.min(max,Math.max(-max,value));
  };
  gallery.scale = scale;
  gallery.x = limit(x,frame.offsetWidth,pictureStage.clientWidth);
  gallery.y = limit(y,frame.offsetHeight,pictureStage.clientHeight);
  frame.style.transform = "translate("+gallery.x+"px,"+gallery.y+"px) scale("+scale+")";
  $("zoomImage").ariaPressed = String(scale > 1);
  $("zoomImage").ariaLabel = scale > 1 ? "还原图片" : "放大图片";
}
function changePicture(step,offset=0) {
  if (gallery) showPicture(gallery.items,gallery.index+step,step,offset);
}
$("closeViewer").onclick = closePicture;
$("viewer").oncancel = closePicture;
$("retryImage").onclick = ()=>changePicture(0);
$("prevImage").onclick = ()=>changePicture(-1);
$("nextImage").onclick = ()=>changePicture(1);
$("zoomImage").onclick = ()=>zoomPicture(gallery.scale > 1 ? 1 : 2.5);
// Some touch browsers suppress the synthetic click immediately after a swipe.
for (const button of [$("zoomImage"),$("prevImage"),$("nextImage"),$("closeViewer")]) {
  button.ontouchend = event=>{
    if (event.touches.length || !event.cancelable) return;
    event.preventDefault();
    const point = event.changedTouches[0];
    if (button.contains(document.elementFromPoint(point.clientX,point.clientY))) button.click();
  };
}
// At either end the focused arrow becomes disabled and key events go to body.
document.addEventListener("keydown",event=>{
  if (!gallery || !$("viewer").open || event.defaultPrevented || event.isComposing) return;
  if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
    event.preventDefault();
    changePicture(event.key === "ArrowRight" ? 1 : -1);
  }
});
function pinchPosition() {
  const [a,b] = touches.values(), rect = pictureStage.getBoundingClientRect();
  return {distance:Math.max(1,Math.hypot(a.clientX-b.clientX,a.clientY-b.clientY)),
    x:(a.clientX+b.clientX-rect.left-rect.right)/2, y:(a.clientY+b.clientY-rect.top-rect.bottom)/2};
}
pictureStage.onpointerdown = event=>{
  if (!gallery || event.target.closest("button,#imageDetails") || event.button !== 0) return;
  pictureStage.setPointerCapture(event.pointerId);
  touches.set(event.pointerId,event);
  if (touches.size === 1) {
    pan = {x:event.clientX,y:event.clientY,left:gallery.x,top:gallery.y,offset:0};
  } else if (touches.size === 2) {
    resetTrack();
    pan = lastTap = null;
    pinch = {...pinchPosition(),scale:gallery.scale,left:gallery.x,top:gallery.y};
  }
};
pictureStage.onpointermove = event=>{
  if (!gallery || !touches.has(event.pointerId)) return;
  touches.set(event.pointerId,event);
  if (pinch && touches.size === 2) {
    const current = pinchPosition(), factor = Math.min(5/pinch.scale,current.distance/pinch.distance);
    zoomPicture(pinch.scale*factor,current.x+(pinch.left-pinch.x)*factor,current.y+(pinch.top-pinch.y)*factor);
  } else if (pan && gallery.scale > 1) {
    zoomPicture(gallery.scale,pan.left+event.clientX-pan.x,pan.top+event.clientY-pan.y);
  } else if (pan && gallery.items.length>1 && !pictureReducedMotion?.matches) {
    const dx=event.clientX-pan.x;
    if (!pan.dragging) {
      if (Math.abs(dx)<Math.max(6,Math.abs(event.clientY-pan.y)*1.2)) return;
      if (pictureMotion) {
        pan.offset=pictureTrack.getBoundingClientRect().left-pictureStage.getBoundingClientRect().left;
        pictureMotion.cancel();
        pictureMotion=null;
      }
      if (pictureTrack.hasAttribute("data-waiting")) resetTrack();
      pan.dragging=true;
      pan.pitch=picturePitch();
      lastTap=null;
    }
    const pitch=pan.pitch;
    const x=dx+pan.offset*Math.max(0,1-Math.abs(dx)/pitch);
    // Pull against the end of the gallery with diminishing resistance.
    pan.travel=sidePicture(x<0 ? 1 : -1) ? Math.max(-pitch,Math.min(pitch,x)) : x/(3+Math.abs(x)/60);
    pictureTrack.style.transform=pictureOffset(pan.travel);
  }
};
pictureStage.onpointerup = pictureStage.onpointercancel = event=>{
  if (!gallery || !touches.delete(event.pointerId)) return;
  const start = pan;
  pan = pinch = null;
  if (!start || touches.size) return;
  const dx = event.clientX-start.x, dy = event.clientY-start.y;
  const step=dx<0 ? 1 : -1;
  if (event.type!=="pointercancel" && gallery.scale===1 && Math.abs(dx)>Math.max(48,Math.abs(dy)*1.5)
      && gallery.items[gallery.index+step]) {
    changePicture(step,start.travel || 0);
  } else if (start.dragging) {
    settleTrack(start.travel);
  } else if (event.type!=="pointercancel" && Math.hypot(dx,dy) < 12) {
    if (lastTap && event.timeStamp-lastTap.timeStamp < 320 &&
        Math.hypot(lastTap.clientX-event.clientX,lastTap.clientY-event.clientY) < 32) {
      const rect = pictureStage.getBoundingClientRect();
      zoomPicture(gallery.scale > 1 ? 1 : 2.5,1.5*((rect.left+rect.right)/2-event.clientX),1.5*((rect.top+rect.bottom)/2-event.clientY));
      lastTap = null;
    } else lastTap = event;
  }
};

function messageText(msg) {
  if (!msg.annotations?.length) return msg.text;
  const parts = msg.annotations.map(({quote,comment}) =>
    [quote && "> "+quote.replaceAll("\n","\n> "),comment].filter(Boolean).join("\n"));
  return [...parts,msg.text].filter(Boolean).join("\n\n");
}

async function downloadFile(link) {
  if (link.ariaBusy === "true") return;
  link.ariaBusy = "true";
  const current = group, info = link.lastElementChild;
  info.textContent = "正在检查…";
  try {
    const {value} = await api(link.href+"&check=1");
    if (current !== group || !link.isConnected || value.available !== true) return;
    // Stream the original through the browser download manager, not a new tab.
    const download = node("a");
    download.href = link.href;
    download.download = "";
    download.click();
    info.textContent = "下载";
    notice();
  } catch (err) {
    if (current !== group || !link.isConnected) return;
    info.textContent = err.fileCode==="missing_file" ? "找不到原文件" :
      Object.hasOwn(imageProblems,err.fileCode) ? imageProblems[err.fileCode][0] :
      err.status === 404 ? "找不到附件" : "重试";
    notice(err.message,err.status === 404 ? null : ()=>downloadFile(link));
  } finally { link.ariaBusy = "false"; }
}

let playback;
function closePlayback() {
  if (!playback) return;
  const {link,box,player}=playback;
  playback=null;
  player.onerror=null;
  player.pause();
  player.removeAttribute("src");
  player.load();
  box.remove();
  link.hidden=false;
  link.ariaExpanded="false";
  $("chat").removeAttribute("data-media-overlap");
}

function placePlayback() {
  const rect=playback.box.getBoundingClientRect();
  const bottom=$("history").getBoundingClientRect().bottom;
  // Four 44px navigation buttons above the 64px jump bar.
  $("chat").toggleAttribute("data-media-overlap",rect.top<bottom && rect.bottom>bottom-(4*44+64));
}

function togglePlayback(link,label,kind,original) {
  const previous=playback?.link;
  closePlayback();
  if (link===previous) return;
  stopSpeaking();
  const box=node("div","","media-player"), bar=node("div","","media-bar");
  const player=node(kind), status=node("div","","media-status");
  const save=node("a");
  save.href=original;
  save.append(node("span","下载"));
  save.ariaLabel="下载原件";
  save.onclick=event=>{event.preventDefault(); downloadFile(save);};
  bar.append(node("strong",label),link.dataset.previewOnly ? node("small","手机预览") : save,
    replyButton("关闭播放器",closePlayback,"close"));
  player.controls=true;
  player.playsInline=true;
  player.onplay=stopSpeaking;
  player.onloadedmetadata=()=>{if (playback?.player===player) placePlayback();};
  player.setAttribute("controlslist","nodownload");
  player.ariaLabel=label;
  status.setAttribute("role","status");
  player.onerror=()=>{
    status.textContent=player.error?.code===2 ? "连接中断，点按重试。" : "当前浏览器无法播放此文件。";
    status.append(replyButton("重试",play));
  };
  function play() {
    status.replaceChildren();
    player.src=link.href;
    player.play().catch(err=>{
      if (err.name==="NotAllowedError") status.textContent="点播放器里的播放键开始。";
    });
  }
  box.append(bar,player,status);
  (link.closest("p,.table-wrap") || link).after(box);
  link.hidden=link.classList.contains("attachment");
  link.ariaExpanded="true";
  playback={link,box,player};
  play();
  box.scrollIntoView({block:"nearest"});
  placePlayback();
}

function fileBadge(label,hint) {
  const ext = (hint?.format || label.split(".").pop()).toLowerCase();
  const kind = hint?.kind === "link" ? "link" : hint?.kind === "image" ? "photo" :
    hint?.kind==="audio" || hint?.kind==="video" ? "play" :
    /^(csv|xlsx?)$/.test(ext) ? "grid" : /^html?$/.test(ext) ? "page" :
    /^(zip|rar|7z|tar|gz)$/.test(ext) ? "zip" : "doc";
  const badge = node("span","","file-icon "+(ext === "pdf" ? "pdf" : kind));
  badge.innerHTML = '<svg aria-hidden="true"><use href="#i-'+kind+'"/></svg>';
  return badge;
}

function replyLink(label,href) {
  const link=node("a",label,"reply-link");
  link.href=href;
  if (!href.startsWith("#")) {
    link.target="_blank";
    link.rel="noopener noreferrer";
    link.referrerPolicy="no-referrer";
  }
  return link;
}

function linkReplyText(body) {
  // Only scan prose. Keep code examples, formulae and existing links intact.
  const walk=document.createTreeWalker(body,NodeFilter.SHOW_TEXT), nodes=[];
  while (walk.nextNode()) {
    const text=walk.currentNode;
    if (text.data.includes("://") && !text.parentElement.closest("a,button,pre,code,.math-block,.math-inline,.computer-link"))
      nodes.push(text);
  }
  const links=/(?<![\w@.\/:+-])(?:codex:\/\/threads\/([\da-f-]{36})\/?(?![\w/?#-])|https?:\/\/[^\s<>"'`\\，。；、！？：‘’“”《》【】（）\u0000-\u001f]+)/gi;
  for (const text of nodes) {
    const parts=[], source=text.data;
    let start=0;
    for (const hit of source.matchAll(links)) {
      let label=hit[0], href;
      if (hit[1]) {
        const id=hit[1].toLowerCase();
        if (!sessionId.test(id)) continue;
        href="#"+id;
      } else {
        label=label.replace(/[.,;:!?*]+$/,"");
        // Keep parentheses in URLs such as /wiki/Name_(topic).
        for (const [open,close] of ["()","[]","{}"]) {
          let extra=label.split(close).length-label.split(open).length;
          while (extra>0 && label.endsWith(close)) {
            label=label.slice(0,-1);
            extra--;
          }
        }
        let url;
        try { url=new URL(label); } catch { continue; }
        if (url.username || url.password || /^(?:localhost|127(?:\.\d+){3}|\[::1\]|0\.0\.0\.0)\.?$/i.test(url.hostname)) continue;
        href=url.href;
      }
      parts.push(source.slice(start,hit.index),replyLink(label,href));
      start=hit.index+label.length;
    }
    if (parts.length) text.replaceWith(...parts,source.slice(start));
  }
}

function attachmentLink(href,label,hint,report = false, hasReport = false) {
  if (hint?.kind==="computer" || (hint?.kind==="link" && /^(?:127(?:\.\d+){1,3}|localhost|\[::1\]|0\.0\.0\.0)(?::\d+)?$/i.test(hint.host)))
    return node("span",hasReport ? "电脑临时链接 · 请打开 HTML 报告" : "此链接仅在电脑上可用，请让 Codex 附上 HTML 文件。","computer-link");
  if (readOnly || hint?.kind === "unavailable")
    return node("span",label + (readOnly ? "" : " · 请在电脑查看"),"file");
  if (hint?.kind==="thread" && sessionId.test(hint.id)) return replyLink(label,"#"+hint.id);
  const link = node("a","","file");
  link.title = label;
  if (hint?.previewOnly) link.dataset.previewOnly="true";
  if (hint?.visualization) link.dataset.visualization="true";
  if (!report) {
    link.dataset.kind = hint?.kind || "file";
    link.append(fileBadge(label,hint));
  }
  link.append(node("span",label,"file-name"));
  const playable = hint?.kind==="audio" || hint?.kind==="video";
  const showFormat = playable && !label.toUpperCase().includes(hint.format);
  const info = hint?.kind === "link" ? hint.host + " ↗" : hint?.kind === "document" ?
    hint.format+" 预览" : playable ? (showFormat ? hint.format : "播放") : hint?.kind === "image" ? "点按查看" : "下载";
  link.append(node("small",info));
  link.href = href;
  link.rel = "noopener noreferrer";
  if (hint?.kind === "link") link.target = "_blank";
  else if (playable) {
    link.classList.add("play-link");
    link.ariaLabel="播放 "+label+(showFormat ? " "+hint.format : "");
    link.href += "&play=1";
    link.ariaExpanded="false";
    link.onclick=event=>{
      event.preventDefault();
      togglePlayback(link,label,hint.kind,href);
    };
  } else if (hint?.kind === "image") {
    photos.set(link,{link,name:label,info:link.lastElementChild,report});
    (report ? reportObserver : photoObserver)?.observe(link);
    link.onclick = event => {
      if (!$("viewer").showModal) return;
      event.preventDefault();
      previewImage(link,label);
    };
  } else if (hint?.kind === "document") {
    link.onclick = event => {
      if (!$("documentViewer").showModal) return;
      event.preventDefault();
      previewDocument(link,label,hint.format,report,hint.jump);
    };
  } else {
    link.onclick = event => { event.preventDefault(); downloadFile(link); };
  }
  return link;
}

// Use exact ranges supplied by the bridge. A repeated label or a code example
// must never inherit a different file's action. Offsets count Unicode characters.
function markFiles(msg,chapters) {
  if (readOnly || !msg.fileSpans?.length || messageText(msg).includes("\uE000")) return msg.text;
  const text = Array.from(msg.text), parts = [];
  let cursor = 0, previous = -1;
  for (const [start,end,index] of msg.fileSpans) {
    if (start<cursor || start>=end || end>text.length || !msg.files[index]) {
      chapters?.clear();
      return msg.text;
    }
    const gap = text.slice(cursor,start).join(""), marker = "\uE000"+index+"\uE001";
    // Collapse only adjacent preview · original pairs. Preserve emphasis
    // around the title, and use the local document's attachment index.
    if (chapters && previous>=0 && msg.fileHints?.[index]?.previewIndex===previous &&
        /^(\*\*)?[ \t　]*[·\u2022][ \t　]*$/.test(gap)) {
      parts[parts.length-1] = marker + (gap.startsWith("**") ? "**" : "");
      chapters.set(index,previous);
    } else parts.push(gap,marker);
    previous=index;
    cursor=end;
  }
  return parts.join("")+text.slice(cursor).join("");
}

function appendAttachments(parent,files) {
  let grid = parent.lastElementChild?.matches?.(".media-grid") ? parent.lastElementChild : null;
  for (const file of files) {
    if (file.href) file.className += " attachment";
    if (file.dataset.kind === "image") {
      if (!grid) {
        grid = node("div","","media-grid");
        parent.append(grid);
      }
      grid.append(file);
    } else {
      grid = null;
      parent.append(file);
    }
  }
}

function insertFiles(body,files) {
  const walk = document.createTreeWalker(body,NodeFilter.SHOW_TEXT);
  const marked = [];
  while (walk.nextNode()) if (walk.currentNode.data.includes("\uE000")) marked.push(walk.currentNode);
  for (const text of marked) {
    const pieces = text.data.split(/\uE000(\d+)\uE001/);
    text.replaceWith(...pieces.map((value,i)=>{
      if (i%2===0) return value;
      const link = files[Number(value)];
      if (link.href) link.classList.add("inline-ref");
      return link;
    }));
  }
  // Keep references within sentences, lists and emphasis exactly where they were.
  for (const p of body.querySelectorAll("p:has(> .inline-ref)")) {
    const children = [...p.childNodes];
    if (!children.every(n=>n.matches?.("a.inline-ref:not(.chapter-link,.reply-link,[data-kind=link]),br") || n.nodeType === 3 && !n.textContent.trim())) continue;
    const attachments = children.filter(n=>n.matches?.("a.inline-ref"));
    const previous = p.previousElementSibling;
    const row = previous?.matches(".attachments") ? previous : node("div","","attachments");
    for (const file of attachments) file.classList.remove("inline-ref");
    appendAttachments(row,attachments);
    if (row===previous) p.remove(); else p.replaceWith(row);
  }
}

function replyButton(label,action,icon) {
  const button = node("button",icon ? "" : label,icon ? "plain circle" : "");
  button.type = "button";
  if (icon) {
    button.title = button.ariaLabel = label;
    button.innerHTML = '<svg aria-hidden="true"><use href="#i-'+icon+'"/></svg>';
  }
  button.onclick = action;
  return button;
}

function closeReply() {
  hideActions("replySheet",true);
  clearAfterClose("replySheet",()=>{
    $("replyOptions").replaceChildren();
    $("replyHint").textContent = $("replyTitle").textContent = "";
  });
}
function replySheet(title,options,hint="",trigger) {
  $("replyTitle").textContent = title;
  $("replyClose").ariaLabel = drawerOpen ? "关闭菜单" : "关闭回复操作";
  $("replyOptions").replaceChildren(...options);
  $("replyHint").textContent = hint;
  showActions("replySheet",trigger);
}
$("replyClose").onclick = closeReply;
function appendDraft(value) {
  const field = $("text");
  if (!sid || !loaded || readOnly || field.readOnly) {
    $("replyHint").textContent = "输入框暂时不可用，请稍后重试。";
    return;
  }
  const combined = (field.value ? field.value+"\n\n" : "")+value;
  if ([...combined].length>messageLimit) {
    $("replyHint").textContent = "超出了消息长度，请缩短选中文字。";
    return;
  }
  closeReply();
  field.value = combined;
  field.dispatchEvent(new Event("input",{bubbles:true}));
  field.focus({preventScroll:true});
  field.setSelectionRange(field.value.length,field.value.length);
}
const quoted = value=>value.split("\n").map(line=>"> "+line).join("\n")+"\n\n";
// Keep excerpts and comments in this tab, scoped like the rest of each draft.
const noteDrafts=new Map();
// Keep the unsubmitted draft separate from the signed original turn.
copyButton(()=>$("text").value,"复制编辑后的文本",()=>{
  $("text").focus();
  $("text").select();
  sendHint("已选中编辑后的文字，可长按复制。");
},$("copyRevision"));
function editSent(body) {
  if (!body?.isConnected || !sid || !loaded || readOnly) return;
  const key=body.parentElement.dataset.messageKey;
  const item=cards.get(key), field=$("text");
  if (item?.msg.role!=="user" || !item.msg.editToken || !headBase?.turns[0]) return;
  closeReply();
  if (field.readOnly || sending.has(sid) || pendingId(sid)) return sendHint("请先核对上一条消息的发送结果。",true);
  const saved=revisions.get(sid);
  if (saved) {
    if (saved.key!==key) sendHint("请先发送或取消正在编辑的消息。",true);
    field.focus({preventScroll:true});
    return;
  }
  closeEditing();
  revisions.set(sid,{key,text:field.value,start:field.selectionStart,end:field.selectionEnd,pasted:field.pasted,
    turn:item.turnId,item:item.msg.id,token:item.msg.editToken,latest:headBase.turns[0].id,
    files:pickedFiles.get(sid),skills:pickedSkills.get(sid),liveAfter,
    notes:noteDrafts.get(sid),selection:selections.get(sid),hasAttachments:!!item.msg.files.length});
  pickedFiles.delete(sid); pickedSkills.delete(sid); noteDrafts.delete(sid); selections.delete(sid);
  liveAfter="";
  if (item.msg.annotations?.length) {
    noteDrafts.set(sid,item.msg.annotations.map(row=>({...noteRow(),text:row.quote,annotation:row.comment})));
  }
  field.value=item.msg.text;
  field.pasted=null;
  resetNoteView();
  saveDraft();
  sendHint();
  modelLabel(); updateComposer(); fitText();
  field.focus({preventScroll:true});
  field.setSelectionRange(field.value.length,field.value.length);
}
function finishDraft(thread) {
  const saved=revisions.get(thread);
  revisions.delete(thread);
  for (const [store,value] of [[drafts,saved?.text],[pickedFiles,saved?.files],[pickedSkills,saved?.skills],
      [noteDrafts,saved?.notes],[selections,saved?.selection]]) {
    if (value) store.set(thread,value);
    else store.delete(thread);
  }
  if (thread===sid) {
    const field=$("text");
    field.value=saved?.text || "";
    field.pasted=saved?.pasted || null;
    if (saved) field.setSelectionRange(saved.start,saved.end);
    resetNoteView();
  }
}
$("cancelRevision").onclick=()=>{
  if (!revisions.has(sid) || readOnly || sending.has(sid) || pendingId(sid)) return;
  closeEditing();
  liveAfter=revisions.get(sid).liveAfter===liveAvailable ? liveAvailable : "";
  finishDraft(sid);
  sendHint();
  modelLabel(); updateComposer(); fitText();
};
$("reviewRevision").onclick=()=>$("revisionDialog").close();
$("confirmRevision").onclick=()=>{
  const dialog=$("revisionDialog"), saved=revisions.get(sid);
  dialog.close();
  if (!saved || saved!==dialog.edit || $("send").disabled) return;
  saved.confirmed=dialog.latest;
  try { $("compose").requestSubmit($("send")); }
  finally { delete saved.confirmed; }
};
$("revisionDialog").onclose=()=>{ $("revisionDialog").edit=null; };
let editingNote=null, notePick=null, removedNote=null, nativeQuote=null;
const noteReady=row=>!!(row?.text && row.annotation.trim());
const unfinishedNotes=key=>noteDrafts.get(key)?.some(row=>!noteReady(row));
const mayAnnotate=()=>sid && loaded && !readOnly && !$("text").readOnly;
const noteBody=row=>cards.get(row?.key)?.card.querySelector(".message");
const noteRow=body=>({key:body?.parentElement.dataset.messageKey,mode:"sentence",marks:[],text:"",annotation:""});
function chatText() {
  const body=$("text").value.trim(), rows=noteDrafts.get(sid);
  if (!rows) return body;
  // The bridge prepends skill names and a space. Keep the desktop header
  // on a line of its own, even when the same message also binds a skill.
  const label=hasSkills(sid) ? "· "+rows.length+" 条注释\n" : "";
  const data=JSON.stringify(rows,["text","annotation"]).replace(/</g,"\\u003c").replace(/>/g,"\\u003e");
  return label+"# Response annotations:\n以下是用户对先前回复的注释。text 是引用的原文，annotation 是用户的意见。\n"+
    "<response-annotations>\n"+data+"\n</response-annotations>\n\n## My request:"+(body ? "\n"+body : "");
}
// The editable row itself joins the draft as soon as a quote or comment exists.
// Only text and annotation cross the bridge. A browser selection alone never joins it.
function keepNote(row) {
  const rows=noteDrafts.get(sid) || [];
  if (row.text || row.annotation.trim()) {
    if (!rows.includes(row)) noteDrafts.set(sid,[...rows,row]);
  } else if (rows.includes(row)) dropNote(row);
}
function dropNote(row) {
  const rows=noteDrafts.get(sid).filter(item=>item!==row);
  if (rows.length) noteDrafts.set(sid,rows); else noteDrafts.delete(sid);
}
function showNotes(locked) {
  const rows=noteDrafts.get(sid), picks=$("notePicks"), row=editingNote;
  const editor=$("noteEditor"), field=$("noteText"), source=$("noteSource");
  const picked=!!row?.text, written=!!row?.annotation.trim(), ready=noteReady(row);
  editor.hidden=!row;
  syncDesktop();
  $("noteCard").hidden=!(picked || written);
  $("notePrompt").hidden=picked || !row;
  $("noteAll").hidden=!row?.key || !noteBody(row);
  $("noteGuide").textContent=row?.mode==="exact" ? "选中原文，再点「注释所选」" : "点原文，可多选，再点取消";
  $("noteHide").textContent=written ? "收起" : "取消";
  $("noteRemove").textContent=written ? "移除" : "清除";
  $("noteDone").hidden=!ready;
  const units=row?.mode==="paragraph" ? " 段" : " 句";
  const count=picked && row.marks.length && notePick?.count ? notePick.count+units :
    picked ? [...row.text].length+" 字" : "";
  const status=ready ? count+" · 待发" : written ? "补选原文" : count;
  if ($("noteTip").textContent!==status) $("noteTip").textContent=status;
  $("noteTip").dataset.ready=String(ready);
  for (const btn of $("noteModes").children) {
    btn.setAttribute("aria-pressed",String(btn.dataset.mode===row?.mode));
    btn.disabled=locked || !noteBody(row) && btn!==$("noteExact");
  }
  field.readOnly=$("noteRemove").disabled=$("noteDone").disabled=$("noteAll").disabled=locked;
  if (field.value!==(row?.annotation || "")) field.value=row?.annotation || "";
  const quote=row?.text || (written ? "重新选取原文，评论会保留" : "");
  if (source.textContent!==quote) {
    source.textContent=quote;
    source.ariaExpanded="false";
    source.scrollTop=0;
  }
  $("noteUndo").hidden=!removedNote || locked;
  if (picks.rows===rows && picks.editing===row && picks.locked===locked) return;
  picks.rows=rows; picks.editing=row; picks.locked=locked;
  picks.replaceChildren();
  rows?.forEach((item,i)=>{
    if (item===row) return;
    const edit=node("button");
    edit.type="button"; edit.disabled=locked;
    edit.setAttribute("aria-controls","noteEditor");
    edit.append(node("b",noteReady(item) ? "注释 "+(i+1) : item.text ? "待评论" : "待选原文"),
      node("span",item.annotation.trim() || item.text));
    edit.title="点按编辑注释 "+(i+1);
    edit.insertAdjacentHTML("beforeend",'<svg aria-hidden="true"><use href="#i-pencil"/></svg>');
    edit.onclick=()=>openNote(item);
    picks.append(edit);
  });
}
function closeNoteEditor() {
  if (!editingNote) return;
  $("noteText").blur();
  stopNotePick();
  editingNote=null;
}
function finishNote(cancel=false) {
  if (!editingNote) return;
  if (cancel && !editingNote.annotation.trim() && editingNote.text && mayAnnotate()) dropNote(editingNote);
  closeNoteEditor();
  watchBack();
  updateComposer();
  fitText();
}
function openNote(row) {
  if (!mayAnnotate()) return;
  closeEditing();
  closeReply();
  if (wideChat()) {
    if ($("findDialog").open) closeFind();
    minimizeReport();
  }
  clearNativeQuote();
  window.getSelection()?.removeAllRanges();
  if (editingNote && editingNote!==row) finishNote();
  else stopNotePick();
  editingNote=row;
  keepNote(row);
  startNotePick(row);
  watchBack();
  sendHint();
  updateComposer();
}
function addNote(source,body,range) {
  if (!source.trim()) return;
  if (!mayAnnotate()) {
    $("replyHint").textContent="输入框暂时不可用，请稍后重试。";
    return;
  }
  if ([...source].length>messageLimit) {
    const msg="选中的原文过长，请缩短选区。";
    if ($("replySheet").hidden) sendHint(msg,true); else $("replyHint").textContent=msg;
    return;
  }
  const row=editingNote && (!editingNote.text || !editingNote.annotation.trim()) ? editingNote : noteRow(body);
  if (body) row.key=body.parentElement.dataset.messageKey;
  Object.assign(row,{mode:"exact",marks:[],text:source});
  openNote(row);
  if (range && !range.collapsed && globalThis.Highlight && CSS.highlights)
    CSS.highlights.set("note-range",new Highlight(range));
}
$("noteText").oninput=()=>{
  if (!editingNote || $("noteText").readOnly) return;
  editingNote.annotation=$("noteText").value;
  keepNote(editingNote);
  updateComposer();
};
$("noteSource").onclick=()=>{
  const source=$("noteSource");
  source.ariaExpanded=String(source.ariaExpanded!=="true");
  source.scrollTop=0;
  revealNoteAnchor();
};
$("noteHide").onclick=()=>finishNote(true);
$("noteDone").onclick=()=>{
  if (!noteReady(editingNote) || !mayAnnotate()) return;
  const body=noteBody(editingNote);
  if (body) openNote({...noteRow(body),mode:editingNote.mode}); else finishNote();
};
$("noteRemove").onclick=()=>{
  if (!editingNote || !mayAnnotate()) return;
  const index=noteDrafts.get(sid)?.indexOf(editingNote) ?? -1;
  if (index>=0) {
    if (editingNote.annotation.trim()) removedNote={row:editingNote,index};
    dropNote(editingNote);
  }
  closeNoteEditor();
  watchBack();
  updateComposer();
  fitText();
};
$("noteUndo").onclick=()=>{
  if (!removedNote || !mayAnnotate()) return;
  const {row,index}=removedNote;
  removedNote=null;
  const rows=[...(noteDrafts.get(sid)||[])];
  rows.splice(index,0,row);
  noteDrafts.set(sid,rows);
  updateComposer();
};
$("noteAll").onclick=()=>{
  const entry=cards.get(editingNote?.key);
  if (entry) addNote(messageText(entry.msg),noteBody(editingNote));
};
$("noteModes").onclick=event=>{
  const mode=event.target.dataset.mode;
  if (!mode || !editingNote || mode===editingNote.mode || !mayAnnotate()) return;
  window.getSelection()?.removeAllRanges();
  clearNativeQuote();
  editingNote.mode=mode;
  stopNotePick();
  startNotePick(editingNote);
  updateComposer();
};
function resetNoteView() {
  closeNoteEditor();
  removedNote=null;
  clearNativeQuote();
  showNotes(true);
  watchBack();
}

const noteControls="a,button,input,textarea,select,audio,video,.file,.attachments,.media-player,.computer-link,.choice-hint,.code-bar";
function clearNativeQuote() {
  nativeQuote=null;
  $("noteSelection").hidden=true;
}
function mathSource(span) {
  const tex=span.querySelector("annotation")?.textContent;
  if (!tex) return span.textContent;
  return span.classList.contains("math-block") ? "\\["+tex+"\\]" : "\\("+tex+"\\)";
}
// A native range is only a shortcut. Copy, moving the handles and collapsing
// the range must not open an editor, hide the draft or change send eligibility.
document.addEventListener("selectionchange",()=>{
  const selection=window.getSelection?.();
  clearNativeQuote();
  if (!mayAnnotate() || taskPage || drawerOpen || selection?.type!=="Range" ||
      selection.rangeCount!==1 || document.querySelector("dialog:modal")) return;
  const range=selection.getRangeAt(0), root=range.commonAncestorContainer;
  const parent=n=>n.nodeType===1 ? n : n.parentElement;
  const el=parent(root), body=el?.closest("#messages article.codex > .message");
  if (!body || !body.parentElement.querySelector(".note-start") || el.closest(noteControls) ||
      [...el.querySelectorAll(noteControls)].some(control=>range.intersectsNode(control))) return;
  let text=selection.toString().trim();
  if (body.querySelector(".katex")) {
    const exact=range.cloneRange();
    const a=parent(range.startContainer).closest(".math-inline,.math-block");
    const b=parent(range.endContainer).closest(".math-inline,.math-block");
    if (a) exact.setStartBefore(a);
    if (b) exact.setEndAfter(b);
    const frag=exact.cloneContents(), math=frag.querySelectorAll(".math-inline,.math-block");
    if (math.length) {
      for (const span of math) span.replaceWith(mathSource(span));
      for (const block of frag.querySelectorAll("p,li,h3,h4,blockquote,pre,th,td")) block.after("\n");
      text=frag.textContent.trim();
    }
  }
  if (text) {
    nativeQuote={body,text,range:range.cloneRange()};
    $("noteSelection").hidden=false;
  }
});
$("noteSelection").onpointerdown=event=>event.preventDefault();
$("noteSelection").onclick=()=>{
  if (nativeQuote?.body.isConnected) addNote(nativeQuote.text,nativeQuote.body,nativeQuote.range);
};

// Split the readable text, never the HTML. A sentence may span bold text,
// inline code and a formula. Links and attachments retain their own actions.
function noteUnits(body,mode) {
  const parts=[];
  const splitter=mode==="sentence" && Intl.Segmenter ? new Intl.Segmenter("zh-CN",{granularity:"sentence"}) : null;
  for (const block of body.querySelectorAll("p,li,h3,h4,blockquote,pre,th,td")) {
    if (block.closest(noteControls)) continue;
    let run=[],plain="";
    const flush=()=>{
      if (!plain.trim()) { run=[]; plain=""; return; }
      const code=block.matches("pre");
      const segments=mode==="paragraph" || block.matches("th,td") ? [plain] :
        code ? plain.split(/(?<=\n)/) : splitter ? Array.from(splitter.segment(plain),s=>s.segment) :
        plain.split(/(?<=[。！？!?\n])|(?<=\.)\s+(?=\S)/);
      let index=0, offset=0;
      for (const segment of segments) {
        const end=offset+segment.length, unit={block,spans:[],text:"",selected:false};
        while (offset<end) {
          const {item,start,raw,atom}=run[index];
          const stop=Math.min(end,start+(atom ? 1 : raw.length));
          const value=atom ? raw : raw.slice(offset-start,stop-start);
          const wrapper=node("span");
          item.before(wrapper);
          if (atom) wrapper.append(item); else wrapper.textContent=value;
          unit.spans.push(wrapper);
          unit.text+=value;
          offset=stop;
          if (atom || stop===start+raw.length) {
            if (!atom) item.remove();
            index++;
          }
        }
        if (!unit.text.trim()) {
          for (const span of unit.spans) span.replaceWith(...span.childNodes);
          continue;
        }
        unit.text=code ? unit.text.replace(/\r?\n$/,"") : unit.text.trim();
        for (const span of unit.spans) span.dataset.notePart=parts.length;
        const first=unit.spans[0];
        first.setAttribute("role","button");
        first.setAttribute("aria-label",unit.text);
        first.tabIndex=0;
        parts.push(unit);
      }
      run=[]; plain="";
    };
    const visit=item=>{
      const atom=item.nodeType===1;
      if (atom && item.matches(noteControls)) { flush(); return; }
      const math=atom && item.matches(".math-inline,.math-block");
      if (atom && !math && !item.matches("code")) {
        for (const child of [...item.childNodes]) visit(child);
        return;
      }
      const raw=math ? mathSource(item) : item.textContent;
      if (!raw) return;
      run.push({item,start:plain.length,raw,atom});
      plain+=atom ? "\uFFFC" : raw;
    };
    for (const child of [...block.childNodes]) visit(child);
    flush();
  }
  return parts;
}
function pickedText(parts) {
  return parts.filter(part=>part.selected).map(part=>part.text).join("\n");
}
function showNoteMarks() {
  const {parts}=notePick;
  notePick.count=0;
  for (const part of parts) {
    if (part.selected) notePick.count++;
    part.spans[0].setAttribute("aria-pressed",String(part.selected));
    for (const span of part.spans) span.classList.toggle("marked",part.selected);
  }
}
function toggleNotePart(event) {
  if (!notePick || !mayAnnotate() || event.target.closest(noteControls)) return;
  const range=window.getSelection?.();
  if (range?.type==="Range" && notePick.body.contains(range.anchorNode) && range.toString().trim()) return;
  const target=event.target.closest("[data-note-part]");
  const {parts}=notePick;
  let part=target && parts[Number(target.dataset.notePart)];
  if (event.type==="keydown") {
    if (!part || event.repeat || ![" ","Enter"].includes(event.key)) return;
    event.preventDefault();
  } else if (!part) {
    // A tap in the empty space at the end of a line belongs to its nearest sentence.
    const block=event.target.closest("p,li,h3,h4,blockquote,pre,th,td");
    if (!block) return;
    let nearest=Infinity;
    for (const candidate of parts) {
      if (candidate.block!==block) continue;
      for (const span of candidate.spans) for (const rect of span.getClientRects()) {
        const dy=Math.max(0,rect.top-event.clientY,event.clientY-rect.bottom);
        const dx=Math.max(0,rect.left-event.clientX,event.clientX-rect.right);
        if (dy<10 && dx+dy*50<nearest) { part=candidate; nearest=dx+dy*50; }
      }
    }
    if (!part) return;
  }
  event.stopPropagation();
  part.selected=!part.selected;
  showNoteMarks();
  editingNote.marks=parts.flatMap((p,i)=>p.selected ? [i] : []);
  editingNote.text=pickedText(parts);
  keepNote(editingNote);
  updateComposer();
  notePick.anchor=part.selected ? part.spans[0] : null;
  revealNoteAnchor();
}
function revealNoteAnchor() {
  const anchor=notePick?.anchor;
  if (!anchor?.isConnected) return;
  const history=$("history"), bounds=history.getBoundingClientRect(), rect=anchor.getBoundingClientRect();
  if (rect.top>bounds.top && rect.bottom>bounds.bottom)
    history.scrollTop+=Math.min(rect.top-bounds.top,rect.bottom-bounds.bottom+8);
}
function stopNotePick() {
  if (!notePick) return;
  globalThis.CSS?.highlights?.delete("note-range");
  const {body,parts}=notePick;
  notePick=null;
  body.parentElement?.querySelector(".note-start")?.setAttribute("aria-pressed","false");
  body.removeEventListener("click",toggleNotePart,true);
  body.removeEventListener("keydown",toggleNotePart,true);
  if (!body.isConnected || !parts.length) return;
  for (const part of parts) for (const span of part.spans) span.replaceWith(...span.childNodes);
  body.normalize();
}
function startNotePick(row) {
  const body=noteBody(row);
  if (!body?.isConnected) return;
  const parts=row.mode==="exact" ? [] : noteUnits(body,row.mode);
  notePick={body,parts,count:0};
  body.parentElement.querySelector(".note-start")?.setAttribute("aria-pressed","true");
  if (!parts.length) return;
  for (const i of row.marks) if (parts[i]) parts[i].selected=true;
  // Never silently extend a snapshot when a streaming response changes.
  if (pickedText(parts)!==row.text) {
    row.marks=[];
    for (const part of parts) part.selected=false;
  }
  showNoteMarks();
  body.addEventListener("click",toggleNotePart,true);
  body.addEventListener("keydown",toggleNotePart,true);
}
function pickReply(body) {
  if (!body?.isConnected || !mayAnnotate()) return;
  if (notePick?.body===body) return finishNote(true);
  openNote(noteRow(body));
}
function noteAction(body) {
  const button=replyButton("注释",()=>pickReply(body));
  button.className="plain note-start";
  button.setAttribute("aria-pressed","false");
  button.setAttribute("aria-controls","noteEditor");
  return button;
}

function selectReply(value,own=false,body=null) {
  const text = node("textarea");
  text.id = "replyExcerpt";
  text.ariaLabel = "选择消息文字";
  text.value = value;
  text.readOnly = true;
  const selection = ()=>text.value.slice(text.selectionStart,text.selectionEnd) || text.value;
  const options = [text];
  options.push(replyButton("复制所选",async()=>{
    try { await navigator.clipboard.writeText(selection()); if (text.isConnected) closeReply(); }
    catch { if (text.isConnected) $("replyHint").textContent = "请长按选中文字，在系统菜单里复制。"; }
  }));
  if (!readOnly) {
    const quote = replyButton("引用所选",()=>appendDraft(quoted(selection())));
    quote.id = "quoteSelection";
    options.push(quote);
  }
  if (!own && !readOnly) {
    const note=replyButton("注释所选",()=>addNote(selection(),body));
    note.id="annotateSelection";
    note.onpointerdown=e=>e.preventDefault();
    options.push(note);
  }
  replySheet("选择复制",options,"长按选择片段，未选择时使用整条消息。");
}
function replyOptions(value,own=false,body=null) {
  const copy=replyButton(own ? "复制消息" : "复制回复",async()=>{
    try {
      await navigator.clipboard.writeText(value);
      if (copy.isConnected) closeReply();
    } catch {
      if (copy.isConnected) selectReply(value,own,body);
    }
  });
  const options = [copy,replyButton("选择复制",()=>selectReply(value,own,body))];
  if (own && !readOnly && cards.get(body?.parentElement?.dataset.messageKey)?.msg.editToken)
    options.push(replyButton("编辑消息",()=>editSent(body)));
  if (!readOnly) options.push(replyButton("引用到草稿",()=>appendDraft(quoted(value))));
  if (!own && !readOnly && body) options.push(replyButton("添加注释",()=>pickReply(body)));
  if (navigator.share) options.push(replyButton("分享文字",async()=>{
    try { await navigator.share({text:value}); closeReply(); }
    catch (err) { if (err.name!=="AbortError") $("replyHint").textContent = "系统分享暂不可用，可选择复制。"; }
  }));
  if (!own && !readOnly) options.push(replyButton("反馈这条回复",()=>feedbackOptions(value)));
  replySheet(own ? "这条消息" : "这条回复",options);
}
function messageTarget(target,event) {
  // Let the phone select text instead of racing the browser's long press.
  if (target.closest("article.codex") && (event?.pointerType==="touch" || event?.sourceCapabilities?.firesTouchEvents)) return;
  if (window.getSelection()?.type==="Range" || target.closest("a,button,input,textarea,select,audio,video,.media-player")) return;
  return target.closest("article.user > .message,article.codex > .message");
}
function messageMenu(body) {
  const entry=cards.get(body.parentElement.dataset.messageKey);
  if (entry) replyOptions(messageText(entry.msg),entry.msg.role==="user",body);
}
bindHold($("messages"),messageTarget,messageMenu);
$("messages").onkeydown=event=>{
  if (event.key!=="ContextMenu" && !(event.shiftKey && event.key==="F10")) return;
  const body=messageTarget(event.target);
  if (body) { event.preventDefault(); messageMenu(body); }
};
function feedbackOptions(value) {
  const excerpt = [...value.trim()].slice(0,66).join("");
  const options = ["没有解决问题","有地方说错了","希望更简洁","补充其他意见"].map(reason=>
    replyButton(reason,()=>appendDraft(quoted(excerpt)+(reason==="补充其他意见" ? "我的反馈是 " : "这条回复"+reason+"，请重新处理。"))));
  replySheet("哪里需要改进？",options,"写到当前草稿里，你点发送后 Codex 才会收到。");
}

let speaking;
function stopSpeaking() {
  if (!speaking) return;
  const {button} = speaking;
  speaking = null;
  speechSynthesis.cancel();
  button.title = button.ariaLabel = "朗读回复";
  button.innerHTML = '<svg aria-hidden="true"><use href="#i-speak"/></svg>';
}
function speakReply(button,value) {
  const previous = speaking?.button;
  stopSpeaking();
  if (previous===button) return;
  const voice = speechSynthesis.getVoices().find(v=>v.localService && /^zh(-|_|$)/i.test(v.lang));
  if (!voice) return notice("未找到本机中文语音，请先安装系统中文语音包。");
  playback?.player.pause();
  const session = speaking = {button};
  button.title = button.ariaLabel = "停止朗读";
  button.innerHTML = '<svg aria-hidden="true"><use href="#i-stop"/></svg>';
  const chunks = value.replace(/[*#\x60]/g,"").match(/[^。！？\n]{1,150}[。！？]?/gu) || [];
  let index = 0;
  function next() {
    if (session!==speaking) return;
    if (!chunks[index]) return stopSpeaking();
    const line = new SpeechSynthesisUtterance(chunks[index++]);
    line.voice = voice;
    line.lang = voice.lang;
    line.onend = next;
    line.onerror = ()=>{
      if (session!==speaking) return;
      stopSpeaking();
      notice("朗读中断，请检查本机语音设置。");
    };
    speechSynthesis.speak(line);
  }
  next();
}
function replyTools(actions,value,body) {
  if (window.speechSynthesis && window.SpeechSynthesisUtterance) {
    const play = replyButton("朗读回复",()=>speakReply(play,value),"speak");
    actions.append(play);
  }
  if (!readOnly) actions.append(noteAction(body));
  actions.append(replyButton("更多回复操作",()=>replyOptions(value,false,body),"more"));
}

function resultCard(link,label,hint) {
  const box = node("div","","result-card");
  const open = mode=>{
    closeReply();
    previewDocument(link,label,hint.format,false,hint.jump,mode);
  };
  const main = link.parentNode ? node("button","","result-main") : link;
  if (main===link) {
    main.classList.add("result-main");
    main.replaceChildren();
  } else {
    main.type = "button";
    main.onclick = ()=>open();
  }
  const icon = node("span","","file-icon globe");
  icon.innerHTML = '<svg aria-hidden="true"><use href="#i-globe"/></svg>';
  main.append(icon,node("span",label,"result-name"),node("span","打开","open-label"));
  main.title = label;
  const menu = replyButton("选择打开方式",()=>replySheet(label,[
    replyButton("原排版",()=>open("layout")),
    replyButton("阅读",()=>open("read"))
  ],"原排版保留样式和交互，阅读适合看长文和关联报告。"),"back");
  menu.setAttribute("aria-controls","replySheet");
  box.append(main,menu);
  return box;
}

let reviewing;
function closeChanges() {
  reviewing?.request?.abort();
  reviewing = null;
  if ($("changesDialog").open) $("changesDialog").close();
  $("changeFile").replaceChildren();
  $("changeBody").replaceChildren();
  $("changeState").textContent = "";
}
async function readChange(index) {
  const view = reviewing;
  const file = view?.turn.changes[index];
  if (!file) return;
  view.request?.abort();
  const request = view.request = new AbortController();
  const timeout = setTimeout(()=>request.abort(),25000);
  const active = ()=>reviewing===view && request===view.request;
  view.index = index;
  const body = $("changeBody"), status = $("changeState");
  $("changeFile").value = String(index);
  $("changePrev").disabled = index===0;
  $("changeNext").disabled = index===view.turn.changes.length-1;
  $("changeScroll").scrollTop = 0;
  $("changeRetry").hidden = true;
  body.replaceChildren(node("h3",file.name));
  status.textContent = "正在读取差异…";
  try {
    for (const [i,[item,number]] of file.refs.entries()) {
      const params = new URLSearchParams({turn:view.turn.id,item,index:String(number)});
      const {value} = await api("/api/threads/"+sid+"/changes?"+params,{previewSignal:request.signal});
      if (!active()) return;
      if (value.name!==file.name || typeof value.diff!=="string") throw Error("文件记录已变化，请刷新会话。");
      const title = {add:"新建",delete:"删除",update:"修改",move:"移动"}[value.kind];
      body.append(node("p",(file.refs.length>1 ? "第 "+(i+1)+" 次 · " : "")+title+"  +"+value.plus+"  -"+value.minus));
      const pre = node("pre");
      for (const line of value.diff.split("\n")) {
        const kind = line.startsWith("+") ? "addition" : line.startsWith("-") ? "deletion" : line.startsWith("@@") ? "hunk" : "";
        pre.append(node("span",line+"\n",kind));
      }
      body.append(pre);
    }
    status.textContent = "";
  } catch (err) {
    if (!active()) return;
    status.textContent = request.signal.aborted ? "读取超时，请重试。" : err.message;
    $("changeRetry").hidden = err.status===422;
  } finally { clearTimeout(timeout); }
}
function reviewChanges(turn,index=0) {
  reviewing = {turn};
  $("changeFile").replaceChildren(...turn.changes.map((file,i)=>new Option((i+1)+" / "+turn.changes.length+"　"+file.name,i)));
  $("changesDialog").showModal();
  readChange(index);
}
$("changePrev").onclick = ()=>readChange(reviewing.index-1);
$("changeNext").onclick = ()=>readChange(reviewing.index+1);
$("changeRetry").onclick = ()=>readChange(reviewing.index);
$("changeFile").onchange = e=>readChange(Number(e.target.value));
$("changeClose").onclick = $("changesDialog").oncancel = closeChanges;

let undoView;
function closeUndo() {
  undoView = null;
  if ($("undoDialog").open) $("undoDialog").close();
  $("undoFiles").replaceChildren();
  $("undoState").textContent = "";
  $("undoConfirm").disabled = true;
}
async function prepareUndo(turn) {
  if (readOnly || undoView) return;
  const view = undoView = {id:turn.id,thread:sid};
  $("undoCancel").disabled = false;
  $("undoCancel").textContent = "取消";
  $("undoState").textContent = "正在核对本轮修改和当前文件…";
  $("undoDialog").showModal();
  try {
    const {value} = await api("/api/threads/"+sid+"/undo",{body:{turn:turn.id}});
    if (undoView!==view) return;
    if (!value.ticket || !value.files?.length) throw Error("未收到可撤销的文件清单。");
    for (const file of value.files) {
      const row = node("li"), action = {restore:"恢复",edit:"改回",remove:"移除"}[file.action];
      row.append(node("span",action,file.action),node("bdi",file.name));
      $("undoFiles").append(row);
    }
    $("undoState").textContent = "将改回电脑上列出的 "+value.files.length+" 个文件。保留聊天和其他改动，有冲突就全部停止。";
    view.ticket = value.ticket;
    $("undoConfirm").disabled = false;
  } catch (err) {
    if (undoView===view) $("undoState").textContent = err.message;
  }
}
$("undoCancel").onclick = closeUndo;
$("undoDialog").oncancel = e=>{
  e.preventDefault();
  if (!undoView?.sending) closeUndo();
};
$("undoConfirm").onclick = async()=>{
  const view = undoView;
  if (!view?.ticket || view.sending || readOnly || view.thread!==sid) return;
  $("undoCancel").disabled = $("undoConfirm").disabled = view.sending = true;
  $("undoState").textContent = "正在复核并撤销，请稍候…";
  try {
    const {value} = await api("/api/threads/"+sid+"/undo",{body:{turn:view.id,ticket:view.ticket}});
    if (view!==undoView) return;
    if (value.status!=="accepted") throw Error();
    closeUndo();
    if (headBusy) refreshAgain = true;
    headTag = "";
    refresh();
  } catch (err) {
    if (view!==undoView) return;
    view.sending = false;
    view.ticket = null;
    $("undoState").textContent = err.status ? err.message : "未收到撤销结果，请刷新会话核对。";
    $("undoCancel").textContent = "关闭";
    $("undoCancel").disabled = false;
  }
};

function changeTotal(plus,minus) {
  const count = node("span","","change-total");
  count.append(node("span","+"+plus),node("span","-"+minus));
  return count;
}
function changeCard(turn,canUndo) {
  const files = turn.changes, box = node("div","","turn-edits"), header = node("div","","edits-head");
  const icon = node("span","","file-icon");
  icon.innerHTML = '<svg aria-hidden="true"><use href="#i-diff"/></svg>';
  const total = node("div","","edits-title");
  total.title = "按本轮记录的每次文件修改累计";
  total.append(node("strong","已编辑 "+files.length+" 个文件"),changeTotal(
    files.reduce((n,f)=>n+f.plus,0),files.reduce((n,f)=>n+f.minus,0)));
  header.append(icon,total);
  if (turn.undone) {
    const done = node("small","已撤销");
    done.setAttribute("role","status");
    header.append(done);
  }
  else if (canUndo) {
    const undo = replyButton("撤销",()=>prepareUndo(turn));
    undo.className = "undo-edit";
    undo.insertAdjacentHTML("beforeend",'<svg aria-hidden="true"><use href="#i-undo"/></svg>');
    header.append(undo);
  }
  header.append(replyButton("查看变更",()=>reviewChanges(turn)));
  box.append(header);
  const rows = files.map((file,i)=>{
    const line = replyButton(file.name,()=>reviewChanges(turn,i));
    line.title = file.name;
    line.className = "edit-row";
    line.replaceChildren(node("bdi",file.name),changeTotal(file.plus,file.minus));
    line.hidden = i>=3;
    return line;
  });
  box.append(...rows);
  if (files.length>3) {
    const label = "再显示 "+(files.length-3)+" 个文件";
    const more = replyButton(label,()=>{
      const open = more.ariaExpanded!=="true";
      more.ariaExpanded = String(open);
      more.textContent = open ? "收起文件" : label;
      for (const row of rows.slice(3)) row.hidden = !open;
    });
    more.className = "edit-more";
    more.ariaExpanded = "false";
    box.append(more);
  }
  return box;
}

const stepLabels={thinking:"思考",read:"读取文件",listFiles:"查看目录",search:"查找内容",web:"搜索网页",
  command:"运行命令",edit:"编辑文件",tool:"调用工具",collaborate:"协作"};
const stepStates={inProgress:"进行中",failed:"失败",declined:"未批准",cancelled:"已取消",interrupted:"已中断"};
function elapsed(ms) {
  if (ms<1000) return "< 1 秒";
  if (ms<60000) return Math.round(ms/100)/10+" 秒";
  const sec=Math.floor(ms/1000)%60;
  return Math.floor(ms/60000)+" 分"+(sec ? " "+sec+" 秒" : "");
}
function summaryBody(turn,id) {
  const body=node("div","","message");
  body.dataset.summary=id;
  const url="/api/threads/"+sid+"/summary?turn="+encodeURIComponent(turn.id)+"&item="+encodeURIComponent(id);
  let pending=false, ready=false;
  body.readSummary=async()=>{
    if (pending || ready || !body.isConnected) return;
    pending=true;
    body.textContent="正在读取摘要…";
    try {
      const {value}=await api(url);
      if (!body.isConnected) return;
      body.replaceChildren();
      richText(body,value.summary,false);
      ready=true;
    } catch (err) {
      if (body.isConnected) body.textContent=err.message || "未能读取摘要，收起再展开可重试。";
    } finally { pending=false; }
  };
  return body;
}
function activityCard(turn,msg,previous,single) {
  const panel=previous?.matches("details.process") ? previous : node("details","","turn-activity process");
  const header=panel.firstElementChild || node("summary"), content=node("ol");
  const current=turn.status==="inProgress" && msg.steps.findLast(s=>s.state==="inProgress");
  const title=current ? "正在"+stepLabels[current.kind] : msg.steps.some(s=>s.summary) ? "思考与过程" : "处理过程";
  const n=(msg.earlier || 0)+msg.steps.length;
  header.replaceChildren(node("span",title),node("small",n+" 步"+(msg.seconds>0 ? " · "+elapsed(msg.seconds*1000) : "")));
  panel.dataset.live=String(turn.status==="inProgress");
  panel.dataset.summaryMode=msg.steps.some(step=>step.summary) ? (single ? "single" : "multiple") : "none";
  const old=new Map([...panel.querySelectorAll("[data-summary]")].map(el=>[el.dataset.summary,el]));
  panel.ontoggle=null;
  if (!header.parentElement) panel.append(header);
  if (msg.earlier) content.append(node("li","更早的 "+msg.earlier+" 步已省略"));
  const rows=[];
  for (const step of msg.steps) {
    const last=rows.at(-1);
    if (last && !last.summary && !step.summary && step.kind===last.kind && last.state===step.state) {
      last.count++;
      last.ms=last.ms!=null && step.ms!=null ? last.ms+step.ms : null;
    } else rows.push({...step,count:1});
  }
  for (const step of rows) {
    const row=node("li");
    row.dataset.state=step.state || "";
    if (step.summary) {
      const body=old.get(step.summary) || summaryBody(turn,step.summary);
      const oldBlock=body.parentElement;
      const block=oldBlock?.matches(single ? "div" : "details") ? oldBlock :
        node(single ? "div" : "details","","step-summary");
      if (block!==oldBlock) {
        if (!single) {
          block.append(node("summary","思考摘要"));
          block.open=!!body.textContent;
        }
        block.append(body);
      }
      // Reusing the real disclosure avoids a synthetic reopen (and implicit
      // retry after an error) on every live change to another step.
      const toggle=single ? panel : block;
      let expanded=toggle.open;
      toggle.ontoggle=()=>{
        if (!expanded && toggle.open && toggle.isConnected) body.readSummary();
        expanded=toggle.open;
      };
      if (single && panel.open && !body.textContent) {
        // The summary first appeared while its parent was already expanded.
        body.append(replyButton("读取思考摘要",body.readSummary));
      }
      row.append(block);
    } else {
      const label=stepLabels[step.kind] || "操作";
      row.append(node("span",label+(step.count>1 ? " × "+step.count : "")));
      const state=stepStates[step.state];
      const meta=[state,step.ms>=1000 ? elapsed(step.ms) : ""].filter(Boolean).join(" · ");
      if (meta) row.append(node("small",meta));
    }
    content.append(row);
  }
  panel.querySelector(":scope > ol")?.remove();
  panel.append(content);
  return panel;
}

function revealCopyOnTap(body,copy,previous) {
  copy.hidden=previous?.querySelector(".msg-tools .copy")?.hidden!==false;
  copy.parentElement.classList.add("brief-tools");
  body.tabIndex=0;
  body.ariaKeyShortcuts="Enter Space Shift+F10";
  body.setAttribute("aria-description","点按或按回车键显示、隐藏复制按钮");
  const toggle=event=>{
  if (event.defaultPrevented || event.target.closest("a,button,input,textarea,select,audio,video,.media-player,pre,table") ||
        window.getSelection()?.type==="Range" || !$("replySheet").hidden) return;
    event.preventDefault();
    copy.hidden=!copy.hidden;
  };
  body.onclick=toggle;
  body.onkeydown=event=>{
    if (event.target===body && !event.repeat && (event.key==="Enter" || event.key===" ")) toggle(event);
  };
}

function questionReply(body,replies) {
  body.classList.add("question-reply");
  const title=node("div","","answer-title");
  title.innerHTML='<svg aria-hidden="true"><use href="#i-answered"/></svg>';
  title.append(replies.length===1 ? "已回答提问" : "已回答 "+replies.length+" 个问题");
  const pairs=node("dl");
  for (const {question,answer} of replies) {
    pairs.append(mathText(node("dt"),question),mathText(node("dd"),answer));
  }
  body.append(title,pairs);
}

function messageCard(turn,msg,final,canUndo,previous,single) {
  if (msg.role==="compaction") {
    const marker=node("p",msg.text,"compaction");
    marker.dataset.state=msg.state;
    marker.setAttribute("role","status");
    return marker;
  }
  if (msg.role==="activity" && msg.steps?.length && !readOnly) return activityCard(turn,msg,previous,single);
  if (msg.role === "activity") return node("p","本轮活动 · "+msg.text,"turn-activity");
  const own = msg.role === "user", plan = msg.role === "plan";
  const card = node("article","",own ? "user" : plan ? "plan" : "codex");
  if (!own) {
    const header = node("div","","msg-head");
    header.append(node("strong",plan ? "计划" : "Codex"));
    card.append(header);
  }
  const hasReport=msg.fileHints?.some(h=>h?.kind==="document" && /^HTML?$/i.test(h.format));
  const chapters = final && hasReport ? new Map() : null;
  const marked = msg.text && markFiles(msg,chapters);
  const previews = chapters?.size ? new Set(chapters.values()) : null;
  const files = msg.files.map((label,index) => {
    const params = new URLSearchParams({turn:turn.id, item:msg.id, index:String(index)});
    const title = chapters?.has(index) ? msg.files[chapters.get(index)] : label;
    const link = attachmentLink("/api/threads/" + sid + "/file?" + params,title,msg.fileHints?.[index],false,hasReport);
    if (chapters?.has(index)) link.classList.add("chapter-link");
    return link;
  });
  let body;
  if (msg.text || msg.annotations?.length) {
    body = node("div","","message");
    if (!plan) {
      body.tabIndex=0;
      body.setAttribute("aria-controls","replySheet");
      body.ariaKeyShortcuts="Shift+F10";
    }
    if (own && msg.questionReplies?.length) questionReply(body,msg.questionReplies);
    else if (own && msg.annotations?.length) {
      msg.annotations.forEach(({quote,comment},index) => {
        const note = node("div","","annotation");
        note.append(node("strong",msg.annotations.length > 1 ? "注释 "+(index+1) : "注释"));
        if (quote) note.append(mathText(node("blockquote"),quote));
        if (comment) note.append(mathText(node("div","","comment"),comment));
        body.append(note);
      });
      if (msg.text) body.append(mathText(node("div"),marked));
    } else if (own || plan) mathText(body,marked);
    else richText(body,marked);
    if (marked !== msg.text) insertFiles(body,files);
    if (!own && !plan && !readOnly && msg.text?.includes("://")) linkReplyText(body);
    if (!own && !readOnly && /https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?=[:/\s]|$)/i.test(msg.text)
        && !files.some(el=>el.classList.contains("computer-link")))
      body.append(node("p",hasReport ? "临时链接仅在电脑上可用，请打开下方 HTML 报告。" :
        "临时链接仅在电脑上可用，请让 Codex 附上 HTML 文件。","computer-link"));
    card.append(body);
  }
  const results = [];
  if (final && !readOnly) {
    files.forEach((link,i)=>{
      const hint = msg.fileHints?.[i];
      if (!chapters?.has(i) && hint?.kind==="document" && /^HTML?$/i.test(hint.format)) {
        const group = link.closest?.(".attachments");
        // A visualization belongs with its explanation, even in a final reply.
        if (hint.visualization && link.parentNode && !group) return;
        if (group) {
          const next = link.nextSibling;
          link.remove();
          link.classList.remove("attachment");
          if (hint.visualization) {
            group.insertBefore(resultCard(link,msg.files[i],hint),next);
            return;
          }
          if (!group.children.length) group.remove();
        }
        results.push(resultCard(link,msg.files[i],hint));
      }
    });
  }
  appendAttachments(card,files.filter((file,i)=>!file.parentNode && !previews?.has(i)));
  card.append(...results);
  if (final && !readOnly && turn.changes?.length) card.append(changeCard(turn,canUndo));
  const actions = node("div","","msg-tools");
  if (msg.at) actions.append(messageTime(msg.at,own));
  if (msg.text || msg.annotations?.length) {
    const value=messageText(msg);
    const copy = copyButton(value,own ? "复制消息" : "复制",own ? ()=>selectReply(value,true,body) : null);
    copy.ariaLabel = copy.title = copy.textContent;
    actions.append(copy);
    if (own) {
      if (!readOnly && msg.editToken) actions.append(replyButton("编辑消息",()=>editSent(body),"pencil"));
      actions.append(replyButton("更多消息操作",()=>messageMenu(body),"more"));
    } else if (final) replyTools(actions,value,body);
    else {
      revealCopyOnTap(body,copy,previous);
      if (!readOnly && !plan) actions.append(noteAction(body));
    }
  }
  if (actions.children.length) card.append(actions);
  return card;
}

function messageTime(unix, own) {
  const date = new Date(unix < 1e11 ? unix * 1000 : unix);
  const time = node("time",updatedLabel(unix));
  if (Number.isNaN(date.getTime())) return time;
  time.dateTime = date.toISOString();
  const clock = shortClock.format(date);
  if (!time.textContent.includes(clock)) time.textContent += " " + clock;
  time.title = (own ? "本轮开始于 " : "本轮结束于 ") + date.toLocaleString("zh-CN");
  return time;
}

// A delta can replace the message containing either end of a native selection.
// Character positions survive a change of inline markup, including a backward drag.
function rememberSelection() {
  const selection=window.getSelection?.();
  if (selection?.type!=="Range") return;
  function endpoint(node,offset) {
    const body=(node.nodeType===1 ? node : node.parentElement)?.closest(".message");
    const card=body?.closest("#messages [data-message-key]");
    if (!card) return;
    const range=document.createRange();
    range.selectNodeContents(body);
    range.setEnd(node,offset);
    return {node,offset,key:card.dataset.messageKey,index:range.toString().length};
  }
  const anchor=endpoint(selection.anchorNode,selection.anchorOffset);
  const focus=endpoint(selection.focusNode,selection.focusOffset);
  if (!anchor || !focus) return;
  const text=selection.getRangeAt(0).toString();
  function resolve(point) {
    if (point.node.isConnected) return [point.node,point.offset];
    const body=cards.get(point.key)?.card.querySelector(".message");
    if (!body) return;
    const walker=document.createTreeWalker(body,NodeFilter.SHOW_TEXT);
    let index=point.index;
    for (let part=walker.nextNode(); part; part=walker.nextNode()) {
      if (index<=part.length) return [part,index];
      index-=part.length;
    }
  }
  return ()=>{
    if (selection.anchorNode===anchor.node && selection.focusNode===focus.node) return;
    const a=resolve(anchor), b=resolve(focus);
    if (!a || !b) return;
    const range=document.createRange();
    range.setStart(...a);
    if (range.comparePoint(...b)<0) { range.setStart(...b); range.setEnd(...a); }
    else range.setEnd(...b);
    if (range.toString()===text) selection.setBaseAndExtent(...a,...b);
  };
}
const cards = new Map();
let messageStops=[], latestReply=null;
function renderTurns(animate = false) {
  const restoreSelection=rememberSelection();
  const next = [], keep = new Set();
  messageStops=[];
  latestReply=null;
  for (const turn of [...turns.values()].reverse()) {
    let signed = false;
    latestReply=null;
    const answer = turn.status==="completed" ? turn.messages.findLast(msg=>msg.role==="codex") : null;
    const single=turn.messages.reduce((n,m)=>n+(m.steps?.filter(step=>step.summary).length || 0),0)===1;
    for (const msg of turn.messages) {
      const key = turn.id + "/" + msg.id, old = cards.get(key);
      keep.add(key);
      const final = answer===msg, canUndo = final && turn.canUndo && turns.keys().next().value===turn.id;
      const endState = final ? JSON.stringify([turn.changes,turn.undone,!!canUndo]) :
        msg.role==="activity" ? JSON.stringify([turn.status,single,msg.steps,msg.earlier,msg.seconds]) : "";
      if (!old || old.endState !== endState || old.msg.role !== msg.role || old.msg.at !== msg.at || old.msg.text !== msg.text || old.msg.editToken !== msg.editToken ||
          JSON.stringify(old.msg.annotations) !== JSON.stringify(msg.annotations) ||
          JSON.stringify(old.msg.questionReplies) !== JSON.stringify(msg.questionReplies) ||
          JSON.stringify(old.msg.fileSpans) !== JSON.stringify(msg.fileSpans) ||
          JSON.stringify(old.msg.files) !== JSON.stringify(msg.files) ||
          JSON.stringify(old.msg.fileHints) !== JSON.stringify(msg.fileHints)) {
        const card = messageCard(turn,msg,final,canUndo,old?.card,single);
        card.dataset.messageKey = key;
        if (!old && animate) card.className += " fresh";
        cards.set(key,{card,msg,endState,turnId:turn.id});
      }
      const card = cards.get(key).card;
      // Each user message and its last answer are reading stops. Progress
      // notes and compaction markers stay in the flow, not in the jump order.
      if (msg.role === "user") {
        signed=false;
        latestReply=null;
        messageStops.push(card);
      } else if (msg.role === "codex") {
        if (latestReply) messageStops.pop();
        messageStops.push(card);
        latestReply=card;
      }
      if (card.className.startsWith("codex")) {
        card.dataset.continued = String(signed);
        signed = true;
      }
      next.push(card);
    }
  }
  for (const key of cards.keys()) if (!keep.has(key)) cards.delete(key);
  const box = $("messages");
  // Keep existing selections, copy buttons and horizontal code scroll positions in unchanged rows.
  for (let i = 0; i < next.length; i++) {
    if (box.children[i] !== next[i]) box.insertBefore(next[i],box.children[i] || null);
  }
  while (box.children.length > next.length) box.lastElementChild.remove();
  if (notePick && !notePick.body.isConnected) {
    stopNotePick();
    startNotePick(editingNote);
    showNotes($("text").readOnly);
  }
  $("desktopNote").hidden=readOnly || !box.querySelector?.(".note-start");
  $("desktopReport").hidden=!box.querySelector?.(".result-main") && $("reportRestore").hidden;
  restoreSelection?.();
  refreshChatPictures(box);
  prunePhotos();
  $("earlier").hidden = !nextPage;
  $("empty").textContent = next.length ? "" : loaded ? (nextPage ? "最近没有需要显示的消息，可以加载更早记录。" : "还没有可显示的消息。") : "正在读取消息…";
  if (speaking && !speaking.button.isConnected) stopSpeaking();
  if (playback && !playback.link.isConnected) closePlayback();
  if ($("findDialog").open || $("findDialog").hasAttribute?.("data-peek")) refreshFind();
  checkReading();
  replyJump();
  return next.at(-1);
}

function mergeHead(page) {
  const merged = new Map(page.turns.map(row => [row.id,row]));
  const boundary = [...turns.keys()].findIndex(id => merged.has(id));
  if (boundary !== -1) {
    for (const [id,row] of [...turns].slice(boundary)) if (!merged.has(id)) merged.set(id,row);
  }
  // A gap after a long disconnect is exposed through the new native history cursor.
  if (boundary === -1 || merged.size === page.turns.length) nextPage = page.next;
  turns = merged;
}

// Store no message bodies. Offsets are relative to a stable message, not the
// whole transcript, since earlier messages can change while we are away.
const readingPositions = new Map();
function readingAnchor() {
  const top=$("history").getBoundingClientRect().top;
  for (const card of $("messages").children) {
    const rect=card.getBoundingClientRect();
    if (rect.bottom>top) return {key:card.dataset.messageKey,offset:rect.top-top};
  }
}
function alignReading(saved,card) {
  const box=$("history");
  const delta=card.getBoundingClientRect().top-box.getBoundingClientRect().top-saved.offset;
  if (Math.abs(delta)>.5) box.scrollTop+=delta;
  lastTop=box.scrollTop;
}
function rememberReading() {
  if (!sid || !loaded || quotaPage || $("chat").hidden) return;
  const anchor=!atBottom() && readingAnchor();
  if (anchor) readingPositions.set(sid,anchor);
  else readingPositions.delete(sid);
}
function restoreReading() {
  const saved = readingPositions.get(sid);
  if (!saved) return false;
  const card = cards.get(saved.key)?.card;
  if (!card) {
    if (nextPage) $("earlier").textContent = "加载更早的消息，找回上次位置";
    else readingPositions.delete(sid);
    return false;
  }
  alignReading(saved,card);
  readingPositions.delete(sid);
  latestButton();
  return true;
}

// Only explicit jumps animate. Layout and streaming follow the bottom only
// if the reader was already there before the viewport or content changed.
let following=true, jumping=null;
function atBottom() {
  const box = $("history");
  return !box.scrollHeight || box.scrollHeight - box.clientHeight - box.scrollTop < 2;
}
function canFollow() {
  return !jumping && !notePick && window.getSelection?.()?.type!=="Range";
}
function latestButton() {
  checkReading();
  if (playback) placePlayback();
  const box=$("history"), chat=$("chat"), button=$("latest");
  const scrolled=String(box.scrollTop>8);
  following=atBottom();
  if (following) unseen = false;
  if (chat.dataset.scrolled!==scrolled) chat.dataset.scrolled=scrolled;
  const away=loaded && !following;
  // Once the latest answer is in view, normal message navigation is enough.
  const start=away && latestReply && !$("replyStart").hidden &&
    (unseen ? latestReply.getBoundingClientRect().top>box.getBoundingClientRect().top+readingInset+4 :
      (latestReply.querySelector(".message") || latestReply).getBoundingClientRect().top>=box.getBoundingClientRect().bottom);
  // A new-message notice takes the place of the arrow if both go to the end.
  const label=away && (start || unseen), down=away && (start || !unseen);
  if (button.hidden===label) button.hidden=!label;
  if ($("jumpBottom").hidden===down) $("jumpBottom").hidden=!down;
  const action=start ? "reply" : "end";
  if (button.dataset.new!==String(unseen) || button.dataset.action!==action) {
    button.dataset.new=String(unseen);
    button.dataset.action=action;
    $("latestText").textContent=unseen ? "有新消息" : "最新回复";
    button.title=start ? "跳到最新回复开头" : "直达底部";
  }
  if (!$("messageJumps").hidden) updateMessageJumps();
}
function toBottom() {
  const box = $("history");
  box.scrollTop = box.scrollHeight;
  lastTop = box.scrollTop;
  latestButton();
}
function jumpHistory(top,latest=false) {
  const box=$("history");
  const target=Math.max(0,Math.min(top,box.scrollHeight-box.clientHeight));
  jumping={target,latest};
  box.focus({preventScroll:true});
  const instant=globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  box.scrollTo({top:target,behavior:instant ? "instant" : "smooth"});
  if (Math.abs(box.scrollTop-target)<1) {
    lastTop=box.scrollTop;
    jumping=null;
    latestButton();
    offerMessageJumps();
  }
}
function stopJump(event) {
  if (!jumping) return;
  jumping=null;
  checkReading();
  if (!event || event.type==="scrollend") return;
  const box=$("history"), top=box.scrollTop, current=group;
  function stopAtTouch() {
    box.scrollTo({top,behavior:"instant"});
    lastTop=box.scrollTop;
    latestButton();
  }
  stopAtTouch();
  if (event.type==="pointerdown" || event.type==="touchstart") {
    // One composited frame may already be in flight. Correct it only if the
    // finger is still and no new scroll or navigation has taken over.
    const controller=new AbortController();
    const moved=()=>controller.abort();
    for (const type of ["pointermove","touchmove","wheel","keydown"])
      box.addEventListener(type,moved,{passive:true,signal:controller.signal});
    requestAnimationFrame(()=>{
      if (!controller.signal.aborted && !jumping && current===group && box.scrollTop!==top) stopAtTouch();
      controller.abort();
    });
  }
}
for (const type of ["touchstart","wheel","pointerdown","keydown","scrollend"])
  $("history").addEventListener?.(type,stopJump,{passive:true});
const readingInset=18;
function jumpToMessage(card) {
  const box=$("history");
  jumpHistory(box.scrollTop+card.getBoundingClientRect().top-box.getBoundingClientRect().top-readingInset);
}
function jumpToEnd() { jumpHistory($("history").scrollHeight,true); }
$("latest").onclick = () => {
  if ($("latest").dataset.action==="reply" && latestReply) {
    unseen=false;
    jumpToMessage(latestReply);
  } else jumpToEnd();
};
function replyJump() {
  $("replyStart").hidden = !latestReply || latestReply.offsetHeight+36 <= $("history").clientHeight;
}
$("replyStart").onclick = () => { if (latestReply) jumpToMessage(latestReply); };

let jumpTimer;
function hideMessageJumps() {
  clearTimeout(jumpTimer);
  if (!$("messageJumps").hidden) $("messageJumps").hidden=true;
}
function offerMessageJumps() {
  hideMessageJumps();
  jumpTimer=setTimeout(()=>{
    const box=$("history"), rail=$("messageJumps");
    if (!sid || !loaded || quotaPage || document.hidden || !canFollow() || box.clientHeight<162 ||
        !messageStops.length || box.scrollHeight<=box.clientHeight || (!wideChat() && $("findDialog").open) || drawerOpen) return;
    updateMessageJumps();
    rail.hidden=false;
    jumpTimer=setTimeout(hideMessageJumps,2000);
  },120);
}
function adjacentMessage(previous) {
  const top=$("history").getBoundingClientRect().top+readingInset;
  return previous ? messageStops.findLast(item=>item.getBoundingClientRect().top<top-2) :
    messageStops.find(item=>item.getBoundingClientRect().top>top+2);
}
function updateMessageJumps() {
  const box=$("history"), bounds=box.getBoundingClientRect(), footer=$("replyStart");
  const prev=adjacentMessage(true), next=adjacentMessage(false);
  const target=row=>box.scrollTop+row.getBoundingClientRect().top-bounds.top-readingInset;
  const compact=box.clientHeight<252;
  const first=box.scrollTop>=2 && (!prev || target(prev)>2);
  const footerVisible=prev===latestReply && !footer.hidden && footer.getBoundingClientRect().bottom<=bounds.bottom;
  // Clamp the destinations as the scroller does. The last short message
  // can only scroll to the end, and the first often starts at zero.
  const forward=next && !atBottom() && target(next)<box.scrollHeight-box.clientHeight-2 &&
    !(next===latestReply && $("latest").dataset.action==="reply");
  $("messageJumps").dataset.small=String(compact);
  $("jumpFirst").hidden=!first;
  $("jumpPrevious").hidden=box.scrollTop<2 || (!prev && !compact) || footerVisible;
  $("jumpNext").hidden=!forward;
}
$("jumpFirst").onclick=()=>jumpHistory(0);
$("jumpPrevious").onclick=()=>{
  const row=adjacentMessage(true);
  if (row) jumpToMessage(row); else jumpHistory(0);
};
$("jumpNext").onclick=()=>{
  const row=adjacentMessage(false);
  if (row) jumpToMessage(row); else jumpToEnd();
};
$("jumpBottom").onclick=jumpToEnd;
$("jumpBar").onpointerdown=event=>{
  if (event.target.closest("button:enabled")) clearTimeout(jumpTimer);
};
$("jumpBar").onpointerup=()=>{
  clearTimeout(jumpTimer);
  jumpTimer=setTimeout(hideMessageJumps,2000);
};
$("jumpBar").onpointercancel=hideMessageJumps;
$("jumpBar").onfocusin=()=>clearTimeout(jumpTimer);
$("jumpBar").onfocusout=event=>{
  if (!$("jumpBar").contains(event.relatedTarget)) offerMessageJumps();
};

async function older() {
  if (!sid || !nextPage || busyOlder) return;
  if (renewEntry) return reopen();
  const retryPaused = paused;
  const current = group, cursor = nextPage, history = $("history");
  busyOlder = true; $("earlier").disabled = true; $("earlier").textContent = "正在加载…";
  try {
    const {value} = await api("/api/threads/" + sid + "?cursor=" + encodeURIComponent(cursor));
    if (current !== group || nextPage !== cursor) return;
    const height = history.scrollHeight;
    for (const row of value.turns) if (!turns.has(row.id)) turns.set(row.id, row);
    nextPage = value.next; renderTurns();
    if (!restoreReading()) history.scrollTop += history.scrollHeight - height;
    lastTop = history.scrollTop; latestButton();
    if (retryPaused) manualRefresh();
  } catch (err) {
    if (current === group) {
      if (err.pause || retryPaused) pauseFor(err,older);
      else notice(err.message, () => { notice(); older(); });
    }
  } finally {
    if (current === group) {
      busyOlder = false; $("earlier").disabled = false; $("earlier").textContent = "加载更早消息";
    }
  }
}
let indexedRounds, mapMotion, historyMotion, mapKind="all";
function closeFind() {
  const dialog=$("findDialog");
  if (swipeStart?.map) swipeStart=null;
  mapMotion?.cancel();
  historyMotion?.cancel();
  mapMotion=historyMotion=indexedRounds=null;
  mapKind="all";
  if (dialog.open) dialog.close();
  $("openIndex").ariaExpanded="false";
  $("history").inert=false;
  if ($("history").style?.transform) $("history").style.transform="";
  watchBack();
  delete dialog.dataset.peek;
  if (dialog.style?.transform) dialog.style.transform="";
  dialog.inert=false;
  $("findResults").replaceChildren();
  $("findQuery").value = $("findStatus").textContent = "";
  syncDesktop();
}
function searchCase(text) {
  // Keep UTF-16 offsets stable when a letter such as capital dotted I expands.
  const lower=text.toLocaleLowerCase();
  if (lower.length===text.length) return lower;
  return text.replace(/\p{Lu}/gu,letter=>letter.toLowerCase().slice(0,letter.length));
}
function messageMatch(body,query,map) {
  // Inline formatting splits a visible phrase into multiple DOM text nodes.
  // Build offsets only for the chosen message, without changing its markup or selection.
  const walker=document.createTreeWalker(body,NodeFilter.SHOW_TEXT), runs=[];
  let text="", previous;
  for (let part=walker.nextNode(); part; part=walker.nextNode()) {
    const block=part.parentElement.closest("p,h3,h4,li,blockquote,pre,th,td,dt,dd");
    if (block!==previous && text) text+=" ";
    previous=block;
    runs.push({part,start:text.length});
    text+=part.data;
  }
  let pos=searchCase(map ? text.replace(/\s+/g," ") : text).indexOf(query);
  if (pos<0) return;
  let end=pos+query.length;
  // Map summaries collapse whitespace. Translate the hit back to the original text nodes.
  if (map) for (const gap of text.matchAll(/\s{2,}/g)) {
    if (gap.index>=end) break;
    if (gap.index<pos) pos+=gap[0].length-1;
    end+=gap[0].length-1;
  }
  const first=runs.findLast(run=>run.start<=pos), last=runs.findLast(run=>run.start<end);
  if (pos-first.start>=first.part.length || end-last.start>last.part.length) return;
  const formula=first.part.parentElement.closest(".math-inline,.math-block");
  if (formula) return formula;
  const range=document.createRange();
  range.setStart(first.part,pos-first.start);
  range.setEnd(last.part,end-last.start);
  return range;
}
function locateMessage(card, query) {
  const map=$("findDialog").dataset.mode==="map";
  if (!wideChat() || !map) closeFind();
  const box = $("history"), body = card.querySelector(".message");
  let top = card.getBoundingClientRect().top;
  // Scroll to the matching line even when the reply spans several screens.
  const match=body && query && messageMatch(body,query,map);
  globalThis.CSS?.highlights?.delete("found-text");
  if (match) {
    top=Math.max(top,match.getBoundingClientRect().top-box.clientHeight/3);
    if (match instanceof Range && globalThis.Highlight && CSS.highlights) {
      const highlight=new Highlight(match);
      CSS.highlights.set("found-text",highlight);
      setTimeout(()=>{ if (CSS.highlights.get("found-text")===highlight) CSS.highlights.delete("found-text"); },3000);
    }
  }
  jumpHistory(box.scrollTop+top-box.getBoundingClientRect().top-8);
  card.classList.add("found");
  setTimeout(()=>card.classList.remove("found"),2200);
}
// Only mark the bounded excerpt. Repeated single-character searches can match thousands of times.
function markExcerpt(el,text,query,pos,before,after) {
  const start=Math.max(0,pos-before), end=pos+query.length+after;
  const excerpt=text.slice(start,end), lower=searchCase(excerpt);
  if (start) el.append("…");
  let from=0;
  for (let hit=pos-start; hit>=0; hit=lower.indexOf(query,from)) {
    el.append(excerpt.slice(from,hit),node("mark",excerpt.slice(hit,hit+query.length)));
    from=hit+query.length;
  }
  el.append(excerpt.slice(from)+(text.length>end?"…":""));
}
function findMessages() {
  const query = searchCase($("findQuery").value.trim());
  const results = $("findResults");
  results.replaceChildren();
  $("findOlder").hidden = !nextPage;
  $("findOlder").disabled = busyOlder || offline;
  if (!query || $("findDialog").dataset.mode==="map") {
    renderIndex(results,query.replace(/\s+/g," "));
    return;
  }
  $("findCurrent").hidden=true;
  for (const turn of turns.values()) {
    for (const msg of [...turn.messages].reverse()) {
      const text = messageText(msg);
      if (msg.role === "activity" || !text) continue;
      const pos = searchCase(text).indexOf(query);
      if (pos < 0) continue;
      const hit = node("button","","find-hit");
      const snippet = node("span");
      markExcerpt(snippet,text,query,pos,24,48);
      hit.dataset.key=turn.id+"/"+msg.id;
      hit.append(node("small",msg.questionReplies?.length ? "已回答提问" : msg.role==="user" ? "你" :
        msg.role==="plan" ? "计划" : msg.role==="compaction" ? "上下文" : "Codex"),snippet);
      hit.onclick = () => {
        const card = cards.get(turn.id+"/"+msg.id)?.card;
        if (card) locateMessage(card,query);
        else findMessages();
      };
      results.append(hit);
    }
  }
  $("findStatus").textContent = results.childElementCount ?
    "已加载内容中有 "+results.childElementCount+" 条匹配，点选定位。" : "已加载的消息中没有匹配内容。";
}
// Index only the current conversation's loaded messages, and only while open.
// Follow-ups start new rounds even when they share the same native turn.
function conversationRounds() {
  const rounds=[];
  const anchor=!atBottom() && readingAnchor()?.key;
  let current, last, atAnchor=false, count=0, guides=0, checkpoints=0;
  for (const turn of [...turns.values()].reverse()) {
    let round, started=false;
    for (const msg of turn.messages) {
      const key=turn.id+"/"+msg.id;
      if (key===anchor) atAnchor=true;
      if (msg.role==="activity") continue;
      const text=[messageText(msg),...(msg.files||[])].filter(Boolean).join(" ")
        .replace(/^#{1,6}\s+/gm,"").replaceAll("**","").replace(/\s+/g," ").trim();
      if (msg.role==="compaction") {
        // A checkpoint has its own jump target. It never ends the current question.
        last={key,kind:"checkpoint",title:text,replies:[]};
        rounds.push(last);
        checkpoints++;
      } else {
        const user=msg.role==="user", answer=!!msg.questionReplies?.length;
        if (user || !round) {
          // The thread API keeps steer inputs (including promoted queue items)
          // in the same turn. A structured answer is not another steer input.
          const kind=answer ? "answer" : !user ? "reply" : started ? "guide" : "main";
          if (kind==="guide") guides++;
          if (kind==="main") { count++; started=true; }
          round={key,kind,title:text || "附件",time:updatedLabel(msg.at),replies:[]};
          if (answer) {
            round.title="已回答 · "+msg.questionReplies.map(pair=>pair.question).join(" ");
            round.replies.push({key,text:msg.questionReplies.map(pair=>pair.answer).join(" · ")});
          }
          rounds.push(round);
        } else if (text) round.replies.push({key,text,role:msg.role});
        last=round;
      }
      if (atAnchor && !current) current=last;
    }
  }
  return {rounds,count,guides,checkpoints,current:current || last};
}
function mapSnippet(tag,text,query,pos) {
  const el=node(tag);
  if (pos<0) mathText(el,text.slice(0,160));
  else markExcerpt(el,text,query,pos,tag==="strong"?5:12,120);
  return el;
}
function renderIndex(results,query) {
  const {rounds,current,count,guides,checkpoints}=indexedRounds ??= conversationRounds();
  const map=$("findDialog").dataset.mode==="map";
  const filters=$("mapFilters");
  filters.hidden=!map || !guides;
  if (filters.hidden) mapKind="all";
  $("mapMainCount").textContent=count;
  $("mapGuideCount").textContent=guides;
  for (const button of filters.children) button.setAttribute("aria-pressed",String(button.dataset.kind===mapKind));
  const list=document.createDocumentFragment();
  const rows=mapKind==="all" ? rounds : rounds.filter(row=>row.kind===mapKind);
  for (const row of rows) {
    const q=query ? searchCase(row.title).indexOf(query) : -1;
    // Keep the reply key. Joining adjacent replies can invent a match at their boundary.
    const match=query && row.replies.find(part=>searchCase(part.text).includes(query));
    if (query && q<0 && !match) continue;
    const item=node("button","",query ? "round find-hit" : "round");
    item.type="button";
    item.dataset.key=row.key;
    item.classList.add("map-"+row.kind);
    if (row.kind==="guide") item.append(node("span","引导","guide-label"));
    item.append(mapSnippet("strong",row.title,query,q));
    if (row===current) {
      item.setAttribute("aria-current","true");
      item.append(node("small","当前"));
    } else if (row.time) item.append(node("small",row.time));
    const preview=match || (row.kind==="answer" ? row.replies[0] : row.replies.at(-1));
    if (preview) {
      const reply=mapSnippet("span",preview.text,query,match ? searchCase(match.text).indexOf(query) : -1);
      reply.className="round-reply";
      item.append(reply);
    }
    item.onclick=()=>{
      const card=cards.get(row.key)?.card;
      if (card) locateMessage(card,q>=0 || match?.key===row.key ? query : "");
    };
    if (match && match.key!==row.key) {
      const group=node("div","","round-match"), target=node("button","","map-target");
      group.dataset.key=row.key;
      target.type="button";
      target.dataset.key=match.key;
      const label=match.role==="plan" ? "计划" : "回复";
      target.title="定位"+label+"中的匹配文字";
      target.setAttribute("aria-description",row.title.slice(0,160));
      target.append($("findCurrent").firstElementChild.cloneNode(true),"看"+label);
      target.onclick=()=>{
        const card=cards.get(match.key)?.card;
        if (card) locateMessage(card,query);
      };
      group.append(item,target);
      list.append(group);
    } else list.append(item);
  }
  results.append(list);
  $("findCurrent").hidden=!current || !map;
  const total=rows.length, shown=results.childElementCount;
  $("mapCount").textContent=query ? shown+" / "+total : "";
  $("findStatus").textContent=query ?
    (shown ? "匹配 "+shown+" / "+total+" 项" : "已加载内容中没有匹配项") :
    mapKind==="guide" ? "引导消息 "+guides+" 条" : mapKind==="main" ? "正式消息 "+count+" 条" :
    !count && rounds.length ? "已加载 "+rounds.length+" 项" :
    rounds.length ? "已加载 "+count+" 轮"+(guides?" · "+guides+" 条引导":"")+(checkpoints?" · "+checkpoints+" 处压缩":"") : "暂无可定位的消息";
}
$("mapFilters").onclick=event=>{
  const kind=event.target.closest("button")?.dataset.kind;
  if (!kind || kind===mapKind) return;
  mapKind=kind;
  findMessages();
  revealRound();
};
function revealRound() {
  const list=$("findResults"), selected=list.querySelector('[aria-current="true"]');
  const current=selected?.closest(".round-match") || selected;
  if (!current) { list.scrollTop=0; return; }
  // Keep the previous question visible as a landmark, even on a short screen.
  const previous=current.previousElementSibling;
  const box=list.getBoundingClientRect(), rect=current.getBoundingClientRect();
  const top=previous?.getBoundingClientRect().top ?? rect.top;
  list.scrollTop+=Math.max(top-box.top,rect.bottom-box.bottom);
}
function refreshFind() {
  const list=$("findResults"), top=list.getBoundingClientRect().top;
  const anchor=Array.from(list.children).find(el=>el.getBoundingClientRect().bottom>top);
  const offset=anchor?.getBoundingClientRect().top, focused=document.activeElement?.dataset?.key;
  indexedRounds=null;
  findMessages();
  for (const item of list.children) {
    if (item.dataset.key===anchor?.dataset.key) list.scrollTop+=item.getBoundingClientRect().top-offset;
    if (focused) {
      const buttons=item.matches("button") ? [item] : item.children;
      for (const button of buttons) if (button.dataset.key===focused) button.focus({preventScroll:true});
    }
  }
}
function openFind(directory,peek=false) {
  if (!sid || !loaded || (!directory && menuThread?.id !== sid)) return;
  minimizeReport();
  closeThreadMenu();
  closeDrawer();
  const dialog=$("findDialog");
  if (dialog.open) {
    const same=directory===(dialog.dataset.mode==="map");
    closeFind();
    if (same) return;
  }
  dialog.dataset.mode=directory?"map":"search";
  $("findHeading").textContent=directory?"会话地图":"在会话中查找";
  $("findQuery").placeholder=directory?"搜索会话":"搜索消息和计划";
  if (peek) {
    dialog.inert=true;
    dialog.dataset.peek="";
  } else if (directory) {
    if (wideChat() && editingNote) finishNote();
    if (!wideChat()) placeMap(1);
    showMap();
  } else dialog.showModal();
  findMessages();
  if (directory) revealRound();
  else $("findQuery").focus();
}
// The map shares the conversation's header and draft. Using either returns
// to the same history position without swallowing the original tap.
document.addEventListener("click",event=>{
  const dialog=$("findDialog");
  if (!wideChat() && dialog.open && dialog.dataset.mode==="map" && !dialog.contains(event.target) &&
      !$("openIndex").contains(event.target)) closeFind();
},true);
$("openIndex").onclick = $("mapChat").onclick = () => openFind(true);
// As in the image viewer, Edge can omit the click just after a native pan.
$("openIndex").ontouchend=event=>{
  const point=event.changedTouches[0], start=swipeStart;
  if (!event.cancelable || event.touches.length || !start || start.moving ||
      Math.hypot(start.x-point.clientX,start.y-point.clientY)>9 ||
      !document.elementFromPoint(point.clientX,point.clientY)?.closest("#openIndex")) return;
  event.preventDefault();
  swipeStart=null;
  $("openIndex").click();
};
$("findChat").onclick = () => openFind(false);
$("findQuery").oninput = () => {
  findMessages();
  if ($("findQuery").value.trim()) $("findResults").scrollTop=0;
  else revealRound();
};
$("findCurrent").onclick = () => {
  mapKind="all";
  $("findQuery").value="";
  indexedRounds=null;
  findMessages();
  revealRound();
  $("findResults").querySelector('[aria-current="true"]')?.focus({preventScroll:true});
};
$("findQuery").onkeydown = event => {
  if (event.key === "Enter" && !event.isComposing) $("findResults").querySelector("button")?.click();
};
$("findOlder").onclick = async () => {
  const current = group, before = nextPage;
  $("findOlder").disabled = true;
  $("findStatus").textContent = "正在加载更早的消息…";
  await older();
  if (current !== group || !$("findDialog").open) return;
  $("findOlder").disabled=offline;
  if (before === nextPage) $("findStatus").textContent = "未加载到更早的消息，请检查连接后重试。";
  else if (current===group && $("findDialog").dataset.mode==="map") $("findResults").scrollTop=0;
};
$("findClose").onclick = closeFind;
$("findDialog").onclose = () => { if (!$("findDialog").open) closeFind(); };
$("earlier").onclick = older;
$("history").onscroll = () => {
  const top = $("history").scrollTop;
  if (top!==lastTop) offerMessageJumps();
  if (!jumping && !paused && top < lastTop && top < 28 && !atBottom()) older();
  lastTop = top;
  if (jumping && Math.abs(jumping.target-top)<1) {
    const latest=jumping.latest;
    stopJump();
    if (latest && !atBottom()) return toBottom();
  }
  latestButton();
};
if (globalThis.ResizeObserver) new ResizeObserver(()=>{
  if (!sid || quotaPage || !loaded) return;
  const keep=following && canFollow() && $("history").scrollTop>=lastTop-1;
  replyJump();
  if (keep) toBottom();
  else latestButton();
}).observe($("history"));

// Responses to live requests and ordinary desktop messages have different
// semantics. Never turn a failed native answer or a steer into a queue item.
const responseDrafts = new Map(), responding = new Set();
let actionRows = [], actionPanel = null;

function closeAction(clear = false) {
  closePage("action");
  actionPanel = null;
  $("actionFields").replaceChildren();
  $("actionButtons").replaceChildren();
  if (clear) {
    $("actionContext").textContent = $("actionHint").textContent = $("actionStatus").textContent = "";
    $("actionCards").replaceChildren();
    $("actionCards").hidden = true;
    actionRows = [];
    responseDrafts.clear();
  }
}
$("actionClose").onclick = () => closeAction();

function actionState(message, warn = false) {
  $("actionStatus").textContent = message;
  $("actionStatus").dataset.warn = String(warn);
}

function updateAction() {
  if (!actionPanel) return;
  const {row, values, busy} = actionPanel;
  if (busy) return;
  if (offline || stale || paused) actionPanel.confirm=false;
  const missing = row.questions?.filter(q => q.multiple ? !values[q.key]?.length : !values[q.key]?.trim()).length || 0;
  const unavailable = offline || stale || paused;
  const confirm=actionPanel.confirm;
  for (const button of $("actionButtons").children) {
    button.disabled = !!missing || (button.dataset.mode !== "draft" && unavailable);
    if (button.dataset.mode==="accept") button.textContent=confirm==="accept" ? "确认执行一次" : "允许一次";
    if (button.dataset.mode==="cancel") button.textContent=confirm==="cancel" ? "确认拒绝并中断" : "拒绝并中断本轮";
  }
  if (unavailable) actionState("正在等待重新连接，已保留选择。",true);
  else if (row.kind === "command")
    actionState(confirm==="cancel" ? "再次点击将拒绝命令并中断本轮任务。" :
      confirm==="accept" ? "请再次确认。只对上方这一条命令生效。" :
      row.deny === "cancel" ? "拒绝会同时中断本轮任务。" : "拒绝后，Codex 可以继续尝试其他方式。",!!confirm);
  else actionState(missing ? "已回答 " + (row.questions.length-missing) + " / " + row.questions.length + " 题" :
    row.kind === "native" || row.kind === "phone" || row.sharedReply ? "已选好，提交后将直接答复这个请求。" : "消息将包含问题和你的回答。");
}

function showActionRows(rows) {
  const panel = actionPanel, container = $("actionCards");
  const same = (a,b) => a.fingerprint === b.fingerprint && a.sharedReply === b.sharedReply;
  if (panel && !panel.busy && !rows.some(c => same(c,panel.row))) {
    closeAction();
    notice("该请求已结束或有变化，请核对最新进度。");
  }
  for (const key of responseDrafts.keys()) if (!rows.some(c => c.fingerprint === key)) responseDrafts.delete(key);
  container.hidden = !rows.length;
  if (rows.length === actionRows.length && rows.every((row,i) => same(row,actionRows[i]))) return;
  actionRows = rows;
  container.replaceChildren();
  for (const row of rows) {
    const button = node("button");
    button.type = "button";
    button.dataset.kind = row.kind;
    button.setAttribute("aria-controls","actionDialog");
    const title = row.kind === "command" ? "确认命令" :
      row.questions.length > 1 ? "回答 " + row.questions.length + " 题" : "回答问题";
    button.append(node("strong",title),row.kind === "command" ? node("span",row.command) :
      mathText(node("span"),row.questions[0].title));
    button.onclick = () => openAction(row);
    container.append(button);
  }
}

function questionField(q,index,values) {
  const box = node("fieldset"), legend = mathText(node("legend"),q.title+(q.multiple ? "（可多选）" : ""));
  box.append(legend);
  const selected = values[q.key];
  const custom = node("textarea");
  custom.rows = 2;
  custom.maxLength = 4000;
  custom.placeholder = "输入你的回答";
  custom.setAttribute("aria-label",q.title + " · 自填回答");
  const other = selected !== undefined && !q.options.some(o => o.label === selected);
  custom.hidden = q.options.length > 0 && !other;
  custom.value = other ? selected : "";
  custom.oninput = () => { values[q.key] = custom.value; updateAction(); };
  function option(text,description,free = false) {
    const label = node("label"), input = node("input"), name = mathText(node("span"),text);
    input.type = q.multiple ? "checkbox" : "radio"; input.name = "answer-"+index;
    input.checked = q.multiple ? !!selected?.includes(text) : free ? other : selected === text;
    if (description) name.append(mathText(node("small"),description));
    input.onchange = () => {
      if (q.multiple) {
        const chosen = new Set(values[q.key]);
        if (input.checked) chosen.add(text); else chosen.delete(text);
        values[q.key] = q.options.map(o=>o.label).filter(label=>chosen.has(label));
        updateAction();
        return;
      }
      custom.hidden = !free;
      values[q.key] = free ? custom.value : text;
      updateAction();
      if (free) custom.focus();
    };
    label.append(input,name);
    box.append(label);
  }
  for (const item of q.options) option(item.label,item.description);
  if (q.other) {
    if (q.options.length) option("自己填写","",true);
    box.append(custom);
  }
  return box;
}

function openAction(row) {
  if (readOnly || responding.has(row.fingerprint) || !actionRows.includes(row)) return;
  const values = responseDrafts.get(row.fingerprint) || Object.create(null);
  responseDrafts.set(row.fingerprint,values);
  const panel = actionPanel = {row,values,group,thread:sid,busy:false,confirm:false};
  $("actionTitle").textContent = row.kind === "command" ? "执行一次命令" :
    row.kind === "native" ? "回答原题" : row.kind === "phone" ? "回复当前任务" : "回复桌面提问";
  $("actionContext").textContent = [$("chatProject").textContent,$("title").textContent].filter(Boolean).join(" · ");
  $("actionHint").textContent = row.kind === "command" ? "请逐字核对目录和完整命令。允许后，电脑可以立即执行。" :
    row.kind === "native" ? "直接答复原请求，无需排队。" :
    row.kind === "phone" ? "电脑上的任务正在等你回答，无需排队。回答仅作为文字，不授予操作权限。" :
    row.sharedReply ? "按桌面提问的格式直接发给当前任务，无需等待本轮结束。" :
    canSteer ? "按普通消息回复。引导可补充当前任务，桌面原卡仍需单独处理。" :
      "桌面独立运行。回复将排队，等当前任务结束后送达。原卡仍需在电脑上处理。";
  const fields = $("actionFields"), buttons = $("actionButtons");
  fields.replaceChildren(); buttons.replaceChildren();
  function add(label,mode,style = "") {
    const button = node("button",label,style);
    button.type = "button";
    button.dataset.mode = mode;
    button.onclick = () => submitAction(panel,mode,button);
    buttons.append(button);
    return button;
  }
  if (row.kind === "command") {
    if (row.reason) fields.append(node("h3","申请原因"),node("p",row.reason));
    fields.append(node("h3","工作目录"),node("pre",row.cwd),node("h3","完整命令"),node("pre",row.command));
    if (row.deny === "cancel") add("拒绝并中断本轮","cancel");
    else add("拒绝","decline");
    add("允许一次","accept","primary");
  } else {
    row.questions.forEach((q,i) => fields.append(questionField(q,i,values)));
    if (row.kind === "native") add("提交原题","native","primary");
    else if (row.kind === "phone") add("回复当前任务","phone","primary");
    else if (row.sharedReply) add("回复桌面原题","desktop","primary");
    else {
      add("填入草稿","draft","plain");
      add("排队回复","queue",canSteer ? "" : "primary");
      if (canSteer) add("引导回复","steer","primary");
    }
  }
  updateAction();
  openPage("action");
  $("actionScroll").scrollTop = 0;
}

async function submitAction(panel,mode,button) {
  if (panel !== actionPanel || panel.group !== group || panel.busy || button.disabled || readOnly) return;
  const {row,values,thread} = panel;
  if (mode === "draft") {
    if (sending.has(thread) || pendingId(thread)) return actionState("请先核对上条消息的发送结果。",true);
    const text = row.questions.map(q => q.title + "\n我的回答是 " +
      (q.multiple ? values[q.key].join("、") : values[q.key])).join("\n\n");
    const field = $("text"), next = [field.value,text].filter(Boolean).join("\n\n");
    if ([...next].length > messageLimit) return actionState("合并草稿后超过 16000 字，请缩短回答。",true);
    field.value = next;
    closeAction(); saveDraft(); fitText(); updateComposer(); field.focus();
    sendHint("已追加到草稿，可编辑后发送。");
    return;
  }
  if (stale || paused || offline) return updateAction();
  if ((mode==="accept" || mode==="cancel") && panel.confirm!==mode) {
    panel.confirm=mode;
    updateAction();
    return;
  }
  const command = row.kind === "command";
  panel.busy = true;
  responding.add(row.fingerprint);
  for (const field of $("actionDialog").querySelectorAll("input,textarea,#actionButtons button")) field.disabled = true;
  actionState("正在提交…");
  try {
    const {value} = await api("/api/threads/"+thread+"/respond",{body:{
      fingerprint:row.fingerprint, turn:row.turn, mode:command ? "command" : mode, values:command ? mode : values
    }});
    if (group !== panel.group) return;
    if (panel === actionPanel) closeAction();
    showActionRows(actionRows.filter(c => c.fingerprint !== row.fingerprint));
    const status = value.status;
    if (!command && (status==="accepted" || status==="resolved")) sentMessage(thread);
    notice(status === "resolved" && mode === "phone" ? "电脑上的提问工具已收到回答。" :
      status === "resolved" ? "原请求已结束，请查看后续进度。" :
      status === "submitted" ? "已送出，尚未收到原请求结束回执。请核对进度，勿重复提交。" :
      status !== "accepted" ? "结果未确认，请核对原会话，勿重复提交。" :
      mode === "desktop" ? "已将回答发给当前任务。" :
      mode === "queue" ? "回答已排队。桌面原卡仍需单独处理。" : "已作为引导消息送达。桌面原卡仍需单独处理。");
    followUntil = Date.now()+60000;
  } catch (err) {
    if (group !== panel.group) return;
    if (panel === actionPanel) closeAction();
    notice(err.status === 409 || err.status === 403 || err.status === 400 ? err.message :
      "提交结果尚未确认，请刷新核对原会话。不会自动重发。");
  } finally {
    responding.delete(row.fingerprint);
    if (group === panel.group) { headTag = null; schedule(0); }
  }
}

function showApprovals(rows, thread) {
  const box = $("requests"); box.replaceChildren();
  $("approvalLogin").hidden = true;
  $("approvalState").textContent = rows.length ? "原会话正在等待确认" : "";
  for (const row of rows) {
    const card = document.createElement("article");
    const titles = {"item/commandExecution/requestApproval":"命令审批","item/fileChange/requestApproval":"文件变更审批",
      "item/permissions/requestApproval":"权限审批","mcpServer/elicitation/request":"工具确认",
      "item/plan/requestImplementation":"执行计划","tool/requestUserInput":"需要回答","item/tool/requestUserInput":"需要回答"};
    card.append(node("strong", titles[row.method] || row.method), node("pre", JSON.stringify(row.params, null, 2)));
    const inputs = [];
    function field(key, label, spec, required) {
      const wrapper = row.choices.includes("answer") ? mathText(node("label"),label) : node("label",label);
      const options = spec.enum;
      const control = document.createElement(options ? "select" : "input");
      if (options) {
        control.append(node("option", ""));
        for (const value of options) control.append(node("option", String(value)));
      } else {
        control.type = spec.type === "boolean" ? "checkbox" : ["number","integer"].includes(spec.type) ? "number" : "text";
        if (spec.type === "number") control.step = "any";
      }
      wrapper.append(control); card.append(wrapper); inputs.push({key,control,spec,required});
      return control;
    }
    if (row.choices.includes("answer")) {
      for (const q of row.params.questions || []) {
        const control = field(q.id, q.question || q.header || q.id, {}, true);
        for (const option of Array.isArray(q.options) ? q.options : []) {
          const label = typeof option === "string" ? option : option?.label;
          if (!label || typeof label !== "string") continue;
          const pick = mathText(node("button","","reply-choice"),label);
          pick.type = "button";
          if (option.description) pick.append(mathText(node("small"),option.description));
          pick.onclick = () => { control.value = label; };
          card.append(pick);
        }
      }
    } else if (row.choices.includes("revise")) {
      field("text","修改意见",{},true);
    } else if (row.choices.includes("accept") && row.params.requestedSchema && !row.params.computerUse) {
      const schema = row.params.requestedSchema;
      for (const [key,spec] of Object.entries(schema.properties || {}))
        field(key, spec.title || key, spec, (schema.required || []).includes(key));
    }
    if (!row.choices.length) card.append(node("small", "此请求需在桌面处理"));
    for (const choice of row.choices) {
      const button = node("button", labels[choice]); card.append(button);
      button.onclick = async () => {
        if (readOnly || sid !== thread) return;
        const fields = Object.create(null);
        if (["answer","revise","accept"].includes(choice)) for (const input of inputs) {
          const {control,key,spec,required} = input;
          if (control.type !== "checkbox" && !control.value) {
            if (required) { notice("请填写必填项"); control.focus(); return; }
            continue;
          }
          if (spec.enum) fields[key] = spec.enum[control.selectedIndex - 1];
          else if (control.type === "checkbox") fields[key] = control.checked;
          else if (control.type === "number") fields[key] = Number(control.value);
          else fields[key] = control.value;
        }
        card.querySelectorAll("button").forEach(b => { b.disabled = true; });
        try {
          const {value} = await api("/api/threads/" + thread + "/decide",
            {body:{fingerprint:row.fingerprint, choice, fields}});
          if (sid === thread) notice(value.status === "accepted" ? "原桥已收到决定" : "决定待核对，请勿重复操作");
        } catch (err) { if (sid === thread) notice(err.message + "。请核对审批状态"); }
        if (sid === thread) { approvalTag = null; schedule(0); }
      };
    }
    box.append(card);
  }
}

$("approvalLogin").onsubmit = async event => {
  event.preventDefault();
  if (readOnly || !hasApproval) return;
  const form = event.target;
  try {
    await api("/api/approval-login", {body:{username:form.username.value, password:form.password.value}});
    form.password.value = ""; approvalReady = true; form.hidden = true; schedule(0);
  } catch (err) { notice(err.message); }
};

function stored(thread) {
  try { return localStorage.getItem(pendingKey(thread)) || null; }
  catch { storageBlocked = true; return null; }
}
function pendingId(thread) {
  return submitted.get(thread) || stored(thread);
}

function composerState() {
  const field=$("text"), state=$("compose").dataset;
  state.focused=String(document.activeElement===field && draftTool?.panel!==$("editDialog"));
  state.hasText=String(!!field.value.trim() || noteDrafts.has(sid) || hasSkills(sid));
  state.hasFiles=String(hasFiles(sid));
  state.running=String(!!activeTurn);
  const empty=state.hasText==="false" && state.hasFiles==="false";
  const revising=revisions.has(sid);
  const stop=!revising && empty && canInterruptTurn();
  $("stopReply").hidden=!stop;
  $("send").hidden=stop;
  const dualAction=!revising && !!activeTurn && canSteer && !readOnly && !hasSkills(sid);
  $("steer").hidden=stop || !dualAction;
  $("steerHelp").textContent=empty ? "如何中断" : "桌面引导";
  return dualAction;
}
$("text").onfocus=$("text").onblur=composerState;
function updateComposer() {
  composerState();
  updateAction();
  $("interrupt").disabled = $("stopReply").disabled = !!stoppingTurn || paused || offline || stale || !canInterruptTurn();
  if (readOnly || !sid) return;
  const field = $("text"), busy = sending.has(sid);
  const op = pendingId(sid);
  const isLocked = !!op || busy;
  const revision=revisions.get(sid);
  $("revisionBar").hidden=!revision;
  $("cancelRevision").disabled=isLocked;
  const blocked=revision && (activeTurn || headBase?.queued || !headBase?.turns[0] || revision.reverted);
  const title=revision?.hasAttachments ? "编辑消息 · 保留原附件" : "编辑消息";
  if ($("revisionTitle").textContent!==title) $("revisionTitle").textContent=title;
  const hint=!revision ? "" : revision.reverted ? "原回复和后续消息已移除，新回复未启动。请复制修改后核对会话。" :
    blocked ? "等本轮和排队消息结束后，才能发送修改。" :
    "发送将替换原回复，移除后续消息。文件改动和已执行的命令不会撤销。";
  if ($("revisionHint").textContent!==hint) $("revisionHint").textContent=hint;
  $("copyRevision").disabled=!field.value;
  // Match Python's character count without letting maxlength truncate a paste.
  const text = chatText();
  const size = skillLength(sid,text);
  const tooLong = size > messageLimit;
  offerTextFile(sid,isLocked,tooLong);
  showFiles(sid,isLocked);
  showSkills(sid,isLocked);
  if (isLocked) { closeSuggest(); clearNativeQuote(); }
  showNotes(isLocked);
  if (railOpen || drawerOpen) {
    saveDraft();
    refreshDraftLabel(sid);
  }
  const incomplete=unfinishedNotes(sid);
  field.readOnly = isLocked;
  $("addContent").disabled = $("expandText").disabled = isLocked;
  $("tuneModel").disabled = $("modelButton").disabled = isLocked || !!activeTurn || !!headBase?.queued;
  field.ariaInvalid = String(tooLong);
  $("send").disabled = isLocked || !!blocked || !!incomplete || modelIncomplete(false) || storageBlocked || !loaded || paused || offline || stale || (!text && !hasFiles(sid) && !hasSkills(sid)) || tooLong;
  $("steer").disabled = $("send").disabled || !canSteer || hasSkills(sid);
  $("send").dataset.sending = String(busy);
  $("count").textContent = tooLong ? "超出 " + (size-messageLimit) + " 字" :
    incomplete && !editingNote ? "先补全或移除未完成的注释" : size >= 15000 ? size + " / " + messageLimit : "";
  if (storageBlocked) sendHint("浏览器存储不可用，已暂停发送。请允许此网站存储数据后重试。",true);
}
// One inline tool at a time, in the draft it edits. Keep it outside the
// conversation log so polling and history pagination cannot replace it.
let draftTool=null;
function closeEditing(restore=false) {
  closeSuggest();
  if (!draftTool) return;
  const {panel,trigger,controls}=draftTool;
  draftTool=null;
  watchBack();
  panel.hidden=true;
  trigger.ariaExpanded="false";
  trigger.setAttribute("aria-controls",controls);
  if (trigger===$("addContent") || trigger===$("firstAdd")) trigger.ariaLabel="添加附件和工具";
  if (skillPanel) {
    skillPanel=null;
    $("skillResults").replaceChildren(); $("skillQuery").value="";
  }
  if (modelPanel) {
    const first=modelPanel.create;
    modelPanel=null;
    if (first) createControls(); else updateComposer();
  }
  if (panel===$("editDialog")) fitText();
  if (restore && trigger.isConnected) trigger.focus({preventScroll:true});
}
function toggleTool(id,trigger,first=false) {
  dismissActions();
  if (!first && editingNote) finishNote();
  const panel=$(id), same=draftTool?.panel===panel;
  const keep=!first && canFollow() && atBottom();
  closeEditing();
  if (same) return false;
  draftTool={panel,trigger,first,controls:trigger.getAttribute("aria-controls")};
  watchBack();
  const slot=$(first ? "firstTools" : "chatTools");
  slot.append(panel);
  panel.hidden=false;
  trigger.ariaExpanded="true";
  trigger.setAttribute("aria-controls",id);
  if (trigger===$("addContent") || trigger===$("firstAdd")) trigger.ariaLabel=id==="skillDialog" ? "收起技能列表" : "收起附件和工具";
  if (keep) toBottom();
  if (first) requestAnimationFrame(()=>{
    if (draftTool?.panel===panel) panel.scrollIntoView({block:"nearest"});
  });
  return true;
}
document.addEventListener("click",event=>{
  if (suggestion) {
    if (event.target===suggestion.field || $("skillSuggest").contains(event.target)) return;
    closeSuggest();
  }
  const tool=draftTool;
  if (!tool || tool.panel.contains(event.target) || tool.trigger.contains(event.target)) return;
  if (tool.panel===$("editDialog") && event.target===$("text")) return;
  closeEditing();
},true);
// Let the system handle an open photo, document, map or confirmation first.
// Back and Escape each collapse only the innermost in-page control.
function collapseTop() {
  if ($("findDialog").open && $("findDialog").dataset.mode==="map") {
    closeFind();
    return true;
  }
  if (wideChat() && !taskPage && !inlineAction && !draftTool && !suggestion && desktopTool()==="report" &&
      !document.querySelector("dialog:modal")) {
    minimizeReport();
    return true;
  }
  if (document.querySelector(wideChat() ? "dialog:modal:not(#drawer)" : "dialog[open]:not(#drawer)")) return false;
  if (inlineAction) {
    if (!renaming?.busy) dismissActions(true);
  } else if (drawerOpen) return false;
  else if (suggestion) closeSuggest();
  else if (draftTool) closeEditing(true);
  else if (editingNote && !taskPage && !queuePanel) finishNote(true);
  else if (taskPage) $(taskPage.id+"Close").click();
  else if (queuePanel) $(queuePanel.removing ? "queueKeep" : "queueClose").click();
  else if (revisions.has(sid) && !$("cancelRevision").disabled) $("cancelRevision").click();
  else return false;
  return true;
}
let backWatcher;
function watchBack() {
  if (!globalThis.CloseWatcher) return;
  if (!suggestion && !editingNote && !revisions.has(sid) && !inlineAction && !draftTool && !taskPage && !queuePanel && !$("findDialog").open) {
    backWatcher?.destroy();
    backWatcher=null;
  } else if (!backWatcher) {
    backWatcher=new CloseWatcher();
    backWatcher.onclose=()=>{
      backWatcher=null;
      collapseTop();
      watchBack();
    };
  }
}
document.addEventListener("keydown",event=>{
  if (event.key==="Escape" && !event.isComposing && !event.defaultPrevented && collapseTop()) event.preventDefault();
});
function addTools(first) {
  const trigger=$(first ? "firstAdd" : "addContent");
  if (draftTool?.trigger===trigger) return closeEditing(true);
  if (readOnly || (first ? !creating : !sid) || $(first?"createText":"text").readOnly) return;
  $("chatSkill").disabled=first && (creating.loading || !$("createRoot").value || offline);
  toggleTool("addDialog",trigger,first);
}
$("addContent").onclick=()=>addTools(false);
$("firstAdd").onclick=()=>addTools(true);
function insertPhrase(button,replace) {
  const field = $("text");
  if (draftTool?.panel!==$("addDialog") || field.readOnly || readOnly || !sid) return;
  closeEditing();
  const prefix=replace ? "" : field.value;
  field.value=prefix+(prefix && !prefix.endsWith("\n") ? "\n" : "")+button.textContent;
  field.oninput();
  field.focus({preventScroll:true});
  field.setSelectionRange(field.value.length,field.value.length);
}
$("addDialog").onclick = event=>{
  if (event.target.matches(".quick-text")) insertPhrase(event.target,event.shiftKey);
};
bindHold($("addDialog"),target=>target.closest(".quick-text"),button=>insertPhrase(button,true),false);
$("editLong").onclick = $("expandText").onclick = () => {
  const field = $("text");
  if (!sid || readOnly || field.readOnly) return;
  toggleTool("editDialog",$("expandText"));
  field.focus({preventScroll:true});
};
$("editDone").onclick = () => {
  closeEditing();
  $("text").focus({preventScroll:true});
};
function fitText() {
  const field = $("text");
  if (draftTool?.panel===$("editDialog")) return;
  const near = canFollow() && atBottom();
  field.style.height = "auto";
  field.style.height = field.scrollHeight + "px";
  if (near) toBottom();
  else latestButton();
}
function sendHint(message = "", warning = false, handoff = false) {
  $("sendState").textContent = message;
  $("sendState").dataset.tone = warning ? "warn" : "";
  $("sendState").dataset.handoff = String(handoff);
}
function pendingState() {
  $("unlock").hidden = true;
  sendHint(sending.has(sid) ? "正在发送…" : pendingId(sid) ? "正在核对上次提交…" : "");
  updateComposer();
}
$("text").oninput = event => {
  if (!storageBlocked && !pendingId(sid)) sendHint();
  updateComposer(); fitText();
  suggestSkills(sid,event);
};
$("text").onkeydown = event => {
  if (skillKey(event)) return;
  if (draftTool?.panel===$("editDialog")) return;
  if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.isComposing && !$("send").disabled) {
    event.preventDefault();
    if (event.shiftKey && ($("steer").hidden || $("steer").disabled)) return;
    $("compose").requestSubmit(event.shiftKey ? $("steer") : $("send"));
  }
};

function clearPending(thread, op) {
  if (pendingId(thread) !== op) return false;
  try { if (stored(thread) === op) localStorage.removeItem(pendingKey(thread)); }
  catch { storageBlocked = true; return false; }
  submitted.delete(thread);
  if (thread==="new") filingNew=null;
  return true;
}

// A removed model or speed must not silently fall back to the first option.
const unavailableModel=Object.freeze({});
function modelControls(first,choice,live) {
  const button=$(first ? "createModel" : "modelButton"), tune=$(first ? "firstTune" : "tuneModel");
  const selected=choice && options.find(item=>item.id===choice.model);
  const name=choice===unavailableModel ? "请重新选择模型" : choice ? selected?.name || choice.model :
    first ? "桌面默认" : desktopModel || "选择模型";
  const effort=choice ? choice.effort : first ? "" : desktopEffort;
  const speed=choice?.tier && (tiers[choice.tier] || selected?.tiers.find(t=>t.id===choice.tier)?.name || choice.tier);
  const value=[efforts[effort] || effort,speed].filter(Boolean).join(" · ");
  const label=(live && !choice ? "漫游终端 · " : "")+name;
  (first ? $("createModelValue") : button).textContent=label;
  button.dataset.live=String(live);
  button.title=label+(button.disabled ? "" : " · 选择模型");
  tune.hidden=button.hidden || choice===unavailableModel || (!first && (!!activeTurn || !!headBase?.queued));
  tune.disabled=button.disabled;
  tune.dataset.live=String(!!choice);
  $(first ? "firstTuneValue" : "tuneValue").textContent=value || "参数";
  tune.title="思考强度和速度 · "+(value || "参数");
  tune.ariaLabel=tune.title;
}

function showRunningModel(turn) {
  const info=$("runningModel"), current=turn?.modelSettings;
  // Older bridges only know the thread defaults. Never infer a speed from the draft.
  const name=current?.model || desktopModel, effort=current ? current.effort : desktopEffort;
  info.hidden=readOnly || !activeTurn || !name;
  if (info.hidden) return;
  const level=efforts[effort] || effort || "强度未知";
  const fast=tiers[current?.tier];
  const speed=fast || (["standard","default"].includes(current?.tier) ? "标准" : "速度未知");
  $("runningName").textContent=current ? name : "会话设置 · "+name;
  $("runningEffort").textContent=level;
  $("runningSpeed").textContent=speed;
  $("runningSpeed").dataset.fast=String(!!fast);
  info.ariaLabel=(current ? "本轮模型 " : "会话设置 ")+name+"，思考强度 "+level+"，"+speed;
}

function modelLabel() {
  const revising = revisions.has(sid);
  const queueAction = !revising && (!!activeTurn || !!headBase?.queued);
  const choice = queueAction ? null : selections.get(sid);
  const live = !!liveAfter || !!choice;
  const dualAction = composerState();
  $("steer").classList?.toggle("primary", dualAction);
  $("steer").title = "引导当前任务 (Ctrl / ⌘ + Shift + Enter)";
  $("steerHelp").hidden = revising || !activeTurn || readOnly || canSteer || hasSkills(sid);
  if ((draftTool?.panel===$("steerDialog") && $("steerHelp").hidden) ||
      (draftTool?.panel===$("desktopSwitch") && (draftTool.trigger.hidden || draftTool.turn!==activeTurn))) closeEditing();
  $("send").classList?.toggle("primary", !dualAction);
  $("send").title = (revising ? "发送修改并替换原回复" : queueAction ? "排队" : live ? "发送" : "发送，必要时在电脑打开此会话") + " (Ctrl / ⌘ + Enter)";
  if ($("send").classList?.contains && $("send").classList.contains("queue-action") !== queueAction) {
    $("send").classList.toggle("queue-action",queueAction);
    if (queueAction) $("send").textContent="排队";
    else $("send").innerHTML='<svg aria-hidden="true"><use href="#i-send"/></svg>';
  }
  $("send").ariaLabel=revising?"发送修改并替换原回复":queueAction?"排队":"发送";
  $("modelButton").hidden = readOnly || !!activeTurn || !(desktopModel || liveAvailable || choice);
  modelControls(false,choice,live);
  $("desktopHint").hidden=revising || queueAction || live || !liveAvailable;
  $("text").ariaLabel=revising ? "编辑消息" : "后续消息";
  $("text").placeholder = revising ? "编辑消息…" : queueAction ? dualAction ? "引导或排队…" : "输入排队消息…" :
    live || liveAvailable ? "输入消息…" : "输入后续消息…";
}
function panelSelection(panel) {
  return panel.create ? newSelection : selections.get(panel.thread);
}
function modelIncomplete(first) {
  if (first ? pendingId("new") : activeTurn || headBase?.queued) return false;
  const choice=first ? newSelection : selections.get(sid);
  return choice===unavailableModel || !!(choice && modelPanel?.loading && !!modelPanel.create===first);
}
function radioRow(name,value,label,checked=false) {
  const row=node("label"), input=node("input");
  input.type="radio";
  input.name=name;
  input.value=value;
  input.checked=checked;
  row.append(input,node("span",label));
  return row;
}
function modelFields() {
  const id=$("modelChoice").querySelector("input:checked")?.value;
  const model=options.find(item=>item.id===id);
  const effort=$("effortChoice"), tier=$("tierChoice");
  modelPanel.current=id;
  effort.replaceChildren();
  tier.replaceChildren();
  $("modelFields").hidden=!model || !modelPanel.tune || (model.efforts.length===1 && !model.tiers.length);
  $("modelChoice").hidden=!!model && modelPanel.tune;
  if (!model) return;
  const prior=panelSelection(modelPanel);
  const selected=prior?.model===id ? prior :
    !modelPanel.create && desktopModel===id ? {effort:desktopEffort} : {};
  const level=model.efforts.includes(selected.effort) ? selected.effort :
    model.efforts.includes(model.default) ? model.default : model.efforts[0];
  effort.replaceChildren(...model.efforts.map(value=>radioRow("effort",value,efforts[value]||value,value===level)));
  tier.replaceChildren(radioRow("tier","","标准",!selected.tier),
    ...model.tiers.map(t=>radioRow("tier",t.id,tiers[t.id]||t.name,t.id===selected.tier)));
  effort.parentElement.hidden=model.efforts.length===1;
  tier.parentElement.hidden=!model.tiers.length;
}
// Reflect the desktop's current model without opting into an override.
function markModel(panel) {
  const prior=panelSelection(panel), list=$("modelChoice");
  const id=prior ? prior.model : panel.create ? options.find(m=>m.isDefault)?.id : desktopModel;
  for (const input of list.querySelectorAll("input")) input.checked=input.value===id;
  modelFields();
  const row=list.querySelector("input:checked")?.parentElement;
  list.scrollTop=row?.offsetHeight ? row.offsetTop-Math.floor(list.clientHeight/row.offsetHeight/2)*row.offsetHeight : 0;
}
function fitModels() {
  const dialog=$("modelDialog");
  if (modelPanel.create) {
    const button=$("createSubmit"), page=$("createDialog");
    const fits=button.getBoundingClientRect().bottom-dialog.getBoundingClientRect().top
      < page.clientHeight-page.querySelector(".viewer-head").offsetHeight;
    (fits ? button : dialog).scrollIntoView({block:"nearest"});
  } else {
    // Short viewports may have to scroll the outer chat, never the transcript.
    const chat=$("chat");
    if (chat.scrollHeight>chat.clientHeight) {
      const room=dialog.getBoundingClientRect().top-chat.getBoundingClientRect().top-4;
      chat.scrollTop+=Math.max(0,room);
    }
  }
}
function showModels() {
  const panel=modelPanel, choice=panelSelection(panel);
  const keep=!panel.create && following && canFollow() && $("history").scrollTop>=lastTop-1;
  const live=panel.create ? newLive : !!liveAfter;
  $("modelLive").checked=live;
  $("liveOption").hidden=panel.tune || (!live && (!$("showLive").checked || !!choice || !(panel.create || panel.after)));
  $("modelReset").hidden=!choice && !live;
  $("modelRetry").hidden=!panel.error;
  $("modelNote").textContent=panel.error || (panel.loading ? "正在读取电脑可用模型…" :
    choice===unavailableModel ? "原模型、思考强度或速度已不可用，请重新选择。" :
    panel.tune && !panel.current ? "请先选择一个模型。" :
    panel.tune && $("modelFields").hidden ? "当前模型只有一种强度和速度。" :
    live ? "沿用当前模型，不切换电脑会话。" :
    choice?.tier ? "仅下一条，快速档消耗可能更高。" : choice ? "仅用于下一条消息" : "");
  if (panel.create) createControls(); else updateComposer();
  if (!panel.loading) fitModels();
  if (keep) toBottom();
}
function applyModel(choice,live=false) {
  const panel=modelPanel;
  if (readOnly || !panel || panel.group!==group) return;
  if (panel.create) {
    if (creating!==panel.create || creating.busy || pendingId("new")) return;
    newSelection=choice;
    newLive=live;
  } else {
    if (!sid || sid!==panel.thread || activeTurn || headBase?.queued || pendingId(sid) ||
        sending.has(sid) || (live && (!liveAvailable || liveAvailable!==panel.after))) return;
    liveAfter=live ? panel.after : "";
    if (choice) selections.set(sid,choice);
    else selections.delete(sid);
    modelLabel();
  }
  if (!choice || choice===unavailableModel) markModel(panel);
  showModels();
}
async function loadModels() {
  const panel=modelPanel;
  if (!panel || panel.loading) return;
  panel.loading=true;
  panel.error="";
  showModels();
  try {
    const {value}=await api("/api/models");
    if (panel!==modelPanel || panel.group!==group) return;
    if (!Array.isArray(value.models)) throw Error("未能读取模型列表。");
    options=value.models;
    $("modelChoice").replaceChildren(...options.map(item=>radioRow("model",item.id,item.name)));
    if (!options.length) panel.error="电脑暂无可用模型。";
    const prior=panelSelection(panel);
    const item=options.find(m=>m.id===prior?.model);
    if (prior && (!item?.efforts.includes(prior.effort) ||
        (prior.tier && !item.tiers.some(t=>t.id===prior.tier)))) applyModel(unavailableModel);
    else markModel(panel);
  } catch(err) {
    panel.error=err.message || "无法读取模型。";
  } finally {
    panel.loading=false;
    if (panel===modelPanel) showModels();
  }
}
function finishModel() {
  const field=modelPanel?.returnTo;
  closeEditing(!field);
  if (field) field.focus({preventScroll:true});
}
$("modelDialog").onkeydown=event=>{
  // Enter on a radio inside the composer would otherwise submit the draft.
  if (event.key!=="Enter" || event.isComposing || !event.target.matches("input")) return;
  event.preventDefault();
  if (!event.repeat) event.target.click();
};
$("modelChoice").onclick=event=>{
  if (event.target.name!=="model" || !modelPanel) return;
  // Re-selecting the current model dismisses the list without opting into a
  // custom send. Native arrow keys still move between the choices.
  if (modelPanel.current===event.target.value) finishModel();
  else modelPanel.dismiss=event.detail>0;
};
$("modelChoice").onchange=$("effortChoice").onchange=$("tierChoice").onchange=event=>{
  const panel=modelPanel;
  if (!panel) return;
  const change=event.target.name==="model";
  if (change) modelFields();
  const model=panel.current, effort=$("effortChoice").querySelector("input:checked")?.value;
  const tier=$("tierChoice").querySelector("input:checked")?.value || null;
  if (!model || !effort) return;
  applyModel({model,effort,tier});
  if (change && panel.dismiss && !panel.tune && modelPanel===panel) finishModel();
};
$("modelLive").onchange=()=>applyModel(null,$("modelLive").checked);
$("modelReset").onclick=()=>applyModel(null);
$("modelRetry").onclick=loadModels;
$("modelButton").onclick=()=>{ if (sid && !pendingId(sid)) openModels(); };
$("tuneModel").onclick=()=>{ if (sid && !pendingId(sid)) openModels(null,true); };
$("firstTune").onclick=()=>{ if (creating && !creating.busy && !pendingId("new")) openModels(creating,true); };
for (const id of ["modelButton","tuneModel","createModel","firstTune"]) {
  $(id).onpointerdown=event=>{
    const button=event.currentTarget;
    button.resumeEditor=document.activeElement===($("modelButton")===button || $("tuneModel")===button ? $("text") : $("createText"));
  };
}
function openModels(create=null,tune=false) {
  const button=create ? $(tune?"firstTune":"createModel") : $(tune?"tuneModel":"modelButton");
  if (readOnly || button.disabled || !toggleTool("modelDialog",button,!!create)) return;
  const returnTo=button.resumeEditor ? $(create?"createText":"text") : null;
  button.resumeEditor=false;
  modelPanel={group,thread:sid,create,after:liveAvailable,tune,returnTo};
  $("modelChoice").replaceChildren();
  $("modelFields").hidden=true;
  loadModels();
}
function sentMessage(thread) {
  const row=threads.get(thread);
  // Make the drawer usable immediately. The next list supplies the durable
  // receipt time from the computer, even for messages still in the queue.
  if (row && listLoaded) {
    row.sortAt=Math.max(row.sortAt || 0,Date.now()/1000);
    if (drawerOrder()==="updatedAt") reorderList(drawerScroll().scrollTop);
  }
  scheduleList(0);
}
function accepted(thread, op, confirmation = "已交给原会话。", desktop = "") {
  const own = submitted.get(thread) === op;
  if (!clearPending(thread,op)) return;
  if (own) { finishDraft(thread); sentMessage(thread); }
  else scheduleList(0);
  if (sid !== thread) {
    if (logged && !sid && listLoaded) renderList();
    else if (logged && listLoaded) refreshDraftLabel(thread);
    return;
  }
  if (own) liveAfter = "";
  modelLabel();
  $("unlock").hidden = true;
  const handoff = {requested:"已请求电脑打开原会话。",failed:"电脑未能打开原会话。消息已排队，请点「在电脑打开」，无需重发。",
    queued:"消息已排队，请留意队列。"}[desktop];
  sendHint(own ? handoff || confirmation : "已核对上次提交。",own && desktop==="failed",own && !!handoff);
  updateComposer(); fitText();
}

function reverted(thread, op) {
  if (!clearPending(thread,op)) return;
  const revision=revisions.get(thread);
  if (revision) revision.reverted=true;
  if (thread===sid) {
    $("unlock").hidden=true;
    sendHint(revision ? "" : "原回复和后续消息已移除，新回复未启动。请先核对原会话。",true);
    updateComposer();
  }
}

async function reconcile(thread, op) {
  const current = group;
  const {value} = await api("/api/threads/" + thread + "/receipt?id=" + encodeURIComponent(op));
  if (current !== group || pendingId(thread) !== op) return;
  if (value.status === "accepted") accepted(thread,op);
  else if (value.status === "reverted") reverted(thread,op);
  else {
    sendHint("提交待确认，请先核对原会话，避免重复发送。",true);
    $("unlock").hidden = sending.has(thread);
    updateComposer();
  }
}

$("unlock").onclick = () => {
  if (readOnly || !sid || sending.has(sid)) return;
  const op = pendingId(sid);
  if (op && confirm("已核对电脑或原会话记录？解除后不会自动重发。")) {
    clearPending(sid,op); pendingState();
  }
};

function submissionId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  // Plain HTTP on a private address has getRandomValues, but no randomUUID.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes,b=>b.toString(16).padStart(2,"0")).join("");
  return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join("-");
}

$("compose").onsubmit = async event => {
  if (modelIncomplete(false)) { event.preventDefault(); return; }
  closeEditing();
  event.preventDefault();
  const steer = event.submitter === $("steer");
  if (steer && (!activeTurn || !canSteer || hasSkills(sid))) {
    sendHint("当前任务不能从手机引导，草稿已保留。",true);
    return;
  }
  const thread = sid, text = chatText();
  if (readOnly || !thread || !loaded || unfinishedNotes(thread) || (!text && !hasFiles(thread) && !hasSkills(thread)) || skillLength(thread,text) > messageLimit || paused || offline || stale ||
      sending.has(thread) || pendingId(thread) || storageBlocked) return;
  const revision=revisions.get(thread);
  let edit;
  if (revision) {
    const latest=headBase?.turns[0]?.id;
    if (!latest || steer || activeTurn || headBase.queued || revision.reverted) return;
    if (revision.latest!==latest && revision.confirmed!==latest) {
      const dialog=$("revisionDialog");
      dialog.edit=revision;
      dialog.latest=latest;
      dialog.showModal();
      return;
    }
    edit={turn:revision.turn,item:revision.item,token:revision.token,latest};
  }
  let op;
  try {
    op = submissionId();
    localStorage.setItem(pendingKey(thread), op);
  } catch {
    storageBlocked = true; updateComposer(); return;
  }
  if (stored(thread) !== op) { pendingState(); return; }
  submitted.set(thread,op);
  unchanged = 0; followUntil = Date.now() + 60000;
  sending.add(thread); pendingState();
  const queueOnly = !steer && (!!activeTurn || !!headBase?.queued);
  const confirmation = edit ? "消息已更新。" : steer ? "已引导当前任务。" : activeTurn ? "已排队，当前任务结束后执行。" :
    queueOnly ? "已加入原队列。" :
    liveAfter || selections.has(thread) ? "本轮已启动，运行中可引导。" : "已交给原会话。";
  try {
    // Bind steering to the turn the user tapped, even if it ends during upload.
    const body = {id:op,text,edit,skills:skillIds(thread),selection:activeTurn || queueOnly ? undefined : selections.get(thread),
      steer:steer ? activeTurn : undefined,liveAfter:!edit && !activeTurn && liveAfter || undefined,
      queueOnly:queueOnly || undefined};
    if (hasFiles(thread)) body.attachments = await uploadFiles(thread);
    const {value} = await api("/api/threads/" + thread + "/send",{body});
    if (value.status === "reverted") reverted(thread,op);
    else if (value.status === "accepted") {
      if (sid === thread && value.desktop) quickSyncUntil = Date.now()+2800;
      else if (sid === thread && (edit || steer || liveAfter || selections.has(thread))) quickSyncUntil = Date.now()+1800;
      accepted(thread,op,confirmation,value.desktop);
    }
  } catch (err) {
    // Only an explicit rejection before dispatch releases a saved submission.
    if (err.notSent || [400,401,403,404].includes(err.status)) {
      clearPending(thread,op);
      if (sid === thread) sendHint(err.message,true);
      else if (logged && listLoaded) refreshDraftLabel(thread);
    } else if (sid === thread) {
      sendHint("送达情况待核对，恢复连接后将自动查回执。",true);
    }
    if (sid === thread && err.pause) pauseFor(err);
  } finally {
    sending.delete(thread);
    if (sid === thread) { updateComposer(); schedule(0); }
  }
};

window.addEventListener("storage", event => {
  if (logged && (event.key===drawerKey || event.key===null)) {
    shelf=readShelf();
    if (!$("threadMenu").hidden) closeThreadMenu();
    if (!$("replySheet").hidden && drawerOpen) closeReply();
    if (sid) renderList();
  }
  if (event.key === null || event.key.startsWith(ignoredPrefix)) {
    if (event.key === null) temporaryIgnores.clear();
    else temporaryIgnores.delete(event.key.slice(ignoredPrefix.length));
    refreshInterruption();
  }
  if (event.key===showLiveKey || event.key===null) {
    $("showLive").checked=event.newValue==="on";
    if (modelPanel) showModels();
  }
  if (event.key === saverKey || event.key === null) { saving = event.newValue !== "off"; networkChanged(); }
  if (creating && !creating.busy && event.key === pendingKey("new")) {
    if (creating.waiting && !pendingId("new")) newDialog(creating.project);
    else createControls();
  }
  if (sid && !readOnly && event.key === pendingKey(sid)) {
    pendingState();
    schedule(0);
  } else if (logged && !readOnly && listLoaded && event.key?.startsWith(pendingPrefix)) {
    const thread=event.key.slice(pendingPrefix.length);
    if (threads.has(thread)) refreshDraftLabel(thread);
  }
});

function schedule(ms) {
  clearTimeout(timer);
  if (quotaPage || offline || paused || !logged || !sid || document.hidden) return;
  if (headBusy) { if (!ms) refreshAgain = true; return; }
  timer = setTimeout(refresh, ms);
}

function progress(text, tone = "") {
  if ($("progress").textContent !== text) $("progress").textContent = text;
  $("progress").dataset.tone = tone;
  if (drawerOpen || railOpen) updateDrawerAlert();
}
function pauseFor(err, retry = manualRefresh) {
  paused = true; stale = true; clearTimeout(timer);
  progress("同步已暂停","warn");
  notice(err.message, retry); updateComposer();
}
function manualRefresh() {
  if (renewEntry) return reopen();
  paused = false; offline = false; failures = 0; unchanged = 0; storageBlocked = false;
  if (!sid) {
    if (location.hash) window.history.replaceState(null,"",location.pathname);
    listLoaded=false;
    return openHome();
  }
  networkChanged(true);
  $("refresh").dataset.refreshing="true";
  notice(); schedule(0); scheduleList(0);
}
$("refresh").onclick = manualRefresh;
function closeQueueDialogs() {
  $("queueDialog").hidden=true;
  queuePanel = null;
  watchBack();
  $("queueEdit").value = "";
  $("queueNote").textContent = "";
}
function queueButtons() {
  if (!queuePanel) return;
  const {item,index,total,order,changed} = queuePanel;
  const text = $("queueEdit").value, dirty = text !== item.text;
  const skillLost=item.skillPrefix && text!==item.skillPrefix && !text.startsWith(item.skillPrefix+" ");
  const invalid = !text.trim() || [...text].length > messageLimit || !!skillLost;
  const busy = queueBusy.has(sid);
  const locked = busy || changed || stale || paused || offline;
  if (locked) queuePanel.removing=false;
  const removing=!!queuePanel.removing;
  $("queueEdit").readOnly = busy || removing;
  $("queueActions").hidden=removing;
  $("queueRemove").hidden=!removing;
  $("queueClose").disabled = busy;
  $("queueSave").disabled = locked || !dirty || invalid;
  $("queueDelete").disabled = locked;
  $("queueUp").hidden = $("queueDown").hidden = !order || total < 2;
  $("queueUp").disabled = locked || dirty || index === 0;
  $("queueDown").disabled = locked || dirty || index === total-1;
  $("queueNote").textContent = removing ? "同时删除电脑和手机队列中的这条消息？" : changed ? "队列已变化。请复制需要保留的内容，关闭后重新打开。" :
    busy ? "正在更新队列…" : skillLost ? "请保留开头的技能名称，或删除这条消息后重新选择。" : invalid ? "请输入 1 至 16000 字。" :
    locked ? "连接已暂停，恢复后再修改。" : dirty ? "保存后，电脑上的排队消息也会更新。" :
    "当前任务结束后按顺序执行。";
}
function editQueued(item,index,total,order) {
  if (queueBusy.has(sid) || readOnly || !item.editable) return;
  closeEditing();
  dismissActions();
  queuePanel = {item,index,total,order,changed:false};
  watchBack();
  $("queueTitle").textContent = "排队消息 · 第 " + (index+1) + " 条" + (item.attachments ? " · "+item.attachments+" 个附件" : "");
  $("queueEdit").value = item.text;
  queueButtons();
  $("queueDialog").hidden=false;
  $("queueDialog").scrollTop=0;
  $("queueClose").focus({preventScroll:true});
}
$("queueClose").onclick = () => {
  if (queueBusy.has(sid)) return;
  const index=queuePanel?.index;
  closeQueueDialogs();
  ($("queueRows").children[index]?.querySelector(".queue-preview") || $("queueToggle")).focus({preventScroll:true});
};
$("queueDelete").onclick=()=>{
  if (!queuePanel || $("queueDelete").disabled) return;
  queuePanel.removing=true;
  queueButtons();
  $("queueKeep").focus();
};
$("queueKeep").onclick=()=>{
  if (!queuePanel) return;
  queuePanel.removing=false;
  queueButtons();
  $("queueDelete").focus();
};
$("queueEdit").oninput = queueButtons;
for (const [id,action] of [["queueSave","edit"],["queueConfirm","delete"],["queueUp","up"],["queueDown","down"]]) {
  $(id).onclick = () => {
    if (!queuePanel || $(id).disabled) return;
    if ((action==="delete")!==!!queuePanel.removing || queuePanel.changed) return;
    updateQueue(queuePanel.item,action);
  };
}
async function updateQueue(item,action,turn) {
  const thread = sid, current = group, guide = action === "guide";
  if (!thread || !loaded || readOnly || queueBusy.has(thread)) return;
  if (stale || paused || offline) return notice("连接已暂停，请先刷新队列。");
  if (guide && (!turn || !canSteer || turn !== activeTurn)) return notice("当前任务已变化，请刷新。");
  const body = {queued:item.id,client:item.client,revision:item.revision};
  if (guide) body.turn = turn;
  else {
    body.action = action;
    if (action === "edit") body.text = $("queueEdit").value;
    if (action === "up" || action === "down") body.order = queuePanel.order;
  }
  queueBusy.add(thread); queueButtons();
  $("queueRows").inert = true;
  $("queueRows").ariaBusy = "true";
  let error = "";
  try {
    const result = await api("/api/threads/"+thread+(guide ? "/guide" : "/queue"),{body});
    if (current !== group) return;
    if (guide) quickSyncUntil = Date.now()+1800;
    if (!guide) closeQueueDialogs();
    const message = {guide:"已引导当前任务。",edit:"排队消息已更新。",delete:"已从队列删除。",up:"已上移。",down:"已下移。"};
    notice(result.value.status === "accepted" ? message[action] : result.value.status === "checkQueue" ?
      "已引导，移出队列未确认。请核对队列，避免重复执行。" : "请核对原会话，不要重复引导。");
  } catch (err) {
    error = err.message;
    if (current === group && guide) notice(error);
  } finally {
    queueBusy.delete(thread);
    if (thread === sid) {
      $("queueRows").inert = false;
      $("queueRows").ariaBusy = "false";
      if (error && current === group && !guide) {
        queueButtons();
        $("queueNote").textContent = error;
      }
      unchanged = 0; schedule(0);
    }
  }
}
function foldQueue() {
  $("queueRows").hidden = queueFolded;
  $("queueToggle").ariaExpanded = String(!queueFolded);
  $("queueLabel").textContent = queueFolded ? "展开" : "收起";
  $("queueNext").hidden = !queueFolded || !$("queueNext").textContent;
}
$("queueToggle").onclick = () => { queueFolded = !queueFolded; foldQueue(); };
function showQueue(page,running) {
  // Rich desktop requests stay opaque in the queue. A skill prefix can
  // otherwise expose the serialized annotation block in an editable field.
  const rows = $("queueRows"), items = (page.queueItems || []).map(item=>{
    if (!item.skillPrefix || !item.text.startsWith(item.skillPrefix+" · ") ||
        !/^ · \d+ 条注释\n# Response annotations:\n/.test(item.text.slice(item.skillPrefix.length))) return item;
    return {...item,editable:false,text:item.skillPrefix+" · 含注释，请在电脑上查看"};
  });
  $("queue").hidden = !page.queued;
  $("queueToggle").disabled = $("queueLabel").hidden = readOnly || !items.length;
  $("awaken").hidden = readOnly || !page.queued || running;
  $("queueText").textContent = items.length ? (running ? "排队中 · " : "已排队，等待启动 · ") + items.length + (page.queueOrder===null ? "+" : "") :
    running ? "有后续消息正在排队。" : "已排队，等待启动。";
  if (!page.queued || !items.length) queueFolded = true;
  const first = items[0];
  $("queueNext").textContent = !readOnly && first && running ?
    (first.attachments ? "〔"+first.attachments+" 个附件〕" : "") + first.text : "";
  foldQueue();
  if (queuePanel && !queueBusy.has(sid)) {
    const same = items.find(i=>i.id===queuePanel.item.id);
    queuePanel.changed = !same || same.revision!==queuePanel.item.revision ||
      same.client!==queuePanel.item.client || page.queueOrder!==queuePanel.order;
    queueButtons();
  }
  rows.replaceChildren();
  rows.inert = queueBusy.has(sid);
  if (readOnly) return;
  items.forEach((item,index) => {
    const line = node("div"), turn = activeTurn;
    line.append(node("small",String(index+1)));
    const summary = node(item.editable ? "button" : "span","","queue-preview");
    summary.append(node("span",(item.attachments ? "〔"+item.attachments+" 个附件〕" : "")+item.text));
    if (item.editable) {
      summary.ariaLabel = "编辑第 " + (index+1) + " 条排队消息，" + item.text.slice(0,60);
      summary.setAttribute("aria-controls","queueDialog");
      summary.onclick = () => editQueued(item,index,items.length,page.queueOrder);
    }
    line.append(summary);
    if (turn && canSteer && item.editable && !item.skillPrefix) {
      const guide = node("button","引导","guide-action");
      guide.onclick = () => updateQueue(item,"guide",turn);
      line.append(guide);
    }
    rows.append(line);
  });
}
function showComputerApproval(page) {
  const note = page?.approvalNotice;
  const visible = !!page?.desktopApproval && !readOnly;
  $("computerApproval").hidden = !visible;
  $("approvalTitle").textContent = !visible ? "" : note?.confirmed === false ? "已请求电脑审批" : "等待电脑审批";
  $("approvalReason").textContent = !visible ? "" : note?.approvalDisabled ? approvalOff : note?.reason || "";
  $("approvalAge").textContent = "";
}
function showHead(page) {
  const history = $("history"), previous = $("messages").lastElementChild;
  const near = !loaded || (canFollow() && atBottom()), first = !loaded;
  const anchor=!near && !jumping && readingAnchor();
  const currentRow = threads.get(sid);
  const oldKey=currentRow && JSON.stringify(drawerRowKey(currentRow));
  if (page.title) {
    $("title").textContent = page.title;
    if (currentRow) currentRow.title = page.title;
  }
  $("chatMenu").hidden = !page.title;
  $("openIndex").disabled = false;
  mergeHead(page);
  loaded = true;
  if (first) {
    if (openingSince) {
      window.history.replaceState(null,"");
      openingSince = 0;
    }
    rememberThread(sid);
    resumeFallback=null;
  }
  const latest = page.turns[0];
  const previousTurn=activeTurn;
  activeTurn = latest && (latest.status==="inProgress" || page.desktopApproval) ? latest.id : "";
  if (previousTurn!==activeTurn && $("notice").textContent===interruptProgress) notice();
  const available = page.canStartLive && !page.queued && !activeTurn ? latest?.id || "" : "";
  if (available !== liveAvailable) {
    if (modelPanel && !modelPanel.create) closeEditing();
    if (liveAfter && !sending.has(sid)) sendHint("会话已变化，请重新确认发送方式。",true);
    liveAfter = "";
    liveAvailable = available;
  }
  if ((activeTurn || page.queued) && modelPanel && !modelPanel.create) closeEditing();
  canSteer = page.canSteer === true;
  updateInterrupt();
  const modelChanged=desktopModel!==(page.model||"") || desktopEffort!==(page.effort||"");
  desktopModel=page.model||""; desktopEffort=page.effort||"";
  showRunningModel(latest);
  modelLabel();
  if (modelChanged && modelPanel && !modelPanel.create && !modelPanel.loading && !selections.has(sid)) {
    markModel(modelPanel);
    showModels();
  }
  $("continuous").hidden = !page.continuous || (!readOnly && !!activeTurn && latest.modelSettings?.effort==="persistent");
  const pending = page.actions || [];
  const sharedReply = canSteer && page.steerSource === "shared";
  const attention = pending.some(c => c.kind === "command") ? "command" : page.desktopApproval ? "computer" :
    pending.length ? pending[0].kind === "desktop" && !sharedReply ? "desktop" : "question" : null;
  const uncertain = latest?.status === "interrupted" && latest.ended !== true;
  const state = {id:sid,attention,silent:!!latest?.silent,workState:uncertain ? undefined : latest?.status,
    interruptedTurn:latest?.status === "interrupted" && latest.ended === true ? latest.id : undefined};
  if (page.replyAt && page.replyTurn && page.replyAt>=(currentRow?.replyAt || 0)) {
    Object.assign(state,{replyAt:page.replyAt,replyTurn:page.replyTurn});
  }
  if (page.sentAt) state.sentAt=Math.max(page.sentAt,currentRow?.sentAt || 0);
  if (state.replyAt || state.sentAt) state.sortAt=Math.max(state.replyAt || currentRow?.replyAt || 0,
    state.sentAt || currentRow?.sentAt || 0);
  if (trackedState) notifyChanges(new Map([[sid,trackedState]]),[state]);
  trackedState = state;
  if (currentRow) {
    Object.assign(currentRow,state,{continuous:!!page.continuous});
    if (listLoaded && oldKey!==JSON.stringify(drawerRowKey(currentRow))) {
      reorderList(drawerScroll().scrollTop);
    }
  }
  // A direct thread loads independently. Warm its sidebar only after the first successful read.
  if (first && railOpen && !updates && !listLoaded) list(false);
  else if (first) scheduleList();
  showComputerApproval(page);
  if (!hasApproval) $("approvalState").textContent = page.desktopApproval || pending.length || direct ? "" : desktopApproval;
  const running = !!activeTurn;
  if ((running || !page.queued) && $("sendState").dataset.handoff === "true") sendHint();
  lastActivity = latest?.activityAt || threads.get(sid)?.updatedAt || 0;
  lastStatus = page.queued && !running ? "queued" : uncertain ? "unconfirmed" : latest?.status || "";
  showQueue(page,running);
  showActionRows(readOnly ? [] : pending.map(row =>
    row.kind === "desktop" && sharedReply ? {...row,sharedReply:true} : row));
  const last = renderTurns(!first);
  if (first && restoreReading()) return;
  if (near) toBottom();
  else {
    if (last && last !== previous) unseen = true;
    const card=anchor && cards.get(anchor.key)?.card;
    if (card) alignReading(anchor,card);
    else lastTop=history.scrollTop;
    latestButton();
  }
}
function syncSummary(updateTime = true) {
  const age = Date.now() - (lastActivity < 1e11 ? lastActivity * 1000 : lastActivity);
  const activity = age >= 0 && age < 45000 ? "刚有更新" :
    lastActivity ? updatedLabel(lastActivity) + " 更新" : "已同步";
  const label = ({inProgress:"进行中",queued:"已排队",failed:"本轮失败",
    unconfirmed:activity,interrupted:"本轮已中断",completed:"本轮已完成"})[lastStatus] || "已同步";
  const active = ["inProgress","queued","unconfirmed"].includes(lastStatus);
  if (headBase?.desktopApproval) {
    progress("电脑审批","warn");
    const since = headBase.approvalNotice?.requestedAt;
    if (since) {
      const minutes = Math.floor((Date.now()/1000 - since)/60);
      const ageLabel = minutes < 1 ? "刚刚" : minutes + " 分钟前";
      const label = fullClock.format(new Date(since*1000)) + " · " + ageLabel;
      if ($("approvalAge").textContent !== label) $("approvalAge").textContent = label;
    }
  }
  else if (actionRows.length) progress(actionRows.some(c => c.kind === "command") ? "等审批" : "等回答","warn");
  else if (turns.values().next().value?.messages.some(msg=>msg.role==="compaction" && msg.state==="inProgress"))
    progress("正在压缩","active");
  else if (lastStatus === "interrupted" && ignored(trackedState)) progress("空闲");
  else progress(label,active ? "active" : ["failed","interrupted"].includes(lastStatus) ? "warn" : "done");
  if (updateTime) $("syncTime").textContent = fullClock.format(new Date()) + " 同步";
  return active || actionRows.length > 0;
}

async function refresh() {
  if (quotaPage || headBusy || paused || offline || !sid || !logged || document.hidden) return;
  const current = group, thread = sid, revision = titleRevision;
  headBusy = true; $("refresh").disabled = true;
  let delay = idleInterval;
  try {
    const result = await api("/api/threads/" + thread, {tag:headTag, sync:true, snapshot:headBase});
    if (group !== current || paused || offline) return;
    if (revision !== titleRevision) { refreshAgain = true; return; }
    stale = false;
    unchanged = result.same ? unchanged + 1 : 0;
    if (!result.same) {
      // A failed render must fetch a fresh snapshot instead of accepting a
      // 304 for a revision that never made it onto the screen.
      headTag = null;
      headBase = result.value;
      showHead(result.value);
      headTag = result.tag;
    }
    if (syncSummary() || Date.now() < followUntil)
      delay = lan ? (unchanged < 12 ? 3000 : 8000) : unchanged < 4 ? 5000 : 10000;
    const op = !readOnly && !sending.has(thread) && pendingId(thread);
    if (actionRows.length || headBase?.desktopApproval) delay = Math.min(delay,10000);
    if (Date.now() < quickSyncUntil) delay = 850;
    if (op) await reconcile(thread,op);
    if (group !== current) return;
    if (!readOnly && hasApproval && approvalReady) {
      try {
        const res = await api("/api/threads/" + thread + "/requests", {tag:approvalTag});
        if (group !== current) return;
        if (!res.same) { approvalTag = res.tag; showApprovals(res.value.requests, thread); }
      } catch (err) {
        if (group !== current) return;
        approvalTag = null; $("requests").replaceChildren();
        $("approvalState").textContent = err.message + "。" + desktopApproval;
        $("approvalLogin").hidden = false;
        if (err.pause) throw err;
      }
    }
    if (failures) networkChanged(true);
    failures = 0;
  } catch (err) {
    if (group !== current || offline || paused) return;
    stale = true;
    // Desktop can accept the queue before its account index includes the first turn.
    // Keep the acknowledged URL and retry only the read, never the submission.
    if (!loaded && err.status === 404 && openingSince) {
      const age = Date.now() - openingSince;
      $("empty").textContent = "新会话已创建，无需重发。";
      if (age >= 60000) return pauseFor(Error("暂时读不到新会话，请检查电脑上的 Codex 后重试。"));
      delay = age < 3000 ? 450 : age < 10000 ? 1000 : 5000;
      progress("等待电脑同步","active");
      return;
    }
    if (err.status === 404) {
      if (savedThread()===thread) rememberThread(null);
      if (resumeFallback) return openThread(resumeFallback);
      window.history.replaceState(null,"",location.pathname);
      return navigate({missing:true});
    }
    if (!loaded) $("empty").textContent = "暂时无法读取消息。";
    if (err.pause) pauseFor(err);
    else {
      delay = Math.min(maxRetryInterval,retryBase * 2 ** Math.min(failures++,7));
      const reason=err.syncIssue || (err.status===503 ? "电脑端暂不可用" : err.status ? "读取失败" : "同步失败");
      progress(reason+" · "+delay/1000+" 秒重试","warn");
      if (!loaded) $("empty").textContent = err.message;
      if (!readOnly && pendingId(thread)) sendHint("未能查到回执，请勿重复发送。",true);
    }
  } finally {
    if (group === current) {
      headBusy = false; $("refresh").disabled = false;
      $("refresh").dataset.refreshing="false";
      updateComposer();
      schedule(refreshAgain ? 0 : delay); refreshAgain = false;
    }
  }
}

function enterQuota() {
  if (quotaPage) return;
  minimizeReport();
  saveDraft();
  quotaReturn = $("chat").hidden ? null : {
    sid, top:$("history").scrollTop, chatTop:$("chat").scrollTop
  };
  ++group; clearTimeout(timer); clearTimeout(listTimer);
  quotaPage = true;
  syncDesktop();
  stopQuota();
  for (const dialog of document.querySelectorAll("dialog[open]")) dialog.close();
  networkChanged();
  notice();
  $("chat").hidden = true;
  $("quotaPage").hidden = false;
  $("quotaPage").scrollTop = 0;
  $("quotaHeading").focus({preventScroll:true});
  document.title = "Codex 额度台 · 漫游终端";
  $("quotaPair").textContent = $("pairExpiry").textContent;
  $("overviewRefresh").hidden = !quotaAllowed;
  if (!quotaAllowed) clearQuota("此设备无权查看额度。");
  else if (offline) clearQuota("额度暂时不可用，等待网络恢复。");
  else refreshQuota();
}

function leaveQuota() {
  ++group;
  stopQuota();
  quotaPage = false;
  $("quotaPage").hidden = true;
  $("quotaPair").textContent = "";
  document.title = "漫游终端 · RoamDeck";

  const previous = quotaReturn;
  quotaReturn = null;
  refreshQuota();
  if (!previous || location.hash.slice(1) !== (previous.sid || "")) return false;
  // Resume the same DOM, including older loaded pages, unsent files and draft text.
  listBusy = headBusy = busyOlder = refreshAgain = false;
  $("refresh").dataset.refreshing="false";
  $("earlier").disabled = $("refresh").disabled = false;
  $("moreThreads").disabled = $("refreshList").disabled = false;
  $("chat").hidden = false;
  syncDesktop();
  $("chat").scrollTop = previous.chatTop;
  $("history").scrollTop = previous.top;
  networkChanged();
  if (sid) { lastTop = previous.top; updateComposer(); schedule(0); scheduleList(0); }
  else if (!listLoaded && !location.hash) openHome();
  else scheduleList(0);
  return true;
}

async function navigate({missing=false,fallback=null}={}) {
  if (!logged) return;
  dismissActions();
  closePage(undefined,false);
  closeDrawer();
  if (location.hash === "#quota") return enterQuota();
  if (quotaPage && leaveQuota()) return;
  closeEditing();
  rememberReading();
  closeRename();
  closeThreadMenu();
  closeFind();
  $("chatMenu").hidden = true;
  clearTimeout(listTimer);
  headBase = trackedState = null;
  showComputerApproval();
  $("interrupt").hidden = $("stopReply").hidden = true;
  $("send").hidden = false;
  closeAction(true);
  closeQueueDialogs();
  queueFolded = true;
  $("steerHelp").hidden = true;
  liveAfter = liveAvailable = "";
  $("runningModel").hidden=$("modelButton").hidden=true;
  activeTurn=""; canSteer=false; $("steer").hidden=true;
  $("queueRows").replaceChildren();
  desktopModel=desktopEffort="";
  closePreview();
  saveDraft();
  resumeFallback=fallback;
  ++group; clearTimeout(timer);
  busyOlder = headBusy = listBusy = refreshAgain = paused = loaded = unseen = storageBlocked = stale = false;
  unchanged = failures = followUntil = lastTop = 0;
  stopJump(); hideMessageJumps(); following=true;
  $("chat").dataset.scrolled=$("refresh").dataset.refreshing="false";
  const id = location.hash.slice(1);
  sid = sessionId.test(id) ? id : null;
  resetNoteView();
  const entry = window.history?.state;
  openingSince = sid && !readOnly && entry?.newThread === sid ? entry.createdAt : 0;
  quickSyncUntil = openingSince ? openingSince+2500 : 0;
  notice();
  prepareDrawer();
  $("requests").replaceChildren(); $("approvalLogin").reset?.();
  prunePhotos(true); turns.clear(); cards.clear(); nextPage = headTag = approvalTag = null;
  $("messages").replaceChildren(); $("text").value = "";
  $("moreThreads").disabled = $("refreshList").disabled = false;
  if (!sid) {
    if (id || missing) {
      if (id) window.history.replaceState(null,"",location.pathname);
      chatScreen("missing");
      return;
    }
    return openHome();
  }
  chatScreen("thread");
  $("title").textContent = threads.get(sid)?.title || (openingSince ? "新会话" : "原会话");
  $("continuous").hidden = !threads.get(sid)?.continuous;
  $("chatProject").textContent = projects.get(threads.get(sid)?.project) || "";
  $("chatProject").hidden = !$("chatProject").textContent;
  $("openIndex").disabled = true;
  $("text").value = drafts.get(sid) || "";
  $("sendState").textContent = ""; $("unlock").hidden = true;
  if (!readOnly) { pendingState(); fitText(); }
  $("approvalLogin").hidden = readOnly || !hasApproval || approvalReady;
  $("approvalState").textContent = readOnly || !hasApproval ? desktopApproval : approvalReady ? "" : "登录原桥以处理审批，也可在电脑端处理。";
  $("queue").hidden = $("awaken").hidden = $("jumpBottom").hidden = $("latest").hidden = true;
  $("earlier").disabled = $("awaken").disabled = $("refresh").disabled = false;
  $("earlier").textContent = "加载更早消息";
  $("syncTime").textContent = "";
  progress(offline ? "已离线，等待网络恢复" : "正在读取",offline ? "warn" : "active");
  renderTurns(); schedule(0);
}

function resizeView() {
  const viewport = window.visualViewport;
  if (!viewport || viewport.scale !== 1) return;
  const near = !quotaPage && loaded && following && canFollow() && $("history").scrollTop>=lastTop-1;
  const box=$("history");
  const top=!quotaPage && sid && loaded && !near && !jumping ? box.getBoundingClientRect().top : null;
  document.body.style.setProperty("--view-height",Math.round(viewport.height)+"px");
  document.body.classList.toggle("short",viewport.height <= 520);
  document.body.classList.toggle("compact",viewport.height < 350);
  if (quotaPage) return;
  hideMessageJumps();
  if (sid) replyJump();
  if (near) toBottom();
  else if (sid) {
    // A compact header moves the history origin when the keyboard opens.
    if (top!==null) {
      const shift=box.getBoundingClientRect().top-top;
      if (shift) { box.scrollTop+=shift; lastTop=box.scrollTop; }
    }
    latestButton();
  }
  if (document.activeElement===$("noteText")) revealNoteAnchor();
  if (modelPanel) fitModels();
}
window.visualViewport?.addEventListener("resize", resizeView);
resizeView();
window.addEventListener("hashchange", navigate);
window.addEventListener("offline", () => {
  offline = true; clearTimeout(timer); clearTimeout(listTimer);
  updateDrawerAlert();
  networkChanged();
  if (quotaAllowed) stopQuota("额度暂时不可用，等待网络恢复。");
  if (quotaPage) return;
  createControls("网络已断开，请恢复连接后再试。");
  if (!sid || paused) return;
  stale = true;
  progress("已离线，等待网络恢复","warn");
  updateComposer();
});
function resume(recover=false) {
  networkChanged(recover===true);
  if (document.hidden || offline) {
    if (quotaAllowed) stopQuota(offline ? "额度暂时不可用，等待网络恢复。" : "");
    clearTimeout(listTimer); return clearTimeout(timer);
  }
  if (startupFailed) return session();
  checkPairExpiry();
  if (!logged) return;
  if (quotaAllowed && (quotaPage || Date.now()-quotaTime > 60000)) refreshQuota();
  if (quotaPage || location.hash === "#quota") return;
  if (!sid && listFailed) openHome();
  else {
    scheduleList(0);
    if (sid) schedule(0);
  }
}
window.addEventListener("online", () => { offline = false; createControls(); resume(true); });
window.addEventListener("pagehide", () => { if (quotaAllowed) stopQuota(); });
window.addEventListener("pageshow", event => { if (event.persisted) resume(); });
document.addEventListener("visibilitychange",resume);
session();
