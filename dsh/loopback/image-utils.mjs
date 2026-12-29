import { createHash } from 'node:crypto';
import { mkdir, open, unlink } from 'node:fs/promises';
import path from 'node:path';

export const DEFAULT_MAX_IMAGE_BYTES = 25 * 1024 * 1024; // 25 MiB
export const MAX_DATA_IMAGE_URL_LENGTH = 48 * 1024; // Fits safely inside 64 KiB loopback HTTP cap

const WINDOWS_RESERVED_NAME = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
const INVALID_FILENAME_CHARS = /[\x00-\x1f\x7f<>:"/\\|?*]/;
const KNOWN_IMAGE_EXT = /\.(png|jpe?g|webp|gif|avif)$/i;

export function sniffRasterImage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return { ext: '.png', mimeType: 'image/png' };
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: '.jpg', mimeType: 'image/jpeg' };
  }
  // WebP: RIFF....WEBP
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return { ext: '.webp', mimeType: 'image/webp' };
  }
  // GIF: GIF87a or GIF89a
  const gifSig = buf.subarray(0, 6).toString('ascii');
  if (gifSig === 'GIF87a' || gifSig === 'GIF89a') {
    return { ext: '.gif', mimeType: 'image/gif' };
  }
  // AVIF: valid ISO BMFF ftyp box (boxSize uint32BE >= 16, <= buf.length, multiple of 4)
  if (buf.length >= 16 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const boxSize = buf.readUInt32BE(0);
    if (boxSize >= 16 && boxSize <= buf.length && boxSize % 4 === 0) {
      const majorBrand = buf.subarray(8, 12).toString('ascii');
      if (majorBrand === 'avif' || majorBrand === 'avis') {
        return { ext: '.avif', mimeType: 'image/avif' };
      }
      if (majorBrand === 'mif1' || majorBrand === 'msf1') {
        for (let offset = 16; offset + 4 <= boxSize; offset += 4) {
          const brand = buf.subarray(offset, offset + 4).toString('ascii');
          if (brand === 'avif' || brand === 'avis') {
            return { ext: '.avif', mimeType: 'image/avif' };
          }
        }
      }
    }
  }
  return null;
}

export function validateImageSourceUrl(raw, { maxHttpLength = 4096, maxDataLength = null } = {}) {
  if (typeof raw !== 'string' || !raw.trim()) throw Error('Provide a valid image URL');
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw Error('Provide a valid image URL');
  }
  if (!['http:', 'https:', 'blob:', 'data:'].includes(parsed.protocol)) {
    throw Error('Only HTTP, HTTPS, blob:, and data:image/ URLs are allowed');
  }
  if (parsed.username || parsed.password) {
    throw Error('Credentials in URLs are unsupported');
  }
  if (parsed.protocol === 'data:') {
    if (!/^data:image\/(?!svg\+xml)/i.test(raw)) {
      throw Error('Only raster data:image/ URLs (PNG, JPEG, WebP, GIF, AVIF) are allowed');
    }
    if (maxDataLength !== null && raw.length > maxDataLength) {
      throw Error(`data:image URL exceeds maximum length of ${maxDataLength} characters`);
    }
    return raw;
  }
  if (maxHttpLength !== null && raw.length > maxHttpLength) {
    throw Error(`Image URL exceeds maximum length of ${maxHttpLength} characters`);
  }
  if (parsed.protocol === 'blob:') {
    if (!/^blob:https?:\/\//i.test(raw)) {
      throw Error('Only HTTP/HTTPS blob: URLs are allowed');
    }
    let inner;
    try {
      inner = new URL(raw.slice(5));
    } catch {
      throw Error('Provide a valid HTTP/HTTPS blob: URL');
    }
    if (inner.username || inner.password) {
      throw Error('Credentials in URLs are unsupported');
    }
    return raw;
  }
  return parsed.href;
}

export function validateFilenameStem(raw) {
  if (typeof raw !== 'string') throw Error('filename must be a string');
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 160) throw Error('filename must be 1–160 characters');
  if (trimmed === '.' || trimmed === '..' || trimmed.includes('..')) {
    throw Error('filename must not contain path traversal segments');
  }
  if (INVALID_FILENAME_CHARS.test(trimmed)) {
    throw Error('filename contains invalid characters or path separators');
  }
  if (trimmed.endsWith('.')) {
    throw Error('filename must not end with a dot');
  }
  const baseStem = trimmed.replace(KNOWN_IMAGE_EXT, '').split('.')[0].trim();
  if (!baseStem || WINDOWS_RESERVED_NAME.test(baseStem)) {
    throw Error('filename uses a reserved device name');
  }
  return trimmed;
}

export function sanitizeImageStem(raw, fallback = 'image') {
  let stem = typeof raw === 'string' ? raw : '';
  stem = stem.split(/[\\/]/).pop() || '';
  stem = stem.replace(KNOWN_IMAGE_EXT, '');
  stem = stem.replace(/[\x00-\x1f\x7f<>:"/\\|?*.]+/g, '_').replace(/^_+|_+$/g, '').trim();
  if (!stem || WINDOWS_RESERVED_NAME.test(stem)) {
    stem = stem ? `_${stem}` : fallback;
  }
  if (stem.length > 120) stem = stem.slice(0, 120).replace(/_+$/, '') || fallback;
  return stem;
}

export function inferStemFromUrl(urlString, fallback = 'image') {
  if (typeof urlString !== 'string') return fallback;
  try {
    const parsed = new URL(urlString);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return fallback;
    const last = parsed.pathname.split('/').filter(Boolean).pop() || '';
    if (!last) return fallback;
    let decoded = last;
    try { decoded = decodeURIComponent(last); } catch {}
    return sanitizeImageStem(decoded, fallback);
  } catch {
    return fallback;
  }
}

export function parseDataImageUrl(urlString, maxBytes = DEFAULT_MAX_IMAGE_BYTES) {
  if (typeof urlString !== 'string' || !/^data:image\//i.test(urlString)) {
    throw new Error('Only data:image/... URLs are allowed');
  }
  const comma = urlString.indexOf(',');
  if (comma === -1) throw new Error('Malformed data:image URL');
  const meta = urlString.slice(5, comma);
  const rawPayload = urlString.slice(comma + 1);
  const parts = meta.split(';').filter(Boolean);
  const isBase64 = parts.length > 0 && parts[parts.length - 1].toLowerCase() === 'base64';
  const mime = (parts[0] || '').trim().toLowerCase();
  if (mime === 'image/svg+xml') {
    throw new Error('SVG data URLs are not allowed; only raster images (PNG, JPEG, WebP, GIF, AVIF) are supported');
  }

  let buffer;
  if (isBase64) {
    const clean = rawPayload.replace(/\s+/g, '');
    const estimated = Math.floor((clean.length * 3) / 4);
    if (estimated > maxBytes) {
      throw new Error(`Image exceeds maximum allowed size of ${maxBytes} bytes`);
    }
    buffer = Buffer.from(clean, 'base64');
  } else {
    if (rawPayload.length > maxBytes * 3) {
      throw new Error(`Image exceeds maximum allowed size of ${maxBytes} bytes`);
    }
    buffer = Buffer.from(decodeURIComponent(rawPayload), 'utf8');
  }
  if (buffer.length > maxBytes) {
    throw new Error(`Image exceeds maximum allowed size of ${maxBytes} bytes`);
  }
  return buffer;
}

export function assertInsideDirectory(rootDir, targetPath) {
  const root = path.resolve(rootDir);
  const resolved = path.resolve(targetPath);
  const rel = path.relative(root, resolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('Image path escapes configured artifact directory');
  }
  return resolved;
}

export async function saveVerifiedRasterImage(buffer, {
  artifactDir,
  maxImageBytes = DEFAULT_MAX_IMAGE_BYTES,
  filename,
  sourceUrl,
  method,
  fallbackStem = 'image',
}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error('Image data is empty');
  }
  if (buffer.length > maxImageBytes) {
    throw new Error(`Image exceeds maximum allowed size of ${maxImageBytes} bytes`);
  }
  const verified = sniffRasterImage(buffer);
  if (!verified) {
    throw new Error('Resource is not a supported raster image (PNG, JPEG, WebP, GIF, or AVIF)');
  }

  const stem = filename
    ? sanitizeImageStem(validateFilenameStem(filename), fallbackStem)
    : inferStemFromUrl(sourceUrl, fallbackStem);

  const root = path.resolve(artifactDir);
  await mkdir(root, { recursive: true });

  for (let attempt = 0; attempt < 10000; attempt++) {
    const candidateName = attempt === 0 ? `${stem}${verified.ext}` : `${stem}-${attempt}${verified.ext}`;
    const targetPath = assertInsideDirectory(root, path.join(root, candidateName));
    let handle;
    try {
      handle = await open(targetPath, 'wx');
    } catch (error) {
      if (error?.code === 'EEXIST') continue;
      throw error;
    }
    try {
      await handle.writeFile(buffer);
      await handle.close();
    } catch (error) {
      await handle.close().catch(() => {});
      await unlink(targetPath).catch(() => {});
      throw error;
    }
    return {
      path: targetPath,
      filename: path.basename(targetPath),
      size: buffer.length,
      mimeType: verified.mimeType,
      sourceUrl,
      method,
      sha256: createHash('sha256').update(buffer).digest('hex'),
    };
  }
  throw new Error('Unable to allocate a unique image filename');
}
