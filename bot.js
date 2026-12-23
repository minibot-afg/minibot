/* ==================================================
   WhatsApp AI Bot — نسخه چندکاربره (Multi-Tenant) v9.8.9 (گروه تأیید کننده + عکس نمایه گروه‌ها) (ورود با نام کاربری/رمز)
   ورود فقط با نام کاربری/رمز که ادمین می‌سازد → حساب جدا → شماره واتساپ خودش
   دیتای هر کاربر (فیش/تنظیمات/نشست) کاملاً ایزوله است
   ================================================== */

// .env loader — فقط متغیرهایی که از قبل تعیین نشده‌اند را پر می‌کند (Render بدون تغییر می‌ماند)
(function(){
  try{
    const fs = require("fs"), path = require("path");
    const p = path.join(__dirname, ".env");
    if(!fs.existsSync(p)) return;
    for(const line of fs.readFileSync(p, "utf8").split("\n")){
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if(!m) continue;
      if(process.env[m[1]] === undefined) process.env[m[1]] = m[2];
    }
  }catch(e){}
})();

const makeWASocket = require("@whiskeysockets/baileys").default;
const {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestWaWebVersion,
  downloadMediaMessage,
  Browsers
} = require("@whiskeysockets/baileys");
const { Boom } = require("@hapi/boom");
const pino = require("pino");
const QRCode = require("qrcode");
const express = require("express");
const http = require("http");
const WebSocket = require("ws");
const path = require("path");
const fs = require("fs");
const os = require("os");
const crypto = require("crypto");
/* v33.5: ساخت PDF راپورت روزانه */
let PDFDocument = null, ArabicShaper = null;
try{ PDFDocument = require("pdfkit"); }catch(e){ console.error("⚠️ pdfkit نصب نیست — راپورت PDF کار نمی‌کند"); }
try{ ArabicShaper = (require("arabic-persian-reshaper") || {}).ArabicShaper; }catch(e){ console.error("⚠️ reshaper نصب نیست"); }
const zlib = require("zlib");
const { execFile } = require("child_process");
const { promisify } = require("util");
const execFileAsync = promisify(execFile);

/* ==================================================
   AI GATEWAY — دروازه هوش مصنوعی متمرکز (مشترک بین همه کاربران)
   ================================================== */

/* ==================================================
   AI DIRECT — اتصال مستقیم به Groq (بدون گیت‌وی) v12
   چند کلید Groq که خود ربات می‌چرخاند؛ 429 → استراحت کلید و رفتن به بعدی
   ================================================== */

const GROQ_API_URL = "https://api.groq.com/openai/v1";

/* v21: هیچ کلیدی داخل کد نیست — تنها منبع کلید، متغیر محیطی GROQ_KEYS است
   (در پنل Render → Environment ست می‌شود) */
const GROQ_KEYS = (process.env.GROQ_KEYS || "")
  .split(",").map(k => k.trim()).filter(Boolean);

/* کلیدهای اضافه — اختیاری و فقط از محیط */
(function(){
  const extra = (process.env.GROQ_EXTRA_KEYS || "").split(",").map(k => k.trim()).filter(Boolean)
    .concat((process.env.GROQ_NEW_KEYS || "").split(",").map(k => k.trim()).filter(Boolean));
  for(const k of extra){ if(!GROQ_KEYS.includes(k)) GROQ_KEYS.push(k); }
})();

/* v36: کلیدهای Gemini — سرویس اصلی خواندن فیش (OpenRouter کامل حذف شد).
   GEMINI_KEYS می‌تواند چند کلید با کاما باشد؛ GEMINI_API_KEY هم پذیرفته می‌شود. */
const GEMINI_KEYS = (process.env.GEMINI_KEYS || process.env.GEMINI_API_KEY || "")
  .split(",").map(k => k.trim()).filter(Boolean);
/* مسیر سازگار با OpenAI خود گوگل — همان قالب chat/completions با تصویر */
const GEMINI_API_URL = process.env.GEMINI_API_URL || "https://generativelanguage.googleapis.com/v1beta/openai";
const GEMINI_VISION_MODEL = process.env.GEMINI_VISION_MODEL || "gemini-3.5-flash-lite";

/* v36: حالت سرویس — gemini (پیش‌فرض): اول Gemini، بعد Groq | groq: اول Groq | alternate: یک‌درمیان */
const AI_PROVIDER_MODE = String(process.env.AI_PROVIDER_MODE || "gemini").toLowerCase();
const AI_MAX_TOKENS = Math.max(64, Math.min(4000, parseInt(process.env.AI_MAX_TOKENS || "1200", 10) || 1200));
const GEMINI_MAX_TOKENS = Math.max(64, Math.min(8000, parseInt(process.env.GEMINI_MAX_TOKENS || "1200", 10) || 1200));

if(!GROQ_KEYS.length && !GEMINI_KEYS.length){
  console.error("❌ نه GEMINI_KEYS و نه GROQ_KEYS تنظیم شده — هیچ کلیدی نیست؛ فیش‌ها خوانده نمی‌شوند.");
}
if(GEMINI_KEYS.length){
  console.log("♊️ Gemini فعال — " + GEMINI_KEYS.length + " کلید | مدل: " + GEMINI_VISION_MODEL + " | حالت: " + AI_PROVIDER_MODE);
}

/* v23: استخر درهم — کلیدهای دو سرویس یک‌درمیان، تا هیچ سرویسی تک‌قطبی نشود */
const KEYPOOL = (function(){
  const out = [];
  const max = Math.max(GROQ_KEYS.length, GEMINI_KEYS.length);
  for(let i = 0; i < max; i++){
    if(i < GEMINI_KEYS.length) out.push({ provider: "gemini", key: GEMINI_KEYS[i] });
    if(i < GROQ_KEYS.length) out.push({ provider: "groq", key: GROQ_KEYS[i] });
  }
  return out;
})();

/* v33.7: زنجیره‌ی مدل‌های Groq — اولی پیش‌فرض، اگر جواب نداد مدل بعدی امتحان می‌شود */
let GROQ_MODEL_CHAIN = [];
let GROQ_MODEL_IDX = 0;
function nextGroqModel(reason){
  if(GROQ_MODEL_CHAIN.length < 2) return;
  GROQ_MODEL_IDX = (GROQ_MODEL_IDX + 1) % GROQ_MODEL_CHAIN.length;
  console.warn("🔁 مدل Groq بعدی: " + GROQ_MODEL_CHAIN[GROQ_MODEL_IDX] + " (" + String(reason || "").slice(0, 80) + ")");
}
function resetGroqModel(){
  GROQ_MODEL_IDX = 0;
}

/* v36: زنجیره‌ی مدل‌های Gemini — اگر مدل پیش‌فرض در دسترس نبود، مدل بعدی امتحان می‌شود */
const GEMINI_MODEL_CHAIN = String(process.env.GEMINI_MODELS || (GEMINI_VISION_MODEL + ",gemini-3.5-flash,gemini-flash-lite-latest"))
  .split(",").map(x => x.trim()).filter(Boolean);
let GEMINI_MODEL_IDX = 0;
function nextGeminiModel(reason){
  if(GEMINI_MODEL_CHAIN.length < 2) return;
  GEMINI_MODEL_IDX = (GEMINI_MODEL_IDX + 1) % GEMINI_MODEL_CHAIN.length;
  console.warn("🔁 مدل Gemini بعدی: " + GEMINI_MODEL_CHAIN[GEMINI_MODEL_IDX] + " (" + String(reason || "").slice(0, 80) + ")");
}

const PROVIDERS = {
  groq: { url: GROQ_API_URL, model: () => GROQ_MODEL_CHAIN[GROQ_MODEL_IDX] || VISION_MODEL, headers: () => ({}) },
  gemini: {
    url: GEMINI_API_URL,
    model: () => GEMINI_MODEL_CHAIN[GEMINI_MODEL_IDX] || GEMINI_VISION_MODEL,
    headers: () => ({})
  }
};

const keyManager = {
  exhausted: new Array(KEYPOOL.length).fill(0),
  cursor: { at: 0 }, /* v23: نشانگر واحد چرخش */
  cache: { totalKeys: KEYPOOL.length, active: KEYPOOL.length, cooling: 0, groq: GROQ_KEYS.length, gemini: GEMINI_KEYS.length },
  rpmPerKey: 30,

  init(){
    console.log("🤖 حالت مستقیم — " + GEMINI_KEYS.length + " کلید Gemini + " + GROQ_KEYS.length + " کلید Groq = " + KEYPOOL.length + " کلید");
    this.refreshStatus();
    setInterval(() => this.refreshStatus(), 30 * 1000);
  },

  async refreshStatus(){
    const now = Date.now();
    let active = 0, cooling = 0;
    for(const t of this.exhausted){ if(t > now) cooling++; else active++; }
    this.cache = { totalKeys: KEYPOOL.length, active, cooling, groq: GROQ_KEYS.length, gemini: GEMINI_KEYS.length };
  },

  /* v23: چرخش یک‌درمیان روی همه کلیدهای هر دو سرویس */
  getNext(){
    const now = Date.now();
    for(let i = 0; i < KEYPOOL.length; i++){
      const idx = (this.cursor.at + i) % KEYPOOL.length;
      if(this.exhausted[idx] <= now){
        this.cursor.at = (idx + 1) % KEYPOOL.length;
        return { key: KEYPOOL[idx].key, index: idx, provider: KEYPOOL[idx].provider };
      }
    }
    /* همه در استراحت → علامت بده تا حلقه منتظر بماند، نه اینکه خطا بدهد */
    let best = 0;
    for(let i = 1; i < KEYPOOL.length; i++) if(this.exhausted[i] < this.exhausted[best]) best = i;
    return { key: KEYPOOL[best].key, index: best, provider: KEYPOOL[best].provider, allCooling: true,
      waitMs: Math.max(0, this.exhausted[best] - now) };
  },

  /* v33.8: انتخاب کلید از یک سرویس مشخص — برای چرخش اجباری به‌ترتیب بین دو سرویس */
  getNextFor(provider){
    const now = Date.now();
    const start = this.cursor.at;
    for(let i = 0; i < KEYPOOL.length; i++){
      const idx = (start + i) % KEYPOOL.length;
      if(KEYPOOL[idx].provider === provider && this.exhausted[idx] <= now){
        this.cursor.at = (idx + 1) % KEYPOOL.length;
        return { key: KEYPOOL[idx].key, index: idx, provider };
      }
    }
    return null;
  },

  /* برچسب خوانا برای آمار: Gemini #1 / Groq #1 */
  labelFor(index){
    const p = KEYPOOL[index] && KEYPOOL[index].provider;
    if(!p) return "Key #" + (index + 1);
    let n = 0;
    for(let i = 0; i <= index; i++) if(KEYPOOL[i].provider === p) n++;
    return (p === "gemini" ? "Gemini #" : "Groq #") + n;
  },

  /* فقط کلید Groq — برای detectModels (لیست مدل‌های Groq) */
  getNextGroq(){
    const now = Date.now();
    for(let i = 0; i < KEYPOOL.length; i++){
      const idx = i;
      if(KEYPOOL[idx].provider === "groq" && this.exhausted[idx] <= now){
        return { key: KEYPOOL[idx].key, index: idx };
      }
    }
    const g = KEYPOOL.find(k => k.provider === "groq");
    return g ? { key: g.key, index: KEYPOOL.indexOf(g) } : null;
  },

  markExhausted(index, waitMs){
    this.exhausted[index] = Date.now() + waitMs;
    console.log("⏳ کلید " + this.labelFor(index) + " → استراحت " + (waitMs / 1000).toFixed(1) + " ثانیه");
  },

  markHealthy(index){
    this.exhausted[index] = 0;
  },

  power(){
    const c = this.cache;
    return {
      totalKeys: c.totalKeys,
      active: c.active,
      cooling: c.cooling,
      rpmPerKey: this.rpmPerKey,
      totalPower: c.active * this.rpmPerKey,
      gateway: "direct-groq",
    };
  },

  status(){ return this.power(); }
};

/* ==================================================
   CONFIG
   ================================================== */

const PORT = process.env.PORT || 3000;
const DATA_ROOT = path.join(__dirname, "data");
const USERS_DIR = path.join(DATA_ROOT, "users");

let TEXT_MODEL = null;
let VISION_MODEL = null;

const TEXT_PRIORITY = [
  "qwen/qwen3.8-27b",
  "openai/gpt-oss-120b",
  "openai/gpt-oss-20b"
];

const VISION_PRIORITY = [
  "qwen/qwen3.8-27b",
  "openai/gpt-oss-120b"
];

const MAX_IMAGE_SIZE = 4 * 1024 * 1024;
const MAX_PDF_SIZE = 10 * 1024 * 1024;
/* v10.0.0: موقتاً بالا — بعداً با پلن‌ها محدود می‌شود */
const MAX_CONCURRENT_BOTS = 20;

/* ==================================================
   v13.6: HEALTH — آمار سلامت پردازش فیش‌ها برای پنل مدیریت
   ثبت: هر فیش با کدام کلید/ارائه‌دهنده خوانده شد، چند
   میلی‌ثانیه طول کشید، تکراری/سالم/خطا چه بود
   ================================================== */

const HEALTH_FILE = path.join(DATA_ROOT, "receipt-health.json");
const receiptHealth = {
  data: { totals: { saved: 0, duplicate: 0, not_receipt: 0, error: 0, reads: 0, readErrors: 0 }, keys: {}, banks: {}, days: {}, events: [] },
  MAX_EVENTS: 300,
  load(){
    try{
      const j = JSON.parse(fs.readFileSync(HEALTH_FILE, "utf8"));
      if(j && j.totals) this.data = j;
    }catch(e){}
    console.log("📈 سلامت فیش‌ها: " + this.data.events.length + " رویداد ثبت‌شده");
  },
  save(){ try{ fs.writeFileSync(HEALTH_FILE, JSON.stringify(this.data)); }catch(e){} },
  kName(provider, index){
    try{ if(keyManager && keyManager.labelFor) return keyManager.labelFor(index); }catch(e){}
    return (provider === "gemini" ? "Gemini #" : "Groq #") + (index + 1);
  },
  /* هر خواندن vision — موفق یا خطا */
  noteRead(provider, index, ms, ok){
    const k = this.kName(provider, index);
    const T = this.data.totals;
    if(ok) T.reads++; else T.readErrors++;
    if(!this.data.keys[k]) this.data.keys[k] = { reads: 0, errors: 0, ms: 0, msMax: 0 };
    const K = this.data.keys[k];
    if(ok){ K.reads++; K.ms += ms; if(ms > K.msMax) K.msMax = ms; } else K.errors++;
    this.save();
  },
  /* یک رویداد به ازای هر فیش دریافتی */
  record(ev){
    ev.ts = ev.ts || Date.now();
    this.data.events.push(ev);
    if(this.data.events.length > this.MAX_EVENTS)
      this.data.events.splice(0, this.data.events.length - this.MAX_EVENTS);
    const T = this.data.totals;
    if(ev.status && T[ev.status] !== undefined) T[ev.status]++;
    if(ev.bank) this.data.banks[ev.bank] = (this.data.banks[ev.bank] || 0) + 1;
    const day = new Date(ev.ts).toISOString().slice(0, 10);
    if(!this.data.days[day]) this.data.days[day] = {};
    const st = ev.status || "?";
    this.data.days[day][st] = (this.data.days[day][st] || 0) + 1;
    this.save();
  },
  api(){
    const keys = {};
    for(const [name, K] of Object.entries(this.data.keys))
      keys[name] = Object.assign({}, K, { avg: K.reads ? Math.round(K.ms / K.reads) : 0 });
    return {
      totals: this.data.totals,
      keys, banks: this.data.banks, days: this.data.days,
      events: this.data.events.slice(-150).reverse(),
      keypool: { groq: keyManager.cache.groq || 0, gemini: keyManager.cache.gemini || 0 }
    };
  }
};

const QUEUE_DELAY_MS = 500;
/* v22: ثبت دستی فیش از پنل — سقف هم‌زمانی سراسری تا رم مثل مسیر واتساپ نترکد */
let manualActive = 0;
const MANUAL_MAX_CONCURRENT = 2;
const MANUAL_RAW_MAX = 6 * 1024 * 1024;
const IMAGE_MAX_DIMENSION = 1400;

const COMPARE_FIELDS = [
  { key: "trackingNo",   weight: 5, label: "شماره پیگیری" },
  { key: "receiptNo",    weight: 5, label: "شماره قواره فیش" },
  { key: "amount",       weight: 4, label: "مبلغ" },
  { key: "senderIban",   weight: 4, label: "IBAN فرستنده" },
  { key: "receiverIban", weight: 4, label: "IBAN گیرنده" },
  { key: "date",         weight: 3, label: "تاریخ" },
  { key: "time",         weight: 3, label: "ساعت" },
  { key: "bank",          weight: 2, label: "بانک" },
  { key: "referenceCode", weight: 2, label: "کد مرجع" },
  { key: "senderName",   weight: 1, label: "نام فرستنده" },
  { key: "receiverName", weight: 1, label: "نام گیرنده" },
  { key: "description",  weight: 1, label: "توضیحات" }
];

const MSG_DUPLICATE = "❌ این فیش قبلاً ارسال شده است.";
const MSG_NOT_RECEIPT = "⚠️ فقط فیش بانکی پذیرفته می‌شود.";
const MSG_ERROR = "❌ خطا در پردازش فیش. لطفاً دوباره امتحان کنید.";
const MSG_PDF_ERROR = "❌ خطا در پردازش PDF. لطفاً عکس واضح فیش را بفرستید.";

/* v29.1: کنترل تلاش دوباره‌ی واتساپ — پله‌ای، نه ثابت ۵ ثانیه
   ۴۰۵/۴۰۳/۵۰۰ یعنی واتساپ نشست را رد کرده؛ چند شکست پشت‌سرهم = نشست مرده */
const WA_BACKOFF = [5000, 15000, 45000, 120000, 300000, 600000];
const WA_DEAD_AFTER = 4;
const WA_DEAD_CODES = [405, 403, 500];
/* v28.9: انتظار پله‌ای پس از رد شدن «لینک دستگاه جدید» (405/403/500 بدون creds) */
const WA_PAIR_STEPS = [20000, 60000, 180000, 300000, 600000];

/* v28.13: کفِ نسخه‌ی واتساپ وب.
   ریشه‌ی «405 Connection Failure» و نیامدن QR این بود: روی بعضی سرورها
   fetchLatestWaWebVersion نسخه‌ی قدیمی و کش‌شده برمی‌گرداند (۲.۳۰۰۰.۱۰۴۳۸۵۷۷۶۰)
   و واتساپ لینک دستگاه جدید را با ۴۰۵ رد می‌کند. نسخه‌ی جدیدتر پذیرفته می‌شود. */
const WA_VERSION_FLOOR = [2, 3000, 1058888057];
function waVersionCmp(a, b){
  for(let i = 0; i < 3; i++){
    const x = Number((a && a[i]) || 0), y = Number((b && b[i]) || 0);
    if(x !== y) return x < y ? -1 : 1;
  }
  return 0;
}
function waVersionFromEnv(){
  const raw = String(process.env.WA_VERSION || "").trim();
  if(!raw) return null;
  const parts = raw.split(".").map(n => parseInt(n, 10));
  if(parts.length !== 3 || parts.some(n => !Number.isFinite(n))) return null;
  return parts;
}
/* v32.1: آخرین نسخه‌ی سالمِ واتساپ وب روی دیسک می‌ماند.
   اگر یک بار fetchLatestWaWebVersion شکست بخورد، نسخه نباید به کفِ قدیمی سقوط کند؛
   همان نسخه‌ی قدیمی است که لینک دستگاه را با 401/405 رد می‌کند. */
const WA_VERSION_FILE = path.join(DATA_ROOT, "wa-version.json");
function waVersionCached(){
  try{
    const j = JSON.parse(fs.readFileSync(WA_VERSION_FILE, "utf8"));
    const v = j && j.version;
    if(Array.isArray(v) && v.length === 3 && v.every(n => Number.isFinite(Number(n)))) return v.map(Number);
  }catch(e){}
  return null;
}
function waVersionRemember(v){
  try{
    if(!Array.isArray(v) || v.length !== 3) return;
    fs.mkdirSync(DATA_ROOT, { recursive: true });
    fs.writeFileSync(WA_VERSION_FILE, JSON.stringify({ version: v.map(Number), at: Date.now() }));
  }catch(e){}
}
/* v28.13: نرمال‌سازی شماره — +، فاصله، خط تیره، ۰۰ و صفر اول (شماره محلی) */
function normPhone(raw){
  /* ارقام فارسی/عربی هم پذیرفته می‌شود (کیبورد فارسی) */
  let p = String(raw || "")
    .replace(/[\u06F0-\u06F9]/g, d => String(d.charCodeAt(0) - 0x06F0))
    .replace(/[\u0660-\u0669]/g, d => String(d.charCodeAt(0) - 0x0660))
    .replace(/[^0-9]/g, "");
  if(p.startsWith("00")) p = p.slice(2);
  if(p.startsWith("0")){
    const cc = String(process.env.DEFAULT_COUNTRY_CODE || "93").replace(/[^0-9]/g, "") || "93";
    p = cc + p.replace(/^0+/, "");
  }
  return p;
}

const REACTION_PROCESSING = "🔍";
const REACTION_DUPLICATE = "❌";
const REACTION_NEW = "🆕";
const REACTION_ERROR = "⏱️"; /* v21.1: خطا → ساعت شنی */
const MSG_ERROR_OWNER = "❌ خطا در پردازش فیش. لطفا بررسی کنید"; /* v21.1: فقط به خودِ شماره */

/* v21.5: شناسه‌های «چت با خود» — بدون پسوند دستگاه (وگرنه گوشی رمزگشایی نمی‌کند) */
function selfJidCandidates(u){
  const su = (u && u.sock && u.sock.user) || {};
  const bare = (j) => j ? String(j).split(":")[0].split("@")[0] : null;
  const pnUser = bare(su.id) || (u && u.botNumber ? String(u.botNumber) : null);
  const lidUser = bare(su.lid);
  const out = [];
  const push = (j) => { if(j && !out.includes(j)) out.push(j); };
  push(pnUser ? pnUser + "@s.whatsapp.net" : null);   /* اول PN خالص */
  push(lidUser ? lidUser + "@lid" : null);            /* بعد LID خالص */
  push(su.id || null);                                /* آخر: با پسوند دستگاه */
  push(su.lid || null);
  return out;
}

/* واسطه تایید فیش */
const CONFIRM_SCAN = "🔍";
const CONFIRM_WAIT = "⏫";

/* ==================================================
   UTILS
   ================================================== */

function sleep(ms){ return new Promise(r => setTimeout(r, ms)); }

function formatDate(timestamp){
  const d = new Date(timestamp);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");

  let hours = d.getHours();
  const minutes = String(d.getMinutes()).padStart(2, "0");
  const ampm = hours >= 12 ? "PM" : "AM";

  hours = hours % 12;
  hours = hours ? hours : 12;
  hours = String(hours).padStart(2, "0");

  return year + "/" + month + "/" + day + " " + hours + ":" + minutes + " " + ampm;
}

function toEnglishDigits(str){
  const fa = "۰۱۲۳۴۵۶۷۸۹";
  const ar = "٠١٢٣٤٥٦٧٨٩";
  return String(str || "")
    .replace(/[۰-۹]/g, d => String(fa.indexOf(d)))
    .replace(/[٠-٩]/g, d => String(ar.indexOf(d)));
}

function normalizeLetters(str){
  return String(str || "")
    .replace(/İ/g, "i").replace(/I/g, "i").replace(/ı/g, "i")
    .replace(/Ş/g, "s").replace(/ş/g, "s")
    .replace(/Ğ/g, "g").replace(/ğ/g, "g")
    .replace(/Ç/g, "c").replace(/ç/g, "c")
    .replace(/Ö/g, "o").replace(/ö/g, "o")
    .replace(/Ü/g, "u").replace(/ü/g, "u")
    .replace(/[يﻯﻰ]/g, "ی")
    .replace(/[ك]/g, "ک")
    .replace(/[ة]/g, "ه")
    .replace(/[أإآ]/g, "ا")
    .replace(/[ؤ]/g, "و")
    .replace(/[\u064B-\u065F\u0670]/g, "");
}

function normalizeText(str){
  return normalizeLetters(toEnglishDigits(String(str || "")))
    .toLowerCase().trim().replace(/\s+/g, " ")
    .replace(/[^\w\u0600-\u06FF\/\-\.\d]/g, "");
}

function normalizeIban(str){
  let s = toEnglishDigits(String(str || "")).toUpperCase().replace(/[^A-Z0-9]/g, "");
  if(s.length > 4){
    const cc = s.slice(0, 2);
    const rest = s.slice(2).replace(/O/g, "0").replace(/[IJL|]/g, "1").replace(/S/g, "5")
      .replace(/Z/g, "2").replace(/B/g, "8").replace(/E/g, "8").replace(/G/g, "6")
      .replace(/Q/g, "0").replace(/D/g, "0");
    s = cc + rest;
  }
  return s;
}

function normalizeCodeId(str){
  let s = toEnglishDigits(String(str || "")).toLowerCase().replace(/[^a-z0-9]/g, "");
  return s.replace(/o/g, "0").replace(/[il|]/g, "1").replace(/s/g, "5")
          .replace(/z/g, "2").replace(/g/g, "6").replace(/q/g, "9").replace(/b/g, "8");
}


function trFold(s){
  return toEnglishDigits(String(s || "")).toLowerCase()
    .replace(/[ıİ]/g, "i").replace(/ş/g, "s").replace(/ğ/g, "g")
    .replace(/ü/g, "u").replace(/ö/g, "o").replace(/ç/g, "c");
}

function parseAmountSmart(raw){
  let s = toEnglishDigits(String(raw || "")).replace(/[^\d.,]/g, "").trim();
  if(!s) return "";
  const lastDot = s.lastIndexOf("."), lastComma = s.lastIndexOf(",");
  let intPart, decPart = "";
  if(lastDot >= 0 && lastComma >= 0){
    if(lastComma > lastDot){          /* 80.000,00 → نقطه هزارگان، ویرگول اعشار */
      intPart = s.slice(0, lastComma).replace(/\./g, "");
      decPart = s.slice(lastComma + 1);
    }else{                            /* 5,000.00 → ویرگول هزارگان، نقطه اعشار */
      intPart = s.slice(0, lastDot).replace(/,/g, "");
      decPart = s.slice(lastDot + 1);
    }
  }else if(lastDot >= 0){
    const tail = s.slice(lastDot + 1);
    if(tail.length === 3){            /* 80.000 → هزارگان ترکی */
      intPart = s.replace(/\./g, "");
    }else{                            /* 4991.00 → اعشار */
      intPart = s.slice(0, lastDot);
      decPart = tail;
    }
  }else if(lastComma >= 0){
    const tail = s.slice(lastComma + 1);
    if(tail.length === 1 || tail.length === 2){   /* 4991,5 یا 4991,00 → اعشار */
      intPart = s.slice(0, lastComma).replace(/\./g, "");
      decPart = tail;
    }else{                            /* 5,000 یا 80,000 → هزارگان */
      intPart = s.replace(/,/g, "");
    }
  }else{
    intPart = s;
  }
  intPart = String(intPart || "").replace(/^[0]+(?=\d)/, "");
  if(!intPart) intPart = "0";
  if(decPart) decPart = (decPart + "00").slice(0, 2);
  if(decPart && decPart !== "00") return intPart + "." + decPart;
  return intPart;
}

/* v11: فرمت ترکی (80.000,00) و انگلیسی (5,000.00) هر دو درست تجزیه می‌شوند —
   باگ قدیمی که «80.000,00» را به «80.00000» تبدیل می‌کرد رفع شد */
function normalizeAmount(str){
  return parseAmountSmart(str);
}


function normalizeDate(str){
  const s = toEnglishDigits(String(str || "")).trim();
  if(!s) return "";
  let m = s.match(/(\d{1,4})[\/\.\-\s](\d{1,2})[\/\.\-\s](\d{1,4})/);
  if(m){
    let [, a, b, c] = m;
    if(a.length <= 2 && c.length >= 2){
      const day = a.padStart(2, "0");
      const month = b.padStart(2, "0");
      let year = c;
      if(year.length === 2) year = "20" + year;
      return year + month + day;
    }
    if(a.length === 4){
      return a + b.padStart(2, "0") + c.padStart(2, "0");
    }
  }
  return s.replace(/[^\d]/g, "");
}

function normalizeName(str){
  let s = normalizeLetters(String(str || ""))
    .replace(/[^\w\u0600-\u06FF\s]/g, " ")
    .replace(/\s+/g, " ").trim().toLowerCase();

  const titles = ["mr","mrs","ms","dr","bey","hanim","hanım","bay","sayin","sayın","آقا","خانم","جناب","دکتر","prof","prof."];
  titles.forEach(t => {
    s = s.replace(new RegExp("(^|\\s)" + t + "(\\s|$)", "g"), " ");
  });

  s = s.replace(/\s+/g, " ").trim();
  const words = s.split(" ").filter(w => w.length >= 2);
  words.sort();
  return words.join(" ");
}

/* v28: تطبیق نام گیرنده — برای فیلتر «فیش‌های خاص» در گروه تأیید کننده
   نام‌ها با همان نرمال‌سازی فیلد receiverName مقایسه می‌شوند تا ترتیب کلمات و القاب مهم نباشد. */
function normalizeRecipientList(str){
  return String(str || "")
    .split(/[,،;\n]+/)
    .map(x => normalizeName(x))
    .filter(Boolean);
}
function matchRecipientName(receiver, wanted){
  const r = normalizeName(receiver);
  if(!r) return false;                 /* نام گیرنده خوانده نشد → تطبیق ممکن نیست */
  const list = normalizeRecipientList(wanted);
  if(!list.length) return true;        /* نامی وارد نشده → محدودیتی اعمال نمی‌شود */
  for(const w of list){
    if(!w) continue;
    if(r === w) return true;
    if(r.indexOf(w) >= 0 || w.indexOf(r) >= 0) return true;
    if(similarity(r, w) >= 0.85) return true;
  }
  return false;
}

function normalizeTime(str){
  let s = toEnglishDigits(String(str || "")).replace(/[^\d:]/g, "");
  const m = s.match(/^(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?/);
  if(!m) return s;
  const h = m[1].padStart(2, "0"), mi = m[2].padStart(2, "0");
  if(m[3]) return h + ":" + mi + ":" + m[3].padStart(2, "0");
  return h + ":" + mi;
}

function normalizeField(key, value){
  switch(key){
    case "trackingNo":    return normalizeText(value);
    case "receiptNo":     return normalizeText(value);
    case "referenceCode": return normalizeText(value);
    case "bank":          return normalizeText(value).toLowerCase();
    case "amount":        return normalizeAmount(value);
    case "currency":      return normalizeText(value).toUpperCase();
    case "date":          return normalizeDate(value);
    case "time":          return normalizeTime(value);
    case "senderName":    return normalizeName(value);
    case "receiverName":  return normalizeName(value);
    case "senderIban":    return normalizeIban(value);
    case "receiverIban":  return normalizeIban(value);
    case "description":   return normalizeText(value);
    default:              return normalizeText(value);
  }
}

function similarity(a, b){
  if(a === b) return 1;
  if(!a || !b) return 0;
  const len = Math.max(a.length, b.length);
  if(len === 0) return 1;
  return Math.max(0, 1 - levenshtein(a, b) / len);
}

function levenshtein(a, b){
  const m = a.length, n = b.length;
  if(m === 0) return n;
  if(n === 0) return m;
  let prev = new Array(n + 1);
  let curr = new Array(n + 1);
  for(let j = 0; j <= n; j++) prev[j] = j;
  for(let i = 1; i <= m; i++){
    curr[0] = i;
    for(let j = 1; j <= n; j++){
      const cost = a[i-1] === b[j-1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j-1] + 1, prev[j-1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n];
}

function compareReceipts(a, b){
  const details = [];
  let totalWeight = 0;
  let matchWeight = 0;

  for(const field of COMPARE_FIELDS){
    const va = normalizeField(field.key, a[field.key]);
    const vb = normalizeField(field.key, b[field.key]);

    if(!va && !vb){
      details.push({ key: field.key, label: field.label, status: "empty", match: true, a: "", b: "" });
      continue;
    }
    if(!va || !vb){
      totalWeight += field.weight * 0.5;
      details.push({ key: field.key, label: field.label, status: "one_empty", match: false,
        a: a[field.key] || "", b: b[field.key] || "" });
      continue;
    }

    totalWeight += field.weight;

    if(va === vb){
      matchWeight += field.weight;
      details.push({ key: field.key, label: field.label, status: "exact", match: true,
        a: a[field.key], b: b[field.key] });
    }else{
      const sim = similarity(va, vb);
      if(sim >= 0.95){
        matchWeight += field.weight * sim;
        details.push({ key: field.key, label: field.label, status: "near", match: true,
          similarity: sim, a: a[field.key], b: b[field.key] });
      }else if(sim >= 0.75){
        matchWeight += field.weight * sim * 0.7;
        details.push({ key: field.key, label: field.label, status: "partial", match: true,
          similarity: sim, a: a[field.key], b: b[field.key] });
      }else{
        details.push({ key: field.key, label: field.label, status: "mismatch", match: false,
          similarity: sim, a: a[field.key], b: b[field.key] });
      }
    }
  }

  return { score: totalWeight > 0 ? matchWeight / totalWeight : 0, details };
}

/* ==================================================
   FIND DUPLICATE — حالت سخت‌گیرانه (Strict) v2 — روی لیست داده‌شده
   ================================================== */

function timeExactMatch(a, b){
  if(!a || !b) return true;
  const ma = a.split(":").slice(0, 2).join(":");
  const mb = b.split(":").slice(0, 2).join(":");
  return ma === mb;
}

const NUMERIC_FIELDS = [
  { key: "trackingNo",    label: "شماره پیگیری",    norm: v => normalizeText(v) },
  { key: "receiptNo",     label: "شماره قواره فیش", norm: v => normalizeText(v) },
  { key: "referenceCode", label: "کد مرجع",         norm: v => normalizeText(v) },
  { key: "amount",        label: "مبلغ",            norm: v => normalizeAmount(v) },
  { key: "senderIban",    label: "IBAN فرستنده",    norm: v => normalizeIban(v) },
  { key: "receiverIban",  label: "IBAN گیرنده",     norm: v => normalizeIban(v) },
  { key: "date",          label: "تاریخ",          norm: v => normalizeDate(v) },
];

function extractIbans(text){
  const out = [];
  const t = String(text || "").replace(/\s+/g, " ");
  const re = /TR[0-9A-Za-z]{1,2}(?: ?[0-9]{4}){4,6} ?[0-9]{2,4}|TR[0-9A-Za-z]{1,2}[0-9A-Za-z ]{16,40}/g;
  const seen = new Set();
  let m;
  while((m = re.exec(t))){
    const ib = normalizeIban(m[0]);
    const digits = (ib.slice(2).match(/\d/g) || []).length;
    if(ib.length === 26 && digits >= 20 && !seen.has(ib)){ seen.add(ib); out.push(ib); }
  }
  return out;
}


function buildFingerprint(info, bankKey){
  const a = normalizeAmount(info.amount);
  const d = normalizeDate(info.date);
  const t = normalizeTime(info.time);
  /* v12.2.5: اثر انگشت مبتنی بر ساعت فقط با ثانیه معتبر است —
     بدون ثانیه، دو فیش مختلف در یک دقیقه (مبلغ و گیرنده یکسان)
     اثر انگشت یکسان می‌گرفتند و به اشتباه «تکراری» اعلام می‌شدند */
  const tSec = t && t.split(":").length === 3 ? t : "";
  if(!a || !d) return "";
  if(bankKey === "enpara"){
    const s = normalizeCodeId(info.trackingNo);
    if(s) return "EP|" + s;
  }
  if(bankKey === "akbank" || bankKey === "ziraat"){
    const r = normalizeIban(info.receiverIban);
    if(tSec) return (bankKey === "akbank" ? "AK|" : "ZB|") + d + "|" + tSec + "|" + a + (r ? "|" + r : "");
    return ""; /* ثانیه خوانده نشد → بدون اثر انگشت */
  }
  const r = normalizeIban(info.receiverIban);
  if(tSec) return "GN|" + d + "|" + tSec + "|" + a + (r ? "|" + r : "");
  return ""; /* ثانیه خوانده نشد → بدون اثر انگشت */
}

/* ── گارد آگاه به خطای OCR ── */
function checkGuardDiffers(a, b){
  const aa = normalizeAmount(a.amount), bb = normalizeAmount(b.amount);
  if(aa && bb){
    const na = parseFloat(aa), nb = parseFloat(bb);
    if(isNaN(na) || isNaN(nb)){ if(aa !== bb) return { differs: true, label: "مبلغ" }; }
    else if(Math.abs(na - nb) > 0.011) return { differs: true, label: "مبلغ" };
  }
  const da = normalizeDate(a.date), db = normalizeDate(b.date);
  if(da && db && da !== db) return { differs: true, label: "تاریخ" };
  for(const k of ["senderIban", "receiverIban"]){
    const ia = normalizeIban(a[k]), ib = normalizeIban(b[k]);
    if(ia && ib && ia !== ib && similarity(ia, ib) < 0.95)
      return { differs: true, label: k === "senderIban" ? "IBAN فرستنده" : "IBAN گیرنده" };
  }
  for(const k of ["trackingNo", "receiptNo", "referenceCode"]){
    const ca = normalizeCodeId(a[k]), cb = normalizeCodeId(b[k]);
    if(ca && cb && ca !== cb && similarity(ca, cb) < 0.85)
      return { differs: true, label: "کد یکتا" };
  }
  const ta = normalizeTime(a.time), tb = normalizeTime(b.time);
  if(ta && tb && !timeExactMatch(ta, tb)) return { differs: true, label: "ساعت" };
  return { differs: false, label: "" };
}

/* ==================================================
   FILE HASH v18 — تشخیص فیش تکراری با هش SHA-256 فایل خام
   هش روی بایت خام گرفته می‌شود (قبل از sharp/pdfium) و
   قبل از مدل بررسی می‌شود؛ صفر توکن، قطعی.
   ================================================== */
function sha256FileHash(buf){
  try{
    if(!buf || !buf.length) return "";
    return crypto.createHash("sha256").update(buf).digest("hex");
  }catch(e){ console.warn("sha256FileHash:", e.message); return ""; }
}

/* ==================================================
   FIND DUPLICATE v11 — اثر انگشت بانکی + گارد OCR-aware + کد یکتا نرمال‌شده
   ================================================== */

function findDuplicateByVision(list, newInfo){
  if(!list || !list.length) return null;
  const nFp = newInfo.fingerprint || buildFingerprint(newInfo, newInfo.bankKey || "");

  for(const existing of list){
    const rd = existing.data || {};

    /* لایه صفر: اثر انگشت بانکی */
    const eFp = rd.fingerprint || buildFingerprint(rd, rd.bankKey || "");
    if(nFp && eFp && nFp === eFp){
      return { score: 1.0, layer: "fingerprint", record: existing,
        details: [{ key: "fingerprint", label: "اثر انگشت بانکی", status: "exact", match: true, a: eFp, b: nFp }] };
    }

    /* گارد */
    const guard = checkGuardDiffers(newInfo, rd);
    if(guard.differs) continue;

    /* لایه کد یکتا (با نرمال‌سازی خطای OCR) */
    const idChecks = [
      { key: "trackingNo",    label: "شماره پیگیری",    min: 5 },
      { key: "receiptNo",     label: "شماره قواره فیش", min: 5 },
      { key: "referenceCode", label: "کد مرجع",         min: 5 },
    ];
    for(const c of idChecks){
      const nv = normalizeCodeId(newInfo[c.key]);
      const ov = normalizeCodeId(rd[c.key]);
      if(nv && nv.length >= c.min && nv === ov){
        return { score: 1.0, layer: c.key, record: existing,
          details: [{ key: c.key, label: c.label, status: "exact", match: true, a: rd[c.key], b: newInfo[c.key] }] };
      }
    }

    /* لایه ترکیب کامل */
    const nS = normalizeIban(newInfo.senderIban), oS = normalizeIban(rd.senderIban);
    const nA = normalizeAmount(newInfo.amount),  oA = normalizeAmount(rd.amount);
    const nR = normalizeIban(newInfo.receiverIban), oR = normalizeIban(rd.receiverIban);
    const nD = normalizeDate(newInfo.date), oD = normalizeDate(rd.date);
    const amountEq = (x, y) => {
      const px = parseFloat(x), py = parseFloat(y);
      if(isNaN(px) || isNaN(py)) return x === y;
      return Math.abs(px - py) <= 0.011;
    };
    if(nS && oS && nA && oA && nR && oR && nD && oD &&
       nS === oS && amountEq(nA, oA) && nR === oR && nD === oD){
      return { score: 0.99, layer: "Strict-Full-Match", record: existing,
        details: [
          { key: "senderIban", label: "IBAN فرستنده", status: "exact", match: true, a: rd.senderIban, b: newInfo.senderIban },
          { key: "amount", label: "مبلغ", status: "exact", match: true, a: rd.amount, b: newInfo.amount },
          { key: "receiverIban", label: "IBAN گیرنده", status: "exact", match: true, a: rd.receiverIban, b: newInfo.receiverIban },
          { key: "date", label: "تاریخ", status: "exact", match: true, a: rd.date, b: newInfo.date }
        ] };
    }
  }
  return null;
}

/* ==================================================
   VERIFY DUPLICATE — راستی‌آزمایی دومرحله‌ای پیش از اعلام قطعی
   قانون: تکراری فقط وقتی اعلام می‌شود که دو خواندن مستقل همنظر باشند.
   ================================================== */

function readableCode(v){
  if(!v) return null;
  const n = normalizeCodeId(v);
  return n && n.length >= 5 ? n : null;
}

function verifyDuplicateDecision(info, info2, record, layer){
  const rd = (record && record.data) || {};
  if(!info2 || info2.isReceipt === false)
    return { confirmed: false, reason: "خواندن دوم ناموفق" };

  /* لایه اثر انگشت */
  if(layer === "fingerprint"){
    const f1 = info.fingerprint || buildFingerprint(info, info.bankKey || "");
    const f2 = info2.fingerprint || buildFingerprint(info2, info2.bankKey || "");
    const f0 = rd.fingerprint || buildFingerprint(rd, rd.bankKey || "");
    if(f1 && f1 === f2 && f1 === f0)
      return { confirmed: true, reason: "اثر انگشت بانکی در دو خواندن مستقل تأیید شد" };
    return { confirmed: false, reason: "اثر انگشت در خواندن دوم تأیید نشد" };
  }

  /* ثبات خوانش */
  if(normalizeAmount(info.amount) && normalizeAmount(info2.amount) &&
     normalizeAmount(info.amount) !== normalizeAmount(info2.amount))
    return { confirmed: false, reason: "مبلغ در دو خواندن متفاوت خوانده شد" };
  if(normalizeIban(info.senderIban) && normalizeIban(info2.senderIban) &&
     normalizeIban(info.senderIban) !== normalizeIban(info2.senderIban))
    return { confirmed: false, reason: "IBAN فرستنده در دو خواندن متفاوت خوانده شد" };

  const UNIQUE_KEYS = ["trackingNo", "receiptNo", "referenceCode"];
  if(UNIQUE_KEYS.includes(layer)){
    const v1 = normalizeCodeId(info[layer]);
    const v2 = normalizeCodeId(info2[layer]);
    const v0 = normalizeCodeId(rd[layer]);
    if(v1 && v2 && v1 === v2 && v1 === v0)
      return { confirmed: true, reason: "کد یکتا (" + layer + ") در دو خواندن مستقل تأیید شد" };
    return { confirmed: false, reason: "خواندن دوم کد یکتا را تأیید نکرد" };
  }

  if(layer === "Strict-Full-Match"){
    for(const k of UNIQUE_KEYS){
      if(readableCode(info[k]) || readableCode(info2[k]))
        return { confirmed: false, reason: "شماره یکتا در خوانش‌ها حاضر است — لایه ترکیب قابل اتکا نیست" };
    }
    const hasSeconds = t => t && t.split(":").length === 3;
    const t1 = normalizeTime(info.time);
    const t2 = normalizeTime(info2.time);
    const t0 = normalizeTime(rd.time);
    if(hasSeconds(t1) && hasSeconds(t2) && hasSeconds(t0) && t1 === t2 && t1 === t0)
      return { confirmed: true, reason: "ترکیب کامل + ساعت با ثانیه در دو خواندن تأیید شد" };
    return { confirmed: false, reason: "ساعت با ثانیه در هر سه خوانش تأیید نشد" };
  }

  return { confirmed: false, reason: "لایه ناشناخته" };
}


/* ==================================================
   MESSAGE HELPERS
   ================================================== */

/* v33: 🆗️ با یا بدون Variation Selector */
const TALLY_OK_EMOJIS = ["\u{1F197}"]; /* فقط 🆗 */
function isOkEmoji(text){
  const s = String(text || "").replace(/[\uFE0F\u200D]/g, "").trim();
  return TALLY_OK_EMOJIS.includes(s);
}
/* v33.9: 🆗 هر جایی داخل متن ریپلای — مثل «4500🆗» یا «۴٬۵۰۰ 🆗» */
function hasOkEmoji(text){
  const s = String(text || "").replace(/[\uFE0F\u200D]/g, "");
  return s.indexOf("\u{1F197}") >= 0;
}
/* v33: مبلغ فقط از متن ریپلای — «4000🆗️»، «۴٬۰۰۰»، «4,000» همه یکی */
function parseTallyAmount(text){
  const raw = toEnglishDigits(String(text || ""));
  if(!/\d/.test(raw)) return 0;
  const num = parseAmountSmart(raw);
  const n = parseFloat(num || "0");
  if(!isFinite(n) || n <= 0) return 0;
  return Math.round(n * 100) / 100;
}

/* ---------- v33.5: راپورت روزانه PDF (هر گروه یک فایل) ----------
   مرز روز = نیمه‌شب به وقت کابل (UTC+4:30). گزارش هر روز ۰۰:۰۵ همان شب
   برای «روز قبل» ساخته و به چت خودِ ربات (Message Yourself) فرستاده می‌شود. */
const TALLY_TZ_OFFSET_MIN = 270; /* Asia/Kabul */
const REPORT_FONT = require("path").join(__dirname, "assets", "Vazirmatn-Regular.ttf");
const RTL_CH = /[\u0590-\u05FF\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/;
const DIGIT_CH = /[0-9\u06F0-\u06F9\u0660-\u0669]/;
const NEUTRAL_CH = /[\s.,:;،؛\-–—_/\\()\[\]{}%+×]/;

function faDigits(s){ return String(s == null ? "" : s).replace(/[0-9]/g, d => "۰۱۲۳۴۵۶۷۸۹"[+d]); }
function faMoney(n){
  const v = Math.round((Number(n) || 0) * 100) / 100;
  const parts = String(v).split(".");
  let out = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  if(parts[1]) out += "." + parts[1];
  return faDigits(out);
}
/* متن فارسی را برای PDF آماده می‌کند: اتصال حروف + ترتیب راست‌به‌چپ */
function shapeFa(s){
  const src = String(s == null ? "" : s);
  if(!ArabicShaper) return src;
  const shaped = ArabicShaper.convertArabic(src);
  const runs = [];
  let cur = "", curRtl = null;
  for(const ch of shaped){
    if(NEUTRAL_CH.test(ch)){ cur += ch; continue; }
    const rtl = DIGIT_CH.test(ch) ? false : RTL_CH.test(ch);
    if(curRtl === null){ curRtl = rtl; cur += ch; continue; }
    if(rtl === curRtl) cur += ch;
    else { runs.push({ t: cur, rtl: curRtl }); cur = ch; curRtl = rtl; }
  }
  if(cur) runs.push({ t: cur, rtl: !!curRtl });
  let out = "";
  for(let i = runs.length - 1; i >= 0; i--){
    out += runs[i].rtl ? Array.from(runs[i].t).reverse().join("") : runs[i].t;
  }
  return out;
}
function tallyDayKey(ts){
  const d = new Date((Number(ts) || Date.now()) + TALLY_TZ_OFFSET_MIN * 60000);
  return d.toISOString().slice(0, 10);
}
function tallyNow(){ return tallyDayKey(Date.now()); }
function tallyPrevDay(day){ return tallyDayKey(Date.parse(day + "T00:00:00Z") - 86400000 + TALLY_TZ_OFFSET_MIN * 60000); }
function tallyDayLabel(day){
  const d = new Date(Date.parse(day + "T00:00:00Z"));
  if(isNaN(d.getTime())) return String(day || "");
  const p = n => String(n).padStart(2, "0");
  return faDigits(d.getUTCFullYear() + "/" + p(d.getUTCMonth() + 1) + "/" + p(d.getUTCDate()));
}
function tallyTimeLabel(ts){
  const d = new Date((Number(ts) || 0) + TALLY_TZ_OFFSET_MIN * 60000);
  const p = n => String(n).padStart(2, "0");
  return faDigits(p(d.getUTCHours()) + ":" + p(d.getUTCMinutes()));
}

/* PDF متنی را به PDF تصویری تبدیل می‌کند تا متن فارسی در همه‌ی نمایشگرها
   دقیقاً همان‌طور که ساخته شده دیده شود (بدون بازچینش متن توسط برنامه‌ی نمایش) */
async function rasterizePdf(vector, scale){
  const { PDFiumLibrary } = require("@hyzyla/pdfium");
  const sharp = require("sharp");
  const lib = await PDFiumLibrary.init();
  try{
    const src = await lib.loadDocument(new Uint8Array(vector));
    const pages = src.getPageCount();
    const out = new PDFDocument({ size: "A4", margin: 0 });
    const chunks = [];
    const done = new Promise((res, rej) => {
      out.on("data", c => chunks.push(c));
      out.on("end", () => res(Buffer.concat(chunks)));
      out.on("error", rej);
    });
    for(let i = 0; i < pages; i++){
      const pg = await src.getPage(i);
      const img = await pg.render({ scale: scale || 2 });
      const png = await sharp(Buffer.from(img.data), { raw: { width: img.width, height: img.height, channels: 4 } })
        .png({ compressionLevel: 9 }).toBuffer();
      if(i) out.addPage({ size: "A4", margin: 0 });
      out.image(png, 0, 0, { fit: [out.page.width, out.page.height], align: "center", valign: "center" });
    }
    out.end();
    const res = await done;
    try{ src.destroy(); }catch(e){}
    return res;
  }finally{
    try{ lib.destroy(); }catch(e){}
  }
}

/* ---------- v33.10: دفتر حساب یک گروه (انگلیسی/عددی، مثل نمونه) ---------- */
function pad2(n){ return String(n).padStart(2, "0"); }
function ledgerDate(ts){
  const d = new Date((Number(ts) || 0) + TALLY_TZ_OFFSET_MIN * 60000);
  return d.getUTCFullYear() + "-" + pad2(d.getUTCMonth() + 1) + "-" + pad2(d.getUTCDate());
}
function ledgerTime(ts){
  const d = new Date((Number(ts) || 0) + TALLY_TZ_OFFSET_MIN * 60000);
  let h = d.getUTCHours();
  const ap = h >= 12 ? "PM" : "AM";
  h = h % 12; if(h === 0) h = 12;
  return pad2(h) + ":" + pad2(d.getUTCMinutes()) + " " + ap;
}
function ledgerMoney(n){
  const v = Math.round((Number(n) || 0) * 100) / 100;
  const parts = String(v).split(".");
  let out = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  if(parts[1]) out += "." + parts[1];
  return out;
}
async function buildGroupLedgerPdf(opt){
  const o = opt || {};
  if(!PDFDocument) throw new Error("pdfkit نصب نیست");

  /* v35: همین قالب برای «چند گروه در یک فایل» هم کار می‌کند.
     یا rows/groupName یک گروه، یا sections = [{ groupName, rows, fromDay, toDay }] */
  const srcSections = (Array.isArray(o.sections) && o.sections.length)
    ? o.sections
    : [{ groupName: o.groupName, rows: o.rows, fromDay: o.fromDay, toDay: o.toDay }];
  const sections = srcSections.map(sec => {
    const rows = Array.isArray(sec && sec.rows) ? sec.rows.slice() : [];
    const total = rows.reduce((sum, row) => sum + (Number(row && row.amount) || 0), 0);
    return {
      groupName: String((sec && sec.groupName) || "GROUP"),
      rows,
      total,
      fromDay: (sec && sec.fromDay) || (rows[0] && rows[0].day) || "",
      toDay: (sec && sec.toDay) || (rows[rows.length - 1] && rows[rows.length - 1].day) || ""
    };
  });
  const multi = sections.length > 1;
  let grandCount = 0, grandTotal = 0, minDay = "", maxDay = "";
  for(const sec of sections){
    grandCount += sec.rows.length;
    grandTotal += sec.total;
    if(sec.fromDay && (!minDay || String(sec.fromDay) < minDay)) minDay = String(sec.fromDay);
    if(sec.toDay && (!maxDay || String(sec.toDay) > maxDay)) maxDay = String(sec.toDay);
  }

  const doc = new PDFDocument({
    size: "A4",
    margins: { top: 34, bottom: 42, left: 34, right: 34 },
    autoFirstPage: true,
    bufferPages: true
  });

  const chunks = [];
  const finished = new Promise((resolve, reject) => {
    doc.on("data", chunk => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });

  const PAGE_W = doc.page.width;
  const PAGE_H = doc.page.height;
  const LEFT = 34;
  const RIGHT = PAGE_W - 34;
  const TABLE_W = RIGHT - LEFT;

  const asciiOf = name => String(name || "").replace(/[^\x20-\x7E]+/g, " ").replace(/\s+/g, " ").trim();
  let reportTitle;
  if(multi){
    reportTitle = "OK AMOUNTS — ALL GROUPS (" + sections.length + ")";
  }else{
    const asciiName = asciiOf(sections[0].groupName);
    reportTitle = "OK AMOUNTS" + (asciiName ? " — " + asciiName.toUpperCase() : "");
  }

  const widths = [72, 126, 170, TABLE_W - 368];
  const headers = ["Field", "Amount", "Date", "Time"];
  const headerH = 23;
  const rowH = 23;
  const bottomLimit = PAGE_H - 48;
  let y = 0;

  function drawPageHeading(){
    y = 34;
    doc.font("Helvetica-Bold").fontSize(14).fillColor("#19364F")
      .text(reportTitle, LEFT, y, { width: TABLE_W, align: "center", lineBreak: false });

    doc.font("Helvetica").fontSize(8.5).fillColor("#526170")
      .text(
        "Records: " + ledgerMoney(grandCount) +
        "    |    Range: " + (minDay || "-") + " to " + (maxDay || "-") +
        "    |    Total: " + ledgerMoney(grandTotal),
        LEFT, y + 22, { width: TABLE_W, align: "center", lineBreak: false }
      );

    y += 48;
  }

  let faFontReady = false;
  function ensureFaFont(){
    if(faFontReady) return true;
    try{ doc.registerFont("fa", REPORT_FONT); faFontReady = true; }catch(e){ faFontReady = false; }
    return faFontReady;
  }

  function drawSectionBar(sec, index){
    const name = String(sec.groupName || "");
    const persian = /[^\x20-\x7E]/.test(name);
    const nameX = LEFT + 30;
    const nameW = TABLE_W - 190 - 30;
    doc.save();
    doc.rect(LEFT, y, TABLE_W, 20).fill("#E8EEF4");
    if(multi){
      doc.font("Helvetica-Bold").fontSize(9.6).fillColor("#19364F")
        .text((index + 1) + ".", LEFT + 6, y + 5, { width: 22, align: "left", lineBreak: false });
    }
    if(persian && ensureFaFont()){
      /* نام فارسی گروه — با فونت فارسی و حروف چسبیده */
      doc.font("fa").fontSize(9.6).fillColor("#19364F")
        .text(shapeFa(name), nameX, y + 5, { width: nameW, align: "right", lineBreak: false });
    }else{
      doc.font("Helvetica-Bold").fontSize(9.6).fillColor("#19364F")
        .text(name, nameX, y + 5, { width: nameW, align: "left", lineBreak: false });
    }
    doc.font("Helvetica").fontSize(8.6).fillColor("#3C4C5C")
      .text(
        "Records: " + ledgerMoney(sec.rows.length) + "   |   Total: " + ledgerMoney(sec.total),
        RIGHT - 185, y + 5, { width: 180, align: "right", lineBreak: false }
      );
    doc.restore();
    y += 20;
  }

  function drawTableHeader(){
    let x = LEFT;
    doc.save();
    doc.rect(LEFT, y, TABLE_W, headerH).fill("#19364F");
    doc.font("Helvetica-Bold").fontSize(9.5).fillColor("#FFFFFF");
    headers.forEach((label, i) => {
      doc.text(label, x + 3, y + 6, {
        width: widths[i] - 6,
        height: headerH - 8,
        align: "center",
        lineBreak: false
      });
      x += widths[i];
    });
    x = LEFT;
    for(let i = 0; i < widths.length - 1; i++){
      x += widths[i];
      doc.moveTo(x, y).lineTo(x, y + headerH)
        .lineWidth(0.65).strokeColor("#D5DDE5").stroke();
    }
    doc.restore();
    y += headerH;
  }

  function drawRow(row, index){
    const values = [
      String(index + 1),
      ledgerMoney(row.amount),
      String(row.day || ledgerDate(row.ts) || ""),
      ledgerTime(row.ts)
    ];
    const bg = index % 2 === 0 ? "#FFFFFF" : "#EEF3F8";

    doc.save();
    doc.rect(LEFT, y, TABLE_W, rowH).fill(bg);
    let x = LEFT;
    doc.font("Helvetica").fontSize(9.2).fillColor("#202830");
    values.forEach((value, col) => {
      doc.text(value, x + 3, y + 6, {
        width: widths[col] - 6,
        height: rowH - 8,
        align: "center",
        lineBreak: false
      });
      x += widths[col];
    });

    doc.rect(LEFT, y, TABLE_W, rowH)
      .lineWidth(0.45).strokeColor("#D2DAE2").stroke();
    x = LEFT;
    for(let col = 0; col < widths.length - 1; col++){
      x += widths[col];
      doc.moveTo(x, y).lineTo(x, y + rowH)
        .lineWidth(0.45).strokeColor("#D2DAE2").stroke();
    }
    doc.restore();
    y += rowH;
  }

  function newPage(){
    doc.addPage({
      size: "A4",
      margins: { top: 34, bottom: 42, left: 34, right: 34 }
    });
    drawPageHeading();
  }

  drawPageHeading();

  sections.forEach((sec, si) => {
    /* سربرگ گروه + هدر جدول باید با هم جا شوند */
    if(y + 20 + headerH + rowH > bottomLimit) newPage();
    drawSectionBar(sec, si);
    drawTableHeader();
    sec.rows.forEach((row, index) => {
      if(y + rowH > bottomLimit){ newPage(); drawSectionBar(sec, si); drawTableHeader(); }
      drawRow(row || {}, index);
    });
    if(!sec.rows.length){
      doc.font("Helvetica").fontSize(10).fillColor("#64748B")
        .text("No records available.", LEFT, y + 12, { width: TABLE_W, align: "center" });
      y += 30;
    }
    /* جمع همان گروه */
    if(y + 22 > bottomLimit){ newPage(); drawTableHeader(); }
    doc.font("Helvetica-Bold").fontSize(9).fillColor("#19364F")
      .text("GROUP TOTAL (" + ledgerMoney(sec.rows.length) + " records)", LEFT + 4, y + 5, { width: TABLE_W / 2, align: "left", lineBreak: false })
      .text(ledgerMoney(sec.total), LEFT + TABLE_W / 2, y + 5, { width: TABLE_W / 2 - 4, align: "right", lineBreak: false });
    doc.moveTo(LEFT, y + 19).lineTo(RIGHT, y + 19).lineWidth(0.7).strokeColor("#9FB2C4").stroke();
    y += 28;
  });

  /* جمع کل */
  if(y + 42 > bottomLimit) newPage();
  doc.moveTo(LEFT, y + 5).lineTo(RIGHT, y + 5)
    .lineWidth(1).strokeColor("#19364F").stroke();
  doc.font("Helvetica-Bold").fontSize(10.5).fillColor("#19364F")
    .text("TOTAL (" + ledgerMoney(grandCount) + " records)", LEFT, y + 14, {
      width: TABLE_W / 2, align: "left", lineBreak: false
    })
    .text(ledgerMoney(grandTotal), LEFT + TABLE_W / 2, y + 14, {
      width: TABLE_W / 2, align: "right", lineBreak: false
    });

  // Page numbering on every page.
  const pageRange = doc.bufferedPageRange();
  for(let p = 0; p < pageRange.count; p++){
    doc.switchToPage(pageRange.start + p);
    doc.font("Helvetica").fontSize(8).fillColor("#8492A0")
      .text(
        "Mini Bot  ·  Page " + (p + 1) + " / " + pageRange.count,
        LEFT, PAGE_H - 26, { width: TABLE_W, align: "center", lineBreak: false }
      );
  }

  doc.end();
  return finished;
}

/* ساخت فایل PDF یک گروه در یک روز */
async function buildTallyPdf(opt){
  const o = opt || {};
  if(!PDFDocument) throw new Error("pdfkit نصب نیست");
  const rows = Array.isArray(o.rows) ? o.rows : [];
  const doc = new PDFDocument({ size: "A4", margin: 36, autoFirstPage: true });
  doc.page.margins.bottom = 0; /* صفحه‌بندی را خودمان می‌کنیم */
  const chunks = [];
  const finished = new Promise((res, rej) => {
    doc.on("data", c => chunks.push(c));
    doc.on("end", () => res(Buffer.concat(chunks)));
    doc.on("error", rej);
  });
  try{ doc.registerFont("fa", REPORT_FONT); doc.font("fa"); }catch(e){}
  const W = doc.page.width, H = doc.page.height, M = 36, CW = W - M * 2, RIGHT = M + CW;
  const colRow = 44, colTime = 84, colAmount = 132;
  const xRow = RIGHT - colRow, xTime = xRow - colTime, xAmount = xTime - colAmount;
  const head = () => {
    doc.fillColor("#0f172a").fontSize(16).text(shapeFa("راپورت روزانه حساب فیش و پول"), M, M, { width: CW, align: "center" });
    doc.moveDown(0.25);
    doc.fillColor("#334155").fontSize(11).text(shapeFa("گروه: " + String(o.groupName || "")), M, doc.y, { width: CW, align: "center" });
    doc.fillColor("#64748b").fontSize(10).text(shapeFa("تاریخ: " + tallyDayLabel(o.day)), M, doc.y, { width: CW, align: "center" });
    doc.moveDown(0.7);
    const y = doc.y;
    doc.rect(M, y, CW, 22).fill("#eef2f7");
    doc.fillColor("#0f172a").fontSize(10.5);
    doc.text(shapeFa("ردیف"), xRow, y + 6, { width: colRow, align: "right" });
    doc.text(shapeFa("ساعت"), xTime, y + 6, { width: colTime, align: "right" });
    doc.text(shapeFa("مبلغ"), xAmount, y + 6, { width: colAmount, align: "right" });
    doc.y = y + 28;
    return y + 28;
  };
  let y = head();
  rows.forEach((r, i) => {
    if(y > H - 90){ doc.addPage(); y = head(); }
    doc.fillColor(i % 2 ? "#0f172a" : "#1e293b").fontSize(10);
    doc.text(shapeFa(faDigits(i + 1)), xRow, y, { width: colRow, align: "right" });
    doc.text(shapeFa(tallyTimeLabel(r.ts)), xTime, y, { width: colTime, align: "right" });
    doc.text(shapeFa(faMoney(r.amount)), xAmount, y, { width: colAmount, align: "right" });
    y += 17;
    doc.moveTo(M, y - 4).lineTo(RIGHT, y - 4).lineWidth(0.3).strokeColor("#e2e8f0").stroke();
  });
  if(!rows.length){
    doc.fillColor("#94a3b8").fontSize(10).text(shapeFa("در این روز فیلمی شمرده نشده"), M, y, { width: CW, align: "center" });
    y += 24;
  }
  const total = rows.reduce((a, b) => a + (Number(b.amount) || 0), 0);
  if(y > H - 70){ doc.addPage(); y = M + 10; }
  doc.moveTo(M, y + 4).lineTo(RIGHT, y + 4).lineWidth(1).strokeColor("#0f172a").stroke();
  doc.fillColor("#0f172a").fontSize(12);
  doc.text(shapeFa("تعداد فیش: " + faDigits(rows.length)), M, y + 12, { width: CW / 2, align: "right" });
  doc.text(shapeFa("جمع کل: " + faMoney(total)), M + CW / 2, y + 12, { width: CW / 2, align: "left" });
  doc.fillColor("#94a3b8").fontSize(8.5).text(shapeFa("Mini Bot — ساخته‌شده به‌صورت خودکار"), M, H - 46, { width: CW, align: "center" });
  doc.end();
  const vector = await finished;
  try{
    return await rasterizePdf(vector);
  }catch(e){
    console.error("rasterizePdf:", e.message);
    return vector;
  }
}

/* ---------- v33.3: ورود تاریخچه از «فایل صادر شده» واتساپ ----------
   کاربر فایل txt گروه را (خروجی بدون رسانه) در پنل می‌گذارد. قاعده‌ی شمارش
   در فایل: هر فیش (رسانه) که بعد از آن یک پیام «فقط عدد» آمده باشد، یک بار
   شمرده می‌شود. ری‌اکشن‌ها در خروجی واتساپ نیستند، پس 🆗 در فایل لازم نیست. */
const WA_MEDIA_RES = [
  /<attached:\s*[^>]*>/i,
  /<ekli:\s*[^>]*>/i,
  /<adjunto:\s*[^>]*>/i,
  /<angefügt:\s*[^>]*>/i,
  /<pi[eè]ce jointe\s*:[^>]*>/i,
  /<media omitted>/i,
  /^(image|photo|picture|video|audio|document|sticker|gif|contact card|location)\s+omitted$/i,
  /^(g[oö]r[uü]nt[uü]|video|ses|belge|[cç][ıi]kartma|konum|ki[şs]i kart[ıi]|medya)\s+dahil edilmedi$/i,
  /^(تصویر|عکس|ویدیو|ویدئو|صدا|صوت|سند|فایل|استیکر|موقعیت|کارت مخاطب|رسانه)\s+حذف شد$/i
];
const WA_FILE_RE = /^[\w\-. ()]{3,90}\.(jpe?g|png|webp|gif|pdf|heic)$/i;
const WA_IMPORT_MAX_MSGS = 30;
const WA_IMPORT_MAX_GAP_MS = 2 * 60 * 60 * 1000;
function waStrip(s){ return String(s || "").replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "").trim(); }
function waIsMedia(text){
  let s = waStrip(text).split("\n")[0].trim();
  if(!s || s.length > 110) return false;
  /* خروجی واتساپ رسانه را داخل <> می‌گذارد: <رسانه حذف شد> */
  const inner = s.replace(/^<+/, "").replace(/>+$/, "").trim();
  for(const re of WA_MEDIA_RES){
    if(re.test(s) || re.test(inner)) return true;
  }
  if(/^(رسانه|تصویر|عکس|ویدیو|ویدئو|صدا|صوت|سند|فایل|استیکر|موقعیت|کارت مخاطب)( حذف شد)?$/.test(inner)) return true;
  return WA_FILE_RE.test(inner);
}

/* مبلغ از متن پیام: «4500🆗» یا «۴٬۵۰۰» یا «4500» — حروف و منشن و شماره تلفن رد می‌شود */
function waAmountOf(text){
  const s = waStrip(text).split("\n")[0].trim();
  if(!s || s.length > 40) return 0;
  if(/[A-Za-z\u0600-\u06FF]/.test(s)) return 0;      /* حرف دارد → مبلغ نیست */
  if(s.indexOf("@") === 0) return 0;                   /* منشن */
  const digits = s.replace(/[^0-9]/g, "");
  if(!digits || digits.length > 9) return 0;           /* شماره تلفن/حساب */
  const amount = parseTallyAmount(s.replace(/[^0-9.,\u066C\u060C]/g, ""));
  if(!amount) return 0;
  const n = Number(amount);
  if(!isFinite(n) || n <= 0 || n > 1e9) return 0;
  return n;
}
function waParseStamp(dateStr, timeStr){
  try{
    const dp = String(dateStr || "").split(/[\/.\-]/).map(x => parseInt(x, 10));
    if(dp.length !== 3 || dp.some(n => !isFinite(n))) return null;
    let y, mo, d;
    if(dp[0] > 31){ y = dp[0]; mo = dp[1]; d = dp[2]; }
    else { d = dp[0]; mo = dp[1]; y = dp[2]; }
    if(y < 100) y += 2000;
    if(mo > 12 && d <= 12){ const t2 = mo; mo = d; d = t2; }
    if(mo < 1 || mo > 12 || d < 1 || d > 31) return null;
    let tm = String(timeStr || "").toLowerCase().replace(/\./g, " ").trim();
    /* ظهر/عصر/شب = بعدازظهر ، صبح/قبل‌ازظهر = قبل‌ازظهر */
    let isPm = null;
    if(/ظهر|عصر|شب/.test(tm)){ isPm = true; tm = tm.replace(/بعد\s*از\s*ظهر|ظهر|عصر|شب/g, ""); }
    else if(/صبح/.test(tm)){ isPm = false; tm = tm.replace(/قبل\s*از\s*ظهر|صبح/g, ""); }
    if(isPm === null) isPm = /p/.test(tm) ? true : (/a/.test(tm) ? false : null);
    const nums = tm.replace(/[^\d:]/g, "").split(":").map(x => parseInt(x, 10));
    let hh = isFinite(nums[0]) ? nums[0] : 0, mi = isFinite(nums[1]) ? nums[1] : 0, ss = isFinite(nums[2]) ? nums[2] : 0;
    if(isPm === true && hh < 12) hh += 12;
    if(isPm === false && hh === 12) hh = 0;
    if(hh > 23 || mi > 59 || ss > 59) return null;
    const p2 = n => String(n).padStart(2, "0");
    return { ts: Date.UTC(y, mo - 1, d, hh, mi, ss), day: y + "-" + p2(mo) + "-" + p2(d) };
  }catch(e){ return null; }
}
function waSplitExport(raw){
  const text = toEnglishDigits(String(raw || "")).replace(/\r\n?/g, "\n");
  const out = [];
  let cur = null;
  const MER = "(?:[APap]\\.?\\s?[Mm]\\.?|صبح|ظهر|عصر|شب|بعدازظهر|قبلازظهر|بعد از ظهر|قبل از ظهر)?";
  const RE_IOS = new RegExp("^\\[([0-9]{1,4}[/.\\-][0-9]{1,2}[/.\\-][0-9]{1,4})[،,]?\\s+([0-9]{1,2}:[0-9]{2}(?::[0-9]{2})?)\\s*" + MER + "\\]\\s*([\\s\\S]*)$");
  const RE_AND = new RegExp("^([0-9]{1,4}[/.\\-][0-9]{1,2}[/.\\-][0-9]{1,4})[،,]?\\s*([0-9]{1,2}:[0-9]{2}(?::[0-9]{2})?)\\s*" + MER + "\\s*[-\u2013]\\s*([\\s\\S]*)$");
  for(const rawLine of text.split("\n")){
    const line = waStrip(rawLine);
    const m = RE_IOS.exec(line) || RE_AND.exec(line);
    if(m){
      const st = waParseStamp(m[1], m[2]);
      const rest = waStrip(m[3]);
      const am = /^([^:]{1,80}):\s*([\s\S]*)$/.exec(rest);
      cur = st ? { ts: st.ts, day: st.day, author: am ? am[1].replace(/^~/, "").trim() : "", text: am ? am[2] : rest } : null;
      if(cur) out.push(cur);
      continue;
    }
    if(cur) cur.text += (cur.text ? "\n" : "") + waStrip(line);
  }
  return out;
}
function waImportEntries(raw){
  const msgs = waSplitExport(raw);
  const entries = [];
  let open = []; /* فیش‌هایی که هنوز مبلغ نگرفته‌اند */
  for(let i = 0; i < msgs.length; i++){
    const m = msgs[i];
    if(!m.author) continue; /* پیام سیستمی */
    const body = waStrip(m.text);
    if(waIsMedia(body)){
      open.push({ ts: m.ts, day: m.day, author: m.author, idx: i });
      if(open.length > 60) open.shift();
      continue;
    }
    const flat = body.replace(/\n+/g, " ").trim();
    const amount = waAmountOf(flat);
    if(!amount) continue;
    /* قدیمی‌ترین فیش باز در بازه‌ی مجاز — چون جواب‌ها به ترتیب می‌آیند */
    while(open.length){
      const cand = open[0];
      if(i - cand.idx > WA_IMPORT_MAX_MSGS || Math.abs(m.ts - cand.ts) > WA_IMPORT_MAX_GAP_MS){ open.shift(); continue; }
      open.shift();
      entries.push({ ts: cand.ts, day: cand.day, amount, author: cand.author, text: flat.slice(0, 40) });
      break;
    }
  }
  return entries;
}

function getMessageType(msg){
  const m = msg.message;
  if(!m) return "unknown";
  if(m.imageMessage) return "image";
  if(m.videoMessage) return "video";
  if(m.audioMessage) return "audio";
  if(m.documentMessage){
    const mimetype = (m.documentMessage.mimetype || "").toLowerCase();
    const fname = (m.documentMessage.fileName || "").toLowerCase();
    /* v17: بعضی بانک‌ها PDF را با octet-stream می‌فرستند */
    if(mimetype.includes("pdf") || fname.endsWith(".pdf")) return "pdf";
    return "document";
  }
  if(m.conversation || m.extendedTextMessage) return "text";
  return "unknown";
}

function buildQuoted(msgKey, previewText){
  return {
    key: {
      remoteJid: msgKey.remoteJid,
      fromMe: !!msgKey.fromMe,
      id: msgKey.id,
      participant: msgKey.participant || undefined
    },
    message: { conversation: previewText || "." }
  };
}

/* ==================================================
   v28.4: ریپلای دوم فیش تکراری — فقط وقتی فیش قبلی
   در همین چت ثبت شده باشد. مقایسه‌ی چت مستقل از فرمت jid
   (:device / @lid / @s.whatsapp.net) انجام می‌شود.
   ================================================== */
function chatKeyOf(jid){
  const s = String(jid || "");
  if(!s) return "";
  const at = s.indexOf("@");
  const user = (at > 0 ? s.slice(0, at) : s).split(":")[0];
  const server = at > 0 ? s.slice(at + 1).toLowerCase() : "";
  if(!user) return "";
  return user + "@" + server;
}

function sameChat(jidA, jidB){
  const a = chatKeyOf(jidA), b = chatKeyOf(jidB);
  return !!a && a === b;
}

/* متن پیام دوم: تاریخ و ساعت ثبت فیش قبلی (خالی = پیام دوم ندارد)
   ساعت به وقت محلی نمایش داده می‌شود، نه وقت سرور (Render روی UTC است).
   منطقه‌ی زمانی با متغیر محیطی DISPLAY_TIMEZONE قابل تغییر است. */
const DISPLAY_TZ = process.env.DISPLAY_TIMEZONE || "Asia/Kabul";

/* v28.6: قالب ساعت ۱۲ ساعته با AM/PM و بدون صفر ابتدایی: 2026/11/26 2:33 PM */
function h12(h24){
  const n = parseInt(h24, 10);
  if(isNaN(n)) return null;
  const v = n % 12 === 0 ? 12 : n % 12;
  return { h: v, ap: n < 12 ? "AM" : "PM" };
}

function formatDateTZ(ts, tz){
  try{
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: tz || DISPLAY_TZ, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23"
    }).formatToParts(new Date(ts));
    const g = k => (parts.find(p => p.type === k) || {}).value || "";
    const t = h12(g("hour"));
    if(!t) return formatDate(ts);
    return g("year") + "/" + g("month") + "/" + g("day") + " " + t.h + ":" + g("minute") + " " + t.ap;
  }catch(e){
    /* پشتیبان: همان قالب، ولی با وقت محلی سرور */
    const d = new Date(ts);
    const t = h12(d.getHours());
    return d.getFullYear() + "/" + String(d.getMonth() + 1).padStart(2, "0") + "/" +
      String(d.getDate()).padStart(2, "0") + " " + t.h + ":" + String(d.getMinutes()).padStart(2, "0") + " " + t.ap;
  }
}

/* v28.5: متن پیام دوم فقط تاریخ و ساعت است، بدون هیچ متن اضافی */
function duplicateFollowupText(record){
  const ts = (record && record.timestamp) || 0;
  if(!ts) return "";
  return formatDateTZ(ts);
}

/* ==================================================
   MODELS — یک بار برای همه کاربران
   ================================================== */

async function detectModels(){
  try{
    const gk = keyManager.getNextGroq();
    if(!gk) return;
    const { key, index } = gk;
    const res = await fetch(GROQ_API_URL + "/models", {
      headers: { "Authorization": "Bearer " + key }
    });

    if(res.status === 429){
      keyManager.markExhausted(index, 60000);
      return detectModels();
    }

    if(!res.ok){
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error?.message || "خطا در دریافت مدل‌ها");
    }

    const data = await res.json();
    const available = (data.data || []).filter(m => m.active !== false).map(m => m.id);

    console.log("📋 مدل‌های موجود:");
    available.forEach(m => console.log("   •", m));

    TEXT_MODEL = TEXT_PRIORITY.find(m => available.includes(m)) ||
      available.find(id => !id.includes("whisper") && !id.includes("guard") && !id.includes("tts"));

    VISION_MODEL = VISION_PRIORITY.find(m => available.includes(m)) ||
      available.find(id => id.includes("vision") || id.includes("maverick") || id.includes("qwen"));

    /* v33.7: ترتیب زنجیره — مدل تصویر اول، بعد بقیه‌ی مدل‌های مجاز */
    const chain = [VISION_MODEL, ...VISION_PRIORITY, ...TEXT_PRIORITY]
      .filter((m, i, a) => m && available.includes(m) && a.indexOf(m) === i);
    GROQ_MODEL_CHAIN = chain;
    resetGroqModel();
    console.log("✅ مدل متن:", TEXT_MODEL || "❌");
    console.log("✅ مدل Vision:", VISION_MODEL || "❌");
    console.log("✅ زنجیره‌ی مدل Groq:", GROQ_MODEL_CHAIN.join(" → ") || "❌");
    return { TEXT_MODEL, VISION_MODEL };
  }catch(e){
    console.error("❌ detectModels:", e.message);
    throw e;
  }
}

let modelsPromise = null;
function ensureModels(){
  if(!modelsPromise) modelsPromise = detectModels().catch(e => { modelsPromise = null; throw e; });
  return modelsPromise;
}

/* ==================================================
   IMAGE / PDF PROCESSING
   ================================================== */

let sharp = null;
try{
  sharp = require("sharp");
  console.log("✅ sharp بارگذاری شد");
}catch(e){
  console.warn("⚠️ sharp نصب نیست — فشرده‌سازی کار نمی‌کنه");
}

/* v22: ساخت imageData از بافر خام — مشترک بین واتساپ و ثبت دستی از پنل */
async function imageDataFromBuffer(buffer, mimetypeIn){
    let mimetype = mimetypeIn || "image/jpeg";
    let finalBuffer = buffer;

    if(sharp){
      try{
        const meta = await sharp(buffer).metadata();
        if(meta.format === "heif" || meta.format === "webp" || meta.format === "png"){
          finalBuffer = await sharp(buffer).jpeg({ quality: 92 }).toBuffer();
          mimetype = "image/jpeg";
        }
        const newMeta = await sharp(finalBuffer).metadata();
        if(newMeta.width > IMAGE_MAX_DIMENSION || newMeta.height > IMAGE_MAX_DIMENSION){
          finalBuffer = await sharp(finalBuffer)
            .sharpen({ sigma: 1.2 })
            .resize(IMAGE_MAX_DIMENSION, IMAGE_MAX_DIMENSION, { fit: "inside", withoutEnlargement: true })
            .jpeg({ quality: 90 })
            .toBuffer();
          mimetype = "image/jpeg";
        }
      }catch(e){ console.warn("sharp:", e.message); }
    }

    if(finalBuffer.length > MAX_IMAGE_SIZE) throw new Error("عکس خیلی بزرگه");

    /* v18: هش روی بایت خام عکس (قبل از هر تبدیل sharp) */
    const fileHash = sha256FileHash(buffer);

    return {
      buffer: finalBuffer,
      base64: `data:${mimetype};base64,${finalBuffer.toString("base64")}`,
      hash: fileHash
    };
}

async function downloadImage(sock, msg){
  try{
    const buffer = await downloadMediaMessage(
      msg, "buffer", {},
      { logger: pino({ level: "silent" }), reuploadRequest: sock.updateMediaMessage }
    );
    return await imageDataFromBuffer(buffer, msg.message?.imageMessage?.mimetype || "image/jpeg");
  }catch(e){
    console.error("downloadImage:", e.message);
    return null;
  }
}

/* ==================================================
   PDF → JPEG — v17
   pdftoppm (poppler-utils) روی Render نصب نیست و هر
   PDF را با خطا برمی‌گرداند. جایش @hyzyla/pdfium
   (WASM، بدون وابستگی سیستمی) + sharp.
   pdftoppm فقط اگر روی ماشین موجود باشد به‌عنوان فالبک.
   ================================================== */

const PDF_RENDER_DPI = 200;   /* ۱۵۰ برای فیش کم بود */
const PDF_MAX_PAGES = 2;      /* فیش چندصفحه‌ای — ۳ صفحه از سهم توکن دقیقه‌ای Groq رد می‌شد */

let _pdfiumLib = null;
async function getPdfium(){
  if(_pdfiumLib) return _pdfiumLib;
  const { PDFiumLibrary } = require("@hyzyla/pdfium");
  _pdfiumLib = await PDFiumLibrary.init();
  console.log("✅ pdfium بارگذاری شد — تبدیل PDF بدون pdftoppm");
  return _pdfiumLib;
}

/* صفحه‌های PDF را با pdfium رندر می‌کند و JPEG برمی‌گرداند */
async function pdfToJpegs(pdfBuffer, dpi = PDF_RENDER_DPI, maxPages = PDF_MAX_PAGES){
  if(!sharp) throw new Error("sharp لازم است");
  const lib = await getPdfium();
  const doc = await lib.loadDocument(new Uint8Array(pdfBuffer));
  const scale = dpi / 72;
  const totalPages = doc.getPageCount();
  const pages = [];
  try{
    const count = Math.min(totalPages, Math.max(1, maxPages));
    for(let i = 0; i < count; i++){
      const page = doc.getPage(i);
      try{
        const r = await page.render({ scale, render: "bitmap" });
        const jpeg = await sharp(Buffer.from(r.data), { raw: { width: r.width, height: r.height, channels: 4 } })
          .flatten({ background: "#ffffff" })
          .jpeg({ quality: 92 })
          .toBuffer();
        pages.push(jpeg);
      }finally{
        try{ page.destroy(); }catch(e){}
      }
    }
  }finally{
    try{ doc.destroy(); }catch(e){}
  }
  if(!pages.length) throw new Error("pdfium خروجی نداد");
  return { pages, totalPages };
}

/* فالبک: فقط اگر pdftoppm روی ماشین باشد (مثلاً لوکال روی لینوکس) */
async function pdfToJpegsPoppler(pdfBuffer, dpi = PDF_RENDER_DPI){
  const tmpDir = os.tmpdir();
  const stamp = Date.now() + "_" + Math.random().toString(36).slice(2, 7);
  const pdfPath = path.join(tmpDir, `input_${stamp}.pdf`);
  const outPrefix = path.join(tmpDir, `page_${stamp}`);
  try{
    fs.writeFileSync(pdfPath, pdfBuffer);
    await execFileAsync("pdftoppm", ["-jpeg", "-r", String(dpi), pdfPath, outPrefix], { timeout: 45000 });

    const files = fs.readdirSync(tmpDir)
      .filter(f => f.startsWith(path.basename(outPrefix)) && f.endsWith(".jpg"))
      .sort((a, b) => {
        const na = parseInt(a.replace(/\D+/g, ""), 10) || 0;
        const nb = parseInt(b.replace(/\D+/g, ""), 10) || 0;
        return na - nb;
      });

    if(!files.length) throw new Error("pdftoppm خروجی نداد");

    const pages = files.map(f => fs.readFileSync(path.join(tmpDir, f)));
    return { pages, totalPages: pages.length };
  }finally{
    try{
      if(fs.existsSync(pdfPath)) fs.unlinkSync(pdfPath);
      fs.readdirSync(tmpDir)
        .filter(f => f.startsWith(path.basename(outPrefix)))
        .forEach(f => { try{ fs.unlinkSync(path.join(tmpDir, f)); }catch(e){} });
    }catch(e){}
  }
}

/* v22: رندر PDF از بافر خام — مشترک بین واتساپ و ثبت دستی از پنل */
async function pdfDataFromBuffer(buffer){
  const startedAt = Date.now();
  try{
    if(buffer.length > MAX_PDF_SIZE) throw new Error("PDF خیلی بزرگه");

    /* v18: هش روی بایت خام خود PDF (قبل از رندر pdfium) */
    const fileHash = sha256FileHash(buffer);

    let rendered = null;
    try{
      rendered = await pdfToJpegs(buffer, PDF_RENDER_DPI, PDF_MAX_PAGES);
    }catch(e){
      console.warn("pdfium ناموفق:", e.message, "— تلاش با pdftoppm");
      rendered = await pdfToJpegsPoppler(buffer, PDF_RENDER_DPI);
    }

    if(!rendered || !rendered.pages.length) throw new Error("صفحه‌ای رندر نشد");

    const sized = [];
    for(const pageBuf of rendered.pages){
      let out = pageBuf;
      if(sharp){
        try{
          const meta = await sharp(out).metadata();
          if(meta.width > IMAGE_MAX_DIMENSION || meta.height > IMAGE_MAX_DIMENSION){
            out = await sharp(out)
              .sharpen({ sigma: 1.2 })
              .resize(IMAGE_MAX_DIMENSION, IMAGE_MAX_DIMENSION, { fit: "inside", withoutEnlargement: true })
              .jpeg({ quality: 92 })
              .toBuffer();
          }
        }catch(e){ console.warn("sharp resize:", e.message); }
      }
      sized.push(out);
    }

    console.log("📄 PDF: " + rendered.totalPages + " صفحه — " + sized.length +
      " صفحه رندر شد | " + PDF_RENDER_DPI + "dpi | " + (Date.now() - startedAt) + "ms");

    return {
      buffer: sized[0],
      base64: sized.length === 1
        ? `data:image/jpeg;base64,${sized[0].toString("base64")}`
        : sized.map(b => `data:image/jpeg;base64,${b.toString("base64")}`),
      pages: sized.length,
      totalPages: rendered.totalPages,
      hash: fileHash
    };
  }catch(e){
    console.error("pdfDataFromBuffer:", e.message);
    return null;
  }
}

async function downloadPdf(sock, msg){
  try{
    const buffer = await downloadMediaMessage(
      msg, "buffer", {},
      { logger: pino({ level: "silent" }), reuploadRequest: sock.updateMediaMessage }
    );
    return await pdfDataFromBuffer(buffer);
  }catch(e){
    console.error("downloadPdf:", e.message);
    return null;
  }
}


/* ==================================================
   EXTRACT RECEIPT INFO — AI-only v12.2.3
   OCR (tesseract.js) کامل حذف شد — هر فیش مستقیماً
   با مدل بینایی Groq خوانده می‌شود (سریع و سبک).
   خروجی همان JSON قبلی + bankKey + fingerprint
   ================================================== */

function bankNameToKey(bank){
  const b = trFold(String(bank || ""));
  if(/enpara/.test(b)) return "enpara";
  if(/akbank/.test(b)) return "akbank";
  if(/ziraat/.test(b)) return "ziraat";
  return "";
}

async function extractReceiptInfo(imageInput){
  if(!KEYPOOL.length) throw new Error("هیچ کلید هوش مصنوعی تنظیم نشده — GEMINI_API_KEY یا GROQ_KEYS لازم است");
  /* ورودی: رشته base64 (سازگاری قدیمی) یا { buffer, base64 } */
  const imageData = typeof imageInput === "string"
    ? { base64: imageInput, buffer: null }
    : (imageInput || {});

  /* ── استخراج مستقیم با هوش مصنوعی (vision) ── */
  const info = await extractWithVision(imageData.base64, "", "");
  if(!info) throw new Error("استخراج ناموفق");

  info.bankKey = bankNameToKey(info.bank);
  info.ocrConfidence = 0; /* OCR حذف شده — فقط برای سازگاری با دیتای قدیمی */
  info.fingerprint = buildFingerprint(info, info.bankKey);
  return info;
}

function extractBankNote(bankKey){
  if(bankKey === "enpara")
    return "این فیش Enpara است: SORGU NO همان شماره پیگیری (trackingNo) مهم است؛ مبلغ اصلی همان Tutar است.";
  if(bankKey === "akbank")
    return "این فیش Akbank است: مبلغ حواله (نه TOPLAM) را در amount بگذار؛ IBAN مقابل ALACAKLI HESAP NO مال گیرنده است؛ تاریخ و ساعت دقیق با ثانیه از İşlem Tarihi/Saati خوانده شود.";
  if(bankKey === "ziraat")
    return "این فیش Ziraat است: IBAN بالای رسید (زیر SAYIN) مال فرستنده است و Alacakli IBAN مال گیرنده؛ مبلغ اصلی Havale Tutari است نه ردیف Hesabinizdan؛ ساعت دقیق با ثانیه از ISLEM TARIHI خوانده شود.";
  return "";
}


async function extractWithVision(imageDataBase64, ocrText, bankKey){
  const __t0 = Date.now();
  /* v17: فیش چندصفحه‌ای — هر صفحه یک تصویر */
  const imgs = Array.isArray(imageDataBase64) ? imageDataBase64.filter(Boolean) : [imageDataBase64];
  if(!imgs.length) throw new Error("تصویری برای خواندن نیست");
  let prompt = `تو یک کارشناس خبره استخراج اطلاعات از فیش‌های بانکی هستی. این تصویر را با بیشترین دقت و ذره‌ذره بررسی کن.

⚠️ نکات حیاتی:
1. حتی اگر عکس کج، تار، برش‌خورده یا از زاویه باشه، تمام اطلاعات را با دقت بخوان
2. اعداد فارسی/عربی را به انگلیسی تبدیل کن
3. نام‌ها را دقیقاً همان‌طور که نوشته شده ثبت کن (بدون تغییر)
4. IBAN را کامل و بدون فاصله بنویس
5. شماره پیگیری / کد رهگیری / شماره تراکنش را با دقت زیاد بخوان (این مهم‌ترین فیلد است)
6. اگر فیش دو تا شماره دارد (مثلاً Tracking و Reference)، هر دو را ثبت کن
7. تاریخ را دقیق بخوان: روز، ماه و سال جدا از هم (مثال 05/09/2026)
8. ساعت را با بالاترین دقت بخوان: ساعت، دقیقه و ثانیه اگر روی فیش هست (مثال 14:32:07) — ثانیه اگر نوشته شده حتماً ثبت شود
⚠️ ثانیه حیاتی است: بدون ثانیه سیستم نمی‌تواند این فیش را از فیش‌های دیگر تشخیص دهد. اگر ثانیه روی فیش هست و تو ننویسی، فیش سالم به اشتباه «تکراری» اعلام می‌شود. ثانیه را از قسمت ساعت تراکنش (İşlem Saati) مو به مو بخوان.
9. شماره قواره فیش / شماره سند را جدا از شماره پیگیری ثبت کن
10. هر رقم را مو به مو بدون حدس و بدون رند کردن بخوان — یک رقم اشتباه کل سیستم را خراب می‌کند
11. مبلغ را به فرمت عددی ساده بدون جداکننده هزارگان بنویس (مثال: 5000 یا 4991.00)

فقط و فقط JSON برگردان (بدون هیچ متن اضافی، بدون markdown):

{
  "isReceipt": true اگر فیش بانکی است, false اگر نیست,
  "bank": "نام بانک",
  "bankBranch": "نام یا کد شعبه اگر روی فیش هست",
  "amount": "مبلغ به عدد انگلیسی بدون کاما (مثال: 5000)",
  "currency": "TL یا USD یا EUR",
  "date": "تاریخ به فرمت DD/MM/YYYY",
  "time": "ساعت دقیق — HH:MM:SS اگر ثانیه روی فیش هست, وگرنه HH:MM",
  "trackingNo": "شماره پیگیری اصلی (مهم‌ترین فیلد)",
  "receiptNo": "شماره قواره فیش / شماره سند (اگر جدا از شماره پیگیری هست, وگرنه خالی)",
  "referenceCode": "هر کد مرجع یا شماره سند دیگری که در فیش هست",
  "senderName": "نام کامل فرستنده (بدون القاب مثل Mr/Mrs/Bey/Hanım)",
  "senderIban": "IBAN فرستنده (فقط حروف و اعداد بدون فاصله)",
  "receiverName": "نام کامل گیرنده (بدون القاب)",
  "receiverIban": "IBAN گیرنده (فقط حروف و اعداد بدون فاصله)",
  "description": "توضیحات / açıklama"
}

اگر فیلدی در فیش نیست، "" بگذار. فقط JSON برگردان.`;

  if(ocrText && ocrText.trim().length > 40){
    prompt += `

🔍 متن OCR استخراج‌شده از همین تصویر (ممکن است خطای کاراکتر داشته باشد — آن را با آنچه می‌بینی تطبیق بده؛ هرجا متن با تصویر هم‌خوان بود به آن اعتماد کن):
<<<
${ocrText.trim()}
>>>`;
  }

  const bankNote = bankKey ? extractBankNote(bankKey) : "";
  if(bankNote) prompt += "\n\n🏦 راهنمای این بانک: " + bankNote;
  else prompt += "\n\n🏦 راهنمای بانک‌ها: اگر فیش Enpara بود SORGU NO همان شماره پیگیری است و مبلغ اصلی Tutar است. اگر Akbank بود مبلغ حواله (نه TOPLAM) را در amount بگذار و IBAN مقابل ALACAKLI HESAP NO مال گیرنده است. اگر Ziraat بود IBAN بالای رسید (زیر SAYIN) مال فرستنده است و Alacakli IBAN مال گیرنده و مبلغ اصلی Havale Tutari است نه ردیف Hesabinizdan.";

  /* v23: هر کلید دو شانس + سقف زمانی؛ خطا فقط وقتی همه راه‌ها بسته باشد */
  const MAX_ATTEMPTS = Math.min(16, Math.max(6, KEYPOOL.length * 2));
  const DEADLINE = Date.now() + 150000; /* سقف کل برای یک فیش */
  let lastPick = null;
  let attempt = 0;

  while(attempt < MAX_ATTEMPTS && Date.now() < DEADLINE){
    /* v36: Gemini اول؛ اگر کلید آزادی نداشت یا خطا داد، Groq به‌عنوان پشتیبان.
       حالت alternate: یک‌درمیان. حالت groq: اول Groq. */
    const wantProvider = AI_PROVIDER_MODE === "alternate"
      ? (attempt % 2 === 0 ? "gemini" : "groq")
      : (attempt === 0 ? (AI_PROVIDER_MODE === "groq" ? "groq" : "gemini") : null);
    const pick = (wantProvider && keyManager.getNextFor(wantProvider)) || keyManager.getNext();

    /* همه کلیدها در استراحت: کمی صبر کن و دوباره امتحان کن (تلاش حساب نمی‌شود) */
    if(pick.allCooling){
      const wait = Math.min(12000, Math.max(800, (pick.waitMs || 1000) + 300));
      console.warn("⏳ همه کلیدها در استراحت — انتظار " + (wait / 1000).toFixed(1) + " ثانیه و تلاش دوباره");
      await sleep(wait);
      continue;
    }

    attempt++;
    const key = pick.key, index = pick.index;
    const prov = PROVIDERS[pick.provider] || PROVIDERS.groq;
    const apiUrl = prov.url;
    const model = prov.model();
    lastPick = pick;
    if(!model){ console.warn("⚠️ مدل " + pick.provider + " تعیین نشده — رد شد"); continue; }

    let keyProblem = false;
    try{
      console.log("🔑 تلاش " + attempt + "/" + MAX_ATTEMPTS + " — " + keyManager.labelFor(index) + " | " + (model || "بدون مدل"));
      const __ctl = new AbortController();
      const __tm = setTimeout(() => __ctl.abort(), 30000);
      const res = await fetch(apiUrl + "/chat/completions", {
        signal: __ctl.signal,
        method: "POST",
        headers: Object.assign({
          "Content-Type": "application/json",
          "Authorization": "Bearer " + key
        }, prov.headers()),
        body: JSON.stringify({
          model: model,
          messages: [{
            role: "user",
            content: [
              { type: "text", text: prompt },
              ...imgs.map(u => ({ type: "image_url", image_url: { url: u } }))
            ]
          }],
          temperature: 0.0,
          max_tokens: pick.provider === "gemini" ? GEMINI_MAX_TOKENS : AI_MAX_TOKENS
        })
      });

      const data = await res.json();
      clearTimeout(__tm);
      
      const errMsg = (data && data.error && data.error.message)
      || (Array.isArray(data) && data[0] && data[0].error && data[0].error.message)
      || "";

      if(res.status === 429 || errMsg.includes("Rate limit") || /RESOURCE_EXHAUSTED|quota/i.test(errMsg)){
        let waitMs = 60000;
        const match = errMsg.match(/in ([\d.]+)s/);
        if(match) waitMs = Math.ceil(parseFloat(match[1]) * 1000) + 2000;
        keyManager.markExhausted(index, waitMs);
        /* FIX: بدون خواب، فوراً کلید بعدی */
        continue;
      }

      /* کلید نامعتبر یا بدون اعتبار → استراحت طولانی، نه ۵ ثانیه.
         Gemini کلید نامعتبر را با 400 و پیام API key not valid برمی‌گرداند. */
      const badKey = res.status === 401 || res.status === 402 || res.status === 403
        || (res.status === 400 && /auth key|api key|API_KEY_INVALID|permission|unauthenticated/i.test(errMsg));
      if(badKey){
        keyProblem = true;
        keyManager.markExhausted(index, 30 * 60 * 1000);
        throw new Error(errMsg || ("کلید " + keyManager.labelFor(index) + " رد شد"));
      }

      if(!res.ok) throw new Error(errMsg || "خطای هوش مصنوعی");

      keyManager.markHealthy(index);

      let content = data.choices?.[0]?.message?.content || "";
      content = content.replace(/```json\s*/gi, "").replace(/```\s*/g, "").trim();
      const start = content.indexOf("{");
      const end = content.lastIndexOf("}");
      if(start >= 0 && end > start) content = content.slice(start, end + 1);

      const info = JSON.parse(content);
      const __ms = Date.now() - __t0;
      receiptHealth.noteRead(pick.provider, index, __ms, true);
      info._visionMeta = { provider: pick.provider, model: model, key: keyManager.labelFor(index), ms: __ms, attempts: attempt + 1 };
      console.log("📄 اطلاعات استخراج‌شده (vision):");
      console.log("   مبلغ:", info.amount, info.currency);
      console.log("   تاریخ:", info.date, info.time);
      console.log("   Tracking:", info.trackingNo);
      console.log("   Reference:", info.referenceCode);
      console.log("   IBAN فرستنده:", info.senderIban);
      console.log("   IBAN گیرنده:", info.receiverIban);
      return info;

    }catch(e){
      console.error("خطا تلاش " + attempt + " (" + keyManager.labelFor(index) + "):", e.message);
      /* v33.7: مشکل از مدل بود نه از کلید → مدل بعدی Groq */
      if(pick.provider === "groq" && !keyProblem && !(e.message || "").includes("Rate limit")) nextGroqModel(e.message);
      /* v36: مدل Gemini موجود نبود/پشتیبانی نشد → مدل بعدی همان سرویس */
      if(pick.provider === "gemini" && !keyProblem && /not found|not supported|unsupported|invalid model/i.test(e.message || "")) nextGeminiModel(e.message);
      if(e.message && !e.message.includes("Rate limit")){
        /* اگر همین حالا استراحت طولانی‌تری ست شده، آن را خراب نکن */
        if(keyManager.exhausted[index] <= Date.now()) keyManager.markExhausted(index, 5000);
      }
      if(attempt < MAX_ATTEMPTS - 1) await sleep(400 + Math.floor(Math.random() * 400));
    }
  }

  receiptHealth.noteRead(lastPick ? lastPick.provider : "groq", lastPick ? lastPick.index : 0, Date.now() - __t0, false);
  throw new Error("همه کلیدها تلاش شدن ولی موفق نشد");
}


/* ==================================================
   CLOUD BACKUP (GitHub) — چندکاربره
   ساختار ریپوی دیتا:
     users/index.json — فهرست کاربران
     users/<gid>/meta.json — پروفایل گوگل
     users/<gid>/receipts.json
     users/<gid>/config.json
     users/<gid>/confirm.json
     users/<gid>/auth_info/<file> — نشست واتساپ
     server-secret.txt — رمز امضای سشن (برای ماندگاری کوکی‌ها)
   ================================================== */

/* v9.9.3: چندتوکنی — GITHUB_TOKEN می‌تواند چند توکن با کاما جدا کند.
   با تمام‌شدن سهمیه یا بی‌اعتبار شدن هر توکن، خودکار به توکن بعدی می‌چرخد. */
const GH_TOKENS = (process.env.GITHUB_TOKEN || "").split(",").map(t => t.trim()).filter(Boolean);
const GH_REPO = process.env.GITHUB_REPO || "";
const GH_BASE = process.env.GH_BASE || "https://api.github.com";

function cloudEnabled(){
  return !!(GH_TOKENS.length && GH_REPO);
}

let ghTokenIdx = 0;
function ghCurToken(){ return GH_TOKENS[ghTokenIdx] || ""; }
function ghNextToken(){
  if(GH_TOKENS.length > 1) ghTokenIdx = (ghTokenIdx + 1) % GH_TOKENS.length;
  return ghCurToken();
}

let ghPausedUntil = 0; /* تا این زمان بکاپ‌ها متوقف می‌مانند (لی‌میت) */

function ghRateLimited(){
  return Date.now() < ghPausedUntil;
}

/* v9.9.2/v9.8.6: محافظ دیتا — اگر بوت با سهمیه‌ی گیت‌هابِ تموم‌شده بالا بیاید و
   بازیابی شکست بخورد، هیچ پوشی انجام نمی‌شود تا دیتای خالی جای بکاپ واقعی را نگیرد.
   با برگشتن سهمیه، خودکار رفع و بازیابی دوباره انجام می‌شود. */
let cloudBlocked = false;
async function ghQuotaOK(){
  /* بررسی سهمیه رایگان است — همه توکن‌ها چک می‌شوند و بهترین انتخاب می‌شود */
  for(let i = 0; i < GH_TOKENS.length; i++){
    try{
      const r = await fetch(GH_BASE + "/rate_limit", { headers: { Authorization: "token " + ghCurToken(), Accept: "application/vnd.github+json", "User-Agent": "wa-bot-multiuser" } });
      const d = await r.json();
      const rem = d.resources && d.resources.core && d.resources.core.remaining;
      if(r.ok && typeof rem === "number" && rem > 100) return true;
      ghNextToken();
    }catch(e){ return true; } /* اگر بررسی ممکن نشد، پوش آزاد می‌ماند */
  }
  return false;
}

const GH_FAKE_RES = { ok: false, status: 0, headers: { get: () => null }, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) };

async function ghApi(method, urlPath, body){
  for(let attempt = 0; attempt < Math.max(GH_TOKENS.length, 1); attempt++){
    try{
      const headers = {
        "Authorization": "token " + ghCurToken(),
        "Accept": "application/vnd.github+json",
        "User-Agent": "wa-bot-multiuser"
      };
      const opts = { method, headers };
      if(body) opts.body = JSON.stringify(body);
      const r = await fetch(GH_BASE + urlPath, opts);
      if((r.status === 401 || r.status === 403 || r.status === 429) && GH_TOKENS.length > 1){
        ghNextToken(); /* این توکن تمام شد — توکن بعدی */
        continue;
      }
      if(r.status === 403 || r.status === 429){
        /* لی‌میت خورد — ۱۵ دقیقه بکاپ بخواب */
        ghPausedUntil = Date.now() + 15 * 60 * 1000;
        console.warn("⏸️ لی‌میت گیت‌هاب — بکاپ‌ها تا ۱۵ دقیقه متوقف شد");
      }
      return r;
    }catch(e){
      return GH_FAKE_RES;
    }
  }
  return GH_FAKE_RES;
}

/* ==== v9.9.3: بکاپ فله با Git Tree API — کل تغییرات یک کاربر با ۳-۵ درخواست ==== */
let ghDefaultBranch = null;
async function ghBranch(){
  if(ghDefaultBranch) return ghDefaultBranch;
  try{
    const r = await ghApi("GET", "/repos/" + GH_REPO);
    if(r.ok) ghDefaultBranch = (await r.json()).default_branch || "main";
  }catch(e){}
  return ghDefaultBranch || "main";
}

function ghIsBinary(file){
  try{ return fs.readFileSync(file).includes(0); }catch(e){ return false; }
}
function ghRemoteKey(remotePath, localFile){
  return remotePath + (ghIsBinary(localFile) ? ".b64" : "");
}

async function ghCommitPairs(pairs, message){
  /* کل فایل‌های تغییرکرده را با Git Tree API در چند درخواست کامیت می‌کند.
     فایل‌های باینری با پسوند .b64 و کدگذاری base64 ذخیره می‌شوند. */
  if(!pairs || !pairs.length) return 0;
  const branch = await ghBranch();
  const ref = await ghApi("GET", "/repos/" + GH_REPO + "/git/ref/heads/" + branch);
  let parentSha = null, baseTree = null;
  if(ref.ok){
    parentSha = (await ref.json()).object.sha;
    const c = await ghApi("GET", "/repos/" + GH_REPO + "/git/commits/" + parentSha);
    if(c.ok) baseTree = (await c.json()).tree.sha;
  }
  /* آماده‌سازی ورودی‌ها + تقسیم به قطعات */
  const chunks = [];
  let cur = [], curSize = 0;
  for(const pair of pairs){
    let buf;
    try{ buf = fs.readFileSync(pair[1]); }catch(e){ continue; }
    const bin = buf.includes(0);
    const content = bin ? buf.toString("base64") : buf.toString("utf8");
    if(cur.length && (cur.length >= 250 || curSize + content.length > 20000000)){
      chunks.push(cur); cur = []; curSize = 0;
    }
    cur.push({ path: pair[0] + (bin ? ".b64" : ""), mode: "100644", type: "blob", content: content });
    curSize += content.length;
  }
  if(cur.length) chunks.push(cur);
  let done = 0, lastCommit = parentSha, lastTree = baseTree;
  for(const chunk of chunks){
    const t = await ghApi("POST", "/repos/" + GH_REPO + "/git/trees",
      { ...(lastTree ? { base_tree: lastTree } : {}), tree: chunk });
    if(!t.ok) return done;
    lastTree = (await t.json()).sha;
    const c = await ghApi("POST", "/repos/" + GH_REPO + "/git/commits",
      { message: message, tree: lastTree, ...(lastCommit ? { parents: [lastCommit] } : {}) });
    if(!c.ok) return done;
    lastCommit = (await c.json()).sha;
    done += chunk.length;
  }
  if(lastCommit){
    const u = await ghApi("PATCH", "/repos/" + GH_REPO + "/git/refs/heads/" + branch, { sha: lastCommit });
    if(!u.ok){
      /* شاخه هنوز وجود ندارد (مخزن خالی) — ساخته می‌شود */
      const c2 = await ghApi("POST", "/repos/" + GH_REPO + "/git/refs", { ref: "refs/heads/" + branch, sha: lastCommit });
      if(!c2.ok) return 0;
    }
  }else{
    return 0;
  }
  /* کش sha تا دفعات بعد دوباره پوش نشود */
  for(const pair of pairs){
    try{ pushedShaCache.set(ghRemoteKey(pair[0], pair[1]), blobSha(pair[1])); }catch(e){}
  }
  return pairs.length;
}

/* ==== v9.9.3: بازیابی فله — کل دیتا با «یک» درخواست (tarball) ==== */
async function ghFetchTarball(){
  try{
    const branch = await ghBranch();
    const r = await ghApi("GET", "/repos/" + GH_REPO + "/tarball/" + branch);
    if(!r.ok){
      if(r.status === 404){ console.log("☁️ مخزن ابری خالی است — شروع تازه"); return null; }
      console.log("⚠️ دانلود فله ناموفق (" + r.status + ") — بازیابی فایل‌به‌فایل");
      return null;
    }
    const buf = Buffer.from(await r.arrayBuffer());
    const tag = Date.now();
    const tgz = path.join(os.tmpdir(), "gh-restore-" + tag + ".tgz");
    const dir = path.join(os.tmpdir(), "gh-restore-" + tag + "-d");
    fs.writeFileSync(tgz, buf);
    fs.mkdirSync(dir, { recursive: true });
    await new Promise((resolve, reject) => {
      execFile("tar", ["-xzf", tgz, "-C", dir, "--strip-components=1"], err => err ? reject(err) : resolve());
    });
    try{ fs.unlinkSync(tgz); }catch(e){}
    console.log("☁️ دیتای ابری در یک درخواست دانلود شد (" + Math.round(buf.length / 1024) + "KB)");
    return dir;
  }catch(e){
    console.log("⚠️ استخراج tarball ممکن نشد — بازیابی فایل‌به‌فایل: " + e.message);
    return null;
  }
}

function ghTakeFromCloud(cloudDir, remote, local){
  /* کپی از دیتای tarball-extract شده — فقط وقتی فایل محلی غایب یا خالی است (ضد بازنویسی) */
  try{
    let src = path.join(cloudDir, remote);
    let wasB64 = false;
    if(!fs.existsSync(src) && fs.existsSync(src + ".b64")){ src = src + ".b64"; wasB64 = true; }
    if(!fs.existsSync(src)) return false;
    const need = !fs.existsSync(local) || fs.statSync(local).size === 0;
    if(!need) return false;
    fs.mkdirSync(path.dirname(local), { recursive: true });
    if(wasB64){
      fs.writeFileSync(local, Buffer.from(fs.readFileSync(src, "utf8").trim(), "base64"));
    }else{
      fs.copyFileSync(src, local);
    }
    try{ pushedShaCache.set(ghRemoteKey(remote, local), blobSha(local)); }catch(e){}
    return true;
  }catch(e){ return false; }
}

/* کش sha فایل‌های پوش‌شده — فقط تغییرات پوش می‌شوند (ضد ریت‌لیمیت گیت‌هاب) */
const pushedShaCache = new Map();

function blobSha(file){
  const buf = fs.readFileSync(file);
  const h = crypto.createHash("sha1");
  h.update(Buffer.concat([Buffer.from("blob " + buf.length + "\n"), buf]));
  return h.digest("hex");
}

async function ghPutFile(remotePath, localFile){
  let localSha;
  try{ localSha = blobSha(localFile); }catch(e){ return false; }

  if(pushedShaCache.get(remotePath) === localSha) return true;

  const content = fs.readFileSync(localFile).toString("base64");
  let sha;
  try{
    const g = await ghApi("GET", "/repos/" + GH_REPO + "/contents/" + encodeURI(remotePath));
    if(g.ok){
      sha = (await g.json()).sha;
      if(sha === localSha){
        pushedShaCache.set(remotePath, localSha);
        return true;
      }
    }
  }catch(e){}
  const p = await ghApi("PUT", "/repos/" + GH_REPO + "/contents/" + encodeURI(remotePath), {
    message: "backup: " + remotePath,
    content: content,
    ...(sha ? { sha: sha } : {})
  });
  if(p.ok){
    pushedShaCache.set(remotePath, localSha);
    return true;
  }
  return false;
}

async function ghGetFile(remotePath, localFile){
  const g = await ghApi("GET", "/repos/" + GH_REPO + "/contents/" + encodeURI(remotePath));
  if(!g.ok) return false;
  const j = await g.json();
  fs.mkdirSync(path.dirname(localFile), { recursive: true });
  let buf = Buffer.from(j.content, "base64");
  if(/\.b64$/.test(remotePath)) buf = Buffer.from(buf.toString("utf8").trim(), "base64");
  fs.writeFileSync(localFile, buf);
  try{ pushedShaCache.set(remotePath, blobSha(localFile)); }catch(e){}
  return true;
}

let backupBusy = false;
const lastBackupReqByUser = new Map();

/* v10.7: نقشه sha فایل‌های ابری با یک درخواست سبک — جلوگیری از پوش مجدد فایل‌های تغییرنکرده */
async function ghRemoteTreeSha(){
  try{
    const branch = await ghBranch();
    const r = await ghApi("GET", "/repos/" + GH_REPO + "/git/trees/" + branch + "?recursive=1");
    if(!r.ok) return null;
    const j = await r.json();
    if(j.truncated) return null;
    const m = new Map();
    for(const t of (j.tree || [])) if(t.type === "blob") m.set(t.path, t.sha);
    return m;
  }catch(e){ return null; }
}


/* v13.1: حذف مسیرهای داده‌شده از مخزن ابری با Tree API (sha=null) */
async function ghDeletePaths(paths, message){
  if(!paths || !paths.length) return 0;
  try{
    const branch = await ghBranch();
    const ref = await ghApi("GET", "/repos/" + GH_REPO + "/git/ref/heads/" + branch);
    if(!ref.ok) return 0;
    const parentSha = (await ref.json()).object.sha;
    const c = await ghApi("GET", "/repos/" + GH_REPO + "/git/commits/" + parentSha);
    if(!c.ok) return 0;
    const baseTree = (await c.json()).tree.sha;
    const entries = paths.map(p => ({ path: p, mode: "100644", type: "blob", sha: null }));
    const t = await ghApi("POST", "/repos/" + GH_REPO + "/git/trees", { base_tree: baseTree, tree: entries });
    if(!t.ok) return 0;
    const treeSha = (await t.json()).sha;
    const cm = await ghApi("POST", "/repos/" + GH_REPO + "/git/commits", { message: message, tree: treeSha, parents: [parentSha] });
    if(!cm.ok) return 0;
    const commitSha = (await cm.json()).sha;
    const u = await ghApi("PATCH", "/repos/" + GH_REPO + "/git/refs/heads/" + branch, { sha: commitSha });
    if(!u.ok) return 0;
    for(const p of paths){ for(const k of Array.from(pushedShaCache.keys())){ if(k === p || k.startsWith(p)) pushedShaCache.delete(k); } }
    return paths.length;
  }catch(e){ console.error("ghDeletePaths:", e.message); return 0; }
}

async function backupUser(gid, reason, force){
  /* v30.1: با force می‌توان بکاپ فوری از پنل ادمین گرفت (حتی بین چرخه‌ی ساعتی).
     اگر بکاپ دیگری در جریان باشد، تا پایانش صبر می‌کند و بعد اجرا می‌شود. */
  if(!cloudEnabled()) return { ok: false, error: "بکاپ ابری غیرفعال است (GITHUB_TOKEN ست نشده)" };
  if(cloudBlocked) return { ok: false, error: "سهمیه گیت‌هاب تمام شده — بکاپ موقتاً مسدود است" };
  if(!force && (backupBusy || ghRateLimited())) return { ok: false, busy: true };
  const u = users.get(gid);
  if(!u) return { ok: false, error: "کاربر پیدا نشد" };
  if(force && backupBusy){
    const t0 = Date.now();
    while(backupBusy && Date.now() - t0 < 20000) await new Promise(r => setTimeout(r, 250));
    if(backupBusy) return { ok: false, error: "بکاپ دیگری در جریان است — چند لحظه بعد دوباره بزن" };
  }
  if(force && ghRateLimited()) return { ok: false, error: "محدودیت نرخ گیت‌هاب — کمی بعد دوباره بزن" };
  backupBusy = true;
  try{
    const remote = f => "users/" + gid + "/" + f;
    const files = [];
    if(fs.existsSync(u.metaFile)) files.push([remote("meta.json"), u.metaFile]);
    if(fs.existsSync(u.receiptsFile)) files.push([remote("receipts.json"), u.receiptsFile]);
    /* v10.7: فیش‌های روزانه */
    if(fs.existsSync(u.receiptsDir)){
      fs.readdirSync(u.receiptsDir).forEach(f => {
        const p = path.join(u.receiptsDir, f);
        if(fs.statSync(p).isFile() && /^\d{4}-\d{2}-\d{2}\.json$/.test(f)) files.push([remote("receipts/" + f), p]);
      });
    }
    if(fs.existsSync(u.configFile)) files.push([remote("config.json"), u.configFile]);
    if(fs.existsSync(u.confirmFile)) files.push([remote("confirm.json"), u.confirmFile]);
    if(fs.existsSync(u.planReqFile)) files.push([remote("plan-req.json"), u.planReqFile]);
    if(fs.existsSync(u.otpFile)) files.push([remote("otp.json"), u.otpFile]); /* v32 */
    if(fs.existsSync(u.tallyFile)) files.push([remote("tally.json"), u.tallyFile]); /* v33 */
    if(fs.existsSync(u.authDir)){
      fs.readdirSync(u.authDir).forEach(f => {
        const p = path.join(u.authDir, f);
        if(fs.statSync(p).isFile()) files.push([remote("auth_info/" + f), p]);
      });
    }
    /* v9.9.3: همه فایل‌های تغییرکرده با Git Tree API در چند درخواست پوش می‌شوند */
    const changed = [];
    /* v10.7: نقشه sha ابری — فایل‌های تغییرنکرده (مثل آرشیو بزرگ) پس از ری‌استارت دوباره پوش نمی‌شوند */
    const remoteTree = await ghRemoteTreeSha();
    for(const pair of files){
      let localSha;
      try{ localSha = blobSha(pair[1]); }catch(e){ continue; }
      if(pushedShaCache.get(ghRemoteKey(pair[0], pair[1])) === localSha) continue;
      if(remoteTree && remoteTree.get(pair[0]) === localSha){
        pushedShaCache.set(ghRemoteKey(pair[0], pair[1]), localSha);
        continue;
      }
      changed.push(pair);
    }
    if(!changed.length){
      console.log("☁️ بکاپ [" + gid.slice(0, 10) + "] " + reason + ": بدون تغییر");
      return { ok: true, files: 0, changed: 0 };
    }else{
      const ok = await ghCommitPairs(changed, "backup: " + gid.slice(0, 10) + " (" + reason + ")");
      console.log("☁️ بکاپ [" + gid.slice(0, 10) + "] " + reason + ": " + (ok ? (ok + " فایل در چند درخواست") : "ناموفق — بعداً دوباره"));
      return ok ? { ok: true, files: ok } : { ok: false, error: "پوش به گیت‌هاب ناموفق بود — بعداً دوباره" };
    }
  }catch(e){
    console.error("backup:", e.message);
    return { ok: false, error: "خطا در بکاپ: " + e.message };
  }finally{
    backupBusy = false;
  }
}

function scheduleBackup(gid){
  if(!cloudEnabled()) return;
  const last = lastBackupReqByUser.get(gid) || 0;
  if(Date.now() - last < 90000) return;
  lastBackupReqByUser.set(gid, Date.now());
  setTimeout(() => backupUser(gid, "رویداد"), 1500);
}

/* v18.1: بکاپ فوری با تأخیر کوتاه — این تابع در کد صدا زده می‌شد ولی تعریف نشده بود
   و مسیرهایی مثل تغییر پلن از پنل مدیریت خطای ۵۰۰ می‌دادند (تغییر اعمال می‌شد ولی پاسخ خطا بود) */
const _backupSoonTimers = new Map();
function backupSoon(gid, reason){
  try{
    if(!gid || !users.has(gid)) return;
    if(_backupSoonTimers.has(gid)) return;
    const t = setTimeout(() => {
      _backupSoonTimers.delete(gid);
      backupUser(gid, reason || "فوری").catch(e => console.error("backupSoon:", e.message));
    }, 4000);
    if(t.unref) t.unref();
    _backupSoonTimers.set(gid, t);
  }catch(e){ console.error("backupSoon:", e.message); }
}

/* v33: بکاپ فوری واقعی — بدون تأخیر و بدون سقف ۹۰ ثانیه‌ای. درخواست‌ها برای هر
   کاربر پشت سر هم صف می‌شوند تا دو کامیت همزمان روی هم نیفتد. */
const _backupNowQueue = new Map();
/* v34: اگر بکاپ فوری شکست بخورد (لی‌میت/قطعی گیت‌هاب)، شمارش در صف «ذخیره‌نشده» می‌ماند
   و هر ۶۰ ثانیه دوباره تلاش می‌شود تا مبلغ از دست نرود */
const _tallyUnsaved = new Set();
function tallyHasUnsaved(gid){ return _tallyUnsaved.has(gid); }
function backupNow(gid, reason){
  try{
    if(!cloudEnabled() || !gid || !users.has(gid)) return;
    const prev = _backupNowQueue.get(gid) || Promise.resolve();
    const next = prev.then(async () => {
      for(let i = 0; i < 3; i++){
        const r = await backupUser(gid, reason || "فوری", true);
        if(r && r.ok){ _tallyUnsaved.delete(gid); return r; }
        await new Promise(res => setTimeout(res, 4000));
      }
      _tallyUnsaved.add(gid);
      console.warn("⚠️ بکاپ فوری ناموفق [" + String(gid).slice(0, 10) + "] — در صف تلاش دوباره");
      return null;
    }).catch(e => { _tallyUnsaved.add(gid); console.error("backupNow:", e.message); });
    _backupNowQueue.set(gid, next);
  }catch(e){ console.error("backupNow:", e.message); }
}

function saveUserIndex(){
  try{
    const idx = [];
    for(const [gid, u] of users.entries()){
      idx.push({ gid, email: u.meta.email || "" });
    }
    fs.mkdirSync(USERS_DIR, { recursive: true });
    const local = path.join(USERS_DIR, "index.json");
    fs.writeFileSync(local, JSON.stringify({ users: idx }, null, 2));
    /* v28.11: فهرست خالی هرگز روی نسخه ابریِ پُر نوشته نمی‌شود (جلوگیری از پاک شدن حساب‌ها) */
    if(idx.length === 0){
      console.warn("⚠️ فهرست کاربران خالی است — بازنویسی ابری انجام نشد");
      return;
    }
    if(cloudEnabled() && !cloudBlocked){
      let inCache = false;
      try{ inCache = pushedShaCache.get("users/index.json") === blobSha(local); }catch(e){}
      if(!inCache) ghPutFile("users/index.json", local).then(ok => { if(!ok) console.error("⚠️ پوش users/index.json ناموفق بود"); }).catch(e => console.error("⚠️ پوش users/index.json:", e.message));
    }
  }catch(e){ console.error("saveUserIndex:", e.message); }
}

async function restoreAllFromGithub(){
  if(!cloudEnabled()){
    console.log("☁️ بکاپ ابری غیرفعال (GITHUB_TOKEN ست نشده)");
    /* v10.2: بدون بکاپ ابری هم سیاست ادمین و کاربران نام‌کاربری/رمز از دیسک بارگذاری شوند */
    loadAdmin();
    loadCredentials();
    return;
  }
  /* v9.9.2: با سهمیه‌ی تمام‌شده بازیابی نمی‌کنیم و پوش را تا ریست می‌بندیم */
  if(!(await ghQuotaOK())){
    cloudBlocked = true;
    console.log("⛔ سهمیه گیت‌هاب تمام است — بازیابی به تعویق افتاد و پوش مسدود شد (محافظ دیتا)");
    return;
  }
  try{
    /* v9.9.3: کل دیتای ابری با «یک» درخواست (tarball) — در نبودش فایل‌به‌فایل */
    const cloudDir = await ghFetchTarball();
    const take = (remote, local) => {
      if(cloudDir && ghTakeFromCloud(cloudDir, remote, local)) return true;
      return false;
    };
    /* رمز امضای سشن */
    const secretFile = path.join(DATA_ROOT, "server-secret.txt");
    if(!fs.existsSync(secretFile)){
      if(!take("server-secret.txt", secretFile)) await ghGetFile("server-secret.txt", secretFile);
    }
    /* تنظیمات مدیریت */
    try{
      if(!fs.existsSync(ADMIN_FILE)){
        if(!take("admin.json", ADMIN_FILE)) await ghGetFile("admin.json", ADMIN_FILE);
      }
    }catch(e){}
    loadAdmin();
    /* v9.8.5: بازیابی کاربران نام‌کاربری/رمز */
    try{
      if(!fs.existsSync(CRED_FILE)){
        if(!take("credentials.json", CRED_FILE)) await ghGetFile("credentials.json", CRED_FILE);
      }
    }catch(e){}
    loadCredentials();
    /* v10.3: تنظیمات پرداخت */
    try{
      if(!fs.existsSync(PAY_FILE)){
        if(!take("payments.json", PAY_FILE)) await ghGetFile("payments.json", PAY_FILE);
      }
    }catch(e){}
    loadPay();
    /* v13.1: رجیستری سرورها هم بازیابی شود (قبلاً با ری‌استارت گم می‌شد) */
    try{
      if(!fs.existsSync(SERVERS_FILE)){
        if(!take("servers.json", SERVERS_FILE)) await ghGetFile("servers.json", SERVERS_FILE);
      }
    }catch(e){}
    loadServers();
    /* فهرست کاربران */
    const idxLocal = path.join(USERS_DIR, "index.json");
    let index = null;
    try{
      if(fs.existsSync(idxLocal)) index = JSON.parse(fs.readFileSync(idxLocal, "utf8"));
    }catch(e){}
    if(!index){
      if(!take("users/index.json", idxLocal)) await ghGetFile("users/index.json", idxLocal);
      try{ index = JSON.parse(fs.readFileSync(idxLocal, "utf8")); }catch(e){ index = null; }
    }
    let list = (index && Array.isArray(index.users)) ? index.users : [];
    /* v13.1: اگر فهرست در ابر نبود، خود پوشه‌ی users ابری فهرست را می‌سازد */
    if(!list.length && cloudDir){
      try{
        const udir = path.join(cloudDir, "users");
        if(fs.existsSync(udir)){
          list = fs.readdirSync(udir, { withFileTypes: true })
            .filter(d => d.isDirectory() && /^[A-Za-z0-9_\-]{5,}$/.test(d.name))
            .map(d => ({ gid: d.name, email: "" }));
          console.log("☁️ فهرست کاربران در ابر نبود — از پوشه ابری " + list.length + " کاربر پیدا شد");
        }
      }catch(e){}
    }
    console.log("☁️ بازیابی: " + list.length + " کاربر از گیت‌هاب");
    for(const item of list){
      try{
        const gid = item.gid;
        if(!gid || !/^[A-Za-z0-9_\-]{5,}$/.test(gid)) continue;
        if(/--\d{1,2}$/.test(gid)) continue; /* v12.4: حساب‌های پیوند شده حذف شدند — دیتای قدیمی نادیده گرفته می‌شود */
        const _adminKey = gid;
        /* v9.8.3: کاربران موجود ثبت/قفل می‌شوند تا سیاست سراسری جدید اثری بر آن‌ها نداشته باشد */
        if(!adminState.users[_adminKey]) adminState.users[_adminKey] = adminDefaults();
        const u = ensureUser(gid, { email: item.email || "" }, true); /* deferSave: پروفایل خالی نوشته نشود */
        if(cloudDir){
          /* v9.9.3: بازیابی فله — همه فایل‌ها از tarball محلی کپی می‌شوند (صفر درخواست API) */
          take("users/" + gid + "/meta.json", u.metaFile);
          if(!fs.existsSync(u.metaFile)){
            console.log("⚠️ پروفایل ابری یافت نشد [" + gid.slice(0, 10) + "] — ذخیره خالی انجام نمی‌شود");
          }
          take("users/" + gid + "/receipts.json", u.receiptsFile);
          /* v10.7: فیش‌های روزانه — کل پوشه یکجا */
          const srcRc = path.join(cloudDir, "users", gid, "receipts");
          if(fs.existsSync(srcRc)){
            fs.mkdirSync(u.receiptsDir, { recursive: true });
            let nrc = 0;
            for(const f of fs.readdirSync(srcRc)){
              try{
                const realName = f.replace(/\.b64$/, "");
                const lp = path.join(u.receiptsDir, realName);
                if(/\.json$/.test(realName) && (!fs.existsSync(lp) || fs.statSync(lp).size === 0)){
                  if(/\.b64$/.test(f)) fs.writeFileSync(lp, Buffer.from(fs.readFileSync(path.join(srcRc, f), "utf8").trim(), "base64"));
                  else fs.copyFileSync(path.join(srcRc, f), lp);
                  try{ pushedShaCache.set(ghRemoteKey("users/" + gid + "/receipts/" + realName, lp), blobSha(lp)); }catch(e){}
                  nrc++;
                }
              }catch(e){}
            }
            if(nrc) console.log("☁️ فیش روزانه [" + gid.slice(0, 10) + "]: " + nrc + " فایل");
          }
          take("users/" + gid + "/config.json", u.configFile);
          take("users/" + gid + "/confirm.json", u.confirmFile);
          take("users/" + gid + "/plan-req.json", u.planReqFile);
          take("users/" + gid + "/otp.json", u.otpFile); /* v32 */
          /* v34: حساب فیش گروه‌ها (مبالغ) — قبلاً بکاپ می‌شد ولی بازیابی نمی‌شد
             و با هر ری‌استارت جمع مبالغ صفر می‌شد */
          const hadTally = fs.existsSync(u.tallyFile) && fs.statSync(u.tallyFile).size > 0;
          take("users/" + gid + "/tally.json", u.tallyFile);
          if(!hadTally && fs.existsSync(u.tallyFile)) console.log("☁️ حساب فیش [" + gid.slice(0, 10) + "]: بازیابی شد");
          /* نشست واتساپ — کل پوشه یکجا */
          const srcAuth = path.join(cloudDir, "users", gid, "auth_info");
          if(fs.existsSync(srcAuth)){
            fs.mkdirSync(u.authDir, { recursive: true });
            let n = 0;
            for(const f of fs.readdirSync(srcAuth)){
              try{
                const realName = f.replace(/\.b64$/, "");
                const lp = path.join(u.authDir, realName);
                if(!fs.existsSync(lp) || fs.statSync(lp).size === 0){
                  if(/\.b64$/.test(f)){
                    fs.writeFileSync(lp, Buffer.from(fs.readFileSync(path.join(srcAuth, f), "utf8").trim(), "base64"));
                  }else{
                    fs.copyFileSync(path.join(srcAuth, f), lp);
                  }
                  try{ pushedShaCache.set(ghRemoteKey("users/" + gid + "/auth_info/" + realName, lp), blobSha(lp)); }catch(e){}
                  n++;
                }
              }catch(e){}
            }
            console.log("☁️ نشست [" + gid.slice(0, 10) + "]: " + n + " فایل");
          }
        }else{
          /* حالت جایگزین: بازیابی فایل‌به‌فایل */
          if(!fs.existsSync(u.metaFile)){
            const okMeta = await ghGetFile("users/" + gid + "/meta.json", u.metaFile);
            if(!okMeta) console.log("⚠️ پروفایل ابری یافت نشد [" + gid.slice(0, 10) + "] — ذخیره خالی انجام نمی‌شود");
          }
          if(!fs.existsSync(u.receiptsFile)) await ghGetFile("users/" + gid + "/receipts.json", u.receiptsFile);
          /* v10.7: فیش‌های روزانه — فایل‌به‌فایل */
          try{
            const rt = await ghApi("GET", "/repos/" + GH_REPO + "/contents/users/" + gid + "/receipts");
            if(rt.ok){
              const dayList = await rt.json();
              fs.mkdirSync(u.receiptsDir, { recursive: true });
              for(const f of (Array.isArray(dayList) ? dayList : [])){
                if(f && f.name && /\.json$/.test(f.name)){
                  const lp = path.join(u.receiptsDir, f.name);
                  if(!fs.existsSync(lp) || fs.statSync(lp).size === 0) await ghGetFile("users/" + gid + "/receipts/" + f.name, lp);
                }
              }
            }
          }catch(e){}
          if(!fs.existsSync(u.configFile)) await ghGetFile("users/" + gid + "/config.json", u.configFile);
          if(!fs.existsSync(u.confirmFile)) await ghGetFile("users/" + gid + "/confirm.json", u.confirmFile);
          if(!fs.existsSync(u.planReqFile)) await ghGetFile("users/" + gid + "/plan-req.json", u.planReqFile);
          if(!fs.existsSync(u.otpFile)) await ghGetFile("users/" + gid + "/otp.json", u.otpFile); /* v32 */
          /* v34: بازیابی حساب فیش گروه‌ها (مبالغ) */
          if(!fs.existsSync(u.tallyFile) || fs.statSync(u.tallyFile).size === 0){
            if(await ghGetFile("users/" + gid + "/tally.json", u.tallyFile)){
              console.log("☁️ حساب فیش [" + gid.slice(0, 10) + "]: بازیابی شد");
            }
          }
          /* نشست */
          const r = await ghApi("GET", "/repos/" + GH_REPO + "/contents/users/" + gid + "/auth_info");
          if(r.ok){
            const authFiles = await r.json();
            let n = 0;
            for(const f of authFiles){
              try{
                const local = path.join(u.authDir, f.name);
                if(!fs.existsSync(local) && (await ghGetFile("users/" + gid + "/auth_info/" + f.name, local))) n++;
              }catch(e){}
            }
            console.log("☁️ نشست [" + gid.slice(0, 10) + "]: " + n + " فایل");
          }
        }
        if(fs.existsSync(u.metaFile)){
          try{ u.meta = Object.assign(u.meta, JSON.parse(fs.readFileSync(u.metaFile, "utf8"))); }catch(e){}
          u.saveMeta(); /* فقط وقتی پروفایل واقعی موجود است ذخیره می‌شود */
        }
        u.loadLocal();
        /* اگر نشست دارد وصل شو (بدون QR) */
        if(fs.existsSync(path.join(u.authDir, "creds.json"))){
          u.connect().catch(e => console.error("اتصال کاربر:", e.message));
        }
      }catch(e){
        console.error("restore user:", e.message);
      }
    }
    saveAdmin(); /* v9.8.3: ثبت یکجای کاربران بازیابی‌شده در admin.json */
    /* v13.2: اگر بازیابی ناقص ماند، فهرست ابری بازنویسی نمی‌شود (نابود شدن ایندکس جلوگیری می‌شود) */
    if(users.size >= list.length){
      saveUserIndex();
    }else{
      console.warn("⏭️ بازیابی ناقص (" + users.size + "/" + list.length + ") — فهرست ابری دست‌نخورده ماند");
    }
    if(cloudDir){ try{ fs.rmSync(cloudDir, { recursive: true, force: true }); }catch(e){} }
    console.log("☁️ بازیابی از گیت‌هاب کامل شد");
  }catch(e){
    console.error("restore:", e.message);
  }
}

function startCloudTasks(){
  if(!cloudEnabled()) return;
  setInterval(async () => {
    if(cloudBlocked){
      if(await ghQuotaOK()){
        cloudBlocked = false;
        console.log("✅ سهمیه گیت‌هاب برگشت — محافظ دیتا برداشته شد");
        if(users.size === 0){ await restoreAllFromGithub(); }
        dataReady = true;
      }else{
        return; /* هنوز تمام — در این چرخه هیچ پوشی نمی‌شود */
      }
    }
    for(const gid of users.keys()) backupUser(gid, "خودکار");
  }, 60 * 60 * 1000); /* v10.7: چرخه‌ی بکاپ ساعتی */
  const extUrl = process.env.RENDER_EXTERNAL_URL;
  if(extUrl){
    setInterval(() => { fetch(extUrl + "/api/health").catch(() => {}); }, 10 * 60 * 1000);
    console.log("⏰ پینگ ضد خواب فعال:", extUrl);
  }
}

process.on("SIGTERM", () => {
  if(!cloudEnabled()) process.exit(0);
  (async () => {
    for(const gid of users.keys()) await backupUser(gid, "خاموشی");
    process.exit(0);
  })();
  setTimeout(() => process.exit(0), 20000);
});

/* ==================================================
   AUTH — ورود با نام کاربری/رمز (ادمین می‌سازد) + سشن کوکی امضاشده
   ================================================== */

const SESSION_COOKIE = "wasid";
/* v18.1: تا وقتی بازیابی داده از گیت‌هاب تمام نشده هیچ پلنی ساخته/ذخیره نمی‌شود.
   Render دیسک ماندگار ندارد؛ در پنجره‌ی بین استارت و پایان بازیابی، planInfo برای هر کاربر
   پلن «پرو ۳۰ روزه» از نو می‌ساخت و انقضای واقعی پاک می‌شد. */
let dataReady = false;

/* پلن‌ها: فقط پرو و ویژه — تنها محدودیت، زمان اعتبار است (قابل تمدید) */
/* v19: پلن‌ها کاملا حذف شدند — فقط «مدت اشتراک» که مدیر تعیین می‌کند */
const PLAN_DURATIONS = [
  { months: 1,  days: 30  },
  { months: 3,  days: 90  },
  { months: 6,  days: 180 },
  { months: 12, days: 365 }
];

/* v31: تمدید خودکار اشتراک — هیچ کاربری بدون پلن نمی‌ماند.
   هر کاربری که پلنش تمام شده یا اصلاً پلن ندارد، خودکار یک ماه (۳۰ روز) می‌گیرد.
   پیش‌فرض روشن است و از پنل مدیریت قابل خاموش‌کردن / تغییر مدت است.
   حساب‌های آزمایشی ۲۴ ساعته به‌طور پیش‌فرض مستثنا هستند (includeTrials = false). */
const PLAN_AUTO_RENEW_DEFAULT = { enabled: true, days: 30, includeTrials: false };
function planAutoRenewCfg(){
  const d = PLAN_AUTO_RENEW_DEFAULT;
  let s = null;
  try{ s = adminState && adminState.planAutoRenew; }catch(e){ s = null; }
  if(!s || typeof s !== "object") return { enabled: d.enabled, days: d.days, includeTrials: d.includeTrials };
  const days = Math.max(1, Math.min(730, parseInt(s.days, 10) || d.days));
  return { enabled: s.enabled !== false, days, includeTrials: s.includeTrials === true };
}

/* تمدید خودکار پلن: از همین لحظه، N روز (پیش‌فرض ۳۰) */
function autoRenewPlan(u, now, credName){
  const cfg = planAutoRenewCfg();
  if(!cfg.enabled || !dataReady) return null;
  try{
    const prev = (u.meta && u.meta.plan) || {};
    const days = cfg.days;
    const months = (days % 30 === 0) ? Math.round(days / 30) : null;
    const plan = {
      months, days, at: now, expires: now + days * 86400000,
      auto: true, autoRenewAt: now,
      autoRenewCount: (Number(prev.autoRenewCount) || 0) + 1
    };
    u.meta.plan = plan;
    u.saveMeta();
    /* حساب آزمایشی (اگر خواسته شود) مهلتش هم تمدید می‌شود */
    if(credName && credentials.users[credName] && credentials.users[credName].trial){
      credentials.users[credName].expiresAt = plan.expires;
      saveCredentials();
    }
    try{ backupSoon(u.gid, "تمدید خودکار اشتراک"); }catch(e){}
    console.log("♻️ تمدید خودکار اشتراک [" + String(u.gid).slice(0, 10) + "]: " + days + " روز — تا " + new Date(plan.expires).toISOString());
    return plan;
  }catch(e){ console.error("autoRenewPlan:", e.message); return null; }
}

/* v19: اشتراک فقط بر اساس تاریخ انقضا + v31: تمدید خودکار وقتی تمام شد یا تنظیم نشده بود */
function planInfo(gidBase){
  const u = users.get(gidBase) || ensureUser(gidBase, {});
  const now = Date.now();
  let p = u.meta.plan || {};
  let expires = Number(p.expires) || 0;
  let days = p.days || null, months = p.months || null, trial = !!p.trial;
  let credName = null;
  /* حساب آزمایشی ثبت‌نام: انقضا از رکورد نام‌کاربری خوانده می‌شود (بدون ذخیره‌ی پلن) */
  if(!expires){
    const tun = credForGid(gidBase), trec = tun && credentials.users[tun];
    if(trec && trec.trial && trec.expiresAt){ expires = trec.expiresAt; days = 1; trial = true; credName = tun; }
  }
  let set = !!expires;
  let expired = set && now > expires;
  /* v31: هر پلن منقضی یا تنظیم‌نشده، خودکار یک ماهه می‌شود */
  const cfg = planAutoRenewCfg();
  const trialBlocked = trial && !cfg.includeTrials;
  if((!set || expired) && !trialBlocked){
    const rp = autoRenewPlan(u, now, credName);
    if(rp){
      p = rp; expires = rp.expires; days = rp.days; months = rp.months;
      trial = false; set = true; expired = false;
    }
  }
  return { u, p, expires, days, months, trial, set, now, expired, auto: !!(p && p.auto) };
}

/* برچسب اشتراک: «۶ ماهه» یا «۴۵ روزه» یا «تنظیم نشده» */
function planLabel(months, days){
  if(months) return toFaDigits(months) + " ماهه";
  if(days) return toFaDigits(days) + " روزه";
  return "تنظیم نشده";
}

function planPublic(gidBase){
  const i = planInfo(gidBase);
  const hoursLeft = i.set ? Math.max(0, Math.ceil((i.expires - i.now) / 3600000)) : 0;
  return {
    name: i.months ? toFaDigits(i.months) + " ماهه" : (i.days ? toFaDigits(i.days) + " روزه" : (i.set ? "فعال" : "تنظیم نشده")),
    label: i.months ? toFaDigits(i.months) + " ماهه" : (i.days ? toFaDigits(i.days) + " روزه" : (i.set ? "فعال" : "تنظیم نشده")),
    type: "custom", /* برای سازگاری با پنل فعلی */
    months: i.months || null, days: i.days || null, trial: i.trial,
    set: i.set, active: i.set && !i.expired,
    expiresAt: i.set ? i.expires : null,
    daysLeft: i.set ? Math.max(0, Math.ceil((i.expires - i.now) / 86400000)) : 0,
    hoursLeft,
    isFree: !!i.trial, expired: i.set && i.expired,
    auto: !!i.auto, autoRenew: !!i.auto,
    maxGroups: 0, dailyReceipts: 0, bothFeatures: true, usedToday: 0
  };
}

/* بررسی اعتبار اشتراک — false = منقضی
   v31: پلن تنظیم‌نشده دیگر بلاک نمی‌کند (همان لحظه یک ماهه می‌شود)؛
   در پنجره‌ی بازیابی داده هم هیچ کاربری بلاک نمی‌شود. */
function usageBump(gidBase){
  if(!dataReady) return true;
  const info = planInfo(gidBase);
  if(!info.set) return true;    /* v31: خودکار یک ماهه شد */
  if(info.expired) return false; /* فقط حساب آزمایشی منقضی */
  return true;                  /* بدون هیچ محدودیت دیگری */
}

function toFaDigits(n){ return String(n).replace(/\d/g, d => "۰۱۲۳۴۵۶۷۸۹"[+d]); }
const SESSION_MAX_AGE = 30 * 24 * 3600 * 1000; /* ۳۰ روز */

let SESSION_SECRET = "";
let SESSION_SECRET_TEMP = false;
let SESSION_WAIT_STARTED = 0;

async function initSessionSecret(){
  if(!SESSION_WAIT_STARTED) SESSION_WAIT_STARTED = Date.now();
  const secretFile = path.join(DATA_ROOT, "server-secret.txt");
  try{
    if(fs.existsSync(secretFile)){
      SESSION_SECRET = fs.readFileSync(secretFile, "utf-8").trim();
      if(SESSION_SECRET.length >= 32) return;
    }
    /* رمز قبلی از گیت‌هاب بیاد تا کوکی‌های ورود معتبر بمانند */
    if(cloudEnabled()){
      try{
        const ok = await ghGetFile("server-secret.txt", secretFile);
        if(ok){
          SESSION_SECRET = fs.readFileSync(secretFile, "utf-8").trim();
          if(SESSION_SECRET.length >= 32){
            console.log("🔑 رمز سشن از گیت‌هاب بازیابی شد — ورود کاربران حفظ می‌شود");
            return;
          }
        }else if(ghRateLimited() && Date.now() - SESSION_WAIT_STARTED < 90000){
          /* لی‌میت است: حداکثر ۹۰ ثانیه صبر کن، سرویس گیر نکند */
          await new Promise(r => setTimeout(r, 5000));
          return await initSessionSecret();
        }else if(ghRateLimited()){
          /* لی‌میت طولانی: با رمز موقت بوت شو تا سرویس زنده بماند؛
             رمز تازه در گیت‌هاب دوباره نمی‌رود تا کوکی‌ها بعد از ریست سالم باشند */
          console.warn("⚠️ لی‌میت گیت‌هاب — بوت با رمز موقت (ورود گوگل فقط همین دوره نامعتبر)");
          SESSION_SECRET = crypto.randomBytes(32).toString("hex");
          SESSION_SECRET_TEMP = true;
          return;
        }
      }catch(e){ console.warn("⚠️ خطای دریافت رمز سشن از گیت‌هاب:", e.message); }
      console.warn("⚠️ رمز سشن در گیت‌هاب نبود — ساخته می‌شود");
    }
    SESSION_SECRET = crypto.randomBytes(32).toString("hex");
    fs.mkdirSync(DATA_ROOT, { recursive: true });
    fs.writeFileSync(secretFile, SESSION_SECRET);
    if(cloudEnabled() && !SESSION_SECRET_TEMP){
      ghPutFile("server-secret.txt", secretFile).catch(() => {});
    }
  }catch(e){
    SESSION_SECRET = crypto.randomBytes(32).toString("hex");
  }
}

function signValue(v){
  const sig = crypto.createHmac("sha256", SESSION_SECRET).update(v).digest("base64url");
  return v + "." + sig;
}

function unsignValue(s){
  if(!s || typeof s !== "string") return null;
  const i = s.lastIndexOf(".");
  if(i < 0) return null;
  const v = s.slice(0, i);
  if(signValue(v) !== s) return null;
  return v;
}

function parseCookies(req){
  const out = {};
  const h = req.headers.cookie;
  if(!h) return out;
  h.split(";").forEach(p => {
    const i = p.indexOf("=");
    if(i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}

function sessionGid(req){
  const c = parseCookies(req);
  return unsignValue(c[SESSION_COOKIE]);
}

function setSessionCookie(res, gid, secure){
  const v = signValue(gid);
  res.setHeader("Set-Cookie",
    SESSION_COOKIE + "=" + encodeURIComponent(v) +
    "; Path=/; HttpOnly; SameSite=" + (secure ? "None; Secure" : "Lax") + "; Max-Age=" + Math.floor(SESSION_MAX_AGE / 1000));
}

function clearSessionCookie(res){
  const secure = true; /* روی ریندر همیشه HTTPS */
  res.setHeader("Set-Cookie",
    SESSION_COOKIE + "=; Path=/; HttpOnly; SameSite=" + (secure ? "None; Secure" : "Lax") + "; Max-Age=0");
}

/* ساخت redirect_uri از روی هاست درخواست (Render همیشه https است) */






/* ==================================================
   USER REGISTRY
   ================================================== */

const users = new Map();

function ensureUser(gid, profile, deferSave){
  let u = users.get(gid);
  if(u){
    /* به‌روزرسانی پروفایل گوگل */
    if(profile && (profile.email || profile.name || profile.picture)){
      if(profile.email && profile.email !== u.meta.email) u.meta.email = profile.email;
      if(profile.name) u.meta.name = profile.name;
      if(profile.picture) u.meta.picture = profile.picture;
      u.saveMeta();
    }
    u.meta.lastSeen = Date.now();
    return u;
  }
  u = new UserBot(gid, profile || {});
  users.set(gid, u);
  u.meta.lastSeen = Date.now();
  const _adminKey = gid;
  /* v9.8.3: کاربر تازه‌وارد سیاست لحظه ثبت را به عنوان وضعیت اختصاصی خودش می‌گیرد؛
     تغییرهای بعدی سیاست سراسری فقط بر کاربرانِ آینده اثر می‌گذارد */
  if(!adminState.users[_adminKey]){
    adminState.users[_adminKey] = adminDefaults();
    saveAdmin();
  }
  if(deferSave){
    /* v9.8.1: ذخیره به تعویق — تا پروفایل واقعی از بکاپ ابری بازیابی نشده،
       هیچ فایل خالی روی دیسک نوشته نمی‌شود تا جایگزین نسخه اصلی نشود */
  }else{
    u.saveMeta();
    saveUserIndex();
  }
  console.log("👤 کاربر جدید: " + (profile?.email || gid));
  return u;
}

function getUser(gid){ return users.get(gid) || null; }

function activeBotCount(){
  let n = 0;
  for(const u of users.values()) if(u.sock) n++;
  return n;
}

/* ==================================================
   v32.2: ورود با سشن — نشست آماده (creds.json) به‌جای QR یا کد اتصال
   قالب‌های پذیرفته‌شده:
   1) رشته‌ی ربات‌های دیگر مثل  KnightBot!<base64>   (base64 از gzip از creds.json)
   2) base64 از gzip  یا  base64 از JSON
   3) JSON خام creds.json
   4) بسته‌ی کامل auth_info:  {"creds.json": {...}, "pre-key-1.json": {...}, ...}
   ================================================== */

/* نویسنده‌ی امن نشست — Buffer واقعی را به {type:"Buffer"} تبدیل می‌کند و
   آبجکتی که از قبل به همان شکل سریال شده را دست نمی‌زند (وگرنه دوبار base64 می‌شود و نشست خراب می‌گردد) */
function sessionReplacer(k, v){
  /* JSON.stringify اول toJSON بافر را صدا می‌زند، پس بافر به شکل {type:"Buffer",data:[...]} می‌رسد */
  if(Buffer.isBuffer(v)) return { type: "Buffer", data: v.toString("base64") };
  if(v && v.type === "Buffer" && Array.isArray(v.data)) return { type: "Buffer", data: Buffer.from(v.data).toString("base64") };
  if(v instanceof Uint8Array) return { type: "Buffer", data: Buffer.from(v).toString("base64") };
  return v;
}

const SESSION_MAX_CHARS = 400000;

/* رشته‌ی سشن → آبجکت JSON */
function sessionDecode(raw){
  if(raw && typeof raw === "object") return raw; /* اگر کلاینت آبجکت فرستاده باشد */
  let s = String(raw === undefined || raw === null ? "" : raw).trim();
  if(!s) throw new Error("سشن خالی است — رشته را کامل بچسبان");
  if(s.length > SESSION_MAX_CHARS) throw new Error("حجم سشن بیش از حد مجاز است");

  /* برچسب‌های متنی مثل KnightBot! یا data:...;base64, حذف می‌شوند */
  s = s.replace(/^[A-Za-z][A-Za-z0-9 _-]{0,24}!\s*/, "").replace(/^data:[^,]*,/, "").replace(/\s+/g, "");

  if(/^[A-Za-z0-9+/=_-]+$/.test(s)){
    let b64 = s.replace(/-/g, "+").replace(/_/g, "/");
    if(b64.length % 4) b64 += "=".repeat(4 - (b64.length % 4));
    try{
      let buf = Buffer.from(b64, "base64");
      if(buf[0] === 0x1f && buf[1] === 0x8b){
        try{ buf = zlib.gunzipSync(buf); }catch(e){ buf = null; }
      }
      if(buf && buf.length){
        try{ return JSON.parse(buf.toString("utf8")); }catch(e){}
      }
    }catch(e){}
  }

  try{ return JSON.parse(s); }catch(e){}
  throw new Error("سشن خوانده نشد — همان رشته‌ای که ربات مبدأ می‌دهد را کامل و بدون تغییر بچسبان");
}

/* هر قالب ورودی → نقشه‌ی فایل‌های auth_info */
function sessionFiles(obj){
  if(!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error("ساختار سشن درست نیست");
  const isCreds = o => !!(o && typeof o === "object" && o.noiseKey && o.signedIdentityKey && o.me);

  const out = {};
  if(isCreds(obj)){ out["creds.json"] = obj; return out; }

  const src = (obj.files && typeof obj.files === "object") ? obj.files
            : (obj.auth_info && typeof obj.auth_info === "object") ? obj.auth_info
            : (obj.authInfo && typeof obj.authInfo === "object") ? obj.authInfo
            : obj;

  for(const [k, v] of Object.entries(src)){
    const name = String(k).split(/[\\/]/).pop();
    if(!/^[A-Za-z0-9._-]+\.json$/.test(name)) continue;
    if(!v || typeof v !== "object") continue;
    out[name] = v;
  }
  if(!out["creds.json"] && isCreds(obj.creds)) out["creds.json"] = obj.creds;
  if(!out["creds.json"]) throw new Error("creds.json در این سشن پیدا نشد");
  return out;
}

/* اعتبارسنجی creds — پیام خطای فارسی یا null */
function sessionCredsError(creds){
  if(!creds || typeof creds !== "object") return "creds.json معتبر نیست";
  for(const k of ["noiseKey", "signedIdentityKey", "signedPreKey", "advSecretKey", "me"]){
    if(!creds[k]) return "این سشن کامل نیست (فیلد " + k + " ندارد)";
  }
  const id = String((creds.me && creds.me.id) || "");
  if(!/^\d{6,20}(:\d+)?@s\.whatsapp\.net$/.test(id)) return "شناسه‌ی واتساپ داخل سشن معتبر نیست";
  if(creds.registered === false) return "این سشن ثبت نشده (registered=false) — باید سشنِ متصل‌شده باشد";
  return null;
}

/* ==================================================
   USER BOT — یک نمونه کامل و ایزوله برای هر کاربر
   ================================================== */

class UserBot {
  constructor(gid, profile){
    this.gid = gid;
    this.dir = path.join(USERS_DIR, gid);
    this.authDir = path.join(this.dir, "auth_info");
    this.metaFile = path.join(this.dir, "meta.json");
    this.configFile = path.join(this.dir, "config.json");
    this.receiptsFile = path.join(this.dir, "receipts.json");
    this.receiptsDir = path.join(this.dir, "receipts"); /* v10.7: فیش‌های روزانه */
    this.confirmFile = path.join(this.dir, "confirm.json");
    this.planReqFile = path.join(this.dir, "plan-req.json");
    this.otpFile = path.join(this.dir, "otp.json"); /* v32: کلیدهای OTP API */
    this.tallyFile = path.join(this.dir, "tally.json"); /* v33: حساب فیش گروه‌ها */

    this.meta = {
      gid,
      email: profile.email || "",
      name: profile.name || "",
      picture: profile.picture || "",
      createdAt: Date.now(),
      lastSeen: Date.now()
    };

    /* v10.6: کاربر تازه‌کار با قابلیت‌ها خاموش شروع می‌کند؛ خودش روشن می‌کند */
    this.runtimeConfig = { targetGroups: [], allowedNumbers: [], enabled: false, retentionDays: 0 }; /* v12.3: همه گزینه‌ها پیش‌فرض خاموش | v30: زمان‌سنج نگهداری فیش */
    this.receipts = { list: [] };
    this.receiptHashes = new Map(); /* v18: هش فایل → رکورد فیش */
    this.receiptsArchive = []; /* v10.7: آرشیو قدیمی receipts.json — فقط‌خواندنی */
    this.receiptsDayFiles = new Map(); /* v10.7: روز → آرایه فیش‌ها */
    this.confirmCfg = {
      enabled: false, /* v10.6: پیش‌فرض خاموش برای کاربر تازه‌کار؛ کاربران قبلی با وضعیت ذخیره‌شده می‌مانند */
      ownerJid: null,
      ownerName: "",
      sourceGroups: [],
      verifierGroups: [], /* v9.8.8: گروه‌های تأیید کننده — [{jid, name}] */
      verifierGroupSettings: {}, /* v25: تنظیمات هر گروه تأیید کننده — jid → {mode:"all"|"selected", reactors:[jid]} */
      memberNames: {}, /* v25: کش نام اعضای گروه — jid → pushName (فقط برای نمایش) */
      lidPn: {}, /* v26: نقشه LID → شماره واقعی — «123@lid» → «937...@s.whatsapp.net» */
      contacts: {},
      queue: {}
    };
    /* v33: حساب فیش گروه‌ها — فقط گروه‌های انتخاب‌شده، هر گروه جدا شمرده می‌شود */
    this.tallyCfg = { groups: [], enabled: false }; /* v35: پیش‌فرض خاموش — فقط با روشن کردن کاربر کار می‌کند */
    this.tally = { pending: {}, counted: {}, days: {}, last: {}, imports: {} };

    this.sock = null;
    this.botJid = null;
    this.picCache = {}; /* v9.8.9: کش عکس نمایه گروه‌ها — jid → {b64, ts} */
    this.botNumber = null;
    this.currentQR = null;
    this.currentQRImage = null;
    this.connectionState = "disconnected";
    this.groupsCache = [];
    this.clients = new Set(); /* سوکت‌های WS پنل این کاربر */

    this.queue = [];
    this.isProcessing = false;
    this.lastProcessTime = 0;
    this.loggedOut = false;
    this.connecting = false;

    /* v10.1: اگر متای قبلی روی دیسک هست (مثل برچسب حساب) از بین نرود */
    try{
      if(fs.existsSync(this.metaFile)){
        const _m = JSON.parse(fs.readFileSync(this.metaFile, "utf8"));
        this.meta = Object.assign({}, this.meta, _m, { gid });
      }
    }catch(e){}
    fs.mkdirSync(this.dir, { recursive: true });
  }

  /* ---------- META ---------- */
  saveMeta(){
    try{ fs.writeFileSync(this.metaFile, JSON.stringify(this.meta, null, 2)); }catch(e){}
  }

  /* ---------- DATA ---------- */
  loadLocal(){
    this.loadConfig();
    this.loadReceipts();
    this.loadConfirm();
    this.loadTally();
    /* v30: زمان‌سنج نگهداری — پاک‌سازی هنگام بارگذاری */
    try{ if(((this.runtimeConfig || {}).retentionDays || 0) > 0) this.purgeOldReceipts(); }catch(e){}
  }

  /* v10.3: درخواست‌های پرداخت اشتراک */
  loadPlanReq(){
    this.planReq = [];
    try{
      if(fs.existsSync(this.planReqFile)) this.planReq = JSON.parse(fs.readFileSync(this.planReqFile, "utf8")) || [];
    }catch(e){ this.planReq = []; }
    return this.planReq;
  }
  savePlanReq(){
    try{ fs.writeFileSync(this.planReqFile, JSON.stringify(this.planReq || [], null, 2)); }catch(e){}
  }
  /* v32: OTP API — کلیدها فقط هش‌شده ذخیره می‌شوند */
  loadOtp(){
    this.otp = null;
    try{ return otpStateFor(this.gid); }catch(e){ return null; }
  }
  saveOtp(){
    try{ return otpSave(this.gid); }catch(e){ return null; }
  }

  loadConfig(){
    try{
      if(fs.existsSync(this.configFile)){
        Object.assign(this.runtimeConfig, JSON.parse(fs.readFileSync(this.configFile, "utf8")));
      }
      if(this.runtimeConfig.targetGroupJid && !(this.runtimeConfig.targetGroups || []).length){
        this.runtimeConfig.targetGroups = [{ jid: this.runtimeConfig.targetGroupJid, name: this.runtimeConfig.targetGroupName || "" }];
      }
      delete this.runtimeConfig.targetGroupJid;
      delete this.runtimeConfig.targetGroupName;
      this.runtimeConfig.targetGroups = this.runtimeConfig.targetGroups || [];
    }catch(e){ console.error("loadConfig:", e.message); }
  }

  saveConfig(){
    try{ fs.writeFileSync(this.configFile, JSON.stringify(this.runtimeConfig, null, 2)); }
    catch(e){ console.error("saveConfig:", e.message); }
  }

  /* v18: ساخت ایندکس هش از فهرست فعلی فیش‌ها (در بارگذاری و بعد از حذف) */
  rebuildHashIndex(){
    try{
      this.receiptHashes = new Map();
      const list = (this.receipts && this.receipts.list) || [];
      for(const r of list){ if(r && r.hash) this.receiptHashes.set(r.hash, r); }
    }catch(e){ console.error("rebuildHashIndex:", e.message); this.receiptHashes = new Map(); }
  }

  loadReceipts(){
    /* v10.7: آرشیو قدیمی (receipts.json) فقط خوانده می‌شود — دیگر بازنویسی نمی‌شود */
    try{
      this.receiptsArchive = [];
      this.receiptsDayFiles = new Map();
      if(fs.existsSync(this.receiptsFile)){
        const raw = fs.readFileSync(this.receiptsFile, "utf8").trim();
        if(raw){
          const data = JSON.parse(raw);
          this.receiptsArchive = Array.isArray(data.list) ? data.list : [];
        }
      }
      if(fs.existsSync(this.receiptsDir)){
        const days = fs.readdirSync(this.receiptsDir).filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
        for(const f of days){
          try{
            const d = JSON.parse(fs.readFileSync(path.join(this.receiptsDir, f), "utf8"));
            if(Array.isArray(d.list)) this.receiptsDayFiles.set(f.replace(/\.json$/, ""), d.list.slice());
          }catch(e){ console.error("loadDayReceipts " + f + ":", e.message); }
        }
      }
      const daily = Array.from(this.receiptsDayFiles.values()).reduce((a, b) => a.concat(b), []);
      this.receipts = { list: this.receiptsArchive.concat(daily).sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0)) };
      console.log("💾 [" + this.gid.slice(0, 10) + "]", this.receipts.list.length, "فیش بارگذاری شد (آرشیو: " + this.receiptsArchive.length + "، روزانه: " + daily.length + ")");
    }catch(e){
      console.error("loadReceipts:", e.message);
      this.receiptsArchive = [];
      this.receiptsDayFiles = new Map();
      this.receipts = { list: [] };
    }
    this.rebuildHashIndex();
  }

  saveReceipts(changed){
    /* v10.7: هر فیش فقط در فایل روزانه‌ی خودش ثبت می‌شود — آرشیو قدیمی دست نمی‌خورد.
       بکاپ ابری فیش‌ها را چرخه‌ی ساعتی پوش می‌کند (scheduleBackup دیگر صدا زده نمی‌شود). */
    try{
      if(changed && changed.timestamp){
        const day = new Date(changed.timestamp).toISOString().slice(0, 10);
        let arr = this.receiptsDayFiles.get(day);
        if(!arr){ arr = []; this.receiptsDayFiles.set(day, arr); }
        if(!arr.some(r => r.id === changed.id)) arr.push(changed);
        fs.mkdirSync(this.receiptsDir, { recursive: true });
        fs.writeFileSync(path.join(this.receiptsDir, day + ".json"), JSON.stringify({ list: arr }, null, 2));
        /* v30: اعمال زمان‌سنج نگهداری بعد از هر ثبت */
        if(((this.runtimeConfig || {}).retentionDays || 0) > 0) this.purgeOldReceipts();
      }else{
        /* حذف/پاک‌سازی: فایل‌های روزانه با فهرست فعلی بازسازی می‌شوند (اقدام نادر ادمین) */
        const live = new Set(this.receipts.list.map(r => r.id));
        for(const [day, arr] of Array.from(this.receiptsDayFiles)){
          const keep = arr.filter(r => live.has(r.id));
          if(keep.length !== arr.length){
            this.receiptsDayFiles.set(day, keep);
            fs.writeFileSync(path.join(this.receiptsDir, day + ".json"), JSON.stringify({ list: keep }, null, 2));
          }
        }
        const keepArchive = this.receiptsArchive.filter(r => live.has(r.id));
        if(keepArchive.length !== this.receiptsArchive.length){
          this.receiptsArchive = keepArchive;
          fs.writeFileSync(this.receiptsFile, JSON.stringify({ list: keepArchive }, null, 2));
        }
      }
    }catch(e){ console.error("saveReceipts:", e.message); }
  }

  /* v30: زمان‌سنج نگهداری فیش — حذف خودکار فیش‌های قدیمی‌تر از N روز (0 = خاموش)
     فایل روزانه‌ی هر روز قدیمی‌تر از بازه پاک می‌شود، از فهرست و آرشیو هم برداشته می‌شود
     و ایندکس هش بازسازی می‌شود تا تشخیص تکراری روی داده‌ی حذف‌شده کار نکند. */
  purgeOldReceipts(days){
    try{
      const d = parseInt(days === undefined || days === null ? (this.runtimeConfig || {}).retentionDays : days, 10) || 0;
      if(!(d > 0)) return 0;
      const cutoff = Date.now() - d * 86400000;
      const keep = r => !!(r && (r.timestamp || 0) >= cutoff);
      const before = (this.receipts && this.receipts.list) ? this.receipts.list.length : 0;
      if(!before) return 0;
      const keptList = this.receipts.list.filter(keep);
      const removed = before - keptList.length;
      if(!removed) return 0;
      this.receipts = { list: keptList };
      const archBefore = (this.receiptsArchive || []).length;
      this.receiptsArchive = (this.receiptsArchive || []).filter(keep);
      for(const [day, arr] of Array.from(this.receiptsDayFiles || new Map())){
        const kept = (arr || []).filter(keep);
        const file = path.join(this.receiptsDir, day + ".json");
        if(!kept.length){
          this.receiptsDayFiles.delete(day);
          try{ if(fs.existsSync(file)) fs.unlinkSync(file); }catch(e){}
        }else if(kept.length !== arr.length){
          this.receiptsDayFiles.set(day, kept);
          try{ fs.writeFileSync(file, JSON.stringify({ list: kept }, null, 2)); }catch(e){}
        }
      }
      if(archBefore !== this.receiptsArchive.length || fs.existsSync(this.receiptsFile)){
        try{ fs.writeFileSync(this.receiptsFile, JSON.stringify({ list: this.receiptsArchive }, null, 2)); }catch(e){}
      }
      this.rebuildHashIndex();
      console.log("🧹 [" + this.gid.slice(0, 10) + "] حذف خودکار " + removed + " فیش قدیمی‌تر از " + d + " روز — باقی‌مانده: " + keptList.length);
      return removed;
    }catch(e){ console.error("purgeOldReceipts:", e.message); return 0; }
  }

  getReceiptsForPanel(){
    return this.receipts.list
      .slice()
      .sort((a, b) => b.timestamp - a.timestamp)
      .map(r => ({
        id: r.id,
        sender: r.sender,
        senderPhone: r.senderPhone || this.phoneFromMap(r.sender) || null,
        timestamp: r.timestamp,
        source: r.source || "image",
        data: r.data
      }));
  }

  loadConfirm(){
    try{
      if(fs.existsSync(this.confirmFile)){
        this.confirmCfg = Object.assign(this.confirmCfg, JSON.parse(fs.readFileSync(this.confirmFile, "utf8")));
      }
    }catch(e){ console.error("loadConfirm:", e.message); }
  }

  saveConfirm(){
    try{ fs.writeFileSync(this.confirmFile, JSON.stringify(this.confirmCfg, null, 2)); }catch(e){}
    scheduleBackup(this.gid);
  }

  trimConfirmQueue(){
    const keys = Object.keys(this.confirmCfg.queue);
    if(keys.length > 200){
      for(let i = 0; i < keys.length - 200; i++) delete this.confirmCfg.queue[keys[i]];
    }
  }

  /* ---------- v33: حساب فیش گروه‌ها ----------
     هر فیشی که در گروه انتخاب‌شده می‌آید، وقتی هم 🆗️ بگیرد و هم ریپلای عددی،
     یک بار شمرده می‌شود. اولی حساب است و تکرارها نادیده. هر گروه جدا جمع می‌خورد. */
  loadTally(){
    try{
      if(!fs.existsSync(this.tallyFile)) return;
      const raw = JSON.parse(fs.readFileSync(this.tallyFile, "utf8")) || {};
      const cfg = raw.cfg || {};
      this.tallyCfg = Object.assign({}, cfg, { groups: Array.isArray(cfg.groups) ? cfg.groups : [], enabled: cfg.enabled === true }); /* v35: پیش‌فرض خاموش */
      const t = raw.tally || {};
      this.tally = {
        pending: (t.pending && typeof t.pending === "object") ? t.pending : {},
        counted: (t.counted && typeof t.counted === "object") ? t.counted : {},
        days: (t.days && typeof t.days === "object") ? t.days : {},
        last: (t.last && typeof t.last === "object") ? t.last : {},
        imports: (t.imports && typeof t.imports === "object") ? t.imports : {}
      };
    }catch(e){ console.error("loadTally:", e.message); }
  }

  saveTally(immediate){
    try{
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(this.tallyFile, JSON.stringify({ cfg: this.tallyCfg, tally: this.tally }, null, 2));
    }catch(e){ console.error("saveTally:", e.message); }
    /* هر شمارش فوراً بکاپ می‌شود — نه چرخه‌ی ساعتی */
    if(immediate !== false) backupNow(this.gid, "شمارش فیش");
  }

  /* v35: تغییر تنظیمات (کلید روشن/خاموش، انتخاب گروه، ساعت راپورت)
     فقط روی دیسک نوشته می‌شود تا پاسخ پنل همان لحظه برگردد؛
     بکاپ ابری بلافاصله بعد از ارسال پاسخ در پس‌زمینه انجام می‌شود. */
  saveTallyCfg(){
    try{
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(this.tallyFile, JSON.stringify({ cfg: this.tallyCfg, tally: this.tally }, null, 2));
    }catch(e){ console.error("saveTallyCfg:", e.message); }
  }

  tallyGroup(jid){
    return (this.tallyCfg.groups || []).find(g => g.jid === jid) || null;
  }

  /* فیش تازه در گروه — نامزد شمارش (فقط رسانه) */
  tallyEnabled(){
    return this.tallyCfg.enabled === true; /* v35: فقط با روشن کردن صریح */
  }

  tallyNoteMedia(jid, msg){
    try{
      const id = msg.key && msg.key.id;
      if(!this.tallyEnabled()) return false; /* خاموش است — هیچ فیشی نامزد نمی‌شود */
      if(!id || !this.tallyGroup(jid)) return false;
      if(this.tally.counted[id]) return false;
      const cur = this.tally.pending[id] || {};
      this.tally.pending[id] = Object.assign(cur, {
        g: jid, ts: cur.ts || Date.now(),
        from: msg.key.participant || jid,
        type: getMessageType(msg)
      });
      this.trimTallyPending();
      this.saveTally(true); /* هر فیش فوراً بکاپ */
      return true;
    }catch(e){ return false; }
  }

  /* 🆗️ روی همان فیش */
  tallyNoteReaction(jid, msg){
    try{
      const rMsg = (msg.message || {}).reactionMessage;
      if(!rMsg || !isOkEmoji(rMsg.text)) return false;
      const id = rMsg.key && rMsg.key.id;
      if(!id || !this.tallyGroup(jid) || this.tally.counted[id]) return false;
      const p = this.tally.pending[id];
      if(!p || p.g !== jid) return false; /* فقط فیشی که در همین گروه دیده شده */
      p.ok = { by: msg.key.participant || jid, at: Date.now() };
      this.tally.pending[id] = p;
      return this.tallyTryCount(jid, id);
    }catch(e){ return false; }
  }

  /* ریپلای عددی روی همان فیش — مبلغ فقط از همین‌جا خوانده می‌شود */
  tallyNoteReply(jid, quotedId, text, byJid){
    try{
      if(!quotedId || !this.tallyGroup(jid) || this.tally.counted[quotedId]) return false;
      /* v33.9: فقط ریپلایِ مبلغ که 🆗 هم دارد — ری‌اکشن لازم نیست */
      if(!hasOkEmoji(text)) return false;
      const amount = parseTallyAmount(text);
      if(!amount) return false;
      const p = this.tally.pending[quotedId];
      if(!p || p.g !== jid) return false;
      p.reply = { text: String(text || "").slice(0, 120), amount, by: byJid || "", at: Date.now() };
      this.tally.pending[quotedId] = p;
      return this.tallyTryCount(jid, quotedId);
    }catch(e){ return false; }
  }

  tallyTryCount(jid, id){
    if(!this.tallyEnabled()) return false; /* خاموش است */
    try{
      const p = this.tally.pending[id];
      if(!p || !p.reply) return false; /* v33.9: فقط ریپلایِ مبلغ با 🆗 کافی است */
      if(this.tally.counted[id]) return false;
      const amount = p.reply.amount;
      const ts = p.ts || Date.now();
      const day = tallyDayKey(ts); /* مرز روز به وقت کابل */
      this.tally.counted[id] = {
        g: jid, amount, ts, day,
        by: p.reply.by || (p.ok && p.ok.by) || "", from: p.from || "",
        text: p.reply.text || ""
      };
      delete this.tally.pending[id];
      if(!this.tally.days[jid]) this.tally.days[jid] = {};
      const d = this.tally.days[jid][day] || { count: 0, total: 0 };
      d.count += 1;
      d.total = Math.round((d.total + amount) * 100) / 100;
      this.tally.days[jid][day] = d;
      if(!this.tally.last) this.tally.last = {};
      this.tally.last[jid] = { ts, amount };
      this.trimTallyCounted();
      this.saveTally(true); /* فوری بکاپ */
      this.broadcast({ type: "tally", tally: this.getTallyForPanel() });
      console.log("🧮 شمارش: گروه " + (this.groupNameOf(jid) || jid) + " +" + amount + " → " + d.count + " فیش / " + d.total);
      return true;
    }catch(e){ console.error("tallyTryCount:", e.message); return false; }
  }

  trimTallyPending(){
    const keys = Object.keys(this.tally.pending || {});
    if(keys.length <= 800) return;
    keys.sort((a, b) => (this.tally.pending[a].ts || 0) - (this.tally.pending[b].ts || 0));
    for(let i = 0; i < keys.length - 800; i++) delete this.tally.pending[keys[i]];
  }

  /* فقط ریزفیش‌های آخر نگه داشته می‌شود؛ جمع‌ها در days می‌مانند و از بین نمی‌روند */
  trimTallyCounted(){
    const keys = Object.keys(this.tally.counted || {});
    if(keys.length <= 5000) return;
    keys.sort((a, b) => (this.tally.counted[a].ts || 0) - (this.tally.counted[b].ts || 0));
    for(let i = 0; i < keys.length - 5000; i++) delete this.tally.counted[keys[i]];
  }

  /* v33.3: ورود تاریخچه از فایل صادر شده واتساپ — از اول حساب می‌کند */
  importTallyText(jid, rawText){
    const out = { ok: false, added: 0, total: 0, duplicates: 0, scanned: 0, batch: "", error: "" };
    try{
      if(!this.tally.imports) this.tally.imports = {};
      /* گروه اگر انتخاب نشده بود، با ورود فایل انتخاب شود */
      if(!this.tallyGroup(jid)){
        if(!Array.isArray(this.tallyCfg.groups)) this.tallyCfg.groups = [];
        this.tallyCfg.groups.push({ jid, name: this.groupNameOf(jid) || "" });
      }
      const entries = waImportEntries(rawText);
      out.scanned = entries.length;
      if(!entries.length){ out.error = "در این فایل فیش و مبلغی پیدا نشد"; return out; }
      const batch = "imp" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      const counted = this.tally.counted || (this.tally.counted = {});
      const live = Object.values(counted);
      const days = this.tally.days[jid] || (this.tally.days[jid] = {});
      const delta = {};
      for(const e of entries){
        const id = "imp:" + crypto.createHash("md5").update(jid + "|" + e.ts + "|" + e.amount + "|" + e.author).digest("hex").slice(0, 18);
        if(counted[id]){ out.duplicates++; continue; }
        /* همان فیش اگر در حالت زنده شمرده شده، دوباره شمرده نشود */
        const near = live.some(c => c && c.g === jid && Math.abs((c.ts || 0) - e.ts) < 120000 && Math.abs((c.amount || 0) - e.amount) < 0.01);
        if(near){ out.duplicates++; continue; }
        counted[id] = { g: jid, amount: e.amount, ts: e.ts, day: e.day, by: "", from: e.author, text: e.text, src: "import", batch };
        const d = days[e.day] || { count: 0, total: 0 };
        d.count += 1;
        d.total = Math.round((d.total + e.amount) * 100) / 100;
        days[e.day] = d;
        if(!delta[e.day]) delta[e.day] = { count: 0, total: 0 };
        delta[e.day].count += 1;
        delta[e.day].total = Math.round((delta[e.day].total + e.amount) * 100) / 100;
        out.added++;
        out.total = Math.round((out.total + e.amount) * 100) / 100;
      }
      if(!out.added){ out.error = "همه‌ی فیش‌های این فایل قبلاً شمرده شده‌اند"; return out; }
      let lastTs = 0, lastAmount = 0;
      for(const e of entries) if(e.ts >= lastTs){ lastTs = e.ts; lastAmount = e.amount; }
      if(!this.tally.last[jid] || (this.tally.last[jid].ts || 0) < lastTs) this.tally.last[jid] = { ts: lastTs, amount: lastAmount };
      const imp = this.tally.imports[jid] || (this.tally.imports[jid] = { batches: {} });
      if(!imp.batches) imp.batches = {};
      imp.batches[batch] = { at: Date.now(), count: out.added, total: out.total, days: delta };
      this.trimTallyCounted();
      this.saveTally(true);
      this.broadcast({ type: "tally", tally: this.getTallyForPanel() });
      out.ok = true;
      out.batch = batch;
      console.log("📥 ورود فایل: گروه " + (this.groupNameOf(jid) || jid) + " +" + out.added + " فیش / " + out.total);
      return out;
    }catch(e){
      console.error("importTallyText:", e.message);
      out.error = "خواندن فایل ناموفق بود";
      return out;
    }
  }

  /* واگرد یک دسته ورود فایل */
  undoTallyImport(jid, batch){
    try{
      const imp = (this.tally.imports || {})[jid];
      const b = imp && imp.batches && imp.batches[batch];
      if(!b) return { ok: false, error: "این ورود پیدا نشد" };
      const days = (this.tally.days || {})[jid] || {};
      for(const day of Object.keys(b.days || {})){
        const d = days[day];
        if(!d) continue;
        d.count -= (b.days[day].count || 0);
        d.total = Math.round((d.total - (b.days[day].total || 0)) * 100) / 100;
        if(d.count <= 0 || d.total <= 0) delete days[day];
        else days[day] = d;
      }
      const counted = this.tally.counted || {};
      for(const id of Object.keys(counted)) if(counted[id] && counted[id].batch === batch) delete counted[id];
      delete imp.batches[batch];
      if(!Object.keys(imp.batches).length) delete this.tally.imports[jid];
      const rest = Object.values(counted).filter(c => c && c.g === jid);
      if(rest.length){
        rest.sort((a, b2) => (b2.ts || 0) - (a.ts || 0));
        this.tally.last[jid] = { ts: rest[0].ts, amount: rest[0].amount };
      }else delete this.tally.last[jid];
      this.saveTally(true);
      this.broadcast({ type: "tally", tally: this.getTallyForPanel() });
      return { ok: true, data: this.getTallyForPanel(), available: tallyAvailable(this) };
    }catch(e){
      console.error("undoTallyImport:", e.message);
      return { ok: false, error: "واگرد ناموفق بود" };
    }
  }

  /* ---------- v33.5: راپورت روزانه PDF ---------- */
  tallyReportCfg(){
    const c = this.tallyCfg || {};
    const t = String(c.reportTime || "");
    return {
      enabled: c.reportEnabled !== false,
      time: /^\d{1,2}:\d{2}$/.test(t) ? t : "00:05",
      lastDay: c.lastReportDay || ""
    };
  }

  /* ردیف‌های شمارش‌شده‌ی یک گروه در یک روز */
  tallyDayRows(jid, day){
    const out = [];
    const c = this.tally.counted || {};
    for(const id of Object.keys(c)){
      const r = c[id];
      if(!r || r.g !== jid) continue;
      const d = r.day || tallyDayKey(r.ts);
      if(d !== day) continue;
      out.push({ ts: r.ts, amount: Number(r.amount) || 0, from: r.from || "" });
    }
    out.sort((a, b) => (a.ts || 0) - (b.ts || 0));
    return out;
  }

  /* همه‌ی ردیف‌های یک گروه (کل تاریخچه) */
  tallyAllRows(jid){
    const out = [];
    const c = this.tally.counted || {};
    for(const id of Object.keys(c)){
      const r = c[id];
      if(!r || r.g !== jid) continue;
      out.push({ ts: r.ts, amount: Number(r.amount) || 0, day: r.day || tallyDayKey(r.ts), from: r.from || "" });
    }
    out.sort((a, b) => (a.ts || 0) - (b.ts || 0));
    return out;
  }

  /* v35: یک PDF برای همه‌ی گروه‌های انتخاب‌شده — همان قالب PDF دکمه‌ی دانلود —
     و یک‌بار به چت خودِ ربات (Message Yourself) فرستاده می‌شود. */
  async sendTallyReports(day){
    const res = { ok: false, day: String(day || ""), sent: 0, groups: [], error: "" };
    try{
      if(!this.sock){ res.error = "ربات وصل نیست"; return res; }
      const self = selfJidCandidates(this)[0] || (this.sock.user && this.sock.user.id);
      if(!self){ res.error = "چت خود پیدا نشد"; return res; }
      const sections = [];
      for(const g of (this.tallyCfg.groups || [])){
        const rows = this.tallyDayRows(g.jid, res.day);
        const name = g.name || this.groupNameOf(g.jid) || "گروه";
        sections.push({ groupName: name, rows, fromDay: res.day, toDay: res.day });
        res.groups.push({ jid: g.jid, name, count: rows.length, total: rows.reduce((a, b) => a + (Number(b.amount) || 0), 0) });
      }
      if(!sections.length){ res.error = "گروهی برای شمارش انتخاب نشده"; return res; }
      const records = sections.reduce((a, b) => a + b.rows.length, 0);
      if(!records){ res.error = "برای این روز فیلمی شمرده نشده"; return res; }
      const buf = await buildGroupLedgerPdf({ sections });
      await this.sock.sendMessage(self, {
        document: buf,
        mimetype: "application/pdf",
        fileName: "report-" + res.day + ".pdf"
      });
      res.sent = 1;
      res.ok = true;
      return res;
    }catch(e){
      console.error("sendTallyReports:", e.message);
      res.error = "ارسال گزارش ناموفق بود";
      return res;
    }
  }

  getTallyForPanel(){
    const today = tallyNow();
    const out = { groups: [], totals: { count: 0, total: 0 }, today: { count: 0, total: 0 }, todayKey: today, enabled: this.tallyEnabled() };
    for(const g of (this.tallyCfg.groups || [])){
      const days = (this.tally.days || {})[g.jid] || {};
      let count = 0, total = 0;
      for(const k of Object.keys(days)){
        count += days[k].count || 0;
        total += days[k].total || 0;
      }
      const t = days[today] || { count: 0, total: 0 };
      const last = (this.tally.last || {})[g.jid] || null;
      const impB = ((this.tally.imports || {})[g.jid] || {}).batches || {};
      let importCount = 0, importTotal = 0, importBatch = "", importAt = 0;
      for(const bid of Object.keys(impB)){
        const b = impB[bid] || {};
        importCount += b.count || 0;
        importTotal += b.total || 0;
        if((b.at || 0) >= importAt){ importAt = b.at || 0; importBatch = bid; }
      }
      out.groups.push({
        jid: g.jid, name: g.name || this.groupNameOf(g.jid) || g.jid,
        count, total: Math.round(total * 100) / 100,
        todayCount: t.count || 0, todayTotal: Math.round((t.total || 0) * 100) / 100,
        lastAt: last ? last.ts : null, lastAmount: last ? last.amount : null,
        importCount, importTotal: Math.round(importTotal * 100) / 100, importBatch, importAt
      });
      out.totals.count += count; out.totals.total += total;
      out.today.count += t.count || 0; out.today.total += t.total || 0;
    }
    out.totals.total = Math.round(out.totals.total * 100) / 100;
    out.today.total = Math.round(out.today.total * 100) / 100;
    return out;
  }

  confirmPublic(){
    this.trimConfirmQueue();
    const contacts = Object.entries(this.confirmCfg.contacts).map(([jid, name]) => ({ jid, name: name || jid.split("@")[0] }));
    const seen = new Set(contacts.map(c => c.jid));
    for(const r of this.receipts.list){
      const jid = r.sender + "@s.whatsapp.net";
      if(!seen.has(jid)){ contacts.push({ jid, name: r.sender, fromReceipts: true }); seen.add(jid); }
    }
    const queue = Object.values(this.confirmCfg.queue);
    return {
      enabled: this.confirmCfg.enabled,
      ownerJid: this.confirmCfg.ownerJid,
      ownerName: this.confirmCfg.ownerName,
      sourceGroups: this.confirmCfg.sourceGroups,
      verifierGroups: this.confirmCfg.verifierGroups || [],
      verifierGroupSettings: this.confirmCfg.verifierGroupSettings || {},
      pending: queue.filter(q => !q.answered).length,
      queue: queue.slice(-30).reverse().map(q => Object.assign({}, q, {
        senderPhone: q.senderPhone || this.phoneFromMap(q.sender) || null
      })),
      contacts
    };
  }

  /* ---------- QUEUE ---------- */
  enqueueTask(task){
    this.queue.push(task);
    console.log("📋 [" + this.gid.slice(0, 10) + "] صف: " + this.queue.length + " در انتظار");
    this.processQueue();
  }

  async processQueue(){
    if(this.isProcessing) return;
    if(!this.queue.length) return;
    this.isProcessing = true;
    while(this.queue.length){
      const task = this.queue.shift();
      const now = Date.now();
      const timeSinceLast = now - this.lastProcessTime;
      if(timeSinceLast < QUEUE_DELAY_MS) await sleep(QUEUE_DELAY_MS - timeSinceLast);
      try{ await task(); }
      catch(e){ console.error("خطا در صف:", e.message); }
      this.lastProcessTime = Date.now();
    }
    this.isProcessing = false;
  }

  /* ---------- PANEL BROADCAST ---------- */
  broadcast(data){
    const msg = JSON.stringify(data);
    for(const c of this.clients){
      try{ if(c.readyState === WebSocket.OPEN) c.send(msg); }catch(e){}
    }
  }

  statePayload(){
    /* v9.8.2: پنل وضعیت واقعی را می‌بیند — بخشِ قفل‌شده توسط مدیر = تیک خاموش
       (وضعیت ذخیره‌شده کاربر دست‌نخورده می‌ماند؛ پس از آزادسازی همان وضعیت برمی‌گردد) */
    const ov = adminOverrides(this.gid);
    const cfg = Object.assign({}, this.runtimeConfig);
    if(!ov.allowDup) cfg.enabled = false;
    const confirm = this.confirmPublic();
    if(!ov.allowConfirm) confirm.enabled = false;
    return {
      type: "state",
      state: this.connectionState, qr: this.currentQR, qrImage: this.currentQRImage, botNumber: this.botNumber,
      groups: this.groupsCache, config: cfg,
      confirm: confirm,
      features: featureMap(this.gid),
      models: { text: TEXT_MODEL, vision: VISION_MODEL },
      keys: keyManager.power()
    };
  }

  broadcastState(){
    this.broadcast(this.statePayload());
  }

  /* ---------- WHATSAPP ---------- */
  async connect(){
    if(this.connecting || this.sock) return;
    this.connecting = true;
    this.loggedOut = false;
    this.connectionState = "connecting";
    this.broadcastState();

    try{
      /* v29.3: اگر creds.json نیست، پوشه‌ی نشست از صفر ساخته شود.
         فایل‌های باقی‌مانده‌ی نشست مرده (app-state-sync، device-list، pre-key و…) باعث می‌شوند
         واتساپ درخواست لینک دستگاه جدید را با کد ۴۰۵ رد کند. */
      if(!fs.existsSync(path.join(this.authDir, "creds.json"))){
        try{ if(fs.existsSync(this.authDir)) fs.rmSync(this.authDir, { recursive: true, force: true }); }catch(e){}
      }
      const { state, saveCreds } = await useMultiFileAuthState(this.authDir);

      /* v28.13: نسخه‌ی واتساپ — نسخه‌ی قدیمی‌تر از کف، لینک دستگاه را ۴۰۵ می‌کند */
      let version = null, versionSrc = "";
      try{
        const live = (await fetchLatestWaWebVersion()).version;
        if(live && live.length === 3){ version = live; versionSrc = "live"; }
      }catch(e){
        versionSrc = "fetch-fail:" + String(e.message || "").slice(0, 40);
        const cached = waVersionCached();
        if(cached){ version = cached; versionSrc += "→cache"; }
        console.warn("⚠️ دریافت نسخه واتساپ ناموفق — از نسخه‌ی ذخیره‌شده استفاده می‌شود");
      }
      if(version && versionSrc === "live") waVersionRemember(version);
      const envVersion = waVersionFromEnv();
      if(envVersion){ version = envVersion; versionSrc = "env"; }
      if(!version || waVersionCmp(version, WA_VERSION_FLOOR) < 0){
        console.warn("⚠️ نسخه واتساپ " + (version ? version.join(".") : "?") + " قدیمی است — از کف " + WA_VERSION_FLOOR.join(".") + " استفاده می‌شود");
        version = WA_VERSION_FLOOR.slice();
        versionSrc = (versionSrc ? versionSrc + "→floor" : "floor");
      }
      this.waVersion = version.join(".");
      this.waVersionSrc = versionSrc;

      const sock = makeWASocket({
        version,
        logger: pino({ level: "silent" }),
        printQRInTerminal: false,
        auth: state,
        /* v28.12: امضای مرورگر واقعی — نسخه‌های ساختگی باعث رد شدن لینک دستگاه (405) می‌شوند */
        browser: (() => { try{ return Browsers.ubuntu("Chrome"); }catch(e){ return ["Ubuntu","Chrome","22.04.4"]; } })(),
        markOnlineOnConnect: false,
        syncFullHistory: false
      });
      this.sock = sock;
      this.bindSocket(sock, saveCreds);
    }catch(e){
      console.error("خطای اتصال [" + this.gid.slice(0, 10) + "]:", e.message);
      this.sock = null;
      this.connecting = false;
      this.connectionState = "disconnected";
      this.broadcastState();
    }
  }

  bindSocket(sock, saveCreds){
    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if(qr){
        this.currentQR = qr;
        this.connectionState = "qr";
        try{ this.currentQRImage = await QRCode.toDataURL(qr, { margin: 2, width: 320 }); }
        catch(e){ this.currentQRImage = null; }
        this.broadcastState();
        console.log("📱 [" + this.gid.slice(0, 10) + "] QR جدید");
      }

      if(connection === "open"){
        this.connecting = false;
        this.connectionState = "connected";
        this.currentQR = null; this.currentQRImage = null;
        this.failCount = 0; /* v29.1: اتصال برقرار شد — شمارنده‌ی شکست صفر */
        this.pairBlockCount = 0;
        this.botJid = sock.user.id;
        this.botNumber = this.botJid.split(":")[0].split("@")[0];
        console.log("✅ [" + this.gid.slice(0, 10) + "] متصل شد | شماره:", this.botNumber);

        try{ await ensureModels(); }catch(e){ console.error("detectModels:", e.message); }
        try{ await this.fetchGroups(); console.log("📋", this.groupsCache.length, "گروه"); }catch(e){}
        this.broadcastState();
        scheduleBackup(this.gid);
      }

      if(connection === "close"){
        const code = new Boom(lastDisconnect?.error)?.output?.statusCode;
        const loggedOut = code === DisconnectReason.loggedOut;
        this.sock = null;
        this.connecting = false;
        this.connectionState = "disconnected";
        this.broadcastState();
        this.lastCode = (code === undefined ? null : Number(code));
        this.lastErrorMsg = String(lastDisconnect?.error?.message || "").slice(0, 200);
        this.lastCloseAt = Date.now();
        console.log("❌ [" + this.gid.slice(0, 10) + "] قطع. کد:", code);

        /* v29.1: شمارنده‌ی شکست پشت‌سرهم */
        this.failCount = (this.failCount || 0) + 1;
        const nCode = Number(code);

        const hasCreds = fs.existsSync(path.join(this.authDir, "creds.json"));

        /* v32.1: 401 بدون creds یعنی واتساپ «لینک دستگاه جدید» را رد کرده، نه خروج واقعی.
           قبلاً نشست پاک می‌شد و اتصال کلاً متوقف می‌ماند → کاربر در حالت «قطع» گیر می‌کرد
           و هر تلاش، QR تازه و کلید تازه می‌ساخت، پس اسکن قبلی هم بی‌اعتبار می‌شد. */
        if(loggedOut && !hasCreds){
          this.pairBlockCount = (this.pairBlockCount || 0) + 1;
          const wait = WA_PAIR_STEPS[Math.min(this.pairBlockCount - 1, WA_PAIR_STEPS.length - 1)] + Math.floor(Math.random() * 15000);
          console.log("🚫 [" + this.gid.slice(0, 10) + "] واتساپ لینک دستگاه جدید را رد کرد (401) — تلاش بعدی " + Math.round(wait / 1000) + " ثانیه دیگر (نوبت " + this.pairBlockCount + "). دستگاه‌های قدیمیِ گوشی را بردار.");
          setTimeout(() => this.connect().catch(() => {}), wait);
          return;
        }

        if(loggedOut){
          this.loggedOut = true;
          this.failCount = 0;
          try{ if(fs.existsSync(this.authDir)) fs.rmSync(this.authDir, { recursive: true, force: true }); }catch(e){}
          console.log("🚪 [" + this.gid.slice(0, 10) + "] نشست از واتساپ حذف شد — نیازمند QR جدید");
          return;
        }

        /* v29.2: حالت «اتصال دستگاه جدید» (بدون creds) — واتساپ لینک دستگاه تازه را رد می‌کند.
           تلاش پشت‌سرهم فقط بلاک را طولانی‌تر می‌کند، پس نیم‌ساعت صبر می‌کنیم. */
        if(!hasCreds && WA_DEAD_CODES.includes(nCode)){
          /* v28.9: انتظار پله‌ای، نه ۳۰ دقیقه‌ی ثابت — کاربر نباید نیم‌ساعت بدون QR بماند */
          this.pairBlockCount = (this.pairBlockCount || 0) + 1;
          const wait = WA_PAIR_STEPS[Math.min(this.pairBlockCount - 1, WA_PAIR_STEPS.length - 1)] + Math.floor(Math.random() * 15000);
          console.log("🚫 [" + this.gid.slice(0, 10) + "] واتساپ اتصال دستگاه جدید را رد کرد (کد " + nCode + ") — تلاش بعدی " + Math.round(wait / 1000) + " ثانیه دیگر (نوبت " + this.pairBlockCount + "). از گوشی، دستگاه‌های قدیمیِ لینک‌شده را بردار.");
          setTimeout(() => this.connect().catch(() => {}), wait);
          return;
        }

        /* v29.1: نشست مرده — پاک شود تا پنل QR تازه بدهد، نه حلقه‌ی بی‌پایان */
        if(WA_DEAD_CODES.includes(nCode) && this.failCount >= WA_DEAD_AFTER){
          console.log("🧹 [" + this.gid.slice(0, 10) + "] " + this.failCount + " شکست پشت‌سرهم با کد " + nCode + " — نشست مرده، پاک می‌شود و QR تازه لازم است");
          this.resetDeadSession().catch(() => {});
          return;
        }

        /* v29.1: عقب‌نشینی پله‌ای + کمی تصادف — واتساپ را با تلاش پشت‌سرهم آزار نمی‌دهیم */
        const step = WA_BACKOFF[Math.min(this.failCount - 1, WA_BACKOFF.length - 1)];
        const delay = step + Math.floor(Math.random() * 1500);
        console.log("⏳ [" + this.gid.slice(0, 10) + "] تلاش دوباره تا " + Math.round(delay / 1000) + " ثانیه (شکست پشت‌سرهم: " + this.failCount + ")");
        setTimeout(() => this.connect().catch(() => {}), delay);
      }
    });

    sock.ev.on("messages.upsert", async ({ messages, type }) => {
      /* ری‌اکشن‌ها گاهی با type=append می‌آیند — برای ری‌اکشن و کش مخاطبین هر دو نوع پردازش می‌شود */
      if(type !== "notify" && type !== "append") return;

      for(const msg of messages){
        try{
          const rJid = msg.key.remoteJid || "";

          /* کش مخاطبین — شامل jidهای @lid (واتساپ جدید) */
          if((rJid.endsWith("@s.whatsapp.net") || rJid.endsWith("@lid")) && !msg.key.fromMe){
            const known = this.confirmCfg.contacts[rJid];
            if(!known || (msg.pushName && msg.pushName !== known)){
              this.confirmCfg.contacts[rJid] = msg.pushName || known || "";
              this.saveConfirm();
            }
          }

          /* v26: یادگیری نقشه LID → شماره واقعی از پیام‌های ورودی (برای نمایش شماره در تنظیمات گروه) */
          this.learnLidPn(msg);

          /* v25: کش نام اعضای گروه — فقط برای نمایش در تنظیمات گروه تأیید کننده */
          if(rJid.endsWith("@g.us") && msg.key.participant && msg.pushName && !msg.key.fromMe){
            if(!this.confirmCfg.memberNames) this.confirmCfg.memberNames = {};
            if(this.confirmCfg.memberNames[msg.key.participant] !== msg.pushName){
              this.confirmCfg.memberNames[msg.key.participant] = msg.pushName;
              this.saveConfirm();
            }
          }

          /* ری‌اکشن روی فیش فورواردشده → انتقال به گروه
             (شناسایی فقط با id پیام ردیابی‌شده — چنین id فقط در چت تأیید کننده وجود دارد) */
          const rMsg = msg.message?.reactionMessage;
          /* v9.8.8: ری‌اکشن از چت شخصی تأیید کننده یا از هر عضو گروه تأیید کننده */
          if(rMsg && rMsg.text && !rJid.endsWith("@broadcast") && !msg.key.fromMe){
            const vGroup = rJid.endsWith("@g.us")
              ? (this.confirmCfg.verifierGroups || []).find(v => v.jid === rJid) : null;
            const inVerifierGroup = !!vGroup;
            const entry = this.confirmCfg.queue[rMsg.key?.id];
            /* v25: محدودیت اعضا — اگر گروه روی «اعضای انتخاب‌شده» باشد، فقط ری‌اکشن همان اعضا قبول می‌شود */
            const reactorJid = msg.key.participant || rJid;
            let reactorAllowed = true;
            if(inVerifierGroup){
              const vSet = (this.confirmCfg.verifierGroupSettings || {})[rJid];
              if(vSet && vSet.mode === "selected"){
                reactorAllowed = (vSet.reactors || []).some(x => sameNum(x, reactorJid));
              }
            }
            if(entry && inVerifierGroup && !reactorAllowed){
              console.log("🚫 تایید: ری‌اکشن این عضو پذیرفته نیست — نادیده گرفته شد | گروه:", vGroup.name || rJid, "| عضو:", reactorJid.split("@")[0].split(":")[0]);
            }
            if(entry && reactorAllowed && (inVerifierGroup || !rJid.endsWith("@g.us"))){
              entry.answered = true;
              entry.answer = rMsg.text;
              entry.answeredBy = msg.key.participant || rJid;
              this.saveConfirm();
              try{
                await sock.sendMessage(entry.origJid, {
                  react: {
                    text: rMsg.text,
                    key: {
                      remoteJid: entry.origJid,
                      id: entry.origId,
                      fromMe: false,
                      participant: entry.participant || undefined
                    }
                  }
                });
                console.log("✅ تایید: تأیید کننده ری‌اکشن زد", rMsg.text, "→ گروه:", entry.group);
              }catch(e){ console.error("انتقال ری‌اکشن:", e.message); }
              this.broadcastState();
            }
          }

          /* v27: ریپلای روی فیش فورواردشده → همان ریپلای در گروه فرستنده (ریپلای روی همان فیش) */
          const qCtx = msg.message?.extendedTextMessage?.contextInfo
            || msg.message?.imageMessage?.contextInfo
            || msg.message?.videoMessage?.contextInfo
            || msg.message?.documentMessage?.contextInfo
            || msg.message?.audioMessage?.contextInfo;
          const quotedId = qCtx?.stanzaId;
          if(quotedId && !msg.key.fromMe && !rJid.endsWith("@broadcast")){
            const qEntry = this.confirmCfg.queue[quotedId];
            const qText = String(
              msg.message?.conversation
              || msg.message?.extendedTextMessage?.text
              || msg.message?.imageMessage?.caption
              || msg.message?.videoMessage?.caption
              || msg.message?.documentMessage?.caption
              || ""
            ).trim();
            if(qEntry && qText){
              if(!Array.isArray(qEntry.replyIds)) qEntry.replyIds = [];
              const qMsgId = msg.key.id || "";
              if(!qMsgId || !qEntry.replyIds.includes(qMsgId)){
                const qVGroup = rJid.endsWith("@g.us")
                  ? (this.confirmCfg.verifierGroups || []).find(v => v.jid === rJid) : null;
                const qOwnerPn = this.confirmCfg.ownerJid ? (this.confirmCfg.lidPn || {})[rJid] : null;
                const qIsOwnerChat = !!this.confirmCfg.ownerJid &&
                  (this.confirmCfg.ownerJid === rJid || sameNum(this.confirmCfg.ownerJid, rJid) || sameNum(this.confirmCfg.ownerJid, qOwnerPn));
                const qReplierJid = msg.key.participant || rJid;
                let qAllowed = true;
                if(qVGroup){
                  const qSet = (this.confirmCfg.verifierGroupSettings || {})[rJid];
                  if(qSet && qSet.mode === "selected"){
                    qAllowed = (qSet.reactors || []).some(x => sameNum(x, qReplierJid));
                  }
                }
                if((qVGroup || qIsOwnerChat) && qAllowed){
                  const qName = msg.pushName || (this.confirmCfg.memberNames || {})[qReplierJid] || "";
                  try{
                    await sock.sendMessage(qEntry.origJid, { text: qText }, {
                      quoted: buildQuoted({
                        remoteJid: qEntry.origJid, id: qEntry.origId, fromMe: false,
                        participant: qEntry.participant || undefined
                      }, qEntry.preview || "🧾 فیش")
                    });
                    if(qMsgId) qEntry.replyIds.push(qMsgId);
                    if(qEntry.replyIds.length > 20) qEntry.replyIds = qEntry.replyIds.slice(-20);
                    if(!Array.isArray(qEntry.replies)) qEntry.replies = [];
                    qEntry.replies.push({ text: qText, by: qName || qReplierJid.split("@")[0].split(":")[0], jid: qReplierJid, ts: Date.now() });
                    if(qEntry.replies.length > 10) qEntry.replies = qEntry.replies.slice(-10);
                    this.saveConfirm();
                    this.broadcastState();
                    console.log("↩️ تایید: ریپلای تأیید کننده به گروه فرستنده منتقل شد | گروه:", qEntry.group, "| از:", qName || qReplierJid.split("@")[0].split(":")[0]);
                  }catch(e){ console.error("انتقال ریپلای:", e.message); }
                }else if(qVGroup || qIsOwnerChat){
                  console.log("🚫 تایید: ریپلای این عضو پذیرفته نیست — نادیده گرفته شد | عضو:", qReplierJid.split("@")[0].split(":")[0]);
                }
              }
            }
          }

          /* از اینجا به بعد فقط پیام‌های جدید (notify) */
          /* v33: حساب فیش گروه‌ها — مستقل از بقیه‌ی قابلیت‌ها، فقط گروه‌های انتخاب‌شده */
          if(rJid.endsWith("@g.us") && !msg.key.fromMe && this.tallyGroup(rJid)){
            try{
              const tReact = (msg.message || {}).reactionMessage;
              const tCtx = (msg.message || {}).extendedTextMessage?.contextInfo
                || (msg.message || {}).imageMessage?.contextInfo
                || (msg.message || {}).videoMessage?.contextInfo
                || (msg.message || {}).documentMessage?.contextInfo
                || (msg.message || {}).audioMessage?.contextInfo;
              const tQuoted = tCtx?.stanzaId;
              const tText = String(
                (msg.message || {}).conversation
                || (msg.message || {}).extendedTextMessage?.text
                || (msg.message || {}).imageMessage?.caption
                || (msg.message || {}).documentMessage?.caption
                || ""
              ).trim();
              if(tReact){
                this.tallyNoteReaction(rJid, msg);
              }else if(tQuoted && tText){
                this.tallyNoteReply(rJid, tQuoted, tText, msg.key.participant || rJid);
              }else if(type === "notify"){
                const tType = getMessageType(msg);
                if(tType === "image" || tType === "pdf" || tType === "document") this.tallyNoteMedia(rJid, msg);
              }
            }catch(e){ console.error("tally hook:", e.message); }
          }

          if(type !== "notify") continue;

          /* v10.2: کنترل پلن — پلن منقضی → ربات کاملاً غیرفعال */
          const baseGid = this.gid; /* رفع باگ: baseGid تعریف نشده بود و پردازش هر پیام تصویری خطا می‌داد */
          const pInfo = planInfo(baseGid);
          if(pInfo.expired) continue;

          /* جریان واسطه تایید فیش — مستقل از ربات اصلی */
          const hasVerifierTarget = (this.confirmCfg.ownerJid || (this.confirmCfg.verifierGroups || []).length > 0);
          const isVerifierGroupJid = (this.confirmCfg.verifierGroups || []).some(v => v.jid === rJid);
          if(this.confirmCfg.enabled && hasVerifierTarget && rJid.endsWith("@g.us") && !msg.key.fromMe){
            if(!isVerifierGroupJid && this.confirmCfg.sourceGroups.some(g => g.jid === rJid)){
              const cType = getMessageType(msg);
              if(cType === "image" || cType === "pdf"){
                const senderJidC = msg.key.participant || rJid;
                const senderNumC = senderJidC.split("@")[0].split(":")[0];
                if(!usageBump(baseGid)){
                  console.log("⛔ [" + this.gid.slice(0, 10) + "] اشتراک " + planLabel(pInfo.months, pInfo.days) + " منقضی است — فیش نادیده گرفته شد");
                  continue;
                }
                console.log("📩 [" + this.gid.slice(0, 10) + "] تایید: ورودی از", senderNumC, "| گروه:", this.groupNameOf(rJid) || rJid);
                this.enqueueTask(() => this.processConfirmTask(msg, cType));
              }
            }
          }

          if(!rJid.endsWith("@g.us")) continue;
          if(msg.key.fromMe) continue;
          if(!this.runtimeConfig.enabled) continue;
          /* v10.2.1: هیچ گروهی انتخاب نشده = ربات در هیچ گروهی کار نمی‌کند (قبلاً: خالی = همه گروه‌ها) */
          if(!this.runtimeConfig.targetGroups.some(t => t.jid === msg.key.remoteJid)) continue;

          const msgType = getMessageType(msg);
          const senderJid = msg.key.participant || msg.key.remoteJid;
          const senderNumber = senderJid.split("@")[0].split(":")[0];

          if(this.runtimeConfig.allowedNumbers.length > 0 &&
             !this.runtimeConfig.allowedNumbers.includes(senderNumber)) continue;

          if(msgType !== "image" && msgType !== "pdf") continue;

          if(!usageBump(baseGid)){
            console.log("⛔ [" + this.gid.slice(0, 10) + "] اشتراک " + planLabel(pInfo.months, pInfo.days) + " منقضی است — فیش نادیده گرفته شد");
            continue;
          }
          console.log("📥 [" + this.gid.slice(0, 10) + "] ورودی از:", senderNumber, "| نوع:", msgType);
          this.enqueueTask(() => this.processReceiptTask(msg, msgType, senderNumber));

        }catch(err){
          console.error("❌ خطا:", err.message);
        }
      }
    });

    sock.ev.on("groups.update", async () => {
      try{ await this.fetchGroups(); this.broadcastState(); }catch(e){}
    });
    sock.ev.on("group-participants.update", async () => {
      try{ await this.fetchGroups(); this.broadcastState(); }catch(e){}
    });
  }

  async fetchGroups(){
    if(!this.sock || this.connectionState !== "connected") return;
    const chats = await this.sock.groupFetchAllParticipating();
    const list = Object.keys(chats).map(jid => ({
      jid, name: chats[jid].subject,
      participants: chats[jid].participants?.length || 0
    }));
    list.sort((a, b) => a.name.localeCompare(b.name));
    this.groupsCache = list;
  }

  /* v26: نگاشت LID → شماره واقعی از کلیدهای پیام (senderPn / participantPn / remoteJidAlt) */
  learnLidPn(msg){
    try{
      if(!this.confirmCfg.lidPn) this.confirmCfg.lidPn = {};
      const k = (msg && msg.key) || {};
      const pairs = [
        [k.senderLid, k.senderPn], [k.participantLid, k.participantPn],
        [k.participant, k.participantPn], [k.remoteJid, k.remoteJidAlt]
      ];
      let changed = false;
      for(const [l, pn] of pairs){
        if(!l || !pn) continue;
        const L = String(l).split(":")[0], P = String(pn).split(":")[0];
        if(!L.endsWith("@lid")) continue;
        if(!P || P.endsWith("@lid")) continue;
        const key = L.split("@")[0];
        if(!/^\d+$/.test(key)) continue;
        if(this.confirmCfg.lidPn[key] !== P){ this.confirmCfg.lidPn[key] = P; changed = true; }
      }
      if(changed) this.saveConfirm();
    }catch(e){}
  }

  /* v28.1: شماره واقعی فرستنده برای نمایش در پنل (به جای LID ۱۵ رقمی)
     اولویت: شماره داخل خود پیام → نقشه یادگرفته‌شده → lidMapping واتساپ */
  async resolveSenderPhone(jidOrNumber, msgKey){
    try{
      const raw = String(jidOrNumber || "").trim();
      if(!raw) return "";
      const bareOf = v => String(v || "").split(":")[0].split("@")[0];
      const bare = bareOf(raw);
      if(!/^\d+$/.test(bare)) return "";
      const k = msgKey || {};
      const clean = v => String(v || "").split(":")[0].split("@")[0];
      const isDigits = v => /^\d+$/.test(v);
      const keyLids = [k.senderLid, k.participantLid, k.participant, k.remoteJid]
        .filter(v => v && String(v).endsWith("@lid"))
        .map(bareOf);
      if(!this.confirmCfg.lidPn) this.confirmCfg.lidPn = {};
      const map = this.confirmCfg.lidPn;
      const rawIsLid = String(raw).includes("@lid") || keyLids.indexOf(bare) !== -1;
      /* شناسه اصلاً LID نیست و در نقشه هم نیست → خودش شماره است */
      if(!rawIsLid && !map[bare]) return bare;
      /* ۱) شماره واقعی که همراه همین پیام آمده (senderPn / participantPn) */
      const pns = rawIsLid ? [k.senderPn, k.participantPn]
        .filter(v => v && !String(v).endsWith("@lid"))
        .map(clean)
        .filter(isDigits) : [];
      if(pns.length){ map[bare] = pns[0]; this.saveConfirm(); return pns[0]; }
      /* ۲) نقشه‌ای که از پیام‌های قبلی یاد گرفته‌ایم */
      if(map[bare] && isDigits(clean(map[bare]))) return clean(map[bare]);
      /* ۳) پرسیدن از خود واتساپ */
      try{
        const lm = this.sock && this.sock.signalRepository && this.sock.signalRepository.lidMapping;
        if(lm && lm.getPNForLID){
          const pn = await lm.getPNForLID(bare + "@lid");
          if(pn && !String(pn).endsWith("@lid")){
            const P = clean(pn);
            if(isDigits(P)){ map[bare] = P; this.saveConfirm(); return P; }
          }
        }
      }catch(e){}
      return "";
    }catch(e){ return ""; }
  }

  /* شماره ذخیره‌شده برای فیش‌های قدیمی که فقط LID داشتند */
  phoneFromMap(id){
    try{
      const bare = String(id || "").split(":")[0].split("@")[0];
      const map = (this.confirmCfg && this.confirmCfg.lidPn) || {};
      const p = map[bare];
      if(!p) return "";
      const P = String(p).split(":")[0].split("@")[0];
      return /^\d+$/.test(P) ? P : "";
    }catch(e){ return ""; }
  }

  groupNameOf(jid){
    const g = this.groupsCache.find(x => x.jid === jid);
    return g ? g.name : "";
  }

  /* v21.3: خطا در گروه اعلام نمی‌شود — فقط به شماره‌ی متصل (چت با خود) */
  async notifySelfError(msg, detail){
    const info = [];
    try{
      const gName = this.groupNameOf(msg.key.remoteJid) || msg.key.remoteJid;
      if(gName) info.push("گروه: " + gName);
    }catch(e){}
    try{
      /* v21.6: اگر فرستنده با LID آمده، شماره واقعی را از نقشه LID بگیر */
      const raw = String(msg.key.participant || msg.key.remoteJid || "");
      const bare = raw.split(":")[0];
      let num = bare.split("@")[0];
      if(bare.includes("@lid")){
        let pn = null;
        try{
          const lm = this.sock && this.sock.signalRepository && this.sock.signalRepository.lidMapping;
          if(lm && lm.getPNForLID) pn = await lm.getPNForLID(bare);
        }catch(e){ pn = null; }
        num = pn ? String(pn).split("@")[0].split(":")[0] : "";
      }
      info.push("شماره: " + (num || "نامشخص"));
    }catch(e){}
    if(detail) info.push(detail);
    const text = info.length ? MSG_ERROR_OWNER + "\n" + info.join(" · ") : MSG_ERROR_OWNER;

    if(!this.sock){ console.error("✖ ارسال به خود: سوکت آماده نیست"); return false; }
    const su = this.sock.user || {};
    console.log("🧭 شناسه‌های خود:", JSON.stringify({ id: su.id || null, lid: su.lid || null, botNumber: this.botNumber || null }));

    const candidates = selfJidCandidates(this);
    if(!candidates.length){ console.error("✖ ارسال به خود: هیچ شناسه‌ای پیدا نشد"); return false; }

    for(const jid of candidates){
      try{
        const sent = await this.sock.sendMessage(jid, { text });
        console.log("📩 خطا به خود ارسال شد | jid:", jid, "| id:", (sent && sent.key && sent.key.id) || "-");
        return true;
      }catch(e){
        console.error("✖ ارسال به خود ناموفق | jid:", jid, "| خطا:", (e && e.message) || e);
      }
    }
    console.error("✖ ارسال به خود: همه‌ی مسیرها ناموفق بودند");
    return false;
  }

  async sendReaction(msg, emoji){
    try{
      await this.sock.sendMessage(msg.key.remoteJid, {
        react: { text: emoji, key: msg.key }
      });
      return true;
    }catch(e){ return false; }
  }

  /* ---------- RECEIPT PIPELINE ---------- */
  async handleReceipt(imageData, senderNumber, source = "image", msgKey = null, senderJid = null){
    const ev = { bot: this.gid, source: source, sender: senderNumber }; /* v13.6 سلامت */

    /* ── v18: لایه هش فایل — قطعی‌ترین، قبل از مدل و قبل از راستی‌آزمایی ── */
    const fileHash = (imageData && imageData.hash) || "";
    if(fileHash && this.receiptHashes){
      const hit = this.receiptHashes.get(fileHash);
      if(hit){
        const hd = hit.data || {};
        ev.status = "duplicate"; ev.layer = "filehash"; ev.reason = "same-file-sha256";
        ev.matched = { date: hit.timestamp || 0, tracking: hd.trackingNo || "", amount: hd.amount || "" };
        receiptHealth.record(ev);
        console.log("♻️ فایل تکراری (هش SHA-256) — مدل صدا زده نشد");
        return { status: "duplicate", score: 1, matched: hit, layer: "filehash", verified: "فایل یکسان (SHA-256)" };
      }
    }

    let info;
    try{
      info = await extractReceiptInfo(imageData);
      if(info._visionMeta) ev.read = info._visionMeta;
    }catch(e){
      console.error("extractReceiptInfo نهایی:", e.message);
      ev.status = "error"; ev.error = String(e.message || "").slice(0, 200);
      receiptHealth.record(ev);
      return { status: "error", message: source === "pdf" ? MSG_PDF_ERROR : MSG_ERROR };
    }

    if(info.isReceipt === false){
      ev.status = "not_receipt";
      receiptHealth.record(ev);
      return { status: "not_receipt", message: MSG_NOT_RECEIPT };
    }
    ev.bank = info.bankKey || "";
    ev.amount = info.amount || "";
    ev.currency = info.currency || "";

    const dup = findDuplicateByVision(this.receipts.list, info);

    if(dup){
      /* ── راستی‌آزمایی دومرحله‌ای: پیش از اعلام قطعی، یک خواندن مستقل دیگر ── */
      console.log("🔁 کاندید تکراری (لایه " + dup.layer + ") — راستی‌آزمایی با خواندن دوم...");
      let verdict = { confirmed: false, reason: "خواندن دوم انجام نشد" };
      try{
        const info2 = await extractReceiptInfo(imageData);
        if(info2._visionMeta) ev.read2 = info2._visionMeta;
        verdict = verifyDuplicateDecision(info, info2, dup.record, dup.layer);
        /* دقت ثبت: کدهای جاافتاده از خواندن دوم پر می‌شوند (فقط فیلدهای خالی) */
        if(info2 && info2.isReceipt !== false){
          for(const k of ["trackingNo", "receiptNo", "referenceCode"]){
            if(!normalizeText(info[k]) && normalizeText(info2[k])) info[k] = info2[k];
          }
        }
      }catch(e){
        verdict = { confirmed: false, reason: "خطا در خواندن دوم: " + e.message };
      }
      if(verdict.confirmed){
        console.log("✅ تکراری تأییدشده: " + verdict.reason);
        const rd = dup.record || {}, rdd = rd.data || {};
        ev.status = "duplicate"; ev.layer = dup.layer; ev.reason = verdict.reason;
        ev.matched = { date: rd.timestamp || 0, tracking: rdd.trackingNo || "", amount: rdd.amount || "" };
        receiptHealth.record(ev);
        return { status: "duplicate", score: dup.score, matched: dup.record, layer: dup.layer, verified: verdict.reason };
      }
      ev.dupRejected = verdict.reason || "";
      console.log("🛡 تکراری تأیید نشد → ثبت فیش جدید (" + verdict.reason + ")");
      /* تأیید نشد → فیش واقعی است؛ ادامه به ذخیره */
    }

    const id = "rc_" + Date.now() + "_" + Math.random().toString(36).slice(2, 7);
    const senderPhone = await this.resolveSenderPhone(senderJid || senderNumber, msgKey);
    const record = { id, data: info, sender: senderNumber, senderPhone: senderPhone || null, timestamp: Date.now(), source, msgKey: msgKey || null,
      hash: fileHash || null, hashAlgo: fileHash ? "sha256" : null };
    this.receipts.list.push(record);
    if(fileHash){ try{ this.receiptHashes.set(fileHash, record); }catch(e){} }
    this.saveReceipts(record);
    backupNow(this.gid, "فیش جدید"); /* v33: هر فیش فوراً بکاپ می‌شود */
    this.broadcast({ type: "receipts", receipts: this.getReceiptsForPanel() });
    console.log("✅ فیش جدید ذخیره شد:", id);
    ev.status = "saved"; ev.id = id; ev.tracking = info.trackingNo || "";
    receiptHealth.record(ev);
    return { status: "saved", id };
  }

  /* v22: ثبت دستی فیش از پنل — همان مسیر handleReceipt
     (هش فایل، تشخیص تکراری، راستی‌آزمایی و ذخیره) بدون نیاز به واتساپ */
  async handleManualReceipt(buffer, mimetype, isPdf){
    /* فایل غیرقابل‌خواندن را قبل از مصرف کردیت AI رد کن */
    if(!isPdf && sharp){
      try{ await sharp(buffer).metadata(); }
      catch(e){ return { ok: false, status: "error", error: "این فایل عکس معتبر نیست" }; }
    }
    let media = null;
    try{
      media = isPdf ? await pdfDataFromBuffer(buffer) : await imageDataFromBuffer(buffer, mimetype);
    }catch(e){
      console.error("handleManualReceipt:", e.message);
      return { ok: false, status: "error", error: "خواندن فایل ناموفق بود" };
    }
    if(!media) return { ok: false, status: "error", error: "خواندن فایل ناموفق بود" };

    let r;
    try{
      r = await this.handleReceipt(media, "پنل (دستی)", "manual", null);
    }catch(e){
      console.error("handleManualReceipt:", e.message);
      return { ok: false, status: "error", error: "خطا در پردازش فیش" };
    }
    if(!r) return { ok: false, status: "error", error: "خطا در پردازش فیش" };

    if(r.status === "saved") return { ok: true, status: "saved", id: r.id, message: "فیش ثبت شد" };
    if(r.status === "duplicate"){
      const md = (r.matched && r.matched.data) || {};
      return {
        ok: true, status: "duplicate", message: "این فیش قبلاً ثبت شده است",
        matched: {
          date: (r.matched && r.matched.timestamp) || 0,
          amount: md.amount || "", currency: md.currency || "",
          trackingNo: md.trackingNo || "", layer: r.layer || ""
        }
      };
    }
    if(r.status === "not_receipt")
      return { ok: false, status: "not_receipt", error: "این فایل فیش بانکی به نظر نمی‌رسد" };
    return { ok: false, status: r.status || "error", error: r.message || "خطا در خواندن فیش" };
  }

  async processReceiptTask(msg, msgType, senderNumber){
    if(!adminOverrides(this.gid).allowDup) return; /* بخش قفل است — پردازش متوقف، اتصال واتساپ پابرجا */
    try{
      await this.sendReaction(msg, REACTION_PROCESSING);

      let imageData = null;
      let source = "image";

      if(msgType === "image"){
        imageData = await downloadImage(this.sock, msg);
      }else if(msgType === "pdf"){
        source = "pdf";
        imageData = await downloadPdf(this.sock, msg);
      }

      if(!imageData){
        /* v17: خطای تبدیل/دانلود در سلامت پردازش ثبت شود (قبلاً کور بود) */
        try{ receiptHealth.record({ bot: this.gid, source, sender: senderNumber, status: "error", error: "convert_failed:" + source }); }catch(e){}
        await this.sendReaction(msg, REACTION_ERROR);
        await this.notifySelfError(msg, "تبدیل/دانلود ناموفق: " + source);
        return;
      }

      const result = await this.handleReceipt(imageData, senderNumber, source, msg.key, msg.key.participant || msg.key.remoteJid || null);

      if(result.status === "duplicate"){
        await this.sendReaction(msg, REACTION_DUPLICATE);

        // ---- ریپلای ۱: به پیام فعلی ----
        await this.sock.sendMessage(msg.key.remoteJid, {
          text: MSG_DUPLICATE
        }, { quoted: msg });

        /* v28.4: ریپلای دوم فقط وقتی فیش قبلی در همین چت ثبت شده بود.
           تکراری از گروه دیگر → فقط همان یک پیام، بدون کوت. */
        const prev = result.matched || null;
        const prevKey = prev && prev.msgKey;
        const followText = duplicateFollowupText(prev);
        if(followText && prevKey && prevKey.id && sameChat(prevKey.remoteJid, msg.key.remoteJid)){
          try{
            await this.sock.sendMessage(msg.key.remoteJid, { text: followText },
              { quoted: buildQuoted(prevKey, "🧾 فیش قبلی") });
            console.log("📤 ریپلای دوم: روی فیش قبلی همین چت (" + formatDate(prev.timestamp) + ")");
          }catch(e){
            console.error("ریپلای دوم تکراری ناموفق:", e.message);
            try{ await this.sock.sendMessage(msg.key.remoteJid, { text: followText }); }catch(err){}
          }
        }else{
          console.log("📤 تکراری ❌ (بدون ریپلای دوم" + (prevKey && prevKey.id ? " — فیش قبلی در چت دیگر" : " — کلید پیام قبلی موجود نیست") + ")");
        }
      }
      else if(result.status === "not_receipt"){
        /* فیش نبود — بی‌صدا رها کن */
        await this.sendReaction(msg, "");
        console.log("🤫 فیش نبود — نادیده گرفته شد");
      }
      else if(result.status === "saved"){
        await this.sendReaction(msg, REACTION_NEW);
        console.log("📤 فیش جدید ✅");
      }
      else{
        await this.sendReaction(msg, REACTION_ERROR);
        await this.notifySelfError(msg, "پردازش ناموفق" + (result && result.reason ? ": " + result.reason : ""));
      }
    }catch(err){
      console.error("❌ خطا processReceiptTask:", err.message);
      try{ await this.sendReaction(msg, REACTION_ERROR); }catch(e){}
      try{ await this.notifySelfError(msg, "خطای داخلی: " + (err && err.message ? err.message : "")); }catch(e){}
    }
  }

  async processConfirmTask(msg, msgType){
    if(!adminOverrides(this.gid).allowConfirm) return; /* بخش قفل است */
    try{
      const senderJid = msg.key.participant || msg.key.remoteJid;
      const senderNum = senderJid.split("@")[0].split(":")[0];
      /* v28.2: شماره واقعی فرستنده برای نمایش در «فیش‌های در جریان» */
      const senderPhone = await this.resolveSenderPhone(senderJid, msg.key);
      const groupJid = msg.key.remoteJid;
      const gName = this.groupNameOf(groupJid) || groupJid;

      /* 🔍 در حال اسکن */
      try{ await this.sock.sendMessage(groupJid, { react: { text: CONFIRM_SCAN, key: msg.key } }); }catch(e){}

      let imageData = null;
      if(msgType === "image") imageData = await downloadImage(this.sock, msg);
      else imageData = await downloadPdf(this.sock, msg);

      if(!imageData){
        try{ await this.sock.sendMessage(groupJid, { react: { text: "", key: msg.key } }); }catch(e){}
        return;
      }

      let info = null;
      try{ info = await extractReceiptInfo(imageData); }catch(e){ info = null; }

      if(!info || info.isReceipt === false){
        /* فیش نبود — بی‌صدا رها کن */
        try{ await this.sock.sendMessage(groupJid, { react: { text: "", key: msg.key } }); }catch(e){}
        console.log("🤫 تایید: فیش نبود — نادیده گرفته شد");
        return;
      }

      /* فوروارد فایل اصلی به تأیید کننده */
      const raw = await downloadMediaMessage(msg, "buffer", {},
        { logger: pino({ level: "silent" }), reuploadRequest: this.sock.updateMediaMessage });

      /* v9.8.8: مقصدهای تأیید — شماره تأیید کننده + گروه‌های تأیید کننده */
      const targets = [];
      let filteredOut = 0; /* v28: گروه‌هایی که فیلتر نام گیرنده ردشان کرد */
      if(this.confirmCfg.ownerJid) targets.push({ jid: this.confirmCfg.ownerJid, via: "owner" });
      for(const vg of (this.confirmCfg.verifierGroups || [])){
        const vSet = (this.confirmCfg.verifierGroupSettings || {})[vg.jid] || {};
        if(vSet.receiptMode === "name"){
          const wanted = String(vSet.receiptName || "").trim();
          if(wanted && !matchRecipientName(info.receiverName, wanted)){
            filteredOut++;
            console.log("🚫 تایید: نام گیرنده («" + (info.receiverName || "—") + "») با فیلتر گروه («" + wanted + "») نخواند — ارسال نشد");
            continue;
          }
        }
        targets.push({ jid: vg.jid, via: "group", name: vg.name || "" });
      }
      let sentOk = 0;
      for(const t of targets){
        try{
          let sent = null;
          if(msgType === "pdf"){
            sent = await this.sock.sendMessage(t.jid, {
              document: raw, mimetype: "application/pdf", fileName: "receipt.pdf"
            });
          }else{
            const mt = msg.message?.imageMessage?.mimetype || "image/jpeg";
            sent = await this.sock.sendMessage(t.jid, {
              image: raw, mimetype: mt
            });
          }
          if(!sent || !sent.key || !sent.key.id) continue;
          this.confirmCfg.queue[sent.key.id] = {
            origJid: groupJid,
            origId: msg.key.id,
            participant: msg.key.participant || null,
            group: gName,
            sender: senderNum,
            senderPhone: senderPhone || null,
            receiver: info.receiverName || "",
            amount: info.amount || "",
            currency: info.currency || "",
            preview: "🧾 فیش" + (info.amount ? " — " + info.amount + (info.currency ? " " + info.currency : "") : ""),
            ts: Date.now(),
            answered: false,
            answer: "",
            via: t.via,
            viaName: t.name || ""
          };
          sentOk++;
        }catch(e){ console.error("تایید: فوروارد به", t.via, e.message); }
      }
      if(sentOk === 0){
        if(filteredOut > 0 && targets.length === 0){
          /* v28: فیش عمداً ارسال نشد — نام گیرنده با فیلتر گروه نخواند */
          try{ await this.sock.sendMessage(groupJid, { react: { text: "", key: msg.key } }); }catch(e){}
          console.log("🚫 تایید: هیچ گروهی با فیلتر نام گیرنده مطابقت نداشت — فیش ارسال نشد");
          return;
        }
        console.error("تایید: فوروارد ناموفق");
        try{ await this.sock.sendMessage(groupJid, { react: { text: "⚠️", key: msg.key } }); }catch(e){}
        return;
      }
      this.trimConfirmQueue();
      this.saveConfirm();
      this.broadcastState();

      /* ⏫ در انتظار تأیید */
      await this.sock.sendMessage(groupJid, { react: { text: CONFIRM_WAIT, key: msg.key } });
      console.log("📤 تایید: فیش به تأیید کننده فوروارد شد | گروه:", gName);
    }catch(e){
      console.error("processConfirmTask:", e.message);
      try{ await this.sock.sendMessage(msg.key.remoteJid, { react: { text: "⚠️", key: msg.key } }); }catch(err){}
    }
  }

  /* ---------- v29.1: پاک‌سازی نشست مرده (کد ۴۰۵/۴۰۳/۵۰۰) ----------
     نشست محلی و نسخه‌ی ابری پاک می‌شود تا ری‌استارت بعدی نشست مرده را برنگرداند،
     بعد یک اتصال تازه شروع می‌شود که QR می‌دهد. */
  async resetDeadSession(){
    try{
      if(this.sock){ try{ this.sock.end(undefined); }catch(e){} }
      this.sock = null; this.connecting = false;
    }catch(e){}
    try{ if(fs.existsSync(this.authDir)) fs.rmSync(this.authDir, { recursive: true, force: true }); }catch(e){}
    for(const k of Array.from(pushedShaCache.keys())){
      if(k.startsWith("users/" + this.gid + "/auth_info/")) pushedShaCache.delete(k);
    }
    /* نسخه‌ی ابری نشست هم پاک شود */
    if(cloudEnabled()){
      try{
        const treeMap = await ghRemoteTreeSha();
        if(treeMap){
          const paths = Array.from(treeMap.keys()).filter(p => p.startsWith("users/" + this.gid + "/auth_info/"));
          if(paths.length) await ghDeletePaths(paths, "reset dead session: " + this.gid);
        }
      }catch(e){ console.error("reset session cloud:", e.message); }
    }
    this.loggedOut = false;
    this.failCount = 0;
    this.currentQR = null; this.currentQRImage = null;
    this.botJid = null; this.botNumber = null;
    this.connectionState = "qr";
    this.broadcastState();
    console.log("♻️ [" + this.gid.slice(0, 10) + "] نشست پاک شد — منتظر QR تازه");
    setTimeout(() => this.connect().catch(() => {}), 3000);
  }

  /* v32.2: ورود با سشن — نشست آماده جایگزین QR/کد اتصال می‌شود
     خروجی: { ok, state, botNumber } یا { ok:false, error, code } */
  async importSession(raw){
    if(this.importing) throw new Error("یک سشن دیگر همین حالا در حال اتصال است — چند ثانیه بعد دوباره بزن");
    const files = sessionFiles(sessionDecode(raw));
    const bad = sessionCredsError(files["creds.json"]);
    if(bad) throw new Error(bad);

    const phone = String(files["creds.json"].me.id).split(":")[0].split("@")[0];
    this.importing = true;
    try{
      return await this.applySession(files, phone);
    }finally{
      this.importing = false;
    }
  }

  /* نوشتن فایل‌های نشست و اتصال دوباره — بدنه‌ی importSession */
  async applySession(files, phone){
    /* اگر اتصال قبلی در جریان است، کوتاه صبر می‌کنیم تا سوکتش ساخته و بعد بسته شود */
    let guard = 0;
    while(this.connecting && guard < 12000){
      await new Promise(r => setTimeout(r, 250));
      guard += 250;
    }

    /* اتصال فعلی فقط بسته می‌شود — logout نمی‌زنیم تا دستگاه فعلی از واتساپ حذف نشود */
    try{ if(this.sock){ try{ this.sock.end(undefined); }catch(e){} } }catch(e){}
    this.sock = null;
    this.connecting = false;

    try{ if(fs.existsSync(this.authDir)) fs.rmSync(this.authDir, { recursive: true, force: true }); }catch(e){}
    fs.mkdirSync(this.authDir, { recursive: true });
    let written = 0;
    for(const [name, val] of Object.entries(files)){
      try{
        fs.writeFileSync(path.join(this.authDir, name), JSON.stringify(val, sessionReplacer));
        written++;
      }catch(e){ console.error("نوشتن فایل سشن [" + name + "]:", e.message); }
    }
    if(!written) throw new Error("فایل‌های سشن ذخیره نشد — دوباره تلاش کن");

    /* کش هش ابری باطل شود تا نسخه‌ی ابری هم با نشست تازه هم‌گام شود */
    for(const k of Array.from(pushedShaCache.keys())){
      if(k.startsWith("users/" + this.gid + "/auth_info/")) pushedShaCache.delete(k);
    }

    this.loggedOut = false;
    this.failCount = 0;
    this.pairBlockCount = 0;
    this.lastCode = null;
    this.lastErrorMsg = "";
    this.currentQR = null;
    this.currentQRImage = null;
    this.connectionState = "connecting";
    this.broadcastState();
    console.log("📥 [" + this.gid.slice(0, 10) + "] سشن وارد شد — شماره " + phone + " — اتصال...");
    this.connect().catch(() => {});

    const sleep = ms => new Promise(r => setTimeout(r, ms));
    let waited = 0;
    while(waited < 30000 && this.connectionState !== "connected" && this.connectionState !== "disconnected"){
      await sleep(500);
      waited += 500;
    }

    if(this.connectionState === "connected"){
      console.log("✅ [" + this.gid.slice(0, 10) + "] اتصال با سشن برقرار شد | شماره:", this.botNumber || phone);
      return { ok: true, state: "connected", botNumber: this.botNumber || phone };
    }

    if(this.connectionState === "connecting"){
      return { ok: true, state: "connecting", botNumber: phone };
    }

    const code = (this.lastCode === null || this.lastCode === undefined) ? null : Number(this.lastCode);
    let error = "اتصال با این سشن برقرار نشد";
    if(code === 401 || code === 403 || code === 405){
      error = "واتساپ این سشن را قبول نکرد (کد " + code + ") — یا از «دستگاه‌های مرتبط» گوشی حذف شده، یا ربات دیگری همین حالا با همین سشن وصل است. اول ربات مبدأ را قطع کن و دوباره بزن";
    }else if(code === 440){
      error = "همین سشن از جای دیگری وصل است (کد 440) — اول ربات مبدأ را قطع کن، بعد دوباره تلاش کن";
    }else if(code){
      error = "واتساپ اتصال را بست (کد " + code + ")" + (this.lastErrorMsg ? " — " + this.lastErrorMsg : "");
    }
    console.warn("⚠️ [" + this.gid.slice(0, 10) + "] ورود با سشن ناموفق — کد:", code, "|", error);
    return { ok: false, state: this.connectionState, error: error, code: code };
  }

  /* ---------- WHATSAPP LOGOUT ---------- */
  async waLogout(){
    try{
      if(this.sock){ try{ await this.sock.logout(); }catch(e){} }
      this.sock = null;
    }catch(e){}
    try{ if(fs.existsSync(this.authDir)) fs.rmSync(this.authDir, { recursive: true, force: true }); }catch(e){}
    /* sha cache برای فایل‌های نشست این کاربر باطل شود */
    for(const k of pushedShaCache.keys()){
      if(k.startsWith("users/" + this.gid + "/auth_info/")) pushedShaCache.delete(k);
    }
    this.connectionState = "disconnected";
    this.currentQR = null; this.currentQRImage = null;
    this.botJid = null; this.botNumber = null; this.groupsCache = [];
    this.broadcastState();
    setTimeout(() => this.connect().catch(() => {}), 1500);
  }
}

/* ==================================================
   EXPRESS + WS
   ================================================== */

const app = express();
app.use(express.json({ limit: "10mb" }));

/* ==================================================
   ADMIN API — پنل مدیریت مستقل (CORS برای هاست خارجی)
   کنترل دو بخش: فیش تکراری (dup) و فیش به تأیید (confirm)
   ================================================== */
const ADMIN_KEY = process.env.ADMIN_KEY || "Bashir&2000";
const ADMIN_FILE = path.join(DATA_ROOT, "admin.json");
/* v9.8.5: کاربران نام‌کاربری/رمز (بدون گوگل) */
const CRED_FILE = path.join(DATA_ROOT, "credentials.json");
let credentials = { users: {} }; /* uname → { gid, salt, hash, name, createdAt } */
function loadCredentials(){
  try{
    if(fs.existsSync(CRED_FILE)) credentials = JSON.parse(fs.readFileSync(CRED_FILE, "utf8"));
  }catch(e){ console.error("loadCredentials:", e.message); }
}
function saveCredentials(){
  try{
    fs.writeFileSync(CRED_FILE, JSON.stringify(credentials, null, 2));
    if(cloudEnabled() && !cloudBlocked) ghPutFile("credentials.json", CRED_FILE).catch(() => {});
  }catch(e){ console.error("saveCredentials:", e.message); }
}
function hashPass(password, salt){
  return crypto.scryptSync(String(password), salt, 64).toString("hex");
}
function verifyCred(uname, password){
  try{
    const rec = credentials.users[uname];
    if(!rec) return false;
    const h = Buffer.from(hashPass(password, rec.salt), "hex");
    const s = Buffer.from(rec.hash, "hex");
    return h.length === s.length && crypto.timingSafeEqual(h, s);
  }catch(e){ return false; }
}
const loginFails = new Map(); /* v9.8.5: uname → { count, until } — قفل ۱۰ دقیقه بعد از ۵ خطا */
let adminState = { users: {}, defaults: { allowDup: false, allowConfirm: false } };
/* کاربر تازه: هر دو بخش قفل تا مدیر از پنل فعال کند */
/* v9.8.3: سیاست پیش‌فرض کاربران جدید — از پنل ادمین قابل تنظیم است */
function adminDefaults(){
  /* سیاست حذف شد — پیش‌فرض: آزاد */
  return { allowDup: true, allowConfirm: true };
}
/* v25: مقایسه شماره‌ها مستقل از فرمت jid (:device / @lid / @s.whatsapp.net) */
function sameNum(a, b){
  const n = x => String(x || "").split("@")[0].split(":")[0];
  return !!n(a) && n(a) === n(b);
}
function adminOverrides(gid){
  /* سیاست حذف شد — هر دو قابلیت برای همه کاربران کاملاً آزاد است */
  return { allowDup: true, allowConfirm: true };
}
/* v12.3: دسترسی امکانات هر کاربر — فقط از پنل مدیریت تعیین می‌شود
   کاربر بدون اجازه: هیچ اثری از امکانات نیست — گزینه مخفی و فرمان کاملاً بی‌صدا */
const FEATURE_CATALOG = [ /* v32: امکانات اختیاری — از پنل ادمین روشن/خاموش می‌شوند */
  { id: "otp_api", name: "OTP API", desc: "ارسال کد یک‌بارمصرف از واتساپ خودِ کاربر با کلید API" }
];
function featureAllowed(gid, id){
  const rec = adminState.users[gid];
  return !!(rec && rec.features && rec.features[id] === true);
}
function featureMap(gid){
  const o = {};
  for(const f of FEATURE_CATALOG) o[f.id] = featureAllowed(gid, f.id);
  return o;
}
function loadAdmin(){
  try{
    if(fs.existsSync(ADMIN_FILE)){
      const d = JSON.parse(fs.readFileSync(ADMIN_FILE, "utf8"));
      adminState = { users: (d && d.users) || {} };
      const df = d && d.defaults;
      adminState.defaults = (df && typeof df.allowDup === "boolean" && typeof df.allowConfirm === "boolean")
        ? { allowDup: df.allowDup, allowConfirm: df.allowConfirm }
        : { allowDup: false, allowConfirm: false };
      /* v31: تنظیم تمدید خودکار اشتراک هم در admin.json نگه داشته می‌شود */
      const ar = d && d.planAutoRenew;
      if(ar && typeof ar === "object"){
        adminState.planAutoRenew = {
          enabled: ar.enabled !== false,
          days: Math.max(1, Math.min(730, parseInt(ar.days, 10) || 30)),
          includeTrials: ar.includeTrials === true
        };
      }
    }
  }catch(e){ console.error("loadAdmin:", e.message); }
}
function saveAdmin(){
  try{
    fs.mkdirSync(DATA_ROOT, { recursive: true });
    fs.writeFileSync(ADMIN_FILE, JSON.stringify(adminState, null, 2));
  }catch(e){ console.error("saveAdmin:", e.message); }
  if(cloudEnabled() && !cloudBlocked) ghPutFile("admin.json", ADMIN_FILE).catch(() => {});
}
loadAdmin();

/* ==================================================
   v10.3: پرداخت واقعی — حسابپی + درخواست اشتراک
   ================================================== */
const PAY_FILE = path.join(DATA_ROOT, "payments.json");
let payState = { hesabpay: "+93745872028", autompay: "", note: "" };
function loadPay(){
  try{
    if(fs.existsSync(PAY_FILE)) payState = Object.assign(payState, JSON.parse(fs.readFileSync(PAY_FILE, "utf8")));
  }catch(e){}
}
function savePay(){
  try{
    fs.mkdirSync(DATA_ROOT, { recursive: true });
    fs.writeFileSync(PAY_FILE, JSON.stringify(payState, null, 2));
  }catch(e){ console.error("savePay:", e.message); }
  if(cloudEnabled() && !cloudBlocked) ghPutFile("payments.json", PAY_FILE).catch(() => {});
}
loadPay();

/* ==================================================
   v32: OTP API — کد یک‌بارمصرف از واتساپ خودِ کاربر
   کاربر امکان را روشن می‌کند، کلید می‌گیرد و اپ خودش با همان کلید درخواست می‌دهد؛
   کد با نشست واتساپ همان کاربر به شماره مقصد می‌رود.
   کلیدها فقط به صورت هش SHA-256 ذخیره می‌شوند؛ کدها فقط در حافظه و ۳ دقیقه.
   ================================================== */
const OTP_DEFAULT_TEMPLATE = "کد تأیید شما: {code}\nاین کد ۳ دقیقه اعتبار دارد.";
const OTP_CODE_TTL = 3 * 60 * 1000;
const OTP_MAX_TRIES = 5;
const OTP_GAP_MS = 60 * 1000;
const OTP_HOUR_MAX = 5;
const OTP_DAY_MAX = 20;
const OTP_IP_PER_MIN = 120;
const OTP_MIN_DAILY = 1;
const OTP_MAX_DAILY = 5000;
const OTP_MAX_KEYS = 5;

const otpCodes = new Map();      /* gid|phone → { hash, exp, tries } */
const otpKeyIndex = new Map();   /* keyHash → { gid, id } */
const otpIpBuckets = new Map();  /* ip → { start, count } */

function otpHash(s){ return crypto.createHash("sha256").update(String(s)).digest("hex"); }
function otpToday(){ return new Date().toISOString().slice(0, 10); }
function otpEmptyState(){
  return { enabled: false, keys: [], template: "", dailyLimit: 100,
    stats: { sent: 0, verified: 0, failed: 0, lastError: "", lastAt: 0 }, numbers: {} };
}
function otpFileFor(gid){ return path.join(USERS_DIR, gid, "otp.json"); }
function otpStateFor(gid){
  const u = users.get(gid);
  if(u && u.otp) return u.otp;
  const st = otpEmptyState();
  try{
    const f = otpFileFor(gid);
    if(fs.existsSync(f)) Object.assign(st, JSON.parse(fs.readFileSync(f, "utf8")) || {});
  }catch(e){ console.error("loadOtp:", e.message); }
  st.keys = Array.isArray(st.keys) ? st.keys.filter(k => k && k.hash && k.id) : [];
  st.numbers = (st.numbers && typeof st.numbers === "object") ? st.numbers : {};
  st.stats = Object.assign(otpEmptyState().stats, st.stats || {});
  st.dailyLimit = Math.max(OTP_MIN_DAILY, Math.min(OTP_MAX_DAILY, parseInt(st.dailyLimit, 10) || 100));
  st.template = String(st.template || "");
  st.enabled = st.enabled === true;
  if(u) u.otp = st;
  for(const k of st.keys) if(!k.revoked) otpKeyIndex.set(k.hash, { gid, id: k.id });
  return st;
}
function otpSave(gid){
  const st = otpStateFor(gid);
  try{
    fs.mkdirSync(path.dirname(otpFileFor(gid)), { recursive: true });
    fs.writeFileSync(otpFileFor(gid), JSON.stringify(st, null, 2));
  }catch(e){ console.error("otpSave:", e.message); }
  try{ scheduleBackup(gid); }catch(e){}
}
function otpPublicKey(k){
  return { id: k.id, label: k.label || "", prefix: k.prefix || "", last4: k.last4 || "",
    createdAt: k.createdAt || null, revoked: !!k.revoked, revokedAt: k.revokedAt || null,
    dayCount: k.dayCount || 0 };
}
function otpSentToday(st){
  const d = otpToday();
  let n = 0;
  for(const k in st.numbers){ const r = st.numbers[k]; if(r && r.dayKey === d) n += (r.dayCount || 0); }
  return n;
}
/* IP واقعی کلاینت — سرور پشت پراکسی (Render/Cloudflare) است و req.ip خودِ پراکسی است */
function otpClientIp(req){
  const xf = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return xf || String(req.headers["cf-connecting-ip"] || "") || req.ip || "?";
}
function otpIpOk(ip){
  const now = Date.now();
  const b = otpIpBuckets.get(ip) || { start: now, count: 0 };
  if(now - b.start > 60000){ b.start = now; b.count = 0; }
  b.count++;
  otpIpBuckets.set(ip, b);
  if(otpIpBuckets.size > 5000){
    for(const kv of Array.from(otpIpBuckets)){ if(now - kv[1].start > 120000) otpIpBuckets.delete(kv[0]); }
  }
  return b.count <= OTP_IP_PER_MIN;
}
/* احراز کلید عمومی — فقط هدر x-api-key، بیرون از لاگین پنل */
function otpKeyAuth(req, needSock){
  const raw = String(req.headers["x-api-key"] || "").trim();
  if(!raw) return { code: 401, error: "کلید API ارسال نشده (هدر x-api-key)" };
  const h = otpHash(raw);
  let hit = otpKeyIndex.get(h);
  if(!hit){
    for(const gid of users.keys()) otpStateFor(gid);
    hit = otpKeyIndex.get(h);
  }
  if(!hit) return { code: 401, error: "کلید API نامعتبر است" };
  const st = otpStateFor(hit.gid);
  const key = st.keys.find(k => k.id === hit.id);
  if(!key || key.revoked) return { code: 401, error: "این کلید باطل شده است" };
  const u = users.get(hit.gid);
  if(!u) return { code: 401, error: "حساب پیدا نشد" };
  if(!featureAllowed(hit.gid, "otp_api")) return { code: 403, error: "امکان OTP API برای این حساب فعال نیست" };
  if(!st.enabled) return { code: 403, error: "OTP API برای این حساب خاموش است" };
  if(!usageBump(hit.gid)) return { code: 409, error: "اشتراک این حساب منقضی شده است" };
  if(needSock && !u.sock) return { code: 409, error: "واتساپ این حساب متصل نیست" };
  return { ok: true, gid: hit.gid, key, st, u };
}

/* یافتن درخواست پرداخت در همه کاربران */
function findPlanRequest(id){
  for(const [key, u] of users.entries()){
    if(!fs.existsSync(u.planReqFile)) continue;
    u.loadPlanReq();
    const r = (u.planReq || []).find(x => x.id === id);
    if(r) return { u, req: r, gid: key };
  }
  return null;
}

/* CORS + احراز کلید مدیریت */
app.use("/api/admin", (req, res, next) => {
  res.set({
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, x-admin-key, x-server, x-api-key",
    "Access-Control-Max-Age": "86400",
    "Cache-Control": "no-store"
  });
  if(req.method === "OPTIONS") return res.sendStatus(204);
  if(String(req.headers["x-admin-key"] || "") !== ADMIN_KEY){
    return res.status(401).json({ ok: false, error: "کلید مدیریت نادرست است" });
  }
  next();
});

/* ==================================================
   v13: چند-سروری (Multi-Server) — رجیستری سرورها
   سرور ۱ (اصلی) نگهدارنده لیست است؛ پنل‌ها از این لیست
   برای انتخاب سرور موقع ورود استفاده می‌کنند.
   servers.json داخل دیتای سرور ذخیره و بکاپ می‌شود.
   ================================================== */
const SERVERS_FILE = path.join(DATA_ROOT, "servers.json");
let serversState = { servers: [] };
function loadServers(){
  try{
    if(fs.existsSync(SERVERS_FILE)){
      const d = JSON.parse(fs.readFileSync(SERVERS_FILE, "utf8"));
      serversState = { servers: Array.isArray(d.servers) ? d.servers : [] };
    }
  }catch(e){ console.error("loadServers:", e.message); }
}
function saveServers(){
  try{
    fs.mkdirSync(DATA_ROOT, { recursive: true });
    fs.writeFileSync(SERVERS_FILE, JSON.stringify(serversState, null, 2));
  }catch(e){ console.error("saveServers:", e.message); }
  if(cloudEnabled() && !cloudBlocked) ghPutFile("servers.json", SERVERS_FILE).catch(() => {});
}
loadServers();
function normServerUrl(u){
  let s = String(u || "").trim();
  if(s && !/^https?:\/\//i.test(s)) s = "https://" + s;
  if(s.endsWith("/")) s = s.slice(0, -1);
  return s;
}
function serversPublic(withNotes){
  /* عمومی: فقط id/name/url — یادداشت فقط برای پنل ادمین */
  return { servers: serversState.servers.map(s => ({ id: s.id, name: s.name, url: s.url, ...(withNotes ? { note: String(s.note || "") } : {}) })) };
}
/* عمومی — بدون احراز (برای صفحه ورود کاربران) */
app.get("/api/servers", (req, res) => { res.set("Cache-Control", "no-store"); res.json(serversPublic()); });
/* مدیریت لیست سرورها — فقط از پنل ادمین (روی سرور اصلی) */
app.get("/api/admin/servers", (req, res) => { res.set("Cache-Control", "no-store"); res.json(serversPublic(true)); });
app.post("/api/admin/servers", (req, res) => {
  const b = req.body || {};
  const action = String(b.action || "");
  if(action === "add"){
    const name = String(b.name || "").trim();
    const url = normServerUrl(b.url);
    if(!name) return res.json({ ok: false, error: "نام سرور لازم است" });
    if(!/^https:\/\/[a-z0-9.-]+/i.test(url)) return res.json({ ok: false, error: "آدرس سرور معتبر نیست (مثال: https://minibot-xyz.onrender.com)" });
    let id = "s" + (serversState.servers.length + 1);
    const used = new Set(serversState.servers.map(s => s.id));
    let n = 1;
    while(used.has(id)) id = "s" + (++n);
    /* اگر همین آدرس قبلاً ثبت شده، فقط ویرایشش می‌کنیم */
    const dup = serversState.servers.find(s => s.url === url);
    if(dup){
      dup.name = name;
      saveServers();
      return res.json({ ok: true, servers: serversState.servers, note: "این آدرس از قبل ثبت بود؛ نامش به‌روز شد" });
    }
    serversState.servers.push({ id, name, url, note: "" });
    saveServers();
    return res.json({ ok: true, servers: serversState.servers });
  }
  if(action === "update"){
    const s = serversState.servers.find(x => x.id === b.id);
    if(!s) return res.json({ ok: false, error: "سرور پیدا نشد" });
    if(b.name !== undefined) s.name = String(b.name).trim() || s.name;
    if(b.note !== undefined) s.note = String(b.note).slice(0, 500);
    if(b.url !== undefined){
      const url = normServerUrl(b.url);
      if(!/^https:\/\/[a-z0-9.-]+/i.test(url)) return res.json({ ok: false, error: "آدرس معتبر نیست" });
      s.url = url;
    }
    saveServers();
    return res.json({ ok: true, servers: serversState.servers });
  }
  if(action === "remove"){
    serversState.servers = serversState.servers.filter(x => x.id !== b.id);
    saveServers();
    return res.json({ ok: true, servers: serversState.servers });
  }
  if(action === "save"){
    /* کل لیست یک‌جا — جایگزینی امن */
    if(!Array.isArray(b.servers)) return res.json({ ok: false, error: "لیست نامعتبر" });
    const clean = [];
    for(const s of b.servers){
      const url = normServerUrl(s.url);
      if(!/^https:\/\/[a-z0-9.-]+/i.test(url)) continue;
      clean.push({ id: String(s.id || ("s" + (clean.length + 1))), name: String(s.name || "سرور " + (clean.length + 1)).trim(), url, note: String(s.note || "").slice(0, 500) });
    }
    serversState.servers = clean;
    saveServers();
    return res.json({ ok: true, servers: serversState.servers });
  }
  return res.json({ ok: false, error: "action نامعتبر" });
});

app.get("/api/admin/check", (req, res) => res.json({ ok: true }));
/* v13.6: داشبورد سلامت فیش‌ها */
app.get("/api/admin/receipt-health", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json(Object.assign({ ok: true }, receiptHealth.api()));
});

/* v33: آمار شمارش فیش گروه‌ها + فهرست گروه‌ها برای انتخاب */
app.get("/api/admin/tally", (req, res) => {
  const gid = String(req.query.gid || "");
  const u = users.get(gid);
  if(!u) return res.status(404).json({ ok: false, error: "کاربر پیدا نشد" });
  res.set("Cache-Control", "no-store");
  res.json({
    ok: true,
    data: u.getTallyForPanel(),
    groups: (u.groupsCache || []).map(g => ({ jid: g.jid, name: g.name, participants: g.participants || 0 })),
    selected: (u.tallyCfg.groups || []).map(g => g.jid)
  });
});

app.post("/api/admin/tally-group", (req, res) => {
  const gid = String((req.body && req.body.gid) || "");
  const jid = String((req.body && req.body.jid) || "");
  const u = users.get(gid);
  if(!u) return res.status(404).json({ ok: false, error: "کاربر پیدا نشد" });
  if(!jid.endsWith("@g.us")) return res.status(400).json({ ok: false, error: "گروه نامعتبر" });
  if(!Array.isArray(u.tallyCfg.groups)) u.tallyCfg.groups = [];
  const idx = u.tallyCfg.groups.findIndex(g => g.jid === jid);
  if(idx >= 0) u.tallyCfg.groups.splice(idx, 1);
  else u.tallyCfg.groups.push({ jid, name: String((req.body && req.body.name) || u.groupNameOf(jid) || "") });
  u.saveTallyCfg(); /* v35: پاسخ فوری */
  res.json({ ok: true, selected: idx < 0, count: u.tallyCfg.groups.length, data: u.getTallyForPanel() });
  backupNow(u.gid, "انتخاب گروه شمارش (ادمین)");
});
app.get("/api/admin/users", (req, res) => {
  const list = [];
  let connected = 0, receiptsTotal = 0;
  for(const [gid, u] of users.entries()){
    if(u.connectionState === "connected") connected++;
    const rc = (u.receipts && u.receipts.list) ? u.receipts.list.length : 0;
    receiptsTotal += rc;
    const ov = adminOverrides(gid);
    const _pp = planPublic(gid);
    list.push({
      gid, email: u.meta.email || "", name: u.meta.name || "", picture: u.meta.picture || "",
      connected: u.connectionState === "connected", state: u.connectionState,
      botNumber: u.botNumber || null,
      lastCode: (u.lastCode === undefined ? null : u.lastCode), lastError: (u.lastErrorMsg || "").slice(0, 120),
      waVersion: u.waVersion || "", waVersionSrc: u.waVersionSrc || "", failCount: u.failCount || 0,
      receipts: rc,
      groups: (u.runtimeConfig.targetGroups || []).length,
      confirmEnabled: !!(u.confirmCfg && u.confirmCfg.enabled),
      allowDup: ov.allowDup, allowConfirm: ov.allowConfirm,
      username: (credentials.users && Object.entries(credentials.users).find(([, c]) => c.gid === gid) || [])[0] || null,
      features: featureMap(gid),
      lastSeen: u.meta.lastSeen || null, createdAt: u.meta.createdAt || null,
      /* v10.3.1: اطلاعات پلن برای پنل مدیریت جدا */
      /* v19: فقط مدت اشتراک و زمان باقی‌مانده */
      planType: "custom",
      planName: _pp.name,
      planExpired: _pp.expired,
      planSet: _pp.set,
      planExpiresAt: _pp.expiresAt,
      planDaysLeft: _pp.daysLeft,
      planMonths: _pp.months, planLabel: _pp.label,
      planHoursLeft: _pp.hoursLeft
    });
  }
  list.sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0));
  res.json({ ok: true, users: list, total: list.length, connected, receiptsTotal, defaults: adminDefaults(), planAutoRenew: planAutoRenewCfg() });
});
/* v10.7: جزئیات کامل یک کاربر برای پنل مدیریت */
app.get("/api/admin/user-detail", (req, res) => {
  const gid = String(req.query.gid || "");
  const u = users.get(gid);
  if(!u) return res.status(404).json({ ok: false, error: "کاربر پیدا نشد" });
  const contacts = Object.entries(u.confirmCfg.contacts || {}).map(([jid, name]) => ({ jid, name: name || String(jid).split("@")[0] }));
  res.json({
    ok: true,
    gid,
    name: u.meta.name || "", email: u.meta.email || "", picture: u.meta.picture || "",
    username: credForGid(gid),
    state: u.connectionState, botNumber: u.botNumber || null,
    diag: { lastCode: u.lastCode === undefined ? null : u.lastCode, lastError: u.lastErrorMsg || "", lastCloseAt: u.lastCloseAt || null, failCount: u.failCount || 0 },
    lastSeen: u.meta.lastSeen || null, createdAt: u.meta.createdAt || null,
    plan: planPublic(gid),
    overrides: adminOverrides(gid),
    features: featureMap(gid),
    dup: {
      enabled: u.runtimeConfig.enabled,
      groups: u.runtimeConfig.targetGroups || [],
      allowedNumbers: u.runtimeConfig.allowedNumbers || []
    },
    confirm: {
      enabled: !!(u.confirmCfg && u.confirmCfg.enabled),
      ownerJid: u.confirmCfg.ownerJid || null,
      ownerName: u.confirmCfg.ownerName || "",
      sourceGroups: u.confirmCfg.sourceGroups || [],
      verifierGroups: u.confirmCfg.verifierGroups || [],
      contacts: contacts, queue: Object.keys(u.confirmCfg.queue || {}).length
    },
    receipts: u.getReceiptsForPanel().slice(0, 50),
    receiptsTotal: (u.receipts.list || []).length,
    queue: { pending: u.queue.length, busy: u.isProcessing }
  });
});

/* v29.1: ریست نشست واتساپ یک کاربر از پنل ادمین — بدون حذف داده */
app.post("/api/admin/session-reset", async (req, res) => {
  const body = req.body || {};
  const target = String(body.gid || body.username || "").trim();
  if(!target) return res.json({ ok: false, error: "gid یا username لازم است" });
  let gid = null;
  for(const [name, rec] of Object.entries(credentials.users)){
    if(name.toLowerCase() === target.toLowerCase() || (rec && rec.gid === target)){ gid = rec.gid; break; }
  }
  if(!gid && users.get(target)) gid = target;
  if(!gid) return res.json({ ok: false, error: "کاربر پیدا نشد" });
  const u = users.get(gid);
  if(!u) return res.json({ ok: false, error: "کاربر در حافظه نیست" });
  try{ await u.resetDeadSession(); }catch(e){ return res.json({ ok: false, error: e.message }); }
  res.json({ ok: true, gid: gid, state: "qr" });
});

/* v10.8: پاک‌سازی کامل سیستم — همه کاربران از صفر (فقط با کلید ادمین + تأیید WIPE) */
app.post("/api/admin/wipe-all", async (req, res) => {
  if(String((req.body || {}).confirm || "") !== "WIPE"){
    return res.json({ ok: false, error: "برای تأیید کامل، فیلد confirm با مقدار WIPE لازم است" });
  }
  cloudBlocked = true; /* هیچ بکاپی حین پاک‌سازی پوش نشود */
  let removed = 0;
  try{
    /* ۱) قطع اتصال همه ربات‌های واتساپ و خالی کردن حافظه */
    for(const [key, u] of Array.from(users.entries())){
      try{
        if(u.sock){ try{ await u.sock.logout(); }catch(e){} try{ u.sock.end(undefined); }catch(e){} }
        u.sock = null;
      }catch(e){}
      users.delete(key);
      removed++;
    }
    /* ۲) پاک‌سازی کامل دیتای دیسک (پروفایل‌ها، فیش‌ها، سشن‌های واتساپ) */
    try{ fs.rmSync(USERS_DIR, { recursive: true, force: true }); }catch(e){ console.error("rm users:", e.message); }
    fs.mkdirSync(USERS_DIR, { recursive: true });
    /* ۳) حساب‌های ورود خالی؛ سیاست هرکاربر پاک، فقط پیش‌فرض‌ها می‌ماند */
    credentials.users = {};
    fs.writeFileSync(CRED_FILE, JSON.stringify(credentials, null, 2));
    adminState.users = {};
    fs.writeFileSync(ADMIN_FILE, JSON.stringify(adminState, null, 2));
    /* ۴) ایندکس کاربران صفر */
    pushedShaCache.clear();
    saveUserIndex();
    cloudBlocked = false;
    /* ۵) فایل‌های پاک‌شده به مخزن ابری پوش شوند */
    saveCredentials();
    saveAdmin();
    if(cloudEnabled()){
      ghPutFile("users/index.json", path.join(USERS_DIR, "index.json")).catch(() => {});
    }
    console.log("🧹 پاک‌سازی کامل انجام شد — " + removed + " کاربر حذف شد؛ سیستم از صفر");
    res.json({ ok: true, removed: removed });
  }catch(e){
    cloudBlocked = false;
    console.error("wipe-all:", e.message);
    res.json({ ok: false, error: "خطا در پاک‌سازی: " + e.message });
  }
});

/* v10.3.1: تغییر دستی پلن کاربر از پنل مدیریت جدا */
app.post("/api/admin/user-plan", (req, res) => {
  /* v19: فقط مدت اشتراک. months یا days (روز دستی). type قدیمی پذیرفته نمی‌شود. */
  const gid = String(req.body.gid || "");
  const monthsReq = parseInt(req.body.months, 10);
  const daysReq = parseInt(req.body.days, 10);
  if(!gid) return res.status(400).json({ ok: false, error: "درخواست نامعتبر" });
  const u = users.get(gid);
  if(!u) return res.status(404).json({ ok: false, error: "کاربر پیدا نشد" });
  let months = null, days = null;
  if(monthsReq > 0 && monthsReq <= 24){ months = monthsReq; days = monthsReq * 30; }
  else if(daysReq > 0 && daysReq <= 730){ days = daysReq; }
  else return res.status(400).json({ ok: false, error: "مدت نامعتبر — ماه (۱ تا ۲۴) یا روز (۱ تا ۷۳۰)" });
  const now = Date.now();
  u.meta.plan = { months, days, at: now, expires: now + days * 86400000, manual: true };
  u.saveMeta();
  backupSoon(gid, "plan-admin");
  res.json({ ok: true, plan: planPublic(gid) });
});

/* ---------- v31: تمدید خودکار اشتراک ----------
   هیچ کاربری بدون پلن نمی‌ماند: پلن منقضی یا تنظیم‌نشده، خودکار یک ماهه می‌شود.
   این تنظیم سراسری است و از پنل مدیریت قابل تغییر/خاموش‌کردن است. */
app.get("/api/admin/plan-auto-renew", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ ok: true, config: planAutoRenewCfg() });
});
app.post("/api/admin/plan-auto-renew", (req, res) => {
  const b = req.body || {};
  const cur = planAutoRenewCfg();
  const cfg = {
    enabled: (typeof b.enabled === "boolean") ? b.enabled : cur.enabled,
    days: (b.days === undefined || b.days === null || b.days === "")
      ? cur.days
      : Math.max(1, Math.min(730, parseInt(b.days, 10) || cur.days)),
    includeTrials: (typeof b.includeTrials === "boolean") ? b.includeTrials : cur.includeTrials
  };
  adminState.planAutoRenew = cfg;
  saveAdmin();
  console.log("♻️ تنظیم تمدید خودکار اشتراک:", JSON.stringify(cfg));
  res.json({ ok: true, config: cfg });
});

/* پیمایش همه‌ی کاربران و تمدید پلن‌های منقضی/تنظیم‌نشده */
function sweepPlans(reason){
  if(!dataReady) return 0;
  let n = 0;
  try{
    for(const gid of Array.from(users.keys())){
      const u = users.get(gid);
      if(!u) continue;
      const before = JSON.stringify((u.meta && u.meta.plan) || null);
      planInfo(gid);
      if(JSON.stringify((u.meta && u.meta.plan) || null) !== before) n++;
    }
    if(n) console.log("♻️ تمدید خودکار اشتراک (" + (reason || "دوره‌ای") + "): " + n + " کاربر");
  }catch(e){ console.error("sweepPlans:", e.message); }
  return n;
}


/* v32: فهرست امکانات اختیاری برای پنل ادمین */
app.get("/api/admin/feature-catalog", (req, res) => {
  res.json({ ok: true, features: FEATURE_CATALOG.map(f => ({ id: f.id, name: f.name, desc: f.desc || "" })) });
});

/* v12.3: تنظیم دسترسی امکانات هر کاربر — از پنل مدیریت */
app.post("/api/admin/user-features", (req, res) => {
  const gid = String((req.body || {}).gid || "");
  const feats = (req.body && req.body.features) || {};
  const u = users.get(gid);
  if(!u) return res.status(404).json({ ok: false, error: "کاربر پیدا نشد" });
  const rec = adminState.users[gid] = adminState.users[gid] || {};
  rec.features = {};
  for(const f of FEATURE_CATALOG) rec.features[f.id] = (feats[f.id] === true || feats[f.id] === 1);
  saveAdmin();
  u.broadcastState(); /* پنل کاربر بلافاصله گزینه را نشان/مخفی می‌کند */
  console.log("🧩 [مدیریت] امکانات «" + (u.meta.name || gid.slice(0, 10)) + "»:", JSON.stringify(rec.features));
  res.json({ ok: true, features: featureMap(gid) });
});

/* v9.8.5: ساخت/ویرایش کاربر نام‌کاربری/رمز از پنل مدیریت */
/* ---------- v30.1: بکاپ فوری از پنل ادمین ----------
   با یک کلیک، همان لحظه بکاپ همان کاربر (یا همه) روی گیت‌هاب پوش می‌شود؛
   منتظر چرخه‌ی ساعتی نمی‌ماند. */
app.post("/api/admin/backup-now", async (req, res) => {
  const gid = String((req.body || {}).gid || "").trim();
  try{
    if(gid){
      if(!users.has(gid)) return res.json({ ok: false, error: "کاربر پیدا نشد" });
      const r = await backupUser(gid, "دستی از پنل ادمین", true) || {};
      return res.json(r.error ? { ok: false, error: r.error } : { ok: true, gid, files: r.files || 0 });
    }
    const results = [];
    for(const g of Array.from(users.keys())){
      const r = await backupUser(g, "دستی از پنل ادمین (همه)", true) || {};
      results.push({ gid: g, ok: !r.error, files: r.files || 0, error: r.error || "" });
    }
    const failed = results.filter(x => !x.ok).length;
    res.json({ ok: !failed, results, failed, total: results.length });
  }catch(e){
    res.json({ ok: false, error: "خطا در بکاپ: " + e.message });
  }
});

app.get("/api/admin/credentials", (req, res) => {
  const list = Object.entries(credentials.users).map(([uname, rec]) => ({
    username: uname, gid: rec.gid, name: rec.name || "", createdAt: rec.createdAt || null,
    trial: rec.trial === true, expiresAt: rec.expiresAt || null
  }));
  res.json({ ok: true, credentials: list });
});
app.post("/api/admin/credential", (req, res) => {
  const uname = String((req.body || {}).username || "").trim().toLowerCase();
  const password = String((req.body || {}).password || "");
  const name = String((req.body || {}).name || "").trim();
  if(!/^[a-z0-9_.]{3,24}$/.test(uname)){
    return res.json({ ok: false, error: "نام کاربری: ۳ تا ۲۴ حرف انگلیسی کوچک، عدد، نقطه یا آندرلاین" });
  }
  if(password.length < 4){
    return res.json({ ok: false, error: "رمز عبور حداقل ۴ کاراکتر باشد" });
  }
  const prev = credentials.users[uname];
  const salt = crypto.randomBytes(16).toString("hex");
  const gid = prev ? prev.gid : ("up_" + uname.replace(/[^a-z0-9_]/g, "") + "_" + crypto.randomBytes(2).toString("hex"));
  credentials.users[uname] = {
    gid, salt, hash: hashPass(password, salt),
    name: name || (prev ? prev.name : ""), createdAt: prev ? (prev.createdAt || Date.now()) : Date.now()
  };
  saveCredentials();
  /* ساخت فوری حساب ایزوله تا لاگین بی‌درنگ کار کند */
  if(!users.get(gid)) ensureUser(gid, { name: name || uname, email: "" }).loadLocal();
  console.log("🔑 کاربر نام‌کاربری ساخته/ویرایش شد:", uname);
  res.json({ ok: true, username: uname, gid });
});
app.post("/api/admin/credential-delete", (req, res) => {
  const uname = String((req.body || {}).username || "").trim().toLowerCase();
  if(!credentials.users[uname]) return res.json({ ok: false, error: "چنین نام کاربری وجود ندارد" });
  delete credentials.users[uname];
  saveCredentials();
  res.json({ ok: true });
});

/* v13.1: حذف کامل یک کاربر از کل سیستم — حافظه، دیسک، حساب ورود، ابر */
app.post("/api/admin/user-delete", async (req, res) => {
  const body = req.body || {};
  const target = String(body.username || body.gid || "").trim();
  if(!target) return res.json({ ok: false, error: "username یا gid لازم است" });
  if(String(body.confirm || "") !== "DELETE") return res.json({ ok: false, error: "برای تأیید، فیلد confirm با مقدار DELETE لازم است" });
  /* پیدا کردن gid از حساب ورود (نام کاربری یا gid مستقیم) */
  let gid = null, uname = null;
  const tLower = target.toLowerCase();
  for(const [name, rec] of Object.entries(credentials.users)){
    if(name.toLowerCase() === tLower || (rec && rec.gid === target)){ uname = name; gid = rec.gid; break; }
  }
  if(!gid && users.get(target)) gid = target;
  if(!gid) return res.json({ ok: false, error: "کاربر پیدا نشد" });
  /* ۱) قطع ربات واتساپ و حذف از حافظه زنده */
  let hadSock = false;
  try{
    const u = users.get(gid);
    if(u && u.sock){ hadSock = true; try{ await u.sock.logout(); }catch(e){} try{ u.sock.end(undefined); }catch(e){} u.sock = null; }
    users.delete(gid);
  }catch(e){}
  /* ۲) پاک‌سازی کامل پوشه دیسک (پروفایل، فیش‌ها، تنظیمات، سشن واتساپ) */
  try{ fs.rmSync(path.join(USERS_DIR, gid), { recursive: true, force: true }); }catch(e){ console.error("rm user dir:", e.message); }
  /* ۳) حذف حساب ورود پنل */
  if(uname && credentials.users[uname]){ delete credentials.users[uname]; saveCredentials(); }
  /* ۴) حذف وضعیت ادمین */
  if(adminState.users[gid]){ delete adminState.users[gid]; saveAdmin(); }
  /* ۵) ایندکس کاربران */
  try{ saveUserIndex(); }catch(e){ console.error("delete saveUserIndex:", e.message); }
  /* ۶) حذف فایل‌های کاربر از مخزن ابری گیت‌هاب */
  let cloudDeleted = 0;
  if(cloudEnabled()){
    try{
      const treeMap = await ghRemoteTreeSha();
      if(treeMap){
        const paths = Array.from(treeMap.keys()).filter(p => p === ("users/" + gid) || p.startsWith("users/" + gid + "/"));
        cloudDeleted = await ghDeletePaths(paths, "delete user: " + gid);
      }
    }catch(e){ console.error("cloud delete user:", e.message); }
  }
  console.log("🗑 حذف کامل کاربر " + gid + (hadSock ? " (ربات متصل قطع شد)" : "") + " — " + cloudDeleted + " فایل ابری حذف شد");
  res.json({ ok: true, gid: gid, username: uname || "", connectedWas: hadSock, cloudDeleted: cloudDeleted });
});

/* v10.3: فهرست درخواست‌های پرداخت برای ادمین */
/* v19: درخواست خرید پلن حذف شد — اشتراک دستی توسط مدیر تنظیم می‌شود */

app.post("/api/admin/pay-settings", (req, res) => {
  const hp = String((req.body || {}).hesabpay || "").replace(/[\s-]/g, "");
  const note = String((req.body || {}).note || "").trim().slice(0, 300);
  if(!/^\+?\d{9,15}$/.test(hp)) return res.json({ ok: false, error: "شماره حسابپی معتبر نیست (مثلاً +93745872028)" });
  if(req.body && req.body.autompay !== undefined){
    const ap = String(req.body.autompay || "").replace(/[\s-]/g, "");
    if(ap && !/^\+?\d{9,15}$/.test(ap)) return res.json({ ok: false, error: "شماره اتوماپی معتبر نیست" });
    payState.autompay = ap ? (ap.startsWith("+") ? ap : "+" + ap) : "";
  }
  payState.hesabpay = hp.startsWith("+") ? hp : "+" + hp;
  payState.note = note;
  savePay();
  console.log("⚙️ تنظیمات پرداخت به‌روز شد — حسابپی: " + payState.hesabpay + " — اتوماپی: " + (payState.autompay || "—"));
  res.json({ ok: true, pay: { hesabpay: payState.hesabpay, autompay: payState.autompay, note } });
});

app.post("/api/admin/defaults", (req, res) => {
  const cur = adminDefaults();
  adminState.defaults = {
    allowDup: req.body.allowDup === undefined ? cur.allowDup : !!req.body.allowDup,
    allowConfirm: req.body.allowConfirm === undefined ? cur.allowConfirm : !!req.body.allowConfirm
  };
  saveAdmin();
  console.log("⚙️ سیاست کاربران جدید: فیش تکراری=" + (adminState.defaults.allowDup ? "خودکار فعال" : "قفل") + " | فیش تأیید=" + (adminState.defaults.allowConfirm ? "خودکار فعال" : "قفل"));
  res.json({ ok: true, defaults: adminState.defaults });
});
app.post("/api/admin/user", (req, res) => {
  const gid = String(req.body.gid || "");
  const u = users.get(gid);
  if(!u) return res.status(404).json({ ok: false, error: "کاربر پیدا نشد" });
  const cur = adminOverrides(gid);
  const ov = {
    allowDup: req.body.allowDup === undefined ? cur.allowDup : !!req.body.allowDup,
    allowConfirm: req.body.allowConfirm === undefined ? cur.allowConfirm : !!req.body.allowConfirm
  };
  adminState.users[gid] = ov;
  saveAdmin();
  /* قفل = سوییچ خود کاربر هم همان لحظه خاموش می‌شود (وضعیتش ذخیره و به پنلش پخش می‌شود) */
  if(!ov.allowDup && u.runtimeConfig.enabled){
    u.runtimeConfig.enabled = false;
    u.saveConfig(); u.broadcastState();
  }
  if(!ov.allowConfirm && u.confirmCfg && u.confirmCfg.enabled){
    u.confirmCfg.enabled = false;
    u.saveConfirm(); u.broadcastState();
  }
  /* آزاد = اختیار با خود کاربر؛ هر وضعیتی دارد نگه داشته می‌شود و می‌تواند عوض کند */
  res.json({ ok: true, overrides: ov, userState: { enabled: u.runtimeConfig.enabled, confirmEnabled: !!u.confirmCfg.enabled } });
});


/* احراز هویت سشن — همه APIها به جز auth نیاز به کوکی دارند */
/* CORS برای فرانت‌اند جدا (هاست خارجی) — کوکی سشن همراه درخواست ارسال می‌شود */
app.use("/api", (req, res, next) => {
  const o = req.headers.origin;
  if(o){
    res.set({
      "Access-Control-Allow-Origin": o,
      "Access-Control-Allow-Credentials": "true",
      "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, x-admin-key, x-server, x-api-key",
      "Vary": "Origin"
    });
  }
  if(req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

app.use("/api", (req, res, next) => {
  if(req.path.startsWith("/auth/") || req.path === "/health" || req.path.startsWith("/admin/") || req.path.startsWith("/servers") || req.path.startsWith("/public/")) return next();
  const gid = sessionGid(req);
  if(!gid) return res.status(401).json({ error: "unauthorized" });
  /* حساب رایگان منقضی — سشن هم بلاک می‌شود */
  const tun = credForGid(gid);
  const trec = tun && credentials.users[tun];
  if(trec && trec.expiresAt && trec.expiresAt < Date.now()){
    return res.status(401).json({ error: "trial-expired" });
  }
  /* v12.4: هر حساب فقط یک واتساپ دارد */
  let u = getUser(gid);
  if(!u) u = ensureUser(gid, {});
  req.user = u;
  req.accountGid = gid;
  next();
});

/* v33.3: ورود تاریخچه از فایل صادر شده واتساپ (خروجی چت، بدون رسانه) */
app.post("/api/tally-import", express.text({ type: ["text/plain", "application/octet-stream"], limit: "30mb" }), (req, res) => {
  const u = req.user;
  const jid = String((req.query && req.query.jid) || "");
  const text = typeof req.body === "string" ? req.body : "";
  if(!jid.endsWith("@g.us")) return res.status(400).json({ ok: false, error: "گروه نامعتبر" });
  if(text.length < 20) return res.status(400).json({ ok: false, error: "فایل خالی است — فایل txt گروه را انتخاب کن" });
  const r = u.importTallyText(jid, text);
  const payload = { ok: !!r.ok, added: r.added, total: r.total, duplicates: r.duplicates, batch: r.batch, error: r.error || "", data: u.getTallyForPanel(), available: tallyAvailable(u) };
  res.status(r.ok ? 200 : 400).json(payload);
});

app.post("/api/tally-import-undo", (req, res) => {
  const u = req.user;
  const jid = String((req.body && req.body.jid) || "");
  const batch = String((req.body && req.body.batch) || "");
  if(!jid.endsWith("@g.us") || !batch) return res.status(400).json({ ok: false, error: "درخواست نامعتبر" });
  const r = u.undoTallyImport(jid, batch);
  res.status(r.ok ? 200 : 400).json(r);
});

app.get("/api/health", (req, res) => res.json({ ok: true, users: users.size, ts: Date.now(), v: "36.1", features: ["gemini-vision", "session-import", "receipt-recipient-filter", "receipt-sender-phone", "confirm-sender-phone", "dup-reply-same-chat", "wa-connect-fix", "clean-session-start", "pair-without-qr", "public-qr-link", "wa-version-floor", "phone-normalize", "receipt-retention", "admin-backup-now", "plan-auto-renew", "otp-api", "group-tally", "instant-backup", "tally-user-api", "tally-import", "tally-toggle", "tally-report", "token-cap-env", "groq-model-fallback", "provider-alternate", "tally-ok-reply", "tally-group-pdf"], planAutoRenew: planAutoRenewCfg() }));

app.get("/api/auth/me", (req, res) => {
  const gid = sessionGid(req);
  if(!gid) return res.status(401).json({ error: "unauthorized" });
  const u = getUser(gid);
  if(!u) return res.status(401).json({ error: "unauthorized" });
  res.json({ gid: u.gid, email: u.meta.email, name: u.meta.name, picture: u.meta.picture, username: credForGid(u.gid) || "", phone: u.botNumber || "" });
});

app.post("/api/auth/logout", (req, res) => {
  clearSessionCookie(res);
  res.json({ ok: true });
});

/* v9.9.7: پروفایل کاربر — نام/عکس نمایه + تعیین نام کاربری برای ورود بدون ایمیل */
function credForGid(gid){
  for(const un in credentials.users){
    if(credentials.users[un].gid === gid) return un;
  }
  return null;
}

app.post("/api/profile", (req, res) => {
  const u = req.user;
  const b = req.body || {};
  const name = String(b.name || "").trim();
  if(name) u.meta.name = name.slice(0, 48);
  if(typeof b.picture === "string"){
    if(b.picture === ""){
      u.meta.picture = "";
    }else if(/^data:image\/(png|jpe?g|webp);base64,/.test(b.picture) && b.picture.length < 400000){
      u.meta.picture = b.picture;
    }else{
      return res.json({ ok: false, error: "فرمت یا حجم عکس نمایه نامعتبر است" });
    }
  }
  u.saveMeta();
  const un = credForGid(u.gid);
  if(un && name){ credentials.users[un].name = u.meta.name; saveCredentials(); }
  res.json({ ok: true, name: u.meta.name, picture: u.meta.picture || "" });
});

app.post("/api/profile/username", (req, res) => {
  const u = req.user;
  const uname = String((req.body || {}).username || "").trim().toLowerCase();
  const password = String((req.body || {}).password || "");
  if(!/^[a-z0-9_.]{3,24}$/.test(uname)){
    return res.json({ ok: false, error: "نام کاربری: ۳ تا ۲۴ حرف انگلیسی کوچک، عدد، نقطه یا آندرلاین" });
  }
  if(password.length < 4){
    return res.json({ ok: false, error: "رمز عبور حداقل ۴ کاراکتر باشد" });
  }
  if(credentials.users[uname] && credentials.users[uname].gid !== u.gid){
    return res.json({ ok: false, error: "این نام کاربری قبلاً گرفته شده — یکی دیگر انتخاب کن" });
  }
  const old = credForGid(u.gid);
  if(old && old !== uname) delete credentials.users[old];
  const salt = crypto.randomBytes(16).toString("hex");
  credentials.users[uname] = { gid: u.gid, salt, hash: hashPass(password, salt), name: u.meta.name || uname, createdAt: Date.now() };
  saveCredentials();
  console.log("🔑 نام کاربری تعیین‌شده برای " + u.gid + ": " + uname);
  res.json({ ok: true, username: uname });
});

/* بررسی رمز فعلی پیش از رفتن به مرحله تغییر رمز */
app.post("/api/profile/password/verify", (req, res) => {
  const u = req.user;
  const current = String((req.body || {}).currentPassword || "");
  const uname = credForGid(u.gid);
  const rec = uname && credentials.users[uname];
  if(!rec || !rec.salt || !rec.hash){
    return res.json({ ok: false, error: "اول از بخش «حساب» نام کاربری و رمز تعیین کن" });
  }
  const curHash = Buffer.from(hashPass(current, rec.salt), "hex");
  const recHash = Buffer.from(rec.hash, "hex");
  const okHash = curHash.length === recHash.length && crypto.timingSafeEqual(curHash, recHash);
  if(!okHash){
    console.log("⛔ رمز فعلی نادرست برای " + uname);
    return res.json({ ok: false, error: "رمز فعلی درست نیست" });
  }
  res.json({ ok: true });
});

/* تغییر رمز عبور حساب — نیازمند رمز فعلی (مقایسه timing-safe) */
app.post("/api/profile/password", (req, res) => {
  const u = req.user;
  const current = String((req.body || {}).currentPassword || "");
  const next = String((req.body || {}).newPassword || "");
  if(next.length < 4){
    return res.json({ ok: false, error: "رمز عبور جدید حداقل ۴ کاراکتر باشد" });
  }
  if(next === current){
    return res.json({ ok: false, error: "رمز جدید باید با رمز فعلی فرق کند" });
  }
  const uname = credForGid(u.gid);
  const rec = uname && credentials.users[uname];
  if(!rec || !rec.salt || !rec.hash){
    return res.json({ ok: false, error: "اول از بخش «حساب» نام کاربری و رمز تعیین کن" });
  }
  const curHash = Buffer.from(hashPass(current, rec.salt), "hex");
  const recHash = Buffer.from(rec.hash, "hex");
  const okHash = curHash.length === recHash.length && crypto.timingSafeEqual(curHash, recHash);
  if(!okHash){
    console.log("⛔ رمز فعلی نادرست برای " + uname);
    return res.json({ ok: false, error: "رمز فعلی درست نیست" });
  }
  const nsalt = crypto.randomBytes(16).toString("hex");
  rec.salt = nsalt;
  rec.hash = hashPass(next, nsalt);
  saveCredentials();
  console.log("🔑 رمز عبور تغییر کرد: " + uname);
  res.json({ ok: true });
});

/* ورود با نام کاربری/رمز — فقط ادمین حساب می‌سازد */
app.post("/api/auth/login", (req, res) => {
  const uname = String((req.body || {}).username || "").trim().toLowerCase();
  const password = String((req.body || {}).password || "");
  const rec = credentials.users[uname];
  if(!rec){
    return res.status(401).json({ ok: false, error: "نام کاربری یا رمز عبور نادرست است" });
  }
  const f = loginFails.get(uname);
  if(f && f.until > Date.now()){
    return res.status(429).json({ ok: false, error: "تلاش زیاد — چند دقیقه بعد دوباره امتحان کن" });
  }
  if(rec.expiresAt && rec.expiresAt < Date.now()){
    return res.status(401).json({ ok: false, error: "مهلت ۲۴ ساعته این حساب رایگان تمام شد" });
  }
  if(!verifyCred(uname, password)){
    const c = ((f && f.count) || 0) + 1;
    loginFails.set(uname, { count: c, until: c >= 5 ? Date.now() + 10 * 60000 : 0 });
    return res.status(401).json({ ok: false, error: "نام کاربری یا رمز عبور نادرست است" });
  }
  loginFails.delete(uname);
  /* کاربر همان‌طور که گوگل وصل می‌شود وصل می‌شود: حساب ایزوله + اتصال خودکار واتساپ */
  let u = users.get(rec.gid);
  if(!u){
    u = ensureUser(rec.gid, { name: rec.name || uname, email: "" });
    u.loadLocal();
  }
  if(!u.sock && !u.connecting){
    if(activeBotCount() < MAX_CONCURRENT_BOTS || fs.existsSync(path.join(u.authDir, "creds.json"))){
      u.connect().catch(e => console.error("اتصال کاربر پس از ورود:", e.message));
    }
  }
  const secure = (req.headers["x-forwarded-proto"] === "https") || !!process.env.RENDER_EXTERNAL_URL;
  setSessionCookie(res, rec.gid, secure);
  res.json({ ok: true });
});

/* 🎁 حساب رایگان ۲۴ ساعته — ساخت خودکار از شیت «ساخت حساب» پنل */
/* محدودیت: حداکثر ۳ حساب در ساعت از هر IP (ضد ساخت انبوه فیک) */
const trialCreates = new Map(); /* ip → { count, since, until } */
app.post("/api/auth/trial", (req, res) => {
  const ip = String((req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.socket.remoteAddress || "unknown");
  let rl = trialCreates.get(ip);
  if(rl && rl.until > Date.now()){
    return res.status(429).json({ ok: false, error: "برای ساخت حساب جدید کمی بعد دوباره تلاش کن" });
  }
  const now = Date.now();
  if(rl && rl.since && now - rl.since > 60 * 60 * 1000) rl = null; /* پنجره ساعتانه تمام شد */
  const uname = String((req.body || {}).username || "").trim().toLowerCase();
  const password = String((req.body || {}).password || "");
  if(!/^[a-z0-9_.]{3,24}$/.test(uname)){
    return res.json({ ok: false, error: "نام کاربری: ۳ تا ۲۴ حرف انگلیسی کوچک، عدد، نقطه یا آندرلاین" });
  }
  if(password.length < 4){
    return res.json({ ok: false, error: "رمز عبور حداقل ۴ کاراکتر باشد" });
  }
  if(credentials.users[uname]){
    return res.json({ ok: false, error: "این نام کاربری قبلاً گرفته شده — یکی دیگر انتخاب کن" });
  }
  const c = ((rl && rl.count) || 0) + 1;
  trialCreates.set(ip, { count: c, since: rl ? rl.since : now, until: c >= 3 ? now + 60 * 60 * 1000 : 0 });
  const salt = crypto.randomBytes(16).toString("hex");
  const gid = "trial_" + uname.replace(/[^a-z0-9_]/g, "") + "_" + crypto.randomBytes(2).toString("hex");
  credentials.users[uname] = {
    gid, salt, hash: hashPass(password, salt), name: uname, createdAt: now,
    expiresAt: now + 24 * 60 * 60 * 1000, trial: true
  };
  saveCredentials();
  /* ساخت فوری حساب ایزوله تا ورود بی‌درنگ کار کند */
  if(!users.get(gid)) ensureUser(gid, { name: uname, email: "" }).loadLocal();
  console.log("🎁 حساب رایگان ۲۴ ساعته ساخته شد:", uname, "از", ip);
  res.json({ ok: true, username: uname, expiresAt: credentials.users[uname].expiresAt });
});

/* ---------- STATUS / DATA ---------- */
/* v12.2.6: پنل کاربر روی خود سرور (هم‌دامنه با API — رفع مشکل کوکی iOS برای دسترسی افراد غیر سا‌وری) */
/* هسته خالص: پنل روی Cloudflare است — ریشه به پنل کاربر می‌رود */
app.get("/", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.redirect("https://web.minibot.online");
});


app.get("/api/status", (req, res) => {
  const u = req.user;
  const ov = adminOverrides(u.gid);
  const cfg = Object.assign({}, u.runtimeConfig);
  if(!ov.allowDup) cfg.enabled = false; /* نمایش وضعیت واقعی: بخش قفل = تیک خاموش */
  res.json({
    state: u.connectionState, qr: u.currentQR, qrImage: u.currentQRImage, botNumber: u.botNumber,
    /* v28.9: کد خطای آخر و شمارنده‌ها برای عیب‌یابی اتصال در پنل */
    lastCode: (u.lastCode === undefined ? null : u.lastCode), lastError: u.lastErrorMsg || "", failCount: u.failCount || 0,
    groups: u.groupsCache, config: cfg,
    features: featureMap(u.gid),
    models: { text: TEXT_MODEL, vision: VISION_MODEL },
    keys: keyManager.power(),
    queue: { pending: u.queue.length, busy: u.isProcessing }
  });
});

/* ---------- v29.4: لینک عمومی نمایش QR ----------
   برای کاربرانی که نمی‌توانند مراحل اتصال را در پنل انجام دهند: یک لینک ساده که
   همیشه کد QR زنده‌ی همان حساب را نشان می‌دهد و پس از اتصال، «متصل شد» را.
   توکن از HMAC رمز سشن و شناسه حساب ساخته می‌شود؛ با ری‌استارت عوض نمی‌شود. */
function publicQrToken(gid){
  if(!gid) return "";
  return crypto.createHmac("sha256", SESSION_SECRET).update("public-qr:" + gid).digest("hex").slice(0, 32);
}

function userByQrToken(token){
  const t = String(token || "").toLowerCase();
  if(!/^[a-f0-9]{32}$/.test(t)) return null;
  for(const [gid, u] of users.entries()){
    if(publicQrToken(gid) === t) return u;
  }
  return null;
}

/* بدون کوکی سشن — فقط توکن لینک */
app.get("/api/public/qr/:token", async (req, res) => {
  res.set("Cache-Control", "no-store");
  const u = userByQrToken(req.params.token);
  if(!u) return res.status(404).json({ ok: false, error: "این لینک معتبر نیست" });
  /* ربات بالا نیست؟ اتصال را شروع کن تا کد تازه ساخته شود (لینک باید همیشه کد داشته باشد) */
  if(!u.sock && !u.connecting && u.connectionState !== "connected"){
    u.connect().catch(() => {});
  }
  const st = u.connectionState;
  const qr = u.currentQR;
  let qrImage = null;
  if(st !== "connected" && qr){
    try{
      if(u.publicQrSrc !== qr){
        u.publicQrSrc = qr;
        u.publicQrImg = await QRCode.toDataURL(qr, { margin: 1, width: 720 });
      }
      qrImage = u.publicQrImg;
    }catch(e){ qrImage = u.currentQRImage; }
  }
  res.json({
    ok: true,
    state: st,
    name: u.meta.name || "",
    botNumber: st === "connected" ? (u.botNumber || null) : null,
    qr: st === "connected" ? null : (qr || null),
    qrImage: st === "connected" ? null : qrImage,
    ts: Date.now()
  });
});

/* پنل مدیریت: فهرست لینک‌های QR همه حساب‌ها */
app.get("/api/admin/qr-links", (req, res) => {
  res.set("Cache-Control", "no-store");
  const base = String(req.query.base || "https://mb.minibot.online/q/");
  const list = [];
  for(const [gid, u] of users.entries()){
    const token = publicQrToken(gid);
    list.push({
      gid, username: credForGid(gid) || "", name: u.meta.name || "",
      state: u.connectionState, botNumber: u.botNumber || null,
      token, url: base + token
    });
  }
  list.sort((a, b) => String(a.username).localeCompare(String(b.username)));
  res.json({ ok: true, links: list });
});

/* v12.2.7: اتصال با شماره موبایل (کد اتصال) — بدون QR، الگوی Knight Bot */
app.post("/api/pair", async (req, res) => {
  const u = req.user;
  if(u.connectionState === "connected") return res.status(400).json({ ok: false, error: "واتساپ از قبل متصل است" });
  /* v28.13: +، فاصله، خط تیره، ۰۰ و صفر اول پذیرفته می‌شود */
  const phone = normPhone((req.body || {}).phone);
  if(phone.length < 9 || phone.length > 15){
    return res.status(400).json({ ok: false, error: "شماره کامل نیست — با کد کشور وارد کن (مثل 93745872028 یا 0745872028)" });
  }
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  try{
    /* v28.9: کد اتصال به QR نیاز ندارد. قبلاً تا آمدن QR صبر می‌کرد؛
       اگر واتساپ نشست را رد می‌کرد (405) هیچ QR‌ای نمی‌آمد و درخواست کد هم شکست می‌خورد. */
    if(!u.sock && !u.connecting) u.connect().catch(e => console.error("خطای اتصال:", e.message));
    let waited = 0;
    while(waited < 20000 && !u.sock && u.connectionState !== "connected"){ await sleep(400); waited += 400; }
    if(u.connectionState === "connected") return res.json({ ok: false, error: "واتساپ از قبل متصل است" });
    if(!u.sock) return res.status(503).json({ ok: false, error: "ربات آماده نشد — چند لحظه بعد دوباره تلاش کن" });

    /* سوکت ساخته شد؛ کمی صبر تا اتصال وب‌سوکت باز شود (بدون نیاز به QR) */
    waited = 0;
    while(waited < 8000 && u.connectionState === "disconnected"){ await sleep(400); waited += 400; }
    if(u.connectionState === "disconnected"){
      const c = u.lastCode ? " (کد " + u.lastCode + ")" : "";
      return res.status(503).json({ ok: false, error: "واتساپ فعلاً اتصال این دستگاه را قبول نمی‌کند" + c + " — از گوشی، دستگاه‌های قدیمیِ لینک‌شده را بردار و ۱ دقیقه بعد دوباره تلاش کن" });
    }

    let lastErr = null, code = null;
    for(let attempt = 1; attempt <= 3; attempt++){
      try{
        const raw = await u.sock.requestPairingCode(phone);
        code = String(raw || "").match(/.{1,4}/g).join("-");
        console.log("🔑 [" + u.gid.slice(0, 10) + "] کد اتصال برای " + phone + " صادر شد: " + code);
        break;
      }catch(e){
        lastErr = e;
        console.warn("تلاش " + attempt + " برای کد اتصال ناموفق:", e.message);
        if(attempt < 3) await sleep(attempt * 3000);
      }
    }
    if(!code){
      const msg = String((lastErr && lastErr.message) || "");
      const rejected = /connection failure|405|403|bad request|500/i.test(msg);
      return res.status(500).json({
        ok: false,
        error: rejected
          ? "واتساپ درخواست کد را رد کرد — در واتساپ گوشی، «دستگاه‌های مرتبط» را باز کن، دستگاه‌های قدیمی را بردار و ۱ تا ۲ دقیقه بعد دوباره تلاش کن"
          : "دریافت کد ناموفق بود" + (msg ? " (" + msg + ")" : "") + " — دوباره تلاش کن"
      });
    }
    res.json({ ok: true, code });
  }catch(e){
    console.error("خطای کد اتصال:", e.message);
    res.status(500).json({ ok: false, error: "خطای غیرمنتظره — دوباره تلاش کن" });
  }
});

/* v32.2: ورود با سشن — نشست آماده (creds.json) به‌جای QR یا کد اتصال
   body: { session: "KnightBot!H4sIA..." }  یا  { session: { ...creds } } */
app.post("/api/session-import", async (req, res) => {
  const u = req.user;
  const body = req.body || {};
  const raw = body.session || body.creds || body.text || body.data;
  if(!raw) return res.status(400).json({ ok: false, error: "رشته‌ی سشن خالی است — کادر سشن را پر کن" });
  try{
    const out = await u.importSession(raw);
    res.status(out.ok ? 200 : 400).json(out);
  }catch(e){
    console.error("خطای ورود با سشن [" + u.gid.slice(0, 10) + "]:", e.message);
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.get("/api/keys", async (req, res) => {
  await keyManager.refreshStatus();
  res.json({ keys: keyManager.power() });
});

app.get("/api/receipts", (req, res) => res.json({ receipts: req.user.getReceiptsForPanel() }));

/* v33.2: حساب فیش و پول در پنل کاربر — آمار + فهرست گروه‌های قابل انتخاب */
function tallyAvailable(u){
  const sel = new Set((u.tallyCfg.groups || []).map(g => g.jid));
  const out = [], seen = new Set();
  for(const g of (u.groupsCache || [])){
    if(!g || !g.jid || seen.has(g.jid)) continue;
    seen.add(g.jid);
    out.push({ jid: g.jid, name: g.name || u.groupNameOf(g.jid) || g.jid, selected: sel.has(g.jid) });
  }
  /* گروهی که قبلاً انتخاب شده ولی در کش نیست، از فهرست بیرون نیفتد */
  for(const g of (u.tallyCfg.groups || [])){
    if(!g || !g.jid || seen.has(g.jid)) continue;
    seen.add(g.jid);
    out.push({ jid: g.jid, name: g.name || u.groupNameOf(g.jid) || g.jid, selected: true });
  }
  return out;
}

app.get("/api/tally", (req, res) => {
  res.set("Cache-Control", "no-store");
  const u = req.user;
  res.json({ ok: true, data: u.getTallyForPanel(), available: tallyAvailable(u), report: u.tallyReportCfg() });
});

/* کاربر خودش گروه‌های شمارش را انتخاب می‌کند (همان کاری که ادمین می‌کرد) */
app.post("/api/tally-group", (req, res) => {
  const u = req.user;
  const jid = String((req.body && req.body.jid) || "");
  if(!jid.endsWith("@g.us")) return res.status(400).json({ ok: false, error: "گروه نامعتبر" });
  if(!Array.isArray(u.tallyCfg.groups)) u.tallyCfg.groups = [];
  const idx = u.tallyCfg.groups.findIndex(g => g.jid === jid);
  if(idx >= 0) u.tallyCfg.groups.splice(idx, 1);
  else u.tallyCfg.groups.push({ jid, name: String((req.body && req.body.name) || u.groupNameOf(jid) || "") });
  u.saveTallyCfg(); /* v35: پاسخ فوری */
  res.json({ ok: true, toggled: idx < 0, count: u.tallyCfg.groups.length, data: u.getTallyForPanel(), available: tallyAvailable(u) });
  backupNow(u.gid, "انتخاب گروه شمارش");
});

/* v33.4: کلید روشن/خاموش حساب فیش و پول — مثل دو قابلیت دیگر صرافی */
app.post("/api/tally-toggle", (req, res) => {
  const u = req.user;
  u.tallyCfg.enabled = !!(req.body && req.body.enabled);
  u.saveTallyCfg(); /* v35: بدون انتظار برای گیت‌هاب — کلید همان لحظه عوض می‌شود */
  res.json({ ok: true, enabled: u.tallyEnabled(), data: u.getTallyForPanel() });
  try{ u.broadcast({ type: "tally", tally: u.getTallyForPanel() }); }catch(e){}
  backupNow(u.gid, "کلید حساب فیش");
});

/* v33.5: تنظیمات راپورت روزانه PDF (روشن/خاموش + ساعت) */
app.post("/api/tally-report", (req, res) => {
  const u = req.user;
  const b = req.body || {};
  if(b.enabled !== undefined) u.tallyCfg.reportEnabled = !!b.enabled;
  if(b.time !== undefined){
    const t = String(b.time || "").trim();
    if(!/^\d{1,2}:\d{2}$/.test(t)) return res.status(400).json({ ok: false, error: "ساعت نامعتبر است" });
    const parts = t.split(":").map(Number);
    if(parts[0] > 23 || parts[1] > 59) return res.status(400).json({ ok: false, error: "ساعت نامعتبر است" });
    u.tallyCfg.reportTime = String(parts[0]).padStart(2, "0") + ":" + String(parts[1]).padStart(2, "0");
  }
  u.saveTallyCfg(); /* v35: پاسخ فوری */
  res.json({ ok: true, report: u.tallyReportCfg(), data: u.getTallyForPanel() });
  backupNow(u.gid, "تنظیم راپورت حساب فیش");
});

/* ارسال آزمایشی/دستی گزارش یک روز */
app.post("/api/tally-report-send", async (req, res) => {
  const u = req.user;
  const day = String((req.body && req.body.day) || "") || tallyNow();
  const r = await u.sendTallyReports(day);
  res.status(r.ok ? 200 : 400).json(Object.assign({ report: u.tallyReportCfg() }, r));
});

/* v33.10: دانلود PDF دفتر حساب یک گروه (کل تاریخچه) */
app.get("/api/tally-report-pdf", async (req, res) => {
  try{
    const u = req.user;
    const jid = String((req.query && req.query.jid) || "");
    if(!jid.endsWith("@g.us")) return res.status(400).json({ ok: false, error: "گروه نامعتبر" });
    const rows = u.tallyAllRows(jid);
    if(!rows.length) return res.status(404).json({ ok: false, error: "برای این گروه فیشی شمرده نشده" });
    const g = u.tallyGroup(jid) || {};
    const name = g.name || u.groupNameOf(jid) || "GROUP";
    const buf = await buildGroupLedgerPdf({
      groupName: name, rows,
      fromDay: rows[0].day, toDay: rows[rows.length - 1].day
    });
    /* v36.1: نام فارسی در هدر HTTP مجاز نیست (ERR_INVALID_CHAR) — این باعث می‌شد
       دانلود PDF برای گروه‌های با نام فارسی ۵۰۰ بدهد. نام ASCII + UTF-8 (RFC 5987). */
    const asciiName = String(name).replace(/[^\x20-\x7E]+/g, "_").replace(/["\\]/g, "").replace(/_+/g, "_").slice(0, 40) || "group";
    const utf8Name = encodeURIComponent(String(name || "group").slice(0, 60)).replace(/['()*]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase());
    res.set("Content-Type", "application/pdf");
    res.set("Content-Disposition", 'attachment; filename="' + asciiName + '-report.pdf"; filename*=UTF-8\'\'' + utf8Name + '-report.pdf');
    res.set("Cache-Control", "no-store");
    res.send(buf);
  }catch(e){
    console.error("tally-report-pdf:", e.message);
    res.status(500).json({ ok: false, error: "ساخت PDF ناموفق بود" });
  }
});

/* v22: ثبت دستی فیش — فایل از گوشی کاربر مستقیم به ربات
   همین مسیر تشخیص تکراری واتساپ را طی می‌کند تا اگر بعداً همان فیش در گروه آمد، تکراری اعلام شود */
app.post("/api/receipts/manual", async (req, res) => {
  try{
    const u = req.user;
    let raw = String((req.body && (req.body.file || req.body.image)) || "");
    let mimetype = String((req.body && req.body.mimetype) || "");
    if(!raw) return res.status(400).json({ ok: false, error: "فایلی انتخاب نشد" });

    const dm = /^data:([^;,]+);base64,([\s\S]+)$/.exec(raw);
    if(dm){ mimetype = dm[1]; raw = dm[2]; }
    raw = raw.replace(/\s+/g, "");
    if(!raw || raw.length > 9 * 1024 * 1024)
      return res.status(413).json({ ok: false, error: "حجم فایل زیاد است (حداکثر ۶ مگابایت)" });

    let buffer = null;
    try{ buffer = Buffer.from(raw, "base64"); }catch(e){ buffer = null; }
    if(!buffer || !buffer.length) return res.status(400).json({ ok: false, error: "فایل نامعتبر است" });

    if(planInfo(u.gid).expired) return res.status(403).json({ ok: false, error: "پلن شما منقضی شده است" });

    const isPdf = /pdf/i.test(mimetype) || buffer.slice(0, 4).toString() === "%PDF";
    const rawLimit = isPdf ? Math.min(MAX_PDF_SIZE, MANUAL_RAW_MAX) : MANUAL_RAW_MAX;
    if(buffer.length > rawLimit)
      return res.status(413).json({ ok: false, error: isPdf ? "حجم PDF بیش از حد مجاز است" : "حجم عکس بیش از حد مجاز است" });

    if(manualActive >= MANUAL_MAX_CONCURRENT)
      return res.status(429).json({ ok: false, error: "چند فیش دستی هم‌زمان در حال پردازش است؛ چند لحظه بعد دوباره تلاش کن" });

    manualActive++;
    try{
      const out = await u.handleManualReceipt(buffer, mimetype, isPdf);
      return res.json(out);
    }finally{ manualActive--; }
  }catch(e){
    console.error("manual receipt:", e.message);
    return res.status(500).json({ ok: false, error: "خطا در پردازش فیش" });
  }
});

/* v9.8.9: عکس نمایه گروه — با کش حافظه (۱۲ ساعت)؛ اگر عکس نبود 404 و پنل حرف اول را نشان می‌دهد */
app.get("/api/group-pic", async (req, res) => {
  const jid = String(req.query.jid || "");
  if(!jid.endsWith("@g.us")) return res.status(400).end();
  const u = req.user;
  try{
    const hit = u.picCache[jid];
    if(hit && Date.now() - hit.ts < 12 * 3600 * 1000){
      res.set("Content-Type", hit.ct || "image/jpeg");
      res.set("Cache-Control", "private, max-age=43200");
      return res.end(Buffer.from(hit.b64, "base64"));
    }
    if(!u.sock) return res.status(404).end();
    if(typeof u.sock.profilePictureUrl !== "function") return res.status(404).end();
    const url = await u.sock.profilePictureUrl(jid, "preview");
    if(!url) return res.status(404).end();
    const r = await fetch(url);
    if(!r.ok) return res.status(404).end();
    const ct = r.headers.get("content-type") || "image/jpeg";
    if(!ct.startsWith("image/")) return res.status(404).end();
    const buf = Buffer.from(await r.arrayBuffer());
    u.picCache[jid] = { b64: buf.toString("base64"), ct, ts: Date.now() };
    res.set("Content-Type", ct);
    res.set("Cache-Control", "private, max-age=43200");
    res.end(buf);
  }catch(e){
    res.status(404).end();
  }
});

app.delete("/api/receipts/:id", (req, res) => {
  const u = req.user;
  const idx = u.receipts.list.findIndex(r => r.id === req.params.id);
  if(idx < 0) return res.json({ ok: false, error: "not found" });
  u.receipts.list.splice(idx, 1);
  u.saveReceipts();
  u.rebuildHashIndex(); /* v18: هش حذف‌شده نباید فیش تازه را تکراری اعلام کند */
  u.broadcast({ type: "receipts", receipts: u.getReceiptsForPanel() });
  res.json({ ok: true });
});

app.delete("/api/receipts", (req, res) => {
  const u = req.user;
  u.receipts = { list: [] };
  u.saveReceipts();
  u.rebuildHashIndex();
  u.broadcast({ type: "receipts", receipts: [] });
  res.json({ ok: true });
});

/* ---------- v30: زمان‌سنج نگهداری فیش‌ها ----------
   کاربر مدت دلخواه (روز) را انتخاب می‌کند؛ فیش‌های قدیمی‌تر خودکار حذف می‌شوند.
   days = 0 یعنی خاموش. اعمال فوری روی داده‌ی موجود + نگهداری در config.json */
app.get("/api/retention", (req, res) => {
  const u = req.user;
  const days = parseInt((u.runtimeConfig || {}).retentionDays, 10) || 0;
  const list = (u.receipts && u.receipts.list) || [];
  let oldest = 0;
  for(const r of list){ const t = r.timestamp || 0; if(t && (!oldest || t < oldest)) oldest = t; }
  res.json({ ok: true, days, count: list.length, oldest: oldest || null });
});

app.post("/api/retention", (req, res) => {
  const u = req.user;
  const raw = (req.body || {}).days;
  let days = parseInt(raw, 10);
  if(isNaN(days) || days < 0) return res.json({ ok: false, error: "مقدار نامعتبر است" });
  if(days > 365) days = 365;
  u.runtimeConfig.retentionDays = days;
  u.saveConfig();
  const removed = u.purgeOldReceipts(days);
  u.broadcastState();
  u.broadcast({ type: "receipts", receipts: u.getReceiptsForPanel() });
  res.json({ ok: true, days, removed, count: (u.receipts.list || []).length });
});

/* ---------- v32: OTP API — پنل کاربر ----------
   کاربر خودش امکان را روشن می‌کند، کلید می‌سازد و قالب پیام را می‌نویسد.
   اجازه‌ی داشتن امکان از پنل ادمین (FEATURE_CATALOG) می‌آید. */
app.get("/api/otp", (req, res) => {
  res.set("Cache-Control", "no-store");
  const u = req.user;
  const st = otpStateFor(u.gid);
  res.json({
    ok: true,
    feature: featureAllowed(u.gid, "otp_api"),
    enabled: !!st.enabled,
    template: st.template || OTP_DEFAULT_TEMPLATE,
    defaultTemplate: OTP_DEFAULT_TEMPLATE,
    dailyLimit: st.dailyLimit,
    sentToday: otpSentToday(st),
    keys: st.keys.map(otpPublicKey),
    stats: st.stats,
    connected: !!u.sock,
    limits: { codeTtl: Math.round(OTP_CODE_TTL / 1000), maxTries: OTP_MAX_TRIES, gap: Math.round(OTP_GAP_MS / 1000), perHour: OTP_HOUR_MAX, perDay: OTP_DAY_MAX, maxKeys: OTP_MAX_KEYS }
  });
});

app.post("/api/otp", (req, res) => {
  const u = req.user;
  if(!featureAllowed(u.gid, "otp_api")){
    return res.status(403).json({ ok: false, error: "امکان OTP API برای شما فعال نشده است — از پشتیبانی بخواهید" });
  }
  const st = otpStateFor(u.gid);
  const b = req.body || {};
  const action = String(b.action || "").trim();
  const save = () => { otpSave(u.gid); try{ u.broadcastState(); }catch(e){} };

  if(action === "enable"){
    st.enabled = true; save();
    return res.json({ ok: true, enabled: true, template: st.template || OTP_DEFAULT_TEMPLATE, dailyLimit: st.dailyLimit });
  }
  if(action === "disable"){
    st.enabled = false; save();
    return res.json({ ok: true, enabled: false });
  }
  if(action === "new-key"){
    const active = st.keys.filter(k => !k.revoked).length;
    if(active >= OTP_MAX_KEYS) return res.json({ ok: false, error: "حداکثر " + OTP_MAX_KEYS + " کلید فعال — یکی را باطل کن" });
    const raw = "mb_live_" + crypto.randomBytes(24).toString("hex");
    const key = {
      id: crypto.randomBytes(6).toString("hex"),
      label: String(b.label || "").trim().slice(0, 40) || ("کلید " + (st.keys.length + 1)),
      hash: otpHash(raw), prefix: raw.slice(0, 12), last4: raw.slice(-4),
      createdAt: Date.now(), revoked: false, dayKey: "", dayCount: 0
    };
    st.keys.push(key);
    otpKeyIndex.set(key.hash, { gid: u.gid, id: key.id });
    save();
    console.log("🔑 [OTP] کلید تازه برای «" + (u.meta.name || u.gid.slice(0, 10)) + "»");
    return res.json({ ok: true, key: raw, info: otpPublicKey(key), keys: st.keys.map(otpPublicKey) });
  }
  if(action === "revoke"){
    const key = st.keys.find(k => k.id === String(b.id || ""));
    if(!key) return res.json({ ok: false, error: "کلید پیدا نشد" });
    key.revoked = true; key.revokedAt = Date.now();
    otpKeyIndex.delete(key.hash);
    save();
    return res.json({ ok: true, keys: st.keys.map(otpPublicKey) });
  }
  if(action === "template"){
    const t = String(b.text || "").trim();
    if(t.length > 300) return res.json({ ok: false, error: "متن قالب بلند است (حداکثر ۳۰۰ نویسه)" });
    if(t && t.indexOf("{code}") < 0) return res.json({ ok: false, error: "قالب باید شامل {code} باشد" });
    st.template = t; save();
    return res.json({ ok: true, template: st.template || OTP_DEFAULT_TEMPLATE });
  }
  if(action === "limit"){
    const n = parseInt(b.dailyLimit, 10);
    if(isNaN(n)) return res.json({ ok: false, error: "عدد نامعتبر است" });
    st.dailyLimit = Math.max(OTP_MIN_DAILY, Math.min(OTP_MAX_DAILY, n));
    save();
    return res.json({ ok: true, dailyLimit: st.dailyLimit });
  }
  res.json({ ok: false, error: "اکشن نامعتبر است" });
});

/* ---------- v32: OTP API — مسیرهای عمومی (فقط x-api-key) ---------- */
app.post("/api/public/otp/send", async (req, res) => {
  res.set("Cache-Control", "no-store");
  try{
    if(!otpIpOk(otpClientIp(req))) return res.status(429).json({ ok: false, error: "درخواست بیش از حد از این IP" });
    const a = otpKeyAuth(req, true);
    if(!a.ok) return res.status(a.code).json({ ok: false, error: a.error });
    const gid = a.gid, key = a.key, st = a.st, u = a.u;
    const b = req.body || {};
    const phone = normPhone(b.phone);
    if(!phone || phone.length < 8 || phone.length > 15) return res.status(400).json({ ok: false, error: "شماره نامعتبر است" });
    const now = Date.now();
    const day = otpToday();
    /* سقف روزانه هر کلید */
    if(key.dayKey !== day){ key.dayKey = day; key.dayCount = 0; }
    if((key.dayCount || 0) >= st.dailyLimit){
      st.stats.lastError = "سقف روزانه کلید پر شد"; st.stats.lastAt = now; otpSave(gid);
      return res.status(429).json({ ok: false, error: "سقف روزانه این کلید پر شده است" });
    }
    /* محدودیت‌های هر شماره */
    const rec = st.numbers[phone] || { lastSent: 0, hourStart: 0, hourCount: 0, dayKey: "", dayCount: 0 };
    if(rec.lastSent && now - rec.lastSent < OTP_GAP_MS){
      const wait = Math.ceil((OTP_GAP_MS - (now - rec.lastSent)) / 1000);
      return res.status(429).json({ ok: false, error: "برای این شماره کمی صبر کن", retryAfter: wait });
    }
    if(rec.dayKey !== day){ rec.dayKey = day; rec.dayCount = 0; }
    if((rec.dayCount || 0) >= OTP_DAY_MAX) return res.status(429).json({ ok: false, error: "سقف روزانه این شماره پر شده است" });
    if(!rec.hourStart || now - rec.hourStart > 3600000){ rec.hourStart = now; rec.hourCount = 0; }
    if((rec.hourCount || 0) >= OTP_HOUR_MAX) return res.status(429).json({ ok: false, error: "سقف ساعتی این شماره پر شده است" });
    /* قالب */
    const tpl = String(b.template || st.template || OTP_DEFAULT_TEMPLATE);
    if(tpl.indexOf("{code}") < 0) return res.status(400).json({ ok: false, error: "قالب باید شامل {code} باشد" });
    const code = String(crypto.randomInt(100000, 1000000));
    const jid = phone + "@s.whatsapp.net";
    try{
      await u.sock.sendMessage(jid, { text: tpl.replace(/\{code\}/g, code) });
    }catch(e){
      st.stats.lastError = "ارسال ناموفق: " + ((e && e.message) ? e.message : "خطا");
      st.stats.lastAt = now; otpSave(gid);
      return res.status(502).json({ ok: false, error: "ارسال از واتساپ ناموفق بود" });
    }
    otpCodes.set(gid + "|" + phone, { hash: otpHash(code), exp: now + OTP_CODE_TTL, tries: 0 });
    rec.lastSent = now; rec.hourCount = (rec.hourCount || 0) + 1; rec.dayCount = (rec.dayCount || 0) + 1;
    st.numbers[phone] = rec;
    key.dayCount = (key.dayCount || 0) + 1;
    st.stats.sent = (st.stats.sent || 0) + 1; st.stats.lastAt = now; st.stats.lastError = "";
    otpSave(gid);
    res.json({ ok: true, sent: true, phone, expiresIn: Math.round(OTP_CODE_TTL / 1000) });
  }catch(e){
    console.error("otp/send:", e.message);
    res.status(500).json({ ok: false, error: "خطای سرور" });
  }
});

app.post("/api/public/otp/verify", (req, res) => {
  res.set("Cache-Control", "no-store");
  try{
    if(!otpIpOk(otpClientIp(req))) return res.status(429).json({ ok: false, error: "درخواست بیش از حد از این IP" });
    const a = otpKeyAuth(req, false);
    if(!a.ok) return res.status(a.code).json({ ok: false, error: a.error });
    const gid = a.gid, st = a.st;
    const b = req.body || {};
    const phone = normPhone(b.phone);
    const code = String(b.code || "").replace(/[^0-9]/g, "");
    if(!phone) return res.status(400).json({ ok: false, error: "شماره نامعتبر است" });
    if(!/^\d{6}$/.test(code)) return res.status(400).json({ ok: false, error: "کد باید ۶ رقم باشد" });
    const k = gid + "|" + phone;
    const rec = otpCodes.get(k);
    if(!rec) return res.json({ ok: true, verified: false, error: "کدی برای این شماره صادر نشده یا منقضی شده است" });
    if(Date.now() > rec.exp){ otpCodes.delete(k); return res.json({ ok: true, verified: false, error: "کد منقضی شده است" }); }
    if(rec.tries >= OTP_MAX_TRIES){ otpCodes.delete(k); return res.json({ ok: true, verified: false, error: "تلاش زیاد — کد باطل شد" }); }
    if(rec.hash !== otpHash(code)){
      rec.tries++;
      st.stats.failed = (st.stats.failed || 0) + 1; st.stats.lastAt = Date.now(); otpSave(gid);
      const left = OTP_MAX_TRIES - rec.tries;
      if(left <= 0){ otpCodes.delete(k); return res.json({ ok: true, verified: false, error: "تلاش زیاد — کد باطل شد" }); }
      return res.json({ ok: true, verified: false, error: "کد نادرست است", triesLeft: left });
    }
    otpCodes.delete(k); /* یک‌بارمصرف */
    st.stats.verified = (st.stats.verified || 0) + 1; st.stats.lastAt = Date.now(); otpSave(gid);
    res.json({ ok: true, verified: true, phone });
  }catch(e){
    console.error("otp/verify:", e.message);
    res.status(500).json({ ok: false, error: "خطای سرور" });
  }
});


/* ---------- GROUPS / CONFIG ---------- */

app.post("/api/select-group", (req, res) => {
  const u = req.user;
  if(!adminOverrides(u.gid).allowDup) return res.status(403).json({ ok: false, error: "بخش فیش تکراری برای شما فعال نیست" });
  const { jid, name } = req.body;
  if(!jid) return res.json({ ok: false, error: "jid لازم است" });
  const idx = u.runtimeConfig.targetGroups.findIndex(t => t.jid === jid);
  if(idx >= 0){
    u.runtimeConfig.targetGroups.splice(idx, 1);
    u.saveConfig(); u.broadcastState();
    return res.json({ ok: true, selected: false, count: u.runtimeConfig.targetGroups.length });
  }
  /* v19: هیچ سقف گروهی وجود ندارد */
  u.runtimeConfig.targetGroups.push({ jid, name: name || "" });
  u.saveConfig(); u.broadcastState();
  res.json({ ok: true, selected: true, count: u.runtimeConfig.targetGroups.length });
});

app.post("/api/clear-group", (req, res) => {
  const u = req.user;
  if(!adminOverrides(u.gid).allowDup) return res.status(403).json({ ok: false, error: "بخش فیش تکراری برای شما فعال نیست" });
  u.runtimeConfig.targetGroups = [];
  u.saveConfig(); u.broadcastState();
  res.json({ ok: true });

app.post("/api/select-all-groups", (req, res) => {
  const u = req.user;
  if(!adminOverrides(u.gid).allowDup) return res.status(403).json({ ok: false, error: "بخش فیش تکراری برای شما فعال نیست" });
  let all = (u.groupsCache || []).map(g => ({ jid: g.jid, name: g.name || "" }));
  /* v19: هیچ سقف گروهی وجود ندارد */
  u.runtimeConfig.targetGroups = all;
  u.saveConfig(); u.broadcastState();
  res.json({ ok: true, count: u.runtimeConfig.targetGroups.length });
});
});

app.post("/api/allowed-numbers", (req, res) => {
  const u = req.user;
  if(!adminOverrides(u.gid).allowDup) return res.status(403).json({ ok: false, error: "بخش فیش تکراری برای شما فعال نیست" });
  u.runtimeConfig.allowedNumbers = (req.body.numbers || []).filter(n => /^\d+$/.test(n));
  u.saveConfig(); u.broadcastState();
  res.json({ ok: true });
});

app.post("/api/toggle", (req, res) => {
  const u = req.user;
  if(!adminOverrides(u.gid).allowDup) return res.status(403).json({ ok: false, error: "بخش فیش تکراری برای شما فعال نیست" });
  const on = !!req.body.enabled;
  const info = planInfo(u.gid);
  if(on && info.expired) return res.status(403).json({ ok: false, error: "اشتراک منقضی شده — برای تمدید با پشتیبانی تماس بگیر" });
  u.runtimeConfig.enabled = on;
  /* v19: قابلیت‌ها مستقل هستند و هیچ محدودیتی ندارند */
  u.saveConfig(); u.broadcastState();
  res.json({ ok: true });
});

app.post("/api/refresh-groups", async (req, res) => {
  const u = req.user;
  if(!adminOverrides(u.gid).allowDup) return res.status(403).json({ ok: false, error: "بخش فیش تکراری برای شما فعال نیست" });
  try{ await u.fetchGroups(); res.json({ ok: true, groups: u.groupsCache }); }
  catch(e){ res.json({ ok: false, error: e.message }); }
});

/* ---------- واسطه تایید فیش ---------- */

app.get("/api/confirm", (req, res) => res.json(req.user.confirmPublic()));

app.post("/api/confirm/toggle", (req, res) => {
  const u = req.user;
  if(!adminOverrides(u.gid).allowConfirm) return res.status(403).json({ ok: false, error: "بخش فیش به تأیید برای شما فعال نیست" });
  const on = !!req.body.enabled;
  const info = planInfo(u.gid);
  if(on && info.expired) return res.status(403).json({ ok: false, error: "اشتراک منقضی شده — برای تمدید با پشتیبانی تماس بگیر" });
  u.confirmCfg.enabled = on;
  /* v19: قابلیت‌ها مستقل هستند و هیچ محدودیتی ندارند */
  u.saveConfirm(); u.broadcastState();
  res.json({ ok: true });
});

app.post("/api/confirm/owner", (req, res) => {
  const u = req.user;
  if(!adminOverrides(u.gid).allowConfirm) return res.status(403).json({ ok: false, error: "بخش فیش به تأیید برای شما فعال نیست" });
  const { jid, name } = req.body;
  if(!jid || !jid.endsWith("@s.whatsapp.net")) return res.json({ ok: false, error: "شماره معتبر نیست" });
  u.confirmCfg.ownerJid = jid;
  u.confirmCfg.ownerName = name || "";
  u.saveConfirm(); u.broadcastState();
  res.json({ ok: true });
});

app.post("/api/confirm/owner-clear", (req, res) => {
  const u = req.user;
  if(!adminOverrides(u.gid).allowConfirm) return res.status(403).json({ ok: false, error: "بخش فیش به تأیید برای شما فعال نیست" });
  u.confirmCfg.ownerJid = null;
  u.confirmCfg.ownerName = "";
  u.saveConfirm(); u.broadcastState();
  res.json({ ok: true });
});

app.post("/api/confirm/select-group", (req, res) => {
  const u = req.user;
  if(!adminOverrides(u.gid).allowConfirm) return res.status(403).json({ ok: false, error: "بخش فیش به تأیید برای شما فعال نیست" });
  const { jid, name } = req.body;
  if(!jid) return res.json({ ok: false, error: "jid لازم است" });
  const idx = u.confirmCfg.sourceGroups.findIndex(g => g.jid === jid);
  if(idx >= 0) u.confirmCfg.sourceGroups.splice(idx, 1);
  else u.confirmCfg.sourceGroups.push({ jid, name: name || "" });
  u.saveConfirm(); u.broadcastState();
  res.json({ ok: true, selected: idx < 0, count: u.confirmCfg.sourceGroups.length });
});

app.post("/api/confirm/clear-groups", (req, res) => {
  const u = req.user;
  if(!adminOverrides(u.gid).allowConfirm) return res.status(403).json({ ok: false, error: "بخش فیش به تأیید برای شما فعال نیست" });
  u.confirmCfg.sourceGroups = [];
  u.saveConfirm(); u.broadcastState();
  res.json({ ok: true });
});

app.post("/api/confirm/select-all-groups", (req, res) => {
  const u = req.user;
  if(!adminOverrides(u.gid).allowConfirm) return res.status(403).json({ ok: false, error: "بخش فیش به تأیید برای شما فعال نیست" });
  u.confirmCfg.sourceGroups = (u.groupsCache || []).map(g => ({ jid: g.jid, name: g.name || "" }));
  u.saveConfirm(); u.broadcastState();
  res.json({ ok: true, count: u.confirmCfg.sourceGroups.length });
});

app.post("/api/confirm/verifier-group", (req, res) => {
  const u = req.user;
  if(!adminOverrides(u.gid).allowConfirm) return res.status(403).json({ ok: false, error: "بخش فیش به تأیید برای شما فعال نیست" });
  const { jid, name } = req.body;
  if(!jid) return res.json({ ok: false, error: "jid لازم است" });
  if(!u.confirmCfg.verifierGroups) u.confirmCfg.verifierGroups = [];
  const idx = u.confirmCfg.verifierGroups.findIndex(g => g.jid === jid);
  if(idx >= 0) u.confirmCfg.verifierGroups.splice(idx, 1);
  else u.confirmCfg.verifierGroups.push({ jid, name: name || "" });
  u.saveConfirm(); u.broadcastState();
  res.json({ ok: true, selected: idx < 0, count: u.confirmCfg.verifierGroups.length });
});

app.post("/api/confirm/verifier-groups-clear", (req, res) => {
  const u = req.user;
  if(!adminOverrides(u.gid).allowConfirm) return res.status(403).json({ ok: false, error: "بخش فیش به تأیید برای شما فعال نیست" });
  u.confirmCfg.verifierGroups = [];
  u.saveConfirm(); u.broadcastState();
  res.json({ ok: true });
});

/* v25: اعضای گروه تأیید کننده + تنظیم ری‌اکشن‌های پذیرفته‌شده */
app.get("/api/confirm/group-members", async (req, res) => {
  const u = req.user;
  if(!adminOverrides(u.gid).allowConfirm) return res.status(403).json({ ok: false, error: "بخش فیش به تأیید برای شما فعال نیست" });
  const jid = String(req.query.jid || "");
  if(!jid || !jid.endsWith("@g.us")) return res.json({ ok: false, error: "jid گروه لازم است" });
  const vg = (u.confirmCfg.verifierGroups || []).find(v => v.jid === jid) || {};
  const vSet = (u.confirmCfg.verifierGroupSettings || {})[jid] || {};
  let members = [];
  try{
    if(!u.sock || u.connectionState !== "connected") return res.json({ ok: false, error: "واتساپ متصل نیست" });
    const meta = await u.sock.groupMetadata(jid);
    const names = u.confirmCfg.memberNames || {};
    const lidPn = u.confirmCfg.lidPn || {};
    const lm = u.sock.signalRepository && u.sock.signalRepository.lidMapping;
    const norm = (x) => { const v = String(x || ""); const at = v.indexOf("@"); return at < 0 ? v.split(":")[0] : v.slice(0, at).split(":")[0] + v.slice(at); };
    const digits = (x) => norm(x).split("@")[0];
    /* v26: هر عضو ممکن است با LID آمده باشد — شماره واقعی را تا جای ممکن پیدا می‌کنیم */
    members = await Promise.all((meta.participants || []).map(async p => {
      const raw = String(p.id || "");
      const bare = norm(raw);
      const isLid = bare.endsWith("@lid");
      let pnJid = norm(p.phoneNumber || p.pn || p.phoneNumberJid || "") || null;
      if(!pnJid && isLid){
        pnJid = lidPn[digits(bare)] || null;
        if(!pnJid && lm && lm.getPNForLID){
          try{ pnJid = norm(await lm.getPNForLID(bare)) || null; }catch(e){ pnJid = null; }
        }
      }
      if(!pnJid && bare.endsWith("@s.whatsapp.net")) pnJid = bare;
      const ids = [];
      const addId = (x) => { const v = norm(x); if(v && !ids.includes(v)) ids.push(v); };
      addId(raw); addId(p.lid); addId(pnJid); addId(p.phoneNumber);
      const pnNum = pnJid ? digits(pnJid) : "";
      const lidNum = digits(bare);
      let storeName = "";
      try{
        const c = u.sock.store && u.sock.store.contacts && u.sock.store.contacts[bare];
        storeName = (c && (c.name || c.notify || c.verifiedName)) || "";
      }catch(e){}
      const name = String(p.name || p.notify || names[raw] || (p.lid && names[norm(p.lid)]) || (pnJid && names[pnJid]) || storeName || "").trim();
      return {
        jid: raw,
        ids,                       /* همه شناسه‌های این عضو (LID و شماره) برای تطبیق ری‌اکشن */
        number: pnNum || lidNum,   /* شماره خالص اگر پیدا شد، وگرنه LID */
        isNumber: !!pnNum,
        name,
        admin: !!p.admin
      };
    }));
    members.sort((x, y) => String(x.name || x.number).localeCompare(String(y.name || y.number)));
  }catch(e){
    return res.json({ ok: false, error: "دریافت اعضای گروه ناموفق بود: " + e.message });
  }
  res.json({
    ok: true,
    jid,
    name: vg.name || "",
    mode: vSet.mode === "selected" ? "selected" : "all",
    reactors: vSet.reactors || [],
    receiptMode: vSet.receiptMode === "name" ? "name" : "all",
    receiptName: vSet.receiptName || "",
    members
  });
});

app.post("/api/confirm/verifier-group-reactors", (req, res) => {
  const u = req.user;
  if(!adminOverrides(u.gid).allowConfirm) return res.status(403).json({ ok: false, error: "بخش فیش به تأیید برای شما فعال نیست" });
  const { jid, mode, reactors } = req.body || {};
  if(!jid || !jid.endsWith("@g.us")) return res.json({ ok: false, error: "jid گروه لازم است" });
  const vg = (u.confirmCfg.verifierGroups || []).find(v => v.jid === jid);
  if(!vg) return res.json({ ok: false, error: "این گروه در فهرست تأیید کننده نیست" });
  if(!u.confirmCfg.verifierGroupSettings) u.confirmCfg.verifierGroupSettings = {};
  const list = Array.isArray(reactors) ? reactors.filter(x => typeof x === "string" && x).slice(0, 500) : [];
  const prevSet = u.confirmCfg.verifierGroupSettings[jid] || {};
  u.confirmCfg.verifierGroupSettings[jid] = Object.assign({}, prevSet, {
    mode: mode === "selected" ? "selected" : "all",
    reactors: list
  });
  u.saveConfirm(); u.broadcastState();
  res.json({ ok: true, mode: u.confirmCfg.verifierGroupSettings[jid].mode, count: list.length });
});

/* v28: فیلتر فیش‌های ارسالی به گروه تأیید کننده — همه فیش‌ها یا فقط فیش‌های یک نام گیرنده */
app.post("/api/confirm/verifier-group-receipt-filter", (req, res) => {
  const u = req.user;
  if(!adminOverrides(u.gid).allowConfirm) return res.status(403).json({ ok: false, error: "بخش فیش به تأیید برای شما فعال نیست" });
  const { jid, mode, name } = req.body || {};
  if(!jid || !jid.endsWith("@g.us")) return res.json({ ok: false, error: "jid گروه لازم است" });
  const vg = (u.confirmCfg.verifierGroups || []).find(v => v.jid === jid);
  if(!vg) return res.json({ ok: false, error: "این گروه در فهرست تأیید کننده نیست" });
  if(!u.confirmCfg.verifierGroupSettings) u.confirmCfg.verifierGroupSettings = {};
  const prev = u.confirmCfg.verifierGroupSettings[jid] || {};
  const receiptMode = mode === "name" ? "name" : "all";
  const receiptName = String(name == null ? (prev.receiptName || "") : name).replace(/\s+/g, " ").trim().slice(0, 120);
  if(receiptMode === "name" && !receiptName){
    return res.json({ ok: false, error: "نام گیرنده را وارد کن" });
  }
  u.confirmCfg.verifierGroupSettings[jid] = Object.assign({}, prev, {
    mode: prev.mode === "selected" ? "selected" : "all",
    reactors: Array.isArray(prev.reactors) ? prev.reactors : [],
    receiptMode: receiptMode,
    receiptName: receiptName
  });
  u.saveConfirm(); u.broadcastState();
  console.log("🎯 فیلتر گیرنده گروه تأیید کننده: " + receiptMode + (receiptName ? " — " + receiptName : ""));
  res.json({ ok: true, receiptMode: receiptMode, receiptName: receiptName });
});

app.post("/api/confirm/add-contact", (req, res) => {
  const u = req.user;
  if(!adminOverrides(u.gid).allowConfirm) return res.status(403).json({ ok: false, error: "بخش فیش به تأیید برای شما فعال نیست" });
  let num = String(req.body.number || "").replace(/\D/g, "");
  if(!num) return res.json({ ok: false, error: "شماره لازم است" });
  if(num.startsWith("00")) num = num.slice(2);
  if(num.startsWith("0")) num = num.slice(1);
  if(num.length <= 9) num = "93" + num; /* پیش‌فرض افغانستان اگر کد کشور داده نشد */
  const jid = num + "@s.whatsapp.net";
  u.confirmCfg.contacts[jid] = req.body.name || "";
  u.saveConfirm(); u.broadcastState();
  res.json({ ok: true, jid });
});

/* v10.2: پلن اشتراک — مشاهده و فعال‌سازی (فعلاً کلیکی؛ پرداخت واقعی بعداً) */
app.get("/api/plan", (req, res) => {
  /* v19: فقط اطلاعات اشتراک. هیچ لیست قیمت یا خرید */
  res.json({ ok: true, plan: planPublic(req.user.gid), plans: [], pay: {}, request: null, lastResult: null });
});

/* ---------- WHATSAPP CONNECTION ---------- */

/* شروع اتصال (برای کاربر تازه‌وارد که هنوز باتش وصل نیست) */
app.post("/api/connect", (req, res) => {
  const u = req.user;
  if(u.sock || u.connecting){
    return res.json({ ok: true, already: true });
  }
  if(activeBotCount() >= MAX_CONCURRENT_BOTS && !fs.existsSync(path.join(u.authDir, "creds.json"))){
    return res.status(503).json({ ok: false, error: "ظرفیت سرور پر است — بعداً تلاش کن" });
  }
  u.connect().catch(() => {});
  res.json({ ok: true });
});

app.post("/api/logout", async (req, res) => {
  const u = req.user;
  try{
    await u.waLogout();
    res.json({ ok: true });
  }catch(e){ res.json({ ok: false, error: e.message }); }
});

/* ==================================================
   WS — احراز هویت با کوکی سشن
   ================================================== */

const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

function heartbeat(){
  this.isAlive = true;
}

wss.on("connection", (ws, req) => {
  try{
    const gid = sessionGid(req);
    const u = gid ? getUser(gid) : null;
    if(!u){
      ws.close(4001, "unauthorized");
      return;
    }
    ws.gid = gid;
    ws.isAlive = true;
    ws.on("pong", heartbeat);
    u.clients.add(ws);
    ws.on("close", () => { u.clients.delete(ws); });
    ws.send(JSON.stringify(u.statePayload()));
    ws.send(JSON.stringify({
      type: "receipts",
      receipts: u.getReceiptsForPanel()
    }));
  }catch(e){
    try{ ws.close(); }catch(err){}
  }
});

setInterval(() => {
  wss.clients.forEach(c => {
    if(c.isAlive === false){ try{ c.terminate(); }catch(e){} return; }
    c.isAlive = false;
    try{ c.ping(); }catch(e){}
  });
}, 30000);

setInterval(() => {
  for(const u of users.values()) u.broadcast({ type: "keys", keys: keyManager.power() });
}, 5000);

/* پاک‌سازی حساب‌های رایگان منقضی (۳۰ روز پس از انقضا) */
setInterval(() => {
  try{
    let changed = false;
    for(const un of Object.keys(credentials.users)){
      const r = credentials.users[un];
      if(r && r.expiresAt && r.expiresAt < Date.now() - 30 * 24 * 60 * 60 * 1000){
        delete credentials.users[un];
        changed = true;
      }
    }
    if(changed){ saveCredentials(); console.log("🧹 حساب‌های رایگان منقضی قدیمی پاک شدند"); }
  }catch(e){}
}, 6 * 60 * 60 * 1000);

/* v31: تمدید خودکار پلن‌ها هر ۶ ساعت — حتی اگر کاربر هیچ پیامی نفرستد */
setInterval(() => { try{ sweepPlans("دوره‌ای"); }catch(e){} }, 6 * 60 * 60 * 1000);

/* v33.5: هر دقیقه چک کن — ساعت گزارش هر کاربر رسیده؟ */
/* v35.1: روزِ راپورت — اگر امروز فیشی شمرده شده، همان روز؛ وگرنه روز قبل.
   این‌طور ساعت دلخواه هم واقعاً کار می‌کند (مثلاً ۱۴:۵۷ = راپورت امروز تا همین لحظه). */
function tallyReportDay(u, nowDay){
  try{
    for(const g of (u.tallyCfg.groups || [])){
      if(u.tallyDayRows(g.jid, nowDay).length) return nowDay;
    }
  }catch(e){}
  return tallyPrevDay(nowDay);
}

async function tallyReportTick(){
  const nowDay = tallyNow();
  const d = new Date(Date.now() + TALLY_TZ_OFFSET_MIN * 60000);
  const mins = d.getUTCHours() * 60 + d.getUTCMinutes();
  for(const u of users.values()){
    try{
      const cfg = u.tallyReportCfg();
      /* v35: قابلیت خاموش است → هیچ راپورتی ساخته نمی‌شود */
      if(!cfg.enabled || !u.sock || !u.tallyEnabled()) continue;
      const hm = cfg.time.split(":").map(Number);
      if(mins < hm[0] * 60 + hm[1]) continue;
      const day = tallyReportDay(u, nowDay);
      if(cfg.lastDay === day) continue;
      const r = await u.sendTallyReports(day);
      /* فقط وقتی چیزی برای فرستادن نبود یا ارسال موفق بود «انجام شد» ثبت می‌شود
         تا خطای موقت (قطع بودن ربات) تا یک دقیقه بعد دوباره تلاش شود */
      if(r.ok || /شمرده نشده|انتخاب نشده/.test(String(r.error || ""))){
        u.tallyCfg.lastReportDay = day;
        u.saveTally(false);
      }
      console.log("📄 راپورت " + day + " → " + (r.ok ? "ارسال شد" : "ناموفق") + (r.error ? " | " + r.error : ""));
    }catch(e){}
  }
}
setInterval(() => { tallyReportTick().catch(() => {}); }, 60 * 1000);

/* v34: تلاش دوباره‌ی بکاپ شمارش‌های ذخیره‌نشده — هر ۶۰ ثانیه */
setInterval(() => {
  if(!_tallyUnsaved.size) return;
  for(const gid of Array.from(_tallyUnsaved)){
    if(!users.has(gid)){ _tallyUnsaved.delete(gid); continue; }
    backupNow(gid, "تلاش دوباره شمارش");
  }
}, 60 * 1000);

/* v30: پاک‌سازی دوره‌ای فیش‌های قدیمی برای همه‌ی کاربران (هر ۶ ساعت) */
setInterval(() => {
  for(const u of users.values()){
    try{
      const n = u.purgeOldReceipts();
      if(n){ u.broadcast({ type: "receipts", receipts: u.getReceiptsForPanel() }); }
    }catch(e){}
  }
}, 6 * 60 * 60 * 1000);

/* ==================================================
   START
   ================================================== */

(async () => {
  await initSessionSecret();
  keyManager.init();
  receiptHealth.load();

  /* v17: موتور PDF = pdfium (WASM) — pdftoppm دیگر لازم نیست */
  getPdfium()
    .then(() => console.log("✅ موتور PDF: pdfium (بدون نیاز به pdftoppm)"))
    .catch(e => console.error("❌ pdfium بارگذاری نشد:", e.message));

  server.listen(PORT, () => {
    console.log("");
    console.log("🌐 پنل وب: http://localhost:" + PORT);
    console.log("🤖 نسخه چندکاربره v10.0.0 — چندحسابی");
    console.log("💾 حداکثر بات هم‌زمان:", MAX_CONCURRENT_BOTS);
    console.log("🎯 تشخیص تکراری سخت‌گیرانه (Strict)");
    console.log("📅 فرمت تاریخ: 2026/09/15 10:14 PM");
    console.log("");

    startCloudTasks();

    restoreAllFromGithub().finally(() => {
      dataReady = true; /* v18.1: از این لحظه ساخت پلن پیش‌فرض مجاز است */
      /* v31: بعد از بازیابی، هر پلن منقضی/گم‌شده خودکار یک ماهه می‌شود */
      try{ sweepPlans("استارت"); }catch(e){ console.error("sweep start:", e.message); }
      ensureModels().catch(e => console.error("خطای اولیه مدل‌ها:", e.message));
    });
  });
})();
