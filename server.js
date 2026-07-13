import "dotenv/config";
import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import fs from "node:fs";
import { ScannerWorker } from "./worker.js";

const app = express();
const root = path.dirname(fileURLToPath(import.meta.url));
app.disable("x-powered-by");
app.use(express.json({ limit: "20kb" }));
app.get("/", (_req, res) => res.sendFile(path.join(root, "index.html")));
app.get("/health", (_req, res) => res.json({ ok: true, scanner: worker.status() }));

const origin = (process.env.APP_ORIGIN || `http://localhost:${process.env.PORT || 3000}`).replace(/\/$/, "");
const authSecret = process.env.AUTH_SECRET || "";
const googleReady = Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET && authSecret);
const secureCookie = origin.startsWith("https://");
const cookieOptions = `Path=/; HttpOnly; SameSite=Lax${secureCookie ? "; Secure" : ""}`;

function cookies(req) {
  return Object.fromEntries((req.headers.cookie || "").split(";").map(v => v.trim().split(/=(.*)/s)).filter(v => v[0]).map(([k, v]) => [k, decodeURIComponent(v || "")]));
}
function sign(value) { return crypto.createHmac("sha256", authSecret).update(value).digest("base64url"); }
function sessionFor(req) {
  if (!authSecret) return null;
  const token = cookies(req).meridian_session;
  if (!token) return null;
  const [body, signature] = token.split(".");
  const expected = body ? Buffer.from(sign(body)) : null;
  const received = signature ? Buffer.from(signature) : null;
  if (!body || !expected || !received || expected.length !== received.length || !crypto.timingSafeEqual(received, expected)) return null;
  try { const user = JSON.parse(Buffer.from(body, "base64url").toString()); return user.exp > Date.now() ? user : null; } catch { return null; }
}
function setCookie(res, name, value, extra = "") { res.append("Set-Cookie", `${name}=${encodeURIComponent(value)}; ${cookieOptions}${extra}`); }

const dataDir = process.env.DATA_DIR || path.join(root, "data");
const usersFile = path.join(dataDir, "users.json");
fs.mkdirSync(dataDir, { recursive: true });
function users() { try { return JSON.parse(fs.readFileSync(usersFile, "utf8")); } catch { return []; } }
function saveUsers(records) { const temporary = `${usersFile}.tmp`; fs.writeFileSync(temporary, JSON.stringify(records, null, 2), { mode: 0o600 }); fs.renameSync(temporary, usersFile); }
function publicUser(user) { return { name: user.name, email: user.email, picture: user.picture || "" }; }
function issueSession(res, user) { const body = Buffer.from(JSON.stringify({ ...publicUser(user), exp: Date.now() + 7 * 24 * 60 * 60 * 1000 })).toString("base64url"); setCookie(res, "meridian_session", `${body}.${sign(body)}`, "; Max-Age=604800"); }
function passwordHash(password, salt = crypto.randomBytes(16).toString("hex")) { return { salt, hash: crypto.scryptSync(password, salt, 64).toString("hex") }; }
function validEmail(email) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email); }

app.get("/api/auth/status", (req, res) => {
  const user = sessionFor(req);
  res.json({ configured: googleReady, user: user ? { name: user.name, email: user.email, picture: user.picture } : null });
});
app.post("/auth/logout", (_req, res) => { setCookie(res, "meridian_session", "", "; Max-Age=0"); res.json({ ok: true }); });
app.post("/api/auth/signup", (req, res) => {
  if (!authSecret) return res.status(503).json({ error: "Authentication is being configured." });
  const name = String(req.body?.name || "").trim().slice(0, 80);
  const email = String(req.body?.email || "").trim().toLowerCase();
  const password = String(req.body?.password || "");
  if (!name || !validEmail(email) || password.length < 8) return res.status(400).json({ error: "Enter your name, a valid email, and a password of at least 8 characters." });
  const records = users();
  if (records.some(user => user.email === email)) return res.status(409).json({ error: "An account already exists for this email. Please log in." });
  const user = { id: crypto.randomUUID(), name, email, password: passwordHash(password), createdAt: new Date().toISOString() };
  records.push(user); saveUsers(records); issueSession(res, user); res.json({ ok: true, user: publicUser(user) });
});
app.post("/api/auth/login", (req, res) => {
  if (!authSecret) return res.status(503).json({ error: "Authentication is being configured." });
  const email = String(req.body?.email || "").trim().toLowerCase();
  const password = String(req.body?.password || "");
  const user = users().find(record => record.email === email);
  if (!user?.password) return res.status(401).json({ error: "Incorrect email or password." });
  const candidate = passwordHash(password, user.password.salt).hash;
  if (!crypto.timingSafeEqual(Buffer.from(candidate, "hex"), Buffer.from(user.password.hash, "hex"))) return res.status(401).json({ error: "Incorrect email or password." });
  issueSession(res, user); res.json({ ok: true, user: publicUser(user) });
});
app.get("/auth/google", (req, res) => {
  if (!googleReady) return res.status(503).send("Google login is not configured yet.");
  const state = crypto.randomBytes(24).toString("base64url");
  setCookie(res, "meridian_oauth_state", state, "; Max-Age=600");
  const params = new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID, redirect_uri: `${origin}/auth/google/callback`, response_type: "code", scope: "openid email profile", state, prompt: "select_account" });
  res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params}`);
});
app.get("/auth/google/callback", async (req, res) => {
  if (!googleReady || req.query.state !== cookies(req).meridian_oauth_state || !req.query.code) return res.redirect("/?auth=failed");
  try {
    const tokenResponse = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ code: req.query.code, client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET, redirect_uri: `${origin}/auth/google/callback`, grant_type: "authorization_code" }) });
    const token = await tokenResponse.json();
    if (!token.access_token) throw new Error("Google token exchange failed");
    const profileResponse = await fetch("https://openidconnect.googleapis.com/v1/userinfo", { headers: { authorization: `Bearer ${token.access_token}` } });
    const profile = await profileResponse.json();
    if (!profile.email || !profile.email_verified) throw new Error("Google account email is not verified");
    const records = users();
    let user = records.find(record => record.email === profile.email.toLowerCase());
    if (!user) { user = { id: crypto.randomUUID(), name: profile.name || profile.email, email: profile.email.toLowerCase(), picture: profile.picture || "", googleId: profile.sub, createdAt: new Date().toISOString() }; records.push(user); saveUsers(records); }
    else if (profile.picture && user.picture !== profile.picture) { user.picture = profile.picture; saveUsers(records); }
    issueSession(res, user);
    setCookie(res, "meridian_oauth_state", "", "; Max-Age=0");
    res.redirect("/");
  } catch (error) { console.error("Google login failed:", error.message); res.redirect("/?auth=failed"); }
});

async function alertTelegram(row) {
  const { TELEGRAM_BOT_TOKEN: token, TELEGRAM_CHAT_ID: chatId } = process.env;
  if (!token || !chatId) return;
  const text = `Meridian signal\n${row.symbol || ""} · ${row.timeframe || ""}\n${row.label || row.status || "Signal"}`;
  const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: chatId, text }) });
  if (!response.ok) throw new Error(`Telegram status ${response.status}`);
}

const port = Number(process.env.PORT || 3000);
let worker;
const server = app.listen(port, "0.0.0.0", async () => {
  worker = new ScannerWorker(`http://127.0.0.1:${port}/?worker=1`, async row => {
    try { await alertTelegram(row); } catch (error) { console.error(error.message); }
  });
  console.log(`Meridian is listening on ${port}`);
  await worker.start();
  setInterval(() => { if (worker.state === "error") void worker.start(); }, 60000);
});
async function close() { await worker?.stop(); server.close(() => process.exit(0)); }
process.once("SIGINT", close); process.once("SIGTERM", close);
