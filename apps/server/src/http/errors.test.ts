import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { MAX_JSON_BODY_BYTES } from "./body.js";
import { defaultErrorHandler, parseBody } from "./errors.js";

const schema = z.strictObject({ name: z.string().min(1).max(10) });

function testApp() {
  const app = new Hono();
  app.onError(defaultErrorHandler);
  const state = { boundedRan: false, legacyRan: false };
  app.post("/bounded", async (c) => {
    const body = await parseBody(c, schema);
    if (!body.ok) return body.response;
    state.boundedRan = true;
    return c.json({ ok: true, name: body.value.name });
  });
  // The pre-fix shape of parseBody: unbounded c.req.json(). Kept only so the
  // replay test below can prove what the old code path did with a huge body.
  app.post("/legacy", async (c) => {
    const raw = (await c.req.json()) as unknown;
    state.legacyRan = true;
    return c.json({ parsed: typeof raw });
  });
  return { app, state };
}

function post(path: string, body: string | ReadableStream<Uint8Array>) {
  return {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
    ...(typeof body === "string" ? {} : { duplex: "half" }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
}

describe("parseBody bounds the request body before JSON.parse", () => {
  it("accepts a valid body within the cap", async () => {
    const { app, state } = testApp();
    const res = await app.request(
      "/bounded",
      post("/bounded", '{"name":"abc"}'),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, name: "abc" });
    expect(state.boundedRan).toBe(true);
  });

  it("rejects a body over the cap with 413 before the handler runs", async () => {
    const { app, state } = testApp();
    const big = `"${"a".repeat(MAX_JSON_BODY_BYTES)}"`;
    const res = await app.request("/bounded", post("/bounded", big));
    expect(res.status).toBe(413);
    expect((await res.json()).error).toBe("PAYLOAD_TOO_LARGE");
    expect(state.boundedRan).toBe(false);
  });

  it("rejects an oversized chunked body (no Content-Length) with 413", async () => {
    const { app, state } = testApp();
    const payload = new TextEncoder().encode(
      `"${"a".repeat(MAX_JSON_BODY_BYTES)}"`,
    );
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(payload);
        controller.close();
      },
    });
    const res = await app.request("/bounded", post("/bounded", stream));
    expect(res.status).toBe(413);
    expect(state.boundedRan).toBe(false);
  });

  it("rejects malformed JSON under the cap with 400 INVALID_JSON", async () => {
    const { app, state } = testApp();
    const res = await app.request("/bounded", post("/bounded", "{not json"));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("INVALID_JSON");
    expect(state.boundedRan).toBe(false);
  });

  it("rejects a schema violation with 400 VALIDATION_ERROR", async () => {
    const { app } = testApp();
    const res = await app.request(
      "/bounded",
      post("/bounded", '{"name":"way-too-long"}'),
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("VALIDATION_ERROR");
  });

  it("rejects an already-aborted request without parsing", async () => {
    const { app, state } = testApp();
    const req = new Request("http://localhost/bounded", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"name":"abc"}',
      signal: AbortSignal.abort(),
    });
    const res = await app.request(req);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("REQUEST_ABORTED");
    expect(state.boundedRan).toBe(false);
  });

  it("replays the past mistake: the legacy c.req.json() path parses a 5 MB body, the bounded path refuses it", async () => {
    const { app, state } = testApp();
    const huge = `"${"a".repeat(5 * 1024 * 1024)}"`;
    // What the old parseBody did: buffer and parse the entire body.
    const legacy = await app.request("/legacy", post("/legacy", huge));
    expect(legacy.status).toBe(200);
    expect(await legacy.json()).toEqual({ parsed: "string" });
    expect(state.legacyRan).toBe(true);
    // The same body against the fixed path: 413, handler never invoked.
    state.boundedRan = false;
    const bounded = await app.request("/bounded", post("/bounded", huge));
    expect(bounded.status).toBe(413);
    expect(state.boundedRan).toBe(false);
  });

  it("propagates unexpected stream read failures as 500 instead of 400 INVALID_JSON", async () => {
    const { app, state } = testApp();
    const broken = new ReadableStream<Uint8Array>({
      pull() {
        throw new TypeError("unexpected stream boom");
      },
    });
    const res = await app.request("/bounded", post("/bounded", broken));
    expect(res.status).toBe(500);
    expect((await res.json()).error).toBe("INTERNAL_ERROR");
    expect(state.boundedRan).toBe(false);
  });
});
