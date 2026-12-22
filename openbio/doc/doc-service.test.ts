import { afterAll, afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DocServiceError,
  isArchivedDocPath,
  listWorkspaceDocs,
  readWorkspaceDoc,
  readWorkspaceRaw,
  validateWorkspaceDir,
  writeWorkspaceDoc,
} from "./doc-service";

const cleanupDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function expectDocError(fn: () => unknown, status: number, code?: string): DocServiceError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(DocServiceError);
    const docError = error as DocServiceError;
    expect(docError.status).toBe(status);
    if (code) expect(docError.code).toBe(code);
    return docError;
  }
  throw new Error("Expected DocServiceError to be thrown");
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

afterAll(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("listWorkspaceDocs", () => {
  test("lists only PDFs and detects editable companion source files", () => {
    const workspace = makeTempDir("openbio-doc-list-");
    fs.mkdirSync(path.join(workspace, "docs"));
    fs.mkdirSync(path.join(workspace, "archive"));
    fs.mkdirSync(path.join(workspace, ".git"));
    fs.mkdirSync(path.join(workspace, "node_modules"));
    fs.mkdirSync(path.join(workspace, ".venv"));
    fs.writeFileSync(path.join(workspace, "README.md"), "# Hello\n");
    fs.writeFileSync(path.join(workspace, "docs", "notes.txt"), "notes\n");
    fs.writeFileSync(path.join(workspace, "docs", "briefing.pdf"), "%PDF-1.4\n");
    fs.writeFileSync(path.join(workspace, "docs", "briefing.json"), "{}\n");
    fs.writeFileSync(path.join(workspace, "docs", "briefing.md"), "# Briefing\n");
    fs.writeFileSync(path.join(workspace, "docs", "briefing.txt"), "Briefing\n");
    fs.writeFileSync(path.join(workspace, "docs", "standalone.pdf"), "%PDF-1.4\n");
    fs.writeFileSync(path.join(workspace, "docs", "image.png"), Buffer.from([0, 1, 2, 3]));
    fs.writeFileSync(path.join(workspace, "archive", "remote_stem.md"), "# Remote source\n");
    fs.writeFileSync(path.join(workspace, "archive", "remote_stem.pdf"), "%PDF-1.4\n");
    fs.writeFileSync(path.join(workspace, "archive", "ambiguous.md"), "# A\n");
    fs.writeFileSync(path.join(workspace, "docs", "ambiguous.pdf"), "%PDF-1.4\n");
    fs.mkdirSync(path.join(workspace, "old"));
    fs.writeFileSync(path.join(workspace, "old", "legacy.pdf"), "%PDF-1.4\n");
    fs.writeFileSync(path.join(workspace, "old", "active_only.md"), "# Archived source\n");
    fs.writeFileSync(path.join(workspace, "docs", "active_only.pdf"), "%PDF-1.4\n");
    fs.mkdirSync(path.join(workspace, "folder2"));
    fs.writeFileSync(path.join(workspace, "folder2", "ambiguous.md"), "# B\n");
    fs.writeFileSync(path.join(workspace, ".git", "config"), "secret");
    fs.writeFileSync(path.join(workspace, "node_modules", "dep.pdf"), "%PDF-1.4\n");
    fs.writeFileSync(path.join(workspace, ".venv", "venv.pdf"), "%PDF-1.4\n");

    const result = listWorkspaceDocs(workspace);
    expect(result.directory).toBe(fs.realpathSync(workspace));
    expect(result.truncated).toBe(false);
    expect(result.files.map((file) => file.path)).toEqual([
      "docs/active_only.pdf",
      "docs/ambiguous.pdf",
      "docs/briefing.pdf",
      "docs/standalone.pdf",
      "archive/remote_stem.pdf",
      "old/legacy.pdf",
    ]);
    for (const file of result.files) {
      expect(file.kind).toBe("pdf");
      expect(file.ext).toBe(".pdf");
      expect(typeof file.size).toBe("number");
      expect(typeof file.mtimeMs).toBe("number");
      expect(typeof file.archived).toBe("boolean");
    }
    expect(result.files.filter((file) => file.archived).map((file) => file.path)).toEqual([
      "archive/remote_stem.pdf",
      "old/legacy.pdf",
    ]);
    expect(result.files.filter((file) => !file.archived).map((file) => file.path)).toEqual([
      "docs/active_only.pdf",
      "docs/ambiguous.pdf",
      "docs/briefing.pdf",
      "docs/standalone.pdf",
    ]);
    expect(result.files.find((file) => file.path === "docs/briefing.pdf")?.companionSourcePath).toBe(
      "docs/briefing.md",
    );
    expect(result.files.find((file) => file.path === "archive/remote_stem.pdf")?.companionSourcePath).toBe(
      "archive/remote_stem.md",
    );
    expect(result.files.find((file) => file.path === "docs/standalone.pdf")?.companionSourcePath).toBeUndefined();
    expect(result.files.find((file) => file.path === "docs/ambiguous.pdf")?.companionSourcePath).toBeUndefined();
    expect(result.files.find((file) => file.path === "docs/active_only.pdf")?.companionSourcePath).toBeUndefined();
    expect(result.files.find((file) => file.path === "old/legacy.pdf")?.companionSourcePath).toBeUndefined();
  });

  test("classifies archive folder segments case-insensitively without flagging file names", () => {
    expect(isArchivedDocPath("archive/old.pdf")).toBe(true);
    expect(isArchivedDocPath("Drafts/Archived/plan.pdf")).toBe(true);
    expect(isArchivedDocPath("old/deep/plan.pdf")).toBe(true);
    expect(isArchivedDocPath("backup/plan.pdf")).toBe(true);
    expect(isArchivedDocPath("deprecated/plan.pdf")).toBe(true);
    expect(isArchivedDocPath("superseded/plan.pdf")).toBe(true);
    expect(isArchivedDocPath("drafts/archive.pdf")).toBe(false);
    expect(isArchivedDocPath("drafts/final/plan.pdf")).toBe(false);
  });
});

describe("readOnly enforcement", () => {
  test("readWorkspaceDoc and writeWorkspaceDoc reject direct edits with 405", () => {
    const workspace = makeTempDir("openbio-doc-readonly-");
    fs.writeFileSync(path.join(workspace, "draft.md"), "# Draft\n");
    const read = expectDocError(() => readWorkspaceDoc(workspace, "draft.md"), 405, "read_only");
    expect(read.message).toBe("Document viewer is strictly read-only; edits must be executed by Agent.");
    const write = expectDocError(() => writeWorkspaceDoc(workspace, "draft.md", "changed"), 405, "read_only");
    expect(write.message).toBe("Document viewer is strictly read-only; edits must be executed by Agent.");
    expect(fs.readFileSync(path.join(workspace, "draft.md"), "utf8")).toBe("# Draft\n");
  });
});

describe("readWorkspaceRaw", () => {
  test("returns PDF metadata and rejects Markdown, images, SVG, and HTML", () => {
    const workspace = makeTempDir("openbio-doc-raw-");
    const pdfPath = path.join(workspace, "paper.pdf");
    fs.writeFileSync(pdfPath, "%PDF-1.4\n%%EOF\n");
    fs.writeFileSync(path.join(workspace, "notes.md"), "# nope\n");
    fs.writeFileSync(path.join(workspace, "image.png"), Buffer.from([0x89, 0x50]));
    fs.writeFileSync(path.join(workspace, "image.svg"), "<svg></svg>");
    fs.writeFileSync(path.join(workspace, "page.html"), "<html></html>");

    const raw = readWorkspaceRaw(workspace, "paper.pdf");
    expect(raw.path).toBe("paper.pdf");
    expect(raw.mimeType).toBe("application/pdf");
    expect(raw.filePath).toBe(fs.realpathSync(pdfPath));
    expect(raw.size).toBe(fs.statSync(pdfPath).size);

    for (const rejected of ["notes.md", "image.png", "image.svg", "page.html"]) {
      expectDocError(() => readWorkspaceRaw(workspace, rejected), 415, "unsupported_type");
    }
  });
});

describe("security boundaries", () => {
  test("rejects path traversal and symlinks escaping the workspace", () => {
    const workspace = makeTempDir("openbio-doc-sec-");
    const outside = makeTempDir("openbio-doc-outside-");
    fs.writeFileSync(path.join(outside, "outside.pdf"), "%PDF-1.4\n");
    fs.writeFileSync(path.join(workspace, "inside.pdf"), "%PDF-1.4\n");
    fs.mkdirSync(path.join(workspace, ".git"));
    fs.writeFileSync(path.join(workspace, ".git", "config.pdf"), "%PDF-1.4\n");

    fs.symlinkSync(path.join(outside, "outside.pdf"), path.join(workspace, "escape.pdf"));
    fs.symlinkSync(outside, path.join(workspace, "escape-dir"));

    expectDocError(() => readWorkspaceRaw(workspace, "../outside.pdf"), 400, "invalid_path");
    expectDocError(() => readWorkspaceRaw(workspace, "/etc/passwd"), 400, "invalid_path");
    expectDocError(() => readWorkspaceRaw(workspace, ".git/config.pdf"), 403, "forbidden_path");
    expectDocError(() => readWorkspaceRaw(workspace, "escape.pdf"), 403, "path_escape");
    expectDocError(() => readWorkspaceRaw(workspace, "escape-dir/outside.pdf"), 403, "path_escape");
  });

  test("rejects guarded paths, root, and home before filesystem checks", () => {
    const home = path.resolve(process.env.HOME || os.homedir());
    for (const guarded of [
      path.join(home, "Projects", "opendossier"),
      path.join(home, "Projects", "ctd-rlvr-foundry"),
      path.join(home, "Projects", "foundry_runs"),
      path.join(home, ".config", "opencode"),
      path.join(home, ".local", "share", "opencode"),
      path.join(home, "seeds"),
      path.join(home, ".ssh"),
    ]) {
      expectDocError(() => validateWorkspaceDir(guarded), 403, "guarded_path");
      expectDocError(() => validateWorkspaceDir(path.join(guarded, "nested")), 403, "guarded_path");
      expectDocError(
        () => listWorkspaceDocs(path.join(guarded, "does-not-need-to-exist")),
        403,
        "guarded_path",
      );
    }
    expectDocError(() => validateWorkspaceDir("/"), 403, "invalid_workspace");
    expectDocError(() => validateWorkspaceDir(home), 403, "invalid_workspace");
    expectDocError(() => validateWorkspaceDir("relative/path"), 400, "invalid_workspace");
    expectDocError(() => validateWorkspaceDir(path.join(home, "missing-dir-xyz")), 404, "not_found");
  });
});
