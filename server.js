import "dotenv/config";
import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ScannerWorker } from "./worker.js";

const app = express();
const root = path.dirname(fileURLToPath(import.meta.url));
app.disable("x-powered-by");
app.get("/", (_req, res) => res.sendFile(path.join(root, "index.html")));
app.get("/health", (_req, res) => res.json({ ok: true, scanner: worker.status() }));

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
  worker = new ScannerWorker(`http://127.0.0.1:${port}/`, async row => {
    try { await alertTelegram(row); } catch (error) { console.error(error.message); }
  });
  console.log(`Meridian is listening on ${port}`);
  await worker.start();
  setInterval(() => { if (worker.state === "error") void worker.start(); }, 60000);
});
async function close() { await worker?.stop(); server.close(() => process.exit(0)); }
process.once("SIGINT", close); process.once("SIGTERM", close);
