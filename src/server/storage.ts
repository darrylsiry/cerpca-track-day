import { randomUUID } from "node:crypto";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { UserFacingError } from "./util";

/*
 * File uploads (photos or PDFs of paper tech forms).
 *
 * The reference saved on a record is always /api/files/<prefix>/<name>, an
 * address inside this app that only the owner or one of their region's
 * administrators can open. Where the bytes live never reaches a browser:
 *
 *  BLOB_READ_WRITE_TOKEN set   → Vercel Blob, read back through the route with
 *                                 the server's token. The store must be a private
 *                                 one (BLOB_ACCESS=private, also the default); a
 *                                 public store is accepted in demo mode only.
 *  BLOB_READ_WRITE_TOKEN unset → ./.data/uploads on this machine.
 */

export const UPLOAD_TYPES: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/heic": "heic",
  "image/heif": "heif",
  "application/pdf": "pdf",
};

const CONTENT_TYPES: Record<string, string> = Object.fromEntries(Object.entries(UPLOAD_TYPES).map(([type, ext]) => [ext, type]));
const FILE_ROUTE = "/api/files/";

// Local uploads are a development convenience; the ignore comments keep the bundler from tracing the whole project for them.
const localRoot = () => path.join(/* turbopackIgnore: true */ process.cwd(), ".data", "uploads");
const safeSegment = (v: string) => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(v) && !v.includes("..");
const blobToken = () => process.env.BLOB_READ_WRITE_TOKEN;
/**
 * What kind of store the token is for. Uploads are signed paperwork, so the
 * store is private unless this server is a demonstration: in demo mode
 * (DEMO_MODE=1) a public store is accepted, and is the default so a demo set up
 * before private stores existed keeps working. Anywhere else a public store is
 * refused, and an upload to one fails instead of being readable by its address.
 */
function blobAccess(): "private" | "public" {
  const demo = process.env.DEMO_MODE === "1";
  const asked = process.env.BLOB_ACCESS;
  if (asked === "private" || (!asked && !demo)) return "private";
  if (!demo) throw new Error("BLOB_ACCESS is set to a public store, which is only allowed in demo mode. Create a private store and set BLOB_ACCESS=private.");
  return "public";
}

/**
 * Whether a file's first bytes are what its declared type says. The type a
 * browser sends is only a claim; this stops a page of script being stored and
 * later served as "a photo".
 */
export function matchesType(bytes: Uint8Array, type: string): boolean {
  const at = (offset: number, text: string) => text.split("").every((ch, i) => bytes[offset + i] === ch.charCodeAt(0));
  switch (type) {
    case "image/jpeg":
      return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    case "image/png":
      return bytes[0] === 0x89 && at(1, "PNG\r\n") && bytes[6] === 0x1a && bytes[7] === 0x0a;
    case "image/webp":
      return at(0, "RIFF") && at(8, "WEBP");
    case "image/heic":
    case "image/heif":
      // An ISO media file: a box named "ftyp" whose brand is one of the HEIF family.
      return at(4, "ftyp") && ["heic", "heix", "hevc", "hevx", "heim", "heis", "mif1", "msf1", "heif"].some((brand) => at(8, brand));
    case "application/pdf":
      return at(0, "%PDF-");
    default:
      return false;
  }
}

/** Store an upload and return the reference to save on the record. */
export async function saveUpload(file: File, prefix: string): Promise<string> {
  const ext = UPLOAD_TYPES[file.type];
  if (!ext) throw new UserFacingError("Upload a photo (JPEG, PNG, WebP or HEIC) or a PDF.");
  const segments = prefix.split("/").filter(Boolean);
  if (!segments.length || !segments.every(safeSegment)) throw new Error("That upload location is not allowed.");
  const data = Buffer.from(await file.arrayBuffer());
  if (!matchesType(data.subarray(0, 16), file.type)) throw new UserFacingError("That file is not the kind of photo or PDF its name says it is. Save it again as a JPEG, PNG or PDF and upload that.");
  const name = `${randomUUID()}.${ext}`;
  const pathname = `${segments.join("/")}/${name}`;

  const token = blobToken();
  if (token) {
    const { put } = await import("@vercel/blob");
    await put(pathname, data, { access: blobAccess(), contentType: file.type, addRandomSuffix: false, token });
  } else {
    const dir = path.join(/* turbopackIgnore: true */ localRoot(), ...segments);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(/* turbopackIgnore: true */ dir, name), data);
  }
  return `${FILE_ROUTE}${pathname}`;
}

/** Read a stored upload by the path after /api/files/. Null for anything that is not one of ours. */
export async function readUpload(segments: string[]): Promise<{ data: Uint8Array; contentType: string } | null> {
  if (segments.length < 2 || !segments.every(safeSegment)) return null;
  const contentType = CONTENT_TYPES[path.extname(segments[segments.length - 1]).slice(1).toLowerCase()];
  if (!contentType) return null;

  const token = blobToken();
  if (token) {
    try {
      const { get } = await import("@vercel/blob");
      const found = await get(segments.join("/"), { access: blobAccess(), token });
      if (!found || found.statusCode !== 200) return null;
      return { data: new Uint8Array(await new Response(found.stream).arrayBuffer()), contentType };
    } catch {
      return null;
    }
  }

  const root = localRoot();
  const full = path.resolve(/* turbopackIgnore: true */ root, ...segments);
  if (!full.startsWith(root + path.sep)) return null;
  try {
    return { data: await readFile(full), contentType };
  } catch {
    return null;
  }
}

/**
 * Remove a stored upload when its record no longer points at it (a form was
 * replaced). Best effort: a file that is already gone is not an error.
 */
export async function deleteUpload(ref: string | null | undefined): Promise<void> {
  if (!ref?.startsWith(FILE_ROUTE)) return;
  const segments = ref.slice(FILE_ROUTE.length).split("/");
  if (segments.length < 2 || !segments.every(safeSegment)) return;
  try {
    const token = blobToken();
    if (token) {
      const { del } = await import("@vercel/blob");
      await del(segments.join("/"), { token });
      return;
    }
    const root = localRoot();
    const full = path.resolve(/* turbopackIgnore: true */ root, ...segments);
    if (full.startsWith(root + path.sep)) await unlink(full);
  } catch (err) {
    console.error("[storage] could not delete", ref, err);
  }
}

export const isPdf = (ref: string | null | undefined) => Boolean(ref && /\.pdf(\?|$)/i.test(ref));
/** Browsers can't show HEIC inline; offer it as a download instead. */
export const isInlineImage = (ref: string | null | undefined) => Boolean(ref && /\.(jpe?g|png|webp)(\?|$)/i.test(ref));
