import { verifyBasicAuth, isCollectionObject, isInternalKey, jsonResponse } from "./_apikey";
import { STORAGE_KEY } from "../_storage";

type Env = { BUCKET: R2Bucket; WEBDAV_USERNAME: string; WEBDAV_PASSWORD: string };
export const onRequestGet: PagesFunction<Env> = async ({ request, env }) => {
  if (!verifyBasicAuth(request, env.WEBDAV_USERNAME, env.WEBDAV_PASSWORD))
    return new Response(null, { status: 401 });
  const cursor = new URL(request.url).searchParams.get("cursor") || undefined;
  const page = await env.BUCKET.list({
    cursor,
    limit: 500,
    include: ["httpMetadata", "customMetadata"],
  });
  const totals = { trash: 0, images: 0, internal: 0 };
  const items = [];
  const seenKeys = new Set<string>();
  for (const o of page.objects) {
    if (o.key === STORAGE_KEY) continue;
    if (isInternalKey(o.key)) {
      const group = o.key.startsWith("_$flaredrive$/trash/")
        ? "trash"
        : o.key.startsWith("_$flaredrive$/img/")
          ? "images"
          : "internal";
      totals[group] += o.size;
    } else {
      const isDir = isCollectionObject(o);
      const key = isDir ? o.key.replace(/\/+$/, "") : o.key;
      if (!key || seenKeys.has(key)) continue;
      seenKeys.add(key);
      items.push({
        key,
        name: key.split("/").pop(),
        isDir,
        size: isDir ? 0 : o.size,
        uploaded: o.uploaded,
        contentType: isDir
          ? "application/x-directory"
          : o.httpMetadata?.contentType || "",
        etag: isDir ? "" : o.etag,
      });
    }
  }
  const result = jsonResponse({ items, totals, cursor: page.truncated ? page.cursor : null });
  result.headers.set("Cache-Control", "no-store");
  return result;
};
