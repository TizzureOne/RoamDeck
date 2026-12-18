"use strict";
const $ = id => document.getElementById(id);
const node = (tag, text = "", className = "") => Object.assign(document.createElement(tag), {textContent:text, className});
const sessionId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const labels = {accept:"批准本次", decline:"拒绝", cancel:"取消", answer:"提交回答", implement:"执行计划", revise:"提交修改意见"};
const desktopApproval = "如需审批，请在电脑的 Codex 中处理。";
const lan = document.documentElement?.dataset.lan === "true";
const direct = document.documentElement?.dataset.direct === "true";
const signInText = direct || lan ? "配对并登录" : "登录";
if (direct) {
  document.querySelector(".welcome h2").textContent = "连接家中电脑";
  document.querySelector(".welcome p").textContent = "IPv6 直连 · HTTPS 加密";
  document.querySelector("label[for=username]").hidden = $("username").hidden = true;
  $("username").value = "direct";
  $("username").disabled = true;
  document.querySelector("label[for=password]").textContent = "10 位一次性授权码";
  Object.assign($("password"),{inputMode:"numeric",autocomplete:"one-time-code",minLength:10,maxLength:10,
    pattern:"[0-9]{10}",placeholder:"在电脑的 IPv6 直连窗口查看"});
  $("trustOption").hidden = false;
  document.querySelector(".login-help").textContent = "在电脑上点「授权新手机」。仅在自己的浏览器勾选信任，未勾选时最多使用 6 小时。退出即撤销。";
  $("signIn").textContent = signInText;
  $("logout").textContent = "退出并撤销";
}
if (lan) {
  document.querySelector(".welcome h2").textContent = "局域网配对";
  document.querySelector(".welcome p").textContent = "与电脑连接同一可信网络。";
  document.querySelector("label[for=username]").hidden = $("username").hidden = true;
  $("username").value = "lan";
  $("username").disabled = true;
  document.querySelector("label[for=password]").textContent = "8 位临时配对码";
  Object.assign($("password"),{inputMode:"numeric",autocomplete:"one-time-code",
    minLength:8,maxLength:8,pattern:"[0-9]{8}",placeholder:"输入电脑上显示的数字"});
  document.querySelector(".login-help").textContent = "在电脑端点「局域网」查看新码。此 HTTP 连接未加密，请勿输入桥接密码，仅在可信网络下使用。";
  $("signIn").textContent = signInText;
}
const idleInterval = 600000;
const messageLimit = 16000;
const shortClock = new Intl.DateTimeFormat("zh-CN",{hour:"2-digit",minute:"2-digit",hourCycle:"h23"});
const fullClock = new Intl.DateTimeFormat("zh-CN",{hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"});
const thisYear = new Intl.DateTimeFormat("zh-CN",{month:"short",day:"numeric"});
const fullDate = new Intl.DateTimeFormat("zh-CN",{year:"numeric",month:"short",day:"numeric"});
const drafts = new Map(), threads = new Map(), sending = new Set();
const projects = new Map(), sections = new Map(), expansion = new Map(), limits = new Map();
const selections = new Map();
let options = [], desktopModel = "", desktopEffort = "";
let activeTurn = "", canSteer = false;
let liveAvailable = "", liveAfter = "";
let quotaTimer, quotaTime = 0, queuePanel = null, queueFolded = false;
const queueBusy = new Set();
const efforts = {none:"无",minimal:"最低",low:"低",medium:"中",high:"高",xhigh:"超高",max:"最大",ultra:"极高",persistent:"持续"};
const tiers = {priority:"快速",fast:"快速",ultrafast:"超快"};
let view = "", initialProject = "";
// Tabs share receipt IDs, but only the submitting tab owns the matching draft.
const submitted = new Map();
const pendingKey = id => "neko.mobile.pending." + id;
if (window.history) window.history.scrollRestoration = "manual";
let csrf, scope, logged, hasApproval, approvalReady, readOnly = true, group = 0;
let sid, nextList, nextPage, headTag, approvalTag, timer;
let turns = new Map(), busyOlder = false, headBusy = false, listBusy = false, listLoaded = false;
let lastStatus = "", lastActivity = 0, unchanged = 0, failures = 0, followUntil = 0;
let justCreated = "", quickSyncUntil = 0;
let paused = false, renewEntry = false, refreshAgain = false, loaded = false, storageBlocked = false;
let lastTop = 0, listTop = 0, unseen = false, startupFailed = false;
let offline = false, stale = false, listFailed = false;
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
    throw Error(err.name === "TimeoutError" ? "电脑响应超时，请检查连接。" : "连不上电脑，请检查网络和本地桥。");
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
  if (!json) throw Error("没有收到电脑的响应，请检查外网连接。");
  let value;
  try { value = await response.json(); }
  catch { throw Error("响应不完整，请刷新重试。"); }
  if (!response.ok) {
    const error = Error(typeof value.error === "string" ? value.error : "请求未完成。");
    error.status = response.status;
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

const pickedFiles = new Map(), uploadedFiles = new WeakMap();
const hasFiles = key => !!pickedFiles.get(key)?.length;
function showFiles(key, locked) {
  const prefix = key === "new" ? "first" : "chat", box = $(prefix+"Picks");
  const files = pickedFiles.get(key) || [];
  $(prefix+"Attach").disabled = locked;
  if (box.filesShown === files && box.locked === locked) return;
  if (!files.length && !box.filesShown) return;
  box.filesShown = files; box.locked = locked;
  box.replaceChildren();
  for (const file of files) {
    const button = node("button");
    button.type = "button"; button.disabled = locked;
    button.ariaLabel = "移除 "+file.name;
    button.append(node("span",file.name),node("small",file.size < 1048576 ?
      Math.ceil(file.size/1024)+" KB" : (file.size/1048576).toFixed(1)+" MB"));
    button.onclick = () => {
      const next = files.filter(item => item !== file);
      if (next.length) pickedFiles.set(key,next); else pickedFiles.delete(key);
      if (key === "new") createControls(); else { sendHint(); updateComposer(); }
    };
    box.append(button);
  }
}
for (const prefix of ["first","chat"]) {
  const input = $(prefix+"Files");
  const message = text => prefix === "first" ? createControls(text) : sendHint(text,true);
  let target;
  $(prefix+"Attach").onclick = () => {
    target = prefix === "first" ? "new" : sid;
    input.click();
  };
  input.onchange = () => {
    const added = Array.from(input.files);
    input.value = "";
    const key = prefix === "first" ? "new" : sid;
    if (readOnly || !key || (target && target !== key) || !added.length || $(prefix+"Attach").disabled) return;
    const files = pickedFiles.get(key) || [];
    if (files.length + added.length > 4) return message("每条消息最多添加 4 个附件。");
    for (const file of added) {
      if (!file.size || file.size > 10*1024*1024) return message("每个附件须非空且不超过 10 MB。");
      if (!input.accept.split(",").includes(file.name.slice(file.name.lastIndexOf(".")).toLowerCase()))
        return message("支持常用图片、PDF、Office 文档和文本文件。");
    }
    pickedFiles.set(key,files.concat(added));
    if (key === "new") createControls(); else { sendHint(); updateComposer(); toBottom(); }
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
  if ((count || pickedFiles.size) && !confirm("刷新将清空草稿和已选附件。需要保留时，请先取消并复制内容。仍要刷新吗？")) return;
  location.reload();
}
function showLogin(expired) {
  closeAction(true);
  closeRename();
  closeThreadMenu();
  closeFind();
  if ($("watchDialog").open) $("watchDialog").close();
  if ($("createDialog").open) $("createDialog").close();
  pickedFiles.clear(); showFiles("new",true); showFiles(sid,true);
  creating = newSelection = modelPanel = null; newLocation = newDraft = $("createText").value = "";
  $("createProject").replaceChildren();
  $("newChat").hidden = true;
  clearTimeout(listTimer);
  alerts = updates = false;
  listBase = headBase = listTag = trackedState = null;
  showComputerApproval();
  firstPage.clear(); paginated = false;
  statusFilter = "all";
  if ($("modelDialog").open) $("modelDialog").close();
  if ($("liveDialog").open) $("liveDialog").close();
  liveAfter = liveAvailable = "";
  closeQueueDialogs();
  if ($("quotaDialog").open) $("quotaDialog").close();
  clearTimeout(quotaTimer); quotaTime = 0;
  $("quotaButton").hidden = true;
  $("quotaButton").textContent = "额度";
  $("quotaButton").ariaLabel = "剩余额度详情";
  $("quotaButton").dataset.warn = "false";
  $("quotaRows").replaceChildren();
  for (const id of ["pairExpiry","quotaState","quotaWarning"]) $(id).textContent = "";
  selections.clear(); options = [];
  closePreview();
  if (expired && scope) saveDraft();
  else { drafts.clear(); submitted.clear(); scope = null; }
  ++group; clearTimeout(timer); logged = false; csrf = null; sid = null;
  prunePhotos(true); turns.clear(); cards.clear(); threads.clear(); listLoaded = listFailed = false; listTop = 0;
  projects.clear(); sections.clear(); expansion.clear(); limits.clear(); view = initialProject = "";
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
  for (const id of ["logout","watchSettings","chat","picker","readOnlyLabel"]) $(id).hidden = true;
  notice();
}

async function session(initial) {
  startupFailed = false;
  $("boot").hidden = false; $("login").hidden = true; notice();
  try {
    const value = initial?.csrf && typeof initial.readOnly === "boolean" ? initial : (await api("/api/auth")).value;
    if (!value.scope || value.scope !== scope) { drafts.clear(); submitted.clear(); }
    scope = value.scope; offline = false; renewEntry = false;
    csrf = value.csrf; hasApproval = value.approval; approvalReady = value.approvalLogin; logged = true;
    readOnly = value.readOnly === true;
    updates = value.updates === true;
    $("readOnlyLabel").hidden = !readOnly;
    $("compose").hidden = readOnly;
    $("newChat").hidden = readOnly;
    $("boot").hidden = true; $("logout").hidden = $("watchSettings").hidden = false;
    $("quotaButton").hidden = readOnly || value.quota !== true;
    $("pairInfo").hidden = !value.pairedUntil && !value.deviceUntil;
    $("pairHeading").textContent = value.deviceUntil ? value.trusted ? "已信任此浏览器" : "本次直连" : "本机已临时配对";
    if (value.deviceUntil) $("pairInfo").lastElementChild.textContent = "使用 IPv6 和 HTTPS 直连。可在电脑的「IPv6 直连」中单独撤销此浏览器。";
    if (value.deviceUntil) $("pairExpiry").textContent = (value.trusted ? "已信任此浏览器" : "本次授权") +
      "，有效至 " + localTime(value.deviceUntil) + "。退出登录会立即撤销。";
    if (value.pairedUntil) $("pairExpiry").textContent = "最晚 " + localTime(value.pairedUntil) +
      " 到期。关闭局域网、退出登录或重启漫游终端会提前结束配对。";
    $("quotaRefresh").disabled = false;
    await navigate();
    if (logged && !$("quotaButton").hidden) refreshQuota();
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
$("logout").onclick = async () => {
  if ($("logout").disabled) return;
  if (direct && !confirm("退出会撤销本设备授权，下次需要在电脑上配对。继续退出吗？")) return;
  $("logout").disabled = true;
  try {
    await api("/api/logout", {body:{}});
    showLogin(false);
  } catch (err) {
    if (err.status !== 401) return notice("退出未确认。" + err.message, reopen);
  } finally { $("logout").disabled = false; }
  location.hash = "";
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
function displayQuota(data) {
  const rows = $("quotaRows"), button = $("quotaButton");
  rows.replaceChildren();
  let lowest = null;
  for (const item of data.windows) {
    const line = node("section"), heading = node("h3");
    const label = item.name + " · " + windowLabel(item.minutes);
    heading.append(node("span",label), node("strong",item.remaining+"%"));
    const meter = node("progress");
    meter.max = 100; meter.value = item.remaining;
    meter.ariaLabel = label + "剩余额度";
    line.dataset.low = String(item.remaining <= 10);
    line.append(heading,meter,node("p",item.resetsAt ? localTime(item.resetsAt)+" 重置" : "未提供重置时间"));
    rows.append(line);
    if (item.name === "Codex" && (!lowest || item.remaining < lowest.remaining)) lowest = item;
  }
  button.textContent = data.restricted ? "使用受限" : lowest ? "剩余 " + lowest.remaining + "%" : "额度";
  button.dataset.warn = String(data.restricted || !!lowest && lowest.remaining <= 10);
  button.ariaLabel = "剩余额度详情" + (lowest ? "，"+windowLabel(lowest.minutes)+"剩余 "+lowest.remaining+"%" : "");
  $("quotaWarning").textContent = data.restricted ? "当前常规用量受限，请在桌面查看账号状态。" :
    !data.windows.length ? "当前账号未提供可显示的额度。" : "";
  $("quotaState").textContent = "更新于 " + localTime(data.checkedAt);
  quotaTime = Date.now();
}
async function refreshQuota() {
  if (!logged || readOnly || $("quotaButton").hidden || $("quotaRefresh").disabled || document.hidden || offline) return;
  const token = csrf;
  clearTimeout(quotaTimer);
  $("quotaRefresh").disabled = true;
  $("quotaState").textContent = "正在查询额度…";
  try {
    const {value} = await api("/api/quota");
    if (csrf === token && logged) displayQuota(value);
  } catch {
    if (csrf !== token || !logged) return;
    $("quotaButton").textContent = "额度";
    $("quotaButton").ariaLabel = "剩余额度详情";
    $("quotaButton").dataset.warn = "false";
    $("quotaState").textContent = quotaTime ? "刷新失败，显示上次结果" : "额度暂时不可用，请稍后刷新。";
  } finally {
    if (csrf === token && logged) {
      $("quotaRefresh").disabled = false;
      quotaTimer = setTimeout(refreshQuota,300000);
    }
  }
}
$("quotaRefresh").onclick = refreshQuota;
$("quotaClose").onclick = () => $("quotaDialog").close();
$("quotaButton").onclick = () => {
  $("quotaDialog").showModal();
  if (Date.now()-quotaTime > 30000) refreshQuota();
};

function setLayout(layout, append) {
  if (!append) { projects.clear(); sections.clear(); }
  if (!layout?.projects?.length) return;
  if (!view) view = layout.mode === "recent" ? "recent" : "project";
  for (const p of layout.projects) projects.set(p.id,p.name);
  for (const section of layout.sections) {
    const old = sections.get(section.id);
    sections.set(section.id,{...section,items:[...new Set([...(old?.items || []),...section.items])]});
  }
  if (!initialProject || !projects.has(initialProject))
    initialProject = [...threads.values()].find(row=>projects.has(row.project))?.project || "";
}

function changeView(value) {
  if (view===value) return;
  view=value; renderList(); $("scrollList").scrollTop=0;
}
$("byProject").onclick = () => changeView("project");
$("byRecent").onclick = () => changeView("recent");

const filters = {all:"全部",attention:"待处理",inProgress:"进行中",failed:"失败",completed:"已完成",interrupted:"已中断"};
const waitLabel = {question:"可回答",desktop:"需电脑处理",command:"可审批",computer:"需电脑审批"};
const mobileAttention = new Set(["question","command"]);
const bucket = row => row.attention ? "attention" : row.workState;

function overview() {
  $("overview").hidden = !updates;
  if (!updates) return;
  const counts = {all:threads.size};
  for (const row of threads.values()) {
    const status = bucket(row);
    counts[status] = (counts[status] || 0) + 1;
  }
  if (!counts[statusFilter]) statusFilter = "all";
  const box = $("filters");
  for (const [id,label] of Object.entries(filters)) {
    let button = box.querySelector('[data-filter="'+id+'"]');
    if (!button) {
      button = node("button");
      button.type = "button";
      button.dataset.filter = id;
      button.onclick = () => {
        statusFilter = id;
        renderList();
        $("scrollList").scrollTop = 0;
        button.scrollIntoView({block:"nearest",inline:"nearest"});
      };
      box.append(button);
    }
    button.hidden = !counts[id] && id !== "all";
    button.textContent = label + " " + (counts[id] || 0);
    button.ariaPressed = String(statusFilter === id);
  }
}

const saverKey = "roamdeck.saveData";
const connection = globalThis.navigator?.connection || globalThis.navigator?.mozConnection || globalThis.navigator?.webkitConnection;
const photos = new Map();
let saving = true;
try { saving = localStorage.getItem(saverKey) !== "off"; } catch {}
const onWifi = () => connection?.type === "wifi" && !connection.saveData;
const autoPhotos = () => !document.hidden && globalThis.navigator?.onLine !== false && (!saving || onWifi());
const observePictures = root => globalThis.IntersectionObserver && new IntersectionObserver(entries => {
  for (const entry of entries) {
    const photo = photos.get(entry.target);
    if (!photo) continue;
    photo.visible = entry.isIntersecting;
    if (photo.visible) loadPhoto(photo);
  }
}, {root});
const photoObserver = observePictures($("history"));
const reportObserver = observePictures($("documentScroll"));

function loadPhoto(photo) {
  if (!autoPhotos() || !photo.visible || photo.url || photo.request || photo.failed || !photo.link.isConnected) return;
  const {link,info} = photo, controller = new AbortController();
  info.textContent = "加载中…";
  photo.controller = controller;
  const timeout = setTimeout(()=>controller.abort(),30000);
  photo.request = fetch(link.href+"&image=1",{signal:controller.signal,cache:"no-store",redirect:"error",credentials:"same-origin"})
    .then(response => {
      if (!response.ok || !/^image\/(png|jpeg|webp|gif)$/i.test(response.headers.get("Content-Type")||"")) throw Error();
      return response.blob();
    }).then(blob => {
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
        info.textContent = "点按放大";
        if (near) toBottom();
      };
      image.onerror = () => { info.textContent = "无法解码，点按重试"; photo.failed = true; URL.revokeObjectURL(photo.url); photo.url = null; };
      image.src = photo.url = URL.createObjectURL(blob);
    }).catch(() => {
      if (controller.signal.aborted && !autoPhotos()) return;
      photo.failed = true;
      info.textContent = "加载失败，点按重试";
    }).finally(() => {
      clearTimeout(timeout);
      photo.request = photo.controller = null;
      if (!photo.url && !photo.failed) {
        info.textContent = "点按查看";
        if (link.isConnected && autoPhotos()) loadPhoto(photo);
      }
    });
}
function prunePhotos(all = false) {
  for (const [link,photo] of photos) {
    if (!all && link.isConnected) continue;
    (photo.report ? reportObserver : photoObserver)?.unobserve(link);
    photo.controller?.abort();
    if (photo.url) URL.revokeObjectURL(photo.url);
    photos.delete(link);
  }
}
function networkChanged() {
  const type = connection?.type;
  const network = globalThis.navigator?.onLine === false ? "已离线" : type === "wifi" ? "Wi-Fi" :
    type === "cellular" ? "移动网络" : type === "ethernet" ? "有线网络" : "网络类型未知";
  const mode = saving ? (onWifi() ? "自动显示图片" : "点按加载图片") : "所有网络自动显示图片";
  $("watchSaver").checked = saving;
  $("watchNetwork").textContent = network+" · "+mode;
  for (const photo of photos.values()) {
    if (!autoPhotos()) photo.controller?.abort();
    else loadPhoto(photo);
  }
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
const approvalOff = "此浏览器未开启命令审批。可在电脑上点「管理直连 → 开启审批」。";
$("watchSettings").onclick = async () => {
  watchInfo();
  $("watchApproval").hidden = !direct || readOnly;
  $("watchDialog").showModal();
  if (!direct || readOnly) return;
  const current = group;
  const status = $("watchApprovalState");
  status.textContent = "正在核对权限…";
  try {
    const {value} = await api("/api/auth");
    if (current !== group) return;
    status.textContent = value.commandApproval !== true ? approvalOff :
      (value.trusted ? "已开启，信任期内重启或升级后仍有效。" : "已开启，仅本次直连有效。") +
      "每条命令都需手动确认。可在电脑「管理直连」中关闭。";
  } catch {
    if (current === group) status.textContent = "未能核对权限，请重新打开设置。";
  }
};
$("watchClose").onclick = () => $("watchDialog").close();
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
  if (!alerts || document.hidden || !registration) return;
  let waiting = false, finished = false;
  for (const row of after) {
    const old = before.get(row.id);
    if (row.attention && row.attention !== old?.attention) waiting = true;
    if (!row.silent && (old?.workState === "inProgress" || old?.attention) &&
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
  if (!updates || !logged || sid || paused || offline || document.hidden || !listLoaded) return;
  if (delay === undefined) {
    const active = [...threads.values()].some(r => r.attention || r.workState === "inProgress");
    delay = !active ? 120000 : listQuiet < 4 ? 15000 : listQuiet < 12 ? 30000 : 60000;
  }
  listTimer = setTimeout(() => list(false,true),delay);
}

let creating = null, newSelection = null, modelPanel = null, newDraft = "", newLocation = "", stoppingTurn = "";
const createPath = "/api/threads/new";
function openThread(id) {
  location.hash = id;
  window.history.replaceState({fromList:true},"");
}

async function newDialog(project = "") {
  if (readOnly || sid || creating?.busy) return;
  const pending = pendingId("new");
  const panel = creating = {group, busy:false, loading:!pending, unlock:false, error:""};
  const select = $("createProject");
  select.replaceChildren(new Option(pending ? "正在核对的会话" : "正在读取项目…",""));
  $("createText").value = newDraft;
  if (!newDraft) newSelection = null;
  $("createLive").checked = false;
  createControls();
  $("createDialog").showModal();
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
  const names = new Map();
  for (const item of entries) {
    const title = item.name + (item.folder ? " / "+item.folder : "");
    names.set(title,(names.get(title) || 0)+1);
  }
  for (const item of entries) {
    const title = item.name + (item.folder ? " / "+item.folder : "");
    select.add(new Option(title+(names.get(title)>1 ? " · "+item.project.slice(-6) : ""),item.projectKey));
  }
  const candidates = project ? entries.filter(item=>item.project===project) : [];
  const desired = project ? candidates.length === 1 ? candidates[0].projectKey : "" :
    newDraft && newLocation ? newLocation : panel.error ? "" : "standalone";
  select.value = desired;
  if (!select.value) {
    const hint = new Option(candidates.length > 1 ? "请选择项目的工作目录" : "请选择工作位置","");
    hint.disabled = true;
    select.add(hint,0);
    select.value = "";
    if (project && !candidates.length && !panel.error)
      panel.error = "这个项目暂无可用的本机目录，请选择其他位置。";
  }
  panel.loading = false;
  createControls();
}
function createControls(note = "") {
  if (!creating) return;
  const {busy,loading,unlock,error} = creating;
  const pending = !!pendingId("new"), select = $("createProject");
  const text = $("createText").value.trim(), tooLong = [...text].length > messageLimit;
  showFiles("new",pending || busy);
  $("createClose").disabled = busy;
  $("createText").readOnly = pending || busy;
  $("createModel").hidden = pending;
  $("createModel").disabled = busy || offline;
  $("createModelValue").textContent = newSelection ? selectionLabel(newSelection) : "跟随桌面";
  $("createLive").disabled = busy || pending || !!newSelection;
  $("createLiveLabel").hidden = pending || !!newSelection;
  select.disabled = busy || loading || pending;
  $("createLocation").textContent = pending || loading ? "" : error ||
    (select.value === "standalone" ? "将在电脑的「文档 / Codex / RoamDeck」下新建文件夹。要沿用已有目录，请选择项目。" :
      select.value ? "沿用电脑上的项目文件夹，只新建会话。" : "选好工作位置后再发送。");
  $("createSubmit").textContent = busy ? "正在处理…" : pending ? "核对上次提交" : "新建并发送";
  $("createSubmit").disabled = busy || offline || (!pending && (loading || !select.value || (!text && !hasFiles("new")) || tooLong || storageBlocked));
  $("createUnlock").hidden = !pending || !unlock || busy;
  const problem = note || (offline ? "网络已断开，恢复连接后再试。" : storageBlocked ? "请允许浏览器使用网站存储后再新建。" :
    !pending && tooLong ? "消息最多 16000 字。" : "");
  $("createStatus").dataset.error = String(!!problem);
  $("createStatus").textContent = problem || (pending ? "上次提交仍需核对，不会自动重发。" :
    newSelection ? "首条消息按所选设置直接启动，可在手机引导或中断。" :
    $("createLive").checked ? "首轮可在手机引导或中断。请保持漫游终端运行，桌面审批不会自动转到手机。" :
    "首条消息将排队交给电脑，桌面和手机会打开新会话。");
}
$("newChat").onclick = () => newDialog();
$("createModel").onclick = () => { if (creating && !creating.busy && !pendingId("new")) openModels(creating); };
$("createLive").onchange = () => createControls();
$("createText").oninput = () => {
  newDraft = $("createText").value;
  newLocation = $("createProject").value;
  createControls();
};
$("createProject").onchange = () => {
  if (creating) creating.error = "";
  newLocation = $("createProject").value;
  createControls();
};
$("createClose").onclick = () => $("createDialog").close();
$("createDialog").oncancel = event => { if (creating?.busy) event.preventDefault(); };
$("createDialog").onclose = () => { if (!$("createDialog").open) creating = null; };
$("createUnlock").onclick = () => {
  const op = pendingId("new");
  if (!op || !creating?.unlock || !confirm("已确认电脑上没有重复任务？解除后不会自动发送。")) return;
  if (clearPending("new",op)) {
    $("createDialog").close();
    newDialog();
  }
};
$("createSubmit").onclick = async () => {
  const panel = creating;
  if (!panel || panel.busy || readOnly || panel.group !== group || offline || $("createSubmit").disabled) return;
  const text = $("createText").value.trim(), projectKey = $("createProject").value;
  const previous = pendingId("new");
  let id = previous;
  if (!id) {
    if (!projectKey || (!text && !hasFiles("new")) || [...text].length > messageLimit || panel.loading) return;
    try {
      id = submissionId();
      localStorage.setItem(pendingKey("new"),id);
      submitted.set("new",id);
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
      await api(createPath,{body:{id,projectKey,text,attachments:await uploadFiles("new"),selection:newSelection || undefined,
        live:!newSelection && $("createLive").checked || undefined}});
    if (group !== panel.group) return;
    if (["accepted","checkQueue"].includes(value.status) && sessionId.test(value.thread)) {
      clearPending("new",id);
      pickedFiles.delete("new"); showFiles("new",false);
      newSelection = null;
      newLocation = newDraft = $("createText").value = "";
      $("createDialog").close();
      creating = null;
      listLoaded = false;
      justCreated = value.thread;
      openThread(value.thread);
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
$("interrupt").onclick = async () => {
  if (readOnly || !activeTurn || !canSteer || offline || stale || paused || stoppingTurn || $("interrupt").hidden) return;
  if (!confirm("中断「"+$("title").textContent+"」当前这一轮？已排队的消息会保留，之后可能继续执行。")) return;
  const turn = activeTurn, current = group;
  stoppingTurn = turn;
  $("interrupt").disabled = true;
  try {
    const {value} = await api("/api/threads/"+sid+"/interrupt",{body:{turn}});
    if (group === current) {
      quickSyncUntil = Date.now()+1800;
      notice(value.status === "accepted" ? "已请求中断，正在核对本轮状态。" : "中断结果未确认，请核对进度。");
    }
  } catch (err) { if (group === current) notice(err.message); }
  finally {
    stoppingTurn = "";
    if (group === current) { updateComposer(); schedule(0); }
  }
};

function linkedThread(value) {
  const prefix = value.startsWith(codexPrefix) ? codexPrefix : location.origin+"/#";
  const id = value.slice(prefix.length);
  return value.startsWith(prefix) && sessionId.test(id) ? id : null;
}
function closeThreadMenu() {
  menuThread = null;
  if ($("threadMenu").open) $("threadMenu").close();
  $("menuTitle").textContent = $("copyStatus").textContent = $("copyValue").value = "";
  $("copyValue").hidden = true;
}
function openThreadMenu(id, title) {
  if (!logged || !sessionId.test(id) || menuThread) return;
  menuThread = {id,title,request:0};
  $("menuTitle").textContent = title;
  $("findChat").hidden = sid !== id || !loaded;
  $("renameChat").hidden = readOnly;
  $("copyStatus").textContent = "网页链接包含当前入口地址，不含配对码。";
  $("threadMenu").showModal();
}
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
$("chatMenu").onclick = () => { if (sid && loaded) openThreadMenu(sid,$("title").textContent); };
$("copyDeepLink").onclick = () => copyThreadLink(false);
$("copyWebLink").onclick = () => copyThreadLink(true);
$("menuClose").onclick = closeThreadMenu;
$("threadMenu").onclose = () => { if (!$("threadMenu").open) closeThreadMenu(); };
$("renameChat").onclick = () => {
  const menu = menuThread;
  if (!menu || readOnly) return;
  closeThreadMenu();
  openRename(menu.id,menu.title);
};

function closeRename() {
  renaming = null;
  if ($("renameDialog").open) $("renameDialog").close();
  $("renameInput").value = $("renameNote").textContent = "";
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
  $("renameDialog").showModal();
  $("renameInput").select();
}
$("renameInput").oninput = () => renameControls();
$("renameDialog").oncancel = event => { if (renaming?.busy) event.preventDefault(); };
$("renameDialog").onclose = () => { if (!$("renameDialog").open) closeRename(); };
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
  if (!sid) {
    const top = $("scrollList").scrollTop;
    renderList();
    $("scrollList").scrollTop = top;
  }
  if (current === title) {
    closeRename();
    if (!sid) $("threads").querySelector('[data-thread="'+panel.id+'"]')?.focus({preventScroll:true});
  } else renameControls();
};

function renderList() {
  overview();
  const query = $("search").value.trim().toLocaleLowerCase();
  $("clearSearch").hidden = !$("search").value;
  const grouped = projects.size > 0 && view === "project";
  $("views").hidden = !projects.size;
  $("recent").hidden = !!projects.size;
  $("byProject").ariaPressed = String(grouped);
  $("byRecent").ariaPressed = String(!grouped);
  $("search").placeholder = projects.size ? "搜索项目、会话或粘贴链接" : "搜索会话或粘贴链接";
  $("search").ariaLabel = $("search").placeholder;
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
  for (const row of threads.values()) {
    const project = projects.get(row.project) || "";
    if (statusFilter !== "all" && bucket(row) !== statusFilter) continue;
    if (query && !row.title.toLocaleLowerCase().includes(query) && !project.toLocaleLowerCase().includes(query)) continue;
    matched.set(row.id,row);
    if (standalone.has(row.id)) continue;
    if (!folders.has(row.project)) folders.set(row.project,[]);
    folders.get(row.project).push(row);
  }
  function threadButton(row, withProject = false) {
    const match = row.title.toLocaleLowerCase().indexOf(query);
    const button = node("button", "", "thread");
    button.dataset.thread = row.id;
    const meta = node("span", "", "thread-meta"), when = updatedLabel(row.updatedAt);
    if (withProject && projects.has(row.project)) meta.append(node("span",projects.get(row.project),"project-tag"));
    if (row.continuous) meta.append(node("span","持续","continuous"));
    if (row.attention) meta.append(node("b",waitLabel[row.attention] || "待处理",
      "attention " + (mobileAttention.has(row.attention) ? "attention-mobile" : "attention-pc")));
    else if (row.workState === "inProgress") meta.append(node("b","进行中","running"));
    else if (row.workState === "failed") meta.append(node("b","失败","attention"));
    if (when) meta.append(node("span", when));
    if (!readOnly && pendingId(row.id)) meta.append(node("b", "待核对"));
    else if (drafts.get(row.id)?.trim()) meta.append(node("b", "有草稿"));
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
    more.setAttribute("aria-haspopup","dialog");
    more.innerHTML = '<svg aria-hidden="true"><use href="#i-more"/></svg>';
    more.onclick = () => openThreadMenu(row.id,row.title);
    line.append(button,more);
    return line;
  }
  function disclosure(button, target, key, open) {
    open = query ? true : expansion.get(key) ?? open;
    target.hidden = !open;
    button.setAttribute("aria-expanded",String(open));
    button.onclick = () => {
      target.hidden = !target.hidden;
      button.setAttribute("aria-expanded",String(!target.hidden));
      if (!query) expansion.set(key,!target.hidden);
    };
  }
  function appendRows(box, rows, key, size, withProject) {
    const shown = query ? rows.length : limits.get(key) || size;
    for (const row of rows.slice(0,shown)) box.append(threadButton(row,withProject));
    if (shown >= rows.length) return;
    const more = node("button","显示更多 · 还有 " + (rows.length-shown) + " 条","plain more-local");
    more.onclick = () => {
      limits.set(key,shown+Math.max(size,10));
      const y = $("scrollList").scrollTop;
      renderList();
      $("scrollList").scrollTop=y;
      $("threads").querySelector('[data-thread="' + rows[shown].id + '"]')?.focus({preventScroll:true});
    };
    box.append(more);
  }
  function projectBox(id, rows) {
    const box = node("div","","folder"), button=node("button","","folder-head");
    button.dataset.project = id;
    const name=node("span",projects.get(id),"folder-name");
    button.append(name);
    const waiting = rows.filter(r => r.attention).length;
    if (waiting) button.append(node("span",waiting+" 待处理","attention"));
    else if (rows.some(row=>row.continuous && row.workState==="inProgress")) button.append(node("span","持续","continuous"));
    else if (rows.some(row=>row.workState==="inProgress")) button.append(node("span","进行中","in-work"));
    button.append(node("span",String(rows.length),"folder-count"));
    const inner=node("div","","folder-body");
    disclosure(button,inner,"p:"+id,statusFilter === "attention" || id === initialProject);
    if (!readOnly && !query && statusFilter === "all") {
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
  if (!grouped) appendRows(results,[...matched.values()],"recent",24,true);
  else {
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
  $("listState").textContent = query ? (matched.size ? "找到 " + matched.size + " 个会话" :
    "已加载的会话中没有匹配结果。" + (nextList ? "可继续加载更早的会话。" : "试试其他关键词。")) :
    matched.size ? "" : nextList ? "这一页没有桌面会话，可加载更早的会话。" :
    readOnly ? "还没有可打开的会话。在电脑上新建后，点刷新。" : "还没有会话。点右上角的「新建」开始。";
}
$("search").oninput = () => { renderList(); $("scrollList").scrollTop = 0; };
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
  if (listBusy || sid || !logged) return;
  if (quiet && (offline || document.hidden || paused)) return;
  clearTimeout(listTimer);
  if (renewEntry) return notice("入口登录已过期，请重新验证。", reopen);
  listBusy = true; listFailed = false;
  const current = group, revision = titleRevision;
  if (!quiet) notice();
  $("refreshList").disabled = $("moreThreads").disabled = true;
  if (!append && !quiet) $("listState").textContent = "正在读取会话…";
  else if (append) $("moreThreads").textContent = "正在加载…";
  try {
    const result = await api("/api/threads" + (append ? "?cursor=" + encodeURIComponent(nextList) : ""),
      {sync:!append,tag:quiet ? listTag : null,snapshot:listBase});
    if (current !== group || revision !== titleRevision) return;
    if (result.same) {
      listQuiet++;
      if ($("listState").dataset.disconnected === "true") {
        delete $("listState").dataset.disconnected;
        renderList();
      }
      return;
    }
    const {value} = result, top = $("scrollList").scrollTop;
    if (!append) {
      if (listLoaded) notifyChanges(threads,value.threads);
      listQuiet = 0;
      listTag = result.tag;
      listBase = value;
    }
    const extra = quiet && paginated ? [...threads.values()].filter(r=>!firstPage.has(r.id)) : [];
    if (!append) firstPage = new Set(value.threads.map(r=>r.id));
    if (!append) { threads.clear(); listTop = 0; $("scrollList").scrollTop = 0; }
    for (const row of value.threads) threads.set(row.id,{...row});
    for (const row of extra) if (!threads.has(row.id)) threads.set(row.id,row);
    setLayout(value.sidebar,append || extra.length > 0);
    if (!quiet || !paginated) nextList = value.next;
    if (!quiet) paginated = append;
    listLoaded = true;
    renderList();
    if (quiet) $("scrollList").scrollTop = top;
  } catch (err) {
    if (current !== group) return;
    if (quiet && !err.pause) {
      listQuiet++;
      $("listState").dataset.disconnected = "true";
      $("listState").textContent = "同步暂时中断，正在显示上次结果。";
      return;
    }
    if (err.pause) paused = true;
    listFailed = !listLoaded && !err.pause;
    $("listState").textContent = "";
    notice(err.message, () => list(append));
  } finally {
    if (current === group) {
      listBusy = false;
      $("refreshList").disabled = $("moreThreads").disabled = false;
      $("moreThreads").textContent = "加载更早的会话";
      scheduleList();
    }
  }
}
$("refreshList").onclick = () => { paused = false; list(false); };
$("moreThreads").onclick = () => list(true);
$("back").onclick = () => {
  if (window.history.state?.fromList) window.history.back();
  else {
    window.history.replaceState(null,"",location.pathname);
    navigate();
  }
};
$("title").onclick = () => {
  const near = atBottom();
  $("title").ariaExpanded = String($("title").ariaExpanded !== "true");
  replyJump();
  if (near) toBottom(); else latestButton();
};
$("steerHelp").onclick = () => $("steerDialog").showModal();
$("steerClose").onclick = () => $("steerDialog").close();
$("steerOpen").onclick = () => { $("steerDialog").close(); $("awaken").click(); };
$("awaken").onclick = async () => {
  if (readOnly || !sid || !confirm("在电脑的 Codex 中切换到此会话？此操作不会发送新消息。")) return;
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

function copyButton(value, label) {
  const button = node("button", label, "copy plain");
  button.type = "button";
  let reset;
  button.onclick = async () => {
    const current = group;
    try {
      await navigator.clipboard.writeText(value);
      clearTimeout(reset);
      button.textContent = "已复制"; button.dataset.done = "true";
      reset = setTimeout(() => { button.textContent = label; button.dataset.done = "false"; }, 1600);
    } catch {
      if (current === group) notice("浏览器未允许复制，可长按选中文字。");
    }
  };
  return button;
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

function richText(body, text, interactive = true) {
  const lines = text.split(/\r?\n/);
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
      const prompt = body.lastElementChild;
      if (interactive && !readOnly && prompt?.matches("p,h3,h4") && /(?:[?？]|请选择[：:]?|选项[：:])$/.test(prompt.textContent.trim())
          && list.children.length >= 2 && list.children.length <= 8
          && [...list.children].every(li => li.textContent.length <= 120 && !li.textContent.includes("\uE000"))) {
        const hint = node("small","点选填入草稿，确认后再发送","choice-hint");
        body.append(hint);
        for (const li of list.children) {
          const label = li.textContent.trim();
          const pick = node("button",label,"reply-choice");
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
}

let documentView = null;
function closeDocument() {
  if (!documentView) return;
  documentView.request?.abort();
  documentView = null;
  if ($("documentViewer").open) $("documentViewer").close();
  $("documentBody").replaceChildren();
  prunePhotos();
  $("documentSheet").replaceChildren();
  $("documentName").textContent = $("documentState").textContent = "";
  $("documentDownload").removeAttribute("href");
  $("documentRetry").onclick = null;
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
  const response = await fetch(url,{signal,cache:"no-store",redirect:"error",credentials:"same-origin"});
  const type = response.headers.get("Content-Type");
  if (!response.ok || !(ref.kind==="video" ? type==="video/mp4" : /^image\/(png|jpeg|webp|gif)$/i.test(type)))
    throw Error();
  return response.blob();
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

// Construct only known report elements. No innerHTML, document styles, event
// handlers, browser-supplied paths or requests to external resource hosts.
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
  prunePhotos();
  body.className = "message";
  $("documentScroll").scrollTo(0,0);
  $("documentTools").hidden = $("documentPages").hidden = $("documentZoom").hidden = true;
  $("documentRetry").hidden = true;
  $("documentDownload").hidden = true;
  $("documentZoom").textContent = "放大";
  status.textContent = "正在读取第 "+page+" 页…";
  try {
    const url = new URL(view.href);
    url.searchParams.set("preview","1");
    url.searchParams.set("page",String(page));
    url.searchParams.set("sheet",String(sheet));
    const {value:data} = await api(url.pathname+url.search,{previewSignal:request.signal});
    if (!active()) return;
    $("documentDownload").hidden = !!view.previous || data.previewOnly === true;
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
      renderReport(body,data,view);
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
    const note = data.interactive ? "支持部分交互 · 未运行报告脚本" :
      data.previewOnly && !view.previous ? "项目外引用 · 仅供预览" :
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
    if (view.top != null) {
      $("documentScroll").scrollTop = view.top;
      delete view.top;
    }
    status.textContent = body.childNodes.length ? "" : "本页没有可预览的文字。";
  } catch (err) {
    if (!active()) return;
    $("documentDownload").hidden = !!view.previous || err.status !== 422 || err.previewOnly;
    status.textContent = request.signal.aborted ? "预览超时，请检查连接后重试。" :
      [403,404,422].includes(err.status) ? err.message :
      err.status === 503 ? "电脑暂时无法读取会话，请稍后重试。" :
      err.status ? "预览请求未完成，请刷新会话后重试。" : "预览中断，请检查网络和电脑连接后重试。";
    $("documentRetry").hidden = false;
    $("documentRetry").onclick = () => documentPage(page,sheet);
  } finally { clearTimeout(timeout); }
}

function showDocument(view) {
  documentView?.request?.abort();
  documentView = view;
  $("documentBack").hidden = !view.previous;
  $("documentType").textContent = view.format;
  $("documentName").textContent = view.label;
  $("documentDownload").href = view.href;
  if (!$("documentViewer").open) $("documentViewer").showModal();
  documentPage(view.page);
}
function previewDocument(link,label,format,nested=false,jump) {
  const previous = nested ? documentView : null;
  if (previous) previous.top = $("documentScroll").scrollTop;
  showDocument({href:link.href,label,format,page:1,sheet:1,previous,jump});
}
$("documentBack").onclick = () => { if (documentView?.previous) showDocument(documentView.previous); };
$("documentClose").onclick = closeDocument;
$("documentViewer").oncancel = event => {
  event.preventDefault();
  if (documentView?.previous) showDocument(documentView.previous);
  else closeDocument();
};
$("documentPrev").onclick = () => documentPage(documentView.page-1);
$("documentNext").onclick = () => documentPage(documentView.page+1);
$("documentSheet").onchange = event => documentPage(1,Number(event.target.value));
$("documentZoom").onclick = () => {
  $("documentZoom").textContent = $("documentBody").classList.toggle("zoom") ? "适应宽度" : "放大";
};

function closePreview() {
  closePicture();
  closeDocument();
}
function closePicture() {
  const dialog = $("viewer");
  if (dialog.open) dialog.close();
  const img = $("previewImage");
  img.onload = img.onerror = null;
  img.removeAttribute?.("src");
  $("pictureFrame").querySelector?.("svg")?.remove();
  $("toggleOverlay").hidden = true;
  $("openImage").removeAttribute?.("href");
  $("previewName").textContent = img.alt = "";
}
async function previewImage(link, name, local) {
  const img = $("previewImage");
  const photo = photos.get(link);
  $("previewName").textContent = img.alt = name;
  $("previewState").textContent = "正在读取图片…";
  img.hidden = true;
  $("openImage").hidden = true;
  img.onload = () => {
    img.hidden = false;
    if (photo?.overlay) {
      const overlay = reportRings(photo.overlay), toggle = $("toggleOverlay");
      $("pictureFrame").append(overlay);
      toggle.hidden = false;
      toggle.textContent = "隐藏标注";
      toggle.onclick = () => {
        toggle.textContent = overlay.toggleAttribute("hidden") ? "显示标注" : "隐藏标注";
      };
    }
    $("openImage").hidden = false;
    $("previewState").textContent = "";
  };
  img.onerror = () => { $("previewState").textContent = "图片暂时无法显示。原图可能已移动、超出可读范围或格式不受支持。"; };
  const original = photo?.report || local ? link.href+"&image=1" : link.href;
  $("openImage").href = original;
  $("viewer").showModal();
  $("closeViewer").focus({preventScroll:true});
  if (photo?.request) await photo.request;
  if ($("viewer").open && $("openImage").href === original) img.src = local || photo?.url || link.href+"&image=1";
}
$("closeViewer").onclick = closePicture;
$("viewer").oncancel = closePicture;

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
    info.textContent = err.status === 404 ? "暂不可用" : "重试";
    notice(err.message,err.status === 404 ? null : ()=>downloadFile(link));
  } finally { link.ariaBusy = "false"; }
}

function attachmentLink(href,label,hint,report = false) {
  if (readOnly || hint?.kind === "unavailable")
    return node("span",label + (readOnly ? "" : " · 请在电脑查看"),"file");
  const link = node("a","","file");
  link.append(node("span",label));
  const info = hint?.kind === "link" ? hint.host + " ↗" : hint?.kind === "document" ?
    hint.format+" 预览" : hint?.kind === "image" ? "点按查看" : "下载";
  link.append(node("small",info));
  link.href = href;
  link.rel = "noopener noreferrer";
  if (hint?.kind === "link") link.target = "_blank";
  else if (hint?.kind === "image") {
    photos.set(link,{link,info:link.lastElementChild,report});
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
function markFiles(msg) {
  if (readOnly || !msg.fileSpans?.length || messageText(msg).includes("\uE000")) return msg.text;
  const text = Array.from(msg.text), parts = [];
  let cursor = 0;
  for (const [start,end,index] of msg.fileSpans) {
    if (start<cursor || start>=end || end>text.length || !msg.files[index]) return msg.text;
    parts.push(text.slice(cursor,start).join(""),"\uE000"+index+"\uE001");
    cursor=end;
  }
  return parts.join("")+text.slice(cursor).join("");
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
      link.classList.add("inline-ref");
      return link;
    }));
  }
}

function messageCard(turn, msg) {
  if (msg.role === "activity") return node("p","本轮活动 · "+msg.text,"turn-activity");
  const own = msg.role === "user", plan = msg.role === "plan";
  const card = node("article","",own ? "user" : plan ? "plan" : "codex");
  const header = node("div","","msg-head");
  if (own && (msg.text || msg.annotations?.length)) header.append(copyButton(messageText(msg),"复制消息"));
  if (own && msg.at) header.append(messageTime(msg.at,own));
  header.append(node("strong",own ? "你" : plan ? "计划" : "Codex"));
  if (!own && msg.at) header.append(messageTime(msg.at,own));
  if (!own && msg.text) header.append(copyButton(msg.text,"复制"));
  card.append(header);
  const files = msg.files.map((label,index) => {
    const params = new URLSearchParams({turn:turn.id, item:msg.id, index:String(index)});
    return attachmentLink("/api/threads/" + sid + "/file?" + params,label,msg.fileHints?.[index]);
  });
  if (msg.text || msg.annotations?.length) {
    const body = node("div","","message");
    const marked = markFiles(msg);
    if (own && msg.annotations?.length) {
      msg.annotations.forEach(({quote,comment},index) => {
        const note = node("div","","annotation");
        note.append(node("strong",msg.annotations.length > 1 ? "引用 "+(index+1) : "引用"));
        if (quote) note.append(node("blockquote",quote));
        if (comment) note.append(node("div",comment,"comment"));
        body.append(note);
      });
      if (msg.text) body.append(node("div",marked));
    } else if (own || plan) body.textContent = marked;
    else richText(body,marked);
    if (marked !== msg.text) insertFiles(body,files);
    card.append(body);
  }
  for (const file of files) if (!file.parentNode) card.append(file);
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

const cards = new Map();
function renderTurns(animate = false) {
  const next = [], keep = new Set();
  for (const turn of [...turns.values()].reverse()) {
    for (const msg of turn.messages) {
      const key = turn.id + "/" + msg.id, old = cards.get(key);
      keep.add(key);
      if (!old || old.msg.role !== msg.role || old.msg.at !== msg.at || old.msg.text !== msg.text ||
          JSON.stringify(old.msg.annotations) !== JSON.stringify(msg.annotations) ||
          JSON.stringify(old.msg.fileSpans) !== JSON.stringify(msg.fileSpans) ||
          JSON.stringify(old.msg.files) !== JSON.stringify(msg.files) ||
          JSON.stringify(old.msg.fileHints) !== JSON.stringify(msg.fileHints)) {
        const card = messageCard(turn, msg);
        if (!old && animate) card.className += " fresh";
        cards.set(key,{card,msg});
      }
      next.push(cards.get(key).card);
    }
  }
  for (const key of cards.keys()) if (!keep.has(key)) cards.delete(key);
  const box = $("messages");
  // Keep existing selections, copy buttons and horizontal code scroll positions in unchanged rows.
  for (let i = 0; i < next.length; i++) {
    if (box.children[i] !== next[i]) box.insertBefore(next[i],box.children[i] || null);
  }
  while (box.children.length > next.length) box.lastElementChild.remove();
  prunePhotos();
  $("earlier").hidden = !nextPage;
  $("empty").textContent = next.length ? "" : loaded ? (nextPage ? "最近没有需要显示的消息，可以加载更早记录。" : "还没有可显示的消息。") : "正在读取消息…";
  if ($("findDialog").open) findMessages();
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

function atBottom() {
  const box = $("history");
  return box.scrollHeight - box.clientHeight - box.scrollTop < 54;
}
function latestButton() {
  const near = atBottom();
  if (near) unseen = false;
  $("latest").hidden = near || !loaded;
  $("latest").dataset.new = String(unseen);
  $("latestText").textContent = unseen ? "有新消息" : "回到最新";
}
function toBottom() {
  const box = $("history");
  box.scrollTop = box.scrollHeight;
  lastTop = box.scrollTop;
  latestButton();
}
$("latest").onclick = toBottom;
function replyJump() {
  const last = $("messages").lastElementChild;
  $("replyStart").hidden = !last?.classList.contains("codex") || last.offsetHeight <= $("history").clientHeight+54;
}
$("replyStart").onclick = () => {
  const box = $("history"), last = $("messages").lastElementChild;
  if (!last) return;
  box.scrollTop += last.getBoundingClientRect().top - box.getBoundingClientRect().top - 6;
  lastTop = box.scrollTop;
  box.focus({preventScroll:true});
  latestButton();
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
    history.scrollTop += history.scrollHeight - height;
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
function closeFind() {
  if ($("findDialog").open) $("findDialog").close();
  $("findResults").replaceChildren();
  $("findQuery").value = $("findStatus").textContent = "";
}
function locateMessage(card, query) {
  closeFind();
  const box = $("history"), body = card.querySelector(".message");
  let top = card.getBoundingClientRect().top;
  // Scroll to the matching line even when the reply spans several screens.
  if (body) {
    const walker = document.createTreeWalker(body,NodeFilter.SHOW_TEXT);
    for (let part = walker.nextNode(); part; part = walker.nextNode()) {
      const offset = part.data.toLocaleLowerCase().indexOf(query);
      if (offset < 0 || offset+query.length > part.length) continue;
      const range = document.createRange();
      range.setStart(part,offset);
      range.setEnd(part,offset+query.length);
      top = Math.max(top,range.getBoundingClientRect().top-box.clientHeight/3);
      if (globalThis.Highlight && CSS.highlights) {
        const highlight = new Highlight(range);
        CSS.highlights.set("found-text",highlight);
        setTimeout(()=>{ if (CSS.highlights.get("found-text") === highlight) CSS.highlights.delete("found-text"); },3000);
      }
      break;
    }
  }
  box.scrollTop += top-box.getBoundingClientRect().top-8;
  lastTop = box.scrollTop;
  box.focus({preventScroll:true});
  latestButton();
  card.classList.add("found");
  setTimeout(()=>card.classList.remove("found"),2200);
}
function findMessages() {
  const query = $("findQuery").value.trim().toLocaleLowerCase();
  const results = $("findResults");
  results.replaceChildren();
  $("findOlder").hidden = !nextPage;
  $("findOlder").disabled = busyOlder || offline;
  if (!query) {
    $("findStatus").textContent = "仅查找已加载的消息，不会自动下载历史记录。";
    return;
  }
  for (const turn of turns.values()) {
    for (const msg of [...turn.messages].reverse()) {
      const text = messageText(msg);
      if (msg.role === "activity" || !text) continue;
      const pos = text.toLocaleLowerCase().indexOf(query);
      if (pos < 0) continue;
      const hit = node("button","","find-hit");
      const snippet = node("span");
      const end = pos + query.length;
      snippet.append((pos>24?"…":"")+text.slice(Math.max(0,pos-24),pos),
        node("mark",text.slice(pos,end)),text.slice(end,end+48)+(text.length>end+48?"…":""));
      hit.append(node("small",msg.role==="user" ? "你" : msg.role==="plan" ? "计划" : "Codex"),snippet);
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
$("findChat").onclick = () => {
  if (!sid || menuThread?.id !== sid || !loaded) return;
  closeThreadMenu();
  findMessages();
  $("findDialog").showModal();
};
$("findQuery").oninput = findMessages;
$("findQuery").onkeydown = event => {
  if (event.key === "Enter" && !event.isComposing) $("findResults").firstElementChild?.click();
};
$("findOlder").onclick = async () => {
  const current = group, before = nextPage;
  $("findOlder").disabled = true;
  $("findStatus").textContent = "正在加载更早的消息…";
  await older();
  if (current !== group || !$("findDialog").open) return;
  findMessages();
  if (before === nextPage) $("findStatus").textContent = "未加载到更早的消息，请检查连接后重试。";
};
$("findClose").onclick = closeFind;
$("findDialog").onclose = () => { if (!$("findDialog").open) closeFind(); };
$("earlier").onclick = older;
$("history").onscroll = () => {
  const top = $("history").scrollTop;
  if (!paused && top < lastTop && top < 28) older();
  lastTop = top;
  latestButton();
};

// Responses to live requests and ordinary desktop messages have different
// semantics. Never turn a failed native answer or a steer into a queue item.
const responseDrafts = new Map(), responding = new Set();
let actionRows = [], actionPanel = null;

function closeAction(clear = false) {
  if ($("actionDialog").open) $("actionDialog").close();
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
$("actionDialog").oncancel = () => closeAction();

function actionState(message, warn = false) {
  $("actionStatus").textContent = message;
  $("actionStatus").dataset.warn = String(warn);
}

function updateAction() {
  if (!actionPanel) return;
  const {row, values, confirm, busy} = actionPanel;
  if (busy) return;
  const missing = row.questions?.filter(q => q.multiple ? !values[q.key]?.length : !values[q.key]?.trim()).length || 0;
  const unavailable = offline || stale || paused;
  for (const button of $("actionButtons").children) {
    button.disabled = !!missing || (button.dataset.mode !== "draft" && unavailable);
  }
  if (unavailable) actionState("正在等待重新连接，已保留选择。",true);
  else if (row.kind === "command")
    actionState(confirm ? "请再次确认。只对上方这一条命令生效。" :
      row.deny === "cancel" ? "拒绝会同时中断本轮任务。" : "拒绝后，Codex 可以继续尝试其他方式。",confirm);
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
    button.setAttribute("aria-haspopup","dialog");
    const title = row.kind === "command" ? "确认命令" :
      row.questions.length > 1 ? "回答 " + row.questions.length + " 题" : "回答问题";
    button.append(node("strong",title),node("span",row.kind === "command" ? row.command : row.questions[0].title));
    button.onclick = () => openAction(row);
    container.append(button);
  }
}

function questionField(q,index,values) {
  const box = node("fieldset"), legend = node("legend",q.title+(q.multiple ? "（可多选）" : ""));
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
    const label = node("label"), input = node("input"), name = node("span",text);
    input.type = q.multiple ? "checkbox" : "radio"; input.name = "answer-"+index;
    input.checked = q.multiple ? !!selected?.includes(text) : free ? other : selected === text;
    if (description) name.append(node("small",description));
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
  $("actionDialog").showModal();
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
  if (mode === "accept" && !panel.confirm) {
    panel.confirm = true;
    button.textContent = "确认执行一次";
    updateAction();
    return;
  }
  if (mode === "cancel" && !window.confirm("拒绝这条命令并中断本轮任务？")) return;
  if (stale || paused || offline) return updateAction();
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
      const wrapper = node("label", label), options = spec.enum;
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
          const pick = node("button",label,"reply-choice");
          pick.type = "button";
          if (option.description) pick.append(node("small",option.description));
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

function updateComposer() {
  updateAction();
  $("interrupt").disabled = !!stoppingTurn || paused || offline || stale || !canSteer;
  if (readOnly || !sid) return;
  const field = $("text"), busy = sending.has(sid);
  const op = pendingId(sid);
  const isLocked = !!op || busy;
  // Match Python's character count without letting maxlength truncate a paste.
  const text = field.value.trim();
  const size = text.length >= 15000 ? [...text].length : text.length;
  const tooLong = size > messageLimit;
  showFiles(sid,isLocked);
  field.readOnly = isLocked;
  $("modelButton").disabled = isLocked || !!activeTurn || !!headBase?.queued;
  $("liveMode").disabled = isLocked || offline || paused || stale;
  field.ariaInvalid = String(tooLong);
  $("send").disabled = isLocked || storageBlocked || !loaded || paused || offline || stale || (!text && !hasFiles(sid)) || tooLong;
  $("steer").disabled = $("send").disabled || !canSteer;
  $("send").dataset.sending = String(busy);
  $("count").textContent = tooLong ? "超出 " + (size-messageLimit) + " 字" :
    size >= 15000 ? size + " / " + messageLimit : "";
  if (storageBlocked) sendHint("浏览器存储不可用，已暂停发送。请允许此网站存储数据后重试。",true);
}
function fitText() {
  const field = $("text");
  const near = atBottom();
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
$("text").oninput = () => {
  if (!storageBlocked && !pendingId(sid)) sendHint();
  updateComposer(); fitText();
};
$("text").onkeydown = event => {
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
  return true;
}

function selectionLabel(choice) {
  const model = options.find(item=>item.id===choice.model);
  return [model?.name || choice.model,efforts[choice.effort]||choice.effort,
    choice.tier ? tiers[choice.tier] || model?.tiers.find(t=>t.id===choice.tier)?.name || choice.tier : "标准"].join(" · ");
}

function modelLabel() {
  const queueAction = !!activeTurn || !!headBase?.queued;
  const choice = queueAction ? null : selections.get(sid);
  const live = !!liveAfter || !!choice;
  $("liveMode").hidden = readOnly || !liveAvailable || queueAction;
  $("liveMode").ariaPressed = String(live);
  $("liveMode").textContent = live ? "引导已开启" : "本轮可引导";
  const dualAction = !!activeTurn && canSteer && !readOnly;
  $("steer").hidden = !activeTurn || readOnly || !canSteer;
  $("steer").classList?.toggle("primary", dualAction);
  $("steer").title = "引导当前任务 (Ctrl / ⌘ + Shift + Enter)";
  $("steerHelp").hidden = !activeTurn || readOnly || canSteer;
  $("send").classList?.toggle("primary", !dualAction);
  $("send").title = (queueAction ? "排队" : live ? "发送" : "发送，必要时在电脑打开此会话") + " (Ctrl / ⌘ + Enter)";
  if ($("send").classList?.contains && $("send").classList.contains("queue-action") !== queueAction) {
    $("send").classList.toggle("queue-action",queueAction);
    if (queueAction) $("send").textContent="排队";
    else $("send").innerHTML='<svg aria-hidden="true"><use href="#i-send"/></svg>';
    $("send").ariaLabel=queueAction?"排队":"发送";
  }
  $("modelButton").hidden = readOnly || !(desktopModel || liveAvailable || choice);
  $("modelButton").textContent = choice ? selectionLabel(choice) :
    [desktopModel,efforts[desktopEffort]||desktopEffort,queueAction || live || liveAvailable ? "" : "跟随桌面"].filter(Boolean).join(" · ") || "选择模型";
  $("text").placeholder = queueAction ? canSteer ? "引导或排队…" : "输入排队消息…" :
    live ? "输入任务，运行时可引导…" : liveAvailable ? "发送后可能切换电脑会话…" : "输入后续消息…";
}
$("liveMode").onclick = () => {
  if (readOnly || !liveAvailable || activeTurn || $("liveMode").disabled) return;
  if (liveAfter || selections.has(sid)) {
    liveAfter = "";
    selections.delete(sid);
    modelLabel();
    return;
  }
  $("liveDialog").showModal();
};
$("liveCancel").onclick = $("liveClose").onclick = () => $("liveDialog").close();
$("liveApply").onclick = () => {
  if (!readOnly && liveAvailable && !activeTurn && !$("liveMode").disabled) {
    liveAfter = liveAvailable;
    modelLabel();
  }
  $("liveDialog").close();
};
function updateModelRouteHint() {
  const hint = $("modelRouteHint");
  if (!hint) return;
  if (modelPanel?.create) {
    hint.textContent = "使用所选设置会直接启动首轮，可在手机引导。选择「跟随桌面」可交给电脑启动。";
    hint.dataset.mode = "live";
    return;
  }
  const chosenModel = $("modelChoice").value;
  const chosenEffort = $("effortChoice").value;
  const chosenTier = $("tierChoice").value || "";
  const matchesDesktop = !!desktopModel && chosenModel === desktopModel &&
    (!desktopEffort || chosenEffort === desktopEffort) && !chosenTier;
  hint.textContent = matchesDesktop ?
    "即使模型相同，「使用所选设置」也会直接启动下一轮。要交给电脑启动，请点「跟随桌面」。" :
    "使用所选设置会直接启动下一轮，可在手机引导。选择「跟随桌面」可交给电脑启动。";
  hint.dataset.mode = "live";
}
function modelFields() {
  const model = options.find(item=>item.id===$("modelChoice").value);
  if (!model) return;
  const prior = modelPanel?.create ? newSelection : selections.get(sid);
  const selected = prior?.model===model.id ? prior :
    !modelPanel?.create && desktopModel===model.id ? {effort:desktopEffort} : {};
  $("effortChoice").replaceChildren(...model.efforts.map(value=>new Option(efforts[value]||value,value)));
  if (model.efforts.includes(selected.effort)) $("effortChoice").value=selected.effort;
  else if (model.efforts.includes(model.default)) $("effortChoice").value=model.default;
  $("tierChoice").replaceChildren(new Option("标准",""),...model.tiers.map(t=>new Option(tiers[t.id]||t.name,t.id)));
  if (model.tiers.some(t=>t.id===selected.tier)) $("tierChoice").value=selected.tier;
  updateModelRouteHint();
}
$("modelChoice").onchange=modelFields;
$("effortChoice").onchange=updateModelRouteHint;
$("tierChoice").onchange=updateModelRouteHint;
$("modelClose").onclick=()=>$("modelDialog").close();
$("modelDialog").onclose=()=>{ if (!$("modelDialog").open) modelPanel=null; };
function applyModel(choice) {
  if (readOnly || !modelPanel || modelPanel.group!==group) return;
  if (modelPanel.create) {
    if (creating!==modelPanel.create || creating.busy || pendingId("new")) return;
    newSelection=choice;
    if (!choice) $("createLive").checked=false;
    createControls();
  } else {
    if (!sid || sid!==modelPanel.thread || activeTurn || headBase?.queued || pendingId(sid)) return;
    liveAfter="";
    if (choice) selections.set(sid,choice);
    else selections.delete(sid);
    modelLabel();
  }
  $("modelDialog").close();
}
$("modelReset").onclick=()=>applyModel(null);
$("modelApply").onclick=()=>{
  if (!$("modelApply").disabled)
    applyModel({model:$("modelChoice").value,effort:$("effortChoice").value,tier:$("tierChoice").value||null});
};
$("modelButton").onclick=()=>{ if (sid && !pendingId(sid)) openModels(); };
async function openModels(create=null) {
  if (readOnly || $("modelDialog").open) return;
  const panel=modelPanel={group,thread:sid,create};
  $("modelHeading").textContent=create ? "首条消息设置" : "下一条消息";
  $("modelDialog").showModal();
  $("modelApply").disabled=true;
  $("modelRouteHint").textContent="";
  for (const id of ["modelChoice","effortChoice","tierChoice"]) $(id).replaceChildren();
  $("modelNote").textContent="正在读取电脑可用模型…";
  try {
    const {value}=await api("/api/models");
    if (panel!==modelPanel || panel.group!==group || !$("modelDialog").open) return;
    options=value.models;
    if (!options.length) throw Error("当前没有可用模型。");
    $("modelChoice").replaceChildren(...options.map(item=>new Option(item.name,item.id)));
    const model=create ? newSelection?.model || options.find(m=>m.isDefault)?.id : selections.get(sid)?.model||desktopModel;
    if (options.some(item=>item.id===model)) $("modelChoice").value=model;
    modelFields();
    $("modelNote").textContent=create ?
      "首条消息使用所选设置，可直接引导。快速档可能消耗更多额度。" :
      "自选设置可直接启动下一轮。若桌面仍占用会话，请从漫游终端共享启动 Codex。快速档可能消耗更多额度。";
    $("modelApply").disabled=false;
  } catch(err) { if (panel===modelPanel && panel.group===group) $("modelNote").textContent=err.message; }
}

function accepted(thread, op, confirmation = "已交给原会话。", desktop = "") {
  const own = submitted.get(thread) === op;
  if (!clearPending(thread,op)) return;
  if (own) { pickedFiles.delete(thread); drafts.delete(thread); selections.delete(thread); }
  if (sid !== thread) {
    if (logged && !sid && listLoaded) renderList();
    return;
  }
  if (own) $("text").value = "";
  if (own) liveAfter = "";
  modelLabel();
  $("unlock").hidden = true;
  const handoff = {requested:"已请求电脑打开原会话。",failed:"电脑未能打开原会话。消息已排队，请点「在电脑打开」，无需重发。",
    queued:"消息已排队，请留意队列。"}[desktop];
  sendHint(own ? handoff || confirmation : "已核对上次提交。",own && desktop==="failed",own && !!handoff);
  updateComposer(); fitText();
}

async function reconcile(thread, op) {
  const current = group;
  const {value} = await api("/api/threads/" + thread + "/receipt?id=" + encodeURIComponent(op));
  if (current !== group || pendingId(thread) !== op) return;
  if (value.status === "accepted") accepted(thread,op);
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
  event.preventDefault();
  const steer = event.submitter === $("steer");
  if (steer && (!activeTurn || !canSteer)) {
    sendHint("当前任务不能从手机引导，草稿已保留。",true);
    return;
  }
  const thread = sid, text = $("text").value.trim();
  if (readOnly || !thread || !loaded || (!text && !hasFiles(thread)) || [...text].length > messageLimit || paused || offline || stale ||
      sending.has(thread) || pendingId(thread) || storageBlocked) return;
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
  const confirmation = steer ? "已引导当前任务。" : activeTurn ? "已排队，当前任务结束后执行。" :
    queueOnly ? "已加入原队列。" :
    liveAfter || selections.has(thread) ? "本轮已启动，运行中可引导。" : "已交给原会话。";
  try {
    // Bind steering to the turn the user tapped, even if it ends during upload.
    const body = {id:op,text,selection:activeTurn || queueOnly ? undefined : selections.get(thread),
      steer:steer ? activeTurn : undefined,liveAfter:!activeTurn && liveAfter || undefined,
      queueOnly:queueOnly || undefined};
    if (hasFiles(thread)) body.attachments = await uploadFiles(thread);
    const {value} = await api("/api/threads/" + thread + "/send",{body});
    if (value.status === "accepted") {
      if (sid === thread && value.desktop) quickSyncUntil = Date.now()+2800;
      else if (sid === thread && (steer || liveAfter || selections.has(thread))) quickSyncUntil = Date.now()+1800;
      accepted(thread,op,confirmation,value.desktop);
    }
  } catch (err) {
    // Only an explicit rejection before dispatch releases a saved submission.
    if (err.notSent || [400,401,403,404].includes(err.status)) {
      clearPending(thread,op);
      if (sid === thread) sendHint(err.message,true);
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
  if (event.key === saverKey || event.key === null) { saving = event.newValue !== "off"; networkChanged(); }
  if (creating && !creating.busy && event.key === pendingKey("new")) createControls();
  if (sid && !readOnly && event.key === pendingKey(sid)) {
    pendingState();
    schedule(0);
  }
});

function schedule(ms) {
  clearTimeout(timer);
  if (offline || paused || !logged || !sid || document.hidden) return;
  if (headBusy) { if (!ms) refreshAgain = true; return; }
  timer = setTimeout(refresh, ms);
}

function progress(text, tone = "") {
  if ($("progress").textContent !== text) $("progress").textContent = text;
  $("progress").dataset.tone = tone;
}
function pauseFor(err, retry = manualRefresh) {
  paused = true; stale = true; clearTimeout(timer);
  progress("同步已暂停","warn");
  notice(err.message, retry); updateComposer();
}
function manualRefresh() {
  if (renewEntry) return reopen();
  paused = false; offline = false; failures = 0; unchanged = 0; storageBlocked = false;
  notice(); schedule(0);
}
$("refresh").onclick = manualRefresh;
function closeQueueDialogs() {
  for (const id of ["queueDialog","steerDialog"]) if ($(id).open) $(id).close();
  queuePanel = null;
  $("queueEdit").value = "";
  $("queueNote").textContent = "";
}
function queueButtons() {
  if (!queuePanel) return;
  const {item,index,total,order,changed} = queuePanel;
  const text = $("queueEdit").value, dirty = text !== item.text;
  const invalid = !text.trim() || [...text].length > messageLimit;
  const busy = queueBusy.has(sid);
  const locked = busy || changed || stale || paused || offline;
  $("queueEdit").readOnly = busy;
  $("queueClose").disabled = busy;
  $("queueSave").disabled = locked || !dirty || invalid;
  $("queueDelete").disabled = locked;
  $("queueUp").hidden = $("queueDown").hidden = !order || total < 2;
  $("queueUp").disabled = locked || dirty || index === 0;
  $("queueDown").disabled = locked || dirty || index === total-1;
  $("queueNote").textContent = changed ? "队列已变化。请复制需要保留的内容，关闭后重新打开。" :
    busy ? "正在更新队列…" : invalid ? "请输入 1 至 16000 字。" :
    locked ? "连接已暂停，恢复后再修改。" : dirty ? "保存后，电脑上的排队消息也会更新。" :
    "当前任务结束后按顺序执行。";
}
function editQueued(item,index,total,order) {
  if (queueBusy.has(sid) || readOnly || !item.editable) return;
  queuePanel = {item,index,total,order,changed:false};
  $("queueTitle").textContent = "排队消息 · 第 " + (index+1) + " 条" + (item.attachments ? " · "+item.attachments+" 个附件" : "");
  $("queueEdit").value = item.text;
  queueButtons();
  $("queueDialog").showModal();
}
$("queueClose").onclick = () => $("queueDialog").close();
$("queueDialog").oncancel = event => { if (queueBusy.has(sid)) event.preventDefault(); };
$("queueDialog").onclose = () => {
  if (!$("queueDialog").open) { queuePanel = null; $("queueEdit").value = ""; }
};
$("queueEdit").oninput = queueButtons;
for (const [id,action] of [["queueSave","edit"],["queueDelete","delete"],["queueUp","up"],["queueDown","down"]]) {
  $(id).onclick = () => {
    if (!queuePanel || $(id).disabled) return;
    if (action === "delete" && !confirm("从电脑和手机的队列中删除这条消息？")) return;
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
    if (!guide) $("queueDialog").close();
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
  $("queueToggle").textContent = queueFolded ? "展开" : "收起";
}
$("queueToggle").onclick = () => { queueFolded = !queueFolded; foldQueue(); };
function showQueue(page,running) {
  const rows = $("queueRows"), items = page.queueItems || [];
  $("queue").hidden = !page.queued;
  $("queueToggle").hidden = readOnly || !items.length;
  $("awaken").hidden = readOnly || !page.queued || running;
  $("queueText").textContent = items.length ? (running ? "排队中 · " : "已排队，等待启动 · ") + items.length + (page.queueOrder===null ? "+" : "") :
    running ? "有后续消息正在排队。" : "已排队，等待启动。";
  if (!page.queued) queueFolded = false;
  foldQueue();
  if (queuePanel && !queueBusy.has(sid)) {
    const same = items.find(i=>i.id===queuePanel.item.id);
    queuePanel.changed = !same || same.revision!==queuePanel.item.revision ||
      same.client!==queuePanel.item.client || page.queueOrder!==queuePanel.order;
    if (queuePanel.changed) queueButtons();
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
      summary.ariaHasPopup = "dialog";
      summary.onclick = () => editQueued(item,index,items.length,page.queueOrder);
    }
    line.append(summary);
    if (turn && canSteer && item.editable) {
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
  const near = !loaded || atBottom(), first = !loaded;
  if (page.title) {
    $("title").textContent = page.title;
    if (threads.has(sid)) threads.get(sid).title = page.title;
  }
  $("chatMenu").hidden = !page.title;
  mergeHead(page);
  loaded = true;
  const latest = page.turns[0];
  activeTurn = latest && (latest.status==="inProgress" || page.desktopApproval) ? latest.id : "";
  const available = page.canStartLive && !page.queued && !activeTurn ? latest?.id || "" : "";
  if (available !== liveAvailable) {
    if ($("liveDialog").open) $("liveDialog").close();
    if (liveAfter && !sending.has(sid)) sendHint("会话已变化，请重新确认发送方式。",true);
    liveAfter = "";
    liveAvailable = available;
  }
  if ((activeTurn || page.queued) && $("modelDialog").open) $("modelDialog").close();
  canSteer = page.canSteer === true;
  $("interrupt").hidden = readOnly || !activeTurn || !canSteer || !page.canInterrupt;
  desktopModel=page.model||""; desktopEffort=page.effort||""; modelLabel();
  $("continuous").hidden = !page.continuous;
  const currentRow = threads.get(sid);
  const pending = page.actions || [];
  const sharedReply = canSteer && page.steerSource === "shared";
  const attention = pending.some(c => c.kind === "command") ? "command" : page.desktopApproval ? "computer" :
    pending.length ? pending[0].kind === "desktop" && !sharedReply ? "desktop" : "question" : null;
  const state = {id:sid,attention,silent:!!latest?.silent,workState:latest?.status === "interrupted" && !latest.ended ? undefined : latest?.status};
  if (trackedState) notifyChanges(new Map([[sid,trackedState]]),[state]);
  trackedState = state;
  if (currentRow) Object.assign(currentRow,state,{continuous:!!page.continuous});
  showComputerApproval(page);
  if (!hasApproval) $("approvalState").textContent = page.desktopApproval || pending.length || direct ? "" : desktopApproval;
  const running = !!activeTurn;
  if ((running || !page.queued) && $("sendState").dataset.handoff === "true") sendHint();
  const uncertain = latest?.status === "interrupted" && latest.ended !== true;
  lastActivity = latest?.activityAt || threads.get(sid)?.updatedAt || 0;
  lastStatus = page.queued && !running ? "queued" : uncertain ? "unconfirmed" : latest?.status || "";
  showQueue(page,running);
  showActionRows(readOnly ? [] : pending.map(row =>
    row.kind === "desktop" && sharedReply ? {...row,sharedReply:true} : row));
  const last = renderTurns(!first);
  if (near) toBottom();
  else {
    if (last && last !== previous) unseen = true;
    lastTop = history.scrollTop;
    latestButton();
  }
}
function syncSummary() {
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
  else if (actionRows.length) progress(actionRows.some(c => c.kind === "command") ? "等审批" : "等回答","active");
  else progress(label,active ? "active" : ["failed","interrupted"].includes(lastStatus) ? "warn" : "done");
  $("syncTime").textContent = fullClock.format(new Date()) + " 同步";
  return active || actionRows.length > 0;
}

async function refresh() {
  if (headBusy || paused || offline || !sid || !logged || document.hidden) return;
  const current = group, thread = sid, revision = titleRevision;
  headBusy = true; $("refresh").disabled = true;
  let delay = idleInterval;
  try {
    const result = await api("/api/threads/" + thread, {tag:headTag, sync:true, snapshot:headBase});
    if (group !== current || paused || offline) return;
    if (revision !== titleRevision) { refreshAgain = true; return; }
    stale = false;
    unchanged = result.same ? unchanged + 1 : 0;
    if (!result.same) { headTag = result.tag; headBase = result.value; showHead(result.value); }
    if (syncSummary() || Date.now() < followUntil)
      delay = lan ? (unchanged < 12 ? 3000 : 8000) :
        unchanged < 4 ? 10000 : unchanged < 10 ? 30000 : unchanged < 20 ? 120000 : idleInterval;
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
    failures = 0;
  } catch (err) {
    if (group !== current || offline || paused) return;
    stale = true;
    // The new thread can take a moment to enter the account's desktop index.
    // Retry only the read. The create request has already been acknowledged.
    if (!loaded && err.status === 404 && Date.now() < quickSyncUntil) {
      delay = 450;
      progress("正在打开新会话","active");
      return;
    }
    if (err.status === 404) { loaded = false; headTag = null; }
    if (!loaded) $("empty").textContent = err.status === 404 ? "请返回列表选择其他会话。" : "暂时无法读取消息。";
    if (err.pause) pauseFor(err);
    else {
      delay = Math.min(idleInterval,8000 * 2 ** Math.min(failures++,7));
      progress("连接中断，"+delay/1000+" 秒后重试","warn");
      if (!loaded) $("empty").textContent = err.message;
      if (!readOnly && pendingId(thread)) sendHint("未能查到回执，请勿重复发送。",true);
    }
  } finally {
    if (group === current) {
      headBusy = false; $("refresh").disabled = false;
      updateComposer();
      schedule(refreshAgain ? 0 : delay); refreshAgain = false;
    }
  }
}

async function navigate() {
  if (!logged) return;
  closeRename();
  closeThreadMenu();
  closeFind();
  $("chatMenu").hidden = true;
  clearTimeout(listTimer);
  headBase = trackedState = null;
  showComputerApproval();
  if ($("createDialog").open) $("createDialog").close();
  $("interrupt").hidden = true;
  closeAction(true);
  closeQueueDialogs();
  queueFolded = false;
  $("steerHelp").hidden = true;
  if ($("liveDialog").open) $("liveDialog").close();
  $("liveMode").hidden = true;
  liveAfter = liveAvailable = "";
  if ($("modelDialog").open) $("modelDialog").close();
  $("modelButton").hidden=true;
  activeTurn=""; canSteer=false; $("steer").hidden=true;
  $("queueRows").replaceChildren();
  desktopModel=desktopEffort="";
  closePreview();
  const prior = sid;
  saveDraft();
  if (!prior && listLoaded) listTop = $("scrollList").scrollTop;
  ++group; clearTimeout(timer);
  busyOlder = headBusy = listBusy = refreshAgain = paused = loaded = unseen = storageBlocked = stale = false;
  unchanged = failures = followUntil = lastTop = 0;
  const id = location.hash.slice(1);
  sid = sessionId.test(id) ? id : null;
  quickSyncUntil = sid && sid === justCreated ? Date.now()+2500 : 0;
  justCreated = "";
  $("picker").hidden = !!sid; $("chat").hidden = !sid; notice();
  $("requests").replaceChildren(); $("approvalLogin").reset?.();
  prunePhotos(true); turns.clear(); cards.clear(); nextPage = headTag = approvalTag = null;
  $("messages").replaceChildren(); $("text").value = "";
  $("moreThreads").disabled = $("refreshList").disabled = false;
  if (!sid) {
    if (!listLoaded) await list(false);
    else {
      renderList();
      $("scrollList").scrollTop = listTop;
      const row = $("threads").querySelector('[data-thread="' + prior + '"]');
      row?.focus({preventScroll:true});
      scheduleList(1200);
    }
    return;
  }
  $("title").textContent = threads.get(sid)?.title || "原会话";
  $("continuous").hidden = !threads.get(sid)?.continuous;
  $("chatProject").textContent = projects.get(threads.get(sid)?.project) || "";
  $("chatProject").hidden = !$("chatProject").textContent;
  $("title").ariaExpanded = "false";
  $("text").value = drafts.get(sid) || "";
  $("sendState").textContent = ""; $("unlock").hidden = true;
  if (!readOnly) { pendingState(); fitText(); }
  $("approvalLogin").hidden = readOnly || !hasApproval || approvalReady;
  $("approvalState").textContent = readOnly || !hasApproval ? desktopApproval : approvalReady ? "" : "登录原桥以处理审批，也可在电脑端处理。";
  $("queue").hidden = $("awaken").hidden = $("latest").hidden = true;
  $("earlier").disabled = $("awaken").disabled = $("refresh").disabled = false;
  $("earlier").textContent = "加载更早消息";
  $("syncTime").textContent = "";
  progress(offline ? "已离线，等待网络恢复" : "正在读取",offline ? "warn" : "active");
  renderTurns(); schedule(0);
}

function resizeView() {
  const viewport = window.visualViewport;
  if (!viewport || viewport.scale !== 1) return;
  const near = loaded && atBottom();
  document.body.style.setProperty("--view-height",Math.round(viewport.height)+"px");
  document.body.classList.toggle("short",viewport.height <= 520);
  if (sid) replyJump();
  if (near) toBottom();
  else if (sid) latestButton();
}
window.visualViewport?.addEventListener("resize", resizeView);
resizeView();
window.addEventListener("hashchange", navigate);
window.addEventListener("offline", () => {
  networkChanged();
  offline = true; clearTimeout(timer); clearTimeout(listTimer);
  createControls("网络已断开，请恢复连接后再试。");
  if (!sid || paused) return;
  stale = true;
  progress("已离线，等待网络恢复","warn");
  updateComposer();
});
function resume() {
  networkChanged();
  if (document.hidden || offline) { clearTimeout(listTimer); return clearTimeout(timer); }
  if (logged && !$("quotaButton").hidden) {
    clearTimeout(quotaTimer);
    if (Date.now()-quotaTime > 60000) refreshQuota();
    else quotaTimer = setTimeout(refreshQuota,300000);
  }
  if (startupFailed) session();
  else if (!sid && listFailed) list(false);
  else if (!sid) scheduleList(0);
  else schedule(0);
}
window.addEventListener("online", () => { offline = false; networkChanged(); createControls(); resume(); });
document.addEventListener("visibilitychange",resume);
session();
