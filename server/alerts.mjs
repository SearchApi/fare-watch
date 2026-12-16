// Price alerts, behind the FARE_WATCH_ALERTS feature flag (off by default).
// A watch is a saved calendar search. On a schedule the server repeats that one
// calendar call (1 credit), takes the cheapest pair and alerts when it crosses
// your target or drops since the last check. Nothing here predicts prices.

import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const ON = new Set(["1", "true", "on", "yes"]);
const MAX_WATCHES = 10;
const HISTORY_LIMIT = 60;
const EVENTS_LIMIT = 20;

/* ---------- Config ---------- */

export function alertsConfig(env = process.env) {
  const enabled = ON.has(String(env.FARE_WATCH_ALERTS || "").trim().toLowerCase());
  const apiKey = String(env.SEARCHAPI_API_KEY || "").trim();
  const intervalHours = clampNumber(env.ALERT_INTERVAL_HOURS, 12, 1, 168);
  const dropPercent = clampNumber(env.ALERT_DROP_PERCENT, 5, 1, 90);
  const webhookUrl = validUrl(env.ALERT_WEBHOOK_URL);
  let reason = "";
  if (!enabled) reason = "Set FARE_WATCH_ALERTS=on in .env to turn price alerts on.";
  else if (!apiKey) reason = "Price alerts check in the background, so they need SEARCHAPI_API_KEY in .env.";
  return { enabled: enabled && Boolean(apiKey), flag: enabled, reason, apiKey, intervalHours, dropPercent, webhookUrl };
}

function clampNumber(raw, fallback, min, max) {
  const n = Number(raw);
  if (raw === undefined || raw === "" || !Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function validUrl(raw) {
  if (!raw) return "";
  try {
    const u = new URL(String(raw).trim());
    return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : "";
  } catch {
    return "";
  }
}

/* ---------- Pure rules ---------- */

export function todayIso(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

// The saved window, with dates already in the past moved up to today.
// Returns null once the whole departure (or return) window is over.
export function liveWindow(params, today) {
  const p = { ...params };
  const outStart = p.outbound_date_start || p.outbound_date;
  const outEnd = p.outbound_date_end || outStart;
  if (!outStart || outEnd < today) return null;
  if (outStart < today) {
    p.outbound_date = today;
    if (p.outbound_date_start) p.outbound_date_start = today;
  }
  if (p.flight_type !== "one_way" && (p.return_date_start || p.return_date)) {
    const firstOut = p.outbound_date_start || p.outbound_date;
    const retStart = p.return_date_start || p.return_date;
    const retEnd = p.return_date_end || retStart;
    if (retEnd < firstOut) return null;
    if (retStart < firstOut) {
      p.return_date = firstOut;
      if (p.return_date_start) p.return_date_start = firstOut;
    }
  }
  return p;
}

export function lowestOf(calendar) {
  let best = null;
  for (const e of Array.isArray(calendar) ? calendar : []) {
    if (typeof e?.price !== "number") continue;
    if (!best || e.price < best.price) best = { departure: e.departure, return: e.return ?? null, price: e.price };
  }
  return best;
}

// Which alerts the cheapest pair of this check fires.
// target: alert when the price is at or under it, and again only if it keeps falling.
// drop: alert when the price fell at least dropPercent since the previous check.
export function evaluate({ price, previousPrice = null, target = null, lastAlertPrice = null, dropPercent = 5 }) {
  const triggers = [];
  if (typeof price !== "number") return triggers;
  if (typeof target === "number" && price <= target && (lastAlertPrice === null || price < lastAlertPrice)) {
    triggers.push({ kind: "target", target });
  }
  if (typeof previousPrice === "number" && previousPrice > 0 && price < previousPrice) {
    const pct = Math.round(((previousPrice - price) / previousPrice) * 100);
    if (pct >= dropPercent) triggers.push({ kind: "drop", pct, from: previousPrice });
  }
  return triggers;
}

export function money(n, currency = "USD") {
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency, maximumFractionDigits: 0 }).format(n);
  } catch {
    return `${n} ${currency}`;
  }
}

export function routeOf(params) {
  return `${String(params.departure_id).replaceAll(",", ", ")} → ${String(params.arrival_id).replaceAll(",", ", ")}`;
}

export function alertMessage(watch, lowest, triggers) {
  const cur = watch.params.currency || "USD";
  const dates = lowest.return ? `${lowest.departure} → ${lowest.return}` : lowest.departure;
  const why = triggers.map((t) =>
    t.kind === "target"
      ? `at or under your ${money(t.target, cur)} target`
      : `down ${t.pct}% from ${money(t.from, cur)} at the last check`,
  );
  return {
    title: `${routeOf(watch.params)}: ${money(lowest.price, cur)}`,
    body: `Cheapest pair ${dates} is ${money(lowest.price, cur)}, ${why.join(" and ")}.`,
  };
}

// ntfy.sh (and anything that takes plain text) by default; Slack and Discord get their JSON.
export function webhookRequest(url, { title, body }) {
  const host = new URL(url).hostname;
  if (host === "hooks.slack.com") {
    return { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: `*${title}*\n${body}` }) };
  }
  if (host === "discord.com" || host === "discordapp.com") {
    return { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content: `**${title}**\n${body}` }) };
  }
  return { headers: { "Content-Type": "text/plain; charset=utf-8", Title: asciiHeader(title), Tags: "airplane" }, body };
}

function asciiHeader(s) {
  return s.replace("→", "->").replace(/[^\x20-\x7e]/g, "");
}

/* ---------- Service ---------- */

export class AlertService {
  constructor({ client, dataDir, config, fetchImpl = fetch, now = () => new Date(), log = console.log }) {
    this.client = client;
    this.file = path.join(dataDir, "watches.json");
    this.config = config;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.log = log;
    this.watches = [];
    this.running = new Set();
    this.timer = null;
  }

  async init() {
    try {
      const data = JSON.parse(await readFile(this.file, "utf8"));
      this.watches = Array.isArray(data.watches) ? data.watches : [];
    } catch {
      this.watches = [];
    }
  }

  async save() {
    await writeFile(this.file, JSON.stringify({ watches: this.watches }, null, 2));
  }

  list() {
    const today = todayIso(this.now());
    return this.watches.map((w) => ({
      ...w,
      expired: liveWindow(w.params, today) === null,
      nextCheckAt: this.nextCheckAt(w),
    }));
  }

  nextCheckAt(w) {
    if (!w.lastCheck) return new Date(this.now()).toISOString();
    return new Date(Date.parse(w.lastCheck.at) + this.config.intervalHours * 3600_000).toISOString();
  }

  async add({ params, target }) {
    if (!params?.departure_id || !params?.arrival_id || !(params.outbound_date_start || params.outbound_date)) {
      throw Object.assign(new Error("A watch needs a route and a departure window."), { status: 400 });
    }
    if (this.watches.length >= MAX_WATCHES) {
      throw Object.assign(new Error(`Up to ${MAX_WATCHES} watches. Remove one first.`), { status: 400 });
    }
    const t = target === null || target === undefined || target === "" ? null : Number(target);
    if (t !== null && !(Number.isFinite(t) && t > 0)) {
      throw Object.assign(new Error("The target price must be a positive number."), { status: 400 });
    }
    const watch = {
      id: randomUUID(),
      params: { ...params },
      target: t,
      createdAt: this.now().toISOString(),
      lastCheck: null,
      lastAlertPrice: null,
      history: [],
      events: [],
    };
    // The grid on screen is the baseline: read it from the cache, free.
    try {
      const cached = await this.client.search({ engine: "google_flights_calendar", params, cacheOnly: true });
      const lowest = lowestOf(cached.data?.calendar);
      if (lowest) {
        watch.lastCheck = { at: cached.fetchedAt, price: lowest.price, lowest, params: { ...params } };
        watch.history = [{ at: cached.fetchedAt, price: lowest.price }];
      }
    } catch {
      // not cached: the first scheduled check sets the baseline
    }
    this.watches.push(watch);
    await this.save();
    return watch;
  }

  async remove(id) {
    const before = this.watches.length;
    this.watches = this.watches.filter((w) => w.id !== id);
    if (this.watches.length === before) throw Object.assign(new Error("Watch not found."), { status: 404 });
    await this.save();
  }

  // One check = one live calendar call (1 credit). Skips windows that are over.
  async check(id) {
    const watch = this.watches.find((w) => w.id === id);
    if (!watch) throw Object.assign(new Error("Watch not found."), { status: 404 });
    if (this.running.has(id)) return watch;
    const params = liveWindow(watch.params, todayIso(this.now()));
    if (!params) return watch;
    this.running.add(id);
    try {
      const at = this.now().toISOString();
      let record;
      try {
        record = await this.client.search({
          engine: "google_flights_calendar",
          params,
          refresh: true,
          apiKey: this.config.apiKey,
        });
      } catch (err) {
        watch.lastCheck = { at, error: err.message, price: watch.lastCheck?.price ?? null, lowest: watch.lastCheck?.lowest ?? null };
        await this.save();
        this.log(`[alerts] ${routeOf(watch.params)}: check failed: ${err.message}`);
        return watch;
      }
      const lowest = lowestOf(record.data?.calendar);
      const previousPrice = watch.lastCheck?.price ?? null;
      watch.lastCheck = { at, price: lowest?.price ?? null, lowest, params };
      if (lowest) {
        watch.history = [...watch.history, { at, price: lowest.price }].slice(-HISTORY_LIMIT);
        if (typeof watch.target === "number" && lowest.price > watch.target) watch.lastAlertPrice = null;
        const triggers = evaluate({
          price: lowest.price,
          previousPrice,
          target: watch.target,
          lastAlertPrice: watch.lastAlertPrice,
          dropPercent: this.config.dropPercent,
        });
        if (triggers.length) {
          if (triggers.some((t) => t.kind === "target")) watch.lastAlertPrice = lowest.price;
          const msg = alertMessage(watch, lowest, triggers);
          const event = { at, ...msg, price: lowest.price, lowest, delivered: null };
          event.delivered = await this.deliver(msg);
          watch.events = [event, ...watch.events].slice(0, EVENTS_LIMIT);
          this.log(`[alerts] ${msg.title} · ${msg.body}`);
        }
      }
      await this.save();
      return watch;
    } finally {
      this.running.delete(id);
    }
  }

  async deliver(msg) {
    if (!this.config.webhookUrl) return null;
    try {
      const req = webhookRequest(this.config.webhookUrl, msg);
      const res = await this.fetchImpl(this.config.webhookUrl, { method: "POST", ...req });
      return res.ok ? "sent" : `webhook returned ${res.status}`;
    } catch (err) {
      return `webhook failed: ${err.message}`;
    }
  }

  // Checks every watch whose interval has passed. Expired windows cost nothing.
  async checkDue() {
    const now = this.now().getTime();
    const today = todayIso(this.now());
    for (const w of [...this.watches]) {
      if (liveWindow(w.params, today) === null) continue;
      if (Date.parse(this.nextCheckAt(w)) <= now) await this.check(w.id);
    }
  }

  // Wakes up every 15 minutes (or sooner for short intervals) and checks what is due,
  // so a laptop that slept past a check catches up when it wakes.
  start() {
    const tickMs = Math.min(15 * 60_000, this.config.intervalHours * 3600_000);
    const run = () => this.checkDue().catch((err) => this.log(`[alerts] ${err.message}`));
    this.timer = setInterval(run, tickMs);
    run();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }
}
