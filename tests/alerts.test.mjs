import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { SearchApiClient } from "../server/searchapi.mjs";
import { createRoutes } from "../server/routes.mjs";
import {
  AlertService,
  alertsConfig,
  evaluate,
  liveWindow,
  lowestOf,
  webhookRequest,
} from "../server/alerts.mjs";

const PARAMS = {
  departure_id: "JFK",
  arrival_id: "LIS",
  flight_type: "round_trip",
  outbound_date: "2026-11-28",
  outbound_date_start: "2026-11-28",
  outbound_date_end: "2026-12-02",
  return_date: "2026-12-06",
  return_date_start: "2026-12-06",
  return_date_end: "2026-12-10",
  currency: "USD",
};

/* ---------- config ---------- */

test("alerts are off unless the flag is set", () => {
  assert.equal(alertsConfig({}).enabled, false);
  assert.equal(alertsConfig({ SEARCHAPI_API_KEY: "k" }).enabled, false);
  assert.equal(alertsConfig({ FARE_WATCH_ALERTS: "off", SEARCHAPI_API_KEY: "k" }).enabled, false);
  assert.equal(alertsConfig({ FARE_WATCH_ALERTS: "on", SEARCHAPI_API_KEY: "k" }).enabled, true);
  assert.equal(alertsConfig({ FARE_WATCH_ALERTS: "TRUE", SEARCHAPI_API_KEY: "k" }).enabled, true);
});

test("the flag without an env key stays off and says why", () => {
  const c = alertsConfig({ FARE_WATCH_ALERTS: "1" });
  assert.equal(c.flag, true);
  assert.equal(c.enabled, false);
  assert.match(c.reason, /SEARCHAPI_API_KEY/);
});

test("interval and drop are clamped, bad webhook URLs are ignored", () => {
  const c = alertsConfig({
    FARE_WATCH_ALERTS: "on",
    SEARCHAPI_API_KEY: "k",
    ALERT_INTERVAL_HOURS: "0.1",
    ALERT_DROP_PERCENT: "abc",
    ALERT_WEBHOOK_URL: "file:///etc/passwd",
  });
  assert.equal(c.intervalHours, 1);
  assert.equal(c.dropPercent, 5);
  assert.equal(c.webhookUrl, "");
  assert.equal(alertsConfig({}).intervalHours, 12);
});

/* ---------- pure rules ---------- */

test("lowestOf picks the cheapest priced pair", () => {
  assert.deepEqual(
    lowestOf([
      { departure: "a", return: "b", price: 700 },
      { departure: "c", return: "d", has_no_flights: true },
      { departure: "e", return: "f", price: 605 },
    ]),
    { departure: "e", return: "f", price: 605 },
  );
  assert.equal(lowestOf([]), null);
});

test("target fires once, then again only if the price keeps falling", () => {
  assert.deepEqual(evaluate({ price: 540, target: 550 }).map((t) => t.kind), ["target"]);
  assert.equal(evaluate({ price: 540, target: 550, lastAlertPrice: 540 }).length, 0);
  assert.equal(evaluate({ price: 530, target: 550, lastAlertPrice: 540 })[0].kind, "target");
  assert.equal(evaluate({ price: 560, target: 550 }).length, 0);
});

test("drop fires at the threshold since the previous check", () => {
  assert.deepEqual(evaluate({ price: 570, previousPrice: 605, dropPercent: 5 }), [
    { kind: "drop", pct: 6, from: 605 },
  ]);
  assert.equal(evaluate({ price: 590, previousPrice: 605, dropPercent: 5 }).length, 0);
  assert.equal(evaluate({ price: 650, previousPrice: 605, dropPercent: 5 }).length, 0);
});

test("liveWindow moves past dates up to today and ends with the window", () => {
  assert.deepEqual(liveWindow(PARAMS, "2026-11-20"), PARAMS);
  const moved = liveWindow(PARAMS, "2026-11-30");
  assert.equal(moved.outbound_date, "2026-11-30");
  assert.equal(moved.outbound_date_start, "2026-11-30");
  assert.equal(moved.outbound_date_end, "2026-12-02");
  assert.equal(moved.return_date_start, "2026-12-06");
  assert.equal(liveWindow(PARAMS, "2026-12-03"), null);
  const oneWay = { departure_id: "JFK", arrival_id: "LIS", flight_type: "one_way", outbound_date: "2026-12-01" };
  assert.equal(liveWindow(oneWay, "2026-12-02"), null);
});

test("webhook body fits ntfy, Slack and Discord", () => {
  const msg = { title: "JFK → LIS: $540", body: "Cheapest pair is $540." };
  const ntfy = webhookRequest("https://ntfy.sh/my-topic", msg);
  assert.equal(ntfy.body, msg.body);
  assert.equal(ntfy.headers.Title, "JFK -> LIS: $540");
  assert.match(JSON.parse(webhookRequest("https://hooks.slack.com/services/x", msg).body).text, /\$540/);
  assert.match(JSON.parse(webhookRequest("https://discord.com/api/webhooks/x", msg).body).content, /\$540/);
});

/* ---------- service ---------- */

function fakeSearchApi(prices) {
  const calls = [];
  const fn = async (url) => {
    calls.push(String(url));
    const price = prices[Math.min(calls.length - 1, prices.length - 1)];
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ calendar: [{ departure: "2026-11-30", return: "2026-12-08", price }] }),
    };
  };
  fn.calls = calls;
  return fn;
}

async function setup(prices, { webhookUrl = "", now = new Date("2026-11-20T10:00:00Z") } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "fare-watch-alerts-"));
  const client = new SearchApiClient({ dataDir: dir, fetchImpl: fakeSearchApi(prices) });
  await client.init();
  const hooks = [];
  const clock = { now };
  const service = new AlertService({
    client,
    dataDir: dir,
    config: { apiKey: "k", intervalHours: 12, dropPercent: 5, webhookUrl },
    fetchImpl: async (url, init) => {
      hooks.push({ url, init });
      return { ok: true, status: 200 };
    },
    now: () => clock.now,
    log: () => {},
  });
  await service.init();
  return { dir, client, service, hooks, clock };
}

test("a new watch uses the cached grid as baseline without a live call", async () => {
  const { dir, client, service } = await setup([605]);
  try {
    await client.search({ engine: "google_flights_calendar", params: PARAMS, apiKey: "k" });
    const watch = await service.add({ params: PARAMS, target: 550 });
    assert.equal(watch.lastCheck.price, 605);
    assert.equal((await client.usage()).liveCalls, 1);
    const saved = JSON.parse(await readFile(path.join(dir, "watches.json"), "utf8"));
    assert.equal(saved.watches.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a check spends one credit, records the price and alerts on a drop and on the target", async () => {
  const { dir, client, service, hooks, clock } = await setup([605, 540, 540], { webhookUrl: "https://ntfy.sh/t" });
  try {
    await client.search({ engine: "google_flights_calendar", params: PARAMS, apiKey: "k" });
    const { id } = await service.add({ params: PARAMS, target: 550 });

    clock.now = new Date("2026-11-21T10:00:00Z");
    const w = await service.check(id);
    assert.equal(w.lastCheck.price, 540);
    assert.equal(w.events.length, 1);
    assert.match(w.events[0].body, /under your \$550 target/);
    assert.match(w.events[0].body, /down 11% from \$605/);
    assert.equal(w.events[0].delivered, "sent");
    assert.equal(hooks.length, 1);
    assert.equal((await client.usage()).liveCalls, 2);

    clock.now = new Date("2026-11-21T23:00:00Z");
    const again = await service.check(id);
    assert.equal(again.events.length, 1, "same price under target does not alert twice");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("checkDue only checks watches past their interval, and skips windows that are over", async () => {
  const { dir, client, service, clock } = await setup([605, 600]);
  try {
    await client.search({ engine: "google_flights_calendar", params: PARAMS, apiKey: "k" });
    await service.add({ params: PARAMS });
    service.watches[0].lastCheck.at = clock.now.toISOString(); // baseline on the fake clock

    clock.now = new Date(Date.parse(service.watches[0].lastCheck.at) + 3600_000);
    await service.checkDue();
    assert.equal((await client.usage()).liveCalls, 1);

    clock.now = new Date(Date.parse(service.watches[0].lastCheck.at) + 13 * 3600_000);
    await service.checkDue();
    assert.equal((await client.usage()).liveCalls, 2);

    clock.now = new Date("2026-12-20T10:00:00Z");
    await service.checkDue();
    assert.equal((await client.usage()).liveCalls, 2);
    assert.equal(service.list()[0].expired, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/* ---------- routes ---------- */

function request(method, url, body, headers = {}) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
  req.method = method;
  req.headers = { "content-type": "application/json", ...headers };
  return req;
}

function response() {
  const res = { status: 0, body: null };
  res.writeHead = (s) => (res.status = s);
  res.end = (b) => (res.body = JSON.parse(b));
  return res;
}

async function hit(handle, method, pathname, body, headers) {
  const res = response();
  await handle(request(method, pathname, body, headers), res, new URL(pathname, "http://127.0.0.1"));
  return res;
}

test("with the flag off the watch routes do not exist", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "fare-watch-routes-"));
  try {
    const client = new SearchApiClient({ dataDir: dir, fetchImpl: fakeSearchApi([1]) });
    await client.init();
    const handle = createRoutes({ client, envKeyPresent: false, alertsStatus: { enabled: false, reason: "off" } });
    assert.equal((await hit(handle, "GET", "/api/watches")).status, 404);
    const status = await hit(handle, "GET", "/api/status");
    assert.equal(status.body.alerts.enabled, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("with the flag on watches can be added, listed and removed", async () => {
  const { dir, client, service } = await setup([605]);
  try {
    const handle = createRoutes({ client, envKeyPresent: true, alerts: service, alertsStatus: { enabled: true } });
    const added = await hit(handle, "POST", "/api/watches", { params: PARAMS, target: 500 });
    assert.equal(added.status, 201);
    assert.equal((await hit(handle, "GET", "/api/watches")).body.watches.length, 1);
    const plain = await hit(handle, "POST", "/api/watches", { params: PARAMS }, { "content-type": "text/plain" });
    assert.equal(plain.status, 415);
    const bad = await hit(handle, "POST", "/api/watches", { params: PARAMS, target: -3 });
    assert.equal(bad.status, 400);
    const removed = await hit(handle, "DELETE", `/api/watches/${added.body.watch.id}`);
    assert.equal(removed.body.watches.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
