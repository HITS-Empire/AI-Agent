import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { assertCommandAllowed, DEFAULT_ALLOWLIST } from "./allowlist";
import {
  sandboxContainerName,
  sandboxCreateArgs,
  sandboxExecArgs,
  secretMasks,
} from "./dockerArgs";
import { killTree, sanitizedEnv } from "./host";
import type { ShellResult, ShellRunner } from "./types";

const liveContainers = new Set<string>();

export interface SandboxRunnerOptions {
  image: string;
  workspaceDir: string;
  sessionId: string;
  dockerBin?: string;
  allowlist?: readonly string[];
  memory?: string;
  cpus?: string;
  pidsLimit?: number;
  mountProjectDependencies?: boolean;
  /** Не логировать саму команду: в ней может быть то, что не стоит писать в журнал. */
  log?: (
    level: "info" | "warn",
    data: Record<string, unknown>,
    msg: string,
  ) => void;
}

interface SandboxStdioServer {
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
}

interface SandboxRunner extends ShellRunner {
  stdio(server: SandboxStdioServer): Promise<{
    command: string;
    args: string[];
    inheritEnv: false;
    env: NodeJS.ProcessEnv;
  }>;
  close(): Promise<void>;
}

/** Запустить отдельный контейнер для этого экземпляра сессии по первому запросу */
export function createSandboxRunner(
  options: SandboxRunnerOptions,
): SandboxRunner {
  const dockerBin = options.dockerBin ?? "docker";
  const name = sandboxContainerName(`${options.sessionId}:${randomUUID()}`);
  const uid = process.getuid?.() || 1000;
  const gid = process.getgid?.() || 1000;
  const tempDirs: string[] = [];
  let ready: Promise<void> | undefined;

  const ensure = (): Promise<void> => {
    if (!ready) {
      ready = (async () => {
        const masks = await mkdtemp(join(tmpdir(), "assistant-masks-"));
        try {
          await prepare(options, dockerBin, name, uid, gid, masks);
          tempDirs.push(masks);
        } catch (error) {
          await runDocker(dockerBin, ["rm", "-fv", name], 20_000).catch(
            () => undefined,
          );
          await rm(masks, { recursive: true, force: true });
          throw error;
        }
      })().catch((error: unknown) => {
        ready = undefined;
        throw error;
      });
    }
    return ready;
  };

  const containerCwd = async (directory?: string): Promise<string> => {
    if (!directory) return "/workspace";
    const workspace = await realpath(options.workspaceDir);
    const path = relative(
      workspace,
      await realpath(resolve(workspace, directory)),
    );
    if (path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)) {
      throw new Error("cwd вне workspace");
    }
    return path ? `/workspace/${path.split(sep).join("/")}` : "/workspace";
  };

  return {
    kind: "sandbox",
    shellName: "bash (docker)",
    async run(command, runOptions) {
      if (!command.trim()) throw new Error("пустая команда");
      assertCommandAllowed(command, options.allowlist ?? DEFAULT_ALLOWLIST);
      const cwd = await containerCwd(runOptions?.cwd);
      await ensure();
      const timeoutMs = runOptions?.timeoutMs ?? 30_000;
      const timeoutSec = Math.max(1, Math.ceil(timeoutMs / 1000));
      const started = Date.now();
      const result = await runDocker(
        dockerBin,
        sandboxExecArgs(name, uid, gid, command, timeoutSec, cwd),
        timeoutMs + 5_000,
        runOptions?.signal,
      );
      const timedOut = result.timedOut || result.exitCode === 124;
      options.log?.(
        timedOut || result.exitCode !== 0 ? "warn" : "info",
        {
          sandbox: name,
          exitCode: result.exitCode,
          timedOut,
          ms: Date.now() - started,
        },
        "песочница: команда",
      );
      return { ...result, timedOut };
    },
    async stdio(server) {
      if (!server.command.trim() || server.command.startsWith("-")) {
        throw new Error(
          "MCP stdio: укажите исполняемый файл внутри контейнера",
        );
      }
      const cwd = await containerCwd(server.cwd);
      const args = ["exec", "-i", "-u", `${uid}:${gid}`, "-w", cwd];
      const variables = Object.entries(server.env ?? {});
      for (const [key, value] of variables) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || /[\r\n\0]/.test(value)) {
          throw new Error(
            "MCP stdio: переменные окружения должны быть однострочными",
          );
        }
      }
      await ensure();
      if (variables.length) {
        // Docker читает значения из файла и получает в аргументах только его путь
        const directory = await mkdtemp(join(tmpdir(), "assistant-mcp-env-"));
        tempDirs.push(directory);
        const path = join(directory, "server.env");
        await writeFile(
          path,
          variables.map(([key, value]) => `${key}=${value}\n`).join(""),
          {
            mode: 0o600,
            flag: "wx",
          },
        );
        args.push("--env-file", path);
      }
      args.push(name, server.command, ...(server.args ?? []));
      return {
        command: dockerBin,
        args,
        inheritEnv: false,
        env: sanitizedEnv(),
      };
    },
    async close() {
      await ready?.catch(() => undefined);
      try {
        if (liveContainers.has(name)) {
          const result = await runDocker(
            dockerBin,
            ["rm", "-fv", name],
            20_000,
          );
          if (
            result.exitCode !== 0 &&
            !/No such container/i.test(result.stderr)
          ) {
            throw new Error(
              result.stderr.trim() || "не удалось удалить песочницу",
            );
          }
          liveContainers.delete(name);
        }
      } finally {
        await Promise.all(
          tempDirs
            .splice(0)
            .map((dir) => rm(dir, { recursive: true, force: true })),
        );
      }
    },
  };
}

async function prepare(
  options: SandboxRunnerOptions,
  dockerBin: string,
  name: string,
  uid: number,
  gid: number,
  maskDirectory: string,
): Promise<void> {
  const workspaceDir = resolve(options.workspaceDir);
  await mkdir(workspaceDir, { recursive: true });
  const dependencyVolumes = options.mountProjectDependencies
    ? await projectDependencyVolumes(workspaceDir)
    : undefined;
  const masks = await secretMasks(
    workspaceDir,
    maskDirectory,
    dependencyVolumes,
  );
  const createArgs = sandboxCreateArgs({
    image: options.image,
    name,
    workspaceDir,
    uid,
    gid,
    memory: options.memory,
    cpus: options.cpus,
    pidsLimit: options.pidsLimit,
    masks,
    dependencyVolumes,
  });
  await ensureContainer(dockerBin, name, createArgs);
  liveContainers.add(name);
}

/** Отдельные тома сохраняют Linux-зависимости из образа под смонтированным проектом */
async function projectDependencyVolumes(root: string): Promise<string[]> {
  const groups = await Promise.all(
    ["apps", "packages"].map(async (group) => {
      const entries = await readdir(resolve(root, group), {
        withFileTypes: true,
      });
      return entries
        .filter((entry) => entry.isDirectory())
        .map((entry) => `${group}/${entry.name}/node_modules`);
    }),
  );
  return ["node_modules", ...groups.flat()];
}

async function ensureContainer(
  dockerBin: string,
  name: string,
  createArgs: string[],
): Promise<void> {
  const inspect = await runDocker(
    dockerBin,
    ["inspect", "-f", "{{.State.Running}}", name],
    15_000,
  );
  if (inspect.exitCode === 0) {
    if (inspect.stdout.trim() !== "true") {
      const started = await runDocker(dockerBin, ["start", name], 20_000);
      if (started.exitCode !== 0) {
        throw new Error(
          `не удалось запустить песочницу: ${started.stderr.trim() || started.stdout.trim()}`,
        );
      }
    }
    return;
  }
  const created = await runDocker(dockerBin, createArgs, 60_000);
  if (created.exitCode !== 0) {
    if (/already in use|is already in use/i.test(created.stderr)) {
      const started = await runDocker(dockerBin, ["start", name], 20_000);
      if (started.exitCode === 0) return;
    }
    throw new Error(
      `не удалось создать песочницу: ${created.stderr.trim() || created.stdout.trim()}`,
    );
  }
}

/** Остановить контейнеры, которые этот процесс поднял. Чужие не трогает. */
export async function stopAllSandboxes(dockerBin = "docker"): Promise<void> {
  const names = [...liveContainers];
  liveContainers.clear();
  await Promise.all(
    names.map(async (name) => {
      await runDocker(dockerBin, ["rm", "-fv", name], 20_000).catch(
        () => undefined,
      );
    }),
  );
}

function runDocker(
  dockerBin: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ShellResult> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let stdout = "";
    let stderr = "";
    const child = spawn(dockerBin, args, {
      env: sanitizedEnv(),
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const finish = (exitCode: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({ exitCode, stdout, stderr, timedOut });
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(error);
    };
    const onAbort = () => {
      timedOut = true;
      killTree(child);
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort);
    }
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (stdout.length < 100_000) stdout = (stdout + chunk).slice(0, 100_000);
    });
    child.stderr?.on("data", (chunk: string) => {
      if (stderr.length < 100_000) stderr = (stderr + chunk).slice(0, 100_000);
    });
    child.on("error", (error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        fail(new Error("docker не найден: песочница не может запуститься"));
        return;
      }
      fail(error);
    });
    child.on("close", (code) => finish(code ?? (timedOut ? 124 : 1)));
  });
}
