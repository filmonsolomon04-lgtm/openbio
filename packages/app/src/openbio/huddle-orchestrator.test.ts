import { describe, expect, test } from "bun:test"
import {
  HUDDLE_DEFAULT_SPECIALISTS,
  HUDDLE_MAX_SPECIALISTS,
  HUDDLE_MIN_SPECIALISTS,
  createHuddleEntry,
  createHuddleState,
  mergeSpecialistActionItems,
  validateHuddleRoster,
  type HuddleTileStatus,
  type HuddleTranscriptEntry,
} from "./huddle-state"
import {
  buildHuddleTurnPrompt,
  runHuddleRound,
  type HuddleTurnExecution,
} from "./huddle-orchestrator"
import { getVirtualTeamMember } from "./virtual-team"
import { parseSpecialistActionItems } from "./meeting-minutes"

const sophie = getVirtualTeamMember("sophie-reg")!
const jenny = getVirtualTeamMember("jenny-md")!
const bob = getVirtualTeamMember("bob-biostats")!
const elena = getVirtualTeamMember("director")!

function abortError() {
  const error = new Error("aborted")
  error.name = "AbortError"
  return error
}

describe("huddle roster validation", () => {
  test("accepts 2–4 unique direct specialists and keeps the default starter lineup", () => {
    expect(HUDDLE_DEFAULT_SPECIALISTS).toEqual(["sophie-reg", "jenny-md", "bob-biostats", "marcus-cmc"])
    expect(HUDDLE_MIN_SPECIALISTS).toBe(2)
    expect(HUDDLE_MAX_SPECIALISTS).toBe(4)

    expect(validateHuddleRoster(HUDDLE_DEFAULT_SPECIALISTS)).toEqual({
      ok: true,
      ids: [...HUDDLE_DEFAULT_SPECIALISTS],
    })
    expect(validateHuddleRoster(["sophie-reg", "jenny-md"])).toEqual({
      ok: true,
      ids: ["sophie-reg", "jenny-md"],
    })
    // Duplicates collapse before the count check.
    expect(validateHuddleRoster(["sophie-reg", "sophie-reg", "bob-biostats"])).toEqual({
      ok: true,
      ids: ["sophie-reg", "bob-biostats"],
    })
  })

  test("rejects fewer than 2, more than 4, and non-specialist IDs", () => {
    expect(validateHuddleRoster([])).toEqual({ ok: false, error: "too-few", ids: [] })
    expect(validateHuddleRoster(["sophie-reg"])).toEqual({
      ok: false,
      error: "too-few",
      ids: ["sophie-reg"],
    })
    expect(validateHuddleRoster(["sophie-reg", "jenny-md", "bob-biostats", "marcus-cmc", "hannah-clinpharm"])).toEqual({
      ok: false,
      error: "too-many",
      ids: ["sophie-reg", "jenny-md", "bob-biostats", "marcus-cmc", "hannah-clinpharm"],
    })
    expect(validateHuddleRoster(["sophie-reg", "director"])).toEqual({
      ok: false,
      error: "invalid",
      ids: ["sophie-reg"],
    })
    expect(validateHuddleRoster(["sophie-reg", "ectd-publisher"])).toEqual({
      ok: false,
      error: "invalid",
      ids: ["sophie-reg"],
    })
    expect(validateHuddleRoster(["sophie-reg", "unknown-agent"])).toEqual({
      ok: false,
      error: "invalid",
      ids: ["sophie-reg"],
    })
  })

  test("state controller enforces roster bounds and resets cleanly", () => {
    const huddle = createHuddleState()
    expect(huddle.state.roster).toEqual([...HUDDLE_DEFAULT_SPECIALISTS])
    expect(huddle.state.wrapUp).toBe(true)
    expect(huddle.state.audioEnabled).toBe(true)

    // Already at 4, so adding a fifth specialist is ignored.
    huddle.toggleSpecialist("hannah-clinpharm")
    expect(huddle.state.roster).toHaveLength(4)

    huddle.toggleSpecialist("marcus-cmc")
    expect(huddle.state.roster).toEqual(["sophie-reg", "jenny-md", "bob-biostats"])
    huddle.toggleSpecialist("bob-biostats")
    expect(huddle.state.roster).toEqual(["sophie-reg", "jenny-md"])
    // At the minimum of 2, removing another specialist is ignored.
    huddle.toggleSpecialist("jenny-md")
    expect(huddle.state.roster).toEqual(["sophie-reg", "jenny-md"])

    expect(huddle.setRoster(["sophie-reg"])).toBe(false)
    expect(huddle.state.error).toBe("too-few")
    expect(huddle.state.roster).toEqual(["sophie-reg", "jenny-md"])

    expect(huddle.start("Phase 1/2 PIND Strategy Review")).toBe(true)
    expect(huddle.state.error).toBeNull()
    huddle.end()
    expect(huddle.setRoster(["jenny-md", "bob-biostats"])).toBe(true)
    expect(huddle.start("Phase 1/2 PIND Strategy Review")).toBe(true)
    expect(huddle.state.status).toBe("active")
    expect(huddle.state.topic).toBe("Phase 1/2 PIND Strategy Review")
  })
})

describe("huddle turn prompt builder", () => {
  test("builds concise spoken specialist instructions with topic, question, prior turns, and action format", () => {
    const prior: HuddleTranscriptEntry[] = [
      createHuddleEntry({
        id: "user-1",
        role: "user",
        speakerName: "You",
        text: "What is the biggest risk?",
        timestamp: 1,
      }),
      createHuddleEntry({
        id: "sophie-1",
        role: "specialist",
        agentId: "sophie-reg",
        speakerName: "Sophie",
        text: "The pre-IND briefing package needs a firm 505(b)(2) bridging plan.",
        timestamp: 2,
      }),
    ]

    const prompt = buildHuddleTurnPrompt({
      topic: "Phase 1/2 PIND Strategy Review",
      userMessage: "Which clinical evidence gaps should we close first?",
      specialist: jenny,
      priorTurns: prior,
    })

    expect(prompt).toContain("You are Jenny, MD (jenny-md)")
    expect(prompt).toContain("Clinical & Medical Reviewer")
    expect(prompt).toContain("3–5 concise spoken sentences")
    expect(prompt).toContain("plain spoken English")
    expect(prompt).toContain("no long tables")
    expect(prompt).toContain("no preamble boilerplate")
    expect(prompt).toContain("read-only Plan mode")
    expect(prompt).toContain("Phase 1/2 PIND Strategy Review")
    expect(prompt).toContain("Which clinical evidence gaps should we close first?")
    expect(prompt).toContain("Sophie (sophie-reg): The pre-IND briefing package")
    expect(prompt).toContain("- **[<agentId> | <High|Medium|Low>]** <Action Title> — <Concrete task or suggested prompt>")
    expect(prompt).toContain("sophie-reg")
    expect(prompt).toContain("bob-biostats")
    expect(prompt).not.toContain("3-sentence synthesis")
  })

  test("builds Elena's wrap-up prompt with 3-sentence synthesis and structured action items", () => {
    const prior: HuddleTranscriptEntry[] = [
      createHuddleEntry({
        id: "sophie-1",
        role: "specialist",
        agentId: "sophie-reg",
        speakerName: "Sophie",
        text: "Align the pre-IND briefing package first.",
        timestamp: 1,
      }),
      createHuddleEntry({
        id: "bob-1",
        role: "specialist",
        agentId: "bob-biostats",
        speakerName: "Bob",
        text: "Lock the primary endpoint sensitivity analysis.",
        timestamp: 2,
      }),
    ]

    const prompt = buildHuddleTurnPrompt({
      topic: "Phase 1/2 PIND Strategy Review",
      userMessage: "Summarize the huddle.",
      specialist: elena,
      priorTurns: prior,
      isWrapUp: true,
    })

    expect(prompt).toContain("You are Elena (director)")
    expect(prompt).toContain("Project Director")
    expect(prompt).toContain("3-sentence synthesis")
    expect(prompt).toContain("- **[<agentId> | <High|Medium|Low>]** <Action Title> — <Concrete task or suggested prompt>")
    expect(prompt).toContain("Sophie (sophie-reg): Align the pre-IND briefing package first.")
    expect(prompt).toContain("Bob (bob-biostats): Lock the primary endpoint sensitivity analysis.")
    expect(prompt).toContain("read-only Plan mode")
  })
})

describe("huddle sequential round runner", () => {
  test("runs specialists in order, speaks each before advancing, passes prior turns, and extracts action items live", async () => {
    const timeline: string[] = []
    const executionPrompts: Array<{ agentId: string; prompt: string }> = []
    const tileStates: Array<{ agentId: string; status: HuddleTileStatus }> = []
    const entries: HuddleTranscriptEntry[] = []
    const actionSnapshots: number[] = []
    let activeSnapshots: Array<string | null> = []
    let idCounter = 0

    const replies: Record<string, string> = {
      "sophie-reg":
        "We should confirm the PIND 172578 regulatory path first. The 505(b)(2) bridging package is the critical path. Keep the briefing concise and decision-focused.\n- **[sophie-reg | High]** Confirm PIND strategy — Draft the pre-IND regulatory briefing package.",
      "jenny-md":
        "Clinical evidence needs to support the proposed indication cleanly. Tighten eligibility criteria and resolve the open safety question. The team should keep the first-in-human exposure margin visible.\n- **[jenny-md | Medium]** Tighten eligibility criteria — Review Phase 1/2 inclusion criteria.\n- **[sophie-reg | High]** Confirm PIND strategy — Draft the pre-IND regulatory briefing package.",
      "bob-biostats":
        "The primary endpoint should have a pre-specified sensitivity analysis. Small sample sizes make assumptions especially important. Align the SAP before the agency meeting.\n- **[bob-biostats | High]** Verify sample size — Run sensitivity analysis for the Phase 3 primary endpoint.",
      director:
        "The team agrees that the PIND 172578 regulatory path is the gating item. Clinical and statistical work must align on the endpoint and briefing package before the meeting. The next step is to assign owners and move into execution. \n- **[sophie-reg | High]** Confirm PIND strategy — Draft the pre-IND regulatory briefing package.\n- **[nadia-qa | Medium]** Verify dossier consistency — Cross-check Module 2 summaries.",
    }

    const result = await runHuddleRound({
      topic: "Phase 1/2 PIND Strategy Review",
      userMessage: "How should we position this program?",
      roster: ["sophie-reg", "jenny-md", "bob-biostats"],
      includeWrapUp: true,
      audioEnabled: true,
      now: () => 1_700_000_000_000,
      createId: () => `entry-${++idCounter}`,
      executeTurn: async (turn: HuddleTurnExecution) => {
        executionPrompts.push({ agentId: turn.specialist.id, prompt: turn.prompt })
        timeline.push(`execute:${turn.specialist.id}`)
        return replies[turn.specialist.id]!
      },
      speakTurn: async ({ specialist }) => {
        timeline.push(`speak:${specialist.id}`)
      },
      onTurnState: (agentId, status) => {
        tileStates.push({ agentId, status })
      },
      onActiveAgent: (agentId) => {
        activeSnapshots = [...activeSnapshots, agentId]
      },
      onEntry: (entry) => entries.push(entry),
      onActionItems: (items) => actionSnapshots.push(items.length),
    })

    expect(result.cancelled).toBe(false)
    expect(result.error).toBeUndefined()
    expect(timeline).toEqual([
      "execute:sophie-reg",
      "speak:sophie-reg",
      "execute:jenny-md",
      "speak:jenny-md",
      "execute:bob-biostats",
      "speak:bob-biostats",
      "execute:director",
      "speak:director",
    ])
    expect(entries.map((entry) => entry.agentId)).toEqual([
      "sophie-reg",
      "jenny-md",
      "bob-biostats",
      "director",
    ])
    expect(entries.every((entry) => entry.role === "specialist" && entry.status === "complete")).toBe(true)

    // Every later prompt receives the replies of earlier speakers.
    expect(executionPrompts[0]!.prompt).not.toContain("Sophie (sophie-reg): We should confirm")
    expect(executionPrompts[1]!.prompt).toContain("Sophie (sophie-reg): We should confirm the PIND 172578")
    expect(executionPrompts[2]!.prompt).toContain("Sophie (sophie-reg): We should confirm the PIND 172578")
    expect(executionPrompts[2]!.prompt).toContain("Jenny, MD (jenny-md): Clinical evidence needs")
    expect(executionPrompts[3]!.prompt).toContain("3-sentence synthesis")
    expect(executionPrompts[3]!.prompt).toContain("Bob (bob-biostats): The primary endpoint")

    // Each speaker transitions thinking -> speaking -> spoken before the next starts.
    expect(tileStates.filter((item) => item.agentId === "sophie-reg").map((item) => item.status)).toEqual([
      "thinking",
      "speaking",
      "spoken",
    ])
    expect(tileStates.filter((item) => item.agentId === "jenny-md").map((item) => item.status)).toEqual([
      "thinking",
      "speaking",
      "spoken",
    ])
    expect(activeSnapshots[0]).toBe("sophie-reg")
    expect(activeSnapshots.at(-1)).toBeNull()

    // Action items are extracted live per turn and deduplicated across turns:
    // Sophie 1, Jenny adds 1 (repeat ignored -> 2), Bob adds 1 (3), Elena adds 1 (4, repeat ignored).
    expect(actionSnapshots).toEqual([1, 2, 3, 4])
    expect(result.actionItems.map((item) => `${item.agentId}:${item.title}`)).toEqual([
      "sophie-reg:Confirm PIND strategy",
      "jenny-md:Tighten eligibility criteria",
      "bob-biostats:Verify sample size",
      "nadia-qa:Verify dossier consistency",
    ])
    expect(result.actionItems.map((item) => item.id)).toEqual(["action-1", "action-2", "action-3", "action-4"])
  })

  test("skips speech when Huddle audio is disabled", async () => {
    const timeline: string[] = []
    const states: HuddleTileStatus[] = []
    const result = await runHuddleRound({
      topic: "CMC readiness",
      userMessage: "Any Module 3 blockers?",
      roster: ["sophie-reg", "jenny-md"],
      audioEnabled: false,
      executeTurn: async ({ specialist }) => {
        timeline.push(`execute:${specialist.id}`)
        return `${specialist.name} says the plan looks ready.`
      },
      speakTurn: async ({ specialist }) => {
        timeline.push(`speak:${specialist.id}`)
      },
      onTurnState: (_agentId, status) => states.push(status),
    })
    expect(result.cancelled).toBe(false)
    expect(timeline).toEqual(["execute:sophie-reg", "execute:jenny-md"])
    expect(states).toEqual(["thinking", "spoken", "thinking", "spoken"])
  })

  test("cancels cleanly mid-round while a turn is in flight and does not advance", async () => {
    const abort = new AbortController()
    const started: string[] = []
    const states: Array<{ agentId: string; status: HuddleTileStatus }> = []
    const entries: HuddleTranscriptEntry[] = []
    abort.abort()
    const result = await runHuddleRound({
      topic: "Tox strategy",
      userMessage: "Where are the gaps?",
      roster: ["sophie-reg", "jenny-md", "bob-biostats"],
      signal: abort.signal,
      executeTurn: async ({ specialist, signal }) => {
        started.push(specialist.id)
        if (specialist.id === "sophie-reg") return "Sophie gives the first take."
        return await new Promise<string>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(abortError()), { once: true })
          if (signal?.aborted) reject(abortError())
        })
      },
      speakTurn: async () => {},
      onEntry: (entry) => entries.push(entry),
      onTurnState: (agentId, status) => states.push({ agentId, status }),
    })

    expect(result.cancelled).toBe(true)
    expect(result.entries).toHaveLength(0)
    expect(entries).toHaveLength(0)
    expect(started).toEqual([])
    expect(states).toEqual([])
  })

  test("aborts during a later specialist turn and preserves completed entries", async () => {
    const abort = new AbortController()
    const started: string[] = []
    const spoken: string[] = []
    const entries: HuddleTranscriptEntry[] = []
    const states: Array<{ agentId: string; status: HuddleTileStatus }> = []

    const run = runHuddleRound({
      topic: "Tox strategy",
      userMessage: "Where are the gaps?",
      roster: ["sophie-reg", "jenny-md", "bob-biostats"],
      signal: abort.signal,
      executeTurn: async ({ specialist, signal }) => {
        started.push(specialist.id)
        if (specialist.id === "sophie-reg") return "Sophie gives the first take."
        return await new Promise<string>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(abortError()), { once: true })
          if (signal?.aborted) reject(abortError())
        })
      },
      speakTurn: async ({ specialist }) => {
        spoken.push(specialist.id)
        if (specialist.id === "sophie-reg") abort.abort()
      },
      onEntry: (entry) => entries.push(entry),
      onTurnState: (agentId, status) => states.push({ agentId, status }),
    })

    const result = await run

    expect(result.cancelled).toBe(true)
    expect(started).toEqual(["sophie-reg"])
    expect(spoken).toEqual(["sophie-reg"])
    expect(entries.map((entry) => entry.agentId)).toEqual(["sophie-reg"])
    expect(result.entries).toHaveLength(1)
    expect(states.filter((item) => item.agentId === "sophie-reg").map((item) => item.status)).toEqual([
      "thinking",
      "speaking",
      "spoken",
    ])
  })

  test("reports roster validation errors and per-turn errors without crashing", async () => {
    const onError: string[] = []
    const invalid = await runHuddleRound({
      topic: "Topic",
      userMessage: "Question",
      roster: ["sophie-reg"],
      executeTurn: async () => "never",
      onError: (message) => onError.push(message),
    })
    expect(invalid.error).toBe("too-few")
    expect(onError).toEqual(["too-few"])
    expect(invalid.entries).toEqual([])

    const failed = await runHuddleRound({
      topic: "Topic",
      userMessage: "Question",
      roster: ["sophie-reg", "jenny-md"],
      executeTurn: async ({ specialist }) => {
        if (specialist.id === "jenny-md") throw new Error("Plan session unavailable")
        return "Sophie responds first."
      },
      onError: (message) => onError.push(message),
    })
    expect(failed.error).toBe("Plan session unavailable")
    expect(failed.cancelled).toBe(false)
    expect(failed.entries.map((entry) => entry.agentId)).toEqual(["sophie-reg"])
  })
})

describe("huddle action item merging", () => {
  test("deduplicates specialist action items across parsed turns", () => {
    const sophieItems = parseSpecialistActionItems(
      "- **[sophie-reg | High]** Confirm PIND strategy — Draft the pre-IND regulatory briefing package.",
    )
    const duplicateAndNew = parseSpecialistActionItems(
      [
        "- **[sophie-reg | High]** Confirm PIND strategy — Draft the pre-IND regulatory briefing package.",
        "- **[bob-biostats | Medium]** Verify sample size — Run a sensitivity analysis.",
      ].join("\n"),
    )
    const merged = mergeSpecialistActionItems(sophieItems, duplicateAndNew)
    expect(merged).toHaveLength(2)
    expect(merged.map((item) => item.id)).toEqual(["action-1", "action-2"])
    expect(merged[1]!.agentId).toBe("bob-biostats")

    const unchanged = mergeSpecialistActionItems(merged, duplicateAndNew)
    expect(unchanged).toHaveLength(2)
  })
})
