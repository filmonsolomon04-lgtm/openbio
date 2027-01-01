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
  reviewFooter: "Please confirm briefly whether everything looks right, or flag any substantive gaps or inconsistencies:",
  emptySummary: "(no summary available)",
}

describe("shouldShowPlanToAgentButton", () => {
  const actionablePlanBody = [
    "## Action Plan",
    "",
    "1. Tighten the CMC stability narrative and align release specifications.",
    "2. Update the clinical endpoint table and cross-check the biostatistical assumptions.",
    "3. Ask Sophie (Regulatory Affairs) to review the FDA briefing package before handoff.",
  ].join("\n")
  const actionablePlan = `${actionablePlanBody}\n\n[[READY_FOR_AGENT]]`

  test("is hidden while streaming, incomplete, thinking, or on intermediate tool-only messages", () => {
    expect(
      shouldShowPlanToAgentButton({
        completed: false,
        streaming: true,
        rawText: actionablePlan,
        text: actionablePlanBody,
      }),
    ).toBe(false)
    expect(
      shouldShowPlanToAgentButton({
        completed: true,
        streaming: true,
        rawText: actionablePlan,
        text: actionablePlanBody,
      }),
    ).toBe(false)
    expect(
      shouldShowPlanToAgentButton({
        completed: true,
        thinking: true,
        rawText: actionablePlan,
        text: actionablePlanBody,
      }),
    ).toBe(false)
    expect(
      shouldShowPlanToAgentButton({
        completed: true,
        isFinalReply: false,
        rawText: actionablePlan,
        text: actionablePlanBody,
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

  test("shows Send to Agent only when the completed reply contains [[READY_FOR_AGENT]]", () => {
    expect(
      shouldShowPlanToAgentButton({
        completed: true,
        isFinalReply: true,
        rawText: actionablePlan,
        text: cleanAssistantText([
          { type: "text", text: actionablePlan },
        ] as unknown as Part[]),
      }),
    ).toBe(true)
    const longReviewWithMarker = `${"Review the regulatory briefing section carefully. ".repeat(10)} [[OPEN_DOC: regulatory/pind_briefing.pdf]]\n[[READY_FOR_AGENT]]`
    expect(
      shouldShowPlanToAgentButton({
        completed: true,
        isFinalReply: true,
        rawText: longReviewWithMarker,
      }),
    ).toBe(true)
    const listedWithMarker = `Here is the opened PDF. [[OPEN_DOC: drafts/a.pdf]]\n\n- Edit the clinical section.\n- Recompile the PDF.\n\n[[READY_FOR_AGENT]]`
    expect(
      shouldShowPlanToAgentButton({
        completed: true,
        rawText: listedWithMarker,
      }),
    ).toBe(true)
    expect(
      rawAssistantText([{ type: "text", text: "Opened [[OPEN_DOC: drafts/a.pdf]]" }] as unknown as Part[]),
    ).toBe("Opened [[OPEN_DOC: drafts/a.pdf]]")
    expect(
      cleanAssistantText(
        [{ type: "text", text: `${actionablePlanBody}\n\n[[READY_FOR_AGENT]]` }] as unknown as Part[],
      ),
    ).toBe(actionablePlanBody)
  })

  test("treats spaced READY_FOR_AGENT markers as actionable and strips them from assistant text", () => {
    for (const marker of ["[ [READY_FOR_AGENT] ]", "[[ READY_FOR_AGENT ]]", "[ [ READY_FOR_AGENT ] ]"]) {
      const raw = `${actionablePlanBody}\n\n${marker}`
      expect(
        shouldShowPlanToAgentButton({
          completed: true,
          isFinalReply: true,
          rawText: raw,
          text: `${actionablePlanBody}\n\n${marker}`,
        }),
      ).toBe(true)
      expect(
        cleanAssistantText([{ type: "text", text: raw }] as unknown as Part[]),
      ).toBe(actionablePlanBody)
      expect(formatPlanToAgentPrompt(raw, labels)).toBe(`${labels.planToAgentPrefix}\n\n${actionablePlanBody}`)
    }
  })

  test("hides Send to Agent for Q&A, lookups, and open-file replies without [[READY_FOR_AGENT]]", () => {
    expect(
      shouldShowPlanToAgentButton({
        completed: true,
        isFinalReply: true,
        rawText: "The PIND number is PIND 172578.",
        text: "The PIND number is PIND 172578.",
      }),
    ).toBe(false)
    expect(
      shouldShowPlanToAgentButton({
        completed: true,
        isFinalReply: true,
        rawText: "Here's the current PIND meeting request — I've opened it in the viewer for you.",
        text: "Here's the current PIND meeting request — I've opened it in the viewer for you.",
      }),
    ).toBe(false)
    expect(
      shouldShowPlanToAgentButton({
        completed: true,
        isFinalReply: true,
        rawText: `${actionablePlanBody}`,
        text: actionablePlanBody,
      }),
    ).toBe(false)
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

    const prompt = formatPlanToAgentPrompt(`${memo}\n\n[[READY_FOR_AGENT]]`, labels)
    expect(prompt).toBe(`${labels.planToAgentPrefix}\n\n${memo}`)
    expect(prompt).not.toContain("READY_FOR_AGENT")
    expect(prompt).not.toContain(HANDOFF_TRUNCATION_NOTE)
    expect(prompt).toContain("## Section 1 — Specialist review")
    expect(prompt).toContain("## Section 30 — Specialist review")

    const parts = [{ type: "text", text: memo }] as unknown as Part[]
    expect(cleanAssistantText(parts)).toBe(memo)
  })

  test("truncates oversized Send to Agent memos at a clean line boundary with a trailing note", () => {
    const count = Math.ceil(HANDOFF_TEXT_LIMIT / 85) + 50
    const oversized = Array.from(
      { length: count },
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
