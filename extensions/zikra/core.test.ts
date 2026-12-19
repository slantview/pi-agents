import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  buildRunLogBody,
  canonicalRemoteIdentity,
  deriveProjectName,
  normalizeProjectName,
  projectOverrideFromSettings,
  readTrustedProjectOverride,
  resolveProjectName,
  sessionUsage,
  trustedOpReadInvocation,
} from "./core.ts";

test("native Zikra token resolution uses the trusted absolute resolver", () => {
  assert.deepEqual(
    trustedOpReadInvocation("/trusted/agent", "op://IronAndOven/DevelopmentEnvironment/MCP/ZIKRA_PI_TOKEN"),
    {
      command: "/bin/sh",
      args: ["/trusted/agent/runtime/op-read.sh", "op://IronAndOven/DevelopmentEnvironment/MCP/ZIKRA_PI_TOKEN"],
    },
  );
  assert.throws(() => trustedOpReadInvocation("/trusted/agent", "plaintext"), /1Password reference/i);
});

test("normalizeProjectName produces stable lowercase namespaces", () => {
  assert.equal(normalizeProjectName("Kingpin Security / API"), "kingpin-security-api");
  assert.equal(normalizeProjectName("---"), "main");
  assert.equal(normalizeProjectName("A__B...C"), "a-b-c");
});

test("canonicalRemoteIdentity normalizes reviewed Git remote forms", () => {
  assert.equal(canonicalRemoteIdentity("git@github.com:a3tai/akp.git"), "github.com/a3tai/akp");
  assert.equal(canonicalRemoteIdentity("https://github.com/a3tai/akp.git"), "github.com/a3tai/akp");
  assert.equal(canonicalRemoteIdentity("not a remote"), "");
});

test("deriveProjectName uses readable canonical identity plus a stable digest", () => {
  assert.equal(
    deriveProjectName("git@github.com:a3tai/kingpin.git", "/tmp/worktrees/kingpin-fix", "main"),
    "github-com-a3tai-kingpin-37110ade3d",
  );
  assert.match(
    deriveProjectName("https://github.com/GetZikra/zikra.git", "/tmp/zikra-worktree", "main"),
    /^github-com-getzikra-zikra-[a-f0-9]{10}$/,
  );
});

test("deriveProjectName keeps equivalent remotes stable and lossy boundaries distinct", () => {
  const ssh = deriveProjectName("git@github.com:a3tai/kingpin.git", "/tmp/a", "main");
  const https = deriveProjectName("https://github.com/a3tai/kingpin.git", "/tmp/b", "main");
  assert.equal(ssh, https);
  assert.notEqual(ssh, deriveProjectName("https://github.com/another/kingpin.git", "/tmp/c", "main"));
  assert.notEqual(
    deriveProjectName("https://github.com/a-b/c.git", "/tmp/d", "main"),
    deriveProjectName("https://github.com/a/b-c.git", "/tmp/e", "main"),
  );
  const prefix = "x".repeat(100);
  assert.notEqual(
    deriveProjectName(`https://github.com/org/${prefix}a.git`, "/tmp/f", "main"),
    deriveProjectName(`https://github.com/org/${prefix}b.git`, "/tmp/g", "main"),
  );
});

test("deriveProjectName isolates no-remote Git roots then uses configured default", () => {
  assert.match(deriveProjectName("", "/work/My Project", "main"), /^my-project-[a-f0-9]{10}$/);
  assert.notEqual(
    deriveProjectName("", "/work-one/Same Name", "main"),
    deriveProjectName("", "/work-two/Same Name", "main"),
  );
  assert.equal(deriveProjectName("", "", "fallback"), "fallback");
});

test("resolveProjectName isolates non-Git working directories instead of sharing main", () => {
  const workspace = resolveProjectName({ cwd: "/work/a3tai", fallback: "main" });
  const parent = resolveProjectName({ cwd: "/work", fallback: "main" });
  const sameBasenameElsewhere = resolveProjectName({ cwd: "/other/a3tai", fallback: "main" });

  assert.match(workspace.project, /^a3tai-[a-f0-9]{10}$/);
  assert.equal(workspace.source, "directory");
  assert.notEqual(workspace.project, parent.project);
  assert.notEqual(workspace.project, sameBasenameElsewhere.project);
  assert.notEqual(workspace.project, "main");
});

test("resolveProjectName preserves case-sensitive and trailing-space directory boundaries", () => {
  const lowercase = resolveProjectName({ cwd: "/work/project", fallback: "main" }).project;
  const uppercase = resolveProjectName({ cwd: "/work/Project", fallback: "main" }).project;
  const trailingSpace = resolveProjectName({ cwd: "/work/project ", fallback: "main" }).project;

  assert.notEqual(lowercase, uppercase);
  assert.notEqual(lowercase, trailingSpace);
});

test("resolveProjectName removes only Git output framing from no-remote root identities", () => {
  const ordinary = resolveProjectName({ gitRoot: "/work/project\n", fallback: "main" }).project;
  const uppercase = resolveProjectName({ gitRoot: "/work/Project\n", fallback: "main" }).project;
  const trailingSpace = resolveProjectName({ gitRoot: "/work/project \n", fallback: "main" }).project;
  const trailingTab = resolveProjectName({ gitRoot: "/work/project\t\n", fallback: "main" }).project;
  const trailingCarriageReturn = resolveProjectName({ gitRoot: "/work/project\r\n", fallback: "main" }).project;

  assert.notEqual(ordinary, uppercase);
  assert.notEqual(ordinary, trailingSpace);
  assert.notEqual(ordinary, trailingTab);
  assert.notEqual(ordinary, trailingCarriageReturn);
});

test("resolveProjectName prefers an explicit canonical project over Git and directory identities", () => {
  assert.deepEqual(
    resolveProjectName({
      overrideProject: "workspace-a3tai",
      remote: "git@github.com:a3tai/core.git",
      gitRoot: "/work/a3tai/core",
      cwd: "/work/a3tai/core",
      fallback: "main",
    }),
    { project: "workspace-a3tai", source: "override" },
  );
});

test("projectOverrideFromSettings honors only trusted canonical exact-directory configuration", () => {
  const settings = { zikra: { project: "workspace-a3tai" } };
  assert.equal(projectOverrideFromSettings(settings, true), "workspace-a3tai");
  assert.equal(projectOverrideFromSettings(settings, false), undefined);
  assert.equal(projectOverrideFromSettings({}, true), undefined);
  assert.throws(
    () => projectOverrideFromSettings({ zikra: { project: "Other Project" } }, true),
    /canonical lowercase project namespace/i,
  );
  assert.throws(
    () => projectOverrideFromSettings({ zikra: "workspace-a3tai" }, true),
    /zikra settings must be an object/i,
  );
});

test("readTrustedProjectOverride reads only the exact trusted directory settings", () => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "zikra-project-"));
  try {
    mkdirSync(path.join(cwd, ".pi"));
    writeFileSync(
      path.join(cwd, ".pi", "settings.json"),
      JSON.stringify({ zikra: { project: "workspace-a3tai" } }),
    );

    assert.equal(readTrustedProjectOverride(cwd, ".pi", true), "workspace-a3tai");
    assert.equal(readTrustedProjectOverride(cwd, ".pi", false), undefined);
    assert.equal(readTrustedProjectOverride(path.join(cwd, "missing"), ".pi", true), undefined);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("readTrustedProjectOverride accepts legal POSIX whitespace in trusted directory paths", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "zikra-project-"));
  try {
    for (const name of ["Project\r", "Project\n", "Project\t", "Project "]) {
      const cwd = path.join(root, name);
      mkdirSync(path.join(cwd, ".pi"), { recursive: true });
      writeFileSync(
        path.join(cwd, ".pi", "settings.json"),
        JSON.stringify({ zikra: { project: "workspace-example" } }),
      );
      assert.equal(readTrustedProjectOverride(cwd, ".pi", true), "workspace-example");
    }
    assert.throws(() => readTrustedProjectOverride(`${root}\0`, ".pi", true), /absolute local path/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("readTrustedProjectOverride rejects malformed, oversized, and linked settings", () => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "zikra-project-"));
  const configDir = path.join(cwd, ".pi");
  const settingsPath = path.join(configDir, "settings.json");
  try {
    mkdirSync(configDir);
    writeFileSync(settingsPath, "{");
    assert.throws(() => readTrustedProjectOverride(cwd, ".pi", true), /invalid json/i);

    writeFileSync(settingsPath, " ".repeat(65_537));
    assert.throws(() => readTrustedProjectOverride(cwd, ".pi", true), /too large/i);

    rmSync(settingsPath);
    const target = path.join(cwd, "settings-target.json");
    writeFileSync(target, JSON.stringify({ zikra: { project: "workspace-a3tai" } }));
    symlinkSync(target, settingsPath);
    assert.throws(() => readTrustedProjectOverride(cwd, ".pi", true), /regular file/i);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("sessionUsage totals assistant and nested tool usage", () => {
  const entries = [
    {
      type: "message",
      message: {
        role: "assistant",
        usage: { input: 10, output: 4, cacheRead: 3, cacheWrite: 2, cost: { total: 0.1 } },
      },
    },
    {
      type: "message",
      message: {
        role: "toolResult",
        usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0.02 } },
      },
    },
  ];

  assert.deepEqual(sessionUsage(entries), {
    input: 12,
    output: 5,
    cacheRead: 3,
    cacheWrite: 2,
    costUsd: 0.12,
  });
});

test("buildRunLogBody records metadata without session content", () => {
  const entries = [
    {
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "credential-shaped canary must not persist" }],
        usage: { input: 10, output: 4, cacheRead: 3, cacheWrite: 2, cost: { total: 0.1 } },
      },
    },
  ];

  const body = buildRunLogBody(entries, "github-com-a3tai-kingpin-deadbeef00", "pi@host", "session-id");
  assert.equal(body.output_summary, "Pi session completed; details remain in the local Pi session.");
  assert.equal(body.tokens_input, 10);
  assert.equal(body.tokens_output, 4);
  assert.equal(JSON.stringify(body).includes("credential-shaped canary"), false);
});
