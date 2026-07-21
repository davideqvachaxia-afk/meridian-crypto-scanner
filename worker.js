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
    this.watchdog = null;
    this.seen = new Set();
    this.runtimeErrorsSeen = new Set();
    this.lastError = null;
    this.collecting = false;
    this.lastSnapshotAt = 0;
    this.consecutiveCollectErrors = 0;
  }

  status() { return { state: this.state, lastError: this.lastError }; }

  async start() {
    if (this.state === "running" || this.state === "starting") return this.status();
    this.state = "starting";
    try {
      // Existing open records were already delivered before this worker restart.
      // Seed the notification registry before the first snapshot so a restart
      // can never resend old Telegram alerts as if they were new.
      this.seen = new Set(this.store.active().map(row => row?.id).filter(Boolean));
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
      // The page owns a long initial candle prime. Keep it asynchronous so a
      // slow Binance response cannot hold the Playwright control channel open
      // long enough to crash the target. A rejected boot is retained on the
      // page and surfaced by collect() as a scanner error.
      await this.page.evaluate(() => {
        void startScan().then(() => {
          if (typeof syncLivePriceStream === "function") syncLivePriceStream();
        }).catch((error) => {
          window.__meridianScannerBootError = String(error?.message || error);
        });
      });
      this.state = "running";
      this.store.setMeta("state", "running");
      this.lastSnapshotAt = Date.now();
      this.timer = setInterval(() => void this.collect(), 5000);
      this.watchdog = setInterval(() => {
        if (this.state !== "running") return;
        if (Date.now() - this.lastSnapshotAt <= 90000) return;
        this.lastError = "Scanner snapshot watchdog timed out";
        this.store.recordError("worker-watchdog", this.lastError);
        this.state = "error";
      }, 15000);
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
    // A slow page evaluation must not overlap the next 5-second heartbeat.
    // Overlapping snapshots can race SQLite writes and produce inconsistent
    // active/history state under Binance or browser latency.
    if (this.collecting) return;
    this.collecting = true;
    try {
      const snapshot = await this.page.evaluate(() => {
        // Older alerts were created before RSI was persisted. Enrich them from
        // the server worker's current closed-candle cache before syncing them
        // to SQLite, so Details has an RSI whenever that candle data exists.
        const withRsi = (row) => {
          if (!row || row.rsi != null) return row;
          const candles = candleCache?.[row.symbol]?.[row.timeframe];
          const value = candles?.length ? (typeof liveWilderRSI === "function" ? liveWilderRSI(candles, candles.length - 2, 14) : rsiAt(candles, candles.length - 2, 14)) : null;
          return value == null ? row : { ...row, rsi: value };
        };
        const timeframes = typeof TIMEFRAMES !== "undefined" ? TIMEFRAMES : ["15m", "1h", "4h"];
        return {
        active: Object.values(activeRows || {}).map(withRsi),
        history: (typeof loadHistory === "function" ? loadHistory() : [])
          .filter(row => row?.outcome !== "expired")
          .map(withRsi),
        rejections: typeof loadRejections === "function" ? loadRejections() : [],
        runtimeErrors: typeof liveRuntimeErrors !== "undefined" && Array.isArray(liveRuntimeErrors) ? liveRuntimeErrors.slice(0, 40) : [],
        poolSize: Array.isArray(assetPool) ? assetPool.length : 0,
        lastRun: Object.fromEntries(timeframes.map(tf => [tf, engineState?.[tf]?.lastRun ? new Date(engineState[tf].lastRun).toISOString() : null])),
        bootError: window.__meridianScannerBootError || null,
        rateLimited: Boolean(rateLimited), state: scanning ? "running" : "initializing",
        market: { assetPool: Array.isArray(assetPool) ? assetPool : [], tickers: typeof tickerMap === "object" ? tickerMap : {} }
        };
      });
      if (snapshot.bootError) throw new Error(`Scanner boot failed: ${snapshot.bootError}`);
      this.store.syncSnapshot(snapshot);
      this.lastSnapshotAt = Date.now();
      this.consecutiveCollectErrors = 0;
      this.lastError = null;
      for (const item of snapshot.runtimeErrors || []) {
        const id = `${item.time || 0}:${item.source || "runtime"}:${item.message || ""}`;
        if (this.runtimeErrorsSeen.has(id)) continue;
        this.runtimeErrorsSeen.add(id);
        if (this.runtimeErrorsSeen.size > 100) this.runtimeErrorsSeen.clear();
        this.store.recordError(`page-${item.source || "runtime"}`, item.message || "unknown page runtime error");
      }
      const rows = snapshot.active;
      for (const row of rows) if (row?.id && !this.seen.has(row.id)) {
        this.seen.add(row.id);
        await this.onAlert(row);
      }
    } catch (error) {
      const message = error?.message || String(error);
      this.lastError = message;
      this.consecutiveCollectErrors += 1;
      this.store.recordError("worker-collect", error);
      // A crashed Playwright target cannot recover in-place. Let the service
      // loop close it and create a fresh server-owned browser automatically.
      if (this.consecutiveCollectErrors >= 3 || /Target crashed|Target page, context or browser has been closed|Browser has been closed/i.test(message) || !this.page || this.page.isClosed()) {
        this.state = "error";
      }
    } finally {
      this.collecting = false;
    }
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.watchdog) clearInterval(this.watchdog);
    this.watchdog = null;
    try { if (this.page && !this.page.isClosed()) await this.page.evaluate(() => stopScan()); } catch {}
    if (this.browser) await this.browser.close().catch(() => {});
    this.browser = null;
    this.page = null;
    this.state = "stopped";
  }
}
