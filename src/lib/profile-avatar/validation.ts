import sharp from "sharp";
import { AvatarError } from "./errors";

export const MAX_AVATAR_BYTES = 5 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const invalid = () => new AvatarError(400, "Файл повреждён. Выберите корректное изображение JPEG, PNG или GIF.");

export type VerifiedAvatar = {
  bytes: Buffer;
  poster: Buffer | null;
  format: "jpeg" | "png" | "gif";
  animated: boolean;
  width: number;
  height: number;
  frameCount: number;
};

function detectFormat(bytes: Buffer): VerifiedAvatar["format"] {
  if (bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    // libvips can decode only the first APNG frame; inspect the actual PNG
    // container too, so an animation cannot be mistaken for a static PNG.
    let offset = 8;
    let ended = false;
    while (offset + 12 <= bytes.length) {
      const length = bytes.readUInt32BE(offset);
      if (length > bytes.length - offset - 12) throw invalid();
      const kind = bytes.toString("ascii", offset + 4, offset + 8);
      if (["acTL", "fcTL", "fdAT"].includes(kind)) {
        throw new AvatarError(400, "Анимированный PNG не поддерживается. Используйте GIF с разрешением из магазина.");
      }
      offset += length + 12;
      if (kind === "IEND") { ended = true; break; }
    }
    if (!ended || offset !== bytes.length) throw invalid();
    return "png";
  }
  if (["GIF87a", "GIF89a"].includes(bytes.toString("ascii", 0, 6))) return "gif";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpeg";
  throw new AvatarError(400, "Поддерживаются только JPEG, PNG и GIF. SVG, HTML, WebP и другие форматы не принимаются.");
}

export async function validateAvatar(bytes: Buffer, gifAllowed: boolean): Promise<VerifiedAvatar> {
  if (bytes.length === 0) throw invalid();
  if (bytes.length > MAX_AVATAR_BYTES) throw new AvatarError(413, "Размер файла должен быть не больше 5 МиБ.");
  const format = detectFormat(bytes);
  // A static single-frame GIF still requires the permanent GIF permission.
  if (format === "gif" && !gifAllowed) throw new AvatarError(403, "Для GIF-аватара сначала купите разрешение в магазине.");
  try {
    const options = { animated: true, failOn: "warning" as const, limitInputPixels: 512 * 512 * 100 };
    const metadata = await sharp(bytes, options).metadata();
    const width = metadata.width;
    const height = metadata.pageHeight ?? metadata.height;
    const frameCount = metadata.pages ?? 1;
    const sideLimit = format === "gif" ? 512 : 1024;
    if (metadata.format !== format || !width || !height || !Number.isInteger(frameCount) || frameCount < 1) throw invalid();
    if (width > sideLimit || height > sideLimit) {
      throw new AvatarError(400, `Изображение должно быть не больше ${sideLimit}×${sideLimit} пикселей.`);
    }
    if (frameCount > (format === "gif" ? 100 : 1)) throw new AvatarError(400, "GIF должен содержать не больше 100 кадров; JPEG и PNG должны быть статичными.");
    // Re-encoding forces full decoding of every frame, strips arbitrary trailing
    // payloads and metadata, and never stores unverified original upload bytes.
    const pipeline = sharp(bytes, options).timeout({ seconds: 10 });
    const normalized = await (format === "gif" ? pipeline.gif() : format === "jpeg" ? pipeline.rotate().jpeg() : pipeline.png()).toBuffer();
    if (normalized.length > MAX_AVATAR_BYTES) throw new AvatarError(413, "После обработки файл превышает 5 МиБ. Выберите изображение меньшего размера.");
    const poster = format === "gif"
      ? await sharp(bytes, { ...options, animated: false, pages: 1 }).timeout({ seconds: 10 }).png().toBuffer()
      : null;
    // Rotation may exchange the JPEG axes, so persist dimensions of stored bytes.
    const stored = await sharp(normalized, { animated: true }).metadata();
    return { bytes: normalized, poster, format, animated: (stored.pages ?? 1) > 1,
      width: stored.width!, height: stored.pageHeight ?? stored.height!, frameCount: stored.pages ?? 1 };
  } catch (error) {
    if (error instanceof AvatarError) throw error;
    throw invalid();
  }
}

export async function readAvatarBody(request: Request): Promise<Buffer> {
  const declared = request.headers.get("content-length");
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > MAX_AVATAR_BYTES)) {
    throw new AvatarError(413, "Размер файла должен быть не больше 5 МиБ.");
  }
  if (!request.body) throw invalid();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_AVATAR_BYTES) {
        await reader.cancel();
        throw new AvatarError(413, "Размер файла должен быть не больше 5 МиБ.");
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks, size);
}
