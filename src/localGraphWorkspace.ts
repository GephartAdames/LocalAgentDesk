import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

export async function scoped(workspace: string, path: string) {
  const root = await realpath(workspace);
  const dest = resolve(workspace, path);
  let rel = relative(resolve(workspace), dest);
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) {
    // macOS /var 与 /private/var 可表示同一工作区。先规范化已有祖先，
    // 再核对最终路径，避免把系统别名误判为越界或沿链接写出工作区。
    let parent = dest;
    for (;;) {
      try {
        const canonical = await realpath(parent);
        rel = relative(root, resolve(canonical, relative(parent, dest)));
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(parent) === parent)
          throw error;
        if (
          (
            await lstat(parent).catch((e) => {
              if (e.code === "ENOENT") return null;
              throw e;
            })
          )?.isSymbolicLink()
        )
          throw Error("目标路径含悬空链接。");
        parent = dirname(parent);
      }
    }
  }
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep))
    throw new Error("目标在工作区之外。");
  const absolute = resolve(root, rel);
  let parent = absolute;
  for (;;) {
    try {
      const existing = await realpath(parent);
      if (existing !== parent) throw new Error("目标路径含符号链接，请选择工作区内的实际文件。");
      return absolute;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === root) throw error;
      // realpath 也会对悬空符号链接抛 ENOENT，不允许沿该路径创建文件。
      const info = await lstat(parent).catch((e) => {
        if (e.code === "ENOENT") return null;
        throw e;
      });
      if (info?.isSymbolicLink()) throw new Error("目标路径含悬空链接。");
      parent = dirname(parent);
    }
  }
}
