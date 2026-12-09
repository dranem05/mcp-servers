import { readFileSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";

// Upper bound enforced before upload. The API accepts up to 50 MiB in
// general but only 2 MiB for videos in the Movies category, and YouTube's
// own thumbnail guidance is "under 2 MB"; holding every upload to 2 MiB
// means a thumbnail that passes here is accepted for any video.
export const MAX_THUMBNAIL_BYTES = 2 * 1024 * 1024;

export type ThumbnailMimeType = "image/jpeg" | "image/png";

export interface ThumbnailFile {
  mimeType: ThumbnailMimeType;
  sizeBytes: number;
  /** The file's bytes; the same buffer that was checked is what gets uploaded. */
  data: Buffer;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff];

function startsWith(buf: Buffer, sig: number[]): boolean {
  return buf.length >= sig.length && sig.every((b, i) => buf[i] === b);
}

/**
 * Loads and checks a local thumbnail file before any upload: the path must
 * be absolute (the server's working directory is not the caller's), the
 * file must exist, be a regular file, be at most MAX_THUMBNAIL_BYTES, and
 * be a JPEG or PNG. The type is read from the file's leading signature
 * bytes rather than its extension, so a renamed WebP or HEIC is refused
 * here instead of by the API. The file is read once, and the size and
 * signature checks run on that buffer, so the bytes checked are the bytes
 * uploaded even if the file changes afterwards. Throws with an actionable
 * message.
 */
export function loadThumbnailFile(filePath: string): ThumbnailFile {
  if (!isAbsolute(filePath)) {
    throw new Error(`Thumbnail path must be absolute: ${filePath}`);
  }

  // Stat first so an oversized file is refused without reading it into memory.
  try {
    const st = statSync(filePath);
    if (!st.isFile()) throw new Error(`Thumbnail path is not a regular file: ${filePath}`);
    assertSize(st.size);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`Thumbnail file not found: ${filePath}`);
    throw e;
  }

  const data = readFileSync(filePath);
  assertSize(data.length);

  if (startsWith(data, JPEG_SIGNATURE)) return { mimeType: "image/jpeg", sizeBytes: data.length, data };
  if (startsWith(data, PNG_SIGNATURE)) return { mimeType: "image/png", sizeBytes: data.length, data };
  throw new Error(`Thumbnail file is not a JPEG or PNG (checked its signature bytes): ${filePath}`);
}

function assertSize(size: number): void {
  if (size > MAX_THUMBNAIL_BYTES) {
    throw new Error(
      `Thumbnail file is ${size} bytes; the limit is ${MAX_THUMBNAIL_BYTES} bytes (2 MiB). Re-export it smaller and retry.`
    );
  }
}
