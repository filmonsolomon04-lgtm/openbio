import { describe, expect, test } from "bun:test"
import {
  buildMeetingMinutesPrompt,
  formatActionItemAgentPrompt,
  formatActionItemBriefPrompt,
  formatMeetingDuration,
  formatTranscriptWithTimestamps,
  parseMeetingRecordingMessage,
  parseSpecialistActionItems,
  type SpecialistActionItem,
} from "./meeting-minutes"

const transcript =
  "Elena: confirm the PIND 172578 regulatory strategy. Bob: verify the Phase 3 sample size assumptions. Sophie: outline the pre-IND briefing package."

describe("meeting minutes prompt builder and parser", () => {
  test("builds a structured Plan-mode prompt for Elena with metadata, sections, roster IDs, and transcript", () => {
    const prompt = buildMeetingMinutesPrompt({
      title: "Weekly PIND Review",
      filename: "weekly-pind-review.m4a",
      durationSec: 125,
      transcript,
      includeTimestamps: true,
    })

    expect(prompt.startsWith("[OpenBio Meeting Recording]\n")).toBe(true)
    expect(prompt).toContain("Title: Weekly PIND Review")
    expect(prompt).toContain("Source: weekly-pind-review.m4a")
    expect(prompt).toContain("Duration: 02:05")
    expect(prompt).toContain("Timestamps: included")
    expect(prompt).toContain("Executive Summary")
    expect(prompt).toContain("Key Decisions & Open Questions")
    expect(prompt).toContain("Specialist Action Items")
    expect(prompt).toContain("**[<agentId> | <High|Medium|Low>]** <Action Title> — <Concrete task / suggested prompt for this specialist>")
    for (const id of [
      "director",
      "sophie-reg",
      "jenny-md",
      "bob-biostats",
      "marcus-cmc",
      "hannah-clinpharm",
      "anders-nonclinical",
      "claire-writer",
      "nadia-qa",
      "victor-redteam",
      "ectd-publisher",
    ]) {
      expect(prompt).toContain(id)
    }
    expect(prompt).toContain("[Meeting Transcript]")
    expect(prompt).toContain(transcript)
    expect(prompt).toContain("[/Meeting Transcript]")
  })

  test("truncates only extraordinarily long transcripts with a visible note", () => {
    const longTranscript = `${"A".repeat(61000)}TAIL_SHOULD_NOT_APPEAR`
    const prompt = buildMeetingMinutesPrompt({
      title: "Long Meeting",
      filename: "long.wav",
      durationSec: 3661,
      transcript: longTranscript,
      includeTimestamps: false,
    })
    expect(prompt).toContain("Duration: 61:01")
    expect(prompt).toContain("[Transcript truncated: showing first")
    expect(prompt).not.toContain("TAIL_SHOULD_NOT_APPEAR")
    // A normal transcript carries no truncation note.
    expect(
      buildMeetingMinutesPrompt({
        title: "Short",
        filename: "short.wav",
        durationSec: 5,
        transcript: "Short transcript.",
        includeTimestamps: false,
      }),
    ).not.toContain("Transcript truncated")
  })

  test("parses [OpenBio Meeting Recording] prompts back into a compact pill model", () => {
    const raw = buildMeetingMinutesPrompt({
      title: "Weekly PIND Review",
      filename: "weekly-pind-review.m4a",
      durationSec: 125,
      transcript,
      includeTimestamps: true,
    })
    const parsed = parseMeetingRecordingMessage(raw)
    expect(parsed).toEqual({
      title: "Weekly PIND Review",
      filename: "weekly-pind-review.m4a",
      duration: "02:05",
      includeTimestamps: true,
      transcript,
    })

    expect(parseMeetingRecordingMessage("An ordinary user message.")).toBeNull()
    expect(parseMeetingRecordingMessage("")).toBeNull()
  })

  test("formats transcript segments with [MM:SS] timestamps", () => {
    expect(
      formatTranscriptWithTimestamps([
        { start: 0, end: 5, text: "Regulatory strategy confirmed." },
        { start: 5.8, end: 12, text: "Biostatistics to verify sample size." },
        { start: 65, end: 70, text: "   " },
        { start: 125, end: 130, text: "Pre-IND package due Friday." },
      ]),
    ).toBe(
      [
        "[00:00] Regulatory strategy confirmed.",
        "[00:05] Biostatistics to verify sample size.",
        "[02:05] Pre-IND package due Friday.",
      ].join("\n"),
    )
    expect(formatMeetingDuration(0)).toBe("00:00")
    expect(formatMeetingDuration(65)).toBe("01:05")
  })
})

describe("specialist action item extraction", () => {
  test("parses primary specialist action item format with flexible separators", () => {
    const markdown = [
      "## 3. Specialist Action Items",
      "- **[sophie-reg | High]** Confirm PIND 172578 strategy — Draft the pre-IND regulatory briefing note for Elena.",
      "- **[bob-biostats | Medium]** Verify Phase 3 sample size: Run sensitivity analysis for the primary endpoint.",
      "- **[jenny-md | Low]** Review clinical protocol endpoints - Flag gaps in secondary endpoint definitions.",
    ].join("\n")
    const items = parseSpecialistActionItems(markdown)

    expect(items).toHaveLength(3)
    expect(items[0]).toMatchObject({
      agentId: "sophie-reg",
      specialistName: "Sophie",
      priority: "High",
      title: "Confirm PIND 172578 strategy",
      detail: "Draft the pre-IND regulatory briefing note for Elena.",
    })
    expect(items[0]!.suggestedPrompt).toBe("Draft the pre-IND regulatory briefing note for Elena.")
    expect(items[1]).toMatchObject({
      agentId: "bob-biostats",
      priority: "Medium",
      title: "Verify Phase 3 sample size",
      detail: "Run sensitivity analysis for the primary endpoint.",
    })
    expect(items[2]).toMatchObject({
      agentId: "jenny-md",
      priority: "Low",
      title: "Review clinical protocol endpoints",
      detail: "Flag gaps in secondary endpoint definitions.",
    })
    expect(new Set(items.map((item) => item.id)).size).toBe(3)
  })

  test("falls back to persona names or valid specialist IDs in bullet lists", () => {
    const markdown = [
      "- **Sophie**: Update Module 3 drug substance specification.",
      "- Bob (High): Finalize the clinical trial sample size memo.",
      "- [Medium] **Jenny** — Review the clinical safety narrative.",
      "- Marcus - Check stability protocol for the 505(b)(2) formulation.",
      "- sophie-reg | Low | Re-check the regulatory meeting date.",
      "- eCTD Publisher: Verify submission granularity and cross-links.",
    ].join("\n")
    const items = parseSpecialistActionItems(markdown)

    expect(items.map((item) => item.agentId)).toEqual([
      "sophie-reg",
      "bob-biostats",
      "jenny-md",
      "marcus-cmc",
      "sophie-reg",
      "ectd-publisher",
    ])
    expect(items[0]).toMatchObject({ specialistName: "Sophie", priority: "Medium", title: "Update Module 3 drug substance specification." })
    expect(items[1]).toMatchObject({ specialistName: "Bob", priority: "High" })
    expect(items[2]).toMatchObject({ specialistName: "Jenny, MD", priority: "Medium" })
    expect(items[3]).toMatchObject({ specialistName: "Marcus", priority: "Medium" })
    expect(items[4]).toMatchObject({ specialistName: "Sophie", priority: "Low" })
    expect(items[5]).toMatchObject({ specialistName: "eCTD Publisher", priority: "Medium" })
  })

  test("deduplicates repeated items, rejects unknown agents, and ignores ordinary prose", () => {
    const markdown = [
      "## Key Decisions",
      "- The team agreed to keep the dossier in read-only Plan mode.",
      "The regulatory team will coordinate with Bob next week.",
      "- **[unknown-agent | High]** Do not parse this invalid specialist — ignored.",
      "- **[sophie-reg | High]** Confirm PIND strategy — Draft the briefing note.",
      "- **Sophie** — Confirm PIND strategy: Draft the briefing note.",
      "- **Mystery Person**: No matching specialist.",
      "- **[marcus-cmc | Medium]** Check CMC comparability — Confirm the comparability protocol.",
    ].join("\n")
    const items = parseSpecialistActionItems(markdown)

    expect(items).toHaveLength(2)
    expect(items.map((item) => item.agentId)).toEqual(["sophie-reg", "marcus-cmc"])
    expect(parseSpecialistActionItems("Just a normal answer with no action bullets.")).toEqual([])
    expect(parseSpecialistActionItems("")).toEqual([])
  })

  test("formats action item prompts for Brief and Agent handoff", () => {
    const item: SpecialistActionItem = {
      id: "action-1",
      agentId: "bob-biostats",
      specialistName: "Bob",
      priority: "High",
      title: "Verify sample size",
      detail: "Run the sensitivity analysis for the Phase 3 primary endpoint.",
      suggestedPrompt: "Run the sensitivity analysis for the Phase 3 primary endpoint.",
    }
    expect(formatActionItemBriefPrompt(item)).toBe(
      "Run the sensitivity analysis for the Phase 3 primary endpoint.",
    )
    expect(formatActionItemAgentPrompt(item)).toBe(
      "[Bob · Biostatistician | High] Verify sample size\n\nRun the sensitivity analysis for the Phase 3 primary endpoint.",
    )
  })
})
