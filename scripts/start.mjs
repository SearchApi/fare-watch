// Local server: static files from public/ plus a small JSON API that proxies
// SearchApi with a disk cache. Listens on 127.0.0.1 only.

import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFile, stat } from "node:fs/promises";
import { SearchApiClient } from "../server/searchapi.mjs";
import { createRoutes } from "../server/routes.mjs";
import { AlertService, alertsConfig } from "../server/alerts.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const publicDir = path.join(root, "public");
const dataDir = path.join(root, ".data");
const port = Number(process.env.PORT || 5208);
const host = "127.0.0.1";

// Optional: a .env file with SEARCHAPI_API_KEY=... next to package.json.
try {
  process.loadEnvFile(path.join(root, ".env"));
} catch {
  // no .env, that's fine: the key can be connected in the browser
}

const client = new SearchApiClient({ dataDir });
await client.init();

// Price alerts: feature flag, off unless FARE_WATCH_ALERTS=on (see README).
const alertConfig = alertsConfig();
let alerts = null;
if (alertConfig.enabled) {
  alerts = new AlertService({ client, dataDir, config: alertConfig });
  await alerts.init();
}
const alertsStatus = {
  enabled: alertConfig.enabled,
  reason: alertConfig.reason,
  intervalHours: alertConfig.intervalHours,
  dropPercent: alertConfig.dropPercent,
  webhook: Boolean(alertConfig.webhookUrl),
};

const handleApi = createRoutes({
  client,
  envKeyPresent: Boolean(process.env.SEARCHAPI_API_KEY),
  alerts,
  alertsStatus,
});

const types = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

async function serveStatic(res, pathname) {
  const rel = pathname === "/" ? "/index.html" : pathname;
  const file = path.normalize(path.join(publicDir, rel));
  if (!file.startsWith(publicDir)) {
    res.writeHead(403);
    return res.end("Forbidden");
  }
  try {
    const info = await stat(file);
    if (!info.isFile()) throw new Error("not a file");
    const body = await readFile(file);
    res.writeHead(200, {
      "Content-Type": types[path.extname(file)] || "application/octet-stream",
      "Cache-Control": "no-cache",
    });
    res.end(body);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found");
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${host}:${port}`);
  if (url.pathname.startsWith("/api/")) return handleApi(req, res, url);
  return serveStatic(res, url.pathname);
});

server.listen(port, host, () => {
  console.log(`Fare Watch is running at http://${host}:${port}`);
  console.log(
    process.env.SEARCHAPI_API_KEY
      ? "SearchApi key loaded from the environment."
      : "No SearchApi key in the environment: connect one in the browser.",
  );
  console.log(`Cached responses live in ${dataDir}`);
  if (alerts) {
    console.log(
      `Price alerts on: checking watches every ${alertConfig.intervalHours} h (1 credit per watch per check)` +
        (alertConfig.webhookUrl ? ", alerts also go to your webhook." : "."),
    );
    alerts.start();
  } else if (alertConfig.flag) {
    console.log(`Price alerts are on but not running: ${alertConfig.reason}`);
  }
});
