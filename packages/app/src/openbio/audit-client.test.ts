import { describe, expect, test } from "bun:test"
import {
  auditApiUrl,
  createAuditRecordTracker,
  extractAuditReasonAndReviewers,
  formatAuditLedgerCsv,
  formatAuditReportMarkdown,
  type AuditEntry,
  type AuditIntegrity,
} from "./audit-client"
import { wrapMessageWithDocContext } from "./doc-client"

function entry(overrides: Partial<AuditEntry> = {}): AuditEntry {
  return {
    sequence: 1,
    id: "audit_1",
    timestampUtc: "2026-01-02T03:04:05.000Z",
    projectDirectory: "/workspace/project",
    sessionId: "ses_1",
    messageId: "msg_1",
    approvedBy: "Project Lead",
    executedBy: "Agent (build)",
    reviewedBy: ["Elena (Project Director)", "Nadia (QA / QC)"],
    reasonForChange: "Update section 4.2",
    changes: [
      {
        path: "docs/ctd.md",
        status: "modified",
        beforeSha256: "a".repeat(64),
        afterSha256: "b".repeat(64),
        additions: 4,
        deletions: 2,
        diff: "--- a/docs/ctd.md\n+++ b/docs/ctd.md\n@@ -1 +1 @@\n-old\n+new",
      },
    ],
    prevEntryHash: "GENESIS",
    entryHash: "c".repeat(64),
    ...overrides,
  }
}

describe("extractAuditReasonAndReviewers", () => {
  test("strips hidden document context and extracts named Virtual Team reviewers", () => {
    const wrapped = wrapMessageWithDocContext(
      "Please update section 4.2 with Elena (Project Director) and Nadia (QA / QC).",
      {
        pdfPath: "drafts/briefing.pdf",
        name: "briefing.pdf",
        companionSourcePath: "drafts/briefing.md",
        action: "agent",
      },
    )
    const result = extractAuditReasonAndReviewers(wrapped)
    expect(result.reasonForChange).toBe(
      "Please update section 4.2 with Elena (Project Director) and Nadia (QA / QC).",
    )
    expect(result.reasonForChange).not.toContain("OPENBIO_DOC_CONTEXT")
    expect(result.reviewedBy).toContain("Elena (Project Director)")
    expect(result.reviewedBy).toContain("Nadia (QA / QC)")
  })

  test("cleans Plan handoff headers and deduplicates reviewers", () => {
    const result = extractAuditReasonAndReviewers(
      "Execute the following plan from Plan mode:\n\nUpdate Module 3 with Sophie (Regulatory Affairs), Sophie (Regulatory Affairs), and Claire (Medical Writer).",
    )
    expect(result.reasonForChange.startsWith("Update Module 3")).toBe(true)
    expect(result.reasonForChange).not.toContain("Execute the following plan")
    expect(result.reviewedBy).toEqual(["Sophie (Regulatory Affairs)", "Claire (Medical Writer)"])
  })
})

describe("createAuditRecordTracker", () => {
  test("skips seeded historical messages and records each new Agent build turn once", () => {
    const tracker = createAuditRecordTracker()
    tracker.prime("ses_1", ["old-1", "old-2"])
    expect(tracker.isPrimed("ses_1")).toBe(true)
    expect(
      tracker.claim({ sessionID: "ses_1", messageID: "old-1", completed: true, agent: "build" }),
    ).toBe(false)

    expect(
      tracker.claim({
        sessionID: "ses_1",
        messageID: "new-1",
        completed: false,
        agent: "build",
      }),
    ).toBe(false)
    expect(
      tracker.claim({ sessionID: "ses_1", messageID: "new-1", completed: true, agent: "build" }),
    ).toBe(true)
    expect(
      tracker.claim({ sessionID: "ses_1", messageID: "new-1", completed: true, agent: "build" }),
    ).toBe(false)
    expect(
      tracker.claim({ sessionID: "ses_1", messageID: "plan-1", completed: true, agent: "build", mode: "plan" }),
    ).toBe(false)
    expect(
      tracker.claim({ sessionID: "ses_1", messageID: "chat-1", completed: true, agent: "build", mode: "chat" }),
    ).toBe(false)
    expect(
      tracker.claim({ sessionID: "ses_1", messageID: "new-2", completed: true, agent: "build" }),
    ).toBe(true)
  })
})

describe("formatAuditReportMarkdown", () => {
  test("includes integrity status, hashes, reasons, and diff excerpts", () => {
    const integrity: AuditIntegrity = { valid: true, checkedCount: 1 }
    const markdown = formatAuditReportMarkdown([entry()], integrity, "PIND Project")
    expect(markdown).toContain("21 CFR Part 11–Style Edit Audit Trail Report")
    expect(markdown).toContain("PIND Project")
    expect(markdown).toContain("Chain Verified")
    expect(markdown).toContain("2026-01-02T03:04:05.000Z")
    expect(markdown).toContain("Update section 4.2")
    expect(markdown).toContain("docs/ctd.md")
    expect(markdown).toContain("a".repeat(64))
    expect(markdown).toContain("b".repeat(64))
    expect(markdown).toContain("c".repeat(64))
    expect(markdown).toContain("@@ -1 +1 @@")
  })
})

describe("formatAuditLedgerCsv", () => {
  test("escapes commas, quotes, and newlines as RFC-4180 fields", () => {
    const csv = formatAuditLedgerCsv([
      entry({
        approvedBy: 'Lead, "Approver"',
        reasonForChange: "Line one\nLine two, with comma and \"quote\"",
        reviewedBy: ["Elena (Project Director)", "Nadia (QA / QC)"],
      }),
    ])
    const lines = csv.split("\n")
    expect(lines[0]).toBe(
      "sequence,timestamp_utc,approved_by,executed_by,reviewed_by,reason_for_change,files,sha256_hashes,entry_hash",
    )
    expect(csv).toContain('"Lead, ""Approver"""')
    expect(csv).toContain('"Line one\nLine two, with comma and ""quote"""')
    expect(csv).toContain("docs/ctd.md")
    expect(csv).toContain(`${"a".repeat(64)}->${"b".repeat(64)}`)
    expect(csv).toContain("c".repeat(64))
  })
})


describe("auditApiUrl", () => {
  test("always targets the OpenBio UI origin root API path even from nested routes", () => {
    const raw = auditApiUrl("/list", { directory: "/tmp/project" })
    const url = new URL(raw, "http://127.0.0.1:4444")
    if (window.location.origin && window.location.origin !== "null") {
      expect(url.origin).toBe(window.location.origin)
    }
    expect(raw.startsWith("/api/openbio/audit/list")).toBe(true)
    expect(url.pathname).toBe("/api/openbio/audit/list")
    expect(url.searchParams.get("directory")).toBe("/tmp/project")
    expect(url.pathname).not.toContain("/server/")
    expect(url.port).not.toBe("4096")
  })
})
