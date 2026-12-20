import { and, eq, inArray } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getDb, schema as s } from "@/db";
import { getSessionUser } from "@/server/auth";
import { readUpload } from "@/server/storage";

/**
 * Serves stored uploads, wherever they are kept (see src/server/storage.ts).
 * Paths look like /api/files/tech/<userId>/<file>. Only that user, or an
 * administrator of a region that user belongs to, may open one; the storage
 * behind it is never linked to directly.
 */
export async function GET(_request: Request, ctx: { params: Promise<{ path: string[] }> }) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: "Sign in to open this file." }, { status: 401 });
  const { path } = await ctx.params;

  const ownerId = path.length >= 3 ? path[1] : null;
  if (ownerId !== user.id) {
    const db = await getDb();
    const adminOf = db.select({ orgId: s.memberships.orgId }).from(s.memberships).where(and(eq(s.memberships.userId, user.id), eq(s.memberships.isAdmin, true)));
    const [shared] = ownerId
      ? await db.select({ orgId: s.memberships.orgId }).from(s.memberships).where(and(eq(s.memberships.userId, ownerId), inArray(s.memberships.orgId, adminOf))).limit(1)
      : [];
    if (!shared) return NextResponse.json({ error: "You do not have access to this file." }, { status: 403 });
  }

  const file = await readUpload(path);
  if (!file) return NextResponse.json({ error: "File not found." }, { status: 404 });
  return new NextResponse(file.data as BodyInit, {
    headers: {
      "Content-Type": file.contentType,
      "Content-Length": String(file.data.byteLength),
      // Never stored by a shared cache, so a signed-out browser or a proxy cannot replay it.
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition": "inline",
    },
  });
}
