import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const dataDir = process.env.DATA_DIR || path.join(root, "data");
fs.mkdirSync(dataDir, { recursive: true });

export class ScannerStore {
  constructor() {
    this.db = new Database(path.join(dataDir, "scanner.db"));
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("busy_timeout = 5000");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS scanner_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS scanner_lock (name TEXT PRIMARY KEY, owner TEXT NOT NULL, expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS active_alerts (id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS alert_history (id TEXT PRIMARY KEY, payload TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS rejections (id TEXT PRIMARY KEY, payload TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS dedup_registry (id TEXT PRIMARY KEY, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS scanner_errors (id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER NOT NULL, source TEXT NOT NULL, message TEXT NOT NULL);
    `);
  }

  getMeta(key, fallback = null) {
    const row = this.db.prepare("SELECT value FROM scanner_meta WHERE key=?").get(key);
    if (!row) return fallback;
    try { return JSON.parse(row.value); } catch { return fallback; }
  }
  setMeta(key, value) {
    this.db.prepare("INSERT INTO scanner_meta(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at")
      .run(key, JSON.stringify(value), Date.now());
  }
  acquireLock(owner, leaseMs = 90000) {
    const now = Date.now();
    const expires = now + leaseMs;
    const tx = this.db.transaction(() => {
      const row = this.db.prepare("SELECT owner, expires_at FROM scanner_lock WHERE name='scanner'").get();
      if (row && row.owner !== owner && row.expires_at > now) return false;
      this.db.prepare("INSERT INTO scanner_lock(name,owner,expires_at) VALUES('scanner',?,?) ON CONFLICT(name) DO UPDATE SET owner=excluded.owner, expires_at=excluded.expires_at")
        .run(owner, expires);
      return true;
    });
    return tx();
  }
  releaseLock(owner) { this.db.prepare("DELETE FROM scanner_lock WHERE name='scanner' AND owner=?").run(owner); }
  recordError(source, error) {
    const message = String(error?.message || error).slice(0, 4000);
    this.db.prepare("INSERT INTO scanner_errors(created_at,source,message) VALUES(?,?,?)").run(Date.now(), source, message);
    this.setMeta("lastError", message);
  }
  status() {
    return {
      state: this.getMeta("state", "stopped"), workerId: this.getMeta("workerId", null),
      poolSize: this.getMeta("poolSize", 0), lastHeartbeat: this.getMeta("lastHeartbeat", null),
      lastRun: this.getMeta("lastRun", { "5m": null, "15m": null, "1h": null, "4h": null }),
      rateLimited: this.getMeta("rateLimited", false), lastError: this.getMeta("lastError", null)
    };
  }
  syncSnapshot(snapshot) {
    const now = Date.now();
    const active = Array.isArray(snapshot.active) ? snapshot.active : [];
    const history = Array.isArray(snapshot.history) ? snapshot.history : [];
    const rejections = Array.isArray(snapshot.rejections) ? snapshot.rejections : [];
    const tx = this.db.transaction(() => {
      const upsertActive = this.db.prepare("INSERT INTO active_alerts(id,payload,updated_at) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at");
      const upsertHistory = this.db.prepare("INSERT INTO alert_history(id,payload,created_at) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload");
      const upsertRejection = this.db.prepare("INSERT INTO rejections(id,payload,created_at) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload");
      const seen = new Set();
      for (const row of active) if (row?.id) { seen.add(row.id); upsertActive.run(row.id, JSON.stringify(row), now); }
      if (seen.size) this.db.prepare(`DELETE FROM active_alerts WHERE id NOT IN (${[...seen].map(() => "?").join(",")})`).run(...seen);
      else this.db.prepare("DELETE FROM active_alerts").run();
      for (const row of history) if (row?.id) upsertHistory.run(row.id, JSON.stringify(row), Number(row.time || now));
      const upsertDedup = this.db.prepare("INSERT INTO dedup_registry(id,updated_at) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at");
      for (const row of history) if (row?.id && (!row.outcome || row.outcome === "open")) upsertDedup.run(row.id, now);
      for (const row of rejections) {
        const id = `${row.time || now}:${row.symbol || "?"}:${row.timeframe || "?"}:${row.filter || "?"}`;
        upsertRejection.run(id, JSON.stringify(row), Number(row.time || now));
      }
    });
    tx();
    this.setMeta("poolSize", Number(snapshot.poolSize || 0));
    this.setMeta("lastRun", snapshot.lastRun || {});
    this.setMeta("rateLimited", Boolean(snapshot.rateLimited));
    this.setMeta("lastHeartbeat", new Date(now).toISOString());
    this.setMeta("state", snapshot.state || "running");
    this.setMeta("lastError", null);
    if (snapshot.market) this.setMeta("market", snapshot.market);
  }
  active() { return this.db.prepare("SELECT payload FROM active_alerts ORDER BY updated_at DESC").all().map(r => JSON.parse(r.payload)); }
  history(limit = 500) {
    return this.db.prepare("SELECT payload FROM alert_history ORDER BY created_at DESC LIMIT ?").all(limit)
      .map(r => JSON.parse(r.payload))
      .filter(row => row?.outcome !== "expired");
  }
  rejections(limit = 500) { return this.db.prepare("SELECT payload FROM rejections ORDER BY created_at DESC LIMIT ?").all(limit).map(r => JSON.parse(r.payload)); }
  market() { return this.getMeta("market", { assetPool: [], tickers: {} }); }
}
  
