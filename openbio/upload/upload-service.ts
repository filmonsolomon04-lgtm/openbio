import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const MAX_UPLOAD_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_UPLOAD_FILES = 20;

export type UploadFileInput = {
  name: string;
  data: Uint8Array;
};

export type UploadedFile = {
  originalName: string;
  savedPath: string;
  size: number;
};

export type SaveUploadsInput = {
  dir: string;
  subdir?: string;
  files: readonly UploadFileInput[];
  roots?: readonly string[];
};

export class UploadServiceError extends Error {
  status: number;
  code: string;
  details?: Record<string, unknown>;

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "UploadServiceError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function homeDir(): string {
  return path.resolve(process.env.HOME || os.homedir());
}

export function uploadAllowedRoots(): string[] {
  const candidates = [
    process.env.OPENDOSSIER_WORKSPACE_ROOT,
    process.env.OPENBIO_WORKSPACE_ROOT,
    path.join(homeDir(), "Projects", "openbio-workspace"),
  ];
  const roots = new Set<string>();
  for (const raw of candidates) {
    if (!raw || !path.isAbsolute(raw)) continue;
    let real: string;
    try {
      real = fs.realpathSync(path.resolve(raw));
    } catch {
      continue;
    }
    if (real === path.parse(real).root || real === homeDir()) continue;
    roots.add(real);
  }
  return [...roots];
}

function validateUploadDir(dir: unknown, roots: readonly string[]): { root: string; realDir: string } {
  if (typeof dir !== "string" || dir.length === 0) {
    throw new UploadServiceError(400, "invalid_workspace", "Workspace directory is required");
  }
  if (dir.includes("\0")) {
    throw new UploadServiceError(400, "invalid_workspace", "Workspace directory contains NUL byte");
  }
  if (!path.isAbsolute(dir)) {
    throw new UploadServiceError(400, "invalid_workspace", "Workspace directory must be absolute");
  }
  const rawSegments = dir.split(/[\\/]+/).filter(Boolean);
  if (rawSegments.includes("..")) {
    throw new UploadServiceError(400, "invalid_path", "Path traversal is not allowed");
  }

  const normalized = path.resolve(dir);
  if (normalized === path.parse(normalized).root || normalized === homeDir()) {
    throw new UploadServiceError(403, "invalid_workspace", "Workspace directory is not allowed");
  }

  let realDir: string;
  try {
    realDir = fs.realpathSync(normalized);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new UploadServiceError(404, "not_found", "Workspace directory does not exist", {
        directory: dir,
      });
    }
    throw new UploadServiceError(403, "invalid_workspace", "Workspace directory is not accessible", {
      directory: dir,
    });
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(realDir);
  } catch {
    throw new UploadServiceError(404, "not_found", "Workspace directory does not exist", {
      directory: dir,
    });
  }
  if (!stat.isDirectory()) {
    throw new UploadServiceError(400, "invalid_workspace", "Workspace path is not a directory", {
      directory: dir,
    });
  }

  const root = roots.find(
    (candidate) => realDir === candidate || realDir.startsWith(candidate + path.sep),
  );
  if (!root) {
    throw new UploadServiceError(403, "outside_workspace", "Workspace directory is outside allowed roots", {
      directory: dir,
    });
  }

  const relative = path.relative(root, realDir);
  const relativeSegments = relative ? relative.split(path.sep).filter(Boolean) : [];
  if (relativeSegments.some((segment) => segment.startsWith("."))) {
    throw new UploadServiceError(403, "forbidden_path", "Hidden system paths are not allowed", {
      directory: dir,
    });
  }

  return { root, realDir };
}

function normalizeUploadSubdir(subdir: unknown): string {
  if (subdir === undefined || subdir === null) return "";
  if (typeof subdir !== "string") {
    throw new UploadServiceError(400, "invalid_subdir", "Upload subdirectory must be a string");
  }
  if (subdir.length === 0) return "";
  if (subdir.includes("\0")) {
    throw new UploadServiceError(400, "invalid_subdir", "Upload subdirectory contains NUL byte");
  }
  if (path.isAbsolute(subdir) || subdir.startsWith("/") || subdir.startsWith("\\")) {
    throw new UploadServiceError(400, "invalid_subdir", "Upload subdirectory must be relative");
  }

  const segments: string[] = [];
  for (const segment of subdir.replace(/\\/g, "/").split("/")) {
    if (!segment || segment === ".") {
      throw new UploadServiceError(400, "invalid_subdir", "Invalid upload subdirectory");
    }
    if (segment === "..") {
      throw new UploadServiceError(400, "invalid_path", "Path traversal is not allowed");
    }
    if (segment.startsWith(".")) {
      throw new UploadServiceError(403, "forbidden_path", "Hidden system paths are not allowed");
    }
    segments.push(segment);
  }
  return segments.join("/");
}

function ensureUploadSubdir(realDir: string, subdir: string): string {
  if (!subdir) return realDir;
  let current = realDir;
  for (const segment of subdir.split("/")) {
    const next = path.join(current, segment);
    if (!next.startsWith(current + path.sep)) {
      throw new UploadServiceError(400, "invalid_path", "Path escapes workspace");
    }
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(next);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      try {
        fs.mkdirSync(next);
      } catch (mkdirError) {
        if ((mkdirError as NodeJS.ErrnoException).code !== "EEXIST") throw mkdirError;
      }
      stat = fs.lstatSync(next);
    }
    if (stat.isSymbolicLink()) {
      throw new UploadServiceError(403, "path_escape", "Upload subdirectory escapes workspace");
    }
    if (!stat.isDirectory()) {
      throw new UploadServiceError(400, "invalid_subdir", "Upload subdirectory is not a directory");
    }
    const realNext = fs.realpathSync(next);
    if (
      realNext !== path.resolve(next) ||
      !realNext.startsWith(realDir + path.sep)
    ) {
      throw new UploadServiceError(403, "path_escape", "Upload subdirectory escapes workspace");
    }
    current = realNext;
  }
  return current;
}

function sanitizeUploadFilename(rawName: unknown): string {
  if (typeof rawName !== "string") {
    throw new UploadServiceError(400, "invalid_filename", "File name is required");
  }
  if (rawName.includes("\0")) {
    throw new UploadServiceError(400, "invalid_filename", "File name contains NUL byte");
  }
  const name = rawName.trim();
  if (!name) {
    throw new UploadServiceError(400, "invalid_filename", "File name is required");
  }
  if (name === "." || name === "..") {
    throw new UploadServiceError(400, "invalid_filename", "Invalid file name");
  }
  if (name.includes("/") || name.includes("\\")) {
    throw new UploadServiceError(400, "invalid_filename", "File name must not contain path separators");
  }
  if (/[\x00-\x1f\x7f]/.test(name)) {
    throw new UploadServiceError(400, "invalid_filename", "File name contains control characters");
  }
  if (name.startsWith(".")) {
    throw new UploadServiceError(403, "forbidden_path", "Hidden file names are not allowed");
  }
  if (Buffer.byteLength(name, "utf8") > 255) {
    throw new UploadServiceError(400, "invalid_filename", "File name is too long");
  }
  return name;
}

function writeUniqueFile(targetDir: string, filename: string, data: Uint8Array) {
  const parsed = path.parse(filename);
  for (let attempt = 0; attempt < 100000; attempt++) {
    const candidate = attempt === 0 ? filename : `${parsed.name} (${attempt})${parsed.ext}`;
    const targetPath = path.join(targetDir, candidate);
    if (!targetPath.startsWith(targetDir + path.sep)) {
      throw new UploadServiceError(400, "invalid_path", "Path escapes workspace");
    }
    try {
      fs.writeFileSync(targetPath, data, { flag: "wx" });
      return { filename: candidate, targetPath, size: data.byteLength };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
  }
  throw new UploadServiceError(409, "filename_exhausted", "Unable to allocate a unique file name");
}

export function saveWorkspaceUploads(input: SaveUploadsInput): { uploaded: UploadedFile[] } {
  const { realDir } = validateUploadDir(input.dir, input.roots ?? uploadAllowedRoots());
  const subdir = normalizeUploadSubdir(input.subdir);
  if (!Array.isArray(input.files) || input.files.length === 0) {
    throw new UploadServiceError(400, "no_files", "At least one file is required");
  }
  if (input.files.length > MAX_UPLOAD_FILES) {
    throw new UploadServiceError(400, "too_many_files", `At most ${MAX_UPLOAD_FILES} files are allowed`);
  }

  const prepared = input.files.map((file) => {
    const safeName = sanitizeUploadFilename(file.name);
    if (file.data.byteLength > MAX_UPLOAD_FILE_BYTES) {
      throw new UploadServiceError(
        413,
        "file_too_large",
        `File exceeds maximum size of ${MAX_UPLOAD_FILE_BYTES} bytes`,
        { name: file.name, size: file.data.byteLength },
      );
    }
    return { originalName: file.name, safeName, data: file.data };
  });

  const targetDir = ensureUploadSubdir(realDir, subdir);
  const writtenPaths: string[] = [];
  const uploaded: UploadedFile[] = [];
  try {
    for (const file of prepared) {
      const saved = writeUniqueFile(targetDir, file.safeName, file.data);
      writtenPaths.push(saved.targetPath);
      uploaded.push({
        originalName: file.originalName,
        savedPath: subdir ? `${subdir}/${saved.filename}` : saved.filename,
        size: saved.size,
      });
    }
    return { uploaded };
  } catch (error) {
    for (const writtenPath of writtenPaths) {
      try {
        fs.unlinkSync(writtenPath);
      } catch {
        // Best-effort rollback for files written earlier in this request.
      }
    }
    throw error;
  }
}
