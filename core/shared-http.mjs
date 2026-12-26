/**
 * Shared zero-dependency HTTP utilities (`core/shared-http.mjs`).
 * Unifies JSON/HTML responses, bounded UTF-8 JSON body parsing, header lookup,
 * and strict loopback host/address/URL validation across daemon & shells.
 */

const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
const LOOPBACK_IPV4_RE = /^127(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

export function headerValue(req, name) {
  const headers = req?.headers;
  const wanted = String(name || "").toLowerCase();
  if (!headers || typeof headers !== "object" || !wanted) return "";
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== wanted) continue;
    const raw = headers[key];
    const val = Array.isArray(raw) ? raw[0] : raw;
    return typeof val === "string" ? val.trim() : "";
  }
  return "";
}

function writeResponse(res, status, contentType, payload, extraHeaders) {
  if (!res || res.writableEnded) return;
  if (typeof res.setHeader === "function") {
    res.statusCode = status;
    res.setHeader("content-type", contentType);
    res.setHeader("cache-control", "no-store");
    if (extraHeaders && typeof extraHeaders === "object") {
      for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
    }
  } else if (typeof res.writeHead === "function") {
    res.writeHead(status, { "content-type": contentType, "cache-control": "no-store", ...(extraHeaders || {}) });
  } else {
    res.statusCode = status;
  }
  res.end?.(payload);
}

export function sendJson(res, status, body, extraHeaders) {
  writeResponse(res, status, "application/json; charset=utf-8", JSON.stringify(body), extraHeaders);
}

export function sendHtml(res, status, html, extraHeaders) {
  writeResponse(res, status, "text/html; charset=utf-8", String(html ?? ""), extraHeaders);
}

function httpErr(message, statusCode, code) {
  return Object.assign(new Error(message), { statusCode, code });
}

function parseJsonObject(text, requireObject) {
  let parsed = {};
  try { parsed = text.trim() ? JSON.parse(text) : {}; } catch { throw httpErr("Invalid JSON body", 400, "INVALID_JSON"); }
  if (requireObject && (!parsed || typeof parsed !== "object" || Array.isArray(parsed))) {
    throw httpErr("Request body must be a JSON object", 400, "INVALID_JSON_OBJECT");
  }
  return parsed;
}

export async function readJsonBody(req, optsOrMaxBytes = {}) {
  const opts = typeof optsOrMaxBytes === "number" ? { maxBytes: optsOrMaxBytes } : (optsOrMaxBytes || {});
  const maxBytes = typeof opts.maxBytes === "number" && opts.maxBytes > 0 ? opts.maxBytes : DEFAULT_MAX_BODY_BYTES;
  const requireObject = opts.requireObject !== false;

  if (req?.body !== undefined) {
    if (typeof req.body === "string") {
      if (Buffer.byteLength(req.body, "utf8") > maxBytes) throw httpErr("请求体超出大小限制 (Request body too large)", 413, "PAYLOAD_TOO_LARGE");
      return parseJsonObject(req.body, requireObject);
    }
    if (requireObject && (!req.body || typeof req.body !== "object" || Array.isArray(req.body))) {
      throw httpErr("Request body must be a JSON object", 400, "INVALID_JSON_OBJECT");
    }
    return req.body;
  }

  const parts = [];
  let bytes = 0;
  if (req && typeof req[Symbol.asyncIterator] === "function") {
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if ((bytes += buf.length) > maxBytes) throw httpErr("请求体超出大小限制 (Request body too large)", 413, "PAYLOAD_TOO_LARGE");
      parts.push(buf);
    }
  } else if (req && typeof req.on === "function") {
    await new Promise((resolveReq, rejectReq) => {
      let settled = false;
      const done = (err) => { if (!settled) { settled = true; err ? rejectReq(err) : resolveReq(); } };
      req.on("data", (chunk) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if ((bytes += buf.length) > maxBytes) return done(httpErr("请求体超出大小限制 (Request body too large)", 413, "PAYLOAD_TOO_LARGE"));
        parts.push(buf);
      });
      req.on("end", () => done(null));
      req.on("error", (err) => done(err));
    });
  }

  if (bytes === 0) return {};
  let text = "";
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts, bytes)); }
  catch { throw httpErr("Invalid UTF-8 body", 400, "INVALID_UTF8"); }
  return parseJsonObject(text, requireObject);
}

function validPortStr(portStr) {
  if (!/^\d{1,5}$/.test(portStr)) return false;
  const p = Number(portStr);
  return Number.isInteger(p) && p >= 1 && p <= 65535;
}

export function isLoopbackAddress(rawAddr) {
  const clean = String(rawAddr || "").trim().replace(/^::ffff:/i, "").toLowerCase();
  return clean === "::1" || LOOPBACK_IPV4_RE.test(clean);
}

export function isLoopbackHost(rawHost) {
  const s = String(rawHost || "").trim().toLowerCase();
  if (!s) return false;
  if (s === "::1" || s === "::ffff:127.0.0.1") return true;
  if (s.startsWith("[")) {
    const end = s.indexOf("]");
    if (end < 0) return false;
    const rest = s.slice(end + 1);
    if (rest && (!rest.startsWith(":") || !validPortStr(rest.slice(1)))) return false;
    return isLoopbackAddress(s.slice(1, end));
  }
  const idx = s.indexOf(":");
  if (idx !== s.lastIndexOf(":")) return false;
  if (idx >= 0 && !validPortStr(s.slice(idx + 1))) return false;
  const host = idx >= 0 ? s.slice(0, idx) : s;
  return host === "localhost" || LOOPBACK_IPV4_RE.test(host);
}

export function isLoopbackHostHeader(hostHeader) {
  return !hostHeader || isLoopbackHost(hostHeader);
}

export function normalizeLoopbackUrl(rawUrl) {
  const clean = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!clean) return "";
  let parsed;
  try { parsed = new URL(clean); } catch { return ""; }
  if (parsed.protocol !== "http:" || parsed.username || parsed.password || !isLoopbackHost(parsed.hostname)) return "";
  return parsed.toString().replace(/\/+$/, parsed.pathname === "/" ? "/" : "");
}
