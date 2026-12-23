import { afterAll, afterEach, describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DocServiceError } from "../doc/doc-service";
import {
  captureAuditSnapshot,
  computeEntryHash,
  listAuditEntries,
  recordAuditEntry,
  verifyAuditEntries,
} from "./audit-service";

const cleanupDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function sha256(value: string | Uint8Array): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function expectAuditError(fn: () => unknown, status: number, code?: string): DocServiceError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(DocServiceError);
    const auditError = error as DocServiceError;
    expect(auditError.status).toBe(status);
    if (code) expect(auditError.code).toBe(code);
    return auditError;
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

describe("audit ledger", () => {
  test("appends hash-chained entries with monotonic sequences and file hashes", () => {
    const workspace = makeTempDir("openbio-audit-ws-");
    const storeDir = makeTempDir("openbio-audit-store-");
    fs.mkdirSync(path.join(workspace, "docs"));
    fs.writeFileSync(path.join(workspace, "docs", "b.md"), "new file\n");

    const first = recordAuditEntry(
      {
        directory: workspace,
        sessionId: "ses_1",
        messageId: "msg_1",
        approvedBy: "Reviewer One",
        reviewedBy: ["Nadia (QA / QC)", "Nadia (QA / QC)"],
        reasonForChange: "Update stability narrative",
        changes: [
          {
            file: "docs/a.md",
            status: "modified",
            before: "before text",
            after: "after text",
            additions: 3,
            deletions: 1,
            diff: "--- a/docs/a.md\n+++ b/docs/a.md\n@@ -1 +1 @@\n-before text\n+after text",
          },
        ],
      },
      { storeDir },
    );
    expect(first.recorded).toBe(true);
    expect(first.duplicate).toBe(false);
    expect(first.integrity.valid).toBe(true);
    expect(first.integrity.checkedCount).toBe(1);
    expect(first.entry?.sequence).toBe(1);
    expect(first.entry?.prevEntryHash).toBe("GENESIS");
    expect(first.entry?.reviewedBy).toEqual(["Nadia (QA / QC)"]);
    expect(first.entry?.changes[0]?.beforeSha256).toBe(sha256("before text"));
    expect(first.entry?.changes[0]?.afterSha256).toBe(sha256("after text"));
    expect(first.entry?.entryHash).toBe(computeEntryHash(first.entry!));

    const second = recordAuditEntry(
      {
        directory: workspace,
        sessionId: "ses_1",
        messageId: "msg_2",
        reasonForChange: "Create a new source file",
        changes: [{ file: "docs/b.md", status: "created", additions: 1, deletions: 0, diff: "+new file" }],
      },
      { storeDir },
    );
    expect(second.recorded).toBe(true);
    expect(second.entry?.sequence).toBe(2);
    expect(second.entry?.prevEntryHash).toBe(first.entry?.entryHash);
    expect(second.entry?.approvedBy).toBe("Project User");
    expect(second.entry?.executedBy).toBe("Agent (build)");
    expect(second.entry?.changes[0]?.beforeSha256).toBe("NONE");
    expect(second.entry?.changes[0]?.afterSha256).toBe(sha256("new file\n"));

    const listed = listAuditEntries(workspace, { storeDir });
    expect(listed.entries).toHaveLength(2);
    expect(listed.integrity).toEqual({ valid: true, checkedCount: 2 });
    expect(verifyAuditEntries(listed.entries).valid).toBe(true);
    expect(fs.readdirSync(workspace).sort()).toEqual(["docs"]);

    const ledgerFiles = fs.readdirSync(storeDir).filter((name) => name.endsWith(".jsonl"));
    expect(ledgerFiles).toHaveLength(1);
    expect(ledgerFiles[0]).toMatch(/^[a-f0-9]{16}\.jsonl$/);
  });

  test("deduplicates idempotently by sessionId and messageId", () => {
    const workspace = makeTempDir("openbio-audit-dedup-ws-");
    const storeDir = makeTempDir("openbio-audit-dedup-store-");
    fs.writeFileSync(path.join(workspace, "note.md"), "updated\n");
    fs.writeFileSync(path.join(workspace, "note.md"), "updated\n");
    const input = {
      directory: workspace,
      sessionId: "ses_dup",
      messageId: "msg_dup",
      reasonForChange: "First write",
      changes: [{ file: "note.md", status: "modified", before: "old", after: "new", diff: "diff" }],
    };
    const first = recordAuditEntry(input, { storeDir });
    const second = recordAuditEntry({ ...input, reasonForChange: "Should not append" }, { storeDir });
    expect(first.recorded).toBe(true);
    expect(second.recorded).toBe(false);
    expect(second.duplicate).toBe(true);
    expect(second.entry?.id).toBe(first.entry?.id);
    expect(second.entry?.reasonForChange).toBe("First write");
    expect(listAuditEntries(workspace, { storeDir }).entries).toHaveLength(1);
  });

  test("detects tampering, reports the broken sequence, and refuses further appends", () => {
    const workspace = makeTempDir("openbio-audit-tamper-ws-");
    const storeDir = makeTempDir("openbio-audit-tamper-store-");
    const first = recordAuditEntry(
      {
        directory: workspace,
        sessionId: "ses_t",
        messageId: "msg_t1",
        reasonForChange: "Original reason",
        changes: [{ file: "a.md", before: "a", after: "b", diff: "diff" }],
      },
      { storeDir },
    );
    recordAuditEntry(
      {
        directory: workspace,
        sessionId: "ses_t",
        messageId: "msg_t2",
        reasonForChange: "Second reason",
        changes: [{ file: "c.md", before: "c", after: "d", diff: "diff2" }],
      },
      { storeDir },
    );
    const ledgerPath = path.join(storeDir, fs.readdirSync(storeDir).find((name) => name.endsWith(".jsonl"))!);
    const original = fs.readFileSync(ledgerPath, "utf8");
    const tampered = original.replace("Original reason", "TamperX reason");
    expect(tampered).not.toBe(original);
    fs.writeFileSync(ledgerPath, tampered, "utf8");

    const listed = listAuditEntries(workspace, { storeDir });
    expect(listed.integrity.valid).toBe(false);
    expect(listed.integrity.brokenAtSequence).toBe(1);
    expect(listed.integrity.reason).toBe("entry_hash_mismatch");
    expect(verifyAuditEntries(listed.entries).valid).toBe(false);
    expect(verifyAuditEntries(listed.entries).brokenAtSequence).toBe(1);

    expectAuditError(
      () =>
        recordAuditEntry(
          {
            directory: workspace,
            sessionId: "ses_t",
            messageId: "msg_t3",
            reasonForChange: "After tamper",
            changes: [{ file: "e.md", before: "e", after: "f", diff: "diff3" }],
          },
          { storeDir },
        ),
      409,
      "chain_integrity_broken",
    );
    expect(first.integrity.valid).toBe(true);
  });

  test("captures regenerated PDFs with the exact binary SHA-256", () => {
    const workspace = makeTempDir("openbio-audit-pdf-ws-");
    const storeDir = makeTempDir("openbio-audit-pdf-store-");
    fs.mkdirSync(path.join(workspace, "drafts"));
    const pdfPath = path.join(workspace, "drafts", "briefing.pdf");
    const pdfBytes = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Audit true >>\nendobj\n%%EOF\n");
    fs.writeFileSync(pdfPath, pdfBytes);
    const oldPdfPath = path.join(workspace, "drafts", "old.pdf");
    fs.writeFileSync(oldPdfPath, "%PDF-1.4\nold\n");
    const turnStartedAtMs = Date.now();
    fs.utimesSync(pdfPath, new Date(turnStartedAtMs), new Date(turnStartedAtMs));
    fs.utimesSync(oldPdfPath, new Date(turnStartedAtMs - 30_000), new Date(turnStartedAtMs - 30_000));

    const result = recordAuditEntry(
      {
        directory: workspace,
        sessionId: "ses_pdf",
        messageId: "msg_pdf",
        reasonForChange: "Regenerate briefing PDF",
        changes: [],
        turnStartedAtMs,
      },
      { storeDir },
    );
    expect(result.recorded).toBe(true);
    expect(result.entry?.changes).toHaveLength(1);
    expect(result.entry?.changes[0]).toMatchObject({
      path: "drafts/briefing.pdf",
      status: "regenerated",
      beforeSha256: "UNKNOWN",
      afterSha256: sha256(new Uint8Array(pdfBytes)),
      additions: 0,
      deletions: 0,
      sizeBytes: pdfBytes.byteLength,
    });
  });

  test("deduplicates multiple assistant messages from the same turn by turnId", () => {
    const workspace = makeTempDir("openbio-audit-turn-ws-");
    const storeDir = makeTempDir("openbio-audit-turn-store-");
    fs.writeFileSync(path.join(workspace, "note.md"), "updated\n");
    const first = recordAuditEntry(
      {
        directory: workspace,
        sessionId: "ses_turn",
        messageId: "msg_turn_step_1",
        turnId: "msg_turn_user",
        reasonForChange: "Single turn edit",
        changes: [{ file: "note.md", before: "old", after: "new", diff: "-old\n+new" }],
      },
      { storeDir },
    );
    const second = recordAuditEntry(
      {
        directory: workspace,
        sessionId: "ses_turn",
        messageId: "msg_turn_step_2",
        turnId: "msg_turn_user",
        reasonForChange: "Repeated status tick",
        changes: [{ file: "note.md", before: "old", after: "new", diff: "-old\n+new" }],
      },
      { storeDir },
    );
    expect(first.recorded).toBe(true);
    expect(first.entry?.turnId).toBe("msg_turn_user");
    expect(second.recorded).toBe(false);
    expect(second.duplicate).toBe(true);
    expect(second.entry?.id).toBe(first.entry?.id);
    expect(listAuditEntries(workspace, { storeDir }).entries).toHaveLength(1);
  });

  test("captures pre/post snapshots for modified markdown source plus regenerated PDF", () => {
    const workspace = makeTempDir("openbio-audit-snap-ws-");
    const storeDir = makeTempDir("openbio-audit-snap-store-");
    fs.mkdirSync(path.join(workspace, "drafts"));
    const sourcePath = path.join(workspace, "drafts", "pind_meeting_request.md");
    const pdfPath = path.join(workspace, "drafts", "pind_meeting_request.pdf");
    const oldSource = "# SARCOMED AB\n\nDraft request\n";
    const newSource = "# Sarcomed AB\n\nDraft request\n";
    const oldPdf = Buffer.from("%PDF-1.4\nold pdf\n");
    const newPdf = Buffer.from("%PDF-1.4\nnew pdf\n");
    fs.writeFileSync(sourcePath, oldSource);
    fs.writeFileSync(pdfPath, oldPdf);

    const snapshot = captureAuditSnapshot(
      { directory: workspace, sessionId: "ses_snap", turnId: "msg_user_snap" },
      { storeDir },
    );
    expect(snapshot.files).toBeGreaterThanOrEqual(2);

    fs.writeFileSync(sourcePath, newSource);
    fs.writeFileSync(pdfPath, newPdf);
    const result = recordAuditEntry(
      {
        directory: workspace,
        sessionId: "ses_snap",
        messageId: "msg_assistant_snap",
        turnId: "msg_user_snap",
        reasonForChange: "Update title and rebuild PDF",
        changes: [],
        reviewedBy: ["Elena (Project Director)", "Nadia (QA / QC)"],
      },
      { storeDir },
    );
    expect(result.recorded).toBe(true);
    expect(result.entry?.reviewedBy).toEqual(["Elena (Project Director)", "Nadia (QA / QC)"]);
    const changes = result.entry?.changes ?? [];
    expect(changes.map((change) => change.path)).toEqual([
      "drafts/pind_meeting_request.md",
      "drafts/pind_meeting_request.pdf",
    ]);
    const source = changes.find((change) => change.path.endsWith(".md"))!;
    expect(source.status).toBe("modified");
    expect(source.beforeSha256).toBe(sha256(oldSource));
    expect(source.afterSha256).toBe(sha256(newSource));
    expect(source.additions).toBe(1);
    expect(source.deletions).toBe(1);
    expect(source.diff).toContain("-# SARCOMED AB");
    expect(source.diff).toContain("+# Sarcomed AB");
    const pdf = changes.find((change) => change.path.endsWith(".pdf"))!;
    expect(pdf.status).toBe("regenerated");
    expect(pdf.beforeSha256).toBe(sha256(new Uint8Array(oldPdf)));
    expect(pdf.afterSha256).toBe(sha256(new Uint8Array(newPdf)));
    expect(pdf.afterSha256).not.toBe("UNKNOWN");
  });

  test("skips empty changes, caps diff previews, and rejects unsafe changes", () => {
    const workspace = makeTempDir("openbio-audit-skip-ws-");
    const storeDir = makeTempDir("openbio-audit-skip-store-");
    const skipped = recordAuditEntry(
      {
        directory: workspace,
        sessionId: "ses_s",
        messageId: "msg_s0",
        reasonForChange: "Nothing changed",
        changes: [],
      },
      { storeDir },
    );
    expect(skipped.recorded).toBe(false);
    expect(skipped.skipped).toBe(true);
    expect(skipped.reason).toBe("no_file_changes");
    expect(fs.existsSync(storeDir) ? fs.readdirSync(storeDir) : []).toEqual([]);

    const longDiff = `diff --git a/long.md b/long.md\n${"x".repeat(7000)}`;
    const capped = recordAuditEntry(
      {
        directory: workspace,
        sessionId: "ses_s",
        messageId: "msg_s1",
        reasonForChange: "Long diff",
        changes: [{ file: "long.md", before: "a", after: "b", diff: longDiff }],
      },
      { storeDir },
    );
    expect(capped.entry?.changes[0]?.diff?.length).toBeLessThanOrEqual(6000);
    expect(capped.entry?.changes[0]?.diff).toContain("[diff truncated]");

    expectAuditError(
      () =>
        recordAuditEntry(
          {
            directory: workspace,
            sessionId: "ses_s",
            messageId: "msg_s2",
            reasonForChange: "Traversal",
            changes: [{ file: "../escape.md", before: "a", after: "b" }],
          },
          { storeDir },
        ),
      400,
      "invalid_path",
    );
  });

  test("rejects guarded project paths with 403", () => {
    const home = path.resolve(process.env.HOME || os.homedir());
    for (const guarded of [
      path.join(home, "Projects", "ctd-rlvr-foundry"),
      path.join(home, "Projects", "foundry_runs"),
      path.join(home, ".config", "opencode"),
      path.join(home, ".local", "share", "opencode"),
      path.join(home, ".local", "share", "openbio-store", "audit"),
      path.join(home, "seeds"),
      path.join(home, ".ssh"),
    ]) {
      expectAuditError(() => listAuditEntries(guarded), 403, "guarded_path");
      expectAuditError(
        () =>
          recordAuditEntry({
            directory: guarded,
            sessionId: "ses_g",
            messageId: "msg_g",
            reasonForChange: "Blocked",
            changes: [{ file: "a.md", before: "a", after: "b" }],
          }),
        403,
        "guarded_path",
      );
    }
  });
});
