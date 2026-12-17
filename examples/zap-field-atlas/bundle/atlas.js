const canvas = document.querySelector(".map canvas");
const context = canvas.getContext("2d");
const status = document.querySelector("#status");
const zones = [...document.querySelectorAll("[data-zone]")];
const undo = document.querySelector("#undo");
let zone = zones[0].dataset.zone;
let points = [];
let animation;
let loaded = false;
const cursor = { x: 0.5, y: 0.5 };
undo.disabled = true;
canvas.setAttribute("aria-disabled", "true");

function paint(now) {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  const ratio = devicePixelRatio;
  if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
  }
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  context.clearRect(0, 0, width, height);
  const visible = points.filter((point) => point.zone === zone);
  visible.forEach(({ x, y }, index) => {
    const radius = 9 + (matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : Math.sin(now / 400 + index) * 2);
    context.beginPath();
    context.arc(x * width, y * height, radius, 0, Math.PI * 2);
    context.fillStyle = "#e5fc82";
    context.fill();
    context.lineWidth = 3;
    context.strokeStyle = "#0c3a2b";
    context.stroke();
  });
  if (canvas.matches(":focus-visible")) {
    context.strokeStyle = "#fff";
    context.lineWidth = 3;
    context.strokeRect(cursor.x * width - 12, cursor.y * height - 12, 24, 24);
  }
  animation = requestAnimationFrame(paint);
}

function start() {
  if (animation === undefined) animation = requestAnimationFrame(paint);
}

function stop() {
  if (animation !== undefined) cancelAnimationFrame(animation);
  animation = undefined;
}

function update() {
  document.querySelector("#count").textContent = points.filter((point) => point.zone === zone).length;
  document.querySelector("#zone").textContent = zone;
  for (const button of zones) button.setAttribute("aria-pressed", String(button.dataset.zone === zone));
}

async function save() {
  try { await zap.setStorage({ key: "points", data: points }); }
  catch { status.textContent = "記録を保存できませんでした。"; }
}

for (const button of zones) button.onclick = () => { zone = button.dataset.zone; update(); };
function addPoint(x, y) {
  if (!loaded) return;
  points.push({ x, y, zone });
  points = points.slice(-250);
  update();
  void save();
}
canvas.onclick = (event) => {
  const box = canvas.getBoundingClientRect();
  if (!event.detail) addPoint(cursor.x, cursor.y);
  else addPoint((event.clientX - box.left) / box.width, (event.clientY - box.top) / box.height);
};
canvas.onkeydown = (event) => {
  if (!loaded) return;
  const clamp = (n) => Math.min(1, Math.max(0, n));
  switch (event.key) {
    case "ArrowLeft": cursor.x = clamp(cursor.x - 0.05); break;
    case "ArrowRight": cursor.x = clamp(cursor.x + 0.05); break;
    case "ArrowUp": cursor.y = clamp(cursor.y - 0.05); break;
    case "ArrowDown": cursor.y = clamp(cursor.y + 0.05); break;
    case "Enter": case " ":
      if (!event.repeat) addPoint(cursor.x, cursor.y);
      break;
    default: return;
  }
  event.preventDefault();
};
undo.onclick = () => {
  const index = points.findLastIndex((point) => point.zone === zone);
  if (index < 0) return;
  points.splice(index, 1);
  update();
  void save();
};
document.querySelector("#share").onclick = async () => {
  try {
    if (!(await zap.getSetting()).share && !await zap.authorize({ scope: "share" })) return;
    const { qr } = await zap.share({ url: "index.html", target: "qr" });
    const target = document.querySelector("#qr");
    target.width = target.height = qr.length + 8;
    const drawing = target.getContext("2d");
    drawing.fillStyle = "#fff";
    drawing.fillRect(0, 0, target.width, target.height);
    drawing.fillStyle = "#000";
    qr.forEach((row, y) => row.forEach((cell, x) => { if (cell) drawing.fillRect(x + 4, y + 4, 1, 1); }));
    target.hidden = false;
  } catch { status.textContent = "起動 QR コードを表示できませんでした。"; }
};
zap.getStorage({ key: "points" }).then((saved) => {
  if (Array.isArray(saved)) points = saved;
  loaded = true;
  undo.disabled = false;
  canvas.removeAttribute("aria-disabled");
  update();
}).catch(() => {
  status.textContent = "保存した記録を読み込めませんでした。";
});
zap.on("hide", stop);
zap.on("show", start);
window.addEventListener("pagehide", stop);
window.addEventListener("pageshow", start);
start();
