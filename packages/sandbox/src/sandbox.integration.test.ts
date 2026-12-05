import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createSandboxRunner } from "./sandbox";

function dockerOk(args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn("docker", args, { stdio: "ignore" });
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      resolve(ok);
    };
    child.on("error", () => finish(false));
    child.on("close", (code) => finish(code === 0));
  });
}

const image = process.env.SANDBOX_IMAGE ?? "assistant-sandbox:local";
const dockerReady = await dockerOk(["info"]);
const imageReady = dockerReady && (await dockerOk(["image", "inspect", image]));

test(
  "песочница: оболочки в Docker, изоляция сети и файлов хоста, маска .env, allowlist",
  {
    skip:
      (!dockerReady && "нет docker") ||
      (!imageReady && `нет образа ${image} (pnpm sandbox:build)`),
  },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "assistant-sb-"));
    const outside = join(tmpdir(), `assistant-host-${Date.now()}`);
    await writeFile(outside, "host-ok");
    await writeFile(join(root, ".env"), "TOKEN=secret");
    await writeFile(join(root, "keep.txt"), "keep");
    const subdirectory = join(root, "packages");
    await mkdir(subdirectory);
    await mkdir(join(subdirectory, ".secrets"));
    await writeFile(join(subdirectory, ".env.local"), "fixture");
    await writeFile(join(subdirectory, "certificate.pem"), "fixture");
    const projectImage = image === "assistant-sandbox:local";
    if (projectImage) {
      await mkdir(join(root, "apps"));
      await writeFile(
        join(root, "package.json"),
        '{"name":"sandbox-test","private":true}',
      );
      await writeFile(
        join(root, "probe.ts"),
        'const text: string = "tsx-ok";\nconsole.log(text);',
      );
    }
    const runner = createSandboxRunner({
      image,
      workspaceDir: root,
      sessionId: `it-${Date.now()}`,
      mountProjectDependencies: projectImage,
    });
    try {
      const hello = await runner.run(
        "test -f /.dockerenv && uname -s && echo привет && pwd",
      );
      assert.equal(hello.exitCode, 0, hello.stderr);
      assert.match(hello.stdout, /привет/);
      assert.match(hello.stdout, /^Linux\n/);
      assert.match(hello.stdout, /\/workspace/);
      const { args } = await runner.stdio({ command: "pwd" });
      const { stdout } = await promisify(execFile)("docker", [
        "inspect",
        "-f",
        "{{json .Mounts}}",
        args.at(-2)!,
      ]);
      const mounts = JSON.parse(stdout) as {
        Destination: string;
        RW: boolean;
      }[];
      assert.deepEqual(
        mounts
          .filter((mount) => !mount.RW)
          .map((mount) => mount.Destination)
          .sort(),
        [
          "/workspace/.env",
          "/workspace/packages/.env.local",
          "/workspace/packages/.secrets",
          "/workspace/packages/certificate.pem",
        ],
      );
      if (projectImage) {
        const toolchain = await runner.run(
          "node --version && pnpm --version && pnpm exec tsx probe.ts",
        );
        assert.equal(toolchain.exitCode, 0, toolchain.stderr);
        assert.match(toolchain.stdout, /^v22\.\S+\n10\.\S+\ntsx-ok\n$/);
        const zsh = await runner.run("zsh -c 'echo $ZSH_VERSION'");
        assert.equal(zsh.exitCode, 0, zsh.stderr);
        assert.match(zsh.stdout, /^\d+\.\d+/);
        const pwsh = await runner.run(
          "pwsh -NoProfile -NonInteractive -Command '$PSVersionTable.PSVersion.Major'",
        );
        assert.equal(pwsh.exitCode, 0, pwsh.stderr);
        assert.ok(Number(pwsh.stdout.trim()) >= 7, pwsh.stdout);
      }
      const location = await runner.run("pwd", { cwd: subdirectory });
      assert.equal(location.exitCode, 0, location.stderr);
      assert.equal(location.stdout.trim(), "/workspace/packages");

      await assert.rejects(runner.run("docker ps"), /allowlist/);

      // В команде нет литерала `.env`: allowlist и так его режет. Здесь проверяется маска тома.
      const secret = await runner.run("cat .e* || true");
      assert.equal(secret.stdout.includes("TOKEN=secret"), false);

      const net = await runner.run("curl -I https://example.com || true");
      assert.equal(/HTTP\/[12]/.test(net.stdout), false);

      const isolation = await runner.run(
        `test ! -e "${outside}" && test ! -S /var/run/docker.sock && cat keep.txt`,
      );
      assert.equal(isolation.exitCode, 0, isolation.stderr);
      assert.match(isolation.stdout, /keep/);
      assert.equal(await readFile(outside, "utf8"), "host-ok");
    } finally {
      await runner.close();
      await rm(root, { recursive: true, force: true });
      await rm(outside, { force: true });
    }
  },
);
