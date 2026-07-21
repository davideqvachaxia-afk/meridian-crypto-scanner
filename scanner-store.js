import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const dataDir = process.env.DATA_DIR || path.join(root, "data");
fs.mkdirSync(dataDir, { recursive: true });
function parsePayload(value) { try { return JSON.parse(value); } catch { return null; } }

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
    // Additive migration: older databases remain valid while newer snapshots
    // receive an independent state timestamp for stale-write protection.
    try { this.db.exec("ALTER TABLE alert_history ADD COLUMN updated_at INTEGER"); } catch {}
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
  ownsLock(owner) {
    const row=this.db.prepare("SELECT owner,expires_at FROM scanner_lock WHERE name='scanner'").get();
    return Boolean(row && row.owner===owner && Number(row.expires_at)>Date.now());
  }
  recordError(source, error) {
    const message = String(error?.message || error).slice(0, 4000);
    const now=Date.now();
    const prior=this.db.prepare("SELECT created_at,message FROM scanner_errors WHERE source=? ORDER BY id DESC LIMIT 1").get(source);
    // Keep real scanner failures visible without filling SQLite with the same
    // repeated transient network/browser message every collection cycle.
    if (!prior || prior.message!==message || now-Number(prior.created_at)>60000) {
      this.db.prepare("INSERT INTO scanner_errors(created_at,source,message) VALUES(?,?,?)").run(now, source, message);
    }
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
      const readHistory = this.db.prepare("SELECT payload,created_at,updated_at FROM alert_history WHERE id=?");
      const upsertHistory = this.db.prepare("INSERT INTO alert_history(id,payload,created_at,updated_at) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at");
      const upsertRejection = this.db.prepare("INSERT INTO rejections(id,payload,created_at) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload");
      const seen = new Set();
      for (const row of active) if (row?.id) { seen.add(row.id); upsertActive.run(row.id, JSON.stringify(row), now); }
      // Never erase all active alerts from a partial/initialising snapshot.
      // A completed running scan is the only authoritative source for removals.
      if (snapshot.state === "running") {
        if (seen.size) this.db.prepare(`DELETE FROM active_alerts WHERE id NOT IN (${[...seen].map(() => "?").join(",")})`).run(...seen);
        else this.db.prepare("DELETE FROM active_alerts").run();
      }
      for (const incoming of history) if (incoming?.id) {
        const priorRow = readHistory.get(incoming.id);
        let row = incoming;
        if (priorRow) {
          let prior = null; try { prior = JSON.parse(priorRow.payload); } catch {}
          row = mergeTradeSnapshot(prior, incoming);
        }
        upsertHistory.run(row.id, JSON.stringify(row), Number(priorRow?.created_at || row.time || now), Number(row.stateUpdatedAt || row.closedAt || row.lastMarkedAt || now));
      }
      const upsertDedup = this.db.prepare("INSERT INTO dedup_registry(id,updated_at) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at");
      for (const row of history) if (row?.id && (!row.outcome || row.outcome === "open")) upsertDedup.run(row.id, now);
      for (const row of rejections) {
        const id = `${row.time || now}:${row.symbol || "?"}:${row.timeframe || "?"}:${row.filter || "?"}`;
        upsertRejection.run(id, JSON.stringify(row), Number(row.time || now));
      }
      // Diagnostics are intentionally bounded: they must aid debugging without
      // allowing a noisy Binance session to grow the SQLite database forever.
      this.db.prepare("DELETE FROM rejections WHERE id NOT IN (SELECT id FROM rejections ORDER BY created_at DESC LIMIT 1000)").run();
      this.db.prepare("DELETE FROM scanner_errors WHERE id NOT IN (SELECT id FROM scanner_errors ORDER BY id DESC LIMIT 1000)").run();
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
  active() {
    return this.db.prepare("SELECT payload FROM active_alerts ORDER BY updated_at DESC").all()
      .map(row => parsePayload(row.payload)).filter(Boolean);
  }
  history(limit = 500) {
    return this.db.prepare("SELECT payload FROM alert_history ORDER BY COALESCE(updated_at,created_at) DESC LIMIT ?").all(limit)
      .map(row => parsePayload(row.payload)).filter(Boolean)
      .filter(row => row?.outcome !== "expired");
  }
  rejections(limit = 500) {
    return this.db.prepare("SELECT payload FROM rejections ORDER BY created_at DESC LIMIT ?").all(limit)
      .map(row => parsePayload(row.payload)).filter(Boolean);
  }
  market() { return this.getMeta("market", { assetPool: [], tickers: {} }); }
}

// A finalized strategy result is immutable. Browser/Playwright restarts can
// produce an old "open" snapshot, but it must never reopen or overwrite an
// already closed record. For two open records, only a newer mark may win.
function mergeTradeSnapshot(prior, incoming) {
  if (!prior) return incoming;
  const priorFinal = prior.outcome && prior.outcome !== "open";
  const incomingFinal = incoming.outcome && incoming.outcome !== "open";
  if (priorFinal && !incomingFinal) return prior;
  if (priorFinal && incomingFinal) {
    const priorTime = Number(prior.closedAt || prior.stateUpdatedAt || 0);
    const incomingTime = Number(incoming.closedAt || incoming.stateUpdatedAt || 0);
    return incomingTime >= priorTime ? { ...prior, ...incoming } : prior;
  }
  const priorTime = Number(prior.stateUpdatedAt || prior.lastMarkedAt || 0);
  const incomingTime = Number(incoming.stateUpdatedAt || incoming.lastMarkedAt || 0);
  return incomingTime >= priorTime ? { ...prior, ...incoming } : { ...incoming, ...prior };
}
