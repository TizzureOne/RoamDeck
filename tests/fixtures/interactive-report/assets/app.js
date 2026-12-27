const buttons=[...document.querySelectorAll("nav button")];
for (const button of buttons) button.onclick=()=>{
  buttons.forEach(b=>b.setAttribute("aria-pressed",String(b===button)));
  const cycle=button===buttons[1];
  document.querySelector("#distance").textContent=cycle ? "8.6 公里" : "3.2 公里";
  document.querySelector("#details").textContent=cycle ? "沿东岸骑行，经过观景台和南岸码头。" : "从北门出发，穿过水杉林。";
};
document.querySelector("#stop").oninput=event=>{
  for (const el of document.querySelectorAll("li")) el.hidden=!el.textContent.includes(event.target.value.trim());
};
