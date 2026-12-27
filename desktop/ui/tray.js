"use strict";
const byId = id => document.getElementById(id);
const invoke = action => window.__TAURI__.core.invoke("tray_action", {action});
const entry = byId("entry");
const panel = byId("panel");
const first = panel.querySelector("button");
let revision = 0;
let timer;

async function refreshMenu(action = "status") {
  const version = ++revision;
  clearTimeout(timer);
  const changing = action !== "status";
  if (changing) {
    entry.disabled = true;
    byId("entryLabel").textContent = action === "start" ? "正在开启…" : "正在关闭…";
  }
  let info;
  try {
    info = await invoke(action);
  } catch {
    info = {line:changing ? "操作未完成，请打开主窗口" : "无法读取状态，请打开主窗口",
      tone:"warn", label:"管理手机入口", operation:"home"};
  }
  if (version !== revision) return;
  byId("summary").textContent = info.line;
  byId("summary").title = info.detail || info.line;
  byId("desktop").textContent = info.badge || "";
  byId("entryLabel").textContent = info.label;
  byId("logon").textContent = info.auto ? "随系统启动" : "";
  panel.dataset.tone = info.tone;
  entry.dataset.action = info.operation;
  entry.disabled = false;
  if (changing && document.activeElement === document.body) entry.focus();
  if (document.hasFocus()) timer = setTimeout(refreshMenu, info.tone === "busy" ? 1000 : 4000);
}
function showMenu() {
  panel.classList.remove("keyboard");
  panel.classList.add("show");
  first.focus({preventScroll:true});
  refreshMenu();
}
window.addEventListener("focus", showMenu);
window.addEventListener("blur", () => {
  ++revision;
  clearTimeout(timer);
  panel.classList.remove("show");
  entry.disabled = true;
  entry.dataset.action = "home";
});
document.addEventListener("contextmenu", e => e.preventDefault());
document.addEventListener("keydown", e => {
  if (e.key === "Escape") {
    e.preventDefault();
    invoke("hide").catch(() => {});
    return;
  }
  if (!["ArrowDown", "ArrowUp", "Home", "End", "Tab"].includes(e.key)) return;
  panel.classList.add("keyboard");
  e.preventDefault();
  const buttons = [...panel.querySelectorAll("button:enabled")];
  const current = buttons.indexOf(document.activeElement);
  const step = e.key === "ArrowUp" || (e.key === "Tab" && e.shiftKey) ? -1 : 1;
  const index = e.key === "Home" ? 0 : e.key === "End" ? buttons.length - 1 :
    (current + step + buttons.length) % buttons.length;
  buttons[index].focus();
});
panel.addEventListener("click", e => {
  const button = e.target.closest("button:enabled");
  if (!button) return;
  const action = button.dataset.action;
  if (action === "start" || action === "stop") refreshMenu(action);
  else invoke(action).catch(() => refreshMenu());
});
showMenu();
