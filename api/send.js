// Admin-only outreach sender. Sends one email from one verified, tested, active mailbox using that mailbox's own OAuth token.
// Guards (DB side): admin token, mailbox active + test passed + connected, per-mailbox daily cap, one first email per lead.
import { rpc, decrypt, googleToken } from "../lib/util.js";

const ALLOWED_CC = new Set(["akshat.jain@applore.in", "satyam.applore@gmail.com", "siddharth.bhatt@applore.in"]);
const EMAIL = /^[^@\s<>",;]+@[^@\s<>",;]+\.[^@\s<>",;]+$/;
const clean = (s) => String(s ?? "").replace(/[\r\n]+/g, " ").trim();

// Warm-up schedule: the server decides the daily cap per mailbox (callers cannot raise it). Counts every send, first emails and follow-ups.
function warmCap() { const days = Math.floor((Date.now() - Date.parse("2026-12-14T00:00:00Z")) / 86400000); return days < 7 ? 2 : days < 14 ? 4 : 6; }

function json(res, status, obj) { res.statusCode = status; res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(obj)); }

export default async function handler(req, res) {
  if (req.method !== "POST") return json(res, 405, { error: "POST only" });
  const adm = req.headers["x-admin-token"] || "";
  let b = "";
  for await (const c of req) b += c;
  let d;
  try { d = JSON.parse(b); } catch { return json(res, 400, { error: "bad json" }); }

  const id = Number(d.account_id), to = clean(d.to), subject = clean(d.subject), body = String(d.body || "");
  const cc = (d.cc || []).map(clean).filter(Boolean), first = d.first !== false, cap = warmCap();
  if (!id || !EMAIL.test(to) || !subject || body.length < 20) return json(res, 400, { error: "invalid input" });
  if (/@applore\.in$/i.test(to) === false && !/Reply 'no thanks'/i.test(body)) return json(res, 400, { error: "opt-out line missing" });
  if (cc.some((c) => !ALLOWED_CC.has(c.toLowerCase()))) return json(res, 400, { error: "cc not allowed" });

  const fromName = clean(d.from_name).replace(/[^\p{L} .'-]/gu, "").slice(0, 60);
  try { await rpc("outreach_admin_reserve_send", { p_admin: adm, p_id: id, p_to: to, p_cap: cap, p_first: first }); }
  catch (e) { return json(res, 403, { error: String(e.message || e).slice(0, 160) }); }

  let msgId = null, err = null;
  try {
    const secret = await rpc("outreach_admin_secret", { p_admin: adm, p_id: id });
    const tok = await googleToken({ refresh_token: decrypt(secret.refresh_token_enc), grant_type: "refresh_token" });
    const esc = (t) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const html = "<div>" + String(body).replace(/\r?\n/g, "\n").split(/\n{2,}/).map((p) => "<p style=\"margin:0 0 14px 0\">" + esc(p).replace(/\n/g, "<br>") + "</p>").join("") + "</div>";
    const b64 = (t) => Buffer.from(t, "utf8").toString("base64").replace(/(.{76})/g, "$1\r\n");
    const bnd = "=_ap_" + Math.random().toString(36).slice(2);
    const lines = [`To: ${to}`, ...(cc.length ? [`Cc: ${cc.join(", ")}`] : []), `From: ${fromName ? fromName + " " : ""}<${secret.gmail}>`,
      `Subject: ${subject}`, "MIME-Version: 1.0", `Content-Type: multipart/alternative; boundary="${bnd}"`, "",
      `--${bnd}`, "Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: base64", "", b64(body.replace(/\r?\n/g, "\r\n")),
      `--${bnd}`, "Content-Type: text/html; charset=utf-8", "Content-Transfer-Encoding: base64", "", b64(html), `--${bnd}--`, ""];
    const payload = { raw: Buffer.from(lines.join("\r\n")).toString("base64url") };
    if (d.thread_id) payload.threadId = String(d.thread_id);
    const r = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
      method: "POST", headers: { Authorization: `Bearer ${tok.access_token}`, "Content-Type": "application/json" }, body: JSON.stringify(payload) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`Gmail ${r.status}`);
    msgId = j.id;
    var threadId = j.threadId;
  } catch (e) { err = String(e.message || e).slice(0, 120); }

  await rpc("outreach_admin_log_send", { p_admin: adm, p_id: id, p_to: to, p_ok: !err, p_err: err, p_msg: msgId }).catch(() => {});
  return err ? json(res, 502, { ok: false, error: err }) : json(res, 200, { ok: true, message_id: msgId, thread_id: threadId });
}
