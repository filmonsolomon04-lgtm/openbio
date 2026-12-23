import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type DocKind = "pdf";

export type DocFileEntry = {
  path: string;
  name: string;
  ext: ".pdf";
  kind: "pdf";
  size: number;
  mtimeMs: number;
  archived: boolean;
  companionSourcePath?: string;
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
  kind: "markdown" | "text";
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

const MAX_PDF_BYTES = 50 * 1024 * 1024;
const MAX_LIST_ENTRIES = 2000;
const READ_ONLY_MESSAGE = "Document viewer is strictly read-only; edits must be executed by Agent.";

const COMPANION_EXTENSIONS = [".md", ".markdown", ".json", ".tex", ".txt"] as const;
const ARCHIVED_DIRECTORY_RE = /^(archive|archived|old|backup|backups|deprecated|superseded)$/i;

export function isArchivedDocPath(relPath: string): boolean {
  const normalized = relPath.split("\\").join("/");
  const segments = normalized.split("/").filter((segment) => segment.length > 0);
  if (segments.length === 0) return false;
  return segments.slice(0, -1).some((segment) => ARCHIVED_DIRECTORY_RE.test(segment));
}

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
    path.join(home, ".local", "share", "openbio-store", "audit"),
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
  return path.extname(fileNameOrPath).toLowerCase();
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

  const normalized = path.normalize(relPath.split("\\").join("/")).split(path.sep).join("/");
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

function resolveRel(workspaceRoot: string, relPath: string): ResolvedPath {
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

export function resolveSafeFilePath(workspaceRoot: string, relPath: string): string {
  return resolveRel(workspaceRoot, relPath).realPath;
}

type CompanionFile = {
  path: string;
  name: string;
  folder: string;
  stem: string;
  rank: number;
};

function splitPdfPath(relPath: string) {
  const normalized = relPath.split(path.sep).join("/");
  const index = normalized.lastIndexOf("/");
  const folder = index < 0 ? "" : normalized.slice(0, index);
  const name = index < 0 ? normalized : normalized.slice(index + 1);
  const dot = name.lastIndexOf(".");
  const stem = (dot > 0 ? name.slice(0, dot) : name).toLowerCase();
  return { folder, name, stem };
}

function companionExtensionRank(name: string) {
  const lower = name.toLowerCase();
  const index = COMPANION_EXTENSIONS.findIndex((ext) => lower.endsWith(ext));
  return index < 0 ? Number.MAX_SAFE_INTEGER : index;
}

// Active PDFs must never inherit an editable source from archived folders.
function companionForPdf(relPath: string, companions: readonly CompanionFile[]): string | undefined {
  const target = splitPdfPath(relPath);
  const active = !isArchivedDocPath(relPath);
  const matches = companions.filter((entry) => entry.stem === target.stem);
  if (matches.length === 0) return undefined;

  const sameFolder = matches
    .filter((entry) => entry.folder.toLowerCase() === target.folder.toLowerCase())
    .sort((a, b) => a.rank - b.rank || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (sameFolder.length > 0) return sameFolder[0]!.path;

  const ranked = [...matches].sort((a, b) => a.rank - b.rank || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (ranked.length !== 1) return undefined;
  if (active && isArchivedDocPath(ranked[0]!.path)) return undefined;
  return ranked[0]!.path;
}

export function listWorkspaceDocs(workspaceRoot: string): DocListResult {
  const root = validateWorkspaceDir(workspaceRoot);
  const pdfFiles: Array<{ path: string; size: number; mtimeMs: number }> = [];
  const companions: CompanionFile[] = [];
  let truncated = false;

  const includeFile = (fullPath: string, stat: fs.Stats): void => {
    const ext = extensionOf(fullPath);
    const relPath = path.relative(root, fullPath).split(path.sep).join("/");
    if (ext === ".pdf") {
      if (pdfFiles.length >= MAX_LIST_ENTRIES) {
        truncated = true;
        return;
      }
      pdfFiles.push({ path: relPath, size: stat.size, mtimeMs: stat.mtimeMs });
      return;
    }
    const rank = companionExtensionRank(fullPath);
    if (rank === Number.MAX_SAFE_INTEGER) return;
    const parts = splitPdfPath(relPath);
    companions.push({
      path: relPath,
      name: parts.name,
      folder: parts.folder,
      stem: parts.stem,
      rank,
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
  pdfFiles.sort((a, b) => {
    const archivedA = isArchivedDocPath(a.path);
    const archivedB = isArchivedDocPath(b.path);
    if (archivedA !== archivedB) return archivedA ? 1 : -1;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });

  const files: DocFileEntry[] = pdfFiles.map((entry) => {
    const companionSourcePath = companionForPdf(entry.path, companions);
    return {
      path: entry.path,
      name: path.posix.basename(entry.path),
      ext: ".pdf",
      kind: "pdf",
      size: entry.size,
      mtimeMs: entry.mtimeMs,
      archived: isArchivedDocPath(entry.path),
      ...(companionSourcePath ? { companionSourcePath } : {}),
    };
  });

  return { directory: root, files, truncated };
}

export function readWorkspaceRaw(workspaceRoot: string, relPath: string): DocRawResult {
  const resolved = resolveRel(workspaceRoot, relPath);
  if (resolved.ext !== ".pdf") {
    throw new DocServiceError(415, "unsupported_type", "Only PDF files can be viewed", {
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
  if (stat.size > MAX_PDF_BYTES) {
    throw new DocServiceError(413, "too_large", "File exceeds raw size limit", {
      path: resolved.relPath,
      size: stat.size,
    });
  }

  return {
    path: resolved.relPath,
    filePath: resolved.realPath,
    mimeType: "application/pdf",
    mtimeMs: stat.mtimeMs,
    size: stat.size,
  };
}

export function readWorkspaceDoc(_workspaceRoot: string, _relPath: string): DocReadResult {
  throw new DocServiceError(405, "read_only", READ_ONLY_MESSAGE);
}

export function writeWorkspaceDoc(
  _workspaceRoot: string,
  _relPath: string,
  _content: string,
  _opts?: DocWriteOptions,
): DocWriteResult {
  throw new DocServiceError(405, "read_only", READ_ONLY_MESSAGE);
}
