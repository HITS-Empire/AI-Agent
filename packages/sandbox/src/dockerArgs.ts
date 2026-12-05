import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { isEnoent } from "./fsErrors";

export interface SandboxMount {
  /** Путь на хосте. Для маски секрета это /dev/null или пустой каталог, не сам секрет. */
  hostPath: string;
  containerPath: string;
}

export interface SandboxCreateOptions {
  image: string;
  name: string;
  workspaceDir: string;
  uid: number;
  gid: number;
  memory?: string;
  cpus?: string;
  pidsLimit?: number;
  masks?: SandboxMount[];
  dependencyVolumes?: readonly string[];
}

/**
 * Аргументы `docker run` для сессии. Сеть выключена, корень только для чтения,
 * capabilities сняты, лимиты PID/RAM/CPU, в окружение не передаются секреты хоста.
 * Единственный рабочий том — workspace. Секреты внутри него закрываются отдельными монтированиями.
 */
export function sandboxCreateArgs(options: SandboxCreateOptions): string[] {
  const args = [
    "run",
    "-d",
    "--name",
    options.name,
    "--network",
    "none",
    "--read-only",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges:true",
    "--pids-limit",
    String(options.pidsLimit ?? 256),
    "--memory",
    options.memory ?? "1g",
    "--cpus",
    options.cpus ?? "1",
    "--tmpfs",
    "/tmp:rw,nosuid,mode=1777,size=64m",
    "--user",
    `${options.uid}:${options.gid}`,
    "-e",
    "HOME=/tmp",
    "-e",
    "LANG=C.UTF-8",
    "-e",
    "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    "-v",
    `${options.workspaceDir}:/workspace:rw`,
    "-w",
    "/workspace",
    "--label",
    "assistant.sandbox=1",
  ];
  for (const mask of options.masks ?? []) {
    args.push("-v", `${mask.hostPath}:${mask.containerPath}:ro`);
  }
  for (const directory of options.dependencyVolumes ?? []) {
    const path = `/workspace/${directory}`;
    if (
      options.masks?.some(
        ({ containerPath }) =>
          path === containerPath || path.startsWith(`${containerPath}/`),
      )
    )
      continue;
    args.push("-v", path);
  }
  args.push(options.image, "sleep", "infinity");
  return args;
}

export function sandboxExecArgs(
  name: string,
  uid: number,
  gid: number,
  command: string,
  timeoutSec: number,
  cwd = "/workspace",
): string[] {
  return [
    "exec",
    "-u",
    `${uid}:${gid}`,
    "-w",
    cwd,
    name,
    "timeout",
    "-k",
    "2s",
    `${timeoutSec}s`,
    "bash",
    "-lc",
    command,
  ];
}

/** Имя контейнера стабильно для сессии и годится для docker. */
export function sandboxContainerName(sessionId: string): string {
  const hash = createHash("sha256")
    .update(sessionId)
    .digest("hex")
    .slice(0, 12);
  const safe = sessionId.replace(/[^a-zA-Z0-9_.-]/g, "").slice(0, 24);
  return `assistant-sb-${safe || "session"}-${hash}`;
}

/**
 * Закрывает секреты на любой глубине workspace пустыми монтированиями.
 * Сканируются только имена и типы файлов, без чтения содержимого
 */
export async function secretMasks(
  workspaceDir: string,
  maskDirectory?: string,
  dependencyVolumes: readonly string[] = [],
): Promise<SandboxMount[]> {
  const root = await realpath(workspaceDir).catch(ignoreMissing);
  if (!root) return [];
  const hidden = new Set(dependencyVolumes);
  const targets = new Map<string, boolean>();
  const visit = async (directory: string, prefix: string): Promise<void> => {
    try {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const path = prefix + entry.name;
        if (hidden.has(path)) continue;
        const absolute = join(directory, entry.name);
        if (isSecretName(entry.name)) {
          if (entry.isSymbolicLink()) {
            const target = await realpath(absolute).catch(ignoreMissing);
            if (!target) continue;
            const inside = relative(root, target);
            if (!inside || isAbsolute(inside) || inside.split(sep)[0] === "..")
              continue;
            const parts = inside.split(sep);
            if (parts.slice(0, -1).some(isSecretName)) continue;
            const posix = parts.join("/");
            if (
              dependencyVolumes.some(
                (volume) => posix === volume || posix.startsWith(`${volume}/`),
              )
            )
              continue;
            const info = await stat(target).catch(ignoreMissing);
            if (info) targets.set(posix, info.isDirectory());
          } else {
            targets.set(path, entry.isDirectory());
          }
        } else if (entry.isDirectory()) {
          await visit(absolute, `${path}/`);
        }
      }
    } catch (error) {
      ignoreMissing(error);
    }
  };
  await visit(root, "");
  if (targets.size === 0) return [];
  const source =
    maskDirectory ?? (await mkdtemp(join(tmpdir(), "assistant-masks-")));
  const emptyDirectory = join(source, "directory");
  const emptyFile = join(source, "file");
  await mkdir(emptyDirectory);
  await writeFile(emptyFile, "", { flag: "wx" });
  return [...targets]
    .filter(([path]) => {
      for (
        let slash = path.lastIndexOf("/");
        slash !== -1;
        slash = path.lastIndexOf("/", slash - 1)
      ) {
        if (targets.get(path.slice(0, slash))) return false;
      }
      return true;
    })
    .map(([path, directory]) => ({
      hostPath: directory ? emptyDirectory : emptyFile,
      containerPath: `/workspace/${path}`,
    }));
}

/** Имена файлов учётных данных, которые закрываются вместе с каталогами .secrets */
function isSecretName(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower === ".secrets" ||
    (name !== ".env.example" && lower.startsWith(".env")) ||
    /^(id_rsa|id_dsa|id_ecdsa|id_ed25519|credentials\.json|auth\.json)$|\.(pem|p12)$/.test(
      lower,
    )
  );
}

function ignoreMissing(error: unknown): undefined {
  if (!isEnoent(error)) throw error;
}
