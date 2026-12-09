// ניירת INBAR — לוגיקת האפליקציה
import { FirebaseStore, DemoStore, FREE_BYTES } from "./store.js?v=20261209";
import { DriveStore, googleAuthUrl, takeAuthFromHash, tokenMinutesLeft, googleEmail } from "./gdrive.js?v=20261209";
import { fileToPages, makeThumb, isPdf, loadImage, compressCanvasSource } from "./images.js?v=20261209";
import { recognize } from "./ocr.js?v=202612092";
import { scanPage, scannerSupported } from "./scanner.js?v=20261209";
import { getRate, curSign } from "./fx.js?v=20261209";
import { supplierKey, missingRecurring, recurringList } from "./recur.js?v=20261209";
import { priceAlerts, mergePrices } from "./prices.js?v=20261209";
import { isPayment, isPayable, isAuthority, matchPayments, isProforma, findTaxInvoice, isReceipt, nameScore, creditedSum, supplierScore, setOwnIds } from "./paymatch.js?v=202612092";
import { COLS, KIND_LABEL, fmtMoney, fmtDate, sumOf, cellText, buildTablePdf, buildDocsPdf, buildCombinedPdf, buildExcel, downloadBlob, tryShare, fmtSize, localIso, fxNote, fxOrig, CATEGORIES, categorySummary, UNCAT, needsAllocation, missingAllocation, allocThreshold } from "./reports.js?v=20261209";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const cfg = window.NAYERET_CONFIG || {};

const state = {
  store: null, settings: null,
  view: "invoice", month: ymOf(new Date()),
  rows: [], selected: new Set(),
  search: null,            // {text, from, to, amtFrom, amtTo}
  lastFiles: [], lastTitle: ""
};

/* ======================= עזרים ======================= */
function ymOf(d) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`; }
function monthName(ym) { const [y, m] = ym.split("-").map(Number); return new Intl.DateTimeFormat("he-IL", { month: "long", year: "numeric" }).format(new Date(y, m - 1, 1)); }
function shiftMonth(ym, n) { const [y, m] = ym.split("-").map(Number); return ymOf(new Date(y, m - 1 + n, 1)); }
function monthBounds(ym) { const [y, m] = ym.split("-").map(Number); const last = new Date(y, m, 0).getDate(); return [`${ym}-01`, `${ym}-${String(last).padStart(2, "0")}`]; }
const shortMonth = (ym) => ym ? ym.split("-").reverse().join("/") : "";
// חודש סגור = נסגר ידנית, או נסגר אוטומטית (עד autoClosedThrough) ולא נפתח מחדש
function isClosed(ym) {
  const st = state.settings || {};
  if ((st.closedMonths || []).includes(ym)) return true;
  return !!st.autoClosedThrough && ym <= st.autoClosedThrough && !(st.reopenedMonths || []).includes(ym);
}
const warnDay = () => Number(state.settings?.warnDay) || 10;
const autoCloseDay = () => Number(state.settings?.autoCloseDay) || 16;
// ===== חשבוניות קבועות =====
const ignoreMap = () => Object.fromEntries((state.settings?.recurIgnore || []).map((x) => x.split("|")));
const missingFor = (m) => state.recur ? missingRecurring(state.recur, m, ignoreMap()) : [];
function missingText(months) {
  const items = [].concat(months).flatMap((m) => missingFor(m).map((x) => `${x.name} (${x.label}${[].concat(months).length > 1 ? `, ${shortMonth(m)}` : ""})`));
  return items.length ? `\n\nייתכן שחסרות חשבוניות קבועות:\n${items.map((t) => "• " + t).join("\n")}` : "";
}
async function loadPrices() { try { state.prices = await state.store.getPrices(); } catch (e) { console.warn("prices", e); state.prices = null; } }
async function loadRecur() {
  try { state.recur = await state.store.getSupplierStats(supplierKey); } catch (e) { console.warn("recur", e); state.recur = null; }
  renderMonthBar(); if (state.view === "settings") renderRecurSettings();
}
function noteSupplier(meta) {
  if (meta.kind !== "invoice" || !meta.supplier || !meta.date) return;
  const k = supplierKey(meta.supplier), m = meta.date.slice(0, 7);
  if (!k) return;
  if (state.recur) { (state.recur[k] ||= { name: meta.supplier, m: [] }); if (!state.recur[k].m.includes(m)) state.recur[k].m.push(m); if (meta.category) state.recur[k].cat = meta.category; }
  state.store.addSupplierMonth(k, meta.supplier, m, meta.category || "").catch((e) => console.warn(e));
}
async function setIgnore(keys, on) {
  const list = (state.settings.recurIgnore || []).filter((x) => !keys.includes(x.split("|")[0]));
  if (on) keys.forEach((k) => list.push(`${k}|${ymOf(new Date())}`));
  state.settings.recurIgnore = list;
  await state.store.saveSettings({ recurIgnore: list });
}
function renderRecurLine() {
  const el = $("recurLine");
  const show = state.view === "invoice" && !state.search && state.month < ymOf(new Date()) && !isClosed(state.month);
  const miss = show ? missingFor(state.month) : [];
  el.hidden = !miss.length;
  if (miss.length) el.innerHTML = `ייתכן שחסרות: <b>${miss.map((x) => esc(x.name)).join(" · ")}</b> <button type="button" class="link-btn" id="recurMore">פרטים</button>`;
}
function openRecurDlg(month) {
  const miss = missingFor(month);
  $("recurTitle").textContent = `חשבוניות קבועות שעוד לא הגיעו · ${monthName(month)}`;
  $("recurList").innerHTML = miss.map((x, i) => `<li><div><b>${esc(x.name)}</b><div class="rl-freq">מגיעה בדרך כלל ${esc(x.label)}</div></div><button type="button" class="btn btn-ghost btn-sm" data-rc-ign="${i}">לא להזכיר</button></li>`).join("") || `<li class="hint">הכול הגיע 👍</li>`;
  $("recurList").onclick = async (e) => {
    const b = e.target.closest("[data-rc-ign]"); if (!b) return;
    await setIgnore(miss[Number(b.dataset.rcIgn)].keys, true);
    toast("לא נזכיר יותר על הספק הזה"); openRecurDlg(month); renderMonthBar();
  };
  if (!$("recurDlg").open) $("recurDlg").showModal();
}
document.addEventListener("click", (e) => { if (e.target.id === "recurMore") openRecurDlg(state.month); });
function renderRecurSettings() {
  const el = $("recurSettings"); if (!el) return;
  if (!state.recur) { el.innerHTML = `<li class="hint">טוען…</li>`; return; }
  const ign = ignoreMap();
  const list = recurringList(state.recur, shiftMonth(ymOf(new Date()), -1));
  el.innerHTML = list.length ? list.map((x, i) => {
    const muted = x.keys.some((k) => ign[k]);
    return `<li class="${muted ? "is-muted" : ""}"><div><b>${esc(x.name)}</b> <span class="rl-freq">· ${esc(x.label)}${muted ? " · לא מזכירים" : ""}</span></div><button type="button" class="btn btn-ghost btn-sm" data-rs="${i}">${muted ? "להזכיר שוב" : "לא להזכיר"}</button></li>`;
  }).join("") : `<li class="hint">עדיין אין מספיק היסטוריה. אחרי כ-3 חודשים של חשבוניות יופיעו כאן הספקים הקבועים.</li>`;
  el.onclick = async (e) => {
    const b = e.target.closest("[data-rs]"); if (!b) return;
    const x = list[Number(b.dataset.rs)], muted = x.keys.some((k) => ign[k]);
    await setIgnore(x.keys, !muted); renderRecurSettings();
  };
}
async function setClosed(months, closed) {
  const st = state.settings;
  const c = new Set(st.closedMonths || []), r = new Set(st.reopenedMonths || []);
  for (const m of [].concat(months)) {
    if (closed) { c.add(m); r.delete(m); }
    else { c.delete(m); if (st.autoClosedThrough && m <= st.autoClosedThrough) r.add(m); }
  }
  st.closedMonths = [...c].sort(); st.reopenedMonths = [...r].sort();
  await state.store.saveSettings({ closedMonths: st.closedMonths, reopenedMonths: st.reopenedMonths });
}
// סגירה אוטומטית: מה-16 לחודש (ברירת מחדל), החודש הקודם נסגר
async function autoCloseMonths() {
  const now = new Date(), cur = ymOf(now);
  const target = shiftMonth(cur, now.getDate() >= autoCloseDay() ? -1 : -2);
  const prevThrough = state.settings.autoClosedThrough || "";
  if (prevThrough >= target) return;
  const newly = [];
  for (let m = target, i = 0; i < 3 && m > prevThrough; m = shiftMonth(m, -1), i++) if (!isClosed(m)) newly.push(m);
  state.settings.autoClosedThrough = target;
  try { await state.store.saveSettings({ autoClosedThrough: target }); } catch (e) { console.warn(e); return; }
  if (newly.length && prevThrough) toast(`${newly.map(monthName).join(", ")} נסגר אוטומטית (ה-${autoCloseDay()} לחודש עבר)`, 5000);
}
// חודשים שעברו ועדיין פתוחים, שצריך להזכיר עליהם
function pendingMonths() {
  const now = new Date(), cur = ymOf(now), prev = shiftMonth(cur, -1), out = [];
  for (let i = 3; i >= 1; i--) {
    const m = shiftMonth(cur, -i);
    if (isClosed(m)) continue;
    if (m === prev && now.getDate() < warnDay()) continue;
    out.push(m);
  }
  return out;
}
function firstOpenMonthFrom(ym) { let m = ym; for (let i = 0; i < 36 && isClosed(m); i++) m = shiftMonth(m, 1); return m; }
const amountOf = (r) => r.kind === "invoice" ? r.total : r.amount;
const r2 = (n) => Math.round(n * 100) / 100;
const numVal = (el) => el.value === "" ? null : r2(parseFloat(el.value));

let toastT;
function toast(msg, ms = 2600) { const t = $("toast"); t.textContent = msg; t.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => (t.hidden = true), ms); }

// מחזיר true / false (כפתור "לא"), או null אם נסגר בלי בחירה
function confirmBox(text, yes = "כן", danger = true, no = "ביטול") {
  return new Promise((res) => {
    const d = $("confirmDlg"); $("cfText").textContent = text;
    const y = $("cfYes"); y.textContent = yes; y.className = "btn " + (danger ? "btn-danger" : "btn-primary");
    $("cfNo").textContent = no;
    const done = (v) => { d.close(); y.onclick = $("cfNo").onclick = null; res(v); };
    y.onclick = () => done(true); $("cfNo").onclick = () => done(false);
    d.oncancel = (e) => { e.preventDefault(); done(null); };
    d.showModal();
  });
}

document.addEventListener("click", (e) => { const b = e.target.closest("[data-close]"); if (b) b.closest("dialog").close(); });

/* ======================= הפעלה ======================= */
// עסק אחר (חבר): כניסה עם גוגל, והכול נשמר בדרייב שלו. הכניסה הרגילה עם סיסמה לא משתנה
const lsGet = (k) => { try { return localStorage.getItem(k) || ""; } catch { return ""; } };
const lsSet = (k, v) => { try { v ? localStorage.setItem(k, v) : localStorage.removeItem(k); } catch {} };
const gid = (cfg.googleClientId || "").trim();
const googleRedirect = (prompt) => { location.href = googleAuthUrl(gid, { prompt, hint: googleEmail() }); };
// תוקף הכניסה לגוגל הוא שעה: מחדשים בשקט כשאין חלון פתוח (כדי לא לאבד עבודה)
function onAuthNeeded() {
  if (document.querySelector("dialog[open]")) { toast("החיבור לגוגל פג. סגרי את החלון ונתחבר מחדש אוטומטית.", 5000); return; }
  toast("מתחבר מחדש לגוגל…", 3000); setTimeout(() => googleRedirect("none"), 400);
}
const isGoogle = () => !!state.store?.google;
$("gLoginBtn").onclick = () => { lsSet("nr_mode", "google"); googleRedirect("select_account"); };
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && isGoogle() && tokenMinutesLeft() < 10 && !document.querySelector("dialog[open]")) googleRedirect("none");
});
async function bootGoogle() {
  const back = takeAuthFromHash();
  if (back?.error) { lsSet("nr_mode", ""); if (!/access_denied|interaction_required|login_required/.test(back.error)) showLoginError("הכניסה עם גוגל לא הצליחה. נסי שוב."); return false; }
  if (!(back?.ok || lsGet("nr_mode") === "google")) return false;
  lsSet("nr_mode", "google");
  if (tokenMinutesLeft() <= 2) { googleRedirect("none"); return true; }   // חידוש שקט
  state.store = new DriveStore({ onAuthNeeded });
  $("loginView").hidden = false; $("loginForm").hidden = true; $("gLoginBox").hidden = true;
  $("loginBizName").textContent = "מתחבר לגוגל דרייב…";
  try { await state.store.init(); }
  catch (e) {
    console.error(e); if (e.code === "auth") return true;
    $("loginForm").hidden = false; $("gLoginBox").hidden = false; $("loginBizName").textContent = "";
    showLoginError("לא הצלחתי להתחבר לגוגל דרייב. נסי שוב."); lsSet("nr_mode", ""); return false;
  }
  state.store.onAuth((signed) => signed ? enterApp() : showLogin());
  return true;
}

async function boot() {
  $("gLoginBox").hidden = !gid;
  $("loginBizName").textContent = lsGet("nr_biz");
  if (gid && cfg.firebase && await bootGoogle()) return;
  state.store = cfg.firebase ? new FirebaseStore(cfg) : new DemoStore();
  try { await state.store.init(); }
  catch (e) { console.error(e); $("loginView").hidden = false; showLoginError("אין חיבור לשרת. בדקי את האינטרנט ורענני."); return; }
  if (state.store.demo) {
    $("demoBanner").hidden = false;
    $("loginPassword").placeholder = "בתצוגה: כל סיסמה";
    const { seedDemo } = await import("./demo.js?v=20261209");
    await seedDemo(state.store);
  }
  state.store.onAuth((signed) => signed ? enterApp() : showLogin());
}

function showLogin() { $("appView").hidden = true; $("loginView").hidden = false; $("loginPassword").value = ""; setTimeout(() => $("loginPassword").focus(), 50); }
function showLoginError(msg) { const e = $("loginError"); e.textContent = msg; e.hidden = !msg; }

$("loginForm").addEventListener("submit", async (e) => {
  e.preventDefault(); showLoginError("");
  const btn = $("loginBtn"); btn.disabled = true; btn.textContent = "נכנסת…";
  try { await state.store.signIn($("loginPassword").value); }
  catch (err) {
    const code = err.code || "";
    showLoginError(code.includes("too-many") ? "יותר מדי ניסיונות. נסי שוב בעוד כמה דקות." : code.includes("network") ? "אין חיבור לאינטרנט." : "הסיסמה שגויה. נסי שוב.");
  } finally { btn.disabled = false; btn.textContent = "כניסה"; }
});

async function enterApp() {
  $("loginView").hidden = true; $("appView").hidden = false;
  try { state.settings = await state.store.getSettings(); setOwnIds(state.settings.ownIds); }
  catch (e) { console.error(e); toast("לא הצלחתי לטעון הגדרות. ייתכן שחסרה הרשאה למשתמש.", 6000); state.settings = { closedMonths: [], recentEmails: [], vatRate: 18 }; }
  $("bizName").textContent = state.settings.businessName || "";
  lsSet("nr_biz", state.settings.businessName || "");
  document.body.classList.toggle("is-google", isGoogle());
  await autoCloseMonths();
  loadRecur(); loadPrices();
  setView(location.hash.replace("#", "") || "invoice");
  refreshUsage();
  refreshInbox(); refreshOpen();
  document.addEventListener("visibilitychange", () => { if (!document.hidden) refreshInbox(); });
}

/* ======================= ניווט ======================= */
$("tabs").addEventListener("click", (e) => { const t = e.target.closest(".tab"); if (t) setView(t.dataset.view); });
function setView(v) {
  if (!["invoice", "other", "reports", "settings"].includes(v)) v = "invoice";
  state.view = v;
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("is-active", t.dataset.view === v));
  $("tableView").hidden = !(v === "invoice" || v === "other");
  $("reportsView").hidden = v !== "reports";
  $("settingsView").hidden = v !== "settings";
  history.replaceState(null, "", "#" + v);
  if (v === "invoice" || v === "other") { state.selected.clear(); loadRows(); }
  if (v === "reports") initReports();
  if (v === "settings") { fillSettings(); refreshUsage(); renderRecurSettings(); }
}

/* ======================= טבלאות ======================= */
$("monthPrev").onclick = () => { state.month = shiftMonth(state.month, -1); loadRows(); };
$("monthNext").onclick = () => { state.month = shiftMonth(state.month, 1); loadRows(); };
// בחירת חודש: חלון עם שנה ו-12 חודשים (עובד גם באייפון)
let mpYear = 0;
$("monthLabel").onclick = () => { mpYear = Number(state.month.slice(0, 4)); renderMonthPicker(); $("monthDlg").showModal(); };
function renderMonthPicker() {
  $("mpYear").textContent = mpYear;
  const names = Array.from({ length: 12 }, (_, i) => new Intl.DateTimeFormat("he-IL", { month: "long" }).format(new Date(2000, i, 1)));
  $("mpGrid").innerHTML = names.map((n, i) => {
    const ym = `${mpYear}-${String(i + 1).padStart(2, "0")}`;
    return `<button type="button" data-ym="${ym}" class="${ym === state.month ? "is-current" : ""}${isClosed(ym) ? " is-closed" : ""}">${n}</button>`;
  }).join("");
}
$("mpYearPrev").onclick = () => { mpYear--; renderMonthPicker(); };
$("mpYearNext").onclick = () => { mpYear++; renderMonthPicker(); };
$("mpGrid").addEventListener("click", (e) => { const b = e.target.closest("[data-ym]"); if (!b) return; state.month = b.dataset.ym; $("monthDlg").close(); loadRows(); });
$("mpToday").onclick = () => { state.month = ymOf(new Date()); $("monthDlg").close(); loadRows(); };

$("closeMonthBtn").onclick = async () => {
  const m = state.month, closed = isClosed(m);
  const ok = await confirmBox(closed
    ? `לפתוח מחדש את ${monthName(m)}? מסמכים חדשים מהחודש הזה ייכנסו אליו ולא לחודש הנוכחי. הוא יישאר פתוח עד שתסגרי אותו שוב.`
    : `לסגור את ${monthName(m)} כנשלח לרואה החשבון? מסמך שיגיע מעכשיו עם תאריך מהחודש הזה ייכנס לחודש הפתוח הנוכחי, עם סימון איחור.${missingText(m)}`,
    closed ? "פתח מחדש" : "סגור חודש", false);
  if (!ok) return;
  await setClosed(m, !closed);
  toast(closed ? "החודש נפתח מחדש" : "החודש סומן כנשלח לרואה החשבון");
  renderMonthBar();
};

function renderMonthBar() {
  const searching = !!state.search;
  document.querySelector(".month-bar").hidden = searching;
  $("monthText").textContent = monthName(state.month);
  const closed = isClosed(state.month);
  $("monthClosedPill").hidden = !closed;
  $("closeMonthBtn").textContent = closed ? "פתח חודש" : "סגור חודש";
  const pend = pendingMonths();
  $("closeMonthBtn").classList.toggle("is-alert", pend.includes(state.month));
  const w = $("closeWarn");
  w.hidden = !pend.length;
  if (pend.length) {
    const prev = shiftMonth(ymOf(new Date()), -1);
    const auto = pend.includes(prev) ? ` · ייסגר אוטומטית ב-${autoCloseDay()}/${String(new Date().getMonth() + 1).padStart(2, "0")}` : "";
    const nMiss = pend.reduce((n, m) => n + missingFor(m).length, 0);
    w.textContent = `⚠ ${pend.map((m) => monthName(m)).join(", ")} עדיין לא ${pend.length > 1 ? "נסגרו" : "נסגר"}${auto}${nMiss ? ` · ${nMiss === 1 ? "חשבונית קבועה אחת חסרה" : `${nMiss} חשבוניות קבועות חסרות`}` : ""} · לסגירה`;
  }
  renderRecurLine();
}
$("closeWarn").onclick = async () => {
  const pend = pendingMonths(); if (!pend.length) return;
  const names = pend.map(monthName).join(", ");
  if (!(await confirmBox(`לסגור את ${names} כנשלח לרואה החשבון?${missingText(pend)}`, "כן, סגור", false))) return;
  await setClosed(pend, true);
  toast(`${names} סומן כנשלח לרואה החשבון`);
  renderMonthBar();
};

async function loadRows() {
  renderMonthBar();
  const kind = state.view;
  let rows;
  try {
    if (state.search) {
      const s = state.search;
      // חיפוש: בחשבוניות ובניירת האחרת יחד
      rows = await state.store.listByRange(s.from || "2000-01-01", s.to || "2999-12-31");
      if (s.text) {
        const q = s.text.toLowerCase();
        // מספר בחיפוש: מחפש גם בסכומים (843 ימצא 843 וגם 843.50)
        const qn = /^[\d.,₪\s]+$/.test(s.text) ? parseFloat(s.text.replace(/[₪,\s]/g, "")) : NaN;
        const amtHit = (v) => v != null && v !== "" && Number.isFinite(qn) && (/[.]/.test(s.text) ? Math.abs(Number(v) - qn) < 0.01 : Math.trunc(Math.abs(Number(v))) === Math.trunc(qn));
        rows = rows.filter((r) => [r.supplier, r.name, r.invoiceNumber, r.allocation, r.docType, r.note, r.details].some((v) => String(v || "").toLowerCase().includes(q))
          || [r.total, r.net, r.vat, r.amount, r.origAmount].some(amtHit));
      }
      if (s.amtFrom != null) rows = rows.filter((r) => (amountOf(r) ?? -Infinity) >= s.amtFrom);
      if (s.amtTo != null) rows = rows.filter((r) => (amountOf(r) ?? Infinity) <= s.amtTo);
    } else {
      rows = (await state.store.listByMonth(state.month)).filter((r) => r.kind === kind);
    }
  } catch (e) { console.error(e); toast("שגיאה בטעינת הנתונים", 4000); rows = []; }
  rows.sort((a, b) => (a.date || "").localeCompare(b.date || "") || (a.createdAt || 0) - (b.createdAt || 0));
  state.rows = rows;
  for (const id of [...state.selected]) if (!rows.some((r) => r.id === id)) state.selected.delete(id);
  renderTable();
  refreshPayMarks(rows);
}

// ===== סימון קטן: חשבונית ששולמה / תשלום שיש לו חשבונית =====
let payReq = 0;
async function refreshPayMarks(rows) {
  const req = ++payReq;
  const relevant = rows.filter((r) => isTarget(r) || isPayment(r) || isProforma(r));
  if (!relevant.length) { state.payMatch = new Map(); return; }
  const dates = relevant.map((r) => r.date).filter(Boolean).sort();
  if (!dates.length) return;
  const shift = (iso, n) => { const d = new Date(iso); d.setDate(d.getDate() + n); return localIso(d); };
  try {
    const around = await state.store.listByRange(shift(dates[0], -75), shift(dates[dates.length - 1], 75));
    if (req !== payReq) return;
    state.payAround = around;
    state.payMatch = matchPayments(around.filter(isTarget), around.filter(isPayment), state.settings.businessName || "");
    renderTable();
  } catch (e) { console.warn("pay marks", e); }
}
const isTarget = (r) => r.kind === "invoice" || isPayable(r);   // משהו שמשלמים עליו
const targetDesc = (t) => t.kind === "invoice" ? `לחשבונית של ${t.supplier || "הספק"} מ-${fmtDate(t.date)} על ₪${fmtMoney(t.total)}` : `ל${t.docType || "מסמך"}${t.name ? ` (${t.name})` : ""} מ-${fmtDate(t.date)} על ₪${fmtMoney(t.amount)}`;
const paymentDesc = (p) => `לאישור התשלום מ-${fmtDate(p.date)} על ₪${fmtMoney(p.amount)}${p.name ? ` (${p.name})` : ""}`;
// כמה כבר התקבל בחשבוניות שקושרו ידנית (למשל 4 חשבוניות על קבלה אחת)
const linkedSum = (r) => (r.linked || []).reduce((s, x) => s + (Number(x.total) || 0), 0);
const waitMark = (r) => {
  if (!isProforma(r) || r.gotInvoice) return "";
  const got = linkedSum(r), amt = Number(r.amount) || 0;
  if (got && got >= amt - 1) return "";
  if (!got) {
    const inv = state.payAround && findTaxInvoice(r, state.payAround);
    if (inv || state.payMatch?.get(r.id)?.kind === "invoice") return "";
  }
  const txt = got ? `ממתין לחשבונית · חסר ₪${fmtMoney(Math.max(0, amt - got))}` : "ממתין לחשבונית מס";
  return `<button type="button" class="pill pill-wait" data-wait title="לחיצה: לבחור את החשבוניות ששייכות ל${esc(r.docType || "מסמך")} הזה">${txt}</button> `;
};
const allocMark = (r) => missingAllocation(r) ? `<span class="pill pill-alloc" title="חשבונית מעל ₪${allocThreshold(r.date).toLocaleString("he-IL")} לפני מע"מ בלי מספר הקצאה: אי אפשר לקזז את המע"מ. כדאי לבקש מהספק חשבונית עם מספר הקצאה">חסר מס' הקצאה</span> ` : "";
function payMark(r) {
  if (r.kind === "invoice" && (r.credit || Number(r.total) < 0)) return "";   // זיכוי: אין מה לשלם
  if (r.kind === "invoice" && r.credits?.length && creditedSum(r) >= Number(r.total) - 1) return "";   // זוכתה במלואה
  const m = state.payMatch?.get(r.id);
  if (isTarget(r)) {
    const on = !!m || !!r.paid || !!r.receipt || !!r.paidBy;
    const title = m ? `שולם · ${isReceipt(m) ? "קבלה" : "אישור תשלום"} מ-${fmtDate(m.date)}` : r.paidBy ? `שולם · ${r.paidBy.docType || "קבלה"} מ-${fmtDate(r.paidBy.date)}` : r.receipt ? "שולמה · חשבונית מס קבלה (התשלום מופיע במסמך)" : r.paid ? "סומן ששולם (לחיצה מבטלת)" : "לא נמצא אישור תשלום · לחיצה מסמנת ששולם";
    return `<button type="button" class="pay-mark${on ? " is-on" : ""}" data-pay title="${title}" aria-label="${title}">✓</button>`;
  }
  if (!isPayment(r)) return "";
  if (m || r.hasInvoice) {
    const title = m ? (m.kind === "invoice" ? `יש חשבונית: ${m.supplier || ""} מ-${fmtDate(m.date)}` : `שולם עבור ${m.docType || "מסמך"} מ-${fmtDate(m.date)}`) : "סומן שיש חשבונית (לחיצה מבטלת)";
    return `<button type="button" class="pay-mark is-on" data-pay title="${esc(title)}" aria-label="${esc(title)}">✓</button>`;
  }
  if (isAuthority(r) || isReceipt(r)) return "";   // תשלום לרשות / לקרן: אין חשבונית. קבלה: "ממתין לחשבונית מס" מספיק
  return `<button type="button" class="pay-mark is-missing" data-pay title="לא נמצאה חשבונית לתשלום הזה · לחיצה מסמנת שיש" aria-label="חסרה חשבונית">חסרה חשבונית</button>`;
}
/* ---- חשבונית זיכוי ---- */
const isCredit = (r) => r.kind === "invoice" && (r.credit || Number(r.total) < 0);
function creditMark(r) {
  if (isCredit(r)) return `<span class="pill pill-credit" title="${r.creditFor ? `זיכוי לחשבונית מ-${fmtDate(r.creditFor.date)}` : "חשבונית זיכוי · מורידה מהסכומים"}">זיכוי${r.creditFor ? " ✓" : ""}</span> `;
  const c = r.kind === "invoice" ? creditedSum(r) : 0;
  if (!c) return "";
  const left = Number(r.total) - c;
  return `<span class="pill pill-credit">${left <= 1 ? "זוכתה במלואה" : `זוכה ₪${fmtMoney(c)} · לתשלום ₪${fmtMoney(left)}`}</span> `;
}
const daysBetween = (a, b) => Math.round((new Date(b + "T12:00:00") - new Date(a + "T12:00:00")) / 86400000);
async function creditCandidates(meta, id) {
  const when = meta.date || localIso(new Date());
  const all = await state.store.listByRange(dayShift(when, -365), dayShift(when, 60));
  return all.filter((x) => x.id !== id && x.kind === "invoice" && !isCredit(x) && (Number(x.total) - creditedSum(x)) > 1)
    .map((x) => ({ x, s: supplierScore(meta, meta.supplier || "", x, x.supplier || "") }))
    .sort((a, b) => (b.s ?? 0) - (a.s ?? 0) || Math.abs(daysBetween(a.x.date || when, when)) - Math.abs(daysBetween(b.x.date || when, when)));
}
async function linkCredit(creditId, credit, inv) {
  const amt = Math.abs(Number(credit.total) || 0);
  const credits = [...(inv.credits || []).filter((c) => c.id !== creditId), { id: creditId, total: amt, date: credit.date || "" }];
  await state.store.updateDoc(inv.id, { credits });
  await state.store.updateDoc(creditId, { creditFor: { id: inv.id, date: inv.date || "", total: Number(inv.total) || 0 } });
  const left = (Number(inv.total) || 0) - credits.reduce((s, c) => s + c.total, 0);
  toast(left <= 1 ? "שויך. החשבונית זוכתה במלואה" : `שויך. נשאר לשלם על החשבונית ₪${fmtMoney(left)}`, 4000);
  loadRows();
}
// זיכוי חדש: שואלים לאיזו חשבונית הוא שייך (אותו ספק)
async function offerCreditFor(id, meta) {
  if (!id) return;
  let c = [];
  try { c = (await creditCandidates(meta, id)).filter((o) => o.s !== null && o.s >= 0.5); } catch (e) { return; }
  const inv = c[0]?.x; if (!inv) return;
  const ok = await confirmBox(`הזיכוי (₪${fmtMoney(Math.abs(meta.total || 0))}) שייך לחשבונית של ${inv.supplier || "הספק"} מ-${fmtDate(inv.date)} על ₪${fmtMoney(inv.total || 0)}${inv.invoiceNumber ? ` (מס' ${inv.invoiceNumber})` : ""}?`, "כן, לשייך", false, "לא");
  if (ok) await linkCredit(id, meta, inv).catch((e) => { console.error(e); toast("השיוך נכשל, נסי שוב"); });
}
/* ---- שיוך ידני מתוך המסמך: חשבונית ← קבלה פתוחה, זיכוי ← חשבונית ---- */
let pickItems = [], pickRow = null;
function updateLinkBtn(row) {
  const b = $("vwLink");
  if (row.kind !== "invoice") { b.hidden = true; return; }
  b.hidden = false;
  b.textContent = isCredit(row) ? (row.creditFor ? "📎 ביטול שיוך הזיכוי" : "📎 שיוך לחשבונית") : (row.paidBy ? "📎 ביטול שיוך לקבלה" : "📎 שיוך לקבלה");
}
async function findById(id, near) {
  const all = await state.store.listByRange(dayShift(near, -400), dayShift(near, 400));
  return all.find((x) => x.id === id);
}
$("vwLink").onclick = async () => {
  const row = view.row; pickRow = row;
  try {
    if (isCredit(row) && row.creditFor) {
      if (!(await confirmBox("לבטל את השיוך של הזיכוי לחשבונית?", "בטל שיוך", false))) return;
      const inv = await findById(row.creditFor.id, row.creditFor.date || row.date);
      if (inv) await state.store.updateDoc(inv.id, { credits: (inv.credits || []).filter((c) => c.id !== row.id) });
      await state.store.updateDoc(row.id, { creditFor: null });
      $("viewDlg").close(); toast("השיוך בוטל"); return loadRows();
    }
    if (!isCredit(row) && row.paidBy) {
      if (!(await confirmBox("לבטל את השיוך של החשבונית לקבלה?", "בטל שיוך", false))) return;
      const rc = await findById(row.paidBy.id, row.paidBy.date || row.date);
      if (rc) await state.store.updateDoc(rc.id, { linked: (rc.linked || []).filter((x) => x.id !== row.id) });
      await state.store.updateDoc(row.id, { paidBy: null });
      $("viewDlg").close(); toast("השיוך בוטל"); loadRows(); return refreshOpen();
    }
    if (isCredit(row)) {
      pickItems = (await creditCandidates(row, row.id)).map((o) => o.x).slice(0, 40);
      $("pkTitle").textContent = "לאיזו חשבונית שייך הזיכוי?";
      $("pkHint").textContent = "חשבוניות מהשנה האחרונה, קודם מאותו ספק:";
      $("pkList").innerHTML = pickItems.length ? pickItems.map((x, i) => `<li><button type="button" class="at-item" data-pk="${i}"><b>${esc(x.supplier || "")} · ₪${fmtMoney(x.total || 0)}</b><span class="hint">${fmtDate(x.date)}${x.invoiceNumber ? ` · מס' ${esc(x.invoiceNumber)}` : ""}${creditedSum(x) ? ` · זוכה כבר ₪${fmtMoney(creditedSum(x))}` : ""}</span></button></li>`).join("") : `<li class="hint">לא מצאתי חשבוניות מתאימות.</li>`;
    } else {
      const open = await listOpen();
      pickItems = open.map((o) => ({ o, s: supplierScore(o, o.name || o.supplier || "", row, row.supplier || "") ?? 0 })).sort((a, b) => b.s - a.s).map((x) => x.o);
      $("pkTitle").textContent = "לאיזו קבלה שייכת החשבונית?";
      $("pkHint").textContent = "קבלות ודרישות תשלום שעדיין מחכות לחשבונית מס:";
      $("pkList").innerHTML = pickItems.length ? pickItems.map((o, i) => `<li><button type="button" class="at-item" data-pk="${i}"><b>${esc(o.docType || "קבלה")} · ${esc(o.name || "")} · ₪${fmtMoney(o.amount || 0)}</b><span class="hint">${fmtDate(o.date)}${linkedSum(o) ? ` · חסר ₪${fmtMoney(remainingOf(o))}` : ""}</span></button></li>`).join("") : `<li class="hint">אין קבלות פתוחות.</li>`;
    }
    $("pickDlg").showModal();
  } catch (e) { console.error(e); toast("לא הצלחתי לטעון, נסי שוב"); }
};
$("pkList").addEventListener("click", async (e) => {
  const b = e.target.closest("[data-pk]"); if (!b) return;
  const target = pickItems[Number(b.dataset.pk)], row = pickRow;
  $("pickDlg").close(); $("viewDlg").close();
  try {
    if (isCredit(row)) return await linkCredit(row.id, row, target);
    const linked = [...(target.linked || []).filter((x) => x.id !== row.id), { id: row.id, total: Number(row.total) || 0, date: row.date || "" }];
    await state.store.updateDoc(target.id, { linked });
    await state.store.updateDoc(row.id, { paidBy: { id: target.id, date: target.date || "", docType: target.docType || "קבלה" } });
    const left = (Number(target.amount) || 0) - linked.reduce((s, x) => s + x.total, 0);
    toast(left > 1 ? `שויך. חסר עוד ₪${fmtMoney(left)}` : `שויך. ה${target.docType || "קבלה"} סגורה ✓`, 4000);
    loadRows(); refreshOpen();
  } catch (err) { console.error(err); toast("השיוך נכשל, נסי שוב"); }
});
$("pkClose").onclick = () => $("pickDlg").close();

/* ---- קישור ידני: אילו חשבוניות שייכות לקבלה / דרישת תשלום ---- */
const dayShift = (iso, n) => { const d = new Date(iso + "T12:00:00"); d.setDate(d.getDate() + n); return localIso(d); };
let linkRow = null, linkCands = [];
async function openLinkDlg(row) {
  linkRow = row;
  $("lkTitle").textContent = `${row.docType || "מסמך"} · ${row.name || ""} · ₪${fmtMoney(row.amount || 0)}`;
  $("lkList").innerHTML = `<li class="hint">טוען…</li>`; $("linkDlg").showModal();
  let all = [];
  try { all = await state.store.listByRange(dayShift(row.date || localIso(new Date()), -30), dayShift(row.date || localIso(new Date()), 365)); } catch (e) { console.error(e); }
  const inv = all.filter((x) => x.kind === "invoice");
  const who = row.name || row.supplier || "";
  const same = inv.filter((x) => { const s = supplierScore(row, who, x, x.supplier || ""); return s === null || s >= 0.5; });
  const mine = new Set((row.linked || []).map((x) => x.id));
  linkCands = (same.length ? same : inv).filter((x) => !x.paidBy || x.paidBy.id === row.id || mine.has(x.id)).sort((a, b) => (a.date || "").localeCompare(b.date || ""));
  $("lkHint").textContent = same.length ? `חשבוניות מ${who} מהתקופה שאחרי ה${row.docType || "מסמך"}:` : `לא מצאתי חשבוניות מ${who}. אלה כל החשבוניות מהתקופה:`;
  $("lkList").innerHTML = linkCands.length ? linkCands.map((x) => `<li><label class="check"><input type="checkbox" data-lk="${x.id}"${mine.has(x.id) ? " checked" : ""}><span>${fmtDate(x.date)} · ${esc(x.supplier || "")} · ₪${fmtMoney(x.total || 0)}${x.invoiceNumber ? ` · מס' ${esc(x.invoiceNumber)}` : ""}</span></label></li>`).join("") : `<li class="hint">אין עדיין חשבוניות בתקופה הזו. כשיגיעו, לוחצים שוב על הסימון.</li>`;
  updateLinkSum();
}
function updateLinkSum() {
  const ids = [...$("lkList").querySelectorAll("[data-lk]:checked")].map((c) => c.dataset.lk);
  const sum = linkCands.filter((x) => ids.includes(x.id)).reduce((s, x) => s + (Number(x.total) || 0), 0);
  const amt = Number(linkRow.amount) || 0;
  $("lkSum").textContent = `נבחרו ₪${fmtMoney(sum)} מתוך ₪${fmtMoney(amt)}${sum >= amt - 1 && amt ? " ✓ הסכום המלא" : ""}`;
}
$("lkList").addEventListener("change", updateLinkSum);
$("lkSave").onclick = async () => {
  const row = linkRow, ids = new Set([...$("lkList").querySelectorAll("[data-lk]:checked")].map((c) => c.dataset.lk));
  const before = new Set((row.linked || []).map((x) => x.id));
  const linked = linkCands.filter((x) => ids.has(x.id)).map((x) => ({ id: x.id, total: Number(x.total) || 0, date: x.date || "" }));
  const paidBy = { id: row.id, date: row.date || "", docType: row.docType || "קבלה" };
  try {
    await state.store.updateDoc(row.id, { linked });
    for (const x of linkCands) {
      if (ids.has(x.id) && !before.has(x.id)) { await state.store.updateDoc(x.id, { paidBy }); x.paidBy = paidBy; }
      if (!ids.has(x.id) && before.has(x.id)) { await state.store.updateDoc(x.id, { paidBy: null }); x.paidBy = null; }
    }
    row.linked = linked;
    for (const r of state.rows || []) { const c = linkCands.find((x) => x.id === r.id); if (c) r.paidBy = c.paidBy; }
    $("linkDlg").close(); toast("נשמר"); renderTable(); refreshOpen();
  } catch (e) { console.error(e); toast("השמירה נכשלה, נסי שוב"); }
};
$("lkFull").onclick = async () => { $("linkDlg").close(); await markGotInvoice(linkRow); };
$("lkCancel").onclick = () => $("linkDlg").close();
async function markGotInvoice(row) {
  if (!(await confirmBox(`לסמן שהתקבלה חשבונית מס עבור ה${row.docType || "מסמך"} הזה?\nבדרך כלל זה נעלם לבד כשמעלים את החשבונית.`, "כן, התקבלה", false))) return;
  row.gotInvoice = true;
  try { await state.store.updateDoc(row.id, { gotInvoice: true }); toast("סומן"); } catch (e) { console.error(e); toast("השמירה נכשלה, נסי שוב"); }
  renderTable(); refreshOpen();
}

/* ---- קבלות / דרישות תשלום שעדיין מחכות לחשבונית מס (שנה אחורה) ---- */
let openItems = [];
const remainingOf = (r) => Math.max(0, (Number(r.amount) || 0) - linkedSum(r));
// מסמך שנמחק: מנקים את הקישור שלו (חשבונית שנמחקה יוצאת מהקבלה, קבלה שנמחקה מורידה את ה-✓ מהחשבוניות)
async function healLinks(all, from) {
  const ids = new Set(all.map((r) => r.id)), byId = new Map(all.map((r) => [r.id, r]));
  let changed = false;
  for (const r of all) {
    if (r.linked?.length) {
      const keep = r.linked.filter((x) => ids.has(x.id) || (x.date && x.date < from));
      if (keep.length !== r.linked.length) { r.linked = keep; changed = true; await state.store.updateDoc(r.id, { linked: keep }).catch((e) => console.warn(e)); }
    }
    if (r.paidBy?.id && !byId.has(r.paidBy.id) && (r.paidBy.date || "") >= from) { r.paidBy = null; changed = true; await state.store.updateDoc(r.id, { paidBy: null }).catch((e) => console.warn(e)); }
    if (r.credits?.length) {
      const keep = r.credits.filter((x) => ids.has(x.id) || (x.date && x.date < from));
      if (keep.length !== r.credits.length) { r.credits = keep; changed = true; await state.store.updateDoc(r.id, { credits: keep }).catch((e) => console.warn(e)); }
    }
    if (r.creditFor?.id && !byId.has(r.creditFor.id) && (r.creditFor.date || "") >= from) { r.creditFor = null; changed = true; await state.store.updateDoc(r.id, { creditFor: null }).catch((e) => console.warn(e)); }
  }
  return changed;
}
async function listOpen(around) {
  const from = dayShift(localIso(new Date()), -365);
  const all = around || await state.store.listByRange(from, dayShift(localIso(new Date()), 400));
  if (!around && await healLinks(all, from)) loadRows();
  return all.filter((r) => isProforma(r) && !r.gotInvoice && remainingOf(r) > 1 && (linkedSum(r) || !findTaxInvoice(r, all)))
    .sort((a, b) => (a.date || "").localeCompare(b.date || ""));
}
async function refreshOpen() {
  try { openItems = await listOpen(); } catch (e) { console.warn("open", e); openItems = []; }
  const n = openItems.length, b = $("openBar");
  b.hidden = !n;
  b.textContent = n === 1 ? `📎 ${openItems[0].docType || "מסמך"} אחד ממתין לחשבונית מס · ${openItems[0].name || ""}` : `📎 ${n} מסמכים ממתינים לחשבונית מס`;
}
$("openBar").onclick = () => {
  $("openList").innerHTML = openItems.map((r, i) => `<li><button type="button" class="at-item" data-open="${i}"><b>${esc(r.docType || "מסמך")} · ${esc(r.name || "")}</b><span class="hint">${fmtDate(r.date)} · ₪${fmtMoney(r.amount || 0)}${linkedSum(r) ? ` · חסר ₪${fmtMoney(remainingOf(r))}` : ""}</span></button></li>`).join("");
  $("openDlg").showModal();
};
$("openList").addEventListener("click", (e) => { const b = e.target.closest("[data-open]"); if (!b) return; $("openDlg").close(); openLinkDlg(openItems[Number(b.dataset.open)]); });
$("openClose").onclick = () => $("openDlg").close();
// חשבונית חדשה מספק שיש לו קבלה פתוחה: שואלים מיד אם לשייך
async function offerLinkFor(id, meta) {
  if (meta.kind !== "invoice" || !id) return;
  let open = [];
  try { open = await listOpen(); } catch (e) { return; }
  const total = Number(meta.total) || 0;
  // אותו ספק. התאריך יכול להיות לפני או אחרי הקבלה (חשבוניות שמגיעות בחלקים), הקרוב ביותר קודם
  const when = meta.date || localIso(new Date());
  const r = open.filter((o) => { const s = supplierScore(o, o.name || o.supplier || "", meta, meta.supplier || ""); return s !== null && s >= 0.5 && Math.abs(daysBetween(o.date || when, when)) <= 365; })
    .sort((a, b) => Math.abs(daysBetween(a.date || when, when)) - Math.abs(daysBetween(b.date || when, when)))[0];
  if (!r) return;
  if (!linkedSum(r) && Math.abs(total - (Number(r.amount) || 0)) <= 1) return;   // אותו סכום בדיוק: מתחבר לבד
  const got = linkedSum(r);
  const ok = await confirmBox(`יש ${r.docType || "קבלה"} פתוחה מ${r.name || "הספק"} על ₪${fmtMoney(r.amount || 0)}${got ? ` (התקבלו עד עכשיו ₪${fmtMoney(got)})` : ""}.\nהחשבונית הזו (₪${fmtMoney(total)}) שייכת אליה?`, "כן, לשייך", false, "לא");
  if (!ok) return;
  const linked = [...(r.linked || []), { id, total, date: meta.date || "" }];
  const paidBy = { id: r.id, date: r.date || "", docType: r.docType || "קבלה" };
  try {
    await state.store.updateDoc(r.id, { linked }); await state.store.updateDoc(id, { paidBy });
    const left = (Number(r.amount) || 0) - linked.reduce((s, x) => s + x.total, 0);
    toast(left > 1 ? `שויך. חסר עוד ₪${fmtMoney(left)}` : `שויך. ה${r.docType || "קבלה"} סגורה ✓`, 4000);
    loadRows(); refreshOpen();
  } catch (e) { console.error(e); toast("השיוך נכשל, נסי שוב"); }
}
async function togglePay(row) {
  const m = state.payMatch?.get(row.id);
  if (m) {
    // התאמה אוטומטית: אפשר לבטל אם היא שגויה
    const what = isTarget(row) ? paymentDesc(m) : targetDesc(m);
    if (!(await confirmBox(`המערכת התאימה את המסמך הזה ${what}.\nזו התאמה שגויה? אפשר לבטל אותה.`, "בטל את ההתאמה", false))) return;
    const a = [...new Set([...(row.notWith || []), m.id])], b = [...new Set([...(m.notWith || []), row.id])];
    row.notWith = a; m.notWith = b;
    try { await Promise.all([state.store.updateDoc(row.id, { notWith: a }), state.store.updateDoc(m.id, { notWith: b })]); toast("ההתאמה בוטלה"); }
    catch (e) { console.error(e); toast("הביטול נכשל, נסי שוב"); }
    return refreshPayMarks(state.rows);
  }
  if (row.receipt && !row.paid) {   // סומנה לפי המסמך: אפשר לבטל אם הזיהוי טעה
    if (!(await confirmBox("החשבונית סומנה כשולמה כי זוהתה כחשבונית מס קבלה (התשלום מופיע במסמך).\nזה לא נכון? אפשר לבטל.", "לסמן שלא שולמה", false))) return;
    row.receipt = false; renderTable();
    try { await state.store.updateDoc(row.id, { receipt: false }); } catch (e) { console.error(e); row.receipt = true; renderTable(); toast("השמירה נכשלה, נסי שוב"); }
    return;
  }
  const key = isTarget(row) ? "paid" : "hasInvoice";
  const val = !row[key];
  // היה ביטול של התאמה? להציע להחזיר אותה
  const undone = val ? (row.notWith || []).map((id) => state.payAround?.find((x) => x.id === id)).filter(Boolean) : [];
  if (undone.length) {
    const o = undone[0];
    const what = isTarget(o) ? targetDesc(o) : paymentDesc(o);
    const ans = await confirmBox(`ביטלת בעבר את ההתאמה של המסמך הזה ${what}.\nלהחזיר אותה?`, "כן, להחזיר את ההתאמה", false, "לא, רק לסמן ✓");
    if (ans === null) return;
    if (ans) {
      const a = row.notWith.filter((x) => x !== o.id), b = (o.notWith || []).filter((x) => x !== row.id);
      row.notWith = a; o.notWith = b;
      try { await Promise.all([state.store.updateDoc(row.id, { notWith: a }), state.store.updateDoc(o.id, { notWith: b })]); toast("ההתאמה הוחזרה"); }
      catch (e) { console.error(e); toast("השמירה נכשלה, נסי שוב"); }
      return refreshPayMarks(state.rows);
    }
  }
  row[key] = val; renderTable();
  try { await state.store.updateDoc(row.id, { [key]: val }); }
  catch (e) { console.error(e); row[key] = !val; renderTable(); toast("השמירה נכשלה, נסי שוב"); }
}

const SEARCH_COLS = [
  { key: "idx", label: "#" }, { key: "thumb", label: "תמונה" }, { key: "date", label: "תאריך" },
  { key: "kindTag", label: "סוג" }, { key: "who", label: "ספק / שם" }, { key: "invoiceNumber", label: "מס' חשבונית" },
  { key: "amt", label: "סכום", money: true, strong: true }, { key: "note", label: "הערה" }
];
const kindTag = (r) => r.kind === "invoice" ? `<span class="kind-tag kind-inv">חשבונית</span>` : `<span class="kind-tag kind-oth">ניירת אחרת</span>${r.docType ? `<small class="kind-sub">${esc(r.docType)}</small>` : ""}`;
function renderTable() {
  const kind = state.view, rows = state.rows, mixed = !!state.search;
  const cols = mixed ? SEARCH_COLS : COLS[kind].filter((c) => !c.report);
  const thClass = { kindTag: "th-type", who: "th-name", amt: "th-total", idx: "th-num", thumb: "th-img", date: "th-date", supplier: "th-name", name: "th-name", invoiceNumber: "th-invno", net: "th-net", vat: "th-vat", total: "th-total", docType: "th-type", note: "th-note", amount: "th-amount" };
  const allSel = rows.length && rows.every((r) => state.selected.has(r.id));
  $("docThead").innerHTML = `<tr><th class="th-num col-sel"><input type="checkbox" id="selAll" aria-label="בחר הכול" ${allSel ? "checked" : ""}></th>` +
    cols.map((c) => `<th class="${thClass[c.key]}${c.money ? " num" : ""}">${esc(c.label)}</th>`).join("") + `<th class="th-act" aria-label="פעולות"></th></tr>`;

  $("docTbody").innerHTML = rows.map((r, i) => `<tr data-id="${r.id}" class="${state.selected.has(r.id) ? "is-selected" : ""}">
    <td class="col-sel"><input type="checkbox" class="rowSel" ${state.selected.has(r.id) ? "checked" : ""} aria-label="בחירה"></td>
    ${cols.map((c) => {
      if (c.key === "idx") return `<td class="col-idx">${i + 1}</td>`;
      if (c.key === "thumb") return `<td><button class="thumb-btn" data-open aria-label="הגדלת המסמך">${r.thumb ? `<img class="thumb" src="${r.thumb}" alt="">` : `<span class="thumb"></span>`}${r.pageCount > 1 ? `<span class="thumb-badge">${r.pageCount}</span>` : ""}</button></td>`;
      if (c.key === "note") return `<td class="note-cell">${creditMark(r)}${payMark(r)}${allocMark(r)}${waitMark(r)}${fxNote(r) ? `<span class="pill fx-pill">${esc(fxNote(r))}</span> ` : ""}${r.late ? `<span class="pill pill-late">באיחור מ-${shortMonth(r.origMonth)}</span> ` : ""}${esc(r.note)}${r.details ? `<span class="details-line" title="${esc(r.details)}">${esc(r.details)}</span>` : ""}</td>`;
      if (c.key === "supplier" || c.key === "name") return `<td class="name-cell">${esc(r[c.key])}</td>`;
      if (c.key === "kindTag") return `<td>${kindTag(r)}</td>`;
      if (c.key === "who") return `<td class="name-cell">${esc(r.kind === "invoice" ? r.supplier : r.name)}</td>`;
      if (c.key === "amt") { const k = r.kind === "invoice" ? "total" : "amount", o = fxOrig(r, k); return `<td class="num total-cell">${esc(cellText(r, k))}${o ? `<small class="fx-orig">${esc(o)}</small>` : ""}</td>`; }
      const orig = fxOrig(r, c.key);
      return `<td class="${c.money ? "num" : ""}${c.strong ? " total-cell" : ""}">${esc(cellText(r, c.key))}${orig ? `<small class="fx-orig">${esc(orig)}</small>` : ""}</td>`;
    }).join("")}
    <td><button class="row-btn" data-del aria-label="מחיקת שורה" title="מחיקה">🗑</button></td></tr>`).join("");

  if (mixed) $("docTfoot").innerHTML = rows.length ? `<tr><td></td><td colspan="${cols.length}">נמצאו ${rows.length} מסמכים · ${rows.filter((r) => r.kind === "invoice").length} חשבוניות · ${rows.filter((r) => r.kind !== "invoice").length} ניירת אחרת</td><td></td></tr>` : "";
  else $("docTfoot").innerHTML = rows.length ? `<tr><td></td>${cols.map((c, i) => c.sum ? `<td class="num${c.strong ? " total-cell" : ""}">${fmtMoney(sumOf(rows, c.key))}</td>` : `<td>${i === 2 ? 'סה"כ' : i === 3 ? `${rows.length} מסמכים` : ""}</td>`).join("")}<td></td></tr>` : "";

  const emptyText = state.search ? "לא נמצאו מסמכים שמתאימים לחיפוש" : `אין ${kind === "invoice" ? "חשבוניות" : "ניירת"} בתיקיית ${monthName(state.month)}`;
  $("emptyState").hidden = rows.length > 0; $("emptyText").textContent = emptyText;
  $("docTable").hidden = rows.length === 0;

  // כרטיסים לטלפון
  const sums = mixed ? [] : cols.filter((c) => c.sum);
  $("docCards").innerHTML = (rows.length ? `<div class="card-summary">${sums.map((c) => `<div><span>${esc(c.label)}</span><strong>${fmtMoney(sumOf(rows, c.key))}</strong></div>`).join("")}<div><span>מסמכים</span><strong>${rows.length}</strong></div></div>` : `<div class="empty"><p>${esc(emptyText)}</p></div>`) +
    rows.map((r, i) => `<div class="card ${state.selected.has(r.id) ? "is-selected" : ""}" data-id="${r.id}">
      <button class="thumb-btn" data-open aria-label="הגדלת המסמך">${r.thumb ? `<img class="thumb" src="${r.thumb}" alt="">` : `<span class="thumb"></span>`}${r.pageCount > 1 ? `<span class="thumb-badge">${r.pageCount}</span>` : ""}</button>
      <div class="card-main" data-open>
        <div class="card-title">${i + 1}. ${esc(r.kind === "invoice" ? r.supplier : `${r.docType || ""}${r.name ? " · " + r.name : ""}`)}</div>
        <div class="card-sub">${mixed ? kindTag(r).replace(/<small[^>]*>.*<\/small>/, "") : ""}${creditMark(r)}${payMark(r)}${allocMark(r)}${waitMark(r)}<span>${fmtDate(r.date)}</span>${r.kind === "invoice" && r.invoiceNumber ? `<span>מס' ${esc(r.invoiceNumber)}</span>` : ""}${r.late ? `<span class="pill pill-late">באיחור מ-${shortMonth(r.origMonth)}</span>` : ""}</div>
      </div>
      <div class="card-amt">${amountOf(r) != null ? "₪" + fmtMoney(amountOf(r)) : ""}${fxOrig(r, r.kind === "invoice" ? "total" : "amount") ? `<small class="fx-orig">${esc(fxOrig(r, r.kind === "invoice" ? "total" : "amount"))}</small>` : ""}${r.kind === "invoice" ? `<small>מע"מ ${fmtMoney(r.vat)}</small>` : ""}
        <label class="check" style="justify-content:flex-end;margin-top:4px"><input type="checkbox" class="rowSel" ${state.selected.has(r.id) ? "checked" : ""} aria-label="בחירה"></label></div>
    </div>`).join("");
  renderSelection();
}

function rowById(id) { return state.rows.find((r) => r.id === id); }
function onListClick(e) {
  const host = e.target.closest("[data-id]"); if (!host) return;
  const row = rowById(host.dataset.id); if (!row) return;
  if (e.target.classList.contains("rowSel")) { e.target.checked ? state.selected.add(row.id) : state.selected.delete(row.id); host.classList.toggle("is-selected", e.target.checked); renderSelection(); return; }
  if (e.target.closest("[data-del]")) { deleteRow(row); return; }
  if (e.target.closest("[data-pay]")) { togglePay(row); return; }
  if (e.target.closest("[data-wait]")) { openLinkDlg(row); return; }
  if (e.target.closest("[data-open]")) openViewer(row);
}
$("docTbody").addEventListener("click", onListClick);
$("docCards").addEventListener("click", onListClick);
$("docThead").addEventListener("change", (e) => {
  if (e.target.id !== "selAll") return;
  state.rows.forEach((r) => e.target.checked ? state.selected.add(r.id) : state.selected.delete(r.id));
  renderTable();
});

function renderSelection() {
  const n = state.selected.size;
  $("selectionBar").hidden = n === 0;
  $("selectionCount").textContent = n === 1 ? "מסמך אחד נבחר" : `${n} מסמכים נבחרו`;
}
$("selClear").onclick = () => { state.selected.clear(); renderTable(); };
$("selDelete").onclick = async () => {
  const rows = state.rows.filter((r) => state.selected.has(r.id));
  if (!rows.length) return;
  if (!(await confirmBox(`למחוק ${rows.length === 1 ? "מסמך אחד" : `${rows.length} מסמכים`} לצמיתות, כולל התמונות?`, "מחק"))) return;
  const done = await deleteMany(rows, (i, n) => toast(`מוחק ${i} מתוך ${n}…`, 1500));
  state.selected.clear();
  toast(done === rows.length ? `נמחקו ${done} מסמכים` : `נמחקו ${done} מתוך ${rows.length}. נסי שוב את השאר.`, 4000);
  refreshUsage(); await loadRows(); refreshOpen();
};
async function deleteMany(rows, onProgress) {
  let done = 0;
  for (const r of rows) {
    onProgress && onProgress(done + 1, rows.length);
    try { await state.store.deleteDoc(r.id); done++; } catch (e) { console.error(e); }
  }
  return done;
}
$("selMakeFile").onclick = async () => {
  const rows = state.rows.filter((r) => state.selected.has(r.id));
  // מתוצאות חיפוש יכולים להיבחר שני הסוגים: קובץ לכל סוג
  const sections = ["invoice", "other"].map((kind) => ({ kind, rows: rows.filter((r) => r.kind === kind) })).filter((x) => x.rows.length);
  setView("reports");
  await generate(sections, { period: `${rows.length} מסמכים שנבחרו`, fileTag: "נבחרים", outputs: { combined: true, table: false, docs: false, excel: true } });
};

async function deleteRow(row) {
  const ok = await confirmBox(`למחוק את ${row.kind === "invoice" ? "החשבונית של " + (row.supplier || "") : row.docType || "המסמך"} מ-${fmtDate(row.date)}? המסמך והתמונות יימחקו לצמיתות.`, "מחק");
  if (!ok) return;
  await state.store.deleteDoc(row.id);
  state.selected.delete(row.id);
  refreshUsage();
  toast("נמחק");
  await loadRows(); refreshOpen();
}

/* ---------- חיפוש ---------- */
let searchT;
$("searchText").addEventListener("input", () => { clearTimeout(searchT); searchT = setTimeout(runSearch, 350); });
$("searchToggle").onclick = () => { const a = $("searchAdv"); a.hidden = !a.hidden; $("searchToggle").setAttribute("aria-expanded", String(!a.hidden)); };
$("searchRun").onclick = () => runSearch(true);
$("searchClear").onclick = () => { ["searchText", "fDateFrom", "fDateTo", "fAmtFrom", "fAmtTo"].forEach((id) => ($(id).value = "")); state.search = null; $("searchState").hidden = true; loadRows(); };

function runSearch(force) {
  const text = $("searchText").value.trim();
  const from = $("fDateFrom").value, to = $("fDateTo").value;
  const amtFrom = numVal($("fAmtFrom")), amtTo = numVal($("fAmtTo"));
  const any = text.length >= 2 || from || to || amtFrom != null || amtTo != null;
  if (!any && !force) { if (state.search) { state.search = null; $("searchState").hidden = true; loadRows(); } return; }
  if (!any) return;
  state.search = { text: text.length >= 2 ? text : "", from, to, amtFrom, amtTo };
  const parts = [];
  if (state.search.text) parts.push(`"${state.search.text}"`);
  if (from || to) parts.push(`תאריכים ${from ? fmtDate(from) : "…"} עד ${to ? fmtDate(to) : "…"}`);
  if (amtFrom != null || amtTo != null) parts.push(`סכום ${amtFrom ?? "…"} עד ${amtTo ?? "…"} ₪`);
  const st = $("searchState"); st.hidden = false;
  st.innerHTML = `<span>חיפוש בכל החודשים, בחשבוניות ובניירת אחרת: ${esc(parts.join(" · "))}</span><button type="button" id="searchBack">חזרה לתיקיית החודש</button>`;
  $("searchBack").onclick = () => $("searchClear").click();
  state.selected.clear();
  loadRows();
}

/* ======================= צפייה במסמך ======================= */
const view = { row: null, pages: [], zoom: 1 };
async function openViewer(row) {
  view.row = row; view.zoom = 1;
  $("vwTitle").textContent = row.kind === "invoice" ? (row.supplier || "חשבונית") : `${row.docType || "מסמך"}${row.name ? " · " + row.name : ""}`;
  $("vwMeta").innerHTML = [
    `<span>תאריך: <b>${fmtDate(row.date)}</b></span>`,
    row.invoiceNumber ? `<span>מס' חשבונית: <b>${esc(row.invoiceNumber)}</b></span>` : "",
    row.kind === "invoice" ? `<span>לפני מע"מ: <b>${fmtMoney(row.net)}</b></span><span>מע"מ: <b>${fmtMoney(row.vat)}</b></span><span>סה"כ: <b>₪${fmtMoney(row.total)}</b></span>` : (row.amount != null ? `<span>סכום: <b>₪${fmtMoney(row.amount)}</b></span>` : ""),
    `<span>תיקייה: <b>${shortMonth(row.month)}</b></span>`,
    row.late ? `<span class="pill pill-late">באיחור מ-${shortMonth(row.origMonth)}</span>` : "",
    row.note ? `<span>הערה: <b>${esc(row.note)}</b></span>` : "",
    row.details ? `<span class="vw-details">פירוט: <b>${esc(row.details)}</b></span>` : ""
  ].join("");
  updateLinkBtn(row);
  $("vwBody").innerHTML = `<div class="busy"><span class="spinner"></span>טוען…</div>`;
  $("viewDlg").showModal();
  view.pages = await state.store.getPages(row.id);
  renderViewerPages();
}
function renderViewerPages() {
  const many = view.pages.length > 1;
  $("vwBody").style.setProperty("--zoom", Math.round(view.zoom * 100) + "%");
  $("vwBody").innerHTML = view.pages.map((p, i) => `<div class="vw-page" style="width:min(100%, ${Math.round(820 * view.zoom)}px)">
    ${many ? `<div class="vw-page-bar"><span>דף ${i + 1} מתוך ${view.pages.length}</span><button class="btn btn-danger btn-sm" data-delpage="${p.id}">מחק דף</button></div>` : ""}
    <img src="${p.data}" alt="דף ${i + 1}" style="width:100%"></div>`).join("") || `<p class="hint">לא נמצאו תמונות למסמך הזה.</p>`;
}
$("vwZoomIn").onclick = () => { view.zoom = Math.min(4, view.zoom * 1.5); renderViewerPages(); };
$("vwZoomOut").onclick = () => { view.zoom = Math.max(0.5, view.zoom / 1.5); renderViewerPages(); };
$("vwBody").addEventListener("click", async (e) => {
  const b = e.target.closest("[data-delpage]"); if (!b) return;
  if (!(await confirmBox("למחוק את הדף הזה מהמסמך?", "מחק דף"))) return;
  const wasFirst = view.pages[0]?.id === b.dataset.delpage;
  await state.store.deletePage(view.row.id, b.dataset.delpage);
  view.pages = view.pages.filter((p) => p.id !== b.dataset.delpage);
  const patch = { pageCount: view.pages.length };
  if (wasFirst && view.pages[0]) patch.thumb = await makeThumb(view.pages[0].data);
  await state.store.updateDoc(view.row.id, patch);
  Object.assign(view.row, patch);
  renderViewerPages(); toast("הדף נמחק"); loadRows();
});
$("vwPrint").onclick = () => printImages(view.pages.map((p) => p.data));
$("vwDownload").onclick = async () => { const f = await singleDocFile(view.row); downloadBlob(f.blob, f.name); };
$("vwShare").onclick = async () => { const f = await singleDocFile(view.row); await shareFiles([f], f.name); };
$("vwEdit").onclick = () => { $("viewDlg").close(); openUpload({ edit: view.row, pages: view.pages.map((p) => p.data) }); };
$("vwDelete").onclick = async () => { $("viewDlg").close(); await deleteRow(view.row); };

async function singleDocFile(row) {
  const blob = await buildDocsPdf([row], row.kind, async () => view.pages, null, { stamp: false });
  const who = (row.kind === "invoice" ? row.supplier : row.docType) || "מסמך";
  return { blob, name: safeName(`${who}-${row.date || ""}${row.invoiceNumber ? "-" + row.invoiceNumber : ""}.pdf`) };
}
const safeName = (s) => s.replace(/[\\/:*?"<>|]+/g, "").replace(/\s+/g, " ").trim();

function printImages(urls) {
  const f = document.createElement("iframe");
  f.style.cssText = "position:fixed;width:0;height:0;border:0;left:-9999px";
  f.srcdoc = `<!doctype html><html><head><style>@page{margin:8mm}body{margin:0}img{display:block;max-width:100%;max-height:277mm;margin:0 auto;page-break-after:always}img:last-child{page-break-after:auto}</style></head><body>${urls.map((u) => `<img src="${u}">`).join("")}</body></html>`;
  f.onload = () => { setTimeout(() => { f.contentWindow.focus(); f.contentWindow.print(); setTimeout(() => f.remove(), 60_000); }, 250); };
  document.body.appendChild(f);
}

/* ======================= העלאה ואישור ======================= */
const up = { runId: 0, inboxIds: null, inboxQueue: [], pages: [], queue: [], edit: null, pendingFiles: null, manualMonth: false, dupTimer: 0, dupFound: null, pageIdx: 0 };

$("fab").onclick = () => {
  // לפני העלאה: אם החיבור לגוגל עומד לפוג, מחדשים קודם (כדי שהשמירה לא תיכשל באמצע)
  if (isGoogle() && tokenMinutesLeft() < 15) { toast("רגע, מחדש את החיבור לגוגל…", 3000); return setTimeout(() => googleRedirect("none"), 400); }
  openUpload();
};
function showStep(id) { ["upCollect", "upMulti", "upPdfSplit", "upReview"].forEach((s) => ($(s).hidden = s !== id)); }
function openUpload(opts = {}) {
  up.runId++; up.skipCtl?.abort(); up.batch = null; renderBatchNav();
  up.inboxIds = opts.inboxIds || null; if (!opts.inboxIds) up.inboxQueue = [];
  up.pages = opts.pages ? opts.pages.slice() : []; up.queue = []; up.edit = opts.edit || null; up.dupFound = null;
  $("upTitle").textContent = up.edit ? "עריכת פרטי מסמך" : "מסמך חדש";
  if (up.edit) { showStep("upReview"); fillReview(up.edit, null); }
  else { showStep("upCollect"); $("upStart").hidden = false; $("upPagesBox").hidden = true; $("upBusy").hidden = true; }
  if (!$("uploadDlg").open) $("uploadDlg").showModal();
}
$("uploadDlg").addEventListener("close", () => { up.runId++; up.skipCtl?.abort(); ["inCamera", "inFile", "inCameraMore", "inFileMore"].forEach((id) => ($(id).value = "")); });

function bindInput(id, more) {
  $(id).addEventListener("change", (e) => { const files = [...e.target.files]; e.target.value = ""; if (files.length) handleFiles(files, more); });
}
bindInput("inCamera", false); bindInput("inFile", false); bindInput("inCameraMore", true); bindInput("inFileMore", true);

function handleFiles(files, more) {
  if (!more && files.length > 1) {
    up.pendingFiles = files;
    $("upMultiQ").textContent = `נבחרו ${files.length} קבצים. מה הם?`;
    showStep("upMulti");
    return;
  }
  addFiles(files);
}
// סריקה עם מסגרת ירוקה, ולצידה צילום רגיל (כשהסורק לא תופס טוב)
if (scannerSupported()) { $("upScan").hidden = false; $("upScanMore").hidden = false; }
if (/iPhone|iPad|iPod/.test(navigator.userAgent)) $("iosTip").hidden = false;
async function doScan(nativeInputId) {
  let page;
  try { page = await scanPage({ onNative: () => $(nativeInputId).click() }); }
  catch (err) { console.warn(err); $("upScan").hidden = $("upScanMore").hidden = true; toast("לא קיבלתי גישה למצלמה. אפשר לצלם ב'צילום רגיל'.", 4500); return; }
  if (!page) return;
  up.pages.push(page);
  $("upStart").hidden = true; showStep("upCollect"); renderPageStrip();
}
$("upScan").onclick = () => doScan("inCamera");
$("upScanMore").onclick = () => doScan("inCameraMore");
$("upMultiSame").onclick = () => { showStep("upCollect"); addFiles(up.pendingFiles); };
$("upMultiSep").onclick = async () => {
  const files = up.pendingFiles, groups = [];
  showStep("upCollect"); $("upStart").hidden = true; $("upPagesBox").hidden = true; $("upBusy").hidden = false;
  for (let k = 0; k < files.length; k++) {
    $("upBusyText").textContent = `קורא קובץ ${k + 1} מתוך ${files.length}…`;
    try { const pages = await fileToPages(files[k]); if (pages.length) groups.push(pages); }
    catch (e) { console.error(e); toast(`לא הצלחתי לקרוא את ${files[k].name}`, 4000); }
  }
  if (!groups.length) { $("upBusy").hidden = true; $("upStart").hidden = false; return; }
  if (groups.length === 1) { up.pages = groups[0]; $("upBusy").hidden = true; return runRecognition(); }
  startBatch(groups);
};

async function addFiles(files, directToReview = false) {
  const startLen = up.pages.length;
  $("upStart").hidden = true; $("upPagesBox").hidden = true; $("upBusy").hidden = false;
  try {
    for (const f of files) {
      $("upBusyText").textContent = isPdf(f) ? "קורא את ה-PDF…" : "מכין את התמונה…";
      const pages = await fileToPages(f, (p, n) => ($("upBusyText").textContent = `קורא דף ${p} מתוך ${n}…`));
      up.pages.push(...pages);
    }
  } catch (e) { console.error(e); toast(e.message || "לא הצלחתי לקרוא את הקובץ", 4000); }
  $("upBusy").hidden = true;
  if (!up.pages.length) { $("upStart").hidden = false; return; }
  // PDF אחד עם כמה דפים: לשאול אם זה מסמך אחד או כל דף בנפרד (ברירת המחדל: מסמך אחד)
  if (startLen === 0 && files.length === 1 && isPdf(files[0]) && up.pages.length > 1) {
    up.splitDirect = directToReview;
    $("upPdfSplitQ").textContent = `בקובץ יש ${up.pages.length} דפים. מה הם?`;
    showStep("upPdfSplit"); setTimeout(() => $("upPdfOne").focus(), 30);
    return;
  }
  if (directToReview) return runRecognition();
  renderPageStrip();
}
$("upPdfOne").onclick = () => { showStep("upCollect"); if (up.splitDirect) runRecognition(); else renderPageStrip(); };
$("upPdfEach").onclick = () => startBatch(up.pages.map((p) => [p]));
function renderPageStrip() {
  $("upPagesBox").hidden = false;
  $("upPages").innerHTML = up.pages.map((p, i) => `<li><img src="${p}" alt="דף ${i + 1}"><span class="pg-num">${i + 1}</span><button type="button" class="pg-del" data-i="${i}" aria-label="הסרת דף">✕</button></li>`).join("");
}
$("upPages").addEventListener("click", (e) => {
  const b = e.target.closest(".pg-del"); if (!b) return;
  up.pages.splice(Number(b.dataset.i), 1);
  if (!up.pages.length) { $("upPagesBox").hidden = true; $("upStart").hidden = false; } else renderPageStrip();
});
$("upDone").onclick = runRecognition;
$("upSkip").onclick = () => up.skipCtl?.abort();

async function runRecognition() {
  const runId = ++up.runId;   // זיהוי שהתחיל קודם ונגמר מאוחר לא ידרוס מסמך חדש
  showStep("upCollect"); $("upStart").hidden = true; $("upPagesBox").hidden = true; $("upBusy").hidden = false;
  $("upBusyText").textContent = "מזהה את המסמך…";
  let rec;
  if (state.store.demo && !state.settings.geminiKey) rec = { ok: false, message: "בתצוגה אין זיהוי אוטומטי. באתר האמיתי, אחרי הוספת מפתח, השדות יתמלאו לבד." };
  else {
    // מונה שניות, ואחרי 15 שניות כפתור "דלגי ומלאי ידנית"
    const ctl = new AbortController(), t0 = Date.now();
    up.skipCtl = ctl;
    const tick = setInterval(() => {
      const s = Math.round((Date.now() - t0) / 1000);
      $("upBusyText").textContent = `מזהה את המסמך… ${s} שניות`;
      if (s >= 15) $("upSkipBox").hidden = false;
    }, 1000);
    try { rec = await recognize(up.pages, state.settings, ctl.signal); }
    finally { clearInterval(tick); if (runId === up.runId) { $("upSkipBox").hidden = true; up.skipCtl = null; } }
  }
  if (runId !== up.runId || !$("uploadDlg").open) return;   // בינתיים נסגר החלון או התחיל מסמך אחר
  $("upBusy").hidden = true;
  showStep("upReview");
  fillReview(rec.ok ? rec.result : {}, rec);
}

function setKind(kind) {
  document.querySelector(`input[name="rvKind"][value="${kind}"]`).checked = true;
  $("rvInvoiceFields").hidden = kind !== "invoice";
  $("rvOtherFields").hidden = kind !== "other";
  checkDup(); updateAllocWarn();
}
document.querySelectorAll('input[name="rvKind"]').forEach((r) => r.addEventListener("change", () => { carryOver(r.value); setKind(r.value); syncDate(); }));

// סוגי ניירת אחרת: רשימה קבועה + סוגים שהוקלדו בעבר + "אחר"
const BASE_DOC_TYPES = ["תלוש שכר", "דוח קופות גמל / פנסיה", "העברת משכורת", "דף בנק", "דף כרטיס אשראי", "תעודת משלוח", "אישור תשלום", "ביטוח לאומי", "מס הכנסה", "מע\"מ", "הסכם / חוזה", "ביטוח", "דרישת תשלום", "חשבון עסקה", "הצעת מחיר"];
const OTHER = "__other__";
function docTypeList() {
  const custom = (state.settings.customDocTypes || []).filter((t) => !BASE_DOC_TYPES.includes(t));
  return [...BASE_DOC_TYPES, ...custom];
}
function setDocType(value) {
  const sel = $("rvDocTypeSel"), list = docTypeList();
  const v = (value || "").trim();
  const extra = v && !list.includes(v) ? [v] : [];
  sel.innerHTML = `<option value="">בחרי סוג מסמך…</option>` + [...list, ...extra].map((t) => `<option value="${esc(t)}">${esc(t)}</option>`).join("") + `<option value="${OTHER}">אחר (לכתוב בעצמי)…</option>`;
  sel.value = v;
  $("rvDocType").value = v;
  $("rvDocTypeOtherBox").hidden = true;
}
function currentDocType() { return $("rvDocTypeSel").value === OTHER ? $("rvDocType").value.trim() : $("rvDocTypeSel").value; }
$("rvDocTypeSel").addEventListener("change", () => {
  const other = $("rvDocTypeSel").value === OTHER;
  $("rvDocTypeOtherBox").hidden = !other;
  if (other) { $("rvDocType").value = ""; setTimeout(() => $("rvDocType").focus(), 30); }
});

// מעבר בין חשבונית לניירת אחרת: הפרטים עוברים איתו, לא ממלאים מחדש
function carryOver(toKind) {
  const src = up.src || {};
  const setIfEmpty = (el, v) => { if (el.value === "" && v != null && v !== "") el.value = v; };
  if (toKind === "invoice") {
    setIfEmpty($("rvSupplier"), $("rvName").value || src.supplier || src.name);
    setIfEmpty($("rvInvNo"), src.invoiceNumber);
    setIfEmpty($("rvTotal"), $("rvAmount").value || src.total || src.amount);
    setIfEmpty($("rvVat"), src.vat);
    setIfEmpty($("rvNet"), src.net);
    $("rvDateI").value = $("rvDateO").value || $("rvDateI").value;
    if (src.exempt) $("rvExempt").checked = true;
    applyExempt();
  } else {
    setIfEmpty($("rvName"), $("rvSupplier").value || src.name || src.supplier);
    setIfEmpty($("rvAmount"), $("rvTotal").value || src.amount || src.total);
    if (!currentDocType() && src.kind === "other" && src.docType) setDocType(src.docType);
    $("rvDateO").value = $("rvDateI").value || $("rvDateO").value;
  }
}
const curKind = () => document.querySelector('input[name="rvKind"]:checked').value;
const dateEl = () => curKind() === "invoice" ? $("rvDateI") : $("rvDateO");

function fillReview(d, rec) {
  up.pageIdx = 0; up.manualMonth = !!up.edit; up.src = { ...d };
  renderReviewImg();
  const r = $("rvRecog");
  if (rec) { r.hidden = false; r.textContent = rec.ok ? "זיהיתי את הפרטים הבאים. בדקי, תקני במידת הצורך ואשרי." : rec.message; }
  else r.hidden = true;
  setKind(d.kind === "other" ? "other" : "invoice");
  $("rvSupplier").value = d.supplier || ""; $("rvInvNo").value = d.invoiceNumber || ""; $("rvAlloc").value = d.allocation || "";
  $("rvDateI").value = d.date || ""; $("rvDateO").value = d.date || "";
  $("rvExempt").checked = !!d.exempt;
  $("rvCredit").checked = !!d.credit || Number(d.total) < 0;
  $("rvTotal").value = d.total ?? ""; $("rvVat").value = d.vat ?? ""; $("rvNet").value = d.net ?? "";
  setDocType(d.docType && d.kind === "other" ? d.docType : "");
  $("rvName").value = d.name || ""; $("rvAmount").value = d.amount ?? "";
  $("rvNote").value = d.note || "";
  $("rvDetails").value = d.details || "";
  up.items = Array.isArray(d.items) ? d.items : [];
  up.receipt = !!(d.receipt ?? d.paidOnDoc);   // חשבונית מס קבלה: התשלום מופיע במסמך עצמו
  catTouched = false;
  // עריכה: מה שנשמר. חדש: מה שנלמד על הספק קודם, ורק אחר כך הניחוש של הזיהוי
  setCat(up.edit ? (d.category || catMemory(d.supplier)) : (catMemory(d.supplier) || d.category || (d.kind !== "other" && rec?.ok ? (rec.result.category || "") : "")));
  applyExempt();
  fx.on = false; $("rvFx").hidden = true; $("rvFxLinkRow").hidden = false;
  if (d.currency && d.currency !== "ILS") {
    const orig = d.origAmount ?? (d.kind === "other" ? d.amount : d.total);
    startFx(d.currency, orig, d.fxRate || null, d.fxDate);
  }
  if (up.edit) { $("rvMonth").value = d.month; updateMonthHint(); }
  else syncDate();
  $("rvDup").hidden = true; up.dupFound = null;
  checkDup();
  renderPriceAlert(); updateAllocWarn();
  setTimeout(() => (d.supplier ? $("rvSave") : (curKind() === "invoice" ? $("rvSupplier") : $("rvDocTypeSel"))).focus({ preventScroll: true }), 60);
}
function renderReviewImg() {
  $("rvImg").src = up.pages[up.pageIdx] || "";
  $("rvImgFrame").hidden = !up.pages.length;
  $("rvImgNav").innerHTML = up.pages.length > 1 ? up.pages.map((_, i) => `<button type="button" data-pi="${i}" class="${i === up.pageIdx ? "is-active" : ""}">דף ${i + 1}</button>`).join("") : "";
}
$("rvImgNav").addEventListener("click", (e) => { const b = e.target.closest("[data-pi]"); if (b) { up.pageIdx = Number(b.dataset.pi); renderReviewImg(); } });
$("rvImg").addEventListener("click", () => $("rvImg").classList.toggle("zoomed"));

// ===== קטגוריית הוצאה (רק לחשבוניות): ממולאת לבד, נלמדת לפי ספק =====
const CAT_OTHER = "__catother__";
const catList = () => [...CATEGORIES.filter((c) => c !== "אחר"), ...(state.settings.customCats || []).filter((c) => !CATEGORIES.includes(c)), "אחר"];
function catMemory(supplier) {
  const k = supplierKey(supplier); if (!k || !state.recur) return "";
  if (state.recur[k]?.cat) return state.recur[k].cat;
  const hit = Object.entries(state.recur).find(([key, v]) => v.cat && (k.startsWith(key + " ") || key.startsWith(k + " ")));
  return hit ? hit[1].cat : "";
}
let catTouched = false;
function setCat(value) {
  const v = (value || "").trim(), list = catList();
  const extra = v && !list.includes(v) ? [v] : [];
  $("rvCat").innerHTML = `<option value="">בחרי קטגוריה…</option>` + [...list, ...extra].map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join("") + `<option value="${CAT_OTHER}">קטגוריה חדשה (לכתוב בעצמי)…</option>`;
  $("rvCat").value = v; $("rvCatOther").value = ""; $("rvCatOtherBox").hidden = true;
}
const currentCat = () => $("rvCat").value === CAT_OTHER ? $("rvCatOther").value.trim() : $("rvCat").value;
$("rvCat").addEventListener("change", () => { catTouched = true; const o = $("rvCat").value === CAT_OTHER; $("rvCatOtherBox").hidden = !o; if (o) setTimeout(() => $("rvCatOther").focus(), 30); });
$("rvSupplier").addEventListener("change", renderPriceAlert);
$("rvSupplier").addEventListener("change", () => { if (!catTouched) { const m = catMemory($("rvSupplier").value); if (m) setCat(m); } });

// ===== התייקרות מוצרים אצל ספק: שורה מודגשת במסך האישור =====
function renderPriceAlert() {
  const box = $("rvPriceAlert");
  const k = supplierKey($("rvSupplier").value);
  const list = curKind() === "invoice" && !up.edit && k && state.prices ? priceAlerts(state.prices[k], up.items, $("rvDateI").value) : [];
  box.hidden = !list.length;
  if (!list.length) return;
  const since = (d) => d ? ` <small>(לעומת ${fmtDate(d).slice(3)})</small>` : "";
  box.innerHTML = `⚠️ ${list.length === 1 ? "מוצר התייקר" : "מוצרים התייקרו"} אצל הספק:<ul>${list.map((a) => `<li>${esc(a.name)}: ₪${fmtMoney(a.from)} ← ₪${fmtMoney(a.to)} ליחידה (+${a.pct}%)${since(a.d)}</li>`).join("")}</ul>`;
}
function notePrices(meta) {
  if (meta.kind !== "invoice" || !meta.items?.length || (meta.currency && meta.currency !== "ILS")) return;
  const k = supplierKey(meta.supplier); if (!k) return;
  const next = mergePrices(state.prices?.[k], meta.items, meta.date);
  if (state.prices) state.prices[k] = next;
  state.store.savePrices(k, next).catch((e) => console.warn("prices", e));
}

// ===== מטבע זר: הסכום מומר לשקלים לפי השער היציג ביום החשבונית =====
const fx = { on: false, reqId: 0, date: "", source: "" };
const fxTarget = () => (curKind() === "invoice" ? $("rvTotal") : $("rvAmount"));
function startFx(cur, orig, rate, rateDate) {
  fx.on = true;
  $("rvFx").hidden = false; $("rvFxLinkRow").hidden = true;
  $("rvFxCur").value = ["USD", "EUR", "GBP"].includes(cur) ? cur : "USD";
  $("rvFxOrig").value = orig ?? "";
  $("rvFxTitle").textContent = `זוהה סכום ב${{ USD: "דולר", EUR: "יורו", GBP: "ליש\"ט" }[$("rvFxCur").value]}. הסכום הומר לשקלים`;
  if (rate) { $("rvFxRate").value = rate; fx.date = rateDate || ""; fx.source = ""; applyFx(); }
  else loadFxRate();
}
async function loadFxRate() {
  const id = ++fx.reqId, cur = $("rvFxCur").value, date = dateEl().value;
  $("rvFxHint").textContent = "מביא את השער היציג…";
  const r = await getRate(cur, date);
  if (id !== fx.reqId || !fx.on) return;
  if (!r) { $("rvFxHint").textContent = "לא הצלחתי להביא שער אוטומטית. הקלידי את השער ידנית."; return; }
  $("rvFxRate").value = r.rate; fx.date = r.date; fx.source = r.source;
  applyFx();
}
function applyFx() {
  if (!fx.on) return;
  const orig = numVal($("rvFxOrig")), rate = numVal4($("rvFxRate")), cur = $("rvFxCur").value;
  if (orig == null || !rate) { $("rvFxHint").textContent = "ממלאים סכום במקור ושער, והסכום בשקלים יחושב לבד."; return; }
  const ils = r2(orig * rate);
  fxTarget().value = ils;
  if (curKind() === "invoice") { $("rvVat").value = 0; $("rvNet").value = ils; }
  $("rvFxHint").textContent = `${curSign(cur)}${fmtMoney(orig)} × ${rate} = ₪${fmtMoney(ils)}${fx.source ? ` · שער יציג ${fx.source}${fx.date ? " ל-" + fmtDate(fx.date) : ""}` : ""}`;
  checkDup();
}
const numVal4 = (el) => el.value === "" ? null : Math.round(parseFloat(el.value) * 10000) / 10000;
$("rvFxOn").onclick = () => { const t = numVal(fxTarget()); startFx("USD", t, null); };
$("rvFxOff").onclick = () => {
  fx.on = false; fx.reqId++; $("rvFx").hidden = true; $("rvFxLinkRow").hidden = false;
  const orig = $("rvFxOrig").value; fxTarget().value = orig;
  if (curKind() === "invoice") { $("rvNet").value = orig; }
};
$("rvFxCur").addEventListener("change", () => { $("rvFxRate").value = ""; startFx($("rvFxCur").value, numVal($("rvFxOrig")), null); });
$("rvFxOrig").addEventListener("input", applyFx);
$("rvFxRate").addEventListener("input", () => { fx.source = ""; fx.date = ""; applyFx(); });
$("rvDateI").addEventListener("change", () => { if (fx.on && fx.source) loadFxRate(); });
$("rvDateO").addEventListener("change", () => { if (fx.on && fx.source) loadFxRate(); });

// שיוך לחודש
function syncDate() {
  const other = curKind() === "invoice" ? $("rvDateO") : $("rvDateI");
  other.value = dateEl().value;
  if (up.manualMonth) { updateMonthHint(); return; }
  const date = dateEl().value;
  const orig = date ? date.slice(0, 7) : ymOf(new Date());
  $("rvMonth").value = isClosed(orig) ? firstOpenMonthFrom(ymOf(new Date()) > orig ? ymOf(new Date()) : orig) : orig;
  updateMonthHint();
}
function updateMonthHint() {
  const date = dateEl().value, orig = date ? date.slice(0, 7) : "", m = $("rvMonth").value, h = $("rvMonthHint");
  if (orig && m && orig !== m && isClosed(orig)) { h.hidden = false; h.textContent = `${monthName(orig)} כבר נשלח לרואה החשבון, אז המסמך ייכנס ל${monthName(m)} עם סימון "באיחור".`; }
  else if (m && isClosed(m)) { h.hidden = false; h.textContent = `שימי לב: ${monthName(m)} כבר סגור ונשלח לרואה החשבון.`; }
  else if (orig && m && orig !== m) { h.hidden = false; h.textContent = `המסמך מ-${shortMonth(orig)} ישויך ידנית ל-${shortMonth(m)}.`; }
  else h.hidden = true;
}
$("rvDateI").addEventListener("change", renderPriceAlert);
$("rvDateI").addEventListener("change", syncDate); $("rvDateO").addEventListener("change", syncDate);
$("rvMonth").addEventListener("change", () => { up.manualMonth = true; updateMonthHint(); });

// מע"מ
function applyExempt() {
  const ex = $("rvExempt").checked;
  $("rvVat").disabled = ex;
  if (ex) { $("rvVat").value = 0; if ($("rvTotal").value !== "") $("rvNet").value = $("rvTotal").value; }
}
$("rvExempt").addEventListener("change", applyExempt);
$("rvTotal").addEventListener("input", () => {
  if ($("rvExempt").checked) $("rvNet").value = $("rvTotal").value;
  else if ($("rvVat").value !== "" && $("rvTotal").value !== "") $("rvNet").value = r2(parseFloat($("rvTotal").value) - parseFloat($("rvVat").value));
  checkDup();
});
$("rvVat").addEventListener("input", () => { if ($("rvTotal").value !== "" && $("rvVat").value !== "") $("rvNet").value = r2(parseFloat($("rvTotal").value) - parseFloat($("rvVat").value)); });
$("rvCalcVat").onclick = () => {
  const t = numVal($("rvTotal")); if (t == null) { toast("קודם ממלאים סכום כולל"); $("rvTotal").focus(); return; }
  if ($("rvExempt").checked) return applyExempt();
  const rate = Number(state.settings.vatRate || 18) / 100;
  const vat = r2(t - t / (1 + rate));
  $("rvVat").value = vat; $("rvNet").value = r2(t - vat);
};
$("rvInvNo").addEventListener("input", checkDup);

// כפילות: אותו מספר חשבונית ואותו סכום
function checkDup() {
  clearTimeout(up.dupTimer);
  up.dupTimer = setTimeout(async () => {
    const no = $("rvInvNo").value.trim(), total = numVal($("rvTotal"));
    const box = $("rvDup");
    if (curKind() !== "invoice" || !no || total == null) { box.hidden = true; up.dupFound = null; return; }
    try {
      const found = (await state.store.findByInvoiceNumber(no)).filter((r) => r.id !== up.edit?.id && r.kind === "invoice" && Math.abs((r.total || 0) - total) < 0.01);
      up.dupFound = found[0] || null;
      if (up.dupFound) {
        const d = up.dupFound;
        box.hidden = false;
        box.textContent = `כפילות אפשרית: חשבונית ${d.invoiceNumber} של ${d.supplier || "ספק"} על ₪${fmtMoney(d.total)} מ-${fmtDate(d.date)} כבר שמורה בתיקיית ${shortMonth(d.month)}.`;
      } else box.hidden = true;
    } catch (e) { console.warn(e); }
  }, 300);
}

$("rvCancel").onclick = async () => {
  up.inboxQueue = [];
  if (up.batch) { const left = batchLive().length; if (left > 1 && !(await confirmBox(`לבטל את כל ${left} המסמכים בלי לשמור?`, "בטל הכול"))) return; $("uploadDlg").close(); return; }
  if (up.queue.length && !(await confirmBox(`לבטל גם את ${up.queue.length} הקבצים שנשארו בתור?`, "בטל הכול"))) { return nextInQueue(); }
  $("uploadDlg").close();
};

// קורא את הטופס ובודק אותו. מחזיר את פרטי המסמך, או null אם חסר משהו (ואז מסמן את השדה)
function collectMeta() {
  const kind = curKind();
  const date = dateEl().value;
  const month = $("rvMonth").value || (date ? date.slice(0, 7) : ymOf(new Date()));
  const origMonth = date ? date.slice(0, 7) : month;
  const meta = { kind, date, month, origMonth, late: origMonth !== month && isClosed(origMonth), note: $("rvNote").value.trim(), details: $("rvDetails").value.trim(), supplierId: up.src?.supplierId || "" };
  if (kind === "invoice") {
    Object.assign(meta, {
      supplier: $("rvSupplier").value.trim(), invoiceNumber: $("rvInvNo").value.trim(), allocation: $("rvAlloc").value.replace(/\D/g, ""), exempt: $("rvExempt").checked,
      total: numVal($("rvTotal")), vat: $("rvExempt").checked ? 0 : numVal($("rvVat")), net: numVal($("rvNet")),
      docType: "", name: "", amount: null, category: currentCat(), items: up.items || [], receipt: !!up.receipt
    });
    if (meta.net == null && meta.total != null && meta.vat != null) meta.net = r2(meta.total - meta.vat);
    // חשבונית זיכוי: הכול במינוס
    meta.credit = $("rvCredit").checked;
    if (meta.credit) for (const k of ["total", "vat", "net"]) if (meta[k] != null) meta[k] = -Math.abs(meta[k]);
    if (!meta.supplier) return fieldError("rvSupplier", "חסר שם ספק");
    if (!date) return fieldError("rvDateI", "חסר תאריך");
    if (meta.total == null) return fieldError("rvTotal", "חסר סכום כולל");
  } else {
    Object.assign(meta, { docType: currentDocType(), name: $("rvName").value.trim(), amount: numVal($("rvAmount")), supplier: "", invoiceNumber: "", allocation: "", total: null, vat: null, net: null, exempt: false });
    if (!meta.docType) return fieldError($("rvDocTypeSel").value === OTHER ? "rvDocType" : "rvDocTypeSel", "חסר סוג מסמך");
    if (!date) return fieldError("rvDateO", "חסר תאריך");
  }
  if (fx.on) {
    const orig = numVal($("rvFxOrig")), rate = numVal4($("rvFxRate"));
    if (orig == null || !rate) return fieldError(orig == null ? "rvFxOrig" : "rvFxRate", "חסר סכום במקור או שער");
    Object.assign(meta, { currency: $("rvFxCur").value, origAmount: orig, fxRate: rate, fxDate: fx.date || date });
  } else Object.assign(meta, { currency: "ILS", origAmount: null, fxRate: null, fxDate: "" });
  return meta;
}
// קטגוריה / סוג מסמך חדשים נשמרים לרשימה, וזיכרון ספקים ומחירים מתעדכן
function rememberMeta(meta) {
  // מספר העוסק של העסק עצמו (מופיע כ"לקוח" בחשבוניות): לא להתאים ספקים לפיו
  const own = up.src?.customerId;
  if (own && !(state.settings.ownIds || []).includes(own)) {
    state.settings.ownIds = [...(state.settings.ownIds || []), own].slice(-5); setOwnIds(state.settings.ownIds);
    state.store.saveSettings({ ownIds: state.settings.ownIds }).catch(() => {});
  }
  if (meta.kind === "invoice" && meta.category && !catList().includes(meta.category)) {
    state.settings.customCats = [...(state.settings.customCats || []), meta.category].slice(-20);
    state.store.saveSettings({ customCats: state.settings.customCats }).catch(() => {});
  }
  if (meta.kind === "other" && meta.docType && !docTypeList().includes(meta.docType)) {
    state.settings.customDocTypes = [...(state.settings.customDocTypes || []), meta.docType].slice(-30);
    state.store.saveSettings({ customDocTypes: state.settings.customDocTypes }).catch(() => {});
  }
  noteSupplier(meta);
  notePrices(meta);
}

$("upReview").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (up.batch) return saveBatch();
  const meta = collectMeta(); if (!meta) return;
  const { kind, month } = meta;
  if (up.dupFound && !(await confirmBox("נראה שהחשבונית הזו כבר שמורה במערכת (אותו מספר ואותו סכום). לשמור בכל זאת?", "שמור בכל זאת", false))) return;

  const btn = $("rvSave"); btn.disabled = true; btn.textContent = "שומר…";
  try {
    rememberMeta(meta);
    if (up.edit) {
      await state.store.updateDoc(up.edit.id, meta);
      toast("הפרטים עודכנו");
    } else {
      meta.thumb = await makeThumb(up.pages[0]);
      const newId = await state.store.addDoc(meta, up.pages);
      refreshUsage();
      toast(`נשמר בתיקיית ${monthName(month)}${meta.late ? " (באיחור)" : ""}`);
      if (meta.credit) await offerCreditFor(newId, meta); else await offerLinkFor(newId, meta);
      if (isProforma(meta)) refreshOpen();
    }
    state.month = month;
    if (state.view !== kind && !up.queue.length) setView(kind); else loadRows();
    if (up.inboxIds) { await state.store.deleteInbox(up.inboxIds).catch((e) => console.warn(e)); up.inboxIds = null; refreshInbox(); }
    if (up.queue.length) return nextInQueue();
    if (up.inboxQueue.length) return processInboxGroup(up.inboxQueue.shift());
    $("uploadDlg").close();
  } catch (err) {
    console.error(err);
    toast("השמירה נכשלה. בדקי חיבור ונסי שוב.", 4000);
  } finally { btn.disabled = false; btn.textContent = up.batch ? batchSaveLabel() : "אישור ושמירה"; }
});
function fieldError(id, msg) { toast(msg); $(id).focus(); return null; }
function nextInQueue() {
  const f = up.queue.shift();
  up.pages = []; up.edit = null; up.dupFound = null;
  $("upTitle").textContent = `מסמך חדש (נשארו ${up.queue.length + 1})`;
  showStep("upCollect");
  if (f.pages) { up.pages = f.pages.slice(); return runRecognition(); }   // דף מתוך PDF שפוצל
  addFiles([f], true);
}


/* ======================= מספר הקצאה: התראה במסך האישור ======================= */
function updateAllocWarn() {
  const exempt = $("rvExempt").checked, total = numVal($("rvTotal")), vat = exempt ? 0 : numVal($("rvVat"));
  let net = numVal($("rvNet")); if (net == null && total != null && vat != null) net = total - vat;
  const r = { kind: curKind(), exempt, vat, net, total, date: $("rvDateI").value, currency: fx.on ? "FX" : "ILS", allocation: $("rvAlloc").value };
  const box = $("rvAllocWarn");
  box.hidden = !missingAllocation(r);
  if (!box.hidden) box.textContent = `⚠ חשבונית מעל ₪${allocThreshold(r.date).toLocaleString("he-IL")} לפני מע"מ, ולא מצאתי עליה מספר הקצאה. בלי מספר הקצאה אי אפשר לקזז את המע"מ. כדאי לבקש מהספק חשבונית מתוקנת (אם המספר כן מופיע, הקלידי אותו).`;
}
["rvAlloc", "rvTotal", "rvVat", "rvNet", "rvDateI", "rvExempt"].forEach((id) => { $(id).addEventListener("input", updateAllocWarn); $(id).addEventListener("change", updateAllocWarn); });

/* ======================= כמה מסמכים ביחד: מזהים את כולם, מדפדפים ומאשרים הכול ======================= */
const SNAP_HIDDEN = ["rvInvoiceFields", "rvOtherFields", "rvCatOtherBox", "rvDocTypeOtherBox", "rvFx", "rvFxLinkRow", "rvMonthHint", "rvRecog", "rvDup", "rvPriceAlert", "rvAllocWarn"];
const SNAP_HTML = ["rvRecog", "rvDup", "rvPriceAlert", "rvMonthHint", "rvFxHint", "rvFxTitle", "rvCat", "rvDocTypeSel"];
function snapForm() {
  const els = [...$("upReview").querySelectorAll("input, select")];
  const html = Object.fromEntries(SNAP_HTML.map((id) => [id, $(id).innerHTML]));
  return {
    html, vals: els.map((e) => (e.type === "checkbox" || e.type === "radio") ? e.checked : e.value),
    hid: SNAP_HIDDEN.map((id) => $(id).hidden),
    up: { items: up.items, receipt: up.receipt, src: up.src, manualMonth: up.manualMonth, dupFound: up.dupFound },
    fx: { ...fx }, catTouched
  };
}
function restoreForm(sn) {
  SNAP_HTML.forEach((id) => ($(id).innerHTML = sn.html[id]));
  [...$("upReview").querySelectorAll("input, select")].forEach((e, i) => { if (e.type === "checkbox" || e.type === "radio") e.checked = sn.vals[i]; else e.value = sn.vals[i]; });
  SNAP_HIDDEN.forEach((id, i) => ($(id).hidden = sn.hid[i]));
  Object.assign(up, sn.up); Object.assign(fx, sn.fx); catTouched = sn.catTouched;
}
const batchLive = () => up.batch.drafts.filter((d) => !d.drop && !d.saved);
const batchSaveLabel = () => { const n = batchLive().length; return n > 1 ? `אישור ושמירה של כל ה-${n}` : "אישור ושמירה"; };

async function startBatch(groups) {
  const runId = ++up.runId;
  up.queue = []; up.edit = null;
  up.batch = { drafts: groups.map((pages) => ({ pages })), i: -1 };
  const drafts = up.batch.drafts, n = drafts.length;
  showStep("upCollect"); $("upStart").hidden = true; $("upPagesBox").hidden = true; $("upBusy").hidden = false;
  $("upTitle").textContent = `${n} מסמכים חדשים`;
  const ctl = new AbortController(), t0 = Date.now(); up.skipCtl = ctl;
  let done = 0;
  const text = () => `מזהה ${n} מסמכים… ${done} מוכנים · ${Math.round((Date.now() - t0) / 1000)} שניות`;
  $("upBusyText").textContent = text();
  const tick = setInterval(() => { $("upBusyText").textContent = text(); if (Date.now() - t0 >= 15000) $("upSkipBox").hidden = false; }, 1000);
  const noKey = state.store.demo && !state.settings.geminiKey;
  let next = 0;
  const worker = async () => {
    while (next < n) {
      const d = drafts[next++];
      if (noKey) d.rec = { ok: false, message: "בתצוגה אין זיהוי אוטומטי. באתר האמיתי, אחרי הוספת מפתח, השדות יתמלאו לבד." };
      else d.rec = ctl.signal.aborted ? { ok: false, message: "דילגת על הזיהוי. ממלאים ידנית." } : await recognize(d.pages, state.settings, ctl.signal);
      done++;
    }
  };
  try { await Promise.all([worker(), worker(), worker()]); }
  finally { clearInterval(tick); if (runId === up.runId) { $("upSkipBox").hidden = true; up.skipCtl = null; } }
  if (runId !== up.runId || !$("uploadDlg").open) return;
  $("upBusy").hidden = true;
  showStep("upReview");
  showDraft(0);
}
function showDraft(i) {
  const b = up.batch; if (!b) return;
  if (b.i >= 0 && b.i !== i && b.drafts[b.i]) b.drafts[b.i].snap = snapForm();
  b.i = i;
  const d = b.drafts[i];
  up.pages = d.pages; up.pageIdx = 0;
  if (d.snap) { restoreForm(d.snap); renderReviewImg(); }
  else fillReview(d.rec?.ok ? d.rec.result : {}, d.rec);
  renderBatchNav();
}
function renderBatchNav() {
  const b = up.batch, box = $("rvBatch");
  box.hidden = !b;
  $("upReview").classList.toggle("is-dropped", !!(b && b.drafts[b.i].drop));
  if (!b) { $("rvSave").textContent = "אישור ושמירה"; return; }
  const n = b.drafts.length, d = b.drafts[b.i];
  $("rvBatchPos").textContent = `מסמך ${b.i + 1} מתוך ${n}`;
  $("rvPrev").disabled = b.i === 0; $("rvNext").disabled = b.i === n - 1;
  $("rvBatchDots").innerHTML = b.drafts.map((x, k) => `<button type="button" data-bi="${k}" class="dot${k === b.i ? " is-active" : ""}${x.drop ? " is-drop" : ""}${x.rec && !x.rec.ok ? " is-manual" : ""}" aria-label="מסמך ${k + 1}">${k + 1}</button>`).join("");
  $("rvDrop").textContent = d.drop ? "להחזיר את המסמך הזה" : "לא לשמור את המסמך הזה";
  $("rvSave").textContent = batchSaveLabel();
}
$("rvPrev").onclick = () => up.batch && up.batch.i > 0 && showDraft(up.batch.i - 1);
$("rvNext").onclick = () => up.batch && up.batch.i < up.batch.drafts.length - 1 && showDraft(up.batch.i + 1);
$("rvBatchDots").addEventListener("click", (e) => { const b = e.target.closest("[data-bi]"); if (b) showDraft(Number(b.dataset.bi)); });
$("rvDrop").onclick = () => { const d = up.batch.drafts[up.batch.i]; d.drop = !d.drop; renderBatchNav(); };

async function saveBatch() {
  const b = up.batch, btn = $("rvSave");
  b.drafts[b.i].snap = snapForm();
  const todo = [];
  // בדיקה של כל המסמכים לפני ששומרים משהו
  for (let k = 0; k < b.drafts.length; k++) {
    const d = b.drafts[k];
    if (d.drop || d.saved) continue;
    if (k !== b.i) showDraft(k);
    const meta = collectMeta();
    if (!meta) { toast(`מסמך ${k + 1}: ${$("toast")?.textContent || "חסרים פרטים"}`, 3500); return; }
    if (meta.kind === "invoice" && meta.invoiceNumber && meta.total != null) {
      const dup = (await state.store.findByInvoiceNumber(meta.invoiceNumber).catch(() => [])).find((r) => r.kind === "invoice" && Math.abs((r.total || 0) - meta.total) < 0.01);
      if (dup && !(await confirmBox(`מסמך ${k + 1}: חשבונית ${dup.invoiceNumber} של ${dup.supplier || "ספק"} על ₪${fmtMoney(dup.total)} כבר שמורה. לשמור בכל זאת?`, "שמור בכל זאת", false))) return;
    }
    todo.push({ d, meta });
  }
  if (!todo.length) { $("uploadDlg").close(); return; }
  btn.disabled = true;
  let saved = 0, lastMonth = null, lastKind = null;
  try {
    for (const { d, meta } of todo) {
      btn.textContent = `שומר ${saved + 1} מתוך ${todo.length}…`;
      rememberMeta(meta);
      meta.thumb = await makeThumb(d.pages[0]);
      d.newId = await state.store.addDoc(meta, d.pages); d.meta = meta;
      d.saved = true; saved++; lastMonth = meta.month; lastKind = meta.kind;
    }
  } catch (err) {
    console.error(err);
    toast(`נשמרו ${saved} מתוך ${todo.length}. השמירה של השאר נכשלה, נסי שוב.`, 5000);
    btn.disabled = false; renderBatchNav(); refreshUsage(); loadRows(); return;
  }
  btn.disabled = false;
  refreshUsage();
  toast(`נשמרו ${saved} מסמכים`);
  for (const { d } of todo) if (d.newId) { if (d.meta.credit) await offerCreditFor(d.newId, d.meta); else await offerLinkFor(d.newId, d.meta); }
  refreshOpen();
  state.month = lastMonth;
  up.batch = null; renderBatchNav();
  if (state.view !== lastKind) setView(lastKind); else loadRows();
  $("uploadDlg").close();
}

/* ======================= ממתינים לאישור (מהאייפון) ======================= */
let inboxGroups = [];
async function refreshInbox() {
  let items = [];
  try { items = await state.store.listInbox(); } catch (e) { console.warn("inbox", e); }
  const map = new Map();
  for (const it of items) {
    // הקיצור באייפון שומר את הזמן ומספר העמוד בשם המסמך: <group>_<i>
    const [idG, idI] = String(it.id).split("_");
    if (it.i == null && idI) it.i = Number(idI);
    const g = it.group || (idI ? idG : it.id);
    if (!map.has(g)) map.set(g, []);
    map.get(g).push(it);
  }
  inboxGroups = [...map.entries()].map(([group, arr]) => ({ group, items: arr.sort((a, b) => (Number(a.i) || 0) - (Number(b.i) || 0)) }))
    .sort((a, b) => String(a.group).localeCompare(String(b.group)));
  const n = inboxGroups.length, b = $("inboxBanner");
  b.hidden = !n;
  b.textContent = n === 1 ? "📥 מסמך אחד ממתין לאישור · לטיפול" : `📥 ${n} מסמכים ממתינים לאישור · לטיפול`;
  if ($("inboxDlg").open) renderInbox();
}
function groupLabel(g) {
  const m = String(g).match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})/);
  return m ? `נשלח ${m[3]}/${m[2]}/${m[1]} ${m[4]}:${m[5]}` : "נשלח מהאייפון";
}
function renderInbox() {
  $("inboxAll").hidden = inboxGroups.length < 2;
  $("inboxList").innerHTML = inboxGroups.length ? inboxGroups.map((g, i) => `<li>
      <img src="${g.items[0]?.data || ""}" alt="">
      <div><b>${esc(groupLabel(g.group))}</b><div class="hint">${g.items.length > 1 ? `${g.items.length} דפים` : "דף אחד"}</div></div>
      <div class="ib-actions"><button class="btn btn-primary btn-sm" data-ib-open="${i}">טיפול</button><button class="btn btn-danger btn-sm" data-ib-del="${i}">מחיקה</button></div>
    </li>`).join("") : `<li class="hint" style="display:block">אין מסמכים ממתינים.</li>`;
}
$("inboxBanner").onclick = () => { renderInbox(); $("inboxDlg").showModal(); };
$("inboxList").addEventListener("click", async (e) => {
  const o = e.target.closest("[data-ib-open]"), d = e.target.closest("[data-ib-del]");
  if (o) { $("inboxDlg").close(); up.inboxQueue = []; processInboxGroup(inboxGroups[Number(o.dataset.ibOpen)]); }
  if (d) {
    const g = inboxGroups[Number(d.dataset.ibDel)];
    if (!(await confirmBox("למחוק את המסמך הזה מהרשימה, בלי לשמור אותו?", "מחק"))) return;
    await state.store.deleteInbox(g.items.map((x) => x.id)); refreshInbox();
  }
});
$("inboxAll").onclick = () => {
  const [first, ...rest] = inboxGroups; if (!first) return;
  $("inboxDlg").close(); up.inboxQueue = rest; processInboxGroup(first);
};
async function processInboxGroup(g) {
  if (!g) return;
  const queue = up.inboxQueue;
  openUpload({ inboxIds: g.items.map((x) => x.id) });
  up.inboxQueue = queue;
  $("upTitle").textContent = up.inboxQueue.length ? `ממתין לאישור (נשארו ${up.inboxQueue.length + 1})` : "ממתין לאישור";
  $("upStart").hidden = true; $("upBusy").hidden = false; $("upBusyText").textContent = "מכין את המסמך…";
  // דחיסה אחידה כמו בהעלאה רגילה
  up.pages = [];
  for (const it of g.items) {
    try { const im = await loadImage(it.data); up.pages.push(compressCanvasSource(im, im.naturalWidth, im.naturalHeight)); }
    catch (e) { console.warn(e); }
  }
  if (!up.pages.length) { toast("לא הצלחתי לקרוא את המסמך", 4000); $("uploadDlg").close(); return; }
  runRecognition();
}

/* ======================= דוחות ======================= */
let reportsReady = false;
function initReports() {
  if (!reportsReady) {
    reportsReady = true;
    $("rMonth").value = state.month; $("rMonthFrom").value = shiftMonth(state.month, -1); $("rMonthTo").value = state.month;
    const [a, b] = monthBounds(state.month); $("rFrom").value = a; $("rTo").value = b;
    document.querySelectorAll('input[name="rBy"]').forEach((r) => r.addEventListener("change", () => {
      const by = document.querySelector('input[name="rBy"]:checked').value;
      $("rMonthBox").hidden = by !== "month"; $("rMonthsBox").hidden = by !== "months";
      $("rRangeBox").hidden = by !== "range"; $("rRangeHint").hidden = by !== "range";
    }));
    $("rRun").onclick = () => runReport(readReportForm());
    $("rShare").onclick = () => shareFiles(state.lastFiles, state.lastTitle);
    $("rDownloadAll").onclick = async () => { for (const f of state.lastFiles) { downloadBlob(f.blob, f.name); await new Promise((r) => setTimeout(r, 400)); } };
    $("rFiles").addEventListener("click", (e) => { const b = e.target.closest("[data-dl]"); if (b) { const f = state.lastFiles[Number(b.dataset.dl)]; downloadBlob(f.blob, f.name); } });
  }
}
const KINDS = ["invoice", "other"];
function readReportForm() {
  return {
    kinds: KINDS.filter((k) => $(k === "invoice" ? "rKindInv" : "rKindOther").checked),
    by: document.querySelector('input[name="rBy"]:checked').value,
    month: $("rMonth").value, from: $("rFrom").value, to: $("rTo").value,
    monthFrom: $("rMonthFrom").value, monthTo: $("rMonthTo").value,
    outputs: ["combined", "table", "docs", "excel", "zip"].filter((k) => $({ combined: "oCombined", table: "oTable", docs: "oDocs", excel: "oExcel", zip: "oZip" }[k]).checked)
  };
}
const kindsOf = (h) => h.kinds || (h.kind ? [h.kind] : KINDS);
const sortRows = (rows) => rows.sort((a, b) => (a.date || "").localeCompare(b.date || "") || (a.createdAt || 0) - (b.createdAt || 0));

async function runReport(p) {
  p = { ...p, kinds: kindsOf(p) };
  if (!p.kinds.length) return toast("סמני חשבוניות, ניירת אחרת או את שניהם");
  if (!p.outputs.length) return toast("בחרי לפחות קובץ אחד להפקה");
  let rows, period, tag;
  if (p.by === "month") {
    if (!p.month) return toast("בחרי חודש");
    rows = await state.store.listByMonth(p.month); period = `תיקיית ${monthName(p.month)}`; tag = p.month;
  } else if (p.by === "months") {
    if (!p.monthFrom || !p.monthTo) return toast("בחרי חודש התחלה וחודש סיום");
    if (p.monthFrom > p.monthTo) return toast("חודש ההתחלה אחרי חודש הסיום");
    const months = [];
    for (let m = p.monthFrom; m <= p.monthTo && months.length < 36; m = shiftMonth(m, 1)) months.push(m);
    rows = (await Promise.all(months.map((m) => state.store.listByMonth(m)))).flat();
    period = months.length === 1 ? `תיקיית ${monthName(months[0])}` : `תיקיות ${shortMonth(p.monthFrom)} עד ${shortMonth(p.monthTo)}`;
    tag = months.length === 1 ? p.monthFrom : `${p.monthFrom}_${p.monthTo}`;
  } else {
    if (!p.from || !p.to) return toast("בחרי טווח תאריכים");
    if (p.from > p.to) return toast("תאריך ההתחלה אחרי תאריך הסיום");
    rows = await state.store.listByRange(p.from, p.to); period = `${fmtDate(p.from)} עד ${fmtDate(p.to)}`; tag = `${p.from}_${p.to}`;
  }
  const sections = p.kinds.map((kind) => ({ kind, rows: sortRows(rows.filter((r) => r.kind === kind)) }));
  const withRows = sections.filter((s) => s.rows.length);
  if (!withRows.length) { $("rResult").hidden = true; return toast("אין מסמכים בטווח הזה"); }
  const empty = sections.filter((s) => !s.rows.length).map((s) => KIND_LABEL[s.kind]);
  const ok = await generate(withRows, { period, fileTag: tag, outputs: { combined: p.outputs.includes("combined"), table: p.outputs.includes("table"), docs: p.outputs.includes("docs"), excel: p.outputs.includes("excel"), zip: p.outputs.includes("zip") }, note: empty.length ? `אין ${empty.join(" ו")} בטווח הזה.` : "" });
  if (ok && (p.by === "month" || p.by === "months")) {
    const cur = ymOf(new Date());
    const ms = p.by === "month" ? [p.month] : (() => { const a = []; for (let m = p.monthFrom; m <= p.monthTo && a.length < 36; m = shiftMonth(m, 1)) a.push(m); return a; })();
    const open = ms.filter((m) => m < cur && !isClosed(m));
    if (open.length && await confirmBox(`לסמן את ${open.map(monthName).join(", ")} כנשלח לרואה החשבון? מסמכים שיגיעו אחר כך מהתקופה הזו ייכנסו לחודש הנוכחי עם סימון "באיחור".${missingText(open)}`, "כן, סמן כנשלח", false)) {
      await setClosed(open, true); toast("סומן כנשלח לרואה החשבון");
    }
  }

}

/* ---------- ZIP: כל מסמך כקובץ PDF נקי, תיקייה לכל סוג, מספור כמו בטבלה ---------- */
function loadScript(src) {
  return new Promise((res, rej) => { const s = document.createElement("script"); s.src = src; s.onload = res; s.onerror = () => rej(new Error("לא הצלחתי לטעון את רכיב ה-ZIP. בדקי חיבור ונסי שוב.")); document.head.appendChild(s); });
}
async function buildZip(sections, btn) {
  if (!window.JSZip) await loadScript("https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js");
  const zip = new window.JSZip();
  // כמה חודשים: תיקייה לכל חודש (כמו בדרייב), ובתוכה תיקייה לכל סוג. המספור רץ כמו בטבלה
  const months = [...new Set(sections.flatMap((s) => s.rows.map((r) => r.month || "")))].filter(Boolean);
  const multi = months.length > 1;
  for (const { kind, rows } of sections) {
    const w = Math.max(2, String(rows.length).length);
    const used = new Set();
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const dir = zip.folder(multi ? `ניירת עסק ${r.month || "ללא חודש"}/${KIND_LABEL[kind]}` : KIND_LABEL[kind]);
      btn.textContent = `ZIP · ${KIND_LABEL[kind]}: ${i + 1} מתוך ${rows.length}…`; $("rResultInfo").textContent = `מכין ZIP: ${KIND_LABEL[kind]} ${i + 1} מתוך ${rows.length}…`;
      const who = kind === "invoice" ? (r.supplier || "ספק") : [r.docType, r.name].filter(Boolean).join(" - ") || "מסמך";
      const amt = kind === "invoice" ? r.total : r.amount;
      let name = safeName([String(i + 1).padStart(w, "0"), r.date || "", who.replace(/"/g, "״").slice(0, 50), amt != null ? String(Math.round(amt * 100) / 100) : ""].filter(Boolean).join(" - "));
      while (used.has(name)) name += "_"; used.add(name);
      dir.file(`${name}.pdf`, await buildDocsPdf([r], kind, (id) => state.store.getPages(id), null, { stamp: false }));
    }
  }
  return zip.generateAsync({ type: "blob", compression: "STORE" });   // PDF כבר דחוס
}

// sections: [{kind, rows}]
async function generate(sections, { period, fileTag, outputs, note = "" }) {
  const btn = $("rRun"); btn.disabled = true;
  const bizName = state.settings.businessName || "";
  const stamp = `הופק ${fmtDate(localIso(new Date())).replace(/\//g, "-")}`;
  const files = [];
  $("rResult").hidden = false; $("rResultInfo").textContent = "מפיק קבצים…"; $("rFiles").innerHTML = "";
  const summary = categorySummary(sections, (r) => catMemory(r.supplier));
  try {
    let first = true;
    for (const { kind, rows } of sections) {
      const label = KIND_LABEL[kind];
      const meta = { title: label, subtitle: period, bizName, summary: first ? summary : null };
      first = false;
      const base = safeName(`${label} ${fileTag}`);
      if (outputs.combined) {
        files.push({ name: `${base} - טבלה ו${kind === "invoice" ? "חשבוניות" : "מסמכים"} (${stamp}).pdf`, label: `${label}: טבלה + כל המסמכים בקובץ אחד`, blob: await buildCombinedPdf(rows, kind, meta, (id) => state.store.getPages(id), (i, n) => { btn.textContent = `${label}: מסמך ${i} מתוך ${n}…`; $("rResultInfo").textContent = `${label}: מכין מסמך ${i} מתוך ${n}…`; }) });
      }
      if (outputs.table) { btn.textContent = `מפיק טבלת ${label}…`; files.push({ name: `${base} - טבלה (${stamp}).pdf`, blob: await buildTablePdf(rows, kind, meta), label: `טבלת ${label} ב-PDF` }); }
      if (outputs.docs) {
        files.push({ name: `${base} - מסמכים (${stamp}).pdf`, label: `${label}: כל המסמכים ב-PDF`, blob: await buildDocsPdf(rows, kind, (id) => state.store.getPages(id), (i, n) => { btn.textContent = `${label}: מסמך ${i} מתוך ${n}…`; $("rResultInfo").textContent = `${label}: מכין מסמך ${i} מתוך ${n}…`; }) });
      }
    }
    if (outputs.excel) {
      btn.textContent = "מפיק אקסל…";
      const lbl = sections.map((s) => KIND_LABEL[s.kind]).join(" + ");
      files.push({ name: safeName(`${sections.length > 1 ? "ניירת לרואה חשבון" : lbl} ${fileTag} (${stamp}).xlsx`), blob: await buildExcel(sections, { subtitle: period, bizName, summary }), label: sections.length > 1 ? "אקסל עם גיליון לכל סוג וסיכום קטגוריות" : "טבלה באקסל + סיכום קטגוריות" });
    }
    if (outputs.zip) files.push({ name: safeName(`ניירת עסק ${fileTag}.zip`), label: "כל מסמך כקובץ PDF נפרד, בלי כותרת: תיקייה לכל סוג", blob: await buildZip(sections, btn) });
  } catch (e) {
    console.error(e); toast("ההפקה נכשלה: " + (e.message || e), 5000);
    $("rResultInfo").textContent = "ההפקה נכשלה. נסי שוב."; btn.disabled = false; btn.textContent = "הפק קבצים"; return false;
  }
  btn.disabled = false; btn.textContent = "הפק קבצים";
  state.lastFiles = files;
  state.lastTitle = `${sections.map((s) => KIND_LABEL[s.kind]).join(" + ")} · ${period} · ${bizName}`;
  const parts = sections.map((s) => {
    const total = s.kind === "invoice" ? sumOf(s.rows, "total") : sumOf(s.rows, "amount");
    return `${KIND_LABEL[s.kind]}: ${s.rows.length} מסמכים${total ? `, סה"כ ₪${fmtMoney(total)}` : ""}`;
  });
  const top = summary.list.slice(0, 4).map((x) => `${x.cat} ₪${fmtMoney(x.total)}`).join(" · ");
  $("rResultInfo").textContent = `${period} · ${parts.join(" · ")}.${top ? ` לפי קטגוריות: ${top}${summary.list.length > 4 ? " ועוד" : ""}.` : ""} המספור בכל קובץ מסמכים תואם לשורות בטבלה שלו. ${note}`.trim();
  $("rFiles").innerHTML = files.map((f, i) => `<li><div><div class="fname">${esc(f.name)}</div><div class="fsize">${f.label} · ${fmtSize(f.blob.size)}</div></div><button class="btn btn-ghost btn-sm" data-dl="${i}">הורדה</button></li>`).join("");
  $("rResult").scrollIntoView({ behavior: "smooth", block: "start" });
  return true;
}

/* ======================= שליחה ======================= */
async function shareFiles(files, title) {
  if (!files?.length) return;
  if (await tryShare(files, title)) return;
  $("shTo").value = state.settings.recentEmails?.[0] || "";
  $("shSubject").value = title;
  $("recentEmails").innerHTML = (state.settings.recentEmails || []).map((m) => `<option value="${esc(m)}">`).join("");
  $("shGo").onclick = async () => {
    const to = $("shTo").value.trim();
    for (const f of files) { downloadBlob(f.blob, f.name); await new Promise((r) => setTimeout(r, 400)); }
    if (to) {
      const list = [to, ...(state.settings.recentEmails || []).filter((m) => m !== to)].slice(0, 6);
      state.settings.recentEmails = list; state.store.saveSettings({ recentEmails: list }).catch(() => {});
    }
    const body = `שלום,\n\nמצורפים הקבצים:\n${files.map((f) => "• " + f.name).join("\n")}\n\nבברכה,\n${state.settings.businessName || ""}`;
    location.href = `mailto:${encodeURIComponent(to)}?subject=${encodeURIComponent($("shSubject").value)}&body=${encodeURIComponent(body)}`;
    $("shareDlg").close();
    toast("הקבצים ירדו. צרפי אותם למייל שנפתח.", 5000);
  };
  $("shareDlg").showModal();
}

/* ======================= הגדרות ======================= */
// מד אחסון: 1GB חינם. אזהרה מ-80%, התראה חמורה מ-95%
async function refreshUsage() {
  let u;
  try { u = await state.store.getUsage(); } catch (e) { console.warn(e); $("usageText").textContent = "לא הצלחתי לבדוק כרגע"; return; }
  const LIMIT = u.limit || FREE_BYTES;
  const pct = Math.min(100, (u.bytes / LIMIT) * 100);
  const mb = (b) => "\u2066" + mb0(b) + "\u2069";
  const mb0 = (b) => b >= 1024 ** 3 ? (b / 1024 ** 3).toFixed(2) + " GB" : b >= 1024 ** 2 ? Math.round(b / 1024 ** 2) + " MB" : Math.max(1, Math.round(b / 1024)) + " KB";
  // עד שיש מספיק מסמכים, מניחים בזהירות כ-250KB למסמך
  const avg = u.docs >= 20 ? u.bytes / u.docs : Math.max(u.docs ? u.bytes / u.docs : 0, 250 * 1024);
  const left = Math.max(0, Math.floor((LIMIT - u.bytes) / avg));
  const fill = $("usageFill");
  fill.style.width = Math.max(pct, 1) + "%";
  fill.classList.toggle("is-warn", pct >= 80 && pct < 95);
  fill.classList.toggle("is-full", pct >= 95);
  $("usageText").textContent = `${pct < 1 ? pct.toFixed(1) : Math.round(pct)}% בשימוש · ${mb(u.bytes)} מתוך \u2066${u.limit ? Math.round(LIMIT / 1024 ** 3) : 1} GB\u2069${u.limit ? " (גוגל דרייב)" : ""}`;
  $("usageSub").textContent = `${u.docs} מסמכים שמורים · מקום לעוד כ-${left.toLocaleString("he-IL")} מסמכים`;
  const warn = pct >= 95 ? `האחסון כמעט מלא (${Math.round(pct)}%). כדי להמשיך להעלות: להוריד שנים ישנות כקובץ משולב לגיבוי ולמחוק אותן, או לעבור למסלול Blaze ב-Firebase (בערך חצי שקל לחודש לכל GB נוסף).`
    : pct >= 80 ? `האחסון מתמלא (${Math.round(pct)}%). כדאי לתכנן מראש: גיבוי ומחיקה של שנים ישנות, או מעבר למסלול Blaze ב-Firebase.` : "";
  $("usageWarn").hidden = !warn; $("usageWarn").textContent = warn;
  const banner = $("usageBanner");
  banner.hidden = pct < 80;
  banner.textContent = pct >= 95 ? `האחסון כמעט מלא (${Math.round(pct)}%) · לפרטים` : `האחסון מתמלא (${Math.round(pct)}%) · לפרטים`;
}
// ===== פינוי מקום: גיבוי ואז מחיקה =====
const cl = { rows: [], backedUp: false, key: "" };
function clMonths() {
  const a = $("clFrom").value, b = $("clTo").value;
  if (!a || !b) { toast("בחרי חודש התחלה וחודש סיום"); return null; }
  if (a > b) { toast("חודש ההתחלה אחרי חודש הסיום"); return null; }
  const out = []; for (let m = a; m <= b && out.length < 120; m = shiftMonth(m, 1)) out.push(m);
  return out;
}
function clReset() { cl.rows = []; cl.backedUp = false; $("clResult").hidden = true; $("clDelete").disabled = true; $("clBackupState").textContent = ""; }
$("clFrom").addEventListener("change", clReset); $("clTo").addEventListener("change", clReset);
$("clCheck").onclick = async () => {
  const months = clMonths(); if (!months) return;
  clReset();
  const btn = $("clCheck"); btn.disabled = true; btn.textContent = "בודק…";
  try { cl.rows = sortRows((await Promise.all(months.map((m) => state.store.listByMonth(m)))).flat()); }
  finally { btn.disabled = false; btn.textContent = "בדיקה: כמה זה יפנה?"; }
  cl.key = `${months[0]}_${months[months.length - 1]}`;
  $("clResult").hidden = false;
  if (!cl.rows.length) { $("clInfo").textContent = "אין מסמכים בתקופה הזו."; $("clBackup").disabled = true; return; }
  $("clBackup").disabled = false;
  const bytes = cl.rows.reduce((n, r) => n + (r.sizeBytes || (r.pageCount || 1) * 250 * 1024), 0);
  const inv = cl.rows.filter((r) => r.kind === "invoice").length;
  const size = bytes >= 1024 ** 2 ? Math.round(bytes / 1024 ** 2) + " MB" : Math.max(1, Math.round(bytes / 1024)) + " KB";
  $("clInfo").textContent = `תיקיות ${shortMonth(months[0])} עד ${shortMonth(months[months.length - 1])}: ${cl.rows.length} מסמכים (${inv} חשבוניות, ${cl.rows.length - inv} ניירת אחרת). המחיקה תפנה בערך \u2066${size}\u2069 (${Math.round(bytes / FREE_BYTES * 1000) / 10}% מהאחסון).`;
};
$("clBackup").onclick = async () => {
  if (!cl.rows.length) return;
  const btn = $("clBackup"); btn.disabled = true;
  const bizName = state.settings.businessName || "";
  const period = `גיבוי תיקיות ${cl.key.replace("_", " עד ")}`;
  const files = [];
  try {
    const sections = ["invoice", "other"].map((kind) => ({ kind, rows: cl.rows.filter((r) => r.kind === kind) })).filter((x) => x.rows.length);
    for (const { kind, rows } of sections) {
      const label = KIND_LABEL[kind];
      files.push({ name: safeName(`גיבוי ${label} ${cl.key}.pdf`), blob: await buildCombinedPdf(rows, kind, { title: label, subtitle: period, bizName }, (id) => state.store.getPages(id), (i, n) => (btn.textContent = `${label}: ${i} מתוך ${n}…`)) });
    }
    btn.textContent = "מכין אקסל…";
    files.push({ name: safeName(`גיבוי ${cl.key}.xlsx`), blob: await buildExcel(sections, { subtitle: period, bizName }) });
    for (const f of files) { downloadBlob(f.blob, f.name); await new Promise((r) => setTimeout(r, 500)); }
    cl.backedUp = true;
    $("clDelete").disabled = false;
    $("clBackupState").textContent = `✓ ירדו ${files.length} קבצים לתיקיית ההורדות. לפני המחיקה, פתחי אותם ובדקי שהם תקינים.`;
  } catch (e) {
    console.error(e); toast("הגיבוי נכשל: " + (e.message || e), 5000);
  } finally { btn.disabled = false; btn.textContent = "1. הורדת גיבוי"; }
};
$("clDelete").onclick = async () => {
  if (!cl.backedUp || !cl.rows.length) return;
  if (!(await confirmBox(`האם בדקת שקבצי הגיבוי ירדו ונפתחים?`, "כן, בדקתי", false))) return;
  if (!(await confirmBox(`למחוק לצמיתות ${cl.rows.length} מסמכים מתיקיות ${cl.key.replace("_", " עד ")}? אי אפשר לשחזר אותם מהמערכת, רק מהגיבוי.`, "מחק לצמיתות"))) return;
  const p = $("clProgress"); p.hidden = false; $("clDelete").disabled = true;
  const done = await deleteMany(cl.rows, (i, n) => (p.textContent = `מוחק ${i} מתוך ${n}…`));
  p.textContent = done === cl.rows.length ? `נמחקו ${done} מסמכים. המקום התפנה.` : `נמחקו ${done} מתוך ${cl.rows.length}. אפשר ללחוץ שוב "בדיקה" ולהמשיך.`;
  cl.rows = []; cl.backedUp = false;
  refreshUsage();
};
$("usageBanner").onclick = () => setView("settings");

function fillSettings() {
  if (!$("clFrom").value) { const y = Number(state.month.slice(0, 4)) - 2; $("clFrom").value = `${y}-01`; $("clTo").value = `${y}-12`; }
  const s = state.settings;
  $("sBizName").value = s.businessName || ""; $("sVat").value = s.vatRate ?? 18;
  $("sGeminiKey").value = s.geminiKey || ""; $("sGeminiModel").value = s.geminiModel || "";
  renderClosed();
}
function renderClosed() {
  const st = state.settings;
  const items = [];
  if (st.autoClosedThrough) items.push(`<li class="chip-auto">נסגרו אוטומטית: כל החודשים עד ${esc(monthName(st.autoClosedThrough))}</li>`);
  const manual = (st.closedMonths || []).filter((m) => !st.autoClosedThrough || m > st.autoClosedThrough);
  manual.slice().reverse().forEach((m) => items.push(`<li>${esc(monthName(m))}<button type="button" data-open-month="${m}">פתח</button></li>`));
  (st.reopenedMonths || []).slice().reverse().forEach((m) => items.push(`<li class="chip-open">${esc(monthName(m))} (נפתח מחדש)<button type="button" data-close-month="${m}">סגור</button></li>`));
  $("sClosed").innerHTML = items.join("") || `<li class="hint" style="background:none;padding:0">אין חודשים סגורים.</li>`;
  $("sWarnDay").value = warnDay(); $("sAutoDay").value = autoCloseDay();
}
$("sClosed").addEventListener("click", async (e) => {
  const o = e.target.closest("[data-open-month]"), c = e.target.closest("[data-close-month]");
  if (!o && !c) return;
  await setClosed(o ? o.dataset.openMonth : c.dataset.closeMonth, !o);
  renderClosed(); toast(o ? "החודש נפתח מחדש" : "החודש נסגר");
});
$("sSave").onclick = async () => {
  const wd = Math.round(Number($("sWarnDay").value)), ad = Math.round(Number($("sAutoDay").value));
  if (!(wd >= 1 && wd <= 28 && ad >= 2 && ad <= 28 && wd < ad)) { toast("יום ההתראה צריך להיות לפני יום הסגירה האוטומטית (ימים 1 עד 28)", 4000); return; }
  const patch = { businessName: $("sBizName").value.trim(), vatRate: Number($("sVat").value) || 18, geminiKey: $("sGeminiKey").value.trim(), geminiModel: $("sGeminiModel").value.trim() || "gemini-flash-latest", warnDay: wd, autoCloseDay: ad };
  try { await state.store.saveSettings(patch); Object.assign(state.settings, patch); $("bizName").textContent = patch.businessName; toast("ההגדרות נשמרו"); }
  catch (e) { console.error(e); toast("השמירה נכשלה", 4000); }
};
$("sLogout").onclick = () => state.store.signOut();

boot();

// ===== עדכון אוטומטי: אם עלתה גרסה חדשה לאתר, הדף נטען מחדש לבד =====
const MY_VERSION = new URL(import.meta.url).searchParams.get("v") || "";
let lastCheck = 0;
async function checkForUpdate() {
  if (!MY_VERSION || Date.now() - lastCheck < 60000) return;
  lastCheck = Date.now();
  try {
    // cache: "reload" מביא את הדף מהשרת ומעדכן גם את הזיכרון של הדפדפן
    const html = await (await fetch("./index.html", { cache: "reload" })).text();
    const v = (html.match(/app\.js\?v=([\w.-]+)/) || [])[1];
    if (v && v !== MY_VERSION && !document.querySelector("dialog[open]")) {
      // שמירה מלולאה: לא יותר מטעינה אחת לאותה גרסה
      let done = ""; try { done = sessionStorage.getItem("nayeretReloadedTo") || ""; sessionStorage.setItem("nayeretReloadedTo", v); } catch {}
      if (done !== v) location.reload();
    }
  } catch { /* בלי רשת: בפעם הבאה */ }
}
setTimeout(checkForUpdate, 3000);
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") checkForUpdate(); });
