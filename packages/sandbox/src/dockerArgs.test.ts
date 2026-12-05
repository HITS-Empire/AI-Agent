import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  sandboxContainerName,
  sandboxCreateArgs,
  sandboxExecArgs,
  secretMasks,
} from "./dockerArgs";

test("docker run: изоляция, лимиты, без docker.sock и без секретов в окружении", () => {
  const args = sandboxCreateArgs({
    image: "assistant-sandbox:local",
    name: "assistant-sb-test",
    workspaceDir: "/work/repo",
    uid: 1000,
    gid: 1000,
    dependencyVolumes: ["node_modules", "apps/cli/node_modules"],
    masks: [
      { hostPath: "/tmp/empty-file", containerPath: "/workspace/.env" },
      { hostPath: "/tmp/empty-mask", containerPath: "/workspace/.secrets" },
    ],
  });
  const text = args.join("\n");
  assert.match(text, /--network\nnone/);
  assert.match(text, /--read-only/);
  assert.match(text, /--cap-drop\nALL/);
  assert.match(text, /--pids-limit\n256/);
  assert.match(text, /--memory\n1g/);
  assert.match(text, /--cpus\n1/);
  assert.match(text, /no-new-privileges:true/);
  assert.match(text, /--user\n1000:1000/);
  assert.match(text, /\/work\/repo:\/workspace:rw/);
  assert.match(text, /\/tmp\/empty-file:\/workspace\/\.env:ro/);
  assert.match(text, /\/tmp\/empty-mask:\/workspace\/\.secrets:ro/);
  assert.match(
    text,
    /-v\n\/workspace\/node_modules\n-v\n\/workspace\/apps\/cli\/node_modules/,
  );
  assert.equal(text.includes("docker.sock"), false);
  assert.equal(text.includes("LITELLM"), false);
  assert.equal(text.includes("DATABASE_URL"), false);
  const env = args.filter(
    (arg) =>
      arg.startsWith("HOME=") ||
      arg.startsWith("LANG=") ||
      arg.startsWith("PATH="),
  );
  assert.deepEqual(env, [
    "HOME=/tmp",
    "LANG=C.UTF-8",
    "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  ]);
  assert.deepEqual(args.slice(-3), [
    "assistant-sandbox:local",
    "sleep",
    "infinity",
  ]);
});

test("docker exec ограничивает команду timeout и не ходит через оболочку хоста", () => {
  const args = sandboxExecArgs(
    "assistant-sb-test",
    1000,
    1000,
    "echo привет",
    30,
  );
  assert.deepEqual(args.slice(0, 2), ["exec", "-u"]);
  assert.ok(args.includes("timeout"));
  assert.equal(args.at(-1), "echo привет");
  assert.equal(args.includes("-lc"), true);
});

test("имя контейнера стабильно и без двоеточий из sessionId", () => {
  const name = sandboxContainerName("owner:main");
  assert.equal(name, sandboxContainerName("owner:main"));
  assert.match(name, /^assistant-sb-[a-zA-Z0-9_.-]+$/);
  assert.equal(name.includes(":"), false);
});

test("маски скрывают вложенные секреты, сохраняя пример окружения и отдельные тома", async () => {
  const root = await mkdtemp(join(tmpdir(), "assistant-mask-"));
  const maskDirectory = await mkdtemp(join(tmpdir(), "assistant-empty-"));
  try {
    await writeFile(join(root, ".env"), "fixture");
    await writeFile(join(root, ".env.example"), "TOKEN=");
    await mkdir(join(root, "packages", "demo", ".secrets"), {
      recursive: true,
    });
    await mkdir(join(root, "packages", "demo", "node_modules"));
    await writeFile(join(root, "packages", "demo", ".env.local"), "fixture");
    await writeFile(join(root, "packages", "demo", ".env.example"), "TOKEN=");
    await writeFile(
      join(root, "packages", "demo", "certificate.pem"),
      "fixture",
    );
    await writeFile(
      join(root, "packages", "demo", "node_modules", ".env"),
      "fixture",
    );
    const masks = await secretMasks(root, maskDirectory, [
      "packages/demo/node_modules",
    ]);
    assert.deepEqual(
      Object.fromEntries(
        masks.map((mask) => [mask.containerPath, mask.hostPath]),
      ),
      {
        "/workspace/.env": join(maskDirectory, "file"),
        "/workspace/packages/demo/.env.local": join(maskDirectory, "file"),
        "/workspace/packages/demo/.secrets": join(maskDirectory, "directory"),
        "/workspace/packages/demo/certificate.pem": join(maskDirectory, "file"),
      },
    );
  } finally {
    await Promise.all(
      [root, maskDirectory].map((path) =>
        rm(path, { recursive: true, force: true }),
      ),
    );
  }
});
