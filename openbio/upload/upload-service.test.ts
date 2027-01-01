import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MAX_UPLOAD_FILE_BYTES,
  MAX_UPLOAD_FILES,
  saveWorkspaceUploads,
  UploadServiceError,
} from "./upload-service";

const cleanupDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function expectUploadError(fn: () => unknown, status: number, code?: string): UploadServiceError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(UploadServiceError);
    const uploadError = error as UploadServiceError;
    expect(uploadError.status).toBe(status);
    if (code) expect(uploadError.code).toBe(code);
    return uploadError;
  }
  throw new Error("Expected UploadServiceError to be thrown");
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("saveWorkspaceUploads", () => {
  test("saves files into a validated subdirectory with bytes intact", () => {
    const root = makeTempDir("openbio-upload-root-");
    const workspace = path.join(root, "study");
    fs.mkdirSync(workspace);
    const result = saveWorkspaceUploads({
      dir: workspace,
      subdir: "uploads",
      files: [{ name: "protocol.md", data: bytes("# Protocol\n") }],
      roots: [root],
    });
    expect(result.uploaded).toEqual([
      { originalName: "protocol.md", savedPath: "uploads/protocol.md", size: 11 },
    ]);
    expect(fs.readFileSync(path.join(workspace, "uploads", "protocol.md"), "utf8")).toBe("# Protocol\n");
  });

  test("never overwrites an existing filename and adds numbered variants", () => {
    const root = makeTempDir("openbio-upload-root-");
    const workspace = path.join(root, "study");
    fs.mkdirSync(workspace);
    const first = saveWorkspaceUploads({
      dir: workspace,
      files: [{ name: "data.csv", data: bytes("first\n") }],
      roots: [root],
    });
    const second = saveWorkspaceUploads({
      dir: workspace,
      files: [{ name: "data.csv", data: bytes("second\n") }],
      roots: [root],
    });
    expect(first.uploaded[0]!.savedPath).toBe("data.csv");
    expect(second.uploaded[0]!.savedPath).toBe("data (1).csv");
    expect(fs.readFileSync(path.join(workspace, "data.csv"), "utf8")).toBe("first\n");
    expect(fs.readFileSync(path.join(workspace, "data (1).csv"), "utf8")).toBe("second\n");
  });

  test("rejects traversal, outside roots, hidden paths, separators, and upload limits", () => {
    const root = makeTempDir("openbio-upload-root-");
    const workspace = path.join(root, "study");
    const outside = makeTempDir("openbio-upload-outside-");
    fs.mkdirSync(workspace);

    expectUploadError(
      () => saveWorkspaceUploads({ dir: workspace, subdir: "../escape", files: [{ name: "a.txt", data: bytes("a") }], roots: [root] }),
      400,
      "invalid_path",
    );
    expectUploadError(
      () => saveWorkspaceUploads({ dir: workspace, subdir: ".git", files: [{ name: "a.txt", data: bytes("a") }], roots: [root] }),
      403,
      "forbidden_path",
    );
    expectUploadError(
      () => saveWorkspaceUploads({ dir: outside, files: [{ name: "a.txt", data: bytes("a") }], roots: [root] }),
      403,
      "outside_workspace",
    );
    expectUploadError(
      () => saveWorkspaceUploads({ dir: workspace, files: [{ name: "../escape.txt", data: bytes("a") }], roots: [root] }),
      400,
      "invalid_filename",
    );
    expectUploadError(
      () => saveWorkspaceUploads({ dir: workspace, files: [{ name: ".env", data: bytes("a") }], roots: [root] }),
      403,
      "forbidden_path",
    );
    expectUploadError(
      () => saveWorkspaceUploads({ dir: workspace, files: [], roots: [root] }),
      400,
      "no_files",
    );
    const tooMany = Array.from({ length: MAX_UPLOAD_FILES + 1 }, (_, index) => ({
      name: `f${index}.txt`,
      data: bytes("x"),
    }));
    expectUploadError(
      () => saveWorkspaceUploads({ dir: workspace, files: tooMany, roots: [root] }),
      400,
      "too_many_files",
    );
    const tooLarge = new Uint8Array(MAX_UPLOAD_FILE_BYTES + 1);
    expectUploadError(
      () => saveWorkspaceUploads({ dir: workspace, files: [{ name: "big.bin", data: tooLarge }], roots: [root] }),
      413,
      "file_too_large",
    );
  });
});
