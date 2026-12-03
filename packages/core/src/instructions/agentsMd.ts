import { readFile, realpath } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import {
  isEnoent,
  isOutside,
  isSecretPath,
  realpathExisting,
  toPosix,
} from "../fs/paths";

export interface AgentsMdFile {
  path: string;
  content: string;
}

/**
 * Стандарт AGENTS.md (https://agents.md): файлы от корня workspace до cwd.
 * Порядок — «общий → частный»: более глубокий файл идёт позже и в system prompt приоритетнее.
 * Симлинк на AGENTS.md за пределами workspace пропускается.
 */
export async function collectAgentsMd(
  workspaceRoot: string,
  cwd: string,
): Promise<AgentsMdFile[]> {
  const root = await realpathExisting(resolve(workspaceRoot));
  const target = await realpathExisting(resolve(cwd));
  if (isOutside(root, target)) {
    throw new Error(`cwd вне workspace: ${cwd}`);
  }
  const rel = relative(root, target);

  const dirs = [root];
  if (rel) {
    let acc = root;
    for (const part of rel.split(sep)) {
      if (!part || part === ".") continue;
      acc = join(acc, part);
      dirs.push(acc);
    }
  }

  const files: AgentsMdFile[] = [];
  for (const dir of dirs) {
    const filePath = join(dir, "AGENTS.md");
    try {
      const realFile = await realpath(filePath);
      if (isOutside(root, realFile) || isSecretPath(realFile)) continue;
      const content = await readFile(realFile, "utf8");
      files.push({ path: toPosix(relative(root, filePath)), content });
    } catch (error) {
      if (isEnoent(error)) continue;
      throw error;
    }
  }
  return files;
}
