import { chromium } from "playwright";

export class ScannerWorker {
  constructor(baseUrl, store, workerId, onAlert) {
    this.baseUrl = baseUrl;
    this.store = store;
    this.workerId = workerId;
    this.onAlert = onAlert;
    this.state = "stopped";
    this.browser = null;
    this.page = null;
    this.timer = null;
    this.seen = new Set();
    this.lastError = null;
  }

  status() { return { state: this.state, lastError: this.lastError }; }

  async start() {
    if (this.state === "running" || this.state === "starting") return this.status();
    this.state = "starting";
    try {
      this.browser = await chromium.launch({
        headless: process.env.HEADLESS !== "false",
        args: [
          "--no-sandbox",
          "--disable-dev-shm-usage",
          "--disable-gpu",
          "--disable-extensions",
          "--disable-background-networking"
        ]
      });
      this.page = await this.browser.newPage();
      // Restore persisted server state before the engine bootstraps. The worker is
      // the only process allowed to use these browser-local keys; user browsers
      // read the same data through the API instead.
      const seed = { history: this.store.history(), rejections: this.store.rejections() };
      await this.page.addInitScript((saved) => {
        localStorage.setItem("unifiedSignalHistory_fut", JSON.stringify(saved.history || []));
        localStorage.setItem("scannerRejections_fut", JSON.stringify(saved.rejections || []));
      }, seed);
      this.browser.on("disconnected", () => { if (this.state === "running") this.state = "error"; });
      await this.page.goto(this.baseUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
      await this.page.waitForFunction(() => typeof startScan === "function", null, { timeout: 30000 });
      await this.page.evaluate(() => { void startScan(); });
      this.state = "running";
      this.store.setMeta("state", "running");
      this.timer = setInterval(() => void this.collect(), 5000);
      await this.collect();
    } catch (error) {
      this.lastError = error.message;
      this.store.recordError("worker", error);
      await this.stop();
      this.state = "error";
    }
    return this.status();
  }

  async collect() {
    try {
      const snapshot = await this.page.evaluate(() => ({
        active: Object.values(activeRows || {}),
        history: typeof loadHistory === "function" ? loadHistory() : [],
        rejections: typeof loadRejections === "function" ? loadRejections() : [],
        poolSize: Array.isArray(assetPool) ? assetPool.length : 0,
        lastRun: Object.fromEntries((typeof TIMEFRAMES !== "undefined" ? TIMEFRAMES : []).map(tf => [tf, engineState?.[tf]?.lastRun ? new Date(engineState[tf].lastRun).toISOString() : null])),
        rateLimited: Boolean(rateLimited), state: scanning ? "running" : "initializing",
        market: { assetPool: Array.isArray(assetPool) ? assetPool : [], tickers: typeof tickerMap === "object" ? tickerMap : {} }
      }));
      this.store.syncSnapshot(snapshot);
      const rows = snapshot.active;
      for (const row of rows) if (row?.id && !this.seen.has(row.id)) {
        this.seen.add(row.id);
        await this.onAlert(row);
      }
    } catch (error) {
      const message = error?.message || String(error);
      this.lastError = message;
      this.store.recordError("worker-collect", error);
      // A crashed Playwright target cannot recover in-place. Let the service
      // loop close it and create a fresh server-owned browser automatically.
      if (/Target crashed|Target page, context or browser has been closed|Browser has been closed/i.test(message) || !this.page || this.page.isClosed()) {
        this.state = "error";
      }
    }
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    try { if (this.page && !this.page.isClosed()) await this.page.evaluate(() => stopScan()); } catch {}
    if (this.browser) await this.browser.close().catch(() => {});
    this.browser = null;
    this.page = null;
    this.state = "stopped";
  }
}
  
