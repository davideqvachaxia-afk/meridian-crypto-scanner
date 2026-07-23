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
          "--disable-background-networking",
          // Long-lived headless page drives the scan loop with setInterval.
          // Chromium throttles timers in a backgrounded/occluded renderer, which
          // can stall the scan cadence over hours. Keep timers at full rate.
          "--disable-background-timer-throttling",
          "--disable-renderer-backgrounding",
          "--disable-backgrounding-occluded-windows"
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
      // The page owns a long initial candle prime. Keep it asynchronous so a
      // slow Binance response cannot hold the Playwright control channel open
      // long enough to crash the target. A rejected boot is retained on the
      // page and surfaced by collect() as a scanner error.
      await this.page.evaluate(() => {
        void startScan().catch((error) => {
          window.__meridianScannerBootError = String(error?.message || error);
        });
      });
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
      const snapshot = await this.page.evaluate(() => {
        // Older alerts were created before RSI was persisted. Enrich them from
        // the server worker's current closed-candle cache before syncing them
        // to SQLite, so Details has an RSI whenever that candle data exists.
        const withRsi = (row) => {
          if (!row || row.rsi != null) return row;
          const candles = candleCache?.[row.symbol]?.[row.timeframe];
          const value = candles?.length ? rsiAt(candles, candles.length - 2, 14) : null;
          return value == null ? row : { ...row, rsi: value };
        };
        const timeframes = typeof TIMEFRAMES !== "undefined" ? TIMEFRAMES : ["5m", "15m", "1h", "4h"];
        return {
        active: Object.values(activeRows || {}).map(withRsi),
        history: (typeof loadHistory === "function" ? loadHistory() : [])
          .filter(row => row?.outcome !== "expired")
          .map(withRsi),
        rejections: typeof loadRejections === "function" ? loadRejections() : [],
        poolSize: Array.isArray(assetPool) ? assetPool.length : 0,
        lastRun: Object.fromEntries(timeframes.map(tf => [tf, engineState?.[tf]?.lastRun ? new Date(engineState[tf].lastRun).toISOString() : null])),
        bootError: window.__meridianScannerBootError || null,
        rateLimited: Boolean(rateLimited), state: scanning ? "running" : "initializing",
        market: { assetPool: Array.isArray(assetPool) ? assetPool : [], tickers: typeof tickerMap === "object" ? tickerMap : {} }
        };
      });
      if (snapshot.bootError) throw new Error(`Scanner boot failed: ${snapshot.bootError}`);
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
  
