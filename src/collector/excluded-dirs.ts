import { realpathSync } from "node:fs";
import { resolve, sep } from "node:path";

/**
 * 解析路径的规范形式：目标存在时使用真实路径，尚未创建或不可访问时回退到绝对规范路径。
 */
export function canonicalPath(path: string): string {
  const resolved = resolve(path);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * 规范化排除目录列表；若目录经符号链接指向不同真实路径，同时保留逻辑绝对路径与真实路径，
 * 避免目录存在或被移除前后出现漏匹配。
 */
export function normalizeExcludedDirs(
  dirs?: readonly string[] | null,
): string[] {
  if (!dirs || dirs.length === 0) return [];
  const result = new Set<string>();
  for (const raw of dirs) {
    if (typeof raw !== "string" || !raw.startsWith("/")) continue;
    const resolved = resolve(raw);
    result.add(resolved);
    const real = canonicalPath(resolved);
    if (real !== resolved) result.add(real);
  }
  return [...result];
}

function matchesExcludedDir(candidate: string, excluded: string): boolean {
  if (candidate === excluded) return true;
  if (excluded === sep) return candidate.startsWith(sep);
  return candidate.startsWith(`${excluded}${sep}`);
}

/**
 * 判断目标路径（目录或其子路径/文件）是否命中排除目录列表。
 * 使用路径边界匹配，`/a/b` 会匹配 `/a/b` 与 `/a/b/c`，但不会误伤 `/a/b2`。
 */
export function isPathExcluded(
  targetPath: string,
  excludedDirs?: readonly string[] | null,
): boolean {
  const normalized = normalizeExcludedDirs(excludedDirs);
  if (normalized.length === 0) return false;
  const resolved = resolve(targetPath);
  const real = canonicalPath(resolved);
  return normalized.some(
    (excluded) =>
      matchesExcludedDir(resolved, excluded) ||
      (real !== resolved && matchesExcludedDir(real, excluded)),
  );
}
