/** Raw image bytes allowed for a profile photo; the app resizes to 256px before uploading. */
export const MAX_AVATAR_BYTES = 200 * 1024;

export type AvatarMime = "image/png" | "image/jpeg" | "image/webp";

const DATA_URL = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/;

/** The type the bytes really are, whatever the caller claims. SVG is never accepted: it can carry script. */
function sniff(bytes: Buffer): AvatarMime | null {
  if (bytes.length < 12) return null;
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return null;
}

export function parseAvatarDataUrl(
  value: unknown
): { ok: true; mimeType: AvatarMime; base64: string } | { ok: false; error: string } {
  // Checked before decoding so an oversized body is never turned into a buffer.
  if (typeof value !== "string" || value.length > Math.ceil((MAX_AVATAR_BYTES * 4) / 3) + 64) {
    return { ok: false, error: "Choose an image under 200 KB." };
  }
  const match = DATA_URL.exec(value);
  if (!match) return { ok: false, error: "Use a PNG, JPEG or WebP image." };
  const bytes = Buffer.from(match[2]!, "base64");
  if (bytes.length > MAX_AVATAR_BYTES) return { ok: false, error: "Choose an image under 200 KB." };
  const mimeType = sniff(bytes);
  if (!mimeType || mimeType !== match[1]) return { ok: false, error: "Use a PNG, JPEG or WebP image." };
  return { ok: true, mimeType, base64: bytes.toString("base64") };
}
