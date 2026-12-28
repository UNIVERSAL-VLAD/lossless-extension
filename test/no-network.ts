// Loaded before every test file. A search that is still running when its test ends
// must not reach a real catalog, where requests are limited.
const real = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const { hostname } = new URL(input instanceof Request ? input.url : String(input));
  if (hostname !== "127.0.0.1" && hostname !== "localhost") throw new Error("No network in tests: " + hostname);
  return real(input, init);
};
