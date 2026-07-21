import "dotenv/config";
import crypto from "node:crypto";
import { ScannerWorker } from "./worker.js";
import { ScannerStore } from "./scanner-store.js";

const workerId = `${process.env.HOSTNAME || "scanner"}-${crypto.randomUUID()}`;
const store = new ScannerStore();
const webUrl = (process.env.SCANNER_WEB_URL || "http://web:3000").replace(/\/$/, "");
let shuttingDown = false;

async function telegram(row) {
  const { TELEGRAM_BOT_TOKEN: token, TELEGRAM_CHAT_ID: chatId } = process.env;
  if (!token || !chatId) return;
  const text = `Meridian signal\n${row.symbol || ""} · ${row.timeframe || ""}\n${row.label || row.status || "Signal"}`;
  const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: chatId, text }) });
  if (!response.ok) throw new Error(`Telegram status ${response.status}`);
}

const scanner = new ScannerWorker(`${webUrl}/?worker=1`, store, workerId, async row => {
  try { await telegram(row); } catch (error) { store.recordError("telegram", error); }
});

async function run() {
  let delay = 5000;
  while (!shuttingDown) {
    // A standby replica must never overwrite the status published by the
    // lock-holder. It simply waits until the current lease expires or exits.
    if (!store.acquireLock(workerId)) { await wait(5000); continue; }
    store.setMeta("workerId", workerId);
    store.setMeta("state", "initializing");
    try {
      await scanner.start();
      if (scanner.state === "running") delay = 5000;
      else throw new Error(scanner.lastError || "Scanner failed to start");
      while (!shuttingDown && scanner.state === "running") {
        if (!store.acquireLock(workerId)) throw new Error("Scanner lock lost");
        await wait(15000);
      }
      await scanner.stop();
    } catch (error) {
      // Do not publish an error from a worker that has already lost the lock:
      // a healthy replacement may be scanning and owns the shared status.
      if (store.ownsLock(workerId)) {
        store.recordError("scanner", error);
        store.setMeta("state", "error");
      }
      await scanner.stop();
      await wait(delay);
      delay = Math.min(delay * 2, 120000);
    }
  }
  await scanner.stop();
  store.releaseLock(workerId);
}
function wait(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
async function shutdown() { shuttingDown = true; }
process.once("SIGTERM", shutdown); process.once("SIGINT", shutdown);
run().catch(error => { store.recordError("scanner-service", error); process.exitCode = 1; });
