import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { loadConfig } from "./config.js";
import worker from "./worker.js";

/** Runs the Cloudflare Worker under Node.js, so every host serves the same addon. */
export async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    const protocol = String(req.headers["x-forwarded-proto"] ?? "http").split(",")[0]!.trim();
    const url = new URL(req.url ?? "/", `${protocol}://${req.headers.host ?? "localhost"}`);
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers))
      if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);

    const response = await worker.fetch(new Request(url, { method: req.method, headers }), process.env);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    if (response.body) await pipeline(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]), res);
    else res.end();
  } catch (error) {
    // A player that skips to another song closes the connection mid-stream.
    if (res.destroyed) return;
    console.error(JSON.stringify({ level: "error", msg: error instanceof Error ? error.message : String(error) }));
    if (res.headersSent) { res.destroy(); return; }
    res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "request failed" }));
  }
}

const app = createServer((req, res) => { void handler(req, res); });

if (process.env.VERCEL !== "1") {
  const { host, port } = loadConfig();
  app.listen(port, host, () => {
    console.log(JSON.stringify({ level: "info", msg: "Echo Music addon listening", host, port }));
  });
  app.on("error", (error) => {
    console.error(error);
    process.exit(1);
  });
}

export { app };
