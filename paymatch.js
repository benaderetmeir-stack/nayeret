// התאמה בין חשבוניות לאישורי תשלום: אותו סכום, שם ספק דומה, תאריכים קרובים
import { supplierKey } from "./recur.js?v=20261209";

// אישור תשלום לספק (לא משכורת, לא דף בנק)
export const isReceipt = (r) => r.kind === "other" && (r.docType || "").trim() === "קבלה";   // קבלה בלי חשבונית מס
export const isPayment = (r) => isReceipt(r) || r.kind === "other" && /אישור תשלום|העברה בנקאית|העברת כספים/.test(r.docType || "") && !/משכורת|שכר/.test(r.docType || "");

// מסמכים שמשלמים עליהם בלי חשבונית (קופות גמל, ביטוח לאומי, מס...)
export const isPayable = (r) => r.kind === "other" && /קופות גמל|פנסיה|ביטוח לאומי|ביטוח|מס הכנסה|מע"?מ|ניכויים/.test(r.docType || "");
// תשלום לרשות או לקרן: לא צריך חשבונית
export const isAuthority = (r) => /ביטוח לאומי|מס הכנסה|רשות המסים|מע"?מ|פנסיה|גמל|השתלמות|מגדל|הראל|מנורה|הפניקס|מיטב|אלטשולר|מור |אנליסט|ילין/.test(`${r.name || ""} ${r.details || ""}`);
// חשבונית שקיבלה זיכוי: מה שנשאר לשלם
export const creditedSum = (t) => (t.credits || []).reduce((s, x) => s + (Number(x.total) || 0), 0);
const targetAmount = (t) => t.kind === "invoice" ? Number(t.total) - creditedSum(t) : Number(t.amount);
const targetName = (t) => t.kind === "invoice" ? t.supplier : (t.name || "");
const MAX_DAYS = 75;
const days = (a, b) => Math.abs((new Date(a) - new Date(b)) / 86400000);
// כמה אותיות צריך לשנות כדי לעבור ממילה למילה
function editDist(a, b) {
  if (Math.abs(a.length - b.length) > 2) return 9;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}
// אותה מילה, גם עם טעות זיהוי קטנה: אות אחת במילה של 4 אותיות ומעלה, עד 2 במילה של 7 ומעלה. מספרים רק בדיוק
function sameWord(x, y) {
  if (x === y) return true;
  if (/\d/.test(x) || /\d/.test(y)) return false;
  const n = Math.min(x.length, y.length);
  if (n < 4) return false;
  return editDist(x, y) <= (n >= 7 ? 2 : 1);
}
// מספרי העוסק של העסק עצמו (כלקוח): לא להתאים לפיהם
let OWN = new Set();
export const setOwnIds = (ids) => { OWN = new Set(ids || []); };
// אותו ספק? קודם לפי מספר עוסק (אותו מספר בכל שפה), אחר כך לפי השם
export function supplierScore(a, aName, b, bName) {
  const x = a?.supplierId, y = b?.supplierId;
  if (x && y && x === y && !OWN.has(x)) return 1;
  return nameScore(aName, bName);
}
export function nameScore(a, b) {
  const A = [...new Set(supplierKey(a).split(" ").filter(Boolean))], B = [...new Set(supplierKey(b).split(" ").filter(Boolean))];
  if (!A.length || !B.length) return null;   // אין שם להשוואה
  const used = new Set(); let both = 0;
  for (const t of A) { const k = B.findIndex((u, i) => !used.has(i) && sameWord(t, u)); if (k >= 0) { used.add(k); both++; } }
  return both / Math.min(A.length, B.length);
}

// מחזיר Map: מזהה מסמך ← המסמך שהותאם לו (בשני הכיוונים)
// invoices = חשבוניות וגם מסמכים כמו דוח קופות גמל (isPayable)
export function matchPayments(invoices, payments, ownName = "") {
  const own = new Set(supplierKey(ownName).split(" ").filter((t) => t.length > 2));
  // השם באישור תשלום יכול להיות של המשלם (העסק שלך) או של הבנק, אז בודקים גם את הפירוט
  const payNames = (p) => [p.name, p.details].filter((n) => n && !(own.size && supplierKey(n).split(" ").some((t) => own.has(t))));
  const pairs = [];
  for (const p of payments) {
    const amt = Number(p.amount); if (!(amt > 0) || !p.date) continue;
    for (const inv of invoices) {
      const tot = targetAmount(inv); if (!(tot > 0) || !inv.date) continue;
      if (Math.abs(tot - amt) > 1) continue;
      if ((p.notWith || []).includes(inv.id) || (inv.notWith || []).includes(p.id)) continue;   // בוטל ידנית
      const d = days(p.date, inv.date); if (d > MAX_DAYS) continue;
      const scores = payNames(p).map((n) => supplierScore(p, n, inv, targetName(inv))).filter((x) => x !== null);
      const ns = scores.length ? Math.max(...scores) : null;
      const exact = Math.abs(tot - amt) < 0.01;
      if (ns !== null && ns < 0.5 && !(exact && d <= 60)) continue;   // שם אחר: רק סכום מדויק ועד 60 יום
      if (ns === null && d > 60) continue;                            // בלי שם: עד 60 יום
      pairs.push({ p, inv, score: d - (ns || 0) * 30 + (ns !== null && ns < 0.5 ? 40 : 0) });
    }
  }
  pairs.sort((a, b) => a.score - b.score);
  const out = new Map();
  for (const { p, inv } of pairs) {
    if (out.has(p.id) || out.has(inv.id)) continue;
    out.set(p.id, inv); out.set(inv.id, p);
  }
  return out;
}

// דרישת תשלום / חשבון עסקה: מחכים לחשבונית מס מאותו ספק על אותו סכום
export const isProforma = (r) => isReceipt(r) || r.kind === "other" && /דרישת תשלום|חשבון עסקה/.test(r.docType || "");
export function findTaxInvoice(req, docs) {
  const amt = Number(req.amount); if (!(amt > 0) || !req.date) return null;
  let best = null, bestD = Infinity;
  for (const inv of docs) {
    if (inv.kind !== "invoice" || !inv.date || Math.abs(Number(inv.total) - amt) > 1) continue;
    const d = (new Date(inv.date) - new Date(req.date)) / 86400000;
    if (d < -15 || d > 120) continue;
    const ns = supplierScore(req, req.name || req.supplier || "", inv, inv.supplier || "");
    if (ns !== null && ns < 0.5) continue;
    if (Math.abs(d) < bestD) { best = inv; bestD = Math.abs(d); }
  }
  return best;
}
