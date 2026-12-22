import { describe, expect, test } from "bun:test"
import {
  DOC_PROMPT_SELECTION_LIMIT,
  findCompanionSourceFile,
  formatDocPromptBridge,
  type WorkspaceDocEntry,
  type WorkspaceDocKind,
} from "./doc-client"

function entry(path: string, kind: WorkspaceDocKind): WorkspaceDocEntry {
  const name = path.split("/").at(-1) ?? path
  const dot = name.lastIndexOf(".")
  return {
    path,
    name,
    ext: dot >= 0 ? name.slice(dot).toLowerCase() : "",
    kind,
    size: 12,
    mtimeMs: 1000,
  }
}

describe("findCompanionSourceFile", () => {
  test("prefers .md over .json over .txt in the same directory", () => {
    const pdf = "regulatory/pind_briefing.pdf"
    const files = [
      entry("regulatory/pind_briefing.txt", "text"),
      entry("regulatory/pind_briefing.json", "text"),
      entry("regulatory/pind_briefing.md", "markdown"),
    ]
    expect(findCompanionSourceFile(pdf, files)?.path).toBe("regulatory/pind_briefing.md")
    expect(findCompanionSourceFile(pdf, files.filter((file) => !file.path.endsWith(".md")))?.path).toBe(
      "regulatory/pind_briefing.json",
    )
    expect(
      findCompanionSourceFile(
        pdf,
        files.filter((file) => file.path.endsWith(".txt")),
      )?.path,
    ).toBe("regulatory/pind_briefing.txt")
  })

  test("falls back to a unique matching source elsewhere and ignores ambiguous or non-PDF paths", () => {
    const files = [entry("archive/pind_briefing.md", "markdown"), entry("notes/other.md", "markdown")]
    expect(findCompanionSourceFile("drafts/pind_briefing.pdf", files)?.path).toBe("archive/pind_briefing.md")

    const ambiguous = [entry("archive/pind_briefing.md", "markdown"), entry("drafts/pind_briefing.md", "markdown")]
    expect(findCompanionSourceFile("regulatory/pind_briefing.pdf", ambiguous)).toBeUndefined()
    expect(findCompanionSourceFile("regulatory/pind_briefing.md", files)).toBeUndefined()
    expect(findCompanionSourceFile("regulatory/PIND_BRIEFING.PDF", files)?.path).toBe("archive/pind_briefing.md")
  })
})

describe("formatDocPromptBridge", () => {
  test("formats a Plan review prompt with path and selected passage", () => {
    const prompt = formatDocPromptBridge({
      action: "plan",
      path: "docs/briefing.md",
      kind: "markdown",
      selection: "The endpoint was met.",
    })
    expect(prompt).toContain("@docs/briefing.md")
    expect(prompt).toContain("Plan mode")
    expect(prompt).toContain("The endpoint was met.")
  })

  test("formats a Plan review for a PDF with companion source and Agent editing of the source", () => {
    const plan = formatDocPromptBridge({
      action: "plan",
      path: "regulatory/pind_briefing.pdf",
      kind: "pdf",
      companionSourcePath: "regulatory/pind_briefing.md",
    })
    expect(plan).toContain("@regulatory/pind_briefing.pdf")
    expect(plan).toContain("@regulatory/pind_briefing.md")

    const agent = formatDocPromptBridge({
      action: "agent",
      path: "regulatory/pind_briefing.pdf",
      kind: "pdf",
      companionSourcePath: "regulatory/pind_briefing.md",
      selection: "Update section 2.1",
    })
    expect(agent).toContain("@regulatory/pind_briefing.md")
    expect(agent).not.toContain("@regulatory/pind_briefing.pdf")
    expect(agent).toContain("binary PDF")
    expect(agent).toContain("Update section 2.1")
  })

  test("formats a non-destructive Agent draft instruction for an external PDF without a companion source", () => {
    const prompt = formatDocPromptBridge({
      action: "agent",
      path: "downloads/published_label.pdf",
      kind: "pdf",
    })
    expect(prompt).toContain("downloads/published_label.pdf")
    expect(prompt).toContain("do not overwrite")
    expect(prompt).toContain("binary PDF")
    expect(prompt).toContain("downloads/published_label.md")
  })

  test("caps selected passages safely and references editable Markdown in Agent mode", () => {
    const longSelection = "x".repeat(DOC_PROMPT_SELECTION_LIMIT + 500)
    const prompt = formatDocPromptBridge({
      action: "agent",
      path: "docs/notes.md",
      kind: "markdown",
      selection: longSelection,
    })
    expect(prompt).toContain("@docs/notes.md")
    expect(prompt).toContain("selection truncated")
    expect(prompt.length).toBeLessThan(longSelection.length + 500)
  })
})
