import { storageContext } from "../_storage";
import {
  isInternalKey,
  jsonResponse,
  normalizeDirKey,
  textResponse,
  verifyBasicAuth,
} from "./_apikey";

interface CountsEnv {
  BUCKET: R2Bucket;
  WEBDAV_USERNAME: string;
  WEBDAV_PASSWORD: string;
}

const MAX_COUNT_PATHS = 100;

// 统计目录的直接子项数：objects（含目录标记）+ delimitedPrefixes（虚拟目录）按子项名去重，
// 与 PROPFIND Depth-1 的子项语义一致（不含目录自身及 S3 尾斜杠自标记），内部前缀排除。
async function countDirectChildren(
  bucket: R2Bucket,
  key: string
): Promise<number> {
  const prefix = `${key}/`;
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const listing = await bucket.list({
      prefix,
      delimiter: "/",
      cursor,
    });
    for (const object of listing.objects) {
      if (isInternalKey(object.key)) continue;
      const rel = object.key.slice(prefix.length).replace(/\/+$/, "");
      if (rel && !rel.includes("/")) seen.add(rel);
    }
    for (const subPrefix of listing.delimitedPrefixes) {
      if (isInternalKey(subPrefix)) continue;
      const rel = subPrefix.slice(prefix.length).replace(/\/+$/, "");
      if (rel) seen.add(rel);
    }
    if (!listing.truncated) break;
    cursor = listing.cursor;
  } while (true);
  return seen.size;
}

/**
 * POST /api/counts  { paths: string[] }
 * 批量统计文件夹直接子项数，替代前端逐目录 PROPFIND 的 N+1 计数。
 * 单个路径失败不进结果（前端保留占位文案）。
 */
export const onRequestPost: PagesFunction<CountsEnv> = async (context) => {
  context = storageContext(context);
  const { request, env } = context;
  if (!verifyBasicAuth(request, env.WEBDAV_USERNAME, env.WEBDAV_PASSWORD)) {
    return textResponse("Unauthorized", 401);
  }

  let body: { paths?: unknown };
  try {
    body = await request.json();
  } catch {
    return textResponse("Bad Request", 400);
  }
  const rawPaths = Array.isArray(body.paths) ? body.paths : [];
  const paths = rawPaths.map(String).slice(0, MAX_COUNT_PATHS);

  const counts: Record<string, number> = {};
  await Promise.all(
    paths.map(async (raw) => {
      const key = normalizeDirKey(raw);
      if (key instanceof Response) return;
      try {
        counts[key] = await countDirectChildren(env.BUCKET, key);
      } catch {
        // 单个目录统计失败静默跳过
      }
    })
  );
  return jsonResponse({ counts });
};
