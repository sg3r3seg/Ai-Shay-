// EchoVideo backend: keeps the ElevenLabs key on the server and limits usage.
import http from "node:http";

const KEY = process.env.ELEVENLABS_API_KEY || "";
const MODEL = process.env.VIDEO_MODEL || "bytedance-seedance-v2-fast";
const SECS = Number(process.env.VIDEO_SECONDS || 5);
const RES = process.env.VIDEO_RESOLUTION || "720p";
const DAILY = Number(process.env.DAILY_LIMIT || 10);
const PER_IP_HOUR = Number(process.env.PER_IP_HOUR || 3);
const ORIGINS = (process.env.ALLOWED_ORIGINS || "https://ai-shay.onrender.com").split(",");
const API = "https://api.elevenlabs.io/v1/flows/video";
const ASPECT = { vertical: "9:16", horizontal: "16:9", square: "1:1" };

let day = new Date().toISOString().slice(0, 10), dayCount = 0;
const ipHits = new Map();

function cors(req, res) {
  const o = req.headers.origin;
  if (o && ORIGINS.includes(o)) res.setHeader("Access-Control-Allow-Origin", o);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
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
      return send(res, 200, { ok: true, configured: !!KEY, model: MODEL });
    if (!allowed(req)) return send(res, 403, { error: "forbidden" });
    if (!KEY) return send(res, 503, { error: "not_configured" });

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
