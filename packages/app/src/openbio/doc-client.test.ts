import { describe, expect, test } from "bun:test"
import {
  createAutoOpenDocTracker,
  extractOpenDocDirectives,
  formatPdfPromptBridge,
  hasOpenAuditMarker,
  hasReadyForAgentMarker,
  isArchivedDocPath,
  parseDocContextMessage,
  READY_FOR_AGENT_MARKER,
  resolveRequestedPdfPath,
  stripOpenAuditMarker,
  stripOpenDocDirectives,
  stripReadyForAgentMarker,
  wrapMessageWithDocContext,
  type AttachedPdfContext,
  type WorkspacePdfEntry,
} from "./doc-client"
import {
  closePdfTabState,
  collapseWorkbenchState,
  openPdfTabState,
  selectPdfTabState,
  type PdfTabState,
} from "./doc-state"

function pdf(path: string, companionSourcePath?: string, archived?: boolean): WorkspacePdfEntry {
  const name = path.split("/").at(-1) ?? path
  return {
    path,
    name,
    ext: ".pdf",
    kind: "pdf",
    size: 120,
    mtimeMs: 1000,
    ...(archived === undefined ? {} : { archived }),
    ...(companionSourcePath ? { companionSourcePath } : {}),
  }
}

describe("extractOpenDocDirectives", () => {
  test("extracts safe relative PDF and companion paths", () => {
    const text = [
      "Opening the briefing [[OPEN_DOC: drafts/pind_meeting_request.pdf]].",
      "Companion [[OPEN_DOC: docs/briefing.md]] and spaced [[ OPEN_DOC : regulatory/plan.pdf ]]",
    ].join("\n")
    expect(extractOpenDocDirectives(text)).toEqual([
      "drafts/pind_meeting_request.pdf",
      "docs/briefing.md",
      "regulatory/plan.pdf",
    ])
    expect(extractOpenDocDirectives("No directive here.")).toEqual([])
  })

  test("rejects empty, traversal, absolute, remote, NUL, and .git paths", () => {
    const text = [
      "[[OPEN_DOC: ]]",
      "[[OPEN_DOC: ../outside.pdf]]",
      "[[OPEN_DOC: docs/../outside.pdf]]",
      "[[OPEN_DOC: /etc/passwd.pdf]]",
      "[[OPEN_DOC: http://evil.example/a.pdf]]",
      "[[OPEN_DOC: https://evil.example/a.pdf]]",
      "[[OPEN_DOC: docs/bad\u0000name.pdf]]",
      "[[OPEN_DOC: .git/config.pdf]]",
      "[[OPEN_DOC: ok/valid.pdf]]",
    ].join("\n")
    expect(extractOpenDocDirectives(text)).toEqual(["ok/valid.pdf"])
  })
})

describe("stripOpenDocDirectives", () => {
  test("removes directives and collapses leftover blank lines", () => {
    const text = "Here is the summary.\n\n[[OPEN_DOC: drafts/pind_meeting_request.pdf]]\n\nKeep this line."
    const cleaned = stripOpenDocDirectives(text)
    expect(cleaned).toBe("Here is the summary.\n\nKeep this line.")
    expect(cleaned).not.toContain("OPEN_DOC")
    expect(stripOpenDocDirectives("[[OPEN_DOC: only.pdf]]")).toBe("")
    expect(stripOpenDocDirectives("Feedback [[OPEN_DOC: a.pdf]] ready.")).toBe("Feedback ready.")
  })

  test("strips hidden document context wrappers down to the user's natural message", () => {
    const doc: AttachedPdfContext = {
      pdfPath: "drafts/pind_meeting_request.pdf",
      name: "pind_meeting_request.pdf",
      companionSourcePath: "drafts/pind_meeting_request.md",
      archived: false,
      action: "plan",
    }
    const wrapped = wrapMessageWithDocContext("Tighten the clinical summary.", doc)
    expect(stripOpenDocDirectives(wrapped)).toBe("Tighten the clinical summary.")
    expect(stripOpenDocDirectives(wrapped)).not.toContain("OPENBIO_DOC_CONTEXT")
  })
})

describe("READY_FOR_AGENT marker helpers", () => {
  test("detects and strips the execution-plan marker", () => {
    const text = "Plan step one.\n[[READY_FOR_AGENT]]"
    expect(READY_FOR_AGENT_MARKER).toBe("[[READY_FOR_AGENT]]")
    expect(hasReadyForAgentMarker(text)).toBe(true)
    expect(hasReadyForAgentMarker("No marker here.")).toBe(false)
    expect(stripReadyForAgentMarker(text).trim()).toBe("Plan step one.")
    expect(stripOpenDocDirectives(text)).toBe("Plan step one.")
    expect(stripOpenDocDirectives("Opened [[OPEN_DOC: drafts/a.pdf]] [[READY_FOR_AGENT]]")).toBe(
      "Opened",
    )
  })

  test("tolerates optional whitespace inside spaced marker brackets", () => {
    const variants = [
      "[[READY_FOR_AGENT]]",
      "[ [READY_FOR_AGENT] ]",
      "[[ READY_FOR_AGENT ]]",
      "[ [ READY_FOR_AGENT ] ]",
      "[[\tREADY_FOR_AGENT\t]]",
    ]
    for (const marker of variants) {
      const text = `Plan step one.\n${marker}`
      expect(hasReadyForAgentMarker(text)).toBe(true)
      expect(stripReadyForAgentMarker(text).trim()).toBe("Plan step one.")
      expect(stripOpenDocDirectives(text)).toBe("Plan step one.")
    }
  })
})

describe("OPEN_AUDIT and WRAP_UP_PLAN spaced marker helpers", () => {
  test("tolerates optional whitespace inside marker brackets and strips cleanly", () => {
    for (const marker of ["[[OPEN_AUDIT]]", "[ [OPEN_AUDIT] ]", "[[ OPEN_AUDIT ]]"]) {
      const text = `I've opened the Audit Trail panel. ${marker}`
      expect(hasOpenAuditMarker(text)).toBe(true)
      expect(stripOpenAuditMarker(text).trim()).toBe("I've opened the Audit Trail panel.")
      expect(stripOpenDocDirectives(text)).toBe("I've opened the Audit Trail panel.")
    }
    for (const marker of ["[[WRAP_UP_PLAN]]", "[ [WRAP_UP_PLAN] ]", "[[ WRAP_UP_PLAN ]]"]) {
      const text = `Draft plan ready. ${marker}`
      expect(stripOpenDocDirectives(text)).toBe("Draft plan ready.")
    }
  })
})

describe("open-tab hidden context", () => {
  test("wraps implicit open tabs without duplicating the active PDF and strips for display", () => {
    const wrapped = wrapMessageWithDocContext("Summarize the open tabs.", {
      pdfPath: "drafts/pind_meeting_request.pdf",
      name: "pind_meeting_request.pdf",
      action: "plan",
      openTabs: ["regulatory/pind_briefing.pdf", "drafts/pind_meeting_request.pdf"],
      implicit: true,
    })
    const parsed = parseDocContextMessage(wrapped)
    expect(parsed?.doc.implicit).toBe(true)
    expect(parsed?.doc.openTabs).toEqual(["regulatory/pind_briefing.pdf"])
    expect(parsed?.userText).toBe("Summarize the open tabs.")
    expect(wrapped).not.toContain("drafts/pind_meeting_request.pdf, drafts/pind_meeting_request.pdf")

    const explicit = wrapMessageWithDocContext("Edit this.", {
      pdfPath: "drafts/pind_meeting_request.pdf",
      name: "pind_meeting_request.pdf",
      action: "agent",
      activeTab: "drafts/pind_meeting_request.pdf",
      openTabs: ["drafts/pind_meeting_request.pdf", "regulatory/pind_briefing.pdf"],
    })
    const parsedExplicit = parseDocContextMessage(explicit)
    expect(parsedExplicit?.doc.activeTab).toBeUndefined()
    expect(parsedExplicit?.doc.openTabs).toEqual(["regulatory/pind_briefing.pdf"])
    expect(explicit).toContain("regulatory/pind_briefing.pdf")
  })
})

describe("isArchivedDocPath", () => {
  test("flags archive directory segments case-insensitively", () => {
    expect(isArchivedDocPath("archive/plan.pdf")).toBe(true)
    expect(isArchivedDocPath("drafts/Archived/plan.pdf")).toBe(true)
    expect(isArchivedDocPath("old/plan.pdf")).toBe(true)
    expect(isArchivedDocPath("backup/plan.pdf")).toBe(true)
    expect(isArchivedDocPath("backups/plan.pdf")).toBe(true)
    expect(isArchivedDocPath("deprecated/plan.pdf")).toBe(true)
    expect(isArchivedDocPath("superseded/plan.pdf")).toBe(true)
    expect(isArchivedDocPath("drafts/plan.pdf")).toBe(false)
    expect(isArchivedDocPath("drafts/archive.pdf")).toBe(false)
  })
})

describe("wrapMessageWithDocContext and parseDocContextMessage", () => {
  test("round-trips companion source context and keeps the user's exact message", () => {
    const doc: AttachedPdfContext = {
      pdfPath: "drafts/pind_meeting_request.pdf",
      name: "pind_meeting_request.pdf",
      companionSourcePath: "drafts/pind_meeting_request.md",
      archived: false,
      action: "agent",
    }
    const wrapped = wrapMessageWithDocContext("Please fix the dates.\nKeep the tone calm.", doc)
    expect(wrapped.startsWith("[[OPENBIO_DOC_CONTEXT: ")).toBe(true)
    expect(wrapped).toContain("drafts/pind_meeting_request.md")
    expect(wrapped).toContain("regenerate drafts/pind_meeting_request.pdf")
    expect(wrapped).toContain("Never overwrite")
    const parsed = parseDocContextMessage(wrapped)
    expect(parsed).not.toBeNull()
    expect(parsed!.doc).toEqual(doc)
    expect(parsed!.userText).toBe("Please fix the dates.\nKeep the tone calm.")
  })

  test("guides immutable PDFs without an editable source and ignores malformed wrappers", () => {
    const doc: AttachedPdfContext = {
      pdfPath: "downloads/published_label.pdf",
      name: "published_label.pdf",
      archived: true,
      action: "plan",
    }
    const wrapped = wrapMessageWithDocContext("Review the label.", doc)
    expect(wrapped).toContain("Do not attempt to read the binary PDF directly")
    const parsed = parseDocContextMessage(wrapped)
    expect(parsed?.doc).toEqual(doc)
    expect(parsed?.doc.archived).toBe(true)
    expect(parsed?.userText).toBe("Review the label.")
    expect(parseDocContextMessage("plain message")).toBeNull()
    expect(parseDocContextMessage("[[OPENBIO_DOC_CONTEXT: {bad}]]\n--- OPENBIO USER MESSAGE ---\nHi")).toBeNull()
  })
})

describe("resolveRequestedPdfPath", () => {
  const files = [
    pdf("drafts/pind_meeting_request.pdf", "drafts/pind_meeting_request.md"),
    pdf("regulatory/pind_briefing.pdf", "regulatory/pind_briefing.md"),
    pdf("archive/source_only.pdf"),
    pdf("one/a.pdf"),
    pdf("two/a.pdf"),
  ]

  test("matches exact path, .md companion fallback, and unique case-insensitive basename", () => {
    expect(resolveRequestedPdfPath("regulatory/pind_briefing.pdf", files)).toBe("regulatory/pind_briefing.pdf")
    expect(resolveRequestedPdfPath("regulatory/pind_briefing.md", files)).toBe("regulatory/pind_briefing.pdf")
    expect(resolveRequestedPdfPath("./archive/source_only.pdf", files)).toBe("archive/source_only.pdf")
    expect(resolveRequestedPdfPath("REGULATORY/PIND_BRIEFING.PDF", files)).toBe("regulatory/pind_briefing.pdf")
  })

  test("returns undefined for ambiguous or unsafe requests", () => {
    expect(resolveRequestedPdfPath("a.pdf", files)).toBeUndefined()
    expect(resolveRequestedPdfPath("../outside.pdf", files)).toBeUndefined()
    expect(resolveRequestedPdfPath("https://evil.example/a.pdf", files)).toBeUndefined()
    expect(resolveRequestedPdfPath("missing.pdf", files)).toBeUndefined()
  })

  test("prefers active PDFs over archived copies unless an archived path is explicit", () => {
    const mixed = [
      pdf("archive/pind_briefing.pdf", "archive/pind_briefing.md", true),
      pdf("drafts/pind_meeting_request.pdf", "drafts/pind_meeting_request.md"),
      pdf("drafts/archive/pind_meeting_request.pdf", "drafts/archive/pind_meeting_request.md", true),
      pdf("old/pind_briefing.pdf", "old/pind_briefing.md", true),
    ]
    expect(resolveRequestedPdfPath("pind_briefing.pdf", mixed)).toBeUndefined()
    expect(resolveRequestedPdfPath("pind_briefing", mixed)).toBeUndefined()
    const withActive = [
      pdf("archive/pind_briefing.pdf", "archive/pind_briefing.md", true),
      pdf("regulatory/pind_briefing.pdf", "regulatory/pind_briefing.md"),
    ]
    expect(resolveRequestedPdfPath("pind_briefing.pdf", withActive)).toBe("regulatory/pind_briefing.pdf")
    expect(resolveRequestedPdfPath("pind_briefing", withActive)).toBe("regulatory/pind_briefing.pdf")
    expect(resolveRequestedPdfPath("pind_briefing.md", withActive)).toBe("regulatory/pind_briefing.pdf")
    expect(resolveRequestedPdfPath("archive/pind_briefing.pdf", withActive)).toBe("archive/pind_briefing.pdf")
    expect(resolveRequestedPdfPath("drafts/archive/pind_meeting_request.pdf", mixed)).toBe(
      "drafts/archive/pind_meeting_request.pdf",
    )
    expect(resolveRequestedPdfPath("pind_meeting_request.pdf", mixed)).toBe(
      "drafts/pind_meeting_request.pdf",
    )
  })
})

describe("createAutoOpenDocTracker", () => {
  test("ignores seeded history, claims new directives once, and never fires in Chat mode", () => {
    const tracker = createAutoOpenDocTracker()
    tracker.prime("s1", ["old-1"])
    expect(tracker.isPrimed("s1")).toBe(true)
    expect(
      tracker.claim({
        sessionID: "s1",
        messageID: "old-1",
        completed: true,
        text: "[[OPEN_DOC: drafts/old.pdf]]",
        mode: "plan",
      }),
    ).toBe(false)

    expect(
      tracker.claim({
        sessionID: "s1",
        messageID: "new-1",
        completed: true,
        text: "Opening [[OPEN_DOC: drafts/pind_meeting_request.pdf]]",
        mode: "agent",
      }),
    ).toBe(true)
    expect(tracker.lastOpened("s1")).toBe("drafts/pind_meeting_request.pdf")
    expect(
      tracker.claim({
        sessionID: "s1",
        messageID: "new-1",
        completed: true,
        text: "Opening [[OPEN_DOC: drafts/pind_meeting_request.pdf]]",
        mode: "plan",
      }),
    ).toBe(false)

    expect(
      tracker.claim({
        sessionID: "s1",
        messageID: "chat-1",
        completed: true,
        text: "[[OPEN_DOC: drafts/pind_meeting_request.pdf]]",
        mode: "chat",
      }),
    ).toBe(false)
    expect(
      tracker.claim({
        sessionID: "s1",
        messageID: "chat-1",
        completed: true,
        text: "[[OPEN_DOC: drafts/pind_meeting_request.pdf]]",
        mode: "plan",
      }),
    ).toBe(false)

    tracker.ignore("s1", "ignored-1")
    expect(
      tracker.claim({
        sessionID: "s1",
        messageID: "ignored-1",
        completed: true,
        text: "[[OPEN_DOC: drafts/pind_meeting_request.pdf]]",
        mode: "plan",
      }),
    ).toBe(false)
    expect(
      tracker.claim({
        sessionID: "s1",
        messageID: "new-2",
        completed: true,
        text: "[[OPEN_DOC: regulatory/pind_briefing.pdf]]",
        mode: "plan",
      }),
    ).toBe(true)
    expect(tracker.lastOpened("s1")).toBe("regulatory/pind_briefing.pdf")
  })
})

describe("formatPdfPromptBridge", () => {
  test("formats Plan suggestions with the PDF and companion source", () => {
    const prompt = formatPdfPromptBridge({
      action: "plan",
      pdfPath: "regulatory/pind_briefing.pdf",
      companionSourcePath: "regulatory/pind_briefing.md",
    })
    expect(prompt).toContain("@regulatory/pind_briefing.pdf")
    expect(prompt).toContain("Source file: @regulatory/pind_briefing.md")
    expect(prompt).toContain("Plan mode")
  })

  test("formats Agent edits against the companion source and recompile target", () => {
    const prompt = formatPdfPromptBridge({
      action: "agent",
      pdfPath: "regulatory/pind_briefing.pdf",
      companionSourcePath: "regulatory/pind_briefing.md",
    })
    expect(prompt).toContain("@regulatory/pind_briefing.md")
    expect(prompt).not.toContain("@regulatory/pind_briefing.pdf")
    expect(prompt).toContain("recompile regulatory/pind_briefing.pdf")
    expect(prompt).toContain("Never overwrite")
  })

  test("instructs Agent not to overwrite a PDF without companion source", () => {
    const prompt = formatPdfPromptBridge({
      action: "agent",
      pdfPath: "downloads/published_label.pdf",
    })
    expect(prompt).toContain("downloads/published_label.pdf")
    expect(prompt).toContain("Do not overwrite")
    expect(prompt).toContain("downloads/published_label.md")
  })
})

describe("multi-tab PDF workbench state transitions", () => {
  const initial: PdfTabState = { open: false, tabs: [], activeTab: null, splitWidthPct: 46 }

  test("opens multiple tabs, switches active tab, closes one tab, and collapses without losing tabs", () => {
    const first = openPdfTabState(initial, "regulatory/a.pdf")
    const second = openPdfTabState(first, "regulatory/b.pdf")
    expect(second.open).toBe(true)
    expect(second.tabs).toEqual(["regulatory/a.pdf", "regulatory/b.pdf"])
    expect(second.activeTab).toBe("regulatory/b.pdf")
    expect(openPdfTabState(second, "regulatory/a.pdf").tabs).toEqual([
      "regulatory/a.pdf",
      "regulatory/b.pdf",
    ])

    const switched = selectPdfTabState(second, "regulatory/a.pdf")
    expect(switched.activeTab).toBe("regulatory/a.pdf")
    expect(switched.tabs).toEqual(["regulatory/a.pdf", "regulatory/b.pdf"])

    const closed = closePdfTabState(switched, "regulatory/a.pdf")
    expect(closed.tabs).toEqual(["regulatory/b.pdf"])
    expect(closed.activeTab).toBe("regulatory/b.pdf")
    expect(closed.open).toBe(true)

    const closedInactive = closePdfTabState(second, "regulatory/a.pdf")
    expect(closedInactive.tabs).toEqual(["regulatory/b.pdf"])
    expect(closedInactive.activeTab).toBe("regulatory/b.pdf")

    const collapsed = collapseWorkbenchState(second)
    expect(collapsed.open).toBe(false)
    expect(collapsed.tabs).toEqual(["regulatory/a.pdf", "regulatory/b.pdf"])
    expect(collapsed.activeTab).toBe("regulatory/b.pdf")

    const empty = closePdfTabState(closed, "regulatory/b.pdf")
    expect(empty.tabs).toEqual([])
    expect(empty.activeTab).toBeNull()
  })
})
