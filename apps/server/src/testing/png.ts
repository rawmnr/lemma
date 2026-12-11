import { crc32, deflateSync } from "node:zlib";

/**
 * Deterministic minimal PNG encoder for tests (no external dependency).
 * Produces a valid 8-bit RGB PNG: white background with a deterministic black
 * diagonal pattern, so the sha256 of the bytes is stable across runs and
 * machines — required for attachment fingerprint assertions.
 */
export function makePng(width: number, height: number): Buffer {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > 4096 ||
    height > 4096
  ) {
    throw new Error("invalid PNG dimensions");
  }
  const signature = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: truecolor RGB
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const rows: Buffer[] = [];
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + width * 3);
    row[0] = 0; // filter: none
    for (let x = 0; x < width; x++) {
      const black = (x + y) % 7 === 0; // deterministic pattern
      row[1 + x * 3] = black ? 0 : 255;
      row[2 + x * 3] = black ? 0 : 255;
      row[3 + x * 3] = black ? 0 : 255;
    }
    rows.push(row);
  }
  const idat = deflateSync(Buffer.concat(rows), { level: 9 });

  const chunk = (type: string, data: Buffer): Buffer => {
    const out = Buffer.alloc(8 + data.length + 4);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, "latin1");
    data.copy(out, 8);
    const crc = crc32(Buffer.concat([Buffer.from(type, "latin1"), data]));
    out.writeUInt32BE(crc >>> 0, 8 + data.length);
    return out;
  };

  return Buffer.concat([
    signature,
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
