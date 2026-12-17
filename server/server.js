// EchoVideo backend: keeps the ElevenLabs key on the server and limits usage.
import http from "node:http";
import crypto from "node:crypto";

const KEY = process.env.ELEVENLABS_API_KEY || "";
const MODEL = process.env.VIDEO_MODEL || "bytedance-seedance-v2-fast";
const SECS = Number(process.env.VIDEO_SECONDS || 5);
const RES = process.env.VIDEO_RESOLUTION || "720p";
const DAILY = Number(process.env.DAILY_LIMIT || 10);
const PER_IP_HOUR = Number(process.env.PER_IP_HOUR || 3);
const ORIGINS = (process.env.ALLOWED_ORIGINS || "https://ai-shay.onrender.com").split(",");
const BASE = process.env.ELEVEN_BASE || "https://api.elevenlabs.io";
const API = BASE + "/v1/flows/video";
// voice cloning ("add your voice")
const MIN_SECS = Number(process.env.VOICE_MIN_SECS || 900);       // 15 minutes of speech
const MAX_VOICES = Number(process.env.MAX_USER_VOICES || 15);      // cloned voices alive at once
const TTL_HOURS = Number(process.env.VOICE_TTL_HOURS || 72);       // auto-delete after this many hours
const MAX_CHUNKS = 25, CHUNK_MIN = 15, CHUNK_MAX = 120;
const MAX_MEM = Number(process.env.VOICE_MAX_MEM_MB || 120) * 1048576;
const VOICE_PREFIX = "echo-user-";
// daily free minutes + paid access codes
const AGENT = process.env.AGENT_ID || "agent_8401ma1df0dzfj8t5np3jjppcd0p";
const FREE_SECS = Number(process.env.FREE_SECS_PER_DAY || 1800);   // 30 minutes a day
const BLOCK_SECS = Number(process.env.SESSION_BLOCK_SECS || 600);  // one voice session lasts up to 10 minutes
const STRIPE = process.env.STRIPE_SECRET_KEY || "";
const PAY_URL = process.env.STRIPE_PAYMENT_LINK || "";
const PORTAL_URL = process.env.STRIPE_PORTAL_URL || "";
const SECRET = process.env.ACCESS_SECRET || KEY;
const PRO_SESSIONS_DAY = Number(process.env.PRO_SESSIONS_PER_DAY || 100);
const ASPECT = { vertical: "9:16", horizontal: "16:9", square: "1:1" };

let voiceDownUntil = 0; const voiceFails = new Map();
const usage = new Map();             // "d:device" | "i:ip" -> { day, secs }
const permits = new Map();           // sid -> { keys, reserved, at, done }
const proCache = new Map();          // code -> { ok, at }
const proDay = new Map();            // code -> { day, n }
const textHits = new Map();          // ip -> timestamps
const sessions = new Map();          // token -> { ip, at, chunks: Map(index -> {buf, secs}) }
const cloneHits = new Map();         // ip -> [timestamps of successful clones]
const startHits = new Map();         // ip -> [timestamps of start attempts]
let voiceCache = { at: 0, list: [] };
let day = new Date().toISOString().slice(0, 10), dayCount = 0;
const ipHits = new Map();

function cors(req, res) {
  const o = req.headers.origin;
  if (o && ORIGINS.includes(o)) res.setHeader("Access-Control-Allow-Origin", o);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type,X-Voice-Secret");
}
function send(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(obj));
}
function body(req) {
  return new Promise((ok) => {
    let d = "";
    req.on("data", (c) => { d += c; if (d.length > 20000) req.destroy(); });
    req.on("end", () => { try { ok(JSON.parse(d || "{}")); } catch { ok({}); } });
  });
}
function rawBody(req, max) {
  return new Promise((ok, no) => {
    const parts = []; let n = 0;
    req.on("data", (c) => { n += c.length; if (n > max) { no(new Error("too_big")); req.destroy(); } else parts.push(c); });
    req.on("end", () => ok(Buffer.concat(parts)));
    req.on("error", no);
  });
}
function parseWav(b) {
  if (b.length < 44 || b.toString("ascii", 0, 4) !== "RIFF" || b.toString("ascii", 8, 12) !== "WAVE") return null;
  let off = 12, fmt = null, dataLen = 0;
  while (off + 8 <= b.length) {
    const id = b.toString("ascii", off, off + 4), len = b.readUInt32LE(off + 4);
    if (id === "fmt ") fmt = { tag: b.readUInt16LE(off + 8), ch: b.readUInt16LE(off + 10), sr: b.readUInt32LE(off + 12), bits: b.readUInt16LE(off + 22) };
    if (id === "data") { dataLen = Math.min(len, b.length - off - 8); break; }
    off += 8 + len + (len % 2);
  }
  if (!fmt || fmt.tag !== 1 || fmt.ch !== 1 || fmt.bits !== 16 || fmt.sr < 16000 || fmt.sr > 48000) return null;
  return { secs: dataLen / (fmt.sr * 2) };
}
const sign = (id) => crypto.createHmac("sha256", KEY || "x").update("voice:" + id).digest("hex").slice(0, 32);
function memUsed() { let n = 0; for (const s of sessions.values()) for (const c of s.chunks.values()) n += c.buf.length; return n; }
async function listUserVoices(force) {
  if (!force && Date.now() - voiceCache.at < 60000) return voiceCache.list;
  const r = await fetch(BASE + "/v1/voices", { headers: { "xi-api-key": KEY } });
  if (!r.ok) throw new Error("list_" + r.status);
  const j = await r.json();
  voiceCache = { at: Date.now(), list: (j.voices || []).filter((v) => String(v.name || "").startsWith(VOICE_PREFIX)) };
  return voiceCache.list;
}
async function cleanupVoices() {
  if (!KEY) return;
  try {
    const list = await listUserVoices(true), now = Date.now();
    for (const v of list) {
      const t = Number(String(v.name).slice(VOICE_PREFIX.length).split("-")[0]) * 1000;
      if (t && now - t > TTL_HOURS * 3600000)
        await fetch(`${BASE}/v1/voices/${v.voice_id}`, { method: "DELETE", headers: { "xi-api-key": KEY } }).catch(() => {});
    }
    voiceCache.at = 0;
  } catch {}
  for (const [k, s] of sessions) if (Date.now() - s.at > 2 * 3600000) sessions.delete(k);
  for (const [k, p] of permits) if (Date.now() - p.at > 3 * 3600000) permits.delete(k);
  for (const [k, u] of usage) if (u.day !== today()) usage.delete(k);
}
setInterval(cleanupVoices, 3600000); setTimeout(cleanupVoices, 15000);
const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Jerusalem" });
function used(key) { const u = usage.get(key); return u && u.day === today() ? u.secs : 0; }
function addUsed(key, d) { const t = today(), u = usage.get(key); const cur = u && u.day === t ? u.secs : 0; usage.set(key, { day: t, secs: Math.max(0, cur + d) }); }
const goodDevice = (d) => typeof d === "string" && /^[A-Za-z0-9-]{8,64}$/.test(d);
const codeSig = (sub) => crypto.createHmac("sha256", SECRET || "x").update("pro:" + sub).digest("hex").slice(0, 8).toUpperCase();
const makeCode = (sub) => "ECHO-" + sub.replace(/^sub_/, "") + "-" + codeSig(sub);
function parseCode(code) {
  const m = String(code || "").trim().match(/^ECHO-([A-Za-z0-9]{8,60})-([A-F0-9]{8})$/i);
  if (!m) return null;
  const sub = "sub_" + m[1];
  return m[2].toUpperCase() === codeSig(sub) ? sub : null;
}
async function stripeGet(path) {
  const r = await fetch((process.env.STRIPE_BASE || "https://api.stripe.com") + "/v1" + path, { headers: { Authorization: "Bearer " + STRIPE } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error("stripe_" + r.status);
  return j;
}
const ADMIN_RAW = (() => { const k = Object.keys(process.env).find((x) => x.toUpperCase() === "ADMIN_CODES"); return k ? process.env[k] : ""; })();
const ADMIN_CODES = String(ADMIN_RAW || "").split(",").map((x) => x.trim()).filter((x) => x.length >= 16);
function isAdmin(code) {
  const c = Buffer.from(String(code || "").trim());
  return ADMIN_CODES.some((a) => { const b = Buffer.from(a); return b.length === c.length && crypto.timingSafeEqual(b, c); });
}
async function proActive(code) {
  if (isAdmin(code)) return true;
  if (!STRIPE || !SECRET) return false;
  const sub = parseCode(code); if (!sub) return false;
  const c = proCache.get(code);
  if (c && Date.now() - c.at < 600000) return c.ok;
  let ok = false;
  try { const j = await stripeGet("/subscriptions/" + sub); ok = j.status === "active" || j.status === "trialing"; } catch (e) { if (c) return c.ok; }
  proCache.set(code, { ok, at: Date.now() });
  return ok;
}
function payMethods() {
  const ok = (u) => /^https:\/\//.test(String(u || ""));
  const m = [];
  if (STRIPE && ok(PAY_URL)) m.push({ id: "card", label: "כרטיס אשראי, Apple Pay, Google Pay", url: PAY_URL, auto: true });
  if (ok(process.env.PAYPAL_LINK)) m.push({ id: "paypal", label: "PayPal", url: process.env.PAYPAL_LINK, auto: false });
  if (ok(process.env.BIT_LINK)) m.push({ id: "bit", label: "ביט", url: process.env.BIT_LINK, auto: false });
  return m;
}
function page(res, html) { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }); res.end(html); }
const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
function allowed(req) {
  const o = req.headers.origin;
  return !o || ORIGINS.includes(o);
}
function ipOf(req) {
  return (req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
}

http.createServer(async (req, res) => {
  cors(req, res);
  if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
  const url = new URL(req.url, "http://x");
  try {
    if (url.pathname === "/" || url.pathname === "/healthz")
      return send(res, 200, { ok: true, configured: !!KEY, model: MODEL, admin: { valid: ADMIN_CODES.length, entries: String(ADMIN_RAW || "").split(",").filter((x) => x.trim()).length }, plan: { freeSecs: FREE_SECS, blockSecs: BLOCK_SECS, payUrl: STRIPE && PAY_URL ? PAY_URL : "", methods: payMethods() }, voice: { minSecs: MIN_SECS, maxVoices: MAX_VOICES, ttlHours: TTL_HOURS } });
    if (!allowed(req)) return send(res, 403, { error: "forbidden" });
    if (!KEY) return send(res, 503, { error: "not_configured" });

    if (req.method === "GET" && url.pathname === "/pro/success") {
      const id = url.searchParams.get("session_id") || "";
      if (!STRIPE || !SECRET || !/^cs_[A-Za-z0-9_]+$/.test(id)) return page(res, "<p dir=rtl>הדף לא זמין.</p>");
      let code = "";
      try {
        const cs = await stripeGet("/checkout/sessions/" + id);
        if ((cs.payment_status === "paid" || cs.payment_status === "no_payment_required") && cs.subscription) code = makeCode(typeof cs.subscription === "string" ? cs.subscription : cs.subscription.id);
      } catch {}
      if (!code) return page(res, '<meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><body dir=rtl style="font-family:sans-serif;background:#0b0f1a;color:#eef2ff;padding:2rem;text-align:center"><h2>לא מצאתי תשלום</h2><p>אם שילמת ועדיין אין קוד, חכו דקה ורענו את הדף.</p>');
      return page(res, `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>Echo - קוד הגישה שלך</title>
<body dir=rtl style="font-family:system-ui,sans-serif;background:#0b0f1a;color:#eef2ff;padding:2rem 1.2rem;text-align:center;line-height:1.6">
<h1>התשלום התקבל, תודה!</h1><p>זה קוד הגישה שלך ל-Echo. שמרו אותו במקום בטוח, ואל תשתפו אותו.</p>
<p style="font-size:1.4rem;background:#121829;border:1px solid #2792dc;border-radius:12px;padding:1rem;word-break:break-all;user-select:all" id=c>${esc(code)}</p>
<button onclick="navigator.clipboard.writeText(document.getElementById('c').textContent).then(()=>this.textContent='הועתק')" style="font:inherit;padding:.7rem 1.4rem;border-radius:999px;border:0;background:#2792dc;color:#fff">העתקה</button>
<p>עכשיו פתחו את Echo, היכנסו להגדרות, "מנוי וקוד גישה", והדביקו את הקוד.</p>
<p><a style="color:#9ce6e6" href="https://ai-shay.onrender.com/">חזרה ל-Echo</a>${PORTAL_URL ? ' · <a style="color:#9ce6e6" href="' + esc(PORTAL_URL) + '">ניהול וביטול המנוי</a>' : ""}</p></body>`);
    }
    if (req.method === "POST" && url.pathname === "/pro/check") {
      const { code } = await body(req);
      return send(res, 200, { ok: await proActive(String(code || "").trim()) });
    }
    if (req.method === "GET" && url.pathname === "/status") {
      const off = process.env.VOICE_OFF === "1" || Date.now() < voiceDownUntil;
      return send(res, 200, { voice: !off, msg: off ? "שירות הקול בתקלה כרגע. אפשר להמשיך בצ'אט הכתוב." : "" });
    }
    if (req.method === "POST" && url.pathname === "/voice-fail") {
      const ip = ipOf(req), now = Date.now();
      voiceFails.set(ip, now);
      for (const [k, t] of voiceFails) if (now - t > 600000) voiceFails.delete(k);
      if (voiceFails.size >= 2) { voiceDownUntil = now + 600000; voiceFails.clear(); }
      return send(res, 200, { ok: true });
    }
    if (req.method === "GET" && url.pathname === "/session/selftest") {
      let st = 0;
      try { const r = await fetch(BASE + "/v1/convai/conversation/token?agent_id=" + AGENT, { headers: { "xi-api-key": KEY } }); st = r.status; } catch { st = -1; }
      return send(res, 200, { tokenOk: st === 200, status: st });
    }
    if (req.method === "GET" && url.pathname === "/usage") {
      const dev = url.searchParams.get("device") || "", code = url.searchParams.get("code") || "";
      if (code && await proActive(code.trim())) return send(res, 200, { pro: true });
      const left = Math.max(0, FREE_SECS - (goodDevice(dev) ? used("d:" + dev) : 0));
      return send(res, 200, { pro: false, limitSecs: FREE_SECS, remainingSecs: left });
    }
    if (req.method === "POST" && url.pathname === "/session") {
      const b = await body(req), ip = ipOf(req), now = Date.now();
      const mode = b.mode === "text" ? "text" : "voice";
      if (!goodDevice(b.device)) return send(res, 400, { error: "bad_device" });
      const code = String(b.code || "").trim();
      const pro = code ? await proActive(code) : false;
      const keys = [];
      let reserved = 0, remaining = 0;
      if (mode === "text") {
        const h = (textHits.get(ip) || []).filter((t) => now - t < 3600000);
        if (h.length >= 60) return send(res, 429, { error: "rate_limit" });
        h.push(now); textHits.set(ip, h);
      } else if (pro) {
        const pd = proDay.get(code); const t = today(); const n = pd && pd.day === t ? pd.n : 0;
        if (!isAdmin(code) && n >= PRO_SESSIONS_DAY) return send(res, 429, { error: "rate_limit" });
        proDay.set(code, { day: t, n: n + 1 });
        reserved = BLOCK_SECS;
      } else {
        const left = Math.min(FREE_SECS - used("d:" + b.device), FREE_SECS * 3 - used("i:" + ip));
        if (left <= 0) return send(res, 402, { error: "limit", limitSecs: FREE_SECS });
        reserved = Math.min(left, BLOCK_SECS); remaining = left - reserved;
        keys.push("d:" + b.device, "i:" + ip);
        for (const k of keys) addUsed(k, reserved);
      }
      const refund = () => { for (const k of keys) addUsed(k, -reserved); };
      const path = mode === "voice" ? "/v1/convai/conversation/token" : "/v1/convai/conversation/get-signed-url";
      let r, j;
      try { r = await fetch(BASE + path + "?agent_id=" + AGENT, { headers: { "xi-api-key": KEY } }); j = await r.json().catch(() => ({})); }
      catch { refund(); return send(res, 502, { error: "provider_error" }); }
      if (!r.ok) { refund(); return send(res, 502, { error: r.status === 401 || r.status === 403 ? "key_permission" : "provider_error", status: r.status }); }
      const sid = crypto.randomBytes(12).toString("hex");
      if (mode === "voice") permits.set(sid, { keys, reserved, at: now, done: false });
      return send(res, 200, { sid, token: j.token, signedUrl: j.signed_url, maxSecs: mode === "voice" ? reserved : 0, remaining, pro });
    }
    if (req.method === "POST" && url.pathname === "/session/end") {
      const b = await body(req), p = permits.get(String(b.sid || ""));
      if (p && !p.done) {
        p.done = true;
        const secs = Math.max(0, Math.min(Number(b.secs) || 0, p.reserved));
        const back = Math.floor(p.reserved - secs);
        if (back > 0) for (const k of p.keys) addUsed(k, -back);
      }
      return send(res, 200, { ok: true });
    }

    if (url.pathname.startsWith("/voice")) {
      const ip = ipOf(req), now = Date.now();
      if (req.method === "POST" && url.pathname === "/voice/start") {
        const b = await body(req);
        if (b.consent !== true) return send(res, 400, { error: "consent_required" });
        const h = (startHits.get(ip) || []).filter((t) => now - t < 3600000);
        if (h.length >= 5) return send(res, 429, { error: "rate_limit" });
        h.push(now); startHits.set(ip, h);
        const done = (cloneHits.get(ip) || []).filter((t) => now - t < 86400000);
        if (done.length >= 1) return send(res, 429, { error: "one_per_day" });
        let used = 0; try { used = (await listUserVoices(false)).length; } catch (e) { return send(res, 502, { error: /list_40[13]/.test(String(e.message)) ? "key_permission" : "provider_error" }); }
        if (used >= MAX_VOICES) return send(res, 429, { error: "full" });
        if (sessions.size >= 20) return send(res, 429, { error: "busy" });
        const token = crypto.randomBytes(16).toString("hex");
        sessions.set(token, { ip, at: now, chunks: new Map() });
        return send(res, 200, { token, minSecs: MIN_SECS, maxChunks: MAX_CHUNKS });
      }
      if (req.method === "POST" && url.pathname === "/voice/sample") {
        const s = sessions.get(url.searchParams.get("token") || "");
        const idx = Number(url.searchParams.get("n"));
        if (!s || s.ip !== ip) return send(res, 404, { error: "no_session" });
        if (!Number.isInteger(idx) || idx < 0 || idx >= MAX_CHUNKS) return send(res, 400, { error: "bad_index" });
        let buf; try { buf = await rawBody(req, 7 * 1048576); } catch { return send(res, 413, { error: "too_big" }); }
        const w = parseWav(buf);
        if (!w) return send(res, 400, { error: "bad_audio" });
        if (w.secs < CHUNK_MIN || w.secs > CHUNK_MAX) return send(res, 400, { error: "bad_length" });
        if (memUsed() + buf.length > MAX_MEM) return send(res, 503, { error: "busy" });
        s.chunks.set(idx, { buf, secs: w.secs }); s.at = now;
        let total = 0; for (const c of s.chunks.values()) total += c.secs;
        return send(res, 200, { secs: Math.round(total), count: s.chunks.size });
      }
      if (req.method === "POST" && url.pathname === "/voice/create") {
        const b = await body(req);
        const token = String(b.token || ""), s = sessions.get(token);
        if (!s || s.ip !== ip) return send(res, 404, { error: "no_session" });
        let total = 0; for (const c of s.chunks.values()) total += c.secs;
        if (total < MIN_SECS) return send(res, 400, { error: "too_short", secs: Math.round(total), need: MIN_SECS });
        const fd = new FormData();
        const id = Math.floor(now / 1000) + "-" + crypto.randomBytes(3).toString("hex");
        fd.append("name", VOICE_PREFIX + id);
        fd.append("description", "Echo user voice, auto-deleted after " + TTL_HOURS + "h");
        fd.append("remove_background_noise", "false");
        for (const [i, c] of [...s.chunks.entries()].sort((a, b2) => a[0] - b2[0]))
          fd.append("files", new Blob([c.buf], { type: "audio/wav" }), `sample-${i}.wav`);
        const r = await fetch(BASE + "/v1/voices/add", { method: "POST", headers: { "xi-api-key": KEY }, body: fd });
        const j = await r.json().catch(() => ({}));
        if (!r.ok || !j.voice_id) {
          const perm = r.status === 401 || /permission/i.test(JSON.stringify(j));
          return send(res, 502, { error: perm ? "key_permission" : "provider_error", status: r.status });
        }
        sessions.delete(token); voiceCache.at = 0;
        const hits = cloneHits.get(ip) || []; hits.push(now); cloneHits.set(ip, hits);
        return send(res, 200, { voice_id: j.voice_id, secret: sign(j.voice_id), expiresAt: now + TTL_HOURS * 3600000 });
      }
      const dm = url.pathname.match(/^\/voice\/([A-Za-z0-9]+)$/);
      if (req.method === "DELETE" && dm) {
        if (req.headers["x-voice-secret"] !== sign(dm[1])) return send(res, 403, { error: "forbidden" });
        const r = await fetch(`${BASE}/v1/voices/${dm[1]}`, { method: "DELETE", headers: { "xi-api-key": KEY } });
        voiceCache.at = 0;
        return send(res, r.ok || r.status === 404 ? 200 : 502, { ok: r.ok });
      }
      return send(res, 404, { error: "not_found" });
    }

    if (req.method === "POST" && url.pathname === "/video") {
      const { prompt, orientation } = await body(req);
      const p = String(prompt || "").trim().slice(0, 1500);
      if (!p) return send(res, 400, { error: "missing_prompt" });
      const today = new Date().toISOString().slice(0, 10);
      if (today !== day) { day = today; dayCount = 0; }
      if (dayCount >= DAILY) return send(res, 429, { error: "daily_limit" });
      const ip = ipOf(req), now = Date.now();
      const hits = (ipHits.get(ip) || []).filter((t) => now - t < 3600000);
      if (hits.length >= PER_IP_HOUR) return send(res, 429, { error: "rate_limit" });
      hits.push(now); ipHits.set(ip, hits); dayCount++;
      const r = await fetch(API, {
        method: "POST",
        headers: { "xi-api-key": KEY, "Content-Type": "application/json" },
        body: JSON.stringify({
          model_id: MODEL, prompt: p,
          aspect_ratio: ASPECT[orientation] || "9:16",
          duration_secs: SECS, resolution: RES, generate_audio: true,
        }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { dayCount--; return send(res, 502, { error: "provider_error", status: r.status, detail: j.detail || j }); }
      return send(res, 200, { id: j.id, status: j.status });
    }

    const m = url.pathname.match(/^\/video\/([A-Za-z0-9_-]+)(\/file)?$/);
    if (req.method === "GET" && m) {
      const r = await fetch(`${API}/${m[1]}`, { headers: { "xi-api-key": KEY } });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) return send(res, 502, { error: "provider_error", status: r.status });
      if (m[2]) {
        if (j.status !== "completed" || !j.content_url) return send(res, 404, { error: "not_ready" });
        res.writeHead(302, { Location: j.content_url, "Cache-Control": "no-store" });
        return res.end();
      }
      return send(res, 200, { status: j.status, failure_reason: j.failure_reason, error_message: j.error_message });
    }
    send(res, 404, { error: "not_found" });
  } catch (e) {
    send(res, 500, { error: "server_error" });
  }
}).listen(process.env.PORT || 3000);
