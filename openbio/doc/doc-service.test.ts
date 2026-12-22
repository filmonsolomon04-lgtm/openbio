import { afterAll, afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DocServiceError,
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
  test("finds markdown, pdf, and text files while skipping ignored directories", () => {
    const workspace = makeTempDir("openbio-doc-list-");
    fs.mkdirSync(path.join(workspace, "docs"));
    fs.mkdirSync(path.join(workspace, ".git"));
    fs.mkdirSync(path.join(workspace, "node_modules"));
    fs.mkdirSync(path.join(workspace, ".venv"));
    fs.writeFileSync(path.join(workspace, "README.md"), "# Hello\n");
    fs.writeFileSync(path.join(workspace, "docs", "notes.txt"), "notes\n");
    fs.writeFileSync(path.join(workspace, "docs", "paper.pdf"), "%PDF-1.4\n");
    fs.writeFileSync(path.join(workspace, ".git", "config"), "secret");
    fs.writeFileSync(path.join(workspace, "node_modules", "dep.md"), "# dep");
    fs.writeFileSync(path.join(workspace, ".venv", "readme.md"), "# venv");
    fs.writeFileSync(path.join(workspace, "ignored.bin"), Buffer.from([0, 1, 2, 3]));

    const result = listWorkspaceDocs(workspace);
    expect(result.directory).toBe(fs.realpathSync(workspace));
    expect(result.truncated).toBe(false);
    expect(result.files.map((file) => file.path)).toEqual([
      "README.md",
      "docs/notes.txt",
      "docs/paper.pdf",
    ]);
    expect(result.files.find((file) => file.path === "README.md")?.kind).toBe("markdown");
    expect(result.files.find((file) => file.path === "docs/paper.pdf")?.kind).toBe("pdf");
    expect(result.files.find((file) => file.path === "docs/notes.txt")?.kind).toBe("text");
    expect(result.files.every((file) => typeof file.size === "number")).toBe(true);
    expect(result.files.every((file) => typeof file.mtimeMs === "number")).toBe(true);
  });
});

describe("readWorkspaceDoc", () => {
  test("reads UTF-8 markdown and rejects binary and PDF files", () => {
    const workspace = makeTempDir("openbio-doc-read-");
    fs.writeFileSync(path.join(workspace, "notes.md"), "# Title\n\nUnicode: é\n");
    fs.writeFileSync(path.join(workspace, "binary.txt"), Buffer.from([0x41, 0x00, 0x42]));
    fs.writeFileSync(path.join(workspace, "paper.pdf"), "%PDF-1.4\n");

    const read = readWorkspaceDoc(workspace, "notes.md");
    expect(read.path).toBe("notes.md");
    expect(read.kind).toBe("markdown");
    expect(read.content).toContain("Unicode: é");
    expect(read.size).toBe(Buffer.byteLength(read.content, "utf8"));

    expectDocError(() => readWorkspaceDoc(workspace, "binary.txt"), 415, "binary_file");
    expectDocError(() => readWorkspaceDoc(workspace, "paper.pdf"), 415, "unsupported_type");
  });
});

describe("writeWorkspaceDoc", () => {
  test("writes atomically with conflict detection and force override", async () => {
    const workspace = makeTempDir("openbio-doc-write-");
    const target = path.join(workspace, "draft.md");

    const created = writeWorkspaceDoc(workspace, "draft.md", "# Draft v1\n");
    expect(created.path).toBe("draft.md");
    expect(created.size).toBe(Buffer.byteLength("# Draft v1\n", "utf8"));
    expect(typeof created.mtimeMs).toBe("number");
    expect(fs.readFileSync(target, "utf8")).toBe("# Draft v1\n");
    expect(fs.readdirSync(workspace).some((name) => name.startsWith(".openbio-doc-tmp-"))).toBe(
      false,
    );

    const staleError = expectDocError(
      () =>
        writeWorkspaceDoc(workspace, "draft.md", "# Draft v2\n", {
          expectedMtimeMs: created.mtimeMs - 5000,
        }),
      409,
      "conflict",
    );
    expect(typeof staleError.details?.currentMtimeMs).toBe("number");
    expect(fs.readFileSync(target, "utf8")).toBe("# Draft v1\n");

    const forced = writeWorkspaceDoc(workspace, "draft.md", "# Draft v2\n", { force: true });
    expect(forced.size).toBe(Buffer.byteLength("# Draft v2\n", "utf8"));
    expect(fs.readFileSync(target, "utf8")).toBe("# Draft v2\n");

    const fresh = writeWorkspaceDoc(workspace, "fresh.md", "Fresh\n", {
      expectedMtimeMs: 12345,
    });
    expect(fresh.path).toBe("fresh.md");
    expect(fs.readFileSync(path.join(workspace, "fresh.md"), "utf8")).toBe("Fresh\n");
  });
});

describe("readWorkspaceRaw", () => {
  test("returns PDF metadata and rejects SVG and HTML", () => {
    const workspace = makeTempDir("openbio-doc-raw-");
    const pdfPath = path.join(workspace, "paper.pdf");
    fs.writeFileSync(pdfPath, "%PDF-1.4\n%%EOF\n");
    fs.writeFileSync(path.join(workspace, "image.svg"), "<svg></svg>");
    fs.writeFileSync(path.join(workspace, "page.html"), "<html></html>");

    const raw = readWorkspaceRaw(workspace, "paper.pdf");
    expect(raw.path).toBe("paper.pdf");
    expect(raw.mimeType).toBe("application/pdf");
    expect(raw.filePath).toBe(fs.realpathSync(pdfPath));

    expectDocError(() => readWorkspaceRaw(workspace, "image.svg"), 415, "unsupported_type");
    expectDocError(() => readWorkspaceRaw(workspace, "page.html"), 415, "unsupported_type");
  });
});

describe("security boundaries", () => {
  test("rejects path traversal and symlinks escaping the workspace", () => {
    const workspace = makeTempDir("openbio-doc-sec-");
    const outside = makeTempDir("openbio-doc-outside-");
    fs.writeFileSync(path.join(outside, "outside.md"), "# outside\n");
    fs.writeFileSync(path.join(workspace, "inside.md"), "# inside\n");
    fs.writeFileSync(path.join(workspace, ".git-head.md"), "# ok\n");
    fs.mkdirSync(path.join(workspace, ".git"));
    fs.writeFileSync(path.join(workspace, ".git", "config.md"), "secret");

    fs.symlinkSync(path.join(outside, "outside.md"), path.join(workspace, "escape.md"));
    fs.symlinkSync(outside, path.join(workspace, "escape-dir"));

    expectDocError(() => readWorkspaceDoc(workspace, "../outside.md"), 400, "invalid_path");
    expectDocError(() => readWorkspaceDoc(workspace, "/etc/passwd"), 400, "invalid_path");
    expectDocError(() => readWorkspaceDoc(workspace, ".git/config.md"), 403, "forbidden_path");
    expectDocError(() => readWorkspaceDoc(workspace, "escape.md"), 403, "path_escape");
    expectDocError(() => readWorkspaceDoc(workspace, "escape-dir/outside.md"), 403, "path_escape");
    expectDocError(
      () => writeWorkspaceDoc(workspace, "escape.md", "overwritten"),
      403,
      "path_escape",
    );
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
