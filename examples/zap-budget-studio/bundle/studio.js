const plans = {
  compact: { room: 12000, food: 660 },
  workshop: { room: 32000, food: 980 },
  conference: { room: 75000, food: 1480 },
};
const yen = new Intl.NumberFormat("ja-JP", { style: "currency", currency: "JPY" });
const range = document.querySelector("#guests");
const buttons = [...document.querySelectorAll("[data-plan]")];
const status = document.querySelector("#status");
let plan = "workshop";
let total;
let edited = false;

function update() {
  const guests = Number(range.value);
  const { room, food } = plans[plan];
  const catering = food * guests;
  total = room + catering;
  document.querySelector("#headcount").textContent = `${guests} 人`;
  document.querySelector("#total").textContent = yen.format(total);
  document.querySelector("#room").textContent = yen.format(room);
  document.querySelector("#food").textContent = yen.format(catering);
  document.querySelector("#ring").setAttribute("stroke-dasharray", `${catering / total * 100} 100`);
  buttons.forEach((button) => button.setAttribute("aria-pressed", String(button.dataset.plan === plan)));
}

let saving = false;
async function save() {
  if (saving) return;
  saving = true;
  const controls = [...buttons, range, document.querySelector("#publish"), document.querySelector("#pay")];
  for (const control of controls) control.disabled = true;
  try {
    await zap.setStorage({ key: "estimate", data: { guests: Number(range.value), plan } });
  } catch {
    status.textContent = "見積もりを保存できませんでした。";
  } finally {
    saving = false;
    for (const control of controls) control.disabled = false;
  }
}
for (const button of buttons) button.onclick = () => {
  if (saving) return;
  edited = true;
  plan = button.dataset.plan;
  update();
  void save();
};
range.oninput = () => {
  if (saving) return;
  edited = true;
  update();
};
range.onchange = save;
update();
zap.getStorage({ key: "estimate" }).then((saved) => {
  if (!edited && saved && Object.hasOwn(plans, saved.plan)) { plan = saved.plan; range.value = saved.guests; update(); }
}).catch(() => {});

async function authorize(scope) {
  if (!(await zap.getSetting())[scope] && !await zap.authorize({ scope })) throw new Error("Permission denied");
}
document.querySelector("#profile").onclick = async () => {
  try {
    await authorize("profile");
    const { displayName } = await zap.getUserProfile();
    document.querySelector("#owner").textContent = `見積担当 · ${displayName}`;
  } catch { status.textContent = "担当者を表示するにはプロフィールの許可が必要です。"; }
};
document.querySelector("#publish").onclick = async () => {
  try {
    await authorize("share");
    await zap.share({ url: "index.html", target: "timeline", text: `会議の見積もり ${yen.format(total)} / ${range.value} 人` });
    status.textContent = "Zoo に見積もりを共有しました。";
  } catch { status.textContent = "見積もりを共有できませんでした。"; }
};
document.querySelector("#pay").onclick = async () => {
  const { confirm } = await zap.showModal({ title: "Lilac 決済", content: `見積総額 ${yen.format(total)} の決済に進みますか？` });
  if (!confirm) return;
  try { await zap.requestPayment({ intentId: "meeting-estimate" }); }
  catch { status.textContent = "この会議では Lilac 決済を利用できません。"; }
};
