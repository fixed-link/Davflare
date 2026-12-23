import pLimit from "p-limit";
import { useCallback, useMemo } from "react";

import { NotifyFn } from "./notify";
import {
  UploadConflictPolicy,
  normalizeUploadConflictPolicy,
} from "./prefs";
import { translate } from "./strings";
import { copyPaste, fetchPath } from "./transfer";
import { useTransferQueue, useUploadEnqueue } from "./transferQueue";
import { FileItem, TransferTask } from "./types";
import {
  basename,
  errorMessage,
  filterSkippedUploadFiles,
  uniqueName,
  uniquifyUploadFiles,
} from "./utils";

const EMPTY_FILES: FileItem[] = [];
const SUBTREE_FETCH_CONCURRENCY = 4;

/** 把剪贴板的一组 key 复制/剪切到目标目录，重名自动追加序号。 */
export async function transferKeys(
  keys: string[],
  destination: string,
  mode: "copy" | "cut"
) {
  let existing: FileItem[] = [];
  try {
    existing = await fetchPath(destination);
  } catch {
    existing = [];
  }
  const taken = new Set(existing.map((file) => file.name));

  for (const key of keys) {
    const name = basename(key);
    if (mode === "cut") {
      const parent = key.slice(0, key.length - name.length);
      if (parent === destination) continue;
    }
    const targetName = uniqueName(name, taken);
    await copyPaste(key, `${destination}${targetName}`, mode === "cut");
    taken.add(targetName);
  }
}

function collectQueueOccupancy(tasks: TransferTask[], basedir: string) {
  const top = new Set<string>();
  const paths = new Set<string>();
  for (const task of tasks) {
    if (task.type !== "upload") continue;
    if (task.basedir !== basedir) continue;
    if (task.status === "canceled" || task.status === "completed") continue;
    const rest = task.remoteKey.startsWith(basedir)
      ? task.remoteKey.slice(basedir.length)
      : task.name;
    const parts = rest.split("/").filter(Boolean);
    top.add(parts[0] || task.name);
    paths.add(parts.join("/") || task.name);
  }
  return { top, paths };
}

async function collectExistingSubtree(
  basedir: string,
  dirItems: FileItem[],
  incoming: File[]
) {
  const existingPaths = new Set<string>();
  const blockedFiles = new Set(
    dirItems.filter((item) => !item.isDir).map((item) => item.name)
  );
  const knownDirs = new Set(
    dirItems.filter((item) => item.isDir).map((item) => item.name)
  );
  const byDepth = new Map<number, Set<string>>();
  let maxDepth = 0;
  for (const file of incoming) {
    const parts = (file.webkitRelativePath || "").split("/").filter(Boolean);
    if (parts.length <= 1 || !knownDirs.has(parts[0])) continue;
    for (let i = 1; i < parts.length; i++) {
      maxDepth = Math.max(maxDepth, i);
      let bucket = byDepth.get(i);
      if (!bucket) {
        bucket = new Set<string>();
        byDepth.set(i, bucket);
      }
      bucket.add(parts.slice(0, i).join("/"));
    }
  }
  const limit = pLimit(SUBTREE_FETCH_CONCURRENCY);
  for (let depth = 1; depth <= maxDepth; depth++) {
    const candidates = [...(byDepth.get(depth) ?? [])].filter((relDir) =>
      knownDirs.has(relDir)
    );
    if (!candidates.length) break;
    const listings = await Promise.all(
      candidates.map((relDir) =>
        limit(async () => ({
          relDir,
          children: await fetchPath(`${basedir}${relDir}/`),
        }))
      )
    );
    for (const { relDir, children } of listings) {
      for (const child of children) {
        const childRel = `${relDir}/${child.name}`;
        existingPaths.add(childRel);
        if (child.isDir) knownDirs.add(childRel);
        else blockedFiles.add(childRel);
      }
    }
  }
  return { existingPaths, blockedFiles };
}

// 上传入队的各入口：按设置选择同名文件直接覆盖、自动重命名或跳过（含进行中任务占位）。
export function useUploadInputs(options?: {
  cwd?: string;
  files?: FileItem[];
  /** 当前 files 是否为 cwd 的权威目录列表（全局搜索、未加载完或拉取失败时为 false） */
  cwdReady?: boolean;
  conflictPolicy?: UploadConflictPolicy;
  onNotify?: NotifyFn;
}) {
  const cwd = options?.cwd ?? "";
  const files = options?.files ?? EMPTY_FILES;
  const cwdReady = options?.cwdReady ?? true;
  const conflictPolicy = normalizeUploadConflictPolicy(options?.conflictPolicy);
  const onNotify = options?.onNotify;
  const transferQueue = useTransferQueue();
  const uploadEnqueue = useUploadEnqueue();

  // 当前目录已被文件与进行中上传占用的名字
  const takenForCwd = useMemo(() => {
    const taken = new Set(files.map((item) => item.name));
    for (const name of collectQueueOccupancy(transferQueue, cwd).top) {
      taken.add(name);
    }
    return taken;
  }, [cwd, files, transferQueue]);

  const commitFiltered = useCallback(
    (kept: File[], skipped: number, basedir: string): number => {
      if (skipped > 0) {
        onNotify?.(
          translate("skippedDuplicateUploads", { count: skipped }),
          "info"
        );
      }
      if (kept.length > 0) {
        uploadEnqueue(
          ...kept.map((file) => ({ file, basedir, noOverwrite: true }))
        );
      }
      return kept.length;
    },
    [onNotify, uploadEnqueue]
  );

  const enqueueToDir = useCallback(
    (
      incoming: File[],
      basedir: string,
      takenOverride?: Iterable<string>
    ): number | Promise<number> => {
      if (!incoming.length) return 0;
      if (conflictPolicy === "overwrite") {
        uploadEnqueue(...incoming.map((file) => ({ file, basedir })));
        return incoming.length;
      }

      const canUseCwdListing = basedir === cwd && cwdReady;

      if (conflictPolicy === "rename") {
        if (takenOverride !== undefined || canUseCwdListing) {
          const unique = uniquifyUploadFiles(
            incoming,
            takenOverride ?? takenForCwd
          );
          uploadEnqueue(
            ...unique.map((file) => ({ file, basedir, noOverwrite: true }))
          );
          return unique.length;
        }
        return (async () => {
          let dirItems: FileItem[];
          try {
            dirItems = await fetchPath(basedir);
          } catch (error) {
            // Fail closed：非覆盖模式下目录预检失败不得降级为空目录直接写入，防止静默覆盖
            onNotify?.(errorMessage(error), "error");
            return 0;
          }
          const taken = new Set(dirItems.map((item) => item.name));
          for (const name of collectQueueOccupancy(transferQueue, basedir).top) {
            taken.add(name);
          }
          const unique = uniquifyUploadFiles(incoming, taken);
          uploadEnqueue(
            ...unique.map((file) => ({ file, basedir, noOverwrite: true }))
          );
          return unique.length;
        })();
      }

      if (takenOverride !== undefined) {
        const { files: kept, skipped } = filterSkippedUploadFiles(
          incoming,
          takenOverride
        );
        return commitFiltered(kept, skipped, basedir);
      }

      if (canUseCwdListing) {
        const existingDirs = new Set(
          files.filter((item) => item.isDir).map((item) => item.name)
        );
        const needsSubtreeCheck = incoming.some((file) => {
          const parts = (file.webkitRelativePath || "")
            .split("/")
            .filter(Boolean);
          return parts.length > 1 && existingDirs.has(parts[0]);
        });
        if (!needsSubtreeCheck) {
          const queue = collectQueueOccupancy(transferQueue, basedir);
          const blockedFiles = new Set(
            files.filter((item) => !item.isDir).map((item) => item.name)
          );
          const { files: kept, skipped } = filterSkippedUploadFiles(
            incoming,
            takenForCwd,
            {
              existingPaths: queue.paths,
              blockedFilePrefixes: blockedFiles,
            }
          );
          return commitFiltered(kept, skipped, basedir);
        }
        return (async () => {
          try {
            const queue = collectQueueOccupancy(transferQueue, basedir);
            const subtree = await collectExistingSubtree(
              basedir,
              files,
              incoming
            );
            for (const path of queue.paths) subtree.existingPaths.add(path);
            const { files: kept, skipped } = filterSkippedUploadFiles(
              incoming,
              takenForCwd,
              {
                existingPaths: subtree.existingPaths,
                blockedFilePrefixes: subtree.blockedFiles,
              }
            );
            return commitFiltered(kept, skipped, basedir);
          } catch (error) {
            onNotify?.(errorMessage(error), "error");
            return 0;
          }
        })();
      }

      return (async () => {
        try {
          const dirItems = await fetchPath(basedir);
          const queue = collectQueueOccupancy(transferQueue, basedir);
          const taken = new Set(dirItems.map((item) => item.name));
          for (const name of queue.top) taken.add(name);
          const subtree = await collectExistingSubtree(
            basedir,
            dirItems,
            incoming
          );
          for (const path of queue.paths) subtree.existingPaths.add(path);
          const { files: kept, skipped } = filterSkippedUploadFiles(
            incoming,
            taken,
            {
              existingPaths: subtree.existingPaths,
              blockedFilePrefixes: subtree.blockedFiles,
            }
          );
          return commitFiltered(kept, skipped, basedir);
        } catch (error) {
          onNotify?.(errorMessage(error), "error");
          return 0;
        }
      })();
    },
    [
      commitFiltered,
      conflictPolicy,
      cwd,
      cwdReady,
      files,
      onNotify,
      takenForCwd,
      transferQueue,
      uploadEnqueue,
    ]
  );

  return { transferQueue, uploadEnqueue, takenForCwd, enqueueToDir };
}
