export function serializedAgentReadResultBytes(data: unknown): number {
  return Buffer.byteLength(JSON.stringify({ ok: true, data }), "utf8");
}
