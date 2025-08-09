import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

type RewriteRule = {
  pattern: RegExp;
  replacement: string;
};

type Mapping = {
  repo: string;
  ref: string;
  from: string;
  to: string;
  clean: boolean;
  optional: boolean;
  rewrites: RewriteRule[];
  lineNumber: number;
};

type CommandOptions = {
  cwd?: string;
  quiet?: boolean;
};

const DEFAULT_REF = "main";
const RULE_SEPARATOR = " :: ";
const MARKDOWN_EXTENSIONS = new Set([".md", ".markdown"]);

async function main(): Promise<void> {
  const workspace = process.env.GITHUB_WORKSPACE || process.cwd();
  const mappings = parseMappings(getRequiredInput("mappings"));
  const token = getInput("token");
  const commitMessage = getInput("commit-message") || "chore: sync repo files";
  const gitUserName = getInput("git-user-name") || "github-actions[bot]";
  const gitUserEmail =
    getInput("git-user-email") || "41898282+github-actions[bot]@users.noreply.github.com";
  const dryRun = parseBoolean(getInput("dry-run"), false, "dry-run");
  const serverUrl = normalizeServerUrl(
    getInput("server-url") || process.env.GITHUB_SERVER_URL || "https://github.com",
  );

  info(`Loaded ${mappings.length} sync mapping(s).`);

  configureGitAuth(serverUrl, token);
  git(["config", "user.name", gitUserName], { cwd: workspace });
  git(["config", "user.email", gitUserEmail], { cwd: workspace });

  const grouped = groupMappings(mappings);

  for (const [key, group] of grouped) {
    const first = group[0];
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sync-docs-"));
    const repoDir = path.join(tmpDir, "source");
    const cloneUrl = `${serverUrl}/${first.repo}.git`;

    startGroup(`Sync ${key}`);

    try {
      cloneRepository(cloneUrl, first.ref, repoDir);

      for (const mapping of group) {
        syncMapping(workspace, repoDir, mapping);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      endGroup();
    }
  }

  git(["add", "-A"], { cwd: workspace });

  if (gitSucceeds(["diff", "--cached", "--quiet"], { cwd: workspace, quiet: true })) {
    info("No document changes to commit.");
    setOutput("changed", "false");
    return;
  }

  setOutput("changed", "true");
  git(["status", "--short"], { cwd: workspace });

  if (dryRun) {
    warning("dry-run=true, leaving changes staged without committing or pushing.");
    return;
  }

  git(["commit", "-m", commitMessage], { cwd: workspace });
  git(["push"], { cwd: workspace });
}

function parseMappings(input: string): Mapping[] {
  const mappings: Mapping[] = [];

  for (const [index, rawLine] of input.split(/\r?\n/).entries()) {
    const lineNumber = index + 1;
    const line = rawLine.trim();

    if (!line || line.startsWith("#")) {
      continue;
    }

    const [mappingPart, ...ruleParts] = line.split(RULE_SEPARATOR);
    const rewrites = parseRewriteRules(ruleParts, lineNumber);
    const mappingText = mappingPart.trim();

    const arrowIndex = mappingText.indexOf("=>");

    if (arrowIndex === -1) {
      throw new Error(
        `Invalid mapping on line ${lineNumber}. Expected: owner/repo[@ref]:from => to [clean|merge] [optional].`,
      );
    }

    const left = mappingText.slice(0, arrowIndex).trim();
    const right = mappingText.slice(arrowIndex + 2).trim();
    const colonIndex = left.indexOf(":");

    if (colonIndex === -1) {
      throw new Error(`Invalid mapping on line ${lineNumber}. Missing ':' before source path.`);
    }

    const repoAndRef = left.slice(0, colonIndex).trim();
    const from = left.slice(colonIndex + 1).trim();
    const [to, ...flags] = right.split(/\s+/).filter(Boolean);

    if (!repoAndRef || !from || !to) {
      throw new Error(`Invalid mapping on line ${lineNumber}. Repo, source path, and target path are required.`);
    }

    const { repo, ref } = parseRepoAndRef(repoAndRef, lineNumber);
    const options = parseFlags(flags, lineNumber);

    validateRepo(repo, lineNumber);
    validateRelativePath("source", from, lineNumber);
    validateRelativePath("target", to, lineNumber);

    mappings.push({
      repo,
      ref,
      from,
      to,
      clean: options.clean,
      optional: options.optional,
      rewrites,
      lineNumber,
    });
  }

  if (mappings.length === 0) {
    throw new Error("No sync mappings were provided.");
  }

  return mappings;
}

function parseRepoAndRef(value: string, lineNumber: number): { repo: string; ref: string } {
  const atIndex = value.indexOf("@");

  if (atIndex === -1) {
    return { repo: value, ref: DEFAULT_REF };
  }

  const repo = value.slice(0, atIndex);
  const ref = value.slice(atIndex + 1);

  if (!repo || !ref) {
    throw new Error(`Invalid repo/ref on line ${lineNumber}: ${value}`);
  }

  return { repo, ref };
}

function parseFlags(flags: string[], lineNumber: number): { clean: boolean; optional: boolean } {
  let clean = true;
  let optional = false;

  for (const flag of flags) {
    if (flag === "clean") {
      clean = true;
      continue;
    }

    if (flag === "merge") {
      clean = false;
      continue;
    }

    if (flag === "optional") {
      optional = true;
      continue;
    }

    if (flag.startsWith("clean=")) {
      clean = parseBoolean(flag.slice("clean=".length), clean, `line ${lineNumber} clean`);
      continue;
    }

    if (flag.startsWith("optional=")) {
      optional = parseBoolean(flag.slice("optional=".length), optional, `line ${lineNumber} optional`);
      continue;
    }

    throw new Error(`Unknown flag on line ${lineNumber}: ${flag}`);
  }

  return { clean, optional };
}

function parseRewriteRules(parts: string[], lineNumber: number): RewriteRule[] {
  const rules: RewriteRule[] = [];

  for (const rawPart of parts) {
    const part = rawPart.trim();

    if (!part) {
      continue;
    }

    const arrowIndex = part.indexOf("=>");

    if (arrowIndex === -1) {
      throw new Error(
        `Invalid rewrite rule on line ${lineNumber}. Expected: pattern => replacement.`,
      );
    }

    const pattern = part.slice(0, arrowIndex).trim();
    const replacement = part.slice(arrowIndex + 2).trim();

    if (!pattern) {
      throw new Error(`Invalid rewrite rule on line ${lineNumber}. Pattern cannot be empty.`);
    }

    let regex: RegExp;

    try {
      regex = new RegExp(pattern, "g");
    } catch {
      throw new Error(`Invalid rewrite pattern on line ${lineNumber}: ${pattern}`);
    }

    rules.push({ pattern: regex, replacement });
  }

  return rules;
}

function groupMappings(mappings: Mapping[]): Map<string, Mapping[]> {
  const grouped = new Map<string, Mapping[]>();

  for (const mapping of mappings) {
    const key = `${mapping.repo}@${mapping.ref}`;
    const existing = grouped.get(key) || [];
    existing.push(mapping);
    grouped.set(key, existing);
  }

  return grouped;
}

function cloneRepository(cloneUrl: string, ref: string, repoDir: string): void {
  if (gitSucceeds(["clone", "--depth", "1", "--branch", ref, cloneUrl, repoDir])) {
    return;
  }

  warning(`Shallow clone failed for ${cloneUrl}@${ref}; retrying with a full checkout.`);
  fs.rmSync(repoDir, { recursive: true, force: true });
  git(["clone", cloneUrl, repoDir]);
  git(["checkout", ref], { cwd: repoDir });
}

function syncMapping(workspace: string, repoDir: string, mapping: Mapping): void {
  const source = resolveInside(repoDir, mapping.from);
  const destination = resolveInside(workspace, mapping.to);

  if (!fs.existsSync(source)) {
    if (mapping.optional) {
      warning(`Skip missing optional path ${mapping.repo}:${mapping.from}`);
      return;
    }

    throw new Error(`Source path not found on line ${mapping.lineNumber}: ${mapping.repo}:${mapping.from}`);
  }

  if (mapping.clean) {
    if (destination === path.resolve(workspace)) {
      throw new Error("Refusing to clean the repository root. Use merge or a subdirectory target.");
    }

    fs.rmSync(destination, { recursive: true, force: true });
  }

  const stat = fs.statSync(source);

  if (stat.isDirectory()) {
    copyDirectoryContents(source, destination, mapping.rewrites);
  } else {
    copyFileLike(source, destination, mapping.to, mapping.rewrites);
  }

  const rewriteNote = mapping.rewrites.length
    ? ` (applied ${mapping.rewrites.length} rewrite rule(s) to markdown)`
    : "";
  info(`Synced ${mapping.repo}@${mapping.ref}:${mapping.from} -> ${mapping.to}${rewriteNote}`);
}

function copyDirectoryContents(source: string, destination: string, rewrites: RewriteRule[]): void {
  fs.mkdirSync(destination, { recursive: true });

  for (const entry of fs.readdirSync(source)) {
    if (entry === ".git") {
      continue;
    }

    copyPath(path.join(source, entry), path.join(destination, entry), rewrites);
  }
}

function copyFileLike(
  source: string,
  destination: string,
  targetPath: string,
  rewrites: RewriteRule[],
): void {
  const finalDestination =
    targetPath === "." || targetPath.endsWith("/") ? path.join(destination, path.basename(source)) : destination;

  copyFile(source, finalDestination, rewrites);
}

function copyPath(source: string, destination: string, rewrites: RewriteRule[]): void {
  const stat = fs.lstatSync(source);

  if (stat.isSymbolicLink()) {
    copyVerbatim(source, destination);
    return;
  }

  if (stat.isDirectory()) {
    fs.mkdirSync(destination, { recursive: true });

    for (const entry of fs.readdirSync(source)) {
      copyPath(path.join(source, entry), path.join(destination, entry), rewrites);
    }

    return;
  }

  copyFile(source, destination, rewrites);
}

function copyFile(source: string, destination: string, rewrites: RewriteRule[]): void {
  if (rewrites.length === 0 || !isMarkdownFile(source)) {
    copyVerbatim(source, destination);
    return;
  }

  const original = fs.readFileSync(source, "utf8");
  const transformed = applyRewrites(original, rewrites);

  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.writeFileSync(destination, transformed);
}

function copyVerbatim(source: string, destination: string): void {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.cpSync(source, destination, {
    recursive: true,
    force: true,
    dereference: false,
    verbatimSymlinks: true,
  });
}

function applyRewrites(content: string, rewrites: RewriteRule[]): string {
  return rewrites.reduce((text, rule) => {
    rule.pattern.lastIndex = 0;
    return text.replace(rule.pattern, rule.replacement);
  }, content);
}

function isMarkdownFile(filePath: string): boolean {
  return MARKDOWN_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

function validateRepo(repo: string, lineNumber: number): void {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new Error(`Invalid repo on line ${lineNumber}: ${repo}. Expected owner/name.`);
  }
}

function validateRelativePath(label: string, value: string, lineNumber: number): void {
  if (!value || value === "/" || path.posix.isAbsolute(value) || value.includes("\\")) {
    throw new Error(`Invalid ${label} path on line ${lineNumber}: ${value}`);
  }

  if (value.split("/").includes("..")) {
    throw new Error(`Invalid ${label} path on line ${lineNumber}: paths cannot contain '..'.`);
  }
}

function resolveInside(base: string, relativePath: string): string {
  const basePath = path.resolve(base);
  const resolved = path.resolve(basePath, relativePath);

  if (resolved !== basePath && !resolved.startsWith(`${basePath}${path.sep}`)) {
    throw new Error(`Resolved path escapes base directory: ${relativePath}`);
  }

  return resolved;
}

function configureGitAuth(serverUrl: string, token: string): void {
  if (!token) {
    return;
  }

  const authUrl = withToken(serverUrl, token);
  git(["config", "--global", `url.${authUrl}/.insteadOf`, `${serverUrl}/`], { quiet: true });
}

function withToken(serverUrl: string, token: string): string {
  const url = new URL(serverUrl);
  url.username = "x-access-token";
  url.password = token;
  return url.toString().replace(/\/$/, "");
}

function normalizeServerUrl(value: string): string {
  return value.replace(/\/+$/, "");
}

function getInput(name: string): string {
  const key = `INPUT_${name.replace(/ /g, "_").replace(/-/g, "_").toUpperCase()}`;
  return (process.env[key] || "").trim();
}

function getRequiredInput(name: string): string {
  const value = getInput(name);

  if (!value) {
    throw new Error(`Missing required input: ${name}`);
  }

  return value;
}

function parseBoolean(value: string, fallback: boolean, label: string): boolean {
  const normalized = value.trim().toLowerCase();

  if (!normalized) {
    return fallback;
  }

  if (["true", "1", "yes", "y"].includes(normalized)) {
    return true;
  }

  if (["false", "0", "no", "n"].includes(normalized)) {
    return false;
  }

  throw new Error(`Invalid boolean value for ${label}: ${value}`);
}

function git(args: string[], options: CommandOptions = {}): string {
  return execFileSync("git", args, {
    cwd: options.cwd,
    encoding: "utf8",
    stdio: options.quiet ? "pipe" : "inherit",
  });
}

function gitSucceeds(args: string[], options: CommandOptions = {}): boolean {
  try {
    git(args, options);
    return true;
  } catch {
    return false;
  }
}

function info(message: string): void {
  process.stdout.write(`${message}\n`);
}

function warning(message: string): void {
  command("warning", message);
}

function error(message: string): void {
  command("error", message);
}

function startGroup(name: string): void {
  process.stdout.write(`::group::${escapeCommand(name)}\n`);
}

function endGroup(): void {
  process.stdout.write("::endgroup::\n");
}

function setOutput(name: string, value: string): void {
  const outputFile = process.env.GITHUB_OUTPUT;

  if (outputFile) {
    fs.appendFileSync(outputFile, `${name}=${value}\n`);
  }
}

function command(name: string, message: string): void {
  process.stdout.write(`::${name}::${escapeCommand(message)}\n`);
}

function escapeCommand(value: string): string {
  return value.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

main().catch((err: unknown) => {
  error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
