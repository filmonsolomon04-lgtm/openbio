import { describe, expect, test } from "bun:test"
import type { Part } from "@opencode-ai/sdk/v2/client"
import {
  AGENT_REVIEW_TEXT_LIMIT,
  cleanAssistantText,
  formatAgentReviewPrompt,
  formatPlanToAgentPrompt,
  HANDOFF_TEXT_LIMIT,
  HANDOFF_TRUNCATION_NOTE,
  rawAssistantText,
  shouldShowPlanToAgentButton,
  type HandoffLabels,
} from "./handoff"

const labels: HandoffLabels = {
  planToAgentPrefix: "Execute the following plan from Plan mode:",
  reviewTitle: "Review what Agent completed",
  filesModified: "Files modified:",
  reviewFooter: "Please check for gaps, inconsistencies, or next steps:",
  emptySummary: "(no summary available)",
}

describe("shouldShowPlanToAgentButton", () => {
  const actionablePlan = [
    "## Action Plan",
    "",
    "1. Tighten the CMC stability narrative and align release specifications.",
    "2. Update the clinical endpoint table and cross-check the biostatistical assumptions.",
    "3. Ask Sophie (Regulatory Affairs) to review the FDA briefing package before handoff.",
  ].join("\n")

  test("is hidden while streaming, incomplete, thinking, or on intermediate tool-only messages", () => {
    expect(
      shouldShowPlanToAgentButton({
        completed: false,
        streaming: true,
        rawText: actionablePlan,
        text: actionablePlan,
      }),
    ).toBe(false)
    expect(
      shouldShowPlanToAgentButton({
        completed: true,
        streaming: true,
        rawText: actionablePlan,
        text: actionablePlan,
      }),
    ).toBe(false)
    expect(
      shouldShowPlanToAgentButton({
        completed: true,
        thinking: true,
        rawText: actionablePlan,
        text: actionablePlan,
      }),
    ).toBe(false)
    expect(
      shouldShowPlanToAgentButton({
        completed: true,
        isFinalReply: false,
        rawText: actionablePlan,
        text: actionablePlan,
      }),
    ).toBe(false)
    expect(
      shouldShowPlanToAgentButton({
        completed: true,
        rawText: "",
        text: "",
      }),
    ).toBe(false)
  })

  test("skips short doc-open acknowledgements with an OPEN_DOC directive", () => {
    expect(
      shouldShowPlanToAgentButton({
        completed: true,
        rawText:
          "Here is the PIND meeting request — I've opened it in the viewer for you. [[OPEN_DOC: drafts/pind_meeting_request.pdf]]",
        text: "Here is the PIND meeting request — I've opened it in the viewer for you.",
      }),
    ).toBe(false)
    expect(
      shouldShowPlanToAgentButton({
        completed: true,
        rawText: "Opening the meeting request [[OPEN_DOC: drafts/pind_meeting_request.pdf]] for review.",
      }),
    ).toBe(false)
  })

  test("shows one clean handoff on completed actionable Plan replies and long directive reviews", () => {
    expect(
      shouldShowPlanToAgentButton({
        completed: true,
        isFinalReply: true,
        rawText: actionablePlan,
        text: actionablePlan,
      }),
    ).toBe(true)
    const longReview = `${"Review the regulatory briefing section carefully. ".repeat(10)} [[OPEN_DOC: regulatory/pind_briefing.pdf]]`
    expect(
      shouldShowPlanToAgentButton({
        completed: true,
        isFinalReply: true,
        rawText: longReview,
      }),
    ).toBe(true)
    const listedWithDirective = `Here is the opened PDF. [[OPEN_DOC: drafts/a.pdf]]\n\n- Edit the clinical section.\n- Recompile the PDF.`
    expect(
      shouldShowPlanToAgentButton({
        completed: true,
        rawText: listedWithDirective,
      }),
    ).toBe(true)
    expect(
      rawAssistantText([{ type: "text", text: "Opened [[OPEN_DOC: drafts/a.pdf]]" }] as unknown as Part[]),
    ).toBe("Opened [[OPEN_DOC: drafts/a.pdf]]")
  })
})

describe("OpenBio handoff limits", () => {
  test("keeps rich multi-specialist strategy memos intact for Send to Agent", () => {
    expect(HANDOFF_TEXT_LIMIT).toBeGreaterThanOrEqual(24000)
    const memo = Array.from({ length: 30 }, (_, index) => {
      return [
        `## Section ${index + 1} — Specialist review`,
        "The cross-functional team reviewed PubMed search strings, FDA guidance, and ClinicalTrials.gov records.",
        `| Item ${index + 1} | Recommendation | Priority |`,
        "| --- | --- | --- |",
        `| Evidence ${index + 1} | Verify citation and align regulatory narrative before handoff. | High |`,
      ].join("\n")
    }).join("\n\n")
    expect(memo.length).toBeGreaterThan(8000)
    expect(memo.length).toBeLessThan(12000)

    const prompt = formatPlanToAgentPrompt(memo, labels)
    expect(prompt).toBe(`${labels.planToAgentPrefix}\n\n${memo}`)
    expect(prompt).not.toContain(HANDOFF_TRUNCATION_NOTE)
    expect(prompt).toContain("## Section 1 — Specialist review")
    expect(prompt).toContain("## Section 30 — Specialist review")

    const parts = [{ type: "text", text: memo }] as unknown as Part[]
    expect(cleanAssistantText(parts)).toBe(memo)
  })

  test("truncates oversized Send to Agent memos at a clean line boundary with a trailing note", () => {
    const oversized = Array.from(
      { length: 500 },
      (_, index) => `Line ${String(index).padStart(4, "0")}: ${"x".repeat(60)} END_LINE_${index}`,
    ).join("\n")
    expect(oversized.length).toBeGreaterThan(HANDOFF_TEXT_LIMIT)

    const result = formatPlanToAgentPrompt(oversized, labels)
    const prefix = `${labels.planToAgentPrefix}\n\n`
    expect(result.startsWith(prefix)).toBe(true)
    expect(result.endsWith(HANDOFF_TRUNCATION_NOTE)).toBe(true)
    const truncated = result.slice(prefix.length, -HANDOFF_TRUNCATION_NOTE.length)
    expect(truncated.length).toBeLessThanOrEqual(HANDOFF_TEXT_LIMIT - HANDOFF_TRUNCATION_NOTE.length)
    expect(oversized.startsWith(truncated)).toBe(true)
    expect(oversized.slice(truncated.length).startsWith("\n")).toBe(true)
    expect(truncated.split("\n").at(-1)).toMatch(/END_LINE_\d+$/)
    expect(truncated.endsWith(" ")).toBe(false)
  })

  test("keeps Review in Plan compact while Send to Agent carries the full memo", () => {
    const memo = Array.from({ length: 120 }, (_, index) => `Line ${index}: ${"review-detail ".repeat(6)}`).join("\n")
    const review = formatAgentReviewPrompt({ summary: memo, files: ["src/feature.ts"], labels })
    expect(review.length).toBeLessThan(2000)
    expect(review).toContain(HANDOFF_TRUNCATION_NOTE)
    expect(review).toContain("src/feature.ts")
    expect(AGENT_REVIEW_TEXT_LIMIT).toBe(1200)
  })
})
