import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export function trustedOpReadInvocation(agentDir: string, reference: string): { command: string; args: string[] } {
  if (!reference.startsWith("op://") || /[\r\n]/u.test(reference)) {
    throw new Error("Zikra token must use a valid 1Password reference");
  }
  return {
    command: "/bin/sh",
    args: [path.join(agentDir, "runtime", "op-read.sh"), reference],
  };
}

export interface SessionTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
}

export type ProjectNameSource = "override" | "git-remote" | "git-root" | "directory" | "fallback";

export interface ProjectNameResolution {
  project: string;
  source: ProjectNameSource;
}

export interface ResolveProjectNameOptions {
  overrideProject?: string;
  remote?: string;
  gitRoot?: string;
  cwd?: string;
  fallback?: string;
}

export function normalizeProjectName(value: string, fallback = "main"): string {
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/\.git$/i, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return normalized || fallback;
}

export function canonicalRemoteIdentity(remote: string): string {
  const trimmed = remote.trim().replace(/[\\/]$/, "");
  if (!trimmed) return "";
  const scpMatch = trimmed.match(/^[^@/]+@([^:]+):(.+)$/);
  const urlText = scpMatch ? `ssh://${scpMatch[1]}/${scpMatch[2]}` : trimmed;
  try {
    const parsed = new URL(urlText);
    const repositoryPath = parsed.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
    return [parsed.hostname, repositoryPath].filter(Boolean).join("/");
  } catch {
    return "";
  }
}

function stableNamespace(
  identity: string,
  readableIdentity: string,
  fallback: string,
  caseFoldIdentity = true,
): string {
  const digestInput = caseFoldIdentity ? identity.toLowerCase() : identity;
  const digest = createHash("sha256").update(digestInput).digest("hex").slice(0, 10);
  const readable = normalizeProjectName(readableIdentity, normalizeProjectName(fallback));
  const prefix = readable.slice(0, 69).replace(/-+$/g, "") || normalizeProjectName(fallback);
  return `${prefix}-${digest}`;
}

function canonicalConfiguredProjectName(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error("Zikra project must be a canonical lowercase project namespace");
  }
  const normalized = normalizeProjectName(value, "");
  if (!normalized || normalized !== value || value.length > 80) {
    throw new Error("Zikra project must be a canonical lowercase project namespace");
  }
  return value;
}

export function projectOverrideFromSettings(settings: unknown, projectTrusted: boolean): string | undefined {
  if (!projectTrusted || settings === undefined || settings === null) return undefined;
  if (typeof settings !== "object" || Array.isArray(settings)) {
    throw new Error("Project settings must be a JSON object");
  }
  const zikra = (settings as Record<string, unknown>).zikra;
  if (zikra === undefined) return undefined;
  if (!zikra || typeof zikra !== "object" || Array.isArray(zikra)) {
    throw new Error("Zikra settings must be an object");
  }
  const project = (zikra as Record<string, unknown>).project;
  return project === undefined ? undefined : canonicalConfiguredProjectName(project);
}

const PROJECT_SETTINGS_MAX_BYTES = 65_536;

function isMissingPath(error: unknown): boolean {
  return !!error && typeof error === "object" && (error as NodeJS.ErrnoException).code === "ENOENT";
}

export function readTrustedProjectOverride(
  cwd: string,
  configDirName: string,
  projectTrusted: boolean,
): string | undefined {
  if (!projectTrusted) return undefined;
  if (!path.isAbsolute(cwd) || cwd.includes("\0")) {
    throw new Error("Zikra project directory must be an absolute local path");
  }

  const configDirectory = path.join(cwd, configDirName);
  let directoryStat: fs.Stats;
  try {
    directoryStat = fs.lstatSync(configDirectory);
  } catch (error) {
    if (isMissingPath(error)) return undefined;
    throw new Error("Unable to inspect trusted project settings");
  }
  if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory()) {
    throw new Error("The trusted project configuration directory must be a regular directory");
  }

  const settingsPath = path.join(configDirectory, "settings.json");
  let settingsStat: fs.Stats;
  try {
    settingsStat = fs.lstatSync(settingsPath);
  } catch (error) {
    if (isMissingPath(error)) return undefined;
    throw new Error("Unable to inspect trusted project settings");
  }
  if (settingsStat.isSymbolicLink() || !settingsStat.isFile()) {
    throw new Error("Trusted project settings must be a regular file");
  }
  if (settingsStat.size > PROJECT_SETTINGS_MAX_BYTES) {
    throw new Error("Trusted project settings are too large");
  }

  let settings: unknown;
  try {
    settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
  } catch {
    throw new Error("Invalid JSON in trusted project settings");
  }
  return projectOverrideFromSettings(settings, true);
}

export function resolveProjectName(options: ResolveProjectNameOptions): ProjectNameResolution {
  const fallback = normalizeProjectName(options.fallback ?? "main");
  if (options.overrideProject !== undefined) {
    return { project: canonicalConfiguredProjectName(options.overrideProject), source: "override" };
  }

  const remoteIdentity = canonicalRemoteIdentity(options.remote ?? "");
  if (remoteIdentity) {
    return { project: stableNamespace(remoteIdentity, remoteIdentity, fallback), source: "git-remote" };
  }

  const gitRoot = (options.gitRoot ?? "").replace(/\n$/u, "");
  if (gitRoot) {
    const absoluteRoot = path.resolve(gitRoot);
    return {
      project: stableNamespace(`local:${absoluteRoot}`, path.basename(absoluteRoot), fallback, false),
      source: "git-root",
    };
  }

  const cwd = options.cwd ?? "";
  if (cwd) {
    const absoluteDirectory = path.resolve(cwd);
    return {
      project: stableNamespace(`directory:${absoluteDirectory}`, path.basename(absoluteDirectory), fallback, false),
      source: "directory",
    };
  }

  return { project: fallback, source: "fallback" };
}

export function deriveProjectName(remote: string, gitRoot: string, fallback: string): string {
  return resolveProjectName({ remote, gitRoot, fallback }).project;
}

function usageFrom(entry: any): any | undefined {
  if (entry?.type !== "message") return undefined;
  const role = entry.message?.role;
  if (role !== "assistant" && role !== "toolResult") return undefined;
  return entry.message?.usage;
}

export function sessionUsage(entries: readonly any[]): SessionTotals {
  const totals: SessionTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 };
  for (const entry of entries) {
    const usage = usageFrom(entry);
    if (!usage) continue;
    totals.input += Number(usage.input) || 0;
    totals.output += Number(usage.output) || 0;
    totals.cacheRead += Number(usage.cacheRead) || 0;
    totals.cacheWrite += Number(usage.cacheWrite) || 0;
    totals.costUsd += Number(usage.cost?.total) || 0;
  }
  totals.costUsd = Math.round(totals.costUsd * 1e8) / 1e8;
  return totals;
}

export function buildRunLogBody(
  entries: readonly any[],
  project: string,
  runner: string,
  sessionId: string,
): Record<string, unknown> {
  const usage = sessionUsage(entries);
  return {
    project,
    runner,
    session_id: sessionId,
    status: "success",
    output_summary: "Pi session completed; details remain in the local Pi session.",
    tokens_input: usage.input,
    tokens_output: usage.output,
    tokens_cache_read: usage.cacheRead,
    tokens_cache_creation: usage.cacheWrite,
    cost_usd: usage.costUsd,
  };
}
