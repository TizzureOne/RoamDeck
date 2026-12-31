"use strict";
const el = id => document.getElementById(id);
const invoke = window.__TAURI__.core.invoke;
const listen = window.__TAURI__?.event?.listen;
const request = (action, fields = {}) => invoke("control", { action, fields });

let state = null;
let currentView = "home";
let busy = "";
let switchConfirm = "", switchExpiry;
function clearSwitch() {
  switchConfirm = "";
  clearTimeout(switchExpiry);
}
let polling = false;
let timer = null;
let revision = 0;
let unavailable = false;
let feedbackTimer = null;
let editDirectOpen = false;
let editNgrokOpen = false;
let tailscaleIssue = "";
let devicesKey = "";
let lockKey = "";
let welcomeDismissed = false;

// 外出准备组合流程状态（仅由用户本次显式点击触发）
let prep = null; // { phase: "starting_codex"|"starting_direct"|"done"|"failed", error: "", startedAt: number }

const VIEW_TITLES = {
  welcome: "开始使用",
  home: "",
  devices: "已授权浏览器",
  channels: "其他连接方式",
  desktop: "Codex 连接详情",
  settings: "设置与更多工具",
};

const CERT_LABELS = {
  valid: "证书有效",
  expiring: "证书即将到期",
  expired: "证书已过期",
  missing: "尚无证书",
  unreadable: "证书暂不可读",
};

function write(id, text) {
  const node = el(id);
  if (node && node.textContent !== text) node.textContent = text;
}

function setToneClass(node, tone) {
  node.classList.toggle("good", tone === "good");
  node.classList.toggle("warn", tone === "warn");
  node.classList.toggle("bad", tone === "bad");
}

function feedback(message = "", warning = false) {
  clearTimeout(feedbackTimer);
  write("feedback", message);
  el("feedback").classList.toggle("warn", warning);
  if (message && !warning && !busy) {
    feedbackTimer = setTimeout(() => write("feedback", ""), 5500);
  }
}

function formatDate(ts, withYear = false) {
  if (!ts) return "";
  return new Date(ts * 1000).toLocaleString("zh-CN", {
    year: withYear ? "numeric" : undefined,
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatExpiryDate(ts) {
  if (!ts) return "";
  return new Date(ts * 1000).toLocaleDateString("zh-CN", {
    year: "numeric",
    month: "numeric",
    day: "numeric",
  });
}

function formatRelative(ts) {
  if (!ts) return "";
  const diff = Math.max(0, Math.floor(Date.now() / 1000 - ts));
  if (diff < 60) return "刚刚";
  if (diff < 3600) return Math.floor(diff / 60) + " 分钟前";
  if (diff < 86400) return Math.floor(diff / 3600) + " 小时前";
  return Math.floor(diff / 86400) + " 天前";
}

function showView(view) {
  if (unavailable) return;
  if (view !== "desktop") clearSwitch();
  if (view !== "settings") clearUpdate();
  if (view !== "home" && prep?.phase === "starting_codex") clearPrep();
  if (view !== "channels") {
    editDirectOpen = editNgrokOpen = false;
    el("directToken").value = el("ngrokToken").value = "";
    el("directConsent").checked = false;
    el("lanQr").removeAttribute("src");
    write("lanPin", "");
    clearTailscalePair();
    tailscaleIssue = "";
  }
  if (view !== "settings") {
    el("pwdInput").value = "";
    el("pwdInput").type = "password";
    el("showPwdBtn").ariaPressed = "false";
    write("showPwdBtn", "显示");
  }
  currentView = view;
  document.body.dataset.view = view;
  const isHome = view === "home";
  const isWelcome = view === "welcome";
  el("backBtn").hidden = isHome || isWelcome;
  el("brandHead").hidden = !isHome && !isWelcome;
  el("pageTitle").hidden = isHome || isWelcome;
  write("pageTitle", VIEW_TITLES[view] || "");
  el("openSettings").hidden = isWelcome || view === "settings";

  const map = {
    welcome: "viewWelcome",
    home: "viewHome",
    devices: "viewDevices",
    channels: "viewChannels",
    desktop: "viewDesktop",
    settings: "viewSettings",
  };
  for (const [key, id] of Object.entries(map)) {
    el(id).hidden = key !== view;
  }
  window.scrollTo({ top: 0 });
  if (state) render(state);
}

function clearPrep() {
  prep = null;
  el("prepBox").hidden = true;
}

function renderPrep(s) {
  if (!prep) {
    el("prepBox").hidden = true;
    return;
  }
  el("prepBox").hidden = false;
  const d = s.direct || {};
  const devices = d.devices || [];
  const approvalCount = devices.filter(x => x.commandApproval).length;

  const items = [
    {
      s: "done",
      text: "已读取直连设置",
      detail: d.host || d.domain || "",
    },
    {
      s: s.shared ? "done" : prep.phase === "failed" && !s.shared ? "fail" : "active",
      text: s.shared ? "Codex 已共享启动" : "正在共享启动 Codex…",
      detail: prep.phase === "failed" && !s.shared ? prep.error : "",
    },
    {
      s: d.online ? "done" : prep.phase === "failed" && s.shared ? "fail" : prep.phase === "starting_direct" ? "active" : "pending",
      text: d.online ? "HTTPS 入口已开启" : prep.phase === "failed" && s.shared ? "HTTPS 入口启动失败" : "等待开启 HTTPS 入口",
      detail: prep.phase === "failed" && s.shared ? (prep.error || d.error || "请检查公网 IPv6 与域名设置") : "",
    },
    {
      s: d.devicesError ? "fail" : devices.length ? "done" : "pending",
      text: d.devicesError ? "浏览器授权暂时无法读取" : devices.length ? `已有 ${devices.length} 个受信任浏览器` : "尚未授权手机浏览器（开启后可扫码授权）",
      detail: !d.devicesError && devices.length ? (approvalCount ? `其中 ${approvalCount} 个已开启命令审批` : "手机命令审批尚未开启，可在「已授权浏览器」中按需开启") : "",
    },
  ];

  const list = el("prepList");
  list.replaceChildren();
  for (const item of items) {
    const li = document.createElement("li");
    li.className = "prep-item";
    li.dataset.s = item.s;
    const mark = document.createElement("span");
    mark.className = "mark";
    mark.textContent = item.s === "done" ? "✓" : item.s === "fail" ? "×" : item.s === "active" ? "…" : "○";
    const body = document.createElement("div");
    body.textContent = item.text;
    if (item.detail) {
      const sm = document.createElement("small");
      sm.textContent = item.detail;
      body.append(sm);
    }
    li.append(mark, body);
    list.append(li);
  }
  el("prepActions").hidden = prep.phase === "starting_direct";
  write("prepDismiss", prep.phase === "starting_codex" ? "取消后续直连" : "收起");
  write("prepRetry", s.shared ? "重试直连" : "重试共享启动");
  el("prepRetry").disabled = !!busy || unavailable || (!s.shared && s.desktop !== "stopped") ||
    !!s.sharingStarted || !!d.unreadable || !d.configured || !!d.online;
  el("prepRetry").hidden = prep.phase !== "failed";
  el("prepDetail").hidden = prep.phase !== "failed";
}

function renderHero(s) {
  const d = s.direct || {};
  const locked = !!busy || unavailable;
  const devices = d.devices || [];
  const approvalCount = devices.filter(x => x.commandApproval).length;

  // 额外入口共存提醒
  const extras = (s.activeEntries || []).filter(e => e !== "direct");
  el("extraEntriesBadge").hidden = !extras.length;
  if (extras.length) {
    write("extraEntriesBadge", extras.map(entry => {
      if (entry === "tailscale") return s.tailscale?.error ? "Tailscale 已暂停" : "Tailscale IPv4 已开启";
      if (entry === "ngrok") return s.edge === "online" ? "ngrok 已开启" : "ngrok 连接中";
      return "局域网已开启";
    }).join(" · "));
  }

  // 严格按共识 7 态顺序判断
  let tone = "idle";
  let pillText = "尚未设置";
  let pillTone = "";
  let mainText = "连接你的手机";
  let mainMono = false;
  let subText = "配置 IPv6 直连后，外出时只需手机浏览器即可查看进度、引导任务和审批。";
  let alertLevel = "";
  let alertTitle = "";
  let alertBody = "";
  let alertBtn = "";
  let alertHandler = null;

  if (d.online && d.degraded) {
    tone = "warn";
    pillText = "直连已开启 · 有警告";
    pillTone = "warn";
    mainText = d.url || `https://${d.host || d.domain}:${d.port || 48673}/`;
    mainMono = true;
    subText = d.lastSeen ? `最近访问于 ${formatRelative(d.lastSeen)} · 保持电脑唤醒即可随时连接。` : "HTTPS 服务正在运行，等待手机访问。";
    alertLevel = "warn";
    alertTitle = "域名更新或运行出现异常";
    alertBody = d.warning || d.error || "当前连接仍可使用，系统正在自动重试。";
    alertBtn = "查看详情";
    alertHandler = () => showView("channels");
  } else if (d.online) {
    tone = "online";
    pillText = "HTTPS 已开启";
    pillTone = "good";
    mainText = d.url || `https://${d.host || d.domain}:${d.port || 48673}/`;
    mainMono = true;
    subText = d.lastSeen
      ? `最近访问于 ${formatRelative(d.lastSeen)} · 保持电脑唤醒即可继续远程操作。`
      : "本地 HTTPS 服务已就绪，手机打开书签或扫码即可连接。";
  } else if (d.unreadable) {
    tone = "error";
    pillText = "配置异常";
    pillTone = "bad";
    mainText = "检测到已有配置，暂时无法读取";
    subText = "已保留原有配置记录，不会自动覆盖或要求重配。请先查看原因并修复。";
    alertLevel = "error";
    alertTitle = "无法读取直连配置";
    alertBody = d.configError || "配置文件可能损坏或解密失败。";
    alertBtn = "查看详情";
    alertHandler = () => showView("channels");
  } else if (d.active && d.error) {
    tone = "error";
    pillText = "启动异常";
    pillTone = "bad";
    mainText = d.host || d.domain || "IPv6 直连启动失败";
    subText = "入口尚未就绪，可查看下方原因后重试。";
    alertLevel = "error";
    alertTitle = "无法建立 HTTPS 直连";
    alertBody = d.error;
    alertBtn = "重试直连";
    alertHandler = () => act("direct_retry");
  } else if (d.active) {
    tone = "connecting";
    pillText = "正在连接";
    pillTone = "warn";
    mainText = d.message || "正在检查网络与证书…";
    subText = "正在核对公网 IPv6 地址与 HTTPS 证书，请稍候。";
  } else if (s.startup?.waiting) {
    tone = "connecting";
    pillText = "等待恢复";
    pillTone = "warn";
    mainText = s.sharingStarted ? "正在共享启动 Codex" : "等待 Codex 启动";
    subText = "Codex 就绪后将自动恢复原来的 IPv6 直连，也可以在此取消。";
  } else if (d.configured) {
    tone = "idle";
    pillText = "已配置 · 未开启";
    pillTone = "";
    mainText = d.host || d.domain || "IPv6 直连已就绪";
    subText =
      s.desktop === "stopped"
        ? "点下方按钮将自动共享启动 Codex 并开启直连，外出前一步到位。"
        : s.bridge === "read"
          ? "当前本机处于只读模式，需切换至收发模式后才能开启手机直连。"
          : s.desktop === "running" && !s.shared
            ? "开启直连后手机可查看与发消息；当前 Codex 为独立运行，部分桌面任务需回电脑操作。"
            : "原有域名与设置均已保留，点击即可开启手机入口。";
  }

  if (!alertLevel && (s.startup?.error || s.startup?.readError)) {
    alertLevel = "warn";
    alertTitle = "自动恢复需要检查";
    alertBody = s.startup.error || s.startup.readError;
    alertBtn = "启动设置";
    alertHandler = () => showView("settings");
  }
  el("heroCard").dataset.tone = tone;
  write("heroPill", pillText);
  setToneClass(el("heroPill"), pillTone);
  write("heroMain", mainText);
  el("heroMain").classList.toggle("mono", mainMono);
  write("heroSub", subText);

  // 元信息胶囊行（证书 + 信任浏览器 + 审批）
  const metaBox = el("heroMeta");
  metaBox.replaceChildren();
  const metaItems = [];
  if (d.configured && !d.unreadable) {
    if (d.certStatus) {
      const certLabel =
        d.certStatus === "valid" && d.expires
          ? `证书有效至 ${formatExpiryDate(d.expires)}`
          : CERT_LABELS[d.certStatus] || d.certStatus;
      metaItems.push({
        text: certLabel,
        cls: d.certStatus === "valid" ? "meta-good" : d.certStatus === "missing" ? "" : "meta-warn",
      });
    }
    if (d.devicesError) {
      metaItems.push({ text: "浏览器授权暂时无法读取", cls: "meta-warn" });
    } else {
      const devText = devices.length
        ? `已信任 ${devices.length} 个浏览器${approvalCount ? ` · 其中 ${approvalCount} 个可审批命令` : ""}`
        : "尚未授权浏览器";
      metaItems.push({ text: devText, cls: "" });
    }
  }
  metaBox.hidden = !metaItems.length;
  for (const m of metaItems) {
    const sp = document.createElement("span");
    sp.textContent = m.text;
    if (m.cls) sp.className = m.cls;
    metaBox.append(sp);
  }

  // 异常/警告条
  el("heroAlert").hidden = !alertLevel;
  if (alertLevel) {
    el("heroAlert").dataset.level = alertLevel;
    write("heroAlertTitle", alertTitle);
    write("heroAlertBody", alertBody);
    el("heroAlertAction").hidden = !alertBtn;
    write("heroAlertAction", alertBtn);
    el("heroAlertAction").onclick = alertHandler;
    el("heroAlertAction").disabled = locked;
  }

  // 主操作区（按共识自适应状态表）
  const primaryBtn = el("heroPrimary");
  const copyBtn = el("heroCopy");
  const stopBtn = el("heroStop");
  el("heroRetryStatus").hidden = true;
  copyBtn.hidden = !d.online;
  stopBtn.hidden = !d.active && !s.startup?.waiting;
  copyBtn.disabled = locked;
  stopBtn.disabled = locked;
  write("heroStop", busy === "direct_stop" ? "正在关闭…" : s.startup?.waiting ? "取消恢复" : d.online ? "关闭直连" : "取消连接");

  if (prep?.phase === "starting_codex") {
    write("heroPrimary", "正在启动 Codex…");
    primaryBtn.disabled = true;
    primaryBtn.onclick = null;
  } else if (s.startup?.waiting) {
    const canLaunch = s.desktop === "stopped" && !s.sharingStarted;
    write("heroPrimary", canLaunch ? "共享启动 Codex" : "正在恢复直连…");
    primaryBtn.disabled = locked || !canLaunch;
    primaryBtn.onclick = canLaunch ? () => act("shared_start") : null;
  } else if (!d.configured) {
    write("heroPrimary", "设置手机直连");
    primaryBtn.disabled = locked;
    primaryBtn.onclick = () => {
      editDirectOpen = true;
      showView("channels");
    };
  } else if (d.unreadable) {
    write("heroPrimary", "重新检查");
    primaryBtn.disabled = locked;
    primaryBtn.onclick = poll;
  } else if (d.online) {
    write("heroPrimary", "扫码连接");
    primaryBtn.disabled = locked;
    primaryBtn.onclick = openPairDialog;
  } else if (d.active && d.error) {
    write("heroPrimary", busy === "direct_retry" ? "正在重试…" : "重试直连");
    primaryBtn.disabled = locked;
    primaryBtn.onclick = () => act("direct_retry");
  } else if (d.active) {
    write("heroPrimary", "正在开启直连…");
    primaryBtn.disabled = true;
    primaryBtn.onclick = null;
  } else if (s.passwordError || d.devicesError) {
    write("heroPrimary", "查看异常");
    primaryBtn.disabled = locked;
    primaryBtn.onclick = () => showView(s.passwordError ? "settings" : "devices");
    write("heroSub", s.passwordError || d.devicesError);
  } else if (s.bridge === "read") {
    write("heroPrimary", busy === "stop" ? "正在切换…" : "切换至收发模式");
    primaryBtn.disabled = locked;
    primaryBtn.onclick = async () => {
      if (await act("stop")) {
        feedback("已退出只读模式，现在可以开启直连。");
      }
    };
  } else if (s.desktop === "missing") {
    write("heroPrimary", "未找到 Codex Desktop");
    primaryBtn.disabled = true;
    primaryBtn.onclick = null;
  } else if (s.sharingStarted || busy === "shared_start") {
    write("heroPrimary", "正在启动 Codex…");
    primaryBtn.disabled = true;
    primaryBtn.onclick = null;
  } else if (s.desktop === "stopped") {
    write("heroPrimary", "启动 Codex 并开启直连");
    primaryBtn.disabled = locked;
    primaryBtn.onclick = startPrepFlow;
  } else {
    write("heroPrimary", busy === "direct_start" ? "正在开启…" : "开启直连");
    primaryBtn.disabled = locked;
    primaryBtn.onclick = () => act("direct_start");
  }

  renderPrep(s);
}

function renderHomeRows(s) {
  const locked = !!busy || unavailable;
  const d = s.direct || {};
  const sharing = s.sharingStarted || s.desktopSwitch?.running || (busy === "shared_start" && s.desktop === "stopped");

  // 1. Codex Desktop 状态行
  let dState = "检测中";
  let dTone = "";
  let dDesc = "";
  if (s.shared) {
    dState = "已共享";
    dTone = "good";
    dDesc = "手机可引导任务和回答提问，命令审批需单独授权。";
  } else if (sharing) {
    dState = "正在共享启动…";
    dTone = "warn";
    dDesc = "正在检查 Windows 沙箱并连接 Codex…";
  } else if (s.desktop === "running") {
    dState = "独立运行 · 部分受限";
    dTone = "warn";
    dDesc = "部分桌面任务需回到电脑引导或处理审批。";
  } else if (s.desktop === "stopped") {
    dState = "尚未启动";
    dTone = "";
    dDesc = "共享启动后，手机可参与当前任务并回答提问。";
  } else {
    dState = "未找到 Codex";
    dTone = "bad";
    dDesc = "请先安装 Windows 版 Codex Desktop。";
  }
  if (!s.shared && (s.desktopSwitch?.running || s.desktopSwitch?.phase === "failed")) {
    dState = s.desktopSwitch.running ? "正在切换" : "切换未完成";
    dTone = "warn";
    dDesc = s.desktopSwitch.message;
  }
  write("desktopState", dState);
  setToneClass(el("desktopState"), dTone);
  write("desktopInfo", dDesc);
  el("quickSharedStart").hidden = s.shared || sharing || !(s.desktop === "stopped" || canSwitchDesktop(s));
  el("quickSharedStart").disabled = locked;
  write("quickSharedStart", canSwitchDesktop(s) ? "切换到共享后台" : "共享启动");

  // 2. 已授权浏览器行
  const devices = d.devices || [];
  const approvalCount = devices.filter(x => x.commandApproval).length;
  if (d.devicesError || d.unreadable) {
    write("devicesState", "暂时无法读取");
    setToneClass(el("devicesState"), "warn");
    write("devicesInfo", d.devicesError || d.configError);
  } else if (devices.length) {
    write("devicesState", `${devices.length} 个浏览器`);
    setToneClass(el("devicesState"), "good");
    write(
      "devicesInfo",
      approvalCount
        ? `其中 ${approvalCount} 个已允许命令审批 · 点此续期或撤销`
        : "点此续期、管理权限或授权新手机"
    );
  } else {
    write("devicesState", "暂无授权");
    setToneClass(el("devicesState"), "");
    write("devicesInfo", "开启 IPv6 直连后，可在此扫码授权手机浏览器。");
  }

  // 设置角标（登录锁定计数）
  const lockCount = s.locked?.length || 0;
  el("lockBadge").hidden = !lockCount;
  write("lockBadge", String(lockCount));
  el("openSettings").disabled = locked;
}

function httpsEntry(s) {
  if (s?.direct?.online) return s.direct;
  return s?.tailscale?.shared && !s.tailscale.error ? s.tailscale : null;
}

function renderDevicesView(s) {
  const d = s.direct || {};
  const locked = !!busy || unavailable || !!d.unreadable || !!d.devicesError;
  const rows = d.devices || [];

  const online = !!httpsEntry(s);
  el("btnAuthorizeNew").disabled = locked || !online;
  el("btnAuthorizeNew").title = online ? "扫码授权新手机浏览器" : "请先开启原网址的 HTTPS 连接";

  const issue = d.devicesError || d.configError;
  el("devicesErrorBanner").hidden = !issue;
  write("devicesErrorBanner", issue || "");
  el("devicesEmpty").hidden = !!issue || rows.length > 0;

  const sig = JSON.stringify([d.active, online, locked, rows]);
  if (devicesKey === sig) return;
  devicesKey = sig;

  const box = el("devicesList");
  box.replaceChildren();
  for (const dev of rows) {
    const card = document.createElement("div");
    card.className = "device-card";

    const top = document.createElement("div");
    top.className = "device-top";

    const left = document.createElement("div");
    const name = document.createElement("div");
    name.className = "device-name";
    name.textContent = `${dev.name} · ${dev.readOnly ? "仅查看" : "可收发"} · ${dev.id.slice(0, 4)}`;
    const meta = document.createElement("div");
    meta.className = "device-meta";
    const expiry = formatDate(dev.expires, true);
    meta.textContent = `${dev.remember ? "信任" : "临时授权"}至 ${expiry} · 最近使用 ${formatDate(dev.last)}`;
    left.append(name, meta);

    const actions = document.createElement("div");
    actions.className = "device-actions";
    const note = document.createElement("p");
    note.className = "device-renewal";
    note.setAttribute("role", "status");
    note.hidden = !dev.renewUntil;
    if (dev.renewUntil) {
      note.textContent = `请在 ${expiry} 前用原浏览器打开直连，信任将续至 ${formatDate(dev.renewUntil, true)}。`;
    }
    const renew = document.createElement("button");
    renew.type = "button";
    renew.className = "small-btn";
    const label = dev.remember ? "续期 30 天" : "续期 6 小时";
    renew.textContent = dev.renewUntil ? "待同步" : label;
    renew.disabled = locked || !!dev.renewUntil;
    renew.onclick = async () => {
      if (note.hidden) {
        renew.textContent = "确认续期";
        renew.className = "primary small-btn";
        note.hidden = false;
        note.textContent = (dev.remember
          ? "从现在起信任 30 天。请在原期限内用此浏览器打开直连以同步。"
          : "从现在起授权 6 小时，关闭直连后失效。") + (dev.commandApproval ? "命令审批会一并延长。" : "");
        setTimeout(() => {
          if (!renew.isConnected) return;
          renew.textContent = label;
          renew.className = "small-btn";
          note.hidden = true;
        }, 8000);
        return;
      }
      if (await act("direct_renew", { id: dev.id })) {
        const updated = state.direct.devices.find(row => row.id === dev.id);
        if (updated) feedback(updated.renewUntil ? "等待原浏览器同步。" : `授权有效至 ${formatDate(updated.expires, true)}。`);
      }
    };

    const revoke = document.createElement("button");
    revoke.type = "button";
    revoke.className = "quiet small-btn";
    revoke.textContent = "撤销授权";
    revoke.disabled = locked;
    revoke.onclick = async () => {
      if (revoke.textContent === "撤销授权") {
        revoke.textContent = "确认撤销";
        revoke.className = "danger-btn small-btn";
        setTimeout(() => {
          if (revoke.isConnected) {
            revoke.textContent = "撤销授权";
            revoke.className = "quiet small-btn";
          }
        }, 4500);
        return;
      }
      if (await act("direct_revoke", { id: dev.id })) {
        feedback("已撤销该浏览器的授权。");
      }
    };

    actions.append(renew, revoke);
    top.append(left, actions);
    card.append(top, note);

    if (!dev.readOnly) {
      const controls = document.createElement("div");
      controls.className = "device-controls";

      const lifetime = dev.remember ? "随信任保留，重启或升级后仍有效" : "仅本次直连有效";
      const policy = document.createElement("span");
      policy.className = "device-policy" + (dev.commandApproval ? " on" : "");
      policy.textContent = dev.commandApproval
        ? `命令审批已开启 · ${lifetime}`
        : "命令审批已关闭（手机无法批准命令）";

      const grant = document.createElement("button");
      grant.type = "button";
      grant.className = dev.commandApproval ? "small-btn" : "primary small-btn";
      grant.textContent = dev.commandApproval ? "关闭审批" : "开启审批";
      grant.disabled = locked || (!d.active && !online && !dev.commandApproval);
      grant.title = !d.active && !online && !dev.commandApproval ? "请先开启直连后再开启命令审批" : "";
      grant.onclick = async () => {
        if (!dev.commandApproval && grant.textContent === "开启审批") {
          grant.textContent = "确认开启审批";
          policy.textContent = "此浏览器可查看命令与路径并逐条放行。" + lifetime + "。";
          setTimeout(() => {
            if (grant.isConnected) {
              grant.textContent = "开启审批";
              policy.textContent = "命令审批已关闭（手机无法批准命令）";
            }
          }, 5500);
          return;
        }
        if (await act("direct_approval", { id: dev.id, enabled: !dev.commandApproval })) {
          feedback(dev.commandApproval ? "已关闭该浏览器的命令审批。" : "已开启命令审批。");
        }
      };

      controls.append(policy, grant);
      card.append(controls);
    }

    box.append(card);
  }
}

function clearTailscalePair() {
  el("tailscaleActiveBox").hidden = true;
  el("tailscaleQr").removeAttribute("src");
  write("tailscalePin", "");
  write("tailscaleUrl", "");
  write("tailscaleAddress", "");
  write("tailscaleDomain", "");
  el("tailscaleDnsSetup").hidden = true;
}

function renderTailscale(s, locked) {
  const ts = s.tailscale, d = s.direct || {};
  const shared = ts ? ts.shared : d.provider === "dynv6";
  el("tailscaleRemove").hidden = !!ts || !d.tailscaleLinked;
  el("tailscaleRemove").disabled = locked;
  write("tailscaleRemove", d.tailscaleLegacy ? "移除旧版公网备用地址" : "清除本机分流设置");
  const reason = d.tailscaleLegacy ? "旧版曾给原网址添加公网备用地址。请先移除，以免影响 IPv6 访问。"
    : s.desktop !== "running" ? "请先打开电脑上的 Codex。"
    : s.bridge === "read" ? "请先停止只读桥，再开启手机入口。"
    : shared && !["valid","expiring"].includes(d.certStatus) ? "请先开启 IPv6 直连，取得原网址的有效证书。"
    : shared && (d.configError || d.devicesError) ? d.configError || d.devicesError
    : s.passwordError || "";
  const toggle = el("tailscaleToggle");
  toggle.disabled = locked || (!ts && !!reason);
  write("tailscaleToggle", busy === "tailscale_start" ? "正在检测…" : busy === "tailscale_https" ? "正在连接…"
    : busy === "tailscale_stop" ? "正在关闭…"
    : ts ? "关闭 IPv4" : "开启 IPv4");
  write("tailscaleError", ts?.error || tailscaleIssue || s.tailscaleError || (!ts ? reason : ""));
  write("tailscaleSummary", !ts ? shared ? "通过分流 DNS 沿用原来的收藏和授权。首次使用需在 Tailscale 后台设置一次。"
    : "手机和电脑连接同一个 Tailscale 网络，无需公网地址或域名。"
    : ts.error ? "入口已暂停，正在重新检测。"
    : shared && ts.lastSeen ? "已通过 Tailscale IPv4 访问 · " + formatRelative(ts.lastSeen)
    : shared && ts.lastQuery ? "已收到分流查询，等待已授权浏览器访问。"
    : shared ? "电脑端已开启，等待分流查询。"
    : ts.paired ? "已配对 · " + ts.device : ts.device ? "等待原设备重新登录" : "入口已开启，等待手机配对。");
  write("tailscaleHelp", shared ? "手机需要接受 Tailscale DNS 设置。只在 Tailscale 网卡上使用 TCP 和 UDP 53、HTTPS 48673。关闭 IPv4 不会更改公网 IPv6 或浏览器授权。"
    : "核对网址为电脑显示的 100 开头地址。网页使用 HTTP，设备之间由 Tailscale 加密。只输入临时配对码，不要输入电脑密码。");
  if (!ts || ts.error) return clearTailscalePair();
  el("tailscaleActiveBox").hidden = false;
  el("tailscaleQr").hidden = el("tailscalePinTitle").hidden = !!shared;
  if (shared) el("tailscaleQr").removeAttribute("src");
  else if (el("tailscaleQr").getAttribute("src") !== ts.qr) el("tailscaleQr").src = ts.qr;
  write("tailscaleUrlTitle", shared ? "原网址 · HTTPS"
    : "手机开启 Tailscale 后扫码");
  write("tailscaleUrl", ts.url);
  write("tailscalePinTitle", ts.paired ? "再次登录请用新码" : "8 位临时配对码");
  write("tailscalePin", shared ? "" : ts.code);
  write("tailscaleLifetime", shared ? "继续使用原来的收藏，授权不变。断开 Tailscale 后走 IPv6。"
    : "一次配对限一台设备，最长 6 小时。关闭入口或重启漫游终端会结束配对。");
  const setup = el("tailscaleDnsSetup");
  if (shared && setup.hidden) setup.open = !ts.lastSeen && !ts.lastQuery;
  setup.hidden = !shared;
  write("tailscaleAddress", shared ? ts.dnsAddress : "");
  write("tailscaleDomain", shared ? ts.dnsDomain : "");
  for (const id of ["tailscaleAdmin","tailscaleCopyAddress","tailscaleCopyDomain"]) el(id).disabled = locked;
  el("tailscaleCopy").disabled = locked;
}

function renderChannelsView(s) {
  const locked = !!busy || unavailable;
  const d = s.direct || {};

  // 1. IPv6 卡片
  write(
    "directCardSummary",
    d.unreadable
      ? "原配置暂时无法读取：" + (d.configError || "请检查并修复")
      : d.configured
        ? `${d.host || d.domain} · ${d.online ? "已开启" : d.active ? "连接中" : "未开启"}`
        : "尚未配置动态域名（支持 dynv6 / Duck DNS）"
  );
  if (d.unreadable || d.active) {
    editDirectOpen = false;
    el("directToken").value = "";
  }
  el("btnEditDirect").hidden = d.active || editDirectOpen || d.unreadable;
  el("btnEditDirect").disabled = locked || !!s.tailscale?.shared;
  el("btnToggleDirectSub").hidden = !d.configured || (!d.active && d.unreadable) || editDirectOpen;
  el("btnToggleDirectSub").disabled = locked || (!d.active && (s.desktop !== "running" ||
    s.bridge === "read" || !!s.sharingStarted || !!d.devicesError || !!s.passwordError));
  write("btnToggleDirectSub", d.active ? "关闭直连" : "开启直连");
  el("directForm").hidden = !editDirectOpen;
  if (editDirectOpen) {
    el("directToken").placeholder = d.configured ? "域名不变时留空沿用" : "粘贴仅限专用区域的更新令牌";
    for (const inp of el("directForm").querySelectorAll("input,select,button")) inp.disabled = locked;
  }
  write(
    "directCertTime",
    d.expires
      ? `证书状态：${CERT_LABELS[d.certStatus] || d.certStatus} · 有效至 ${formatExpiryDate(d.expires)}${d.updated ? `（地址核对于 ${formatDate(d.updated)}）` : ""}`
    : d.certStatus === "unreadable" ? "暂时无法核对证书，请检查当前 Windows 账户和证书文件。"
    : "验证域名后将自动申请并续签 Let’s Encrypt HTTPS 证书。"
  );
  el("directAllow").disabled = locked;
  el("directRemove").disabled = locked || d.active;

  renderTailscale(s, locked);

  // 局域网卡片
  const lan = s.lan;
  write(
    "lanSummary",
    lan
      ? `已开启 · ${lan.url}${lan.paired ? ` · 已配对 ${lan.device}` : ""}`
      : "手机与电脑连接同一路由器，扫码输入 8 位临时配对码即可使用。"
  );
  el("lanSetupBox").hidden = !!lan;
  el("lanActiveBox").hidden = !lan;
  write("lanToggle", busy === "lan_start" ? "正在开启…" : busy === "lan_stop" ? "正在关闭…" : lan ? "关闭局域网" : "开启局域网");

  if (lan) {
    if (el("lanQr").getAttribute("src") !== lan.qr) el("lanQr").src = lan.qr;
    write("lanUrl", lan.url);
    write("lanPin", lan.code);
    write("lanPinTitle", lan.paired ? "再次登录请用新码" : "8 位临时配对码");
    const prefix = lan.port === 8792 ? "备用端口 8792 · " : "";
    write(
      "lanDevice",
      prefix + (lan.paired ? "已配对 " + lan.device : lan.device ? "等待原手机重新配对" : "局域网已开启，等待手机扫码")
    );
    write("lanRuleHint", `可在 Windows 放行专用网段 ${lan.network} 访问本程序的 TCP ${lan.port} 端口。`);
    el("lanAllow").disabled = locked;
    el("lanRemove").disabled = locked;
  } else {
    el("lanQr").removeAttribute("src");
    write("lanPin", "");
    const picker = el("lanAddress");
    const choices = s.lanChoices || [];
    if (picker.dataset.choices !== choices.join(",")) {
      picker.replaceChildren(...choices.map(ip => new Option(ip, ip)));
      picker.dataset.choices = choices.join(",");
    }
    write(
      "lanHint",
      busy === "lan_networks"
        ? "正在读取专用网络…"
        : choices.length
          ? "优先使用 8791，占用时自动切换 8792。"
          : "未检测到专用网卡。请确认 Windows 当前网络已设为「专用」后点重新检测。"
    );
    el("lanAddress").disabled = locked;
    el("lanRefresh").disabled = locked;
  }

  // ngrok 备用卡片
  el("lanToggle").disabled = locked || (!lan && (!el("lanAddress").value || s.desktop !== "running" ||
    s.bridge === "read" || !!s.passwordError));
  const linking = ["connecting", "reconnecting", "online"].includes(s.edge);
  const ngrokOnline = s.edge === "online" && !!s.url;
  write(
    "ngrokSummary",
    s.configError || s.passwordError || (s.configured
      ? `${s.domain} · ${s.email} · ${ngrokOnline ? "已连接" : linking ? "连接中" : s.edge === "failed" ? "连接失败" : "未开启"}`
      : "无法使用 IPv6 直连时的备用方案，需先设置本机访问密码。")
  );
  el("ngrokUrlLine").hidden = !ngrokOnline;
  write("ngrokUrlLine", s.url || "");
  el("ngrokQrBtn").hidden = !ngrokOnline || !s.qr;
  el("ngrokQrBtn").disabled = locked;
  el("ngrokEditBtn").hidden = linking || editNgrokOpen;
  el("ngrokEditBtn").disabled = locked || !!s.configError || !!s.passwordError;
  write("ngrokEditBtn", s.configured ? "修改配置" : "配置 ngrok");
  el("ngrokToggleBtn").hidden = !s.configured || editNgrokOpen;
  el("ngrokToggleBtn").disabled = locked || (!linking && (s.desktop !== "running" || s.bridge === "read" || !s.hasPassword || !!s.configError));
  write("ngrokToggleBtn", linking ? "关闭" : "开启");
  el("ngrokForm").hidden = !editNgrokOpen;
  if (editNgrokOpen) {
    el("ngrokToken").placeholder = s.configured ? "留空沿用已保存的凭据" : "粘贴 ngrok Authtoken";
    for (const inp of el("ngrokForm").querySelectorAll("input,button")) inp.disabled = locked;
  }
}

function canSwitchDesktop(s) {
  return !!s.desktopSwitch && s.desktop === "running" && !s.shared && !s.sharingStarted;
}

function renderDesktopView(s) {
  const locked = !!busy || unavailable;
  const sharing = s.sharingStarted || s.desktopSwitch?.running || (busy === "shared_start" && s.desktop === "stopped");
  const independent = canSwitchDesktop(s);
  if (!independent || s.desktopSwitch?.running) clearSwitch();
  write(
    "desktopDetailTitle",
    s.shared ? "Codex Desktop · 已共享" : sharing ? "Codex Desktop · 正在切换" :
      s.desktop === "running" ? "Codex Desktop · 独立运行" :
      s.desktop === "stopped" ? "Codex Desktop · 尚未启动" : "未找到 Codex Desktop"
  );
  write(
    "desktopDetailDesc",
    s.shared
      ? "当前已通过共享后台连接，手机可直接引导运行中的任务和回答提问。"
      : sharing
        ? "正在通过共享模式启动 Codex，请稍候…"
        : s.desktop === "running"
          ? "当前为独立后台。切换后，你可以在手机上引导桌面任务或回答问题。"
          : s.desktop === "stopped"
            ? "点击右侧按钮可直接以共享模式启动 Codex。"
            : "请先安装并登录 Windows 版 Codex Desktop。"
  );
  if (!s.shared && (s.desktopSwitch?.running || s.desktopSwitch?.phase === "failed")) {
    write("desktopDetailDesc", s.desktopSwitch.message);
  }
  el("desktopSharedBtn").hidden = s.shared || sharing || !!switchConfirm || !(s.desktop === "stopped" || independent);
  el("desktopSharedBtn").disabled = locked;
  write("desktopSharedBtn", independent ? "切换到共享后台" : "共享启动 Codex");
  el("switchPrompt").hidden = !switchConfirm;
  el("switchConfirm").disabled = el("switchCancel").disabled = locked;
}

let checkedOnLaunch = false;
let savedUpdateKey = "";
let updateConfirm = null, updateExpiry, updateIssue = "";
function clearUpdate(message = "") {
  clearTimeout(updateExpiry);
  updateConfirm = null;
  updateIssue = message;
}
function updateScope(s) {
  return JSON.stringify([s.update?.version, !!s.update?.incremental, s.shared, s.bridge, s.activeEntries, !!s.startup?.armed]);
}
function renderUpdate(u) {
  if (updateConfirm && (u?.state !== "ready" || u.blocker || u.deferred || updateConfirm.scope !== updateScope(state)))
    clearUpdate("运行状态已变化，请重新检查。");
  el("updateCard").hidden = !u;
  if (!u) return;
  const downloading = u.state === "downloading";
  const ready = u.state === "ready";
  const checking = u.state === "checking";
  const shared = ready && state.shared;
  const patch = !!u.incremental;
  const locked = !!busy || unavailable || u.state === "installing" || checking || downloading;
  const percent = Math.floor(100 * u.received / (u.total || 1));
  const version = "v" + u.version;
  const messages = {
    idle: u.checked ? "上次检查于 " + formatDate(u.checked) : "从 GitHub 获取正式版，安装前会校验签名和文件。",
    checking: "正在检查更新…",
    current: "已是最新版本 · " + formatRelative(u.checked) + "检查",
    available: "发现 " + version + (patch ? " · 增量包 " : " · 完整包 ") + (u.total / 1048576).toFixed(1) + " MB",
    downloading: "正在下载 " + version + " · " + percent + "%",
    ready: u.deferred ? version + " 已准备好，下次启动漫游终端时自动更新。" :
      patch ? (busy === "update_prepare" || busy === "update_install" ? "正在核对增量包和本机文件…" :
      version + " 增量包已校验。现在更新只重启漫游终端，Codex 继续运行。") :
      busy === "update_prepare" ? "正在检查共享后台的任务和排队消息…" :
      busy === "update_install" && shared ? "正在复查任务并等待 Codex 正常退出…" :
      updateConfirm ? "刚才检查时后台空闲，请在 60 秒内确认。" :
      shared ? version + " 需要完整安装。现在安装会退出 Codex，更新后自动恢复共享启动。" :
      version + " 已校验，退出应用后将打开安装向导。",
    installing: patch ? "正在安装增量包，漫游终端将自动重启…" : "正在打开安装向导…",
  };
  write("openUpdate", u.version ? (u.deferred ? "已安排 " : ready ? "待安装 " : "有新版 ") + version : "v" + u.current);
  el("openUpdate").toggleAttribute("data-new", !!u.version);
  write("updateVersion", "当前 v" + u.current);
  write("updateStatus", messages[u.state] || "");
  write("updateNotes", u.notes);
  el("updateNotes").hidden = !u.notes;
  write("updateBlocker", u.blocker);
  el("updateBlocker").hidden = !ready || !u.blocker || u.deferred;
  el("updateLater").hidden = !ready || !u.canDefer || !!updateConfirm;
  write("updateLaterHint", u.deferred ? (patch ? "手机连接和 Codex 任务不受影响。" :
    "如果共享后台仍在运行，会继续等待，不会退出 Codex。") :
    "想让两个程序都继续运行，可以下次启动再更新。");
  write("updateDefer", u.deferred ? "取消安排" : "下次启动时更新");
  el("updateDefer").disabled = locked;
  el("updateDefer").classList.toggle("primary", !u.deferred);
  write("updateError", updateIssue || u.error);
  el("updateFull").hidden = !patch || !!u.deferred || !!updateConfirm ||
    (!u.error && !updateIssue && !el("updateOptions").open);
  el("updateFull").disabled = locked;
  el("updatePrompt").hidden = !updateConfirm;
  el("updateConfirm").disabled = el("updateCancel").disabled = locked;
  write("updateQuestion", patch ? "重启漫游终端并安装 " + version + "？" : "退出 Codex 并安装 " + version + "？");
  write("updateImpact", patch ? "Codex 保持运行，正在进行的任务和排队消息都会保留。" :
    "请先保存草稿。确认后会再次检查任务，空闲时关闭 Codex 和 ChatGPT 窗口。安装完成后会自动打开漫游终端并共享启动 Codex。");
  write("updateConfirm", patch ? "确认更新" : "确认退出并安装");
  el("updateConnections").hidden = !state.activeEntries?.length && state.bridge === "off";
  write("updateConnections", state.startup?.armed ?
    "更新会断开连接。重启后将按原设置尝试恢复 IPv6 直连，其他入口需手动开启。" :
    "更新会断开连接，完成后需要手动重新开启手机入口。");
  el("updateProgress").hidden = !downloading;
  el("updateProgress").max = u.total || 1;
  el("updateProgress").value = u.received;
  el("updateCheck").disabled = locked || !!updateConfirm || !!u.deferred;
  write("updateCheck", checking ? "检查中…" : "检查更新");
  el("updateNext").hidden = !!u.deferred || !!updateConfirm || (!ready && u.state !== "available");
  el("updateNext").disabled = locked || (ready && !!u.blocker);
  el("updateNext").classList.toggle("primary", !ready || !u.canDefer);
  write("updateNext", patch ? (ready ? "现在更新" : "下载增量包") :
    shared ? "检查并安装" : ready ? "退出并安装" : "下载更新");
  const key = JSON.stringify([u.mode, u.proxy, u.auto]);
  if (savedUpdateKey !== key) {
    savedUpdateKey = key;
    el("updateMode").value = u.mode;
    el("updateProxy").value = u.proxy;
    el("updateAuto").checked = u.auto;
    el("updateAddress").hidden = u.mode !== "manual";
    write("updateSummary", "更新设置与代理 · " + el("updateMode").selectedOptions[0].textContent);
  }
  for (const input of el("updateForm").querySelectorAll("button,input,select")) input.disabled = locked || !!updateConfirm;
}

async function saveUpdate() {
  const mode = el("updateMode").value;
  const proxy = mode === "manual" ? el("updateProxy").value.trim() : "";
  const auto = el("updateAuto").checked;
  write("updateFormError", "");
  if (savedUpdateKey === JSON.stringify([mode, proxy, auto])) return true;
  return act("update_configure", {mode, proxy, auto});
}

function renderStartup(p, locked) {
  el("startupCard").hidden = !p;
  if (!p) return;
  el("autoStart").checked = p.autoStart;
  el("autoStart").disabled = locked || !!p.autoError;
  write("autoStartHelp", p.autoStart ?
    "登录后在托盘运行。若未生效，请检查 Windows 设置中的「应用 → 启动」。" :
    "登录 Windows 后在托盘运行，不弹出主窗口。");
  el("autoStartError").hidden = !p.autoError;
  write("autoStartError", p.autoError);
  el("loginShared").checked = !!p.loginShared;
  el("loginShared").disabled = locked || !!p.readError || !p.autoStart;
  write("loginSharedHelp", !p.autoStart ? "先开启「随系统启动」，登录后才能自动打开共享的 Codex。" :
    "手机直连关着也会打开 Codex。请关闭 Windows 里 ChatGPT 自己的启动项，已打开的 Codex 会保持原样。");
  el("restoreDirect").checked = p.restoreDirect;
  el("restoreDirect").disabled = locked || !!p.readError;
  el("restoreOptions").hidden = !p.restoreDirect;
  el("startShared").value = p.startShared ? "shared" : "wait";
  el("startShared").disabled = locked || !!p.readError;
  const issue = p.error || p.readError;
  write("resumeStatus", issue ? "恢复需要检查" : p.waiting ? "正在等待 Codex" : p.armed ?
    "下次恢复直连" : p.restoreDirect ? "等待开启直连" : "手动开启直连");
  setToneClass(el("resumeStatus"), issue || p.waiting ? "warn" : p.armed ? "good" : "");
  write("resumeHint", !p.armed ? "请先手动开启一次直连，连接成功后才会记住。" :
    p.startShared ? "已运行的 Codex 会保持原来的启动方式。" : "等待期间，手机入口保持关闭。");
  write("startupError", startupError || issue);
}

let startupError = "";
async function changeStartup(field, enabled) {
  startupError = "";
  if (await act("startup_configure", { [field]: enabled })) {
    feedback(field === "restoreDirect" && !enabled && state.direct?.active ?
      "已关闭自动恢复，本次直连保持开启。" : "启动偏好已保存。");
  }
}

function renderSettingsView(s) {
  const locked = !!busy || unavailable;
  const running = s.bridge !== "off";
  renderStartup(s.startup, locked);

  // 本机访问密码
  write(
    "pwdSummary",
    s.passwordError ? "检测到原有登录设置，暂时无法读取。" : s.hasPassword
      ? `已设置（账号：${s.username || "admin"}）· 供本机预览与 ngrok 登录使用。IPv6 直连与局域网无需此密码。`
      : "尚未设置。使用 IPv6 直连或局域网不需要此密码；仅在需要「本机密码预览」或「ngrok」时设置。"
  );
  el("pwdErrorBanner").hidden = !s.passwordError && !s.configError;
  write("pwdErrorBanner", s.passwordError || s.configError || "");
  el("pwdForm").hidden = s.hasPassword || !!s.passwordError || !!s.configError;
  el("openNoteBtn").hidden = !s.hasNote;
  el("openNoteBtn").disabled = locked;
  if (!s.hasPassword) {
    for (const inp of el("pwdForm").querySelectorAll("input,button")) inp.disabled = locked;
  }

  // 登录锁定列表
  const locks = s.locked || [];
  el("lockSection").hidden = !locks.length;
  const sig = JSON.stringify([s.bridge, locked, locks]);
  if (lockKey !== sig) {
    lockKey = sig;
    const box = el("lockRows");
    box.replaceChildren();
    write(
      "lockHint",
      s.bridge === "read"
        ? "请先退出只读模式后再解除锁定。"
        : "以下地址连续输错密码，确认是自己的设备后再解锁。"
    );
    for (const row of locks) {
      const line = document.createElement("div");
      line.className = "lock-row";
      const info = document.createElement("div");
      const ip = document.createElement("strong"), when = document.createElement("small");
      ip.textContent = row.ip;
      when.className = "muted-text";
      when.textContent = formatDate(row.blockedAt);
      info.append(ip, document.createElement("br"), when);
      line.append(info);
      if (s.bridge === "write") {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "small-btn";
        btn.textContent = "解除锁定";
        btn.disabled = locked;
        btn.onclick = async () => {
          if (btn.textContent === "解除锁定") {
            btn.textContent = "确认解锁";
            return;
          }
          if (await act("unlock_login", { id: row.id })) feedback("已解除该地址的登录锁定。");
        };
        line.append(btn);
      }
      box.append(line);
    }
  }

  // 本机预览与底层控制
  write("bridgeStateBadge", { write: "运行中（可收发）", read: "运行中（只读）", off: "已停止" }[s.bridge] || s.bridge);
  setToneClass(el("bridgeStateBadge"), running ? "good" : "");
  write(
    "bridgeDetail",
    `本机端口 127.0.0.1:${s.localPort || 8791}${running ? " · 正在运行" : " · 开启直连或局域网时会自动启动"}`
  );
  if (running) el("readonlyToggle").checked = s.bridge === "read";
  el("readonlyToggle").disabled = running || locked;
  el("localPreviewBtn").disabled = !running || locked || !s.hasPassword;
  el("localPreviewBtn").title = !s.hasPassword ? "请先设置本机访问密码" : "";
  el("localStartBtn").hidden = running;
  el("localStartBtn").disabled = locked || s.desktop !== "running" || !s.hasPassword;
  el("localStartBtn").title = !s.hasPassword ? "请先在上方设置本机访问密码" : "";
  el("stopAllBtn").hidden = !running;
  el("stopAllBtn").disabled = locked;
}

function renderPairDialog(s) {
  if (!el("pairDialog").open) return;
  const d = s.direct || {};
  const locked = !!busy || unavailable;
  const entry = httpsEntry(s);
  if (!entry) {
    el("pairDialog").close();
    return;
  }
  if (el("pairQr").getAttribute("src") !== entry.qr) el("pairQr").src = entry.qr;
  write("pairUrl", entry.url || "");
  write("pairPin", d.code ? d.code.slice(0, 5) + " " + d.code.slice(5) : "");
  write("pairPinHint", d.code ? "10 位一次性授权码" : "用手机浏览器扫码打开");
  write(
    "pairUntil",
    d.code
      ? `${d.readOnly ? "仅查看会话" : "可收发消息"} · ${d.seconds} 秒内有效`
      : "新手机首次登录请点下方「生成一次性授权码」，可在手机选择信任 30 天。"
  );
  write("pairGenBtn", d.code ? "取消授权码" : "生成一次性授权码");
  if (d.code) el("pairReadOnly").checked = !!d.readOnly;
  el("pairReadOnly").disabled = locked || !!d.code;
  el("pairGenBtn").disabled = locked;
  el("pairCopyBtn").disabled = locked;
}

function render(s) {
  state = s;
  if (unavailable) feedback();
  unavailable = false;
  if (el("ngrokQrDialog").open && (!s.qr || !s.url || s.edge !== "online" || s.url !== el("ngrokQrUrl").textContent))
    el("ngrokQrDialog").close();
  if (prep?.phase === "done" && !s.direct?.online) clearPrep();
  if (prep?.phase === "failed" && s.direct?.online) prep.phase = "done";
  for (const control of el("viewWelcome").querySelectorAll("button")) control.disabled = !!busy;

  // 若首次未初始化且用户未跳过，展示欢迎页
  if (!s.setup && !welcomeDismissed && currentView === "home") {
    currentView = "welcome";
    document.body.dataset.view = "welcome";
    el("backBtn").hidden = true;
    el("brandHead").hidden = false;
    el("pageTitle").hidden = true;
    el("openSettings").hidden = true;
    el("viewWelcome").hidden = false;
    el("viewHome").hidden = true;
  }

  renderHero(s);
  renderUpdate(s.update);
  renderHomeRows(s);
  if (currentView === "devices") renderDevicesView(s);
  if (currentView === "channels") renderChannelsView(s);
  if (currentView === "desktop") renderDesktopView(s);
  if (currentView === "settings") renderSettingsView(s);
  renderPairDialog(s);
}

async function act(action, fields = {}) {
  if (busy || unavailable) return false;
  if (action.startsWith("update_")) clearUpdate();
  busy = action;
  revision++;
  if (state) render(state);
  feedback();
  if (["direct_allow", "direct_remove", "lan_allow", "lan_remove"].includes(action)) {
    feedback("请在 Windows 系统管理员提示中确认…");
  }
  try {
    const fresh = await request(action, fields);
    if (action === "update_prepare" && currentView === "settings") {
      if (!fresh.updateConfirm) throw Error("未能确认共享状态，请重新检查。");
      updateConfirm = {token:fresh.updateConfirm, version:fields.version, scope:updateScope(fresh)};
      delete fresh.updateConfirm;
      updateExpiry = setTimeout(() => {
        clearUpdate("确认已过期，尚未退出。请重新检查。");
        if (state && !unavailable) renderUpdate(state.update);
      }, 60000);
    }
    if (action === "shared_start" && fields.prepare && fresh.switchConfirm && currentView === "desktop") {
      switchConfirm = fresh.switchConfirm;
      delete fresh.switchConfirm;
      switchExpiry = setTimeout(() => {
        clearSwitch();
        if (state && !unavailable && currentView === "desktop") renderDesktopView(state);
      }, 60000);
    }
    render(fresh);
    return true;
  } catch (err) {
    const msg = String(err);
    if (
      action.startsWith("tailscale_") ||
      ["startup_configure", "start", "stop", "publish", "disconnect", "lan_start", "lan_stop", "direct_start", "direct_stop",
       "direct_revoke", "direct_renew", "direct_pair", "direct_approval", "direct_cancel",
       "update_prepare", "update_install", "update_defer", "update_full"].includes(action)
    ) {
      try { render(await request("status")); }
      catch (statusErr) { statusFailed(statusErr); return false; }
    }
    if (["update_prepare", "update_install", "update_defer", "update_full"].includes(action)) updateIssue = msg;
    else if (action === "startup_configure") startupError = msg;
    else if (action === "update_configure") {
      el("updateOptions").open = true;
      write("updateFormError", msg);
    }
    else if (currentView === "channels" && action.startsWith("tailscale_")) tailscaleIssue = msg;
    else if (currentView === "channels" && editDirectOpen) write("directFormError", msg);
    else if (currentView === "channels" && editNgrokOpen) write("ngrokError", msg);
    else if (currentView === "settings" && action === "setup") write("pwdFormError", msg);
    else if (el("pairDialog").open) write("pairMsg", msg);
    else feedback(msg, true);
    return false;
  } finally {
    busy = "";
    if (!unavailable && state) render(state);
    planPoll();
  }
}

async function startPrepFlow() {
  if (busy || unavailable || !state?.direct?.configured || state.direct.unreadable ||
      state.desktop !== "stopped" || state.sharingStarted || state.bridge === "read") return;
  const attempt = prep = { phase: "starting_codex", host: state.direct.host, error: "", startedAt: Date.now() };
  render(state);
  const ok = await act("shared_start");
  if (!ok && prep === attempt && !unavailable) {
    prep = { phase: "failed", error: el("feedback").textContent || "共享启动 Codex 失败。", startedAt: Date.now() };
    render(state);
  }
}

function openPairDialog() {
  if (!httpsEntry(state) || unavailable) return;
  write("pairMsg", "");
  el("pairDialog").showModal();
  renderPairDialog(state);
}

function statusFailed(err) {
  unavailable = true;
  clearPrep();
  clearSwitch();
  clearUpdate();
  if (currentView !== "home") {
    currentView = "home";
    document.body.dataset.view = "home";
    for (const section of document.querySelectorAll(".view")) section.hidden = section.id !== "viewHome";
    el("backBtn").hidden = el("pageTitle").hidden = true;
    el("brandHead").hidden = false;
  }
  for (const id of ["heroMeta", "heroAlert", "extraEntriesBadge", "quickSharedStart"]) el(id).hidden = true;
  el("openSettings").disabled = true;
  write("lanPin", "");
  el("lanQr").removeAttribute("src");
  clearTailscalePair();
  write("ngrokUrlLine", "");
  write("desktopState", "状态未知");
  write("desktopInfo", "正在重新检查连接。");
  write("devicesState", "状态未知");
  write("devicesInfo", "暂时无法确认授权状态。");
  setToneClass(el("desktopState"), "warn");
  setToneClass(el("devicesState"), "warn");
  if (el("pairDialog").open) el("pairDialog").close();
  if (el("ngrokQrDialog").open) el("ngrokQrDialog").close();
  el("heroCard").dataset.tone = "error";
  write("heroPill", "状态未知");
  setToneClass(el("heroPill"), "bad");
  write("heroMain", "暂时无法确认连接状态");
  el("heroMain").classList.remove("mono");
  write("heroSub", "正在重试连接本地服务。若持续失败，请从托盘完全退出后重新打开。");
  el("heroPrimary").disabled = true;
  el("heroCopy").hidden = true;
  el("heroStop").hidden = true;
  el("heroRetryStatus").hidden = false;
  feedback(String(err), true);
}

function planPoll() {
  clearTimeout(timer);
  const fast =
    state &&
    (["checking","downloading"].includes(state.update?.state) || state.sharingStarted || state.desktopSwitch?.running ||
      prep?.phase === "starting_codex" ||
      prep?.phase === "starting_direct" ||
      ["connecting", "reconnecting"].includes(state.edge) ||
      (state.direct?.active && !state.direct?.online) ||
      (el("pairDialog").open && state.direct?.code));
  timer = setTimeout(poll, fast ? 900 : document.hidden ? 10000 : 3500);
}

async function poll() {
  if (busy || polling) return;
  clearTimeout(timer);
  const ticket = revision;
  polling = true;
  el("heroRetryStatus").disabled = true;
  try {
    const fresh = await request("status");
    if (ticket !== revision || busy) return;
    render(fresh);
    if (!checkedOnLaunch) {
      checkedOnLaunch = true;
      const u = fresh.update;
      if (u?.auto && u.state !== "ready" && Date.now() / 1000 - u.checked >= 86400) {
        await act("update_check");
      }
    }

    // 处理外出准备组合流程的推进与超时保护（仅本次点击触发）
    if (prep && prep.phase === "starting_codex") {
      if (Date.now() - prep.startedAt > 45000 || fresh.direct?.host !== prep.host ||
          !fresh.direct?.configured || fresh.direct.unreadable || fresh.bridge === "read" ||
          fresh.direct.devicesError || fresh.passwordError) {
        prep = { phase: "failed", error: "等待超时或连接条件已变化，已取消后续直连。请重新检查。", startedAt: prep.startedAt };
        render(fresh);
      } else if (fresh.shared && fresh.desktop === "running") {
        prep.phase = "starting_direct";
        render(fresh);
        if (!fresh.direct?.active) {
          const ok = await act("direct_start");
          if (unavailable || !prep) return;
          if (!ok) {
            prep = { phase: "failed", error: el("feedback").textContent || "开启直连失败。", startedAt: prep.startedAt };
            render(state);
          } else {
            prep.phase = state.direct?.online ? "done" : "starting_direct";
            render(state);
          }
        } else {
          prep.phase = fresh.direct?.online ? "done" : "starting_direct";
          render(fresh);
        }
      } else if (fresh.desktop === "running" && !fresh.sharingStarted) {
        // Codex 被其他方式独立启动，立即停止组合联动
        prep = { phase: "failed", error: "检测到 Codex 以独立模式运行，已停止自动开启直连。", startedAt: prep.startedAt };
        render(fresh);
      } else if (!fresh.sharingStarted && Date.now() - prep.startedAt > 8000) {
        prep = { phase: "failed", error: "共享启动未完成或已取消，请重试。", startedAt: prep.startedAt };
        render(fresh);
      }
    } else if (prep && prep.phase === "starting_direct") {
      if (fresh.direct?.online) {
        prep.phase = "done";
        render(fresh);
      } else if (fresh.direct?.error || !fresh.direct?.active) {
        prep = { phase: "failed", error: fresh.direct?.error || "HTTPS 入口未能启动。", startedAt: prep.startedAt };
        render(fresh);
      }
    }

  } catch (err) {
    if (ticket === revision && !busy) statusFailed(err);
  } finally {
    polling = false;
    el("heroRetryStatus").disabled = false;
    planPoll();
  }
}

// 导航与按钮绑定
el("backBtn").onclick = () => {
  editDirectOpen = false;
  editNgrokOpen = false;
  showView("home");
};
el("openSettings").onclick = () => showView("settings");
el("openToolsBtn").onclick = () => showView("settings");
el("openUpdate").onclick = () => {
  showView("settings");
  el("updateCard").scrollIntoView({block:"start"});
};
el("autoStart").onchange = e => changeStartup("autoStart", e.target.checked);
el("loginShared").onchange = e => changeStartup("loginShared", e.target.checked);
el("restoreDirect").onchange = e => changeStartup("restoreDirect", e.target.checked);
el("startShared").onchange = e => changeStartup("startShared", e.target.value === "shared");
el("updateMode").onchange = () => {
  el("updateAddress").hidden = el("updateMode").value !== "manual";
  write("updateFormError", "");
};
el("updateForm").onsubmit = async event => {
  event.preventDefault();
  if (await saveUpdate()) feedback("更新设置已保存。");
};
el("updateCheck").onclick = async () => {
  if (await saveUpdate()) await act("update_check");
};
el("updateDefer").onclick = async () => {
  const u = state.update;
  if (u.state === "ready" && u.canDefer) await act("update_defer", {version:u.version,enabled:!u.deferred});
};
el("updateOptions").addEventListener("toggle", () => { if (state) renderUpdate(state.update); });
el("updateFull").onclick = async () => {
  if (state.update.incremental) await act("update_full", {version:state.update.version});
};
el("updateNext").onclick = async () => {
  const u = state.update;
  if (u.state === "ready" && state.shared) {
    if (await act("update_prepare", {version:u.version}) && updateConfirm) {
      el("updatePrompt").scrollIntoView({block:"nearest"});
      el("updateCancel").focus({preventScroll:true});
    }
  } else if (u.state === "ready") await act("update_install", {version:u.version});
  else if (u.state === "available" && await saveUpdate()) await act("update_download");
};
el("updateCancel").onclick = () => {
  clearUpdate();
  renderUpdate(state.update);
  el("updateNext").focus();
};
el("updateConfirm").onclick = async () => {
  if (!updateConfirm || busy || unavailable) return;
  const {token, version} = updateConfirm;
  await act("update_install", {version,confirm:token});
};
el("openChannels").onclick = async () => {
  showView("channels");
  if (state && !state.lan) await act("lan_networks");
};
el("extraEntriesBadge").onclick = async () => {
  showView("channels");
  if (state?.tailscale) return el("cardTailscale").scrollIntoView({block:"center"});
  if (state && !state.lan) await act("lan_networks");
};
el("rowDesktop").onclick = () => showView("desktop");
el("rowDesktop").onkeydown = e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); showView("desktop"); } };
el("rowDevices").onclick = () => { devicesKey = ""; showView("devices"); };
el("rowDevices").onkeydown = e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); devicesKey = ""; showView("devices"); } };

function shareDesktop() {
  if (canSwitchDesktop(state)) {
    if (currentView !== "desktop") showView("desktop");
    act("shared_start", {prepare:"independent"});
  } else if (state.desktop === "stopped") act("shared_start");
}
el("quickSharedStart").onclick = el("desktopSharedBtn").onclick = shareDesktop;
el("switchCancel").onclick = () => { clearSwitch(); renderDesktopView(state); };
el("switchConfirm").onclick = () => {
  if (!switchConfirm || busy || unavailable) return;
  const confirm = switchConfirm;
  clearSwitch();
  act("shared_start", {confirm});
};
el("heroRetryStatus").onclick = poll;
el("heroStop").onclick = async () => {
  const waiting = state?.startup?.waiting;
  clearPrep();
  if (await act("direct_stop")) feedback(waiting ? "已取消恢复，直连保持关闭。" : "IPv6 直连已关闭。");
};
el("heroCopy").onclick = async () => {
  const url = state?.direct?.url;
  if (!url) return;
  try {
    await navigator.clipboard.writeText(url);
    feedback("手机网址已复制。");
  } catch {
    feedback("剪贴板暂不可用，请点扫码或手动选中网址复制。", true);
  }
};
el("prepRetry").onclick = async () => {
  if (!state?.shared) return startPrepFlow();
  prep = { phase: "starting_direct", error: "", startedAt: Date.now() };
  render(state);
  const ok = await act(state.direct?.active ? "direct_retry" : "direct_start");
  if (!ok) {
    prep = { phase: "failed", error: el("feedback").textContent || "重试直连失败。", startedAt: Date.now() };
    render(state);
  }
};
el("prepDetail").onclick = () => showView("channels");
el("prepDismiss").onclick = () => {
  const cancelled = prep?.phase === "starting_codex";
  clearPrep();
  if (state && !unavailable) render(state);
  if (cancelled) feedback("已取消后续直连，Codex 可继续启动。");
};

// 欢迎页操作（方案 B：无需强设密码）
async function welcome(choice) {
  if (!state?.setup && !await act("setup", {})) return;
  welcomeDismissed = true;
  showView(choice === "Skip" ? "home" : "channels");
  if (choice === "Direct") el("btnEditDirect").click();
  if (choice === "Tailscale") el("cardTailscale").scrollIntoView({block:"center"});
  if (choice === "Lan") {
    el("lanAddress").scrollIntoView({block:"center"});
    await act("lan_networks");
  }
}
for (const choice of ["Direct", "Tailscale", "Lan", "Other", "Skip"])
  el("welcome" + choice).onclick = () => welcome(choice);

// 已授权浏览器页
el("btnAuthorizeNew").onclick = openPairDialog;

// IPv6 设置表单
el("directProvider").onchange = () => {
  write(
    "directHelp",
    el("directProvider").value === "dynv6"
      ? "先激活账户，再填新建的 Zone 和 HTTP Token。手机地址会自动加 rd. 前缀。"
      : "仅使用新建的专用子域名。该令牌可更新同账号下其他域名，请妥善保管。"
  );
};
el("btnEditDirect").onclick = () => {
  const d = state?.direct || {};
  editDirectOpen = true;
  write("directFormError", "");
  el("directProvider").value = d.provider || "dynv6";
  el("directDomain").value = d.domain || "";
  el("directToken").value = "";
  el("directConsent").checked = false;
  el("directProvider").onchange();
  render(state);
};
el("directFormCancel").onclick = () => {
  editDirectOpen = false;
  el("directToken").value = "";
  write("directFormError", "");
  render(state);
};
el("directSite").onclick = () => act("direct_provider", { provider: el("directProvider").value });
el("directTerms").onclick = () => act("direct_terms");
el("directForm").onsubmit = async e => {
  e.preventDefault();
  write("directFormError", "");
  const payload = {
    provider: el("directProvider").value,
    domain: el("directDomain").value.trim(),
    token: el("directToken").value.trim(),
    terms: el("directConsent").checked ? state?.direct?.terms || "" : "",
  };
  if (await act("direct_configure", payload)) {
    editDirectOpen = false;
    el("directToken").value = "";
    el("directConsent").checked = false;
    render(state);
    feedback("直连设置已加密保存。");
  }
};
el("btnToggleDirectSub").onclick = async () => {
  const active = !!state?.direct?.active;
  if (await act(active ? "direct_stop" : "direct_start")) {
    feedback(active ? "IPv6 直连已关闭。" : "正在开启 IPv6 直连…");
  }
};
el("directAllow").onclick = async () => {
  if (await act("direct_allow")) feedback("已配置专用网络的 IPv6 入站规则。");
};
el("directRemove").onclick = async () => {
  if (await act("direct_remove")) feedback("已撤销 IPv6 直连防火墙放行。");
};

el("tailscaleAdmin").onclick = () => act("tailscale_admin");
for (const [key, field, label] of [["Address","dnsAddress","服务器地址"],["Domain","dnsDomain","限定域名"]]) {
  el("tailscaleCopy"+key).onclick = async () => {
    const value = state?.tailscale?.[field];
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      feedback("已复制"+label+"。");
    } catch {
      feedback("请选中"+label+"手动复制。", true);
    }
  };
}
el("tailscaleRemove").onclick = () => {
  tailscaleIssue = "";
  return act("tailscale_remove");
};
el("tailscaleToggle").onclick = async () => {
  tailscaleIssue = "";
  const start = !state?.tailscale;
  const reuse = start && state.direct?.provider === "dynv6";
  if (await act(!start ? "tailscale_stop" : reuse ? "tailscale_https" : "tailscale_start") && start && currentView === "channels")
    el("cardTailscale").scrollIntoView({block:"nearest"});
};
el("tailscaleCopy").onclick = async () => {
  const ts = state?.tailscale;
  if (!ts || ts.error) return;
  try {
    await navigator.clipboard.writeText(ts.url);
    feedback("已复制网址，未包含配对码。");
  } catch {
    feedback("请选中 Tailscale 网址手动复制。", true);
  }
};

// 局域网操作
el("lanRefresh").onclick = () => act("lan_networks");
el("lanToggle").onclick = async () => {
  write("lanMessage", "");
  if (state?.lan) {
    if (await act("lan_stop")) write("lanMessage", "局域网已关闭。");
  } else if (await act("lan_start", { address: el("lanAddress").value })) {
    write("lanMessage", "局域网已开启，手机扫码并输入 8 位配对码即可。");
  }
};
el("lanAllow").onclick = async () => {
  if (state?.lan && (await act("lan_allow", { address: state.lan.address }))) {
    write("lanMessage", "已配置专用网络放行规则，请在手机刷新页面。");
  }
};
el("lanRemove").onclick = async () => {
  if (state?.lan && (await act("lan_remove", { address: state.lan.address }))) {
    write("lanMessage", "已撤销局域网端口放行。");
  }
};

// ngrok 备用通道操作
el("ngrokEditBtn").onclick = () => {
  if (!state?.hasPassword) {
    feedback("配置 ngrok 前请先设置本机访问密码。", true);
    showView("settings");
    return;
  }
  editNgrokOpen = true;
  write("ngrokError", "");
  el("ngrokDomain").value = state.domain || "";
  el("ngrokEmail").value = state.email || "";
  el("ngrokToken").value = "";
  render(state);
};
el("ngrokCancel").onclick = () => {
  editNgrokOpen = false;
  el("ngrokToken").value = "";
  render(state);
};
el("ngrokConsole").onclick = () => act("dashboard");
el("ngrokForm").onsubmit = async e => {
  e.preventDefault();
  write("ngrokError", "");
  const payload = {
    domain: el("ngrokDomain").value.trim(),
    email: el("ngrokEmail").value.trim(),
    token: el("ngrokToken").value.trim(),
  };
  if (await act("configure", payload)) {
    editNgrokOpen = false;
    el("ngrokToken").value = "";
    render(state);
    feedback("ngrok 设置已保存。");
  }
};
el("ngrokToggleBtn").onclick = async () => {
  const linking = ["connecting", "reconnecting", "online"].includes(state?.edge);
  if (await act(linking ? "disconnect" : "publish")) {
    feedback(linking ? "ngrok 已关闭。" : "正在连接 ngrok…");
  }
};
el("ngrokQrBtn").onclick = () => {
  if (!state?.url || !state?.qr) return;
  el("ngrokQrImg").src = state.qr;
  write("ngrokQrUrl", state.url);
  el("ngrokQrDialog").showModal();
};
el("ngrokQrClose").onclick = () => el("ngrokQrDialog").close();

// 设置页操作
el("showPwdBtn").onclick = () => {
  const show = el("pwdInput").type === "password";
  el("pwdInput").type = show ? "text" : "password";
  el("showPwdBtn").ariaPressed = String(show);
  write("showPwdBtn", show ? "隐藏" : "显示");
};
el("pwdForm").onsubmit = async e => {
  e.preventDefault();
  write("pwdFormError", "");
  const pwd = el("pwdInput").value;
  if (!pwd.trim() || [...pwd].length < 12) {
    write("pwdFormError", "请设置至少 12 位密码，不能全为空格。");
    el("pwdInput").focus();
    return;
  }
  if (await act("setup", { password: pwd })) {
    el("pwdInput").value = "";
    feedback("本机访问密码已保存，原有连接与授权保持不变。");
  }
};
el("openNoteBtn").onclick = () => act("bridge_note");
el("localPreviewBtn").onclick = () => act("local_page");
el("localStartBtn").onclick = async () => {
  if (await act("start", { readOnly: el("readonlyToggle").checked })) {
    feedback("本机服务已启动，可以打开本机预览。");
  }
};
el("stopAllBtn").onclick = async () => {
  if ((state?.hostedTasks || state?.activeEntries?.length) && el("stopAllBtn").textContent !== "确认停止全部连接") {
    write("stopAllBtn", "确认停止全部连接");
    feedback(state.hostedTasks ? "有托管任务在运行，停止服务可能中断任务。" : "手机将断开连接，请再次点击确认。", true);
    setTimeout(() => write("stopAllBtn", "停止全部连接"), 5000);
    return;
  }
  write("stopAllBtn", "停止全部连接");
  clearPrep();
  if (await act("stop")) feedback("已停止本机服务与全部远程入口。");
};
el("readonlyToggle").onchange = () => { if (state) render(state); };

// 扫码授权弹窗
el("pairClose").onclick = () => el("pairDialog").close();
el("pairDialog").addEventListener("close", () => {
  el("pairQr").removeAttribute("src");
  write("pairPin", "");
  write("pairUrl", "");
  write("pairMsg", "");
  if (state?.direct?.code && !unavailable && !busy) act("direct_cancel");
});
el("pairCopyBtn").onclick = async () => {
  const url = httpsEntry(state)?.url;
  if (!url) return;
  try {
    await navigator.clipboard.writeText(url);
    write("pairMsg", "网址已复制（授权码不在网址中）。");
  } catch {
    write("pairMsg", "剪贴板暂不可用，请手动选中网址复制。");
  }
};
el("pairGenBtn").onclick = () => {
  if (!state?.direct) return;
  write("pairMsg", "");
  if (state.direct.code) act("direct_cancel");
  else act("direct_pair", { readOnly: el("pairReadOnly").checked }).then(ok => {
    if (ok && !el("pairDialog").open && state.direct?.code) act("direct_cancel");
  });
};

// 托盘与窗口生命周期事件
if (listen) {
  listen("roamdeck-tray-hint", ({ payload }) => {
    if (payload) feedback(String(payload));
  }).catch(() => {});
  listen("roamdeck-refresh", () => {
    poll();
  }).catch(() => {});
  listen("roamdeck-navigate", ({payload}) => {
    if (!["home","settings"].includes(payload) || busy || document.querySelector("dialog[open]")) return;
    showView(payload);
    poll();
  }).catch(() => {});
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) poll();
});
invoke("ready")
  .then(styled => {
    if (styled) document.documentElement.classList.add("dark-caption");
  })
  .catch(() => {});

el("directProvider").onchange();
poll();
