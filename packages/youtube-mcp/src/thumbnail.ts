import { closeSync, openSync, readSync, statSync } from "node:fs";

// Upper bound enforced before upload. The API accepts up to 50 MiB in
// general but only 2 MiB for videos in the Movies category, and YouTube's
// own thumbnail guidance is "under 2 MB"; holding every upload to 2 MiB
// means a thumbnail that passes here is accepted for any video.
export const MAX_THUMBNAIL_BYTES = 2 * 1024 * 1024;

export type ThumbnailMimeType = "image/jpeg" | "image/png";

export interface ThumbnailFileInfo {
  mimeType: ThumbnailMimeType;
  sizeBytes: number;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff];

function startsWith(buf: Buffer, sig: number[]): boolean {
  return buf.length >= sig.length && sig.every((b, i) => buf[i] === b);
}

/**
 * Checks a local thumbnail file before any upload: it must exist, be a
 * regular file, be at most MAX_THUMBNAIL_BYTES, and be a JPEG or PNG. The
 * type is read from the file's leading signature bytes rather than its
 * extension, so a renamed WebP or HEIC is refused here instead of by the
 * API. Throws with an actionable message; returns the detected MIME type
 * and size on success.
 */
export function checkThumbnailFile(filePath: string): ThumbnailFileInfo {
  let size: number;
  try {
    const st = statSync(filePath);
    if (!st.isFile()) throw new Error(`Thumbnail path is not a regular file: ${filePath}`);
    size = st.size;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`Thumbnail file not found: ${filePath}`);
    throw e;
  }

  if (size > MAX_THUMBNAIL_BYTES) {
    throw new Error(
      `Thumbnail file is ${size} bytes; the limit is ${MAX_THUMBNAIL_BYTES} bytes (2 MiB). Re-export it smaller and retry.`
    );
  }

  const head = Buffer.alloc(PNG_SIGNATURE.length);
  const fd = openSync(filePath, "r");
  let read: number;
  try {
    read = readSync(fd, head, 0, head.length, 0);
  } finally {
    closeSync(fd);
  }
  const sniffed = head.subarray(0, read);

  if (startsWith(sniffed, JPEG_SIGNATURE)) return { mimeType: "image/jpeg", sizeBytes: size };
  if (startsWith(sniffed, PNG_SIGNATURE)) return { mimeType: "image/png", sizeBytes: size };
  throw new Error(`Thumbnail file is not a JPEG or PNG (checked its signature bytes): ${filePath}`);
}
