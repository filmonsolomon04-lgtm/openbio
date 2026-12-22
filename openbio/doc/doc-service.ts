import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type DocKind = "markdown" | "pdf" | "text" | "image";

export type DocFileEntry = {
  path: string;
  name: string;
  ext: string;
  kind: DocKind;
  size: number;
  mtimeMs: number;
};

export type DocListResult = {
  directory: string;
  files: DocFileEntry[];
  truncated: boolean;
};

export type DocReadResult = {
  path: string;
  content: string;
  mtimeMs: number;
  size: number;
  kind: DocKind;
};

export type DocRawResult = {
  path: string;
  filePath: string;
  mimeType: string;
  mtimeMs: number;
  size: number;
};

export type DocWriteResult = {
  path: string;
  mtimeMs: number;
  size: number;
};

export type DocWriteOptions = {
  expectedMtimeMs?: number;
  force?: boolean;
};

export class DocServiceError extends Error {
  status: number;
  code: string;
  details?: Record<string, unknown>;

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "DocServiceError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const MAX_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_PDF_BYTES = 50 * 1024 * 1024;
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_LIST_ENTRIES = 2000;

const MARKDOWN_EXTENSIONS = new Set([".md", ".mdx", ".markdown"]);
const PDF_EXTENSIONS = new Set([".pdf"]);
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const TEXT_EXTENSIONS = new Set([
  ".txt",
  ".tex",
  ".csv",
  ".tsv",
  ".json",
  ".jsonc",
  ".yaml",
  ".yml",
  ".xml",
  ".html",
  ".css",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".py",
  ".sh",
  ".toml",
  ".ini",
  ".env.example",
  ".bib",
  ".rst",
  ".log",
]);

const SKIP_DIRECTORIES = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".venv",
  ".cache",
  "__pycache__",
  ".next",
  ".turbo",
  "coverage",
  ".playwright-report",
  "test-results",
]);

const RAW_MIME_TYPES: Record<string, { mimeType: string; maxBytes: number }> = {
  ".pdf": { mimeType: "application/pdf", maxBytes: MAX_PDF_BYTES },
  ".png": { mimeType: "image/png", maxBytes: MAX_IMAGE_BYTES },
  ".jpg": { mimeType: "image/jpeg", maxBytes: MAX_IMAGE_BYTES },
  ".jpeg": { mimeType: "image/jpeg", maxBytes: MAX_IMAGE_BYTES },
  ".webp": { mimeType: "image/webp", maxBytes: MAX_IMAGE_BYTES },
};

function homeDir(): string {
  return path.resolve(process.env.HOME || os.homedir());
}

function guardedPaths(): string[] {
  const home = homeDir();
  return [
    path.join(home, "Projects", "opendossier"),
    path.join(home, "Projects", "ctd-rlvr-foundry"),
    path.join(home, "Projects", "foundry_runs"),
    path.join(home, ".config", "opencode"),
    path.join(home, ".local", "share", "opencode"),
    path.join(home, "seeds"),
    path.join(home, ".ssh"),
  ];
}

function isInsideOrEqual(candidate: string, base: string): boolean {
  return candidate === base || candidate.startsWith(base + path.sep);
}

function assertNotGuarded(normalized: string, original: string): void {
  const home = homeDir();
  if (normalized === path.parse(normalized).root || normalized === home) {
    throw new DocServiceError(403, "invalid_workspace", "Workspace directory is not allowed", {
      directory: original,
    });
  }
  for (const guarded of guardedPaths()) {
    if (isInsideOrEqual(normalized, guarded)) {
      throw new DocServiceError(403, "guarded_path", "Workspace directory is guarded", {
        directory: original,
      });
    }
  }
}

export function validateWorkspaceDir(dir: string): string {
  if (typeof dir !== "string" || dir.length === 0) {
    throw new DocServiceError(400, "invalid_workspace", "Workspace directory is required");
  }
  if (dir.includes("\0")) {
    throw new DocServiceError(400, "invalid_workspace", "Workspace directory contains NUL byte");
  }
  if (!path.isAbsolute(dir)) {
    throw new DocServiceError(400, "invalid_workspace", "Workspace directory must be absolute");
  }

  const normalized = path.resolve(dir);
  assertNotGuarded(normalized, dir);

  let real: string;
  try {
    real = fs.realpathSync(normalized);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new DocServiceError(404, "not_found", "Workspace directory does not exist", {
        directory: dir,
      });
    }
    throw new DocServiceError(403, "invalid_workspace", "Workspace directory is not accessible", {
      directory: dir,
    });
  }

  assertNotGuarded(real, dir);

  let stat: fs.Stats;
  try {
    stat = fs.statSync(real);
  } catch {
    throw new DocServiceError(404, "not_found", "Workspace directory does not exist", {
      directory: dir,
    });
  }
  if (!stat.isDirectory()) {
    throw new DocServiceError(400, "invalid_workspace", "Workspace path is not a directory", {
      directory: dir,
    });
  }
  return real;
}

function extensionOf(fileNameOrPath: string): string {
  const base = path.basename(fileNameOrPath).toLowerCase();
  if (base.endsWith(".env.example")) return ".env.example";
  return path.extname(base).toLowerCase();
}

function kindForExt(ext: string): DocKind | null {
  if (MARKDOWN_EXTENSIONS.has(ext)) return "markdown";
  if (PDF_EXTENSIONS.has(ext)) return "pdf";
  if (IMAGE_EXTENSIONS.has(ext)) return "image";
  if (TEXT_EXTENSIONS.has(ext)) return "text";
  return null;
}

function normalizeRelPath(relPath: string): { relPath: string; ext: string } {
  if (typeof relPath !== "string" || relPath.trim().length === 0) {
    throw new DocServiceError(400, "invalid_path", "Relative path is required");
  }
  if (relPath.includes("\0")) {
    throw new DocServiceError(400, "invalid_path", "Path contains NUL byte");
  }
  if (path.isAbsolute(relPath)) {
    throw new DocServiceError(400, "invalid_path", "Absolute paths are not allowed");
  }

  const rawSegments = relPath.split(/[\\/]+/);
  for (const segment of rawSegments) {
    if (segment === "..") {
      throw new DocServiceError(400, "invalid_path", "Path traversal is not allowed");
    }
    if (segment.toLowerCase() === ".git") {
      throw new DocServiceError(403, "forbidden_path", "Access to .git is not allowed");
    }
  }

  const normalized = path
    .normalize(relPath.split("\\").join("/"))
    .split(path.sep)
    .join("/");
  if (
    normalized.length === 0 ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.startsWith("/")
  ) {
    throw new DocServiceError(400, "invalid_path", "Invalid relative path");
  }

  return { relPath: normalized, ext: extensionOf(normalized) };
}

type ResolvedPath = {
  relPath: string;
  ext: string;
  targetPath: string;
  realPath: string;
};

function resolveRel(
  workspaceRoot: string,
  relPath: string,
  opts?: { allowMissing?: boolean },
): ResolvedPath {
  const root = validateWorkspaceDir(workspaceRoot);
  const normalized = normalizeRelPath(relPath);
  const targetPath = path.resolve(root, normalized.relPath);

  if (!targetPath.startsWith(root + path.sep)) {
    throw new DocServiceError(400, "invalid_path", "Path escapes workspace");
  }

  let realPath: string;
  try {
    realPath = fs.realpathSync(targetPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" && opts?.allowMissing) {
      return resolveMissingTarget(root, normalized.relPath, normalized.ext, targetPath);
    }
    if (code === "ENOENT") {
      throw new DocServiceError(404, "not_found", "File not found", {
        path: normalized.relPath,
      });
    }
    if (code === "ENOTDIR" || code === "EINVAL") {
      throw new DocServiceError(400, "invalid_path", "Invalid file path", {
        path: normalized.relPath,
      });
    }
    throw new DocServiceError(403, "path_escape", "Path cannot be resolved safely", {
      path: normalized.relPath,
    });
  }

  if (!realPath.startsWith(root + path.sep)) {
    throw new DocServiceError(403, "path_escape", "Path escapes workspace", {
      path: normalized.relPath,
    });
  }

  return { ...normalized, targetPath, realPath };
}

function resolveMissingTarget(
  root: string,
  relPath: string,
  ext: string,
  targetPath: string,
): ResolvedPath {
  let probe = targetPath;
  while (true) {
    let entry: fs.Stats | null = null;
    try {
      entry = fs.lstatSync(probe);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        throw new DocServiceError(400, "invalid_path", "Invalid file path", { path: relPath });
      }
    }
    let real: string;
    try {
      real = fs.realpathSync(probe);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        if (entry?.isSymbolicLink()) {
          throw new DocServiceError(403, "path_escape", "Dangling symlink is not allowed", {
            path: relPath,
          });
        }
        const parent = path.dirname(probe);
        if (parent === probe) {
          throw new DocServiceError(403, "path_escape", "Path escapes workspace", { path: relPath });
        }
        probe = parent;
        continue;
      }
      throw new DocServiceError(400, "invalid_path", "Invalid file path", { path: relPath });
    }

    if (!isInsideOrEqual(real, root)) {
      throw new DocServiceError(403, "path_escape", "Path escapes workspace", { path: relPath });
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(real);
    } catch {
      throw new DocServiceError(404, "not_found", "Parent directory not found", { path: relPath });
    }
    if (!stat.isDirectory()) {
      throw new DocServiceError(400, "invalid_path", "Parent path is not a directory", {
        path: relPath,
      });
    }
    return { relPath, ext, targetPath, realPath: targetPath };
  }
}

export function resolveSafeFilePath(
  workspaceRoot: string,
  relPath: string,
  opts?: { allowMissing?: boolean },
): string {
  const resolved = resolveRel(workspaceRoot, relPath, opts);
  return resolved.realPath;
}

export function listWorkspaceDocs(workspaceRoot: string): DocListResult {
  const root = validateWorkspaceDir(workspaceRoot);
  const files: DocFileEntry[] = [];
  let truncated = false;

  const includeFile = (fullPath: string, stat: fs.Stats): void => {
    if (files.length >= MAX_LIST_ENTRIES) {
      truncated = true;
      return;
    }
    const ext = extensionOf(fullPath);
    const kind = kindForExt(ext);
    if (!kind) return;
    files.push({
      path: path.relative(root, fullPath).split(path.sep).join("/"),
      name: path.basename(fullPath),
      ext,
      kind,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    });
  };

  const walk = (dir: string): boolean => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      if (files.length >= MAX_LIST_ENTRIES) {
        truncated = true;
        return true;
      }
      const fullPath = path.join(dir, entry.name);

      if (entry.isSymbolicLink()) {
        let real: string;
        try {
          real = fs.realpathSync(fullPath);
        } catch {
          continue;
        }
        if (!real.startsWith(root + path.sep)) continue;
        let stat: fs.Stats;
        try {
          stat = fs.statSync(real);
        } catch {
          continue;
        }
        if (stat.isDirectory()) continue;
        if (stat.isFile()) includeFile(fullPath, stat);
        continue;
      }

      if (entry.isDirectory()) {
        if (SKIP_DIRECTORIES.has(entry.name)) continue;
        if (walk(fullPath)) return true;
        continue;
      }

      if (!entry.isFile()) continue;
      let stat: fs.Stats;
      try {
        stat = fs.statSync(fullPath);
      } catch {
        continue;
      }
      includeFile(fullPath, stat);
    }
    return false;
  };

  walk(root);
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { directory: root, files, truncated };
}

export function readWorkspaceDoc(workspaceRoot: string, relPath: string): DocReadResult {
  const resolved = resolveRel(workspaceRoot, relPath);
  const kind = kindForExt(resolved.ext);
  if (kind !== "markdown" && kind !== "text") {
    throw new DocServiceError(415, "unsupported_type", "Only Markdown and text files can be read", {
      path: resolved.relPath,
    });
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved.realPath);
  } catch {
    throw new DocServiceError(404, "not_found", "File not found", { path: resolved.relPath });
  }
  if (!stat.isFile()) {
    throw new DocServiceError(400, "not_a_file", "Target is not a file", { path: resolved.relPath });
  }
  if (stat.size > MAX_TEXT_BYTES) {
    throw new DocServiceError(413, "too_large", "File exceeds 2 MB text limit", {
      path: resolved.relPath,
      size: stat.size,
    });
  }

  const buffer = fs.readFileSync(resolved.realPath);
  if (buffer.includes(0)) {
    throw new DocServiceError(415, "binary_file", "Binary files are not supported", {
      path: resolved.relPath,
    });
  }

  return {
    path: resolved.relPath,
    content: buffer.toString("utf8"),
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    kind,
  };
}

export function readWorkspaceRaw(workspaceRoot: string, relPath: string): DocRawResult {
  const resolved = resolveRel(workspaceRoot, relPath);
  const raw = RAW_MIME_TYPES[resolved.ext];
  if (!raw) {
    throw new DocServiceError(415, "unsupported_type", "Unsupported raw file type", {
      path: resolved.relPath,
    });
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved.realPath);
  } catch {
    throw new DocServiceError(404, "not_found", "File not found", { path: resolved.relPath });
  }
  if (!stat.isFile()) {
    throw new DocServiceError(400, "not_a_file", "Target is not a file", { path: resolved.relPath });
  }
  if (stat.size > raw.maxBytes) {
    throw new DocServiceError(413, "too_large", "File exceeds raw size limit", {
      path: resolved.relPath,
      size: stat.size,
    });
  }

  return {
    path: resolved.relPath,
    filePath: resolved.realPath,
    mimeType: raw.mimeType,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
  };
}

export function writeWorkspaceDoc(
  workspaceRoot: string,
  relPath: string,
  content: string,
  opts?: DocWriteOptions,
): DocWriteResult {
  if (typeof content !== "string") {
    throw new DocServiceError(400, "invalid_content", "Document content must be a string");
  }
  const byteLength = Buffer.byteLength(content, "utf8");
  if (byteLength > MAX_TEXT_BYTES) {
    throw new DocServiceError(413, "too_large", "Document exceeds 2 MB text limit", {
      size: byteLength,
    });
  }

  const resolved = resolveRel(workspaceRoot, relPath, { allowMissing: true });
  const kind = kindForExt(resolved.ext);
  if (kind !== "markdown" && kind !== "text") {
    throw new DocServiceError(415, "unsupported_type", "Only Markdown and text files can be written", {
      path: resolved.relPath,
    });
  }

  let existing: fs.Stats | null = null;
  try {
    existing = fs.statSync(resolved.targetPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      throw new DocServiceError(400, "invalid_path", "Target file is not accessible", {
        path: resolved.relPath,
      });
    }
  }
  if (existing && !existing.isFile()) {
    throw new DocServiceError(400, "not_a_file", "Target is not a file", {
      path: resolved.relPath,
    });
  }

  if (
    existing &&
    opts?.force !== true &&
    typeof opts?.expectedMtimeMs === "number" &&
    Math.abs(existing.mtimeMs - opts.expectedMtimeMs) > 1
  ) {
    throw new DocServiceError(409, "conflict", "File changed on disk since last load", {
      currentMtimeMs: existing.mtimeMs,
      expectedMtimeMs: opts.expectedMtimeMs,
    });
  }

  const parent = path.dirname(resolved.targetPath);
  try {
    fs.mkdirSync(parent, { recursive: true });
  } catch {
    throw new DocServiceError(400, "invalid_path", "Unable to prepare parent directory", {
      path: resolved.relPath,
    });
  }

  const tmpPath = path.join(parent, `.openbio-doc-tmp-${process.pid}-${randomBytes(8).toString("hex")}`);
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", flag: "wx" });
    fs.renameSync(tmpPath, resolved.targetPath);
  } catch (error) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Best effort cleanup of temp file.
    }
    if (error instanceof DocServiceError) throw error;
    throw new DocServiceError(500, "write_failed", "Unable to save document", {
      path: resolved.relPath,
    });
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved.targetPath);
  } catch {
    throw new DocServiceError(500, "write_failed", "Saved file could not be verified", {
      path: resolved.relPath,
    });
  }

  return {
    path: resolved.relPath,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
  };
}
