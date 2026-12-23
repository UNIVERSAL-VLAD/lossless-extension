import test from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";

test("the Node.js server serves the same addon as the Worker", async () => {
  process.env.VERCEL = "1"; // Do not listen on the default port during import.
  const { app } = await import("../src/server.js");
  await new Promise<void>(resolve => app.listen(0, "127.0.0.1", resolve));
  try {
    const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
    assert.deepEqual(await (await fetch(base + "/health")).json(), { ok: true });
    assert.match(await (await fetch(base + "/")).text(), /<title>Echo Music · Lossless<\/title>/);
    assert.equal((await (await fetch(base + "/n/manifest.json")).json() as { name: string }).name, "Muzo Data FLAC");
    assert.equal((await fetch(base + "/c/manifest.json")).status, 404);
    assert.equal((await fetch(base + "/health", { method: "HEAD" })).status, 200);
    assert.equal((await fetch(base + "/health", { method: "POST", body: "x" })).status, 405);
  } finally {
    app.closeAllConnections();
    await new Promise(resolve => app.close(resolve));
  }
});
