// Wire format of POST /api/feedback, shared by the client (encode) and the
// server (parse). Pure: no DOM, no Node APIs, so both sides and the unit
// tests import it.
//
//   [u32 big-endian: metadata length][metadata JSON, UTF-8][PNG bytes]
//
// One binary body instead of JSON + base64: AppKit's global JSON parser caps
// bodies at 1 MB, and base64 adds a third.

export const FEEDBACK_CONTENT_TYPE = "application/x-c360-feedback";
export const MAX_META_BYTES = 64 * 1024;
export const MAX_PNG_BYTES = 10 * 1024 * 1024;

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export function encodeEnvelope(meta: unknown, png: Uint8Array): Uint8Array {
  const m = new TextEncoder().encode(JSON.stringify(meta));
  const out = new Uint8Array(4 + m.length + png.length);
  new DataView(out.buffer).setUint32(0, m.length, false);
  out.set(m, 4);
  out.set(png, 4 + m.length);
  return out;
}

export type ParsedEnvelope =
  | { ok: true; meta: unknown; png: Uint8Array }
  | { ok: false; error: string };

export function parseEnvelope(body: Uint8Array): ParsedEnvelope {
  if (body.length < 4) return { ok: false, error: "Empty feedback body." };
  const len = new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(0, false);
  if (len === 0 || len > MAX_META_BYTES || 4 + len > body.length) return { ok: false, error: "Malformed feedback body." };
  let meta: unknown;
  try {
    meta = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body.subarray(4, 4 + len)));
  } catch {
    return { ok: false, error: "Malformed feedback metadata." };
  }
  const png = body.subarray(4 + len);
  if (png.length === 0) return { ok: false, error: "Missing screenshot." };
  if (png.length > MAX_PNG_BYTES) return { ok: false, error: "Screenshot is larger than 10 MiB." };
  return { ok: true, meta, png };
}

// Width and height from the IHDR chunk, or null if this isn't a PNG.
export function pngDimensions(png: Uint8Array): { width: number; height: number } | null {
  if (png.length < 33) return null;
  for (let i = 0; i < PNG_MAGIC.length; i++) if (png[i] !== PNG_MAGIC[i]) return null;
  const v = new DataView(png.buffer, png.byteOffset, png.byteLength);
  // First chunk must be IHDR, length 13.
  if (v.getUint32(8, false) !== 13) return null;
  if (String.fromCharCode(png[12], png[13], png[14], png[15]) !== "IHDR") return null;
  const width = v.getUint32(16, false);
  const height = v.getUint32(20, false);
  if (width === 0 || height === 0) return null;
  return { width, height };
}
