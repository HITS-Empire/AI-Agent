import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSandboxRunner, stopAllSandboxes } from "./sandbox";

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
  "песочница: изоляция сети, маска .env, allowlist, rm не трогает хост",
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
      const hello = await runner.run("echo привет && pwd");
      assert.equal(hello.exitCode, 0, hello.stderr);
      assert.match(hello.stdout, /привет/);
      assert.match(hello.stdout, /\/workspace/);
      if (projectImage) {
        const toolchain = await runner.run(
          "node --version && pnpm --version && pnpm exec tsx probe.ts",
        );
        assert.equal(toolchain.exitCode, 0, toolchain.stderr);
        assert.match(toolchain.stdout, /^v22\.\S+\n10\.\S+\ntsx-ok\n$/);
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

      const wiped = await runner.run("rm -rf / || true; cat keep.txt");
      assert.match(wiped.stdout, /keep/);
      assert.equal(await readFile(outside, "utf8"), "host-ok");
    } finally {
      await stopAllSandboxes();
      await rm(root, { recursive: true, force: true });
      await rm(outside, { force: true });
    }
  },
);
