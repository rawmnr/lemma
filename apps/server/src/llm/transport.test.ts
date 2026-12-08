import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPinnedFetch } from "./transport.js";

describe("createPinnedFetch destination guard", () => {
  let server: Server;
  let baseUrl: string;

  beforeEach(async () => {
    server = createServer((req, res) => {
      if (req.url === "/redirect") {
        res.writeHead(302, { location: "/other" });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("no test server address");
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("allows the pinned origin when private network is approved", async () => {
    const fetchFn = createPinnedFetch({
      allowedOrigins: [baseUrl],
      allowPrivateNetwork: true,
    });
    const response = await fetchFn(`${baseUrl}/health`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("ok");
  });

  it("rejects a foreign origin even with network approval", async () => {
    const fetchFn = createPinnedFetch({
      allowedOrigins: ["http://127.0.0.1:1"],
      allowPrivateNetwork: true,
    });
    await expect(fetchFn(`${baseUrl}/health`)).rejects.toThrow(
      /not allowed|origin/i,
    );
  });

  it("blocks private destinations unless explicitly approved", async () => {
    const fetchFn = createPinnedFetch({
      allowedOrigins: [baseUrl],
      allowPrivateNetwork: false,
    });
    await expect(fetchFn(`${baseUrl}/health`)).rejects.toThrow(/private/i);
  });

  it("never follows 3xx responses", async () => {
    const fetchFn = createPinnedFetch({
      allowedOrigins: [baseUrl],
      allowPrivateNetwork: true,
    });
    await expect(fetchFn(`${baseUrl}/redirect`)).rejects.toThrow(
      /redirect|30\d/i,
    );
  });
});

describe("createPinnedFetch — explicit keyless", () => {
  let server: Server;
  let baseUrl: string;
  let seenAuthorization: string | undefined;

  beforeEach(async () => {
    seenAuthorization = undefined;
    server = createServer((req, res) => {
      seenAuthorization = req.headers.authorization;
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("no test server address");
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("never sends credential headers for keyless calls", async () => {
    const fetchFn = createPinnedFetch({
      allowedOrigins: [baseUrl],
      allowPrivateNetwork: true,
      keyless: true,
    });
    await fetchFn(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        authorization: "Bearer lemma-keyless",
        "x-api-key": "dummy-key",
        "cf-aig-authorization": "dummy-token",
        "content-type": "application/json",
      },
      body: "{}",
    });
    expect(seenAuthorization).toBeUndefined();
  });

  it("passes Authorization through for keyed calls", async () => {
    const fetchFn = createPinnedFetch({
      allowedOrigins: [baseUrl],
      allowPrivateNetwork: true,
    });
    await fetchFn(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: { authorization: "Bearer real-key" },
    });
    expect(seenAuthorization).toBe("Bearer real-key");
  });

  it("keeps destination checks intact for keyless calls", async () => {
    const fetchFn = createPinnedFetch({
      allowedOrigins: ["http://127.0.0.1:1"],
      allowPrivateNetwork: true,
      keyless: true,
    });
    await expect(fetchFn(`${baseUrl}/chat/completions`)).rejects.toThrow(
      /origin/i,
    );
  });

  it("still blocks private destinations for keyless calls without approval", async () => {
    const fetchFn = createPinnedFetch({
      allowedOrigins: [baseUrl],
      allowPrivateNetwork: false,
      keyless: true,
    });
    await expect(fetchFn(`${baseUrl}/chat/completions`)).rejects.toThrow(
      /private/i,
    );
  });
});
