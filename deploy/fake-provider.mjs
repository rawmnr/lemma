import { createServer } from "node:http";
import { URL } from "node:url";
import { stdout } from "node:process";

const answer =
  "A concept is an idea or category used to organize understanding. An assessable skill is an observable action that can be demonstrated and evaluated. One concept can support several assessable skills.";
const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", "http://localhost");
  if (request.method === "GET" && url.pathname === "/health") {
    response.writeHead(200, { "content-type": "text/plain" }).end("ok");
    return;
  }
  if (request.method === "GET" && url.pathname === "/v1/models") {
    response.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        object: "list",
        data: [
          {
            id: "lemma-fake-model",
            object: "model",
            created: 0,
            owned_by: "lemma-ci",
          },
        ],
      }),
    );
    return;
  }
  // P1.3-A: deterministic Whisper-compatible transcription for qualification.
  // The audio body is read and discarded; no audio is ever persisted.
  if (
    request.method === "POST" &&
    url.pathname === "/v1/audio/transcriptions"
  ) {
    let received = 0;
    for await (const chunk of request) {
      received += chunk.length;
      if (received > 1_000_000) {
        response.writeHead(413).end();
        return;
      }
    }
    response
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ text: "Pourquoi le ciel est-il bleu ?" }));
    return;
  }
  if (
    request.method !== "POST" ||
    !["/v1/chat/completions", "/v1/completions"].includes(url.pathname)
  ) {
    response
      .writeHead(404, { "content-type": "application/json" })
      .end(JSON.stringify({ error: { message: "not found" } }));
    return;
  }
  const authorization = request.headers.authorization;
  // Requests without any Authorization are accepted (explicit keyless
  // providers); a present key must still be the test key.
  if (authorization !== undefined && authorization !== "Bearer lemma-ci-key") {
    response
      .writeHead(401, { "content-type": "application/json" })
      .end(JSON.stringify({ error: { message: "invalid test key" } }));
    return;
  }

  let body = "";
  for await (const chunk of request) {
    body += chunk;
    if (body.length > 1_000_000) {
      response.writeHead(413).end();
      return;
    }
  }
  let payload;
  try {
    payload = JSON.parse(body);
  } catch {
    response
      .writeHead(400, { "content-type": "application/json" })
      .end(JSON.stringify({ error: { message: "invalid JSON" } }));
    return;
  }
  // P1.2-D2 qualification: metadata-only delivery proof (counts and byte
  // lengths, never image content) that image parts reached the provider.
  let imageParts = 0;
  let imageDataBytes = 0;
  for (const message of payload.messages ?? []) {
    const parts = Array.isArray(message.content) ? message.content : [];
    for (const part of parts) {
      const dataUrl = part?.image_url?.url;
      if (part?.type === "image_url" && typeof dataUrl === "string") {
        imageParts += 1;
        imageDataBytes += dataUrl.length;
      }
    }
  }
  if (imageParts > 0) {
    stdout.write(
      `[fake-provider] chat image parts=${imageParts} dataBytes=${imageDataBytes}\n`,
    );
  }
  const documentOutput = payload.messages?.some(
    (message) =>
      message.role === "system" &&
      typeof message.content === "string" &&
      message.content.includes("Write a focused scientific lesson"),
  );
  const marginTutorOutput = payload.messages?.some(
    (message) =>
      message.role === "system" &&
      typeof message.content === "string" &&
      message.content.includes("margin tutor"),
  );
  const content = documentOutput
    ? JSON.stringify({
        version: 1,
        title: "Energy conservation",
        summary: "Energy changes form but is conserved in a closed system.",
        blocks: [
          { type: "heading", level: 2, text: "The principle" },
          {
            type: "paragraph",
            text: "Energy transfers between forms while the total remains constant.",
          },
          { type: "equation", latex: "E_{total} = constant" },
          {
            type: "example",
            title: "A falling object",
            text: "Gravitational potential energy becomes kinetic energy.",
          },
          {
            type: "exercise",
            prompt: "Describe the energy transfer as a ball falls.",
          },
        ],
      })
    : marginTutorOutput
      ? "Margin tutor answer: the total energy stays constant in a closed system.\n$$E_{total} = constant$$"
      : answer;

  const toolCall = payload.tools?.some(
    (tool) => tool.function?.name === "diagnostic_acknowledgement",
  );
  const toolResult = payload.messages?.some(
    (message) => message.role === "tool",
  );

  if (url.pathname === "/v1/completions") {
    response.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        id: "lemma-ci-completion",
        object: "text_completion",
        model: "lemma-fake-model",
        choices: [{ index: 0, text: content, finish_reason: "stop" }],
        usage: { prompt_tokens: 32, completion_tokens: 38, total_tokens: 70 },
      }),
    );
    return;
  }

  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  const chunk = (delta, finishReason = null, usage = undefined) => ({
    id: "lemma-ci-chat",
    object: "chat.completion.chunk",
    created: 0,
    model: "lemma-fake-model",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...(usage ? { usage } : {}),
  });
  if (toolCall && !toolResult) {
    response.write(
      `data: ${JSON.stringify(chunk({ tool_calls: [{ index: 0, id: "lemma-tool-call", type: "function", function: { name: "diagnostic_acknowledgement", arguments: "{}" } }] }))}\n\n`,
    );
    response.write(
      `data: ${JSON.stringify(chunk({}, "tool_calls", { prompt_tokens: 32, completion_tokens: 4, total_tokens: 36 }))}\n\n`,
    );
  } else {
    response.write(`data: ${JSON.stringify(chunk({ content }))}\n\n`);
    response.write(
      `data: ${JSON.stringify(chunk({}, "stop", { prompt_tokens: 32, completion_tokens: 8, total_tokens: 40 }))}\n\n`,
    );
  }
  response.end("data: [DONE]\n\n");
});

server.listen(8080, "0.0.0.0", () =>
  stdout.write("[fake-provider] ready on :8080\n"),
);
