import { createServer, type Server } from "node:http";
import type { LookupFunction } from "node:net";
import { Readable } from "node:stream";
import { Agent } from "undici";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  ProviderSecurityError,
  classifyAddress,
  createPinnedLookup,
  createProviderFetch,
  guardedWebStream,
  resolveAndValidate,
  validateResolvedAddresses,
} from "./secure-fetch.js";
import type {
  ProviderAddress,
  ProviderFetchImpl,
  ProviderFetchInit,
} from "./secure-fetch.js";

const ORIGIN = "https://api.example.com";

function expectCode(promise: Promise<unknown>, code: string) {
  return expect(promise).rejects.toMatchObject({
    name: "ProviderSecurityError",
    code,
  });
}

/** Fetcher + agent harness recording every call for assertions. */
function harness() {
  const close = vi.fn(() => Promise.resolve());
  const dispatcher = { close };
  // Deterministic stub: `api.example.com` is a reserved domain that must not
  // hit the real resolver in tests.
  const resolver = vi.fn(async () => ["8.8.8.8"]);
  const pins: ProviderAddress[][] = [];
  type CapturedInit = ProviderFetchInit & {
    redirect: "manual";
    dispatcher?: unknown;
  };
  const calls: Array<{ url: string; init: CapturedInit }> = [];
  const fetchImpl = vi.fn<ProviderFetchImpl>(async (url, init) => {
    calls.push({ url, init: { ...init } });
    return new Response("ok", { status: 200 });
  });
  const agentFactory = vi.fn((pin: readonly ProviderAddress[]) => {
    pins.push(pin.slice());
    return dispatcher;
  });
  return { close, dispatcher, resolver, pins, calls, fetchImpl, agentFactory };
}

describe("classifyAddress", () => {
  it("classifies globally routable public addresses", () => {
    for (const address of [
      "8.8.8.8",
      "1.1.1.1",
      "93.184.216.34",
      "2001:4860:4860::8888",
      "2606:4700:4700::1111",
    ]) {
      expect(classifyAddress(address).class).toBe("public");
    }
    expect(classifyAddress("8.8.8.8").family).toBe(4);
    expect(classifyAddress("2606:4700:4700::1111").family).toBe(6);
  });

  it("classifies loopback, RFC1918 and IPv6 ULA as approval-gated private", () => {
    for (const address of [
      "10.0.0.5",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.1.1",
      "127.0.0.1",
      "127.0.0.2",
      "::1",
      "fd00::1",
      "fc00::1",
    ]) {
      expect(classifyAddress(address).class).toBe("approved-private");
    }
  });

  it("classifies unsafe destinations as unsafe", () => {
    for (const address of [
      // Cloud metadata and link-local
      "169.254.169.254",
      "169.254.0.1",
      "fe80::1",
      // Multicast
      "224.0.0.1",
      "239.255.255.250",
      "ff02::1",
      // Unspecified / broadcast
      "0.0.0.0",
      "::",
      "255.255.255.255",
      // CGNAT, TEST-NET, benchmarking, reserved
      "100.64.0.1",
      "192.0.2.1",
      "198.51.100.1",
      "203.0.113.1",
      "198.18.0.1",
      "240.0.0.1",
      "2001:db8::1",
      // Transition mechanisms (can embed arbitrary IPv4)
      "2002:0a00:0001::1",
      "2001::1",
      "64:ff9b::1",
      "2001:10::1",
    ]) {
      expect(classifyAddress(address).class).toBe("unsafe");
    }
  });

  it("classifies IPv4-mapped IPv6 by the embedded IPv4 address", () => {
    expect(classifyAddress("::ffff:8.8.8.8")).toMatchObject({
      family: 6,
      class: "public",
    });
    expect(classifyAddress("::ffff:127.0.0.1")).toMatchObject({
      family: 6,
      class: "approved-private",
    });
    expect(classifyAddress("::ffff:10.0.0.1")).toMatchObject({
      family: 6,
      class: "approved-private",
    });
    expect(classifyAddress("::ffff:169.254.169.254")).toMatchObject({
      family: 6,
      class: "unsafe",
    });
  });

  it("rejects unparseable literals", () => {
    expect(() => classifyAddress("not-an-ip")).toThrow(ProviderSecurityError);
    expect(() => classifyAddress("")).toThrow(ProviderSecurityError);
  });
});

describe("validateResolvedAddresses", () => {
  it("rejects empty results", () => {
    expect(() => validateResolvedAddresses([], false)).toThrow(
      expect.objectContaining({ code: "dns-empty" }),
    );
  });

  it("allows public answers without approval and preserves addresses", () => {
    const result = validateResolvedAddresses(
      ["8.8.8.8", "2606:4700:4700::1111"],
      false,
    );
    expect(result).toEqual([
      { address: "8.8.8.8", family: 4 },
      { address: "2606:4700:4700::1111", family: 6 },
    ]);
  });

  it("rejects private answers without approval and allows them with explicit approval", () => {
    for (const address of [
      "10.0.0.5",
      "192.168.1.1",
      "127.0.0.1",
      "::1",
      "fd00::1",
    ]) {
      expect(() => validateResolvedAddresses([address], false)).toThrow(
        expect.objectContaining({ code: "unapproved-private" }),
      );
      expect(validateResolvedAddresses([address], true)).toEqual([
        { address, family: classifyAddress(address).family },
      ]);
    }
  });

  it("never allows link-local or metadata destinations, even with approval", () => {
    for (const address of ["169.254.169.254", "169.254.0.1", "fe80::1"]) {
      expect(() => validateResolvedAddresses([address], true)).toThrow(
        expect.objectContaining({ code: "unsafe-destination" }),
      );
    }
  });

  it("never allows multicast/unspecified/reserved destinations, even with approval", () => {
    for (const address of [
      "224.0.0.1",
      "0.0.0.0",
      "::",
      "255.255.255.255",
      "100.64.0.1",
      "192.0.2.1",
      "2001:db8::1",
    ]) {
      expect(() => validateResolvedAddresses([address], true)).toThrow(
        expect.objectContaining({ code: "unsafe-destination" }),
      );
    }
  });

  it("rejects mixed public/private answers", () => {
    const mixed = ["8.8.8.8", "10.0.0.5"];
    expect(() => validateResolvedAddresses(mixed, true)).toThrow(
      expect.objectContaining({ code: "mixed-addresses" }),
    );
    // Without approval the private answer is the first rejection.
    expect(() => validateResolvedAddresses(mixed, false)).toThrow(
      expect.objectContaining({ code: "unapproved-private" }),
    );
  });
});

describe("resolveAndValidate", () => {
  it("wraps resolver failures as dns-error", async () => {
    const resolver = vi.fn(async () => {
      throw new Error("ENOTFOUND api.example.com");
    });
    await expectCode(
      resolveAndValidate("api.example.com", resolver, false),
      "dns-error",
    );
    expect(resolver).toHaveBeenCalledWith("api.example.com");
  });

  it("propagates empty results as dns-empty", async () => {
    await expectCode(
      resolveAndValidate(
        "api.example.com",
        vi.fn(async () => []),
        false,
      ),
      "dns-empty",
    );
  });

  it("validates IP literals directly without consulting the resolver", async () => {
    const resolver = vi.fn(async () => ["8.8.8.8"]);
    await expect(
      resolveAndValidate("8.8.8.8", resolver, false),
    ).resolves.toEqual([{ address: "8.8.8.8", family: 4 }]);
    await expectCode(
      resolveAndValidate("127.0.0.1", resolver, false),
      "unapproved-private",
    );
    await expectCode(
      resolveAndValidate("169.254.169.254", resolver, false),
      "unsafe-destination",
    );
    expect(resolver).not.toHaveBeenCalled();
  });
  it("recognizes bracketed IPv6 literals without resolving them through DNS", async () => {
    const resolver = vi.fn(async () => ["8.8.8.8"]);
    await expect(
      resolveAndValidate("[fd00::1]", resolver, true),
    ).resolves.toEqual([{ address: "fd00::1", family: 6 }]);
    expect(resolver).not.toHaveBeenCalled();
  });
});

describe("createPinnedLookup", () => {
  const pin: readonly ProviderAddress[] = [
    { address: "93.184.216.34", family: 4 },
    { address: "2606:4700:4700::1111", family: 6 },
  ];

  it("only ever returns the pinned addresses, regardless of hostname", () => {
    const lookup = createPinnedLookup(pin);
    const seen: string[] = [];
    for (const hostname of [
      "api.example.com",
      "evil.example.com",
      "169.254.169.254",
    ]) {
      lookup(hostname, { all: true }, (err, addresses) => {
        expect(err).toBeNull();
        seen.push(
          ...(addresses as Array<{ address: string }>).map(
            (entry) => entry.address,
          ),
        );
      });
    }
    expect(seen).toEqual([
      "93.184.216.34",
      "2606:4700:4700::1111",
      "93.184.216.34",
    ]);
  });

  it("supports the single-address callback form", () => {
    const lookup = createPinnedLookup(pin);
    lookup("api.example.com", {}, (err, address, family) => {
      expect(err).toBeNull();
      expect(address).toBe("93.184.216.34");
      expect(family).toBe(4);
    });
  });

  it("filters by requested family", () => {
    const lookup = createPinnedLookup(pin);
    lookup("api.example.com", { family: 6 }, (err, address) => {
      expect(err).toBeNull();
      expect(address).toBe("2606:4700:4700::1111");
    });
    lookup("api.example.com", { family: 4, all: true }, (err, addresses) => {
      expect(err).toBeNull();
      expect(addresses).toEqual([{ address: "93.184.216.34", family: 4 }]);
    });
  });

  it("reports ENOTFOUND when no address of the requested family is pinned", () => {
    const lookup = createPinnedLookup([
      { address: "93.184.216.34", family: 4 },
    ]);
    lookup("api.example.com", { family: 6 }, (err) => {
      expect((err as NodeJS.ErrnoException).code).toBe("ENOTFOUND");
    });
  });

  it("round-robins across pinned addresses", () => {
    const lookup = createPinnedLookup([
      { address: "93.184.216.34", family: 4 },
      { address: "93.184.216.35", family: 4 },
    ]);
    const seen: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      lookup("api.example.com", {}, (_err, address) =>
        seen.push(address as string),
      );
    }
    expect(seen).toEqual([
      "93.184.216.34",
      "93.184.216.35",
      "93.184.216.34",
      "93.184.216.35",
    ]);
  });
});

describe("createProviderFetch — origin validation", () => {
  it("rejects non-http(s) schemes", () => {
    expect(() =>
      createProviderFetch({ origin: "ftp://api.example.com" }),
    ).toThrow(expect.objectContaining({ code: "scheme-forbidden" }));
  });

  it("rejects credentials in the origin", () => {
    expect(() =>
      createProviderFetch({ origin: "https://user:pass@api.example.com" }),
    ).toThrow(expect.objectContaining({ code: "userinfo-forbidden" }));
  });

  it("rejects origins with path, query or fragment", () => {
    for (const origin of [
      "https://api.example.com/v1",
      "https://api.example.com?x=1",
      "https://api.example.com/#f",
    ]) {
      expect(() => createProviderFetch({ origin })).toThrow(
        expect.objectContaining({ code: "invalid-origin" }),
      );
    }
  });

  it("rejects unparseable origins", () => {
    expect(() => createProviderFetch({ origin: "not a url" })).toThrow(
      expect.objectContaining({ code: "invalid-origin" }),
    );
  });

  it("accepts a bare origin", () => {
    expect(() =>
      createProviderFetch({ origin: "https://api.example.com" }),
    ).not.toThrow();
  });
});

describe("createProviderFetch — request URL binding", () => {
  it("resolves relative paths against the configured origin", async () => {
    const h = harness();
    const fetch = createProviderFetch({ origin: ORIGIN, ...h });
    await fetch("/chat/completions");
    expect(h.calls[0]?.url).toBe("https://api.example.com/chat/completions");
  });

  it("allows absolute URLs with the exact same origin", async () => {
    const h = harness();
    const fetch = createProviderFetch({ origin: ORIGIN, ...h });
    await fetch("https://api.example.com/v1/models");
    expect(h.calls[0]?.url).toBe("https://api.example.com/v1/models");
  });

  it("allows same-origin URL objects", async () => {
    const h = harness();
    const fetch = createProviderFetch({ origin: ORIGIN, ...h });
    await fetch(new URL("https://api.example.com/v1/models"));
    expect(h.calls[0]?.url).toBe("https://api.example.com/v1/models");
  });

  it("allows same-origin Request objects", async () => {
    const h = harness();
    const fetch = createProviderFetch({ origin: ORIGIN, ...h });
    await fetch(new Request("https://api.example.com/v1/models"));
    expect(h.calls[0]?.url).toBe("https://api.example.com/v1/models");
  });

  it("rejects absolute URLs with a different origin", async () => {
    const h = harness();
    const fetch = createProviderFetch({ origin: ORIGIN, ...h });
    for (const target of [
      "https://evil.example.com/",
      "https://api.example.com.evil.test/",
      "http://api.example.com/",
      "https://api.example.com:8443/",
    ]) {
      await expectCode(fetch(target), "origin-change");
    }
    expect(h.fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects protocol-relative and other-scheme strings", async () => {
    const h = harness();
    const fetch = createProviderFetch({ origin: ORIGIN, ...h });
    await expectCode(fetch("//evil.example.com/x"), "origin-change");
    await expectCode(fetch("ftp://api.example.com/x"), "origin-change");
  });

  it("rejects credentials smuggled into an otherwise matching request URL", async () => {
    const h = harness();
    const fetch = createProviderFetch({ origin: ORIGIN, ...h });
    await expectCode(
      fetch("https://user:pass@api.example.com/v1"),
      "userinfo-forbidden",
    );
    expect(h.fetchImpl).not.toHaveBeenCalled();
  });
});

describe("createProviderFetch — request init guards", () => {
  it("rejects Host header overrides", async () => {
    const h = harness();
    const fetch = createProviderFetch({ origin: ORIGIN, ...h });
    await expectCode(
      fetch("/v1", { headers: { Host: "evil.example.com" } }),
      "host-header-forbidden",
    );
    await expectCode(
      fetch("/v1", { headers: { host: "evil.example.com" } }),
      "host-header-forbidden",
    );
    await expectCode(
      fetch("/v1", { headers: new Headers({ HOST: "evil.example.com" }) }),
      "host-header-forbidden",
    );
    expect(h.fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects redirect modes other than manual", async () => {
    const h = harness();
    const fetch = createProviderFetch({ origin: ORIGIN, ...h });
    await expectCode(
      fetch("/v1", { redirect: "follow" as never }),
      "redirect-rejected",
    );
    await expectCode(
      fetch("/v1", { redirect: "error" as never }),
      "redirect-rejected",
    );
    expect(h.fetchImpl).not.toHaveBeenCalled();
  });

  it("allows explicit manual redirect mode and passes init through", async () => {
    const h = harness();
    const fetch = createProviderFetch({ origin: ORIGIN, ...h });
    const signal = new AbortController().signal;
    await fetch("/v1", {
      method: "POST",
      headers: {
        Authorization: "Bearer secret",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ q: "hi" }),
      signal,
      redirect: "manual",
    });
    const call = h.calls[0]!;
    expect(call.init.redirect).toBe("manual");
    expect(call.init.dispatcher).toBe(h.dispatcher);
    expect(call.init.method).toBe("POST");
    expect(call.init.headers).toEqual({
      authorization: "Bearer secret",
      "content-type": "application/json",
    });
    expect(call.init.body).toBe('{"q":"hi"}');
    expect(call.init.signal).toBe(signal);
    expect(h.pins[0]).toEqual([{ address: "8.8.8.8", family: 4 }]);
  });
});

describe("createProviderFetch — DNS rebinding", () => {
  it("pins each connection to the validated addresses and never re-resolves on connect", async () => {
    const h = harness();
    const resolver = vi.fn(async () => ["93.184.216.34"]);
    const fetch = createProviderFetch({ origin: ORIGIN, ...h, resolver });

    await fetch("/v1");
    await fetch("/v1");

    // Exactly one resolution per request; the connection path is pinned and
    // never re-resolves between validation and connect.
    expect(resolver).toHaveBeenCalledTimes(2);
    expect(h.pins).toHaveLength(2);
    expect(h.pins[1]).toEqual([{ address: "93.184.216.34", family: 4 }]);

    // A DNS rebinding attempt after validation cannot change the connection
    // target: the pinned lookup answers from the validated set only, no matter
    // what the resolver would answer now (hostname is ignored entirely).
    const lookup = createPinnedLookup(h.pins[1]!);
    let resolved: unknown;
    lookup("api.example.com", { all: true }, (err, addresses) => {
      expect(err).toBeNull();
      resolved = addresses;
    });
    expect(resolved).toEqual([{ address: "93.184.216.34", family: 4 }]);
  });

  it("rejects a fresh resolution that flips to a private answer", async () => {
    const resolver = vi.fn(async () => ["10.0.0.5"]);
    const h = harness();
    const fetch = createProviderFetch({ origin: ORIGIN, ...h, resolver });
    await expectCode(fetch("/v1"), "unapproved-private");
    expect(h.fetchImpl).not.toHaveBeenCalled();
  });
});

describe("createProviderFetch — redirects", () => {
  it.each([301, 302, 307, 308])(
    "rejects HTTP %d redirects without following them",
    async (status) => {
      const h = harness();
      h.fetchImpl.mockImplementation(
        async () =>
          new Response("redirecting", {
            status,
            headers: { location: "/elsewhere" },
          }),
      );
      const fetch = createProviderFetch({ origin: ORIGIN, ...h });

      await expectCode(fetch("/v1"), "redirect-rejected");
      expect(h.fetchImpl).toHaveBeenCalledTimes(1);
      expect(h.close).toHaveBeenCalled();
    },
  );

  it("returns non-redirect responses", async () => {
    const h = harness();
    h.fetchImpl.mockImplementation(
      async () =>
        new Response('{"a":1}', { status: 200, headers: { "x-test": "yes" } }),
    );
    const fetch = createProviderFetch({ origin: ORIGIN, ...h });

    const response = await fetch("/v1");
    expect(response.status).toBe(200);
    expect(response.headers.get("x-test")).toBe("yes");
    expect(await response.json()).toEqual({ a: 1 });
  });
});

describe("createProviderFetch — private-origin approval", () => {
  it("blocks a private origin literal without explicit approval", async () => {
    const h = harness();
    const fetch = createProviderFetch({ origin: "http://10.0.0.5:8080", ...h });
    await expectCode(fetch("/v1"), "unapproved-private");
    expect(h.fetchImpl).not.toHaveBeenCalled();
  });

  it("allows a private origin literal with explicit approval", async () => {
    const h = harness();
    const fetch = createProviderFetch({
      origin: "http://10.0.0.5:8080",
      allowPrivateOrigin: true,
      ...h,
    });
    await fetch("/v1");
    expect(h.calls[0]?.url).toBe("http://10.0.0.5:8080/v1");
  });

  it("blocks loopback and ULA without approval even for the configured origin", async () => {
    const h = harness();
    const fetch = createProviderFetch({
      origin: ORIGIN,
      ...h,
      resolver: vi.fn(async () => ["fd00::1"]),
    });
    await expectCode(fetch("/v1"), "unapproved-private");
  });

  it("never allows metadata destinations even with explicit approval", async () => {
    const h = harness();
    const fetch = createProviderFetch({
      origin: ORIGIN,
      ...h,
      allowPrivateOrigin: true,
      resolver: vi.fn(async () => ["169.254.169.254"]),
    });
    await expectCode(fetch("/v1"), "unsafe-destination");
    expect(h.fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects mixed public/private answers even with approval", async () => {
    const h = harness();
    const fetch = createProviderFetch({
      origin: ORIGIN,
      ...h,
      allowPrivateOrigin: true,
      resolver: vi.fn(async () => ["8.8.8.8", "10.0.0.5"]),
    });
    await expectCode(fetch("/v1"), "mixed-addresses");
  });
  it("blocks cleartext HTTP to public destinations even with private approval", async () => {
    const h = harness();
    const fetch = createProviderFetch({
      origin: "http://api.example.com",
      allowPrivateOrigin: true,
      ...h,
    });
    await expectCode(fetch("/v1"), "insecure-public-http");
    expect(h.fetchImpl).not.toHaveBeenCalled();
    expect(h.agentFactory).not.toHaveBeenCalled();
  });
});

describe("createProviderFetch — agent lifecycle", () => {
  it("closes the dispatcher when the underlying fetch fails", async () => {
    const h = harness();
    const boom = new Error("connection refused");
    h.fetchImpl.mockImplementation(async () => {
      throw boom;
    });
    const fetch = createProviderFetch({ origin: ORIGIN, ...h });
    await expect(fetch("/v1")).rejects.toBe(boom);
    expect(h.close).toHaveBeenCalled();
  });
});

describe("createProviderFetch — real stack against a local server", () => {
  let server: Server;
  let port: number;

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === "/redirect") {
        res.writeHead(302, { location: "/target" });
        res.end("redirecting");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, sawHost: req.headers.host }));
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (address === null || typeof address === "string")
      throw new Error("test server did not bind");
    port = address.port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  });

  it("resolves, validates, pins and fetches a localhost origin with approval", async () => {
    const fetch = createProviderFetch({
      origin: `http://localhost:${port}`,
      allowPrivateOrigin: true,
    });
    const response = await fetch("/probe");
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ ok: true });
    // Host header preserves the configured hostname, not the pinned address.
    expect(body.sawHost).toBe(`localhost:${port}`);
  });

  it("blocks a localhost origin without explicit approval", async () => {
    const fetch = createProviderFetch({ origin: `http://localhost:${port}` });
    await expectCode(fetch("/probe"), "unapproved-private");
  });

  it("rejects redirects end to end", async () => {
    const fetch = createProviderFetch({
      origin: `http://localhost:${port}`,
      allowPrivateOrigin: true,
    });
    await expectCode(fetch("/redirect"), "redirect-rejected");
  });

  it("closes the per-request agent once the response body is consumed", async () => {
    const closeSpy = vi.fn();
    const fetch = createProviderFetch({
      origin: `http://localhost:${port}`,
      allowPrivateOrigin: true,
      agentFactory: (pin) => {
        const real = new Agent({
          connect: {
            lookup: createPinnedLookup(pin) as unknown as LookupFunction,
          },
        });
        closeSpy.mockImplementation(() => real.close());
        return new Proxy(real, {
          get(target, property, receiver) {
            if (property === "close") return closeSpy;
            return Reflect.get(target, property, receiver);
          },
        });
      },
    });
    const response = await fetch("/probe");
    expect(closeSpy).not.toHaveBeenCalled();
    await response.json();
    await vi.waitFor(() => expect(closeSpy).toHaveBeenCalled());
  });
});

describe("guardedWebStream — pull-driven adaptation of a Node Readable", () => {
  /** Readable that counts how many chunks were pulled from the source. */
  function countedReadable(total: number, counter: { pulled: number }) {
    return Readable.from(
      (function* () {
        for (let i = 0; i < total; i += 1) {
          counter.pulled += 1;
          yield Buffer.from([i]);
        }
      })(),
    );
  }

  it("delivers every chunk in order and closes", async () => {
    const counter = { pulled: 0 };
    const stream = guardedWebStream(countedReadable(5, counter));
    const reader = stream.getReader();
    const seen: number[] = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      seen.push(value[0]!);
    }
    expect(seen).toEqual([0, 1, 2, 3, 4]);
    expect(counter.pulled).toBe(5);
  });

  it("applies backpressure: a non-consuming reader never pulls the whole source", async () => {
    const counter = { pulled: 0 };
    const stream = guardedWebStream(countedReadable(10_000, counter));
    const reader = stream.getReader();
    // Read exactly one chunk, then stop consuming for a while.
    const first = await reader.read();
    expect(first.done).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Pull-driven: only a small bounded number of chunks were taken from the
    // source (queue + in-flight + the Readable's own read-ahead), never the
    // whole 10 000 — an eager loop would have drained the source completely.
    expect(counter.pulled).toBeGreaterThanOrEqual(1);
    expect(counter.pulled).toBeLessThan(100);
    await reader.cancel();
  });

  it("cancel destroys the source instead of draining it", async () => {
    const counter = { pulled: 0 };
    const source = countedReadable(1000, counter);
    const stream = guardedWebStream(source);
    const reader = stream.getReader();
    await reader.read();
    await reader.cancel();
    expect(source.destroyed).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(counter.pulled).toBeLessThan(1000);
  });

  it("surfaces a mid-stream source error as a read rejection", async () => {
    const boom = new Error("socket reset");
    const source = Readable.from(
      (function* () {
        yield Buffer.from([1]);
        throw boom;
      })(),
    );
    const stream = guardedWebStream(source);
    const reader = stream.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    await expect(reader.read()).rejects.toBe(boom);
  });

  it("tolerates cancel while a pull is in flight (abort race)", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const source = Readable.from(
      (async function* () {
        yield Buffer.from([1]);
        await gate; // hang until the test releases
        yield Buffer.from([2]);
      })(),
    );
    const stream = guardedWebStream(source);
    const reader = stream.getReader();
    await reader.read();
    const cancelPromise = reader.cancel();
    release();
    await cancelPromise;
    expect(source.destroyed).toBe(true);
    // Reads after cancel settle immediately instead of hanging.
    const after = await reader.read();
    expect(after.done).toBe(true);
  });
});

describe("createProviderFetch — cancellation", () => {
  const ABORT = () =>
    new DOMException("The operation was aborted.", "AbortError");

  it("aborts while the hostname is still resolving (early shutdown)", async () => {
    const h = harness();
    // The resolver never settles: the caller signal must win over DNS.
    const resolver = vi.fn(
      () => new Promise<readonly string[]>(() => undefined),
    );
    const fetch = createProviderFetch({ origin: ORIGIN, ...h, resolver });
    const controller = new AbortController();
    const pending = fetch("/v1", { signal: controller.signal });
    controller.abort(ABORT());
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(resolver).toHaveBeenCalledTimes(1);
    expect(h.fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects immediately when the signal is already aborted", async () => {
    const h = harness();
    const resolver = vi.fn(async () => ["8.8.8.8"]);
    const fetch = createProviderFetch({ origin: ORIGIN, ...h, resolver });
    const controller = new AbortController();
    controller.abort(ABORT());
    await expect(
      fetch("/v1", { signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(resolver).not.toHaveBeenCalled();
    expect(h.fetchImpl).not.toHaveBeenCalled();
  });

  it("unblocks once DNS settles even with a late-aborted signal", async () => {
    const h = harness();
    const resolver = vi.fn(async () => ["8.8.8.8"]);
    const fetch = createProviderFetch({ origin: ORIGIN, ...h, resolver });
    const controller = new AbortController();
    const response = await fetch("/v1", { signal: controller.signal });
    expect(response.status).toBe(200);
    // Aborting after the response returned must not affect the settled call.
    controller.abort(ABORT());
    expect(h.fetchImpl).toHaveBeenCalledTimes(1);
    expect(h.calls[0]?.init.signal).toBe(controller.signal);
  });
});
