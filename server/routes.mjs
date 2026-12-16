// HTTP handlers for the local API. The browser sends the SearchApi key in a
// header on each request; the server never stores it.

export function createRoutes({ client, envKeyPresent, alerts = null, alertsStatus = { enabled: false } }) {
  async function readJson(req) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (!chunks.length) return {};
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  }

  function send(res, status, body) {
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(JSON.stringify(body));
  }

  function keyFrom(req) {
    const header = req.headers["x-searchapi-key"];
    if (typeof header === "string" && header.trim()) return header.trim();
    return process.env.SEARCHAPI_API_KEY || "";
  }

  function isJson(req) {
    return String(req.headers["content-type"] || "").startsWith("application/json");
  }

  // Price alerts (feature flag). With the flag off these routes do not exist.
  async function handleWatches(req, res, url) {
    if (!alerts) return send(res, 404, { error: alertsStatus.reason || "Price alerts are off." });
    const parts = url.pathname.split("/").filter(Boolean); // api, watches, :id, check
    const id = parts[2];
    if (req.method === "GET" && parts.length === 2) {
      return send(res, 200, { watches: alerts.list() });
    }
    if (req.method !== "GET" && req.method !== "DELETE" && !isJson(req)) {
      return send(res, 415, { error: "Send JSON." });
    }
    if (req.method === "POST" && parts.length === 2) {
      const body = await readJson(req);
      const watch = await alerts.add({ params: body.params, target: body.target });
      return send(res, 201, { watch, watches: alerts.list() });
    }
    if (req.method === "DELETE" && id && parts.length === 3) {
      await alerts.remove(id);
      return send(res, 200, { watches: alerts.list() });
    }
    if (req.method === "POST" && id && parts[3] === "check" && parts.length === 4) {
      await alerts.check(id);
      return send(res, 200, { watches: alerts.list(), usage: await client.usage() });
    }
    return send(res, 404, { error: "Not found" });
  }

  return async function handle(req, res, url) {
    try {
      if (req.method === "GET" && url.pathname === "/api/status") {
        return send(res, 200, { envKey: envKeyPresent, alerts: alertsStatus, usage: await client.usage() });
      }
      if (req.method === "GET" && url.pathname === "/api/library") {
        return send(res, 200, { items: await client.library() });
      }
      if (req.method === "POST" && url.pathname === "/api/search") {
        const body = await readJson(req);
        const result = await client.search({
          engine: body.engine,
          params: body.params || {},
          refresh: Boolean(body.refresh),
          cacheOnly: Boolean(body.cacheOnly),
          apiKey: keyFrom(req),
        });
        return send(res, 200, { ...result, usage: await client.usage() });
      }
      if (url.pathname === "/api/watches" || url.pathname.startsWith("/api/watches/")) {
        return await handleWatches(req, res, url);
      }
      return send(res, 404, { error: "Not found" });
    } catch (err) {
      const status = err.status && err.status >= 400 && err.status < 600 ? err.status : 500;
      return send(res, status, { error: err.message || "Unexpected error" });
    }
  };
}
