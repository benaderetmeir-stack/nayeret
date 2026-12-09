// זיהוי מסמכים עם Google Gemini (מכסה חינמית)
import { askGemini, shrinkPages } from "./fastgem.js?v=20261209";
const API = "https://generativelanguage.googleapis.com/v1beta/models/";
const FALLBACK_MODELS = ["gemini-flash-latest", "gemini-flash-lite-latest", "gemini-3.5-flash", "gemini-3.5-flash-lite", "gemini-2.5-flash"];

const PROMPT = `You read Israeli business paperwork (Hebrew or English) for an accountant.
Look at the page images (all pages belong to ONE document) and return ONLY a JSON object:
{
  "kind": "invoice" | "other",
  "docType": string,          // for "other" choose the closest from: "תלוש שכר", "דוח קופות גמל / פנסיה", "העברת משכורת", "דף בנק", "דף כרטיס אשראי", "תעודת משלוח", "אישור תשלום", "ביטוח לאומי", "מס הכנסה", "מע\"מ", "הסכם / חוזה", "ביטוח", "דרישת תשלום", "חשבון עסקה", "הצעת מחיר"; if none fits, a short Hebrew label. For invoices: "חשבונית מס", "חשבונית מס קבלה", "קבלה"
  "supplier": string,         // for invoices/receipts: issuing business name as printed. If the name appears in BOTH Hebrew and English, ALWAYS use the Hebrew name
  "supplierId": string,       // the ISSUER's business number (עוסק מורשה / ח.פ / ע.מ / מס' עוסק, usually 9 digits) as printed near the issuer's name or in the header/footer. NOT the customer's number. "" if not printed
  "customerId": string,       // the CUSTOMER's / recipient's business number if printed (לכבוד ... ח.פ / ע.מ), else ""
  "name": string,             // for other paperwork: the main person/company name (employee, bank, supplier). Prefer the Hebrew name when both Hebrew and English appear. For a payment confirmation / bank transfer: the RECIPIENT who got the money (not the payer, not the bank)
  "invoiceNumber": string,    // invoice/receipt number only, digits and dashes, "" if none
  "allocationNumber": string, // מספר הקצאה (Israeli tax authority allocation number, usually 9 digits, printed near "מספר הקצאה" / "מס' הקצאה"), digits only, "" if not printed
  "date": "YYYY-MM-DD",       // document date (not print date); "" if unreadable. If the document shows only a month and year (e.g. a payslip for "09/26" or "ספטמבר 2026"), give the 1st of that month and set monthOnly true
  "monthOnly": boolean,       // true when the document has only month+year without a specific day
  "currency": string,         // ISO code of the amounts as printed: "ILS" (₪, ש"ח, NIS), "USD" ($), "EUR" (€), "GBP" (£)...
  "total": number | null,     // total including VAT, in the document's currency
  "vat": number | null,       // VAT amount
  "net": number | null,       // amount before VAT
  "exempt": boolean,          // true if issued by "עוסק פטור" or a tax invoice with no VAT charged. For a plain "קבלה": true ONLY if it says "עוסק פטור"
  "paidOnDocument": boolean,  // true if the document itself confirms payment was received: a receipt (קבלה / חשבונית מס קבלה) or a payment section (אמצעי תשלום: אשראי, מזומן, העברה, צ'ק, "שולם")
  "amount": number | null,    // for other paperwork: the main amount (net salary, transfer amount, statement balance change) or null
  "category": string,         // for invoices only, one of: "חומרים ותכשירים", "ציוד ומכשירים", "שיווק ופרסום", "שכירות ואחזקה", "חשמל, מים ועירייה", "תקשורת ומנויים", "השתלמויות", "נסיעות ורכב", "כיבוד ומשרד", "ביטוח", "משכורות", "אחר". The business is a medical-cosmetics clinic.
"details": string,          // short Hebrew summary (max ~70 chars). Invoice: what was bought / which service, e.g. "סרום היאלורוני x12, מסכות אלגינט x20" or "ניקיון חודשי". Salary/money transfer: "הועבר ל<recipient> סך של ₪<amount>" (+ purpose if shown). Bank / credit-card statement: the main payees. Other: what the document is about.
  "items": [{"name": string, "qty": number|null, "unitPrice": number|null}],  // invoice line items (max 15): product/service name as printed, quantity, price for ONE unit. Use the price BEFORE VAT when lines are listed before VAT (usual in חשבונית מס); for an exempt dealer, as printed. Skip discount, shipping-only and VAT lines. [] for other paperwork or if unreadable.
  "note": string              // very short Hebrew note if something important is unclear, else ""
}
Rules:
- "docType" is EXACTLY the document's own heading as printed: a document headed only "קבלה" is "קבלה" (never "חשבונית מס קבלה"); use "חשבונית מס קבלה" only when the heading says both (e.g. "חשבונית מס / קבלה").
- A plain "קבלה" (receipt only, no tax invoice in the heading) from a VAT-registered dealer (עוסק מורשה / חברה בע"מ) is NOT an invoice: it only confirms a payment, the tax invoice comes separately. Return it as "other" with docType "קבלה", name = the supplier, amount = the total paid. Set "exempt": true ONLY if the document says "עוסק פטור".
- "invoice" = supplier invoices and receipts the business RECEIVED (חשבונית, חשבונית מס, קבלה, חשבונית מס קבלה, חשבונית זיכוי), including a plain receipt (קבלה) from a VAT-exempt dealer (עוסק פטור), which is the only document such a dealer issues.
- Any document issued by a business that shows an amount paid for goods or services counts as "invoice". When unsure between the two, choose "invoice".
- EXCEPTION: a payment request is NOT an invoice: "דרישת תשלום", "חשבון עסקה", "חשבון עסקה / דרישת תשלום", "הצעת מחיר", "פרופורמה" / "proforma", or a document that says it is not a tax invoice ("אינו חשבונית מס" / "אין לראות במסמך זה חשבונית מס"). These are "other" with docType "דרישת תשלום", "חשבון עסקה" or "הצעת מחיר", name = the supplier who issued it, amount = the total to pay.
- A pension / provident fund report (דוח קופות גמל, פנסיה, קרן השתלמות, הפרשות מעסיק) is "דוח קופות גמל / פנסיה", NOT a payslip. A payslip (תלוש שכר) is for one employee for one month with gross/net salary.
- "other" = payslips, bank statements, salary transfers, delivery notes without payment, payment confirmations and anything else.
- Numbers as plain numbers without currency signs or thousands separators. Credit notes (זיכוי) as negative totals.
- Dates in Israel are written day/month/year. A payslip is for a pay period month: if no exact day is printed, use monthOnly.
- Never invent values; use "" or null when unsure.`;

function num(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : parseFloat(String(v).replace(/[^\d.\-]/g, ""));
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}
function normCur(c) {
  const s = String(c || "").trim().toUpperCase();
  if (!s || /ILS|NIS|₪|ש"?ח|שקל/.test(s)) return "ILS";
  if (/USD|\$|US ?DOLLAR|דולר/.test(s)) return "USD";
  if (/EUR|€|יורו/.test(s)) return "EUR";
  if (/GBP|£/.test(s)) return "GBP";
  return /^[A-Z]{3}$/.test(s) ? s : "ILS";
}
function isoDate(v) {
  if (!v) return "";
  const s = String(v).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const m = s.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})$/);
  if (m) { const y = m[3].length === 2 ? "20" + m[3] : m[3]; return `${y}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`; }
  const mo = s.match(/^(\d{1,2})[./-](\d{2}|\d{4})$/);   // "09/26" = חודש/שנה
  if (mo) { const y = mo[2].length === 2 ? "20" + mo[2] : mo[2]; return lastDay(`${y}-${mo[1].padStart(2, "0")}-01`); }
  return "";
}

const PROFORMA_RE = /דרישת תשלום|חשבון עסקה|הצעת מחיר|פרופורמה|proforma/i;
const lastDay = (iso) => { const [y, m] = iso.split("-").map(Number); return `${iso.slice(0, 7)}-${String(new Date(y, m, 0).getDate()).padStart(2, "0")}`; };
// מספר עוסק / ח.פ: 8-9 ספרות בלבד
const bizId = (v) => { const d = String(v || "").replace(/\D/g, ""); return d.length >= 8 && d.length <= 9 ? d.padStart(9, "0") : ""; };
export function normalizeResult(r) {
  r = r || {};
  // מסמך עם חודש ושנה בלבד (למשל תלוש "09/26"): תמיד היום האחרון של החודש, כדי שיהיה אחיד
  if (r.monthOnly && r.date) { const d = isoDate(r.date); if (d) r.date = lastDay(d); }
  const out = {
    kind: r.kind === "other" ? "other" : "invoice",
    docType: String(r.docType || "").trim(),
    supplier: String(r.supplier || "").trim(),
    supplierId: bizId(r.supplierId),
    customerId: bizId(r.customerId),
    name: String(r.name || "").trim(),
    invoiceNumber: String(r.invoiceNumber || "").replace(/\s+/g, "").trim(),
    allocation: String(r.allocationNumber || "").replace(/\D/g, ""),
    date: isoDate(r.date),
    total: num(r.total), vat: num(r.vat), net: num(r.net),
    exempt: !!r.exempt,
    paidOnDoc: !!r.paidOnDocument || /קבלה/.test(String(r.docType || "")),
    amount: num(r.amount),
    currency: normCur(r.currency),
    category: String(r.category || "").trim(),
    items: (Array.isArray(r.items) ? r.items : []).slice(0, 15).map((it) => ({ name: String(it?.name || "").trim().slice(0, 80), qty: num(it?.qty), unitPrice: num(it?.unitPrice) })).filter((it) => it.name),
    details: String(r.details || "").replace(/\s+/g, " ").trim().slice(0, 160),
    note: String(r.note || "").trim()
  };
  // חשבונית זיכוי: תמיד במינוס (גם אם הזיהוי החזיר מספר חיובי), כדי שתוריד מהסכומים ומהמע"מ
  out.credit = out.kind === "invoice" && /זיכוי/.test(out.docType);
  if (out.credit) for (const k of ["total", "vat", "net"]) if (out[k] != null) out[k] = -Math.abs(out[k]);
  if (out.currency !== "ILS") { out.vat = 0; out.net = out.total; out.exempt = false; }
  if (out.exempt) { out.vat = 0; if (out.total != null) out.net = out.total; }
  if (out.total != null && out.vat != null && out.net == null) out.net = Math.round((out.total - out.vat) * 100) / 100;
  // דרישת תשלום / חשבון עסקה / הצעת מחיר: אף פעם לא חשבונית (לא נכנסת לסכומי החשבוניות והמע"מ)
  // קבלה רגילה (לא "חשבונית מס קבלה") מעוסק מורשה: רק אישור תשלום. חשבונית המס תגיע בנפרד
  const plainReceipt = /^קבלה(\s|$|\s*מס['׳]?)/.test(out.docType) && !/חשבונית/.test(out.docType);
  if (plainReceipt && !out.exempt) { out.kind = "other"; out.docType = "קבלה"; }
  else if (plainReceipt && out.exempt) out.kind = "invoice";   // עוסק פטור: הקבלה היא המסמך היחיד שלו
  if (PROFORMA_RE.test(out.docType) && !/חשבונית/.test(out.docType) || out.kind === "other" && out.docType === "קבלה") {
    out.kind = "other";
    if (out.amount == null) out.amount = out.total;
  }
  if (out.kind === "other" && !out.name) out.name = out.supplier;
  if (out.supplierId && out.supplierId === out.customerId) out.supplierId = "";   // התבלבל עם המספר של הלקוח
  return out;
}

function safeMsg(body) { try { return (JSON.parse(body).error?.message || "").slice(0, 160); } catch { return String(body).slice(0, 160); } }

// מחזיר {ok, result, message}
export async function recognize(pages, settings, signal) {
  const key = (settings.geminiKey || "").trim();
  if (!key) return { ok: false, message: "לא הוגדר מפתח זיהוי, אז ממלאים ידנית. אפשר להוסיף מפתח בהגדרות." };
  const models = [settings.geminiModel || FALLBACK_MODELS[0], ...FALLBACK_MODELS].filter((m, i, a) => m && a.indexOf(m) === i);
  let last, hitQuota = false;
  try {
    const { json, model } = await askGemini({ key, models, text: PROMPT, pages: await shrinkPages(pages), signal });
    return { ok: true, result: normalizeResult(json), model };
  } catch (st) { last = st.last; hitQuota = st.hitQuota; }
  const detail = last ? ` (קוד: ${last.status || last.name || "?"}${last.body ? " · " + (safeMsg(last.body)) : ""})` : "";
  let message = "הזיהוי לא הצליח, אז ממלאים ידנית." + detail;
  if (signal?.aborted) return { ok: false, message: "דילגת על הזיהוי. ממלאים ידנית." };
  if (last?.status === "timeout") message = "הזיהוי לא ענה בזמן (השרת עמוס כרגע). ממלאים ידנית, או מנסים שוב בעוד כמה דקות.";
  if (hitQuota || last?.status === 429) message = "נגמרה לעכשיו מכסת הזיהוי החינמית. ממלאים ידנית, או מנסים שוב בעוד כמה דקות. המכסה היומית מתאפסת כל יום ב-10:00 בבוקר.";
  else if ((last?.status === 400 || last?.status === 403) && /API.?KEY|api key|PERMISSION/i.test(last.body || "")) message = "מפתח הזיהוי לא תקין או חסום. בדקי אותו בהגדרות. בינתיים ממלאים ידנית." + detail;
  else if (last instanceof SyntaxError) message = "התשובה מהזיהוי לא הייתה ברורה, אז ממלאים ידנית.";
  return { ok: false, message };
}
