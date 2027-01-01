import { describe, expect, test } from "bun:test"
import {
  HUDDLE_DEFAULT_SPECIALISTS,
  HUDDLE_MAX_SPECIALISTS,
  HUDDLE_MIN_SPECIALISTS,
  HUDDLE_MODES,
  HUDDLE_MODE_PRESETS,
  createHuddleEntry,
  createHuddleState,
  isMockAgencyMode,
  mergeSpecialistActionItems,
  sortSpecialistActionItemsByPriority,
  validateHuddleRoster,
  type HuddleTileStatus,
  type HuddleTranscriptEntry,
} from "./huddle-state"
import {
  buildChairOpeningPrompt,
  buildChairRoutingPrompt,
  buildDiscoverySpecialistPrompt,
  buildHuddleTurnPrompt,
  buildWrapUpPlanPrompt,
  formatHuddleMinutesMarkdown,
  HUDDLE_ACTION_ITEM_FORMAT,
  HUDDLE_GAP_ITEM_FORMAT,
  HUDDLE_PROMPT_MARKER,
  parseChairDirective,
  parseHuddlePromptMessage,
  runChairOpening,
  runDiscoveryBeat,
  runHuddleRound,
  runWrapUpPlan,
  type HuddleTurnExecution,
} from "./huddle-orchestrator"
import { getVirtualTeamMember } from "./virtual-team"
import {
  WRAP_UP_PLAN_MARKER,
  createWrapUpPlanAutoTrigger,
  detectDirectAddressee,
  hasWrapUpPlanMarker,
  stripHuddleControlDirectives,
  stripWrapUpPlanMarker,
} from "./huddle-directives"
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

describe("huddle modes and mock agency meetings", () => {
  test("defines all four modes with mock agency presets and forced Elena wrap-up", () => {
    expect(HUDDLE_MODES).toEqual([
      "strategy",
      "mock-fda-pre-ind",
      "mock-fda-type-c",
      "mock-ema-sa",
    ])
    expect(isMockAgencyMode("strategy")).toBe(false)
    expect(isMockAgencyMode("mock-fda-pre-ind")).toBe(true)
    expect(isMockAgencyMode("mock-fda-type-c")).toBe(true)
    expect(isMockAgencyMode("mock-ema-sa")).toBe(true)

    for (const mode of ["mock-fda-pre-ind", "mock-fda-type-c", "mock-ema-sa"] as const) {
      expect(HUDDLE_MODE_PRESETS[mode]).toEqual([
        "sophie-reg",
        "jenny-md",
        "bob-biostats",
        "marcus-cmc",
      ])
    }

    const huddle = createHuddleState()
    expect(huddle.state.mode).toBe("strategy")
    expect(huddle.state.wrapUp).toBe(true)

    huddle.setMode("mock-fda-pre-ind")
    expect(huddle.state.mode).toBe("mock-fda-pre-ind")
    expect(huddle.state.roster).toEqual(["sophie-reg", "jenny-md", "bob-biostats", "marcus-cmc"])
    expect(huddle.state.wrapUp).toBe(true)

    // Mock agency mode forces wrap-up ON even if a caller tries to disable it.
    huddle.setWrapUp(false)
    expect(huddle.state.wrapUp).toBe(true)

    // The user can still customize the panel to 2–4 specialists in Mock Agency mode.
    huddle.toggleSpecialist("marcus-cmc")
    expect(huddle.state.roster).toEqual(["sophie-reg", "jenny-md", "bob-biostats"])
    huddle.toggleSpecialist("victor-redteam")
    expect(huddle.state.roster).toEqual(["sophie-reg", "jenny-md", "bob-biostats", "victor-redteam"])
    expect(huddle.state.wrapUp).toBe(true)

    huddle.setMode("mock-ema-sa")
    expect(huddle.state.mode).toBe("mock-ema-sa")
    expect(huddle.state.roster).toEqual(["sophie-reg", "jenny-md", "bob-biostats", "marcus-cmc"])
    expect(huddle.state.wrapUp).toBe(true)

    huddle.setMode("strategy")
    expect(huddle.state.mode).toBe("strategy")
    // Strategy mode allows turning wrap-up off again.
    huddle.setWrapUp(false)
    expect(huddle.state.wrapUp).toBe(false)
  })

  test("builds FDA/EMA division challenge prompts with read-only workspace review and gap format", () => {
    const preIndSophie = buildHuddleTurnPrompt({
      topic: "Phase 1/2 PIND Strategy Review",
      userMessage: "Challenge our pre-IND package.",
      specialist: sophie,
      mode: "mock-fda-pre-ind",
    })
    expect(preIndSophie).toContain("Mock FDA Pre-IND Meeting Rehearsal")
    expect(preIndSophie).toContain("Inspect relevant workspace drafts and documents")
    expect(preIndSophie).toContain("Regulatory pathway and agency questions")
    expect(preIndSophie).toContain("1–2 sharp, concrete deficiency risks or agency questions")
    expect(preIndSophie).toContain("3–5 sentences")
    expect(preIndSophie).toContain("read-only Plan mode")
    expect(preIndSophie).toContain(HUDDLE_GAP_ITEM_FORMAT)
    expect(preIndSophie).toContain("<Gap Title> — <Remediation action>")
    expect(preIndSophie).toContain("FDA Pre-IND alignment and briefing package questions")

    const typeCbob = buildHuddleTurnPrompt({
      topic: "Type C endpoint alignment",
      userMessage: "Pressure-test the endpoint and bridging plan.",
      specialist: bob,
      mode: "mock-fda-type-c",
    })
    expect(typeCbob).toContain("Mock FDA Type C Meeting Rehearsal")
    expect(typeCbob).toContain("Biostatistics power and estimands")
    expect(typeCbob).toContain("FDA Type C alignment, endpoint, and bridging questions")

    const emaMarcus = buildHuddleTurnPrompt({
      topic: "EU Module 3 readiness",
      userMessage: "Where would EMA challenge Module 3?",
      specialist: getVirtualTeamMember("marcus-cmc")!,
      mode: "mock-ema-sa",
    })
    expect(emaMarcus).toContain("Mock EMA Scientific Advice Rehearsal")
    expect(emaMarcus).toContain("CMC Module 3 and OPQ")
    expect(emaMarcus).toContain("EMA SAWP / CHMP scientific advice and EU alignment")

    const jennyLens = buildHuddleTurnPrompt({
      topic: "Clinical endpoints",
      userMessage: "Challenge the clinical package.",
      specialist: jenny,
      mode: "mock-fda-pre-ind",
    })
    expect(jennyLens).toContain("Clinical endpoints and safety")
  })

  test("builds Elena's prioritized agency gap list wrap-up prompt for each mock agency mode", () => {
    const prior = [
      createHuddleEntry({
        id: "sophie-gap",
        role: "specialist",
        agentId: "sophie-reg",
        speakerName: "Sophie",
        text: "The briefing package has a gap in the pre-IND CMC summary.",
        timestamp: 1,
      }),
    ]
    for (const mode of ["mock-fda-pre-ind", "mock-fda-type-c", "mock-ema-sa"] as const) {
      const prompt = buildHuddleTurnPrompt({
        topic: "Agency rehearsal",
        userMessage: "Summarize the panel gaps.",
        specialist: elena,
        priorTurns: prior,
        isWrapUp: true,
        mode,
      })
      expect(prompt).toContain("3-sentence synthesis")
      expect(prompt).toContain("Prioritized Agency Gap List")
      expect(prompt).toContain("High → Medium → Low")
      expect(prompt).toContain(HUDDLE_GAP_ITEM_FORMAT)
      expect(prompt).toContain("Sophie (sophie-reg): The briefing package has a gap")
      expect(prompt).toContain("read-only Plan mode")
    }
  })

  test("sorts mock agency severity-tagged gaps and passes mock prompts through sequential rounds", () => {
    const prompts: Array<{ agentId: string; prompt: string }> = []
    const replies: Record<string, string> = {
      "sophie-reg":
        "The briefing lacks a clear regulatory question list.\n- **[sophie-reg | Medium]** Sharpen agency questions — Add prioritized FDA questions to the briefing.",
      "jenny-md":
        "The clinical safety narrative has a concrete gap.\n- **[jenny-md | High]** Close safety gap — Add the exposure-safety reconciliation table.",
      "bob-biostats":
        "The endpoint estimand needs pre-specification.\n- **[bob-biostats | High]** Define estimand — Pre-specify the intercurrent-event strategy.",
      "marcus-cmc":
        "Module 3 release specifications need a justification.\n- **[marcus-cmc | Low]** Document release specs — Add specification rationale to Module 3.",
      director:
        "The panel found three priority gaps. The safety and estimand gaps are most urgent. Remediation should happen before the agency meeting.\n- **[jenny-md | High]** Close safety gap — Add the exposure-safety reconciliation table.\n- **[marcus-cmc | Low]** Document release specs — Add specification rationale to Module 3.",
    }

    const result = runHuddleRound({
      topic: "Mock FDA Pre-IND",
      userMessage: "Run the agency challenge.",
      roster: ["sophie-reg", "jenny-md", "bob-biostats", "marcus-cmc"],
      mode: "mock-fda-pre-ind",
      includeWrapUp: true,
      executeTurn: async (turn) => {
        prompts.push({ agentId: turn.specialist.id, prompt: turn.prompt })
        return replies[turn.specialist.id]!
      },
      onActionItems: () => {},
    })

    return result.then((resolved) => {
      expect(resolved.error).toBeUndefined()
      expect(prompts.map((item) => item.agentId)).toEqual([
        "sophie-reg",
        "jenny-md",
        "bob-biostats",
        "marcus-cmc",
        "director",
      ])
      expect(prompts[0]!.prompt).toContain("Mock FDA Pre-IND Meeting Rehearsal")
      expect(prompts[1]!.prompt).toContain("Clinical endpoints and safety")
      expect(prompts[2]!.prompt).toContain("Biostatistics power and estimands")
      expect(prompts[3]!.prompt).toContain("CMC Module 3 and OPQ")
      expect(prompts[4]!.prompt).toContain("Prioritized Agency Gap List")

      expect(resolved.actionItems.map((item) => item.priority)).toEqual([
        "High",
        "High",
        "Medium",
        "Low",
      ])
      expect(resolved.actionItems.map((item) => item.title)).toEqual([
        "Close safety gap",
        "Define estimand",
        "Sharpen agency questions",
        "Document release specs",
      ])
    })
  })

  test("sortSpecialistActionItemsByPriority preserves relative order inside each priority", () => {
    const items = parseSpecialistActionItems(
      [
        "- **[sophie-reg | Low]** Low one — Detail",
        "- **[bob-biostats | High]** High one — Detail",
        "- **[jenny-md | Medium]** Medium one — Detail",
        "- **[marcus-cmc | High]** High two — Detail",
      ].join("\n"),
    )
    expect(sortSpecialistActionItemsByPriority(items).map((item) => item.title)).toEqual([
      "High one",
      "High two",
      "Medium one",
      "Low one",
    ])
  })
})

describe("huddle prompt tagging and minutes export", () => {
  test("tags built Huddle prompts and parses mode, topic, speaker, wrap-up, and question metadata", () => {
    const prompt = buildHuddleTurnPrompt({
      topic: "Phase 1/2 PIND Strategy Review",
      userMessage: "How should we position the program?",
      specialist: sophie,
      mode: "mock-fda-pre-ind",
    })
    expect(prompt.startsWith(HUDDLE_PROMPT_MARKER)).toBe(true)
    expect(prompt).toContain("Mode: mock-fda-pre-ind")
    expect(prompt).toContain("Topic: Phase 1/2 PIND Strategy Review")
    expect(prompt).toContain("Agent: sophie-reg")
    expect(prompt).toContain("WrapUp: false")

    const parsed = parseHuddlePromptMessage(prompt)
    expect(parsed).not.toBeNull()
    expect(parsed).toMatchObject({
      mode: "mock-fda-pre-ind",
      modeLabel: "Mock FDA Pre-IND",
      topic: "Phase 1/2 PIND Strategy Review",
      speakerName: "Sophie",
      agentId: "sophie-reg",
      question: "How should we position the program?",
      isWrapUp: false,
    })
    expect(parsed!.body).toContain("You are Sophie (sophie-reg)")
    expect(parsed!.body).toContain("Inspect relevant workspace drafts and documents")
    expect(parsed!.body).not.toContain(HUDDLE_PROMPT_MARKER)

    const wrapUp = buildHuddleTurnPrompt({
      topic: "Phase 1/2 PIND Strategy Review",
      userMessage: "Summarize the gaps.",
      specialist: elena,
      priorTurns: [
        createHuddleEntry({
          id: "sophie-turn",
          role: "specialist",
          agentId: "sophie-reg",
          speakerName: "Sophie",
          text: "Regulatory challenge.",
          timestamp: 1,
        }),
      ],
      isWrapUp: true,
      mode: "mock-fda-pre-ind",
    })
    const parsedWrapUp = parseHuddlePromptMessage(wrapUp)
    expect(parsedWrapUp).toMatchObject({
      mode: "mock-fda-pre-ind",
      topic: "Phase 1/2 PIND Strategy Review",
      speakerName: "Elena",
      agentId: "director",
      question: "Summarize the gaps.",
      isWrapUp: true,
    })

    // Legacy untagged Huddle prompts from earlier archives still parse cleanly.
    const legacy = parseHuddlePromptMessage(parsed!.body)
    expect(legacy).not.toBeNull()
    expect(legacy).toMatchObject({
      mode: "mock-fda-pre-ind",
      topic: "Phase 1/2 PIND Strategy Review",
      agentId: "sophie-reg",
      question: "How should we position the program?",
      isWrapUp: false,
    })
    expect(parseHuddlePromptMessage("An ordinary user message about PIND strategy.")).toBeNull()
  })

  test("formats Mock Agency minutes with metadata, timestamped transcript, and prioritized gap list", () => {
    const entries: HuddleTranscriptEntry[] = [
      createHuddleEntry({
        id: "user-1",
        role: "user",
        speakerName: "You",
        text: "Challenge the briefing package.",
        timestamp: Date.UTC(2026, 0, 1, 9, 5),
      }),
      createHuddleEntry({
        id: "sophie-1",
        role: "specialist",
        agentId: "sophie-reg",
        speakerName: "Sophie",
        text: "The briefing needs a clearer agency question list.",
        timestamp: Date.UTC(2026, 0, 1, 9, 6),
      }),
      createHuddleEntry({
        id: "bob-1",
        role: "specialist",
        agentId: "bob-biostats",
        speakerName: "Bob",
        text: "The estimand strategy needs pre-specification.",
        timestamp: Date.UTC(2026, 0, 1, 9, 7),
      }),
    ]
    const actionItems = parseSpecialistActionItems(
      [
        "- **[sophie-reg | Medium]** Sharpen agency questions — Add prioritized FDA questions.",
        "- **[bob-biostats | High]** Define estimand — Pre-specify the intercurrent-event strategy.",
        "- **[marcus-cmc | Low]** Document release specs — Add specification rationale.",
      ].join("\n"),
    )
    const markdown = formatHuddleMinutesMarkdown({
      mode: "mock-fda-pre-ind",
      topic: "Phase 1/2 PIND Strategy Review",
      participants: ["sophie-reg", "bob-biostats", "marcus-cmc"],
      entries,
      actionItems,
    })

    expect(markdown).toContain("# Team Meeting Minutes — Phase 1/2 PIND Strategy Review")
    expect(markdown).not.toContain("Team Huddle")
    expect(markdown).toContain("- **Meeting Topic:** Phase 1/2 PIND Strategy Review")
    expect(markdown).toContain("- **Participants:** Sophie (Regulatory Affairs), Bob (Biostatistician), Marcus (CMC & Biopharm)")
    expect(markdown).toContain("- **Turns:** 3")
    expect(markdown).toContain("## Transcript")
    expect(markdown).toContain("### 2026-01-01 09:05 UTC — You")
    expect(markdown).toContain("### 2026-01-01 09:06 UTC — Sophie (Regulatory Affairs)")
    expect(markdown).toContain("The briefing needs a clearer agency question list.")
    expect(markdown).toContain("## Prioritized Gap List")
    expect(markdown).not.toContain("## Action Items")
    expect(markdown).toContain(
      [
        "- **Bob (Biostatistician) | High** Define estimand — Pre-specify the intercurrent-event strategy.",
        "- **Sophie (Regulatory Affairs) | Medium** Sharpen agency questions — Add prioritized FDA questions.",
        "- **Marcus (CMC & Biopharm) | Low** Document release specs — Add specification rationale.",
      ].join("\n"),
    )
  })

  test("formats strategy minutes with action items and clean empty states", () => {
    const markdown = formatHuddleMinutesMarkdown({
      mode: "strategy",
      topic: "",
      participants: ["sophie-reg"],
      entries: [],
      actionItems: [],
    })
    expect(markdown).toContain("# Team Meeting Minutes — Team Meeting")
    expect(markdown).toContain("- **Meeting Topic:** Team Meeting")
    expect(markdown).toContain("- **Participants:** Sophie (Regulatory Affairs)")
    expect(markdown).toContain("_No transcript turns recorded._")
    expect(markdown).toContain("## Meeting Summary & Confirmed Facts")
    expect(markdown).toContain("## Open Unknowns")
    expect(markdown).toContain("## Specialist Action Items")
    expect(markdown).toContain("_No action items recorded._")
  })
})

describe("huddle Elena-chaired iterative discovery call", () => {
  const marcus = getVirtualTeamMember("marcus-cmc")!
  const roster = ["sophie-reg", "jenny-md", "bob-biostats", "marcus-cmc"] as const

  test("builds Elena's warm human opening prompt without internal labels", () => {
    const kickoff = buildChairOpeningPrompt({
      mode: "strategy",
      roundType: "kickoff",
      topic: "Phase 1/2 PIND Strategy Review",
      agenda: "Confirm regulatory path and CMC expectations.",
      specialists: roster,
    })
    expect(kickoff.startsWith(HUDDLE_PROMPT_MARKER)).toBe(true)
    expect(kickoff).toContain("You are Elena (director)")
    expect(kickoff).toContain("Meeting Chair")
    expect(kickoff).toContain("2–3 natural spoken sentences")
    expect(kickoff).toContain("Welcome the user and thank them for setting up the call")
    expect(kickoff).toContain("Sophie (sophie-reg)")
    expect(kickoff).toContain("Bob (bob-biostats)")
    expect(kickoff).toContain("Confirm regulatory path and CMC expectations.")
    expect(kickoff).toContain("invite the user to share a brief overview")
    expect(kickoff).toContain("NEXT_SPEAKER: <single_id>")
    expect(kickoff).toContain("read-only Plan mode")
    expect(kickoff).not.toContain("closing this")
    expect(kickoff).not.toContain("Round 1")
    expect(kickoff).not.toContain("qualifying question")
    expect(kickoff).not.toContain("First qualifying question")
    expect(kickoff).not.toContain("collecting the asset and stage")

    const followup = buildChairOpeningPrompt({
      mode: "mock-fda-pre-ind",
      roundType: "followup",
      topic: "Draft review",
      agenda: "Review revised Module 3 comments.",
      specialists: roster,
    })
    expect(followup).toContain("existing drafts")
    expect(followup).toContain("Mock FDA Pre-IND Meeting Rehearsal")
    expect(followup).toContain("Review revised Module 3 comments.")
    expect(followup).not.toContain("Follow-up Review Call")
    expect(followup).not.toContain("READY_FOR_WRAPUP")

    const parsed = parseHuddlePromptMessage(kickoff)
    expect(parsed).toMatchObject({
      mode: "strategy",
      roundType: "kickoff",
      stage: "chair-opening",
      agentId: "director",
      isWrapUp: false,
    })
    const parsedFollowup = parseHuddlePromptMessage(followup)
    expect(parsedFollowup).toMatchObject({
      mode: "mock-fda-pre-ind",
      roundType: "followup",
      stage: "chair-opening",
      agentId: "director",
      isWrapUp: false,
    })
  })

  test("builds Elena's routing prompt and parses directives strictly", () => {
    const prior: HuddleTranscriptEntry[] = [
      createHuddleEntry({
        id: "user-1",
        role: "user",
        speakerName: "You",
        text: "We have a Phase 1/2 asset and want a pre-IND briefing.",
        timestamp: 1,
      }),
    ]
    const prompt = buildChairRoutingPrompt({
      mode: "strategy",
      roundType: "kickoff",
      topic: "Phase 1/2 PIND Strategy Review",
      agenda: "Map the regulatory path and clinical evidence gaps.",
      specialists: roster,
      userMessage: "We have a Phase 1/2 asset and want a pre-IND briefing.",
      priorTurns: prior,
      discoveredFacts: ["Asset is Phase 1/2"],
      openQuestions: ["Target indication?"],
      beatCount: 1,
      activeSpecialistId: "sophie-reg",
    })
    expect(prompt).toContain("You are Elena (director)")
    expect(prompt).toContain("warm")
    expect(prompt).toContain("~25 words or fewer")
    expect(prompt).toContain("FACT: <concise confirmed fact/decision>")
    expect(prompt).toContain("OPEN: <concise open thread>")
    expect(prompt).toContain("NEXT_SPEAKER: <single_id>")
    expect(prompt).toContain("KEEP_SILENT: true")
    expect(prompt).toContain("CHAIR_SPEAK: false")
    expect(prompt).toContain("READY_FOR_WRAPUP: true")
    expect(prompt).toContain("I think we've covered a lot of solid ground for a first draft")
    expect(prompt).toContain("Asset is Phase 1/2")
    expect(prompt).toContain("Target indication?")
    expect(prompt).toContain("Map the regulatory path and clinical evidence gaps.")
    expect(prompt).toContain("Specialist currently in conversation with the user: Sophie (sophie-reg)")
    expect(prompt).toContain("Conversation turns so far: 1")
    expect(prompt).not.toContain("Discovery beat count")
    expect(prompt).not.toContain("Round 1")

    const parsed = parseChairDirective(
      [
        "Thanks — that gives us a clear starting point.",
        "FACT: Asset is Phase 1/2",
        "FACT: Target is pre-IND briefing",
        "OPEN: Which agency division should lead?",
        "NEXT_SPEAKER: sophie-reg, bob-biostats",
        "NEXT_SPEAKER: jenny-md",
      ].join("\n"),
      roster,
    )
    expect(parsed.text).toBe("Thanks — that gives us a clear starting point.")
    expect(parsed.nextSpeaker).toBe("sophie-reg")
    expect(parsed.keepSilent).toBe(false)
    expect(parsed.facts).toEqual(["Asset is Phase 1/2", "Target is pre-IND briefing"])
    expect(parsed.openQuestions).toEqual(["Which agency division should lead?"])
    expect(parsed.readyForWrapup).toBe(false)
    expect(parsed.text).not.toContain("NEXT_SPEAKER")
    expect(parsed.text).not.toContain("FACT")
    expect(parsed.text).not.toContain("OPEN")

    const invalid = parseChairDirective(
      "Got it.\nNEXT_SPEAKER: unknown-agent\nFACT: **CMC stage is Phase 1**",
      roster,
    )
    expect(invalid.text).toBe("Got it.")
    expect(invalid.nextSpeaker).toBeNull()
    expect(invalid.facts).toEqual(["CMC stage is Phase 1"])

    const silent = parseChairDirective(
      "NEXT_SPEAKER: bob-biostats\nKEEP_SILENT: true\nOPEN: CMC release specs",
      roster,
    )
    expect(silent.keepSilent).toBe(true)
    expect(silent.nextSpeaker).toBe("bob-biostats")
    expect(silent.text).toBe("")
    expect(silent.openQuestions).toEqual(["CMC release specs"])

    const chairSpeakFalse = parseChairDirective(
      "Let's stay out of the way.\nCHAIR_SPEAK: false\nNEXT_SPEAKER: sophie-reg",
      roster,
    )
    expect(chairSpeakFalse.keepSilent).toBe(true)
    expect(chairSpeakFalse.text).toBe("Let's stay out of the way.")
    expect(chairSpeakFalse.text).not.toContain("CHAIR_SPEAK")

    const chairSpeakTrue = parseChairDirective("CHAIR_SPEAK: true\nNEXT_SPEAKER: none", roster)
    expect(chairSpeakTrue.keepSilent).toBe(false)

    const wrapup = parseChairDirective(
      [
        "I think we've covered a lot of solid ground for a first draft — do you feel we've covered everything for now?",
        "NEXT_SPEAKER: bob-biostats",
        "READY_FOR_WRAPUP: true",
      ].join("\n"),
      roster,
    )
    expect(wrapup.nextSpeaker).toBeNull()
    expect(wrapup.readyForWrapup).toBe(true)
    expect(wrapup.text).not.toContain("READY_FOR_WRAPUP")

    const omitted = parseChairDirective("Let's keep going.", roster)
    expect(omitted.text).toBe("Let's keep going.")
    expect(omitted.nextSpeaker).toBeNull()
    expect(omitted.keepSilent).toBe(false)
    expect(omitted.readyForWrapup).toBe(false)
  })

  test("builds warm peer discovery specialist prompts with at most one follow-up question", () => {
    const prompt = buildDiscoverySpecialistPrompt({
      mode: "strategy",
      roundType: "kickoff",
      topic: "Phase 1/2 PIND Strategy Review",
      agenda: "Understand FDA history and endpoint plans.",
      specialist: sophie,
      userMessage: "We have a Phase 1/2 asset and want a pre-IND briefing.",
      chairLeadIn: "Let's understand the target indication and regulatory history.",
      priorTurns: [
        createHuddleEntry({
          id: "elena-1",
          role: "specialist",
          agentId: "director",
          speakerName: "Elena",
          text: "Let's understand the target indication and regulatory history.",
          timestamp: 1,
        }),
      ],
      discoveredFacts: ["Asset is Phase 1/2"],
    })
    expect(prompt).toContain("You are Sophie (sophie-reg)")
    expect(prompt).toContain("senior peer specialist")
    expect(prompt).toContain("warm, curious, knowledgeable senior peer")
    expect(prompt).toContain("not an interrogator")
    expect(prompt).toContain("1–2 short, natural spoken sentences")
    expect(prompt).toContain("max ~45 words")
    expect(prompt).toContain("Directly respond to what the user just said or asked")
    expect(prompt).toContain("at most ONE single, clear, conversational follow-up question")
    expect(prompt).toContain("Never stack 2–3 questions")
    expect(prompt).toContain("Do NOT dump a full plan")
    expect(prompt).toContain("read-only Plan mode")
    expect(prompt).toContain("Asset is Phase 1/2")
    expect(prompt).toContain("Elena's lead-in")
    expect(prompt).toContain("Understand FDA history and endpoint plans.")
    expect(prompt).not.toContain("qualifying question")
    expect(prompt).not.toContain("Qualifying question:")
    expect(prompt).not.toContain("3–5 concise spoken sentences")

    const followup = buildDiscoverySpecialistPrompt({
      mode: "mock-ema-sa",
      roundType: "followup",
      topic: "Draft review",
      specialist: marcus,
      userMessage: "Please review the updated Module 3.",
    })
    expect(followup).toContain("changes, open gaps, and comments since the last draft")
    expect(followup).toContain("without re-asking basics")
    expect(followup).toContain("Mock EMA Scientific Advice Rehearsal")
    expect(followup).toContain("CMC Module 3 and OPQ")
  })

  test("builds Elena's wrap-up plan prompt with editable written package sections", () => {
    const prompt = buildWrapUpPlanPrompt({
      mode: "strategy",
      roundType: "kickoff",
      topic: "Phase 1/2 PIND Strategy Review",
      agenda: "Review regulatory path and CMC ask.",
      specialists: roster,
      priorTurns: [
        createHuddleEntry({
          id: "u1",
          role: "user",
          speakerName: "You",
          text: "We want a pre-IND briefing for a Phase 1/2 asset.",
          timestamp: 1,
        }),
      ],
      discoveredFacts: ["Asset is Phase 1/2"],
      openQuestions: ["Confirm CMC release specs"],
    })
    expect(prompt).toContain("You are Elena (director)")
    expect(prompt).toContain("Meeting Summary & Confirmed Facts")
    expect(prompt).toContain("Proposed Action Plan (for Agent Mode)")
    expect(prompt).toContain("Specialist Action Items")
    expect(prompt).toContain("Suggested Next Call Checkpoints")
    expect(prompt).toContain('Reference the Meeting Topic by name ("Phase 1/2 PIND Strategy Review")')
    expect(prompt).toContain("Review regulatory path and CMC ask.")
    expect(prompt).toContain(HUDDLE_ACTION_ITEM_FORMAT)
    expect(prompt).toContain("2-sentence spoken closing summary")
    expect(prompt).toContain("Asset is Phase 1/2")
    expect(prompt).toContain("Confirm CMC release specs")
    const parsed = parseHuddlePromptMessage(prompt)
    expect(parsed).toMatchObject({
      stage: "wrap-up",
      agentId: "director",
      isWrapUp: true,
    })
  })

  test("orchestrates opening and beats one speaker at a time — never all 4 specialists", async () => {
    const executed: string[] = []
    const spoken: string[] = []
    const entries: HuddleTranscriptEntry[] = []
    let id = 0
    const opening = await runChairOpening({
      topic: "Phase 1/2 PIND Strategy Review",
      roster,
      mode: "strategy",
      roundType: "kickoff",
      createId: () => `open-${++id}`,
      executeTurn: async (turn) => {
        executed.push(turn.specialist.id)
        if (turn.specialist.id === "director") {
          return [
            "Hi, thanks so much for setting up the call — I have Sophie, Jenny, Bob, and Marcus here with me today.",
            "Tell us a little about the asset and what you are hoping to achieve with this briefing.",
            "NEXT_SPEAKER: none",
          ].join("\n")
        }
        return "Specialist should not be called during opening."
      },
      speakTurn: async ({ specialist }) => {
        spoken.push(specialist.id)
      },
      onEntry: (entry) => entries.push(entry),
    })
    expect(opening.cancelled).toBe(false)
    expect(opening.error).toBeUndefined()
    expect(opening.nextSpeaker).toBeNull()
    expect(executed).toEqual(["director"])
    expect(spoken).toEqual(["director"])
    expect(entries).toHaveLength(1)
    expect(entries[0]!.text).not.toContain("NEXT_SPEAKER")
    expect(entries[0]!.text).toContain("thanks so much for setting up the call")

    const beatExecuted: string[] = []
    const beatEntries: HuddleTranscriptEntry[] = []
    const facts: string[] = []
    const openQuestions: string[] = []
    let ready = false
    const beat = await runDiscoveryBeat({
      topic: "Phase 1/2 PIND Strategy Review",
      roster,
      mode: "strategy",
      roundType: "kickoff",
      userMessage: "We have a Phase 1/2 asset and want a pre-IND briefing in the US.",
      priorTurns: entries,
      discoveredFacts: [],
      openQuestions: [],
      beatCount: 0,
      createId: () => `beat-${++id}`,
      executeTurn: async (turn) => {
        beatExecuted.push(turn.specialist.id)
        if (turn.specialist.id === "director") {
          return [
            "Great — that gives us a clear starting point for the briefing.",
            "FACT: Asset is Phase 1/2",
            "FACT: Goal is a US pre-IND briefing",
            "OPEN: Which clinical endpoint anchors the package?",
            "NEXT_SPEAKER: sophie-reg",
          ].join("\n")
        }
        expect(turn.prompt).toContain("at most ONE single, clear, conversational follow-up question")
        return "Have you had any prior FDA interaction or feedback on this asset?"
      },
      speakTurn: async () => {},
      onEntry: (entry) => beatEntries.push(entry),
      onFacts: (items) => facts.push(...items),
      onOpenQuestions: (items) => openQuestions.push(...items),
      onReadyForWrapUp: (value) => {
        ready = value
      },
    })
    expect(beat.cancelled).toBe(false)
    expect(beat.error).toBeUndefined()
    // Elena plus exactly ONE called-on specialist — never the full 4-specialist roster.
    expect(beatExecuted).toEqual(["director", "sophie-reg"])
    expect(beatExecuted).not.toContain("jenny-md")
    expect(beatExecuted).not.toContain("bob-biostats")
    expect(beatExecuted).not.toContain("marcus-cmc")
    expect(beat.nextSpeaker).toBe("sophie-reg")
    expect(beatEntries.map((entry) => entry.agentId)).toEqual(["director", "sophie-reg"])
    expect(beatEntries[0]!.text).toBe("Great — that gives us a clear starting point for the briefing.")
    expect(beatEntries[1]!.text).toContain("prior FDA interaction")
    expect(beat.facts).toEqual(["Asset is Phase 1/2", "Goal is a US pre-IND briefing"])
    expect(facts).toEqual(["Asset is Phase 1/2", "Goal is a US pre-IND briefing"])
    expect(openQuestions).toEqual(["Which clinical endpoint anchors the package?"])
    expect(ready).toBe(false)

    const wrapExecuted: string[] = []
    const wrapReady: boolean[] = []
    const confirm = await runDiscoveryBeat({
      topic: "Phase 1/2 PIND Strategy Review",
      roster,
      mode: "strategy",
      roundType: "kickoff",
      userMessage: "That covers everything we need for now.",
      priorTurns: [...entries, ...beatEntries],
      discoveredFacts: beat.facts,
      openQuestions: beat.openQuestions,
      beatCount: 1,
      createId: () => `beat-${++id}`,
      executeTurn: async (turn) => {
        wrapExecuted.push(turn.specialist.id)
        if (turn.specialist.id === "director") {
          return [
            "I think we've covered a lot of solid ground for a first draft — do you feel we've covered everything for now so we can put together the written actions for your review?",
            "FACT: Primary endpoint is overall survival",
            "NEXT_SPEAKER: none",
            "READY_FOR_WRAPUP: true",
          ].join("\n")
        }
        throw new Error("No specialist should be called when wrapping up.")
      },
      speakTurn: async () => {},
      onReadyForWrapUp: (value) => wrapReady.push(value),
    })
    expect(confirm.error).toBeUndefined()
    expect(wrapExecuted).toEqual(["director"])
    expect(confirm.readyForWrapup).toBe(true)
    expect(wrapReady).toEqual([true])
    expect(confirm.directive.text).toContain("covered everything for now")
    expect(confirm.directive.text).not.toContain("READY_FOR_WRAPUP")

    const planEntries: HuddleTranscriptEntry[] = []
    let planId = 0
    const plan = await runWrapUpPlan({
      topic: "Phase 1/2 PIND Strategy Review",
      roster,
      mode: "strategy",
      roundType: "kickoff",
      priorTurns: [...entries, ...beatEntries, ...confirm.entries],
      discoveredFacts: [...beat.facts, "Primary endpoint is overall survival"],
      openQuestions: beat.openQuestions,
      createId: () => `plan-${++planId}`,
      executeTurn: async (turn) => {
        expect(turn.isWrapUp).toBe(true)
        expect(turn.prompt).toContain("Proposed Action Plan (for Agent Mode)")
        return [
          "We have enough for a focused first draft, and the team will regroup on the key clinical and CMC checkpoints.",
          "",
          "## Meeting Summary & Confirmed Facts",
          "- Phase 1/2 asset targeting a US pre-IND briefing.",
          "",
          "## Proposed Action Plan (for Agent Mode)",
          "1. Draft the clinical overview and endpoint rationale.",
          "2. Add a concise Module 3 gap summary.",
          "",
          "## Specialist Action Items",
          "- **[bob-biostats | High]** Draft endpoint estimand — Pre-specify the overall survival analysis.",
          "",
          "## Suggested Next Call Checkpoints",
          "- Review the endpoint estimand and sensitivity plan.",
          "- Confirm CMC release specifications.",
        ].join("\n")
      },
      speakTurn: async () => {},
      onEntry: (entry) => planEntries.push(entry),
    })
    expect(plan.error).toBeUndefined()
    expect(plan.wrapUpPlan).toContain("Proposed Action Plan (for Agent Mode)")
    expect(planEntries).toHaveLength(1)
    expect(planEntries[0]!.agentId).toBe("director")
  })

  test("supports silent specialist back-and-forth via KEEP_SILENT or CHAIR_SPEAK without Elena cutting in", async () => {
    const executed: string[] = []
    const spoken: string[] = []
    const entries: HuddleTranscriptEntry[] = []
    const facts: string[] = []
    let id = 0
    const beat = await runDiscoveryBeat({
      topic: "Phase 1/2 PIND Strategy Review",
      roster,
      userMessage: "Yes, we saw an FDA Type C meeting last year with no major CMC objections.",
      activeSpecialistId: "bob-biostats",
      priorTurns: [
        createHuddleEntry({
          id: "bob-prev",
          role: "specialist",
          agentId: "bob-biostats",
          speakerName: "Bob",
          text: "How confident are you in the overall survival assumption?",
          timestamp: 1,
        }),
      ],
      discoveredFacts: ["Asset is Phase 1/2"],
      openQuestions: [],
      beatCount: 2,
      createId: () => `silent-${++id}`,
      executeTurn: async (turn) => {
        executed.push(turn.specialist.id)
        if (turn.specialist.id === "director") {
          return [
            "FACT: Prior FDA Type C meeting completed",
            "NEXT_SPEAKER: bob-biostats",
            "KEEP_SILENT: true",
          ].join("\n")
        }
        return "That helps a lot — should we pre-specify a sensitivity analysis around that overall survival assumption?"
      },
      speakTurn: async ({ specialist }) => {
        spoken.push(specialist.id)
      },
      onEntry: (entry) => entries.push(entry),
      onFacts: (items) => facts.push(...items),
    })
    expect(beat.error).toBeUndefined()
    expect(beat.directive.keepSilent).toBe(true)
    expect(executed).toEqual(["director", "bob-biostats"])
    expect(spoken).toEqual(["bob-biostats"])
    expect(entries.map((entry) => entry.agentId)).toEqual(["bob-biostats"])
    expect(entries[0]!.text).toContain("sensitivity analysis")
    expect(facts).toEqual(["Prior FDA Type C meeting completed"])
    expect(beat.facts).toEqual(["Asset is Phase 1/2", "Prior FDA Type C meeting completed"])

    // Without an explicit NEXT_SPEAKER, KEEP_SILENT continues the current specialist.
    const executedAgain: string[] = []
    const entriesAgain: HuddleTranscriptEntry[] = []
    const followup = await runDiscoveryBeat({
      topic: "Phase 1/2 PIND Strategy Review",
      roster,
      userMessage: "Let's say yes to the sensitivity analysis.",
      activeSpecialistId: "bob-biostats",
      beatCount: 3,
      createId: () => `silent-${++id}`,
      executeTurn: async (turn) => {
        executedAgain.push(turn.specialist.id)
        if (turn.specialist.id === "director") {
          return "Got it.\nKEEP_SILENT: true\nNEXT_SPEAKER: none"
        }
        return "Great — I'll note that and we can move to the next clinical question."
      },
      speakTurn: async ({ specialist }) => {
        spoken.push(specialist.id)
      },
      onEntry: (entry) => entriesAgain.push(entry),
    })
    expect(followup.error).toBeUndefined()
    expect(executedAgain).toEqual(["director", "bob-biostats"])
    expect(entriesAgain.map((entry) => entry.agentId)).toEqual(["bob-biostats"])
  })

  test("includes topic, agenda, confirmed facts, proposed plan, and next-call checkpoints in minutes", () => {
    const wrapUpPlan = [
      "We have enough for a focused first draft.",
      "",
      "## Meeting Summary & Confirmed Facts",
      "- Phase 1/2 asset.",
      "",
      "## Proposed Action Plan (for Agent Mode)",
      "1. Draft the clinical overview.",
      "",
      "## Specialist Action Items",
      "- **[bob-biostats | High]** Draft endpoint estimand — Pre-specify the overall survival analysis.",
      "",
      "## Suggested Next Call Checkpoints",
      "- Review the endpoint estimand on the next call.",
    ].join("\n")
    const markdown = formatHuddleMinutesMarkdown({
      mode: "strategy",
      roundType: "followup",
      topic: "IND-enabling studies PEG IGF-1 in DMD",
      agenda: "Confirm regulatory path and CMC plan.",
      participants: ["director", "sophie-reg", "bob-biostats"],
      entries: [
        createHuddleEntry({
          id: "elena-1",
          role: "specialist",
          agentId: "director",
          speakerName: "Elena",
          text: "Let's review the updated draft.",
          timestamp: Date.UTC(2026, 0, 1, 9, 0),
        }),
      ],
      actionItems: parseSpecialistActionItems(
        "- **[bob-biostats | High]** Draft endpoint estimand — Pre-specify the overall survival analysis.",
      ),
      discoveredFacts: ["Asset is Phase 1/2", "Primary endpoint is overall survival"],
      openQuestions: ["Confirm CMC release specifications"],
      wrapUpPlan,
    })
    expect(markdown).toContain("# Team Meeting Minutes — IND-enabling studies PEG IGF-1 in DMD")
    expect(markdown).toContain("- **Meeting Topic:** IND-enabling studies PEG IGF-1 in DMD")
    expect(markdown).toContain("- **Brief Agenda / Overview:** Confirm regulatory path and CMC plan.")
    expect(markdown).not.toContain("Team Huddle")
    expect(markdown).toContain("## Meeting Summary & Confirmed Facts")
    expect(markdown).toContain("- Asset is Phase 1/2")
    expect(markdown).toContain("- Primary endpoint is overall survival")
    expect(markdown).toContain("## Open Unknowns")
    expect(markdown).toContain("- Confirm CMC release specifications")
    expect(markdown).toContain("## Proposed Action Plan (for Agent Mode)")
    expect(markdown).toContain("1. Draft the clinical overview.")
    expect(markdown).toContain("## Specialist Action Items")
    expect(markdown).toContain(
      "- **Bob (Biostatistician) | High** Draft endpoint estimand — Pre-specify the overall survival analysis.",
    )
    expect(markdown).toContain("## Suggested Next Call Checkpoints")
    expect(markdown).toContain("- Review the endpoint estimand on the next call.")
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

describe("huddle control directive hygiene and direct addressing", () => {
  const roster = ["sophie-reg", "jenny-md", "bob-biostats", "marcus-cmc"] as const

  test("parses FACT, OPEN, DECISION, ACTION, and NEXT_SPEAKER case-insensitively on lines and inline", () => {
    const parsed = parseChairDirective(
      [
        "We should confirm the CMC plan first. fact: CMC is Phase 1",
        "OPEN: Which stability package anchors Module 3?",
        "decision: Use the overall survival endpoint",
        "ACTION: Confirm Module 3 stability summary",
        "next_speaker: sophie-reg",
      ].join("\n"),
      roster,
    )
    expect(parsed.text).toBe("We should confirm the CMC plan first.")
    expect(parsed.facts).toEqual(["CMC is Phase 1"])
    expect(parsed.openQuestions).toEqual(["Which stability package anchors Module 3?"])
    expect(parsed.decisions).toEqual(["Use the overall survival endpoint"])
    expect(parsed.actions).toEqual(["Confirm Module 3 stability summary"])
    expect(parsed.nextSpeaker).toBe("sophie-reg")
    expect(parsed.nextSpeakerExplicit).toBe(true)
    for (const tag of ["fact:", "open:", "decision:", "action:", "next_speaker:"]) {
      expect(parsed.text.toLowerCase()).not.toContain(tag)
    }

    const inline = parseChairDirective(
      "Thanks, that helps. FACT: Asset is PEG IGF-1 OPEN: CMC release specs DECISION: Move to Type C ACTION: Draft briefing NEXT_SPEAKER: none",
      roster,
    )
    expect(inline.text).toBe("Thanks, that helps.")
    expect(inline.facts).toEqual(["Asset is PEG IGF-1"])
    expect(inline.openQuestions).toEqual(["CMC release specs"])
    expect(inline.decisions).toEqual(["Move to Type C"])
    expect(inline.actions).toEqual(["Draft briefing"])
    expect(inline.nextSpeaker).toBeNull()
    expect(inline.nextSpeakerExplicit).toBe(true)
    expect(stripHuddleControlDirectives("Clean prose.\nFACT: Hidden\nNEXT_SPEAKER: none")).toBe("Clean prose.")
  })

  test("specialist replies update internal state while entries and TTS stay clean", async () => {
    const executed: string[] = []
    const entries: HuddleTranscriptEntry[] = []
    const facts: string[] = []
    const openQuestions: string[] = []
    const actionItems: string[] = []
    const beat = await runDiscoveryBeat({
      topic: "Phase 1/2 PIND Strategy Review",
      roster,
      userMessage: "Marcus, what do you think?",
      createId: () => "clean-tag-entry",
      executeTurn: async (turn) => {
        executed.push(turn.specialist.id)
        return [
          "Let's lock the CMC plan first.",
          "FACT: CMC is Phase 1",
          "OPEN: Stability package",
          "DECISION: Use Module 3",
          "ACTION: Confirm stability summary",
          "NEXT_SPEAKER: none",
        ].join("\n")
      },
      onEntry: (entry) => entries.push(entry),
      onFacts: (items) => facts.push(...items),
      onOpenQuestions: (items) => openQuestions.push(...items),
      onActionItems: (items) => actionItems.push(...items.map((item) => item.title)),
    })
    expect(beat.error).toBeUndefined()
    expect(executed).toEqual(["marcus-cmc"])
    expect(entries).toHaveLength(1)
    expect(entries[0]!.text).toBe("Let's lock the CMC plan first.")
    expect(beat.facts).toEqual(["CMC is Phase 1", "Use Module 3"])
    expect(facts).toEqual(["CMC is Phase 1", "Use Module 3"])
    expect(openQuestions).toEqual(["Stability package"])
    expect(actionItems).toContain("Confirm stability summary")
    expect(beat.nextSpeaker).toBeNull()
    for (const text of [entries[0]!.text, beat.directive.text, beat.actionItems.map((item) => item.title).join(" ")]) {
      expect(text).not.toMatch(/FACT:|OPEN:|DECISION:|ACTION:|NEXT_SPEAKER:/i)
    }
  })

  test("specialist NEXT_SPEAKER handoff chains to another active specialist and keeps prose clean", async () => {
    const executed: string[] = []
    const entries: HuddleTranscriptEntry[] = []
    const beat = await runDiscoveryBeat({
      topic: "Phase 1/2 PIND Strategy Review",
      roster,
      userMessage: "Marcus, what do you think?",
      createId: (() => {
        let id = 0
        return () => `handoff-${++id}`
      })(),
      executeTurn: async (turn) => {
        executed.push(turn.specialist.id)
        if (turn.specialist.id === "marcus-cmc") {
          return "CMC is on track.\nFACT: Module 3 ready\nNEXT_SPEAKER: sophie-reg"
        }
        return "Sophie agrees on the regulatory path."
      },
      onEntry: (entry) => entries.push(entry),
    })
    expect(beat.error).toBeUndefined()
    expect(executed).toEqual(["marcus-cmc", "sophie-reg"])
    expect(entries.map((entry) => entry.agentId)).toEqual(["marcus-cmc", "sophie-reg"])
    expect(entries[0]!.text).toBe("CMC is on track.")
    expect(entries[1]!.text).toBe("Sophie agrees on the regulatory path.")
    expect(beat.nextSpeaker).toBe("sophie-reg")
    expect(entries.map((entry) => entry.text).join(" ")).not.toContain("NEXT_SPEAKER")
  })

  test("detects direct specialist addressees with STT variants, speaker-room filtering, and Elena fallback", () => {
    const active = ["director", ...roster] as const
    expect(detectDirectAddressee("Marcus, what do you think?", active)).toBe("marcus-cmc")
    expect(detectDirectAddressee("what do you think so fee?", active)).toBe("sophie-reg")
    expect(detectDirectAddressee("Sofy, can you clarify?", active)).toBe("sophie-reg")
    expect(detectDirectAddressee("Elena, what should we do next?", active)).toBe("director")
    expect(detectDirectAddressee("What do you think?", active)).toBeNull()
    expect(detectDirectAddressee("Hannah, what do you think?", active)).toBeNull()
    expect(detectDirectAddressee("Marcus and Sophie, what do you think?", active)).toBeNull()
    expect(detectDirectAddressee("Elena, what does Marcus think?", active)).toBeNull()
  })

  test("routes direct specialist questions straight to the addressed speaker and keeps Elena for unaddressed or Elena turns", async () => {
    async function firstSpeaker(message: string) {
      const executed: string[] = []
      await runDiscoveryBeat({
        topic: "Phase 1/2 PIND Strategy Review",
        roster,
        userMessage: message,
        executeTurn: async (turn) => {
          executed.push(turn.specialist.id)
          return "Short reply."
        },
      })
      return executed
    }
    expect(await firstSpeaker("Marcus, what do you think?")).toEqual(["marcus-cmc"])
    expect(await firstSpeaker("what do you think so fee?")).toEqual(["sophie-reg"])
    expect(await firstSpeaker("Elena, what should we do next?")).toEqual(["director"])
    expect(await firstSpeaker("We have a Phase 1 asset and want a pre-IND briefing.")).toEqual([
      "director",
    ])
    expect(await firstSpeaker("Hannah, what do you think?")).toEqual(["director"])
  })

  test("prefetches the next speaker's LLM reply while the current speaker is still playing TTS", async () => {
    type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void }
    const deferred = <T,>(): Deferred<T> => {
      let resolve!: (value: T) => void
      const promise = new Promise<T>((res) => {
        resolve = res
      })
      return { promise, resolve }
    }
    const waitFor = async (condition: () => boolean) => {
      const started = Date.now()
      while (!condition()) {
        if (Date.now() - started > 2000) throw new Error("timed out waiting for huddle prefetch")
        await new Promise((resolve) => setTimeout(resolve, 1))
      }
    }
    const executed: string[] = []
    const entries: string[] = []
    const spoken: string[] = []
    const llm = new Map<string, Deferred<string>>()
    const speech = new Map<string, Deferred<void>>()
    let id = 0
    const beatPromise = runDiscoveryBeat({
      topic: "Phase 1/2 PIND Strategy Review",
      roster,
      userMessage: "We have a Phase 1 program.",
      createId: () => `prefetch-${++id}`,
      executeTurn: async (turn) => {
        executed.push(turn.specialist.id)
        const pending = deferred<string>()
        llm.set(turn.specialist.id, pending)
        return await pending.promise
      },
      speakTurn: async ({ specialist }) => {
        spoken.push(`start:${specialist.id}`)
        const pending = deferred<void>()
        speech.set(specialist.id, pending)
        await pending.promise
        spoken.push(`end:${specialist.id}`)
      },
      onEntry: (entry) => entries.push(entry.agentId!),
    })

    await waitFor(() => executed.includes("director"))
    llm.get("director")!.resolve("Thanks — let's bring in Marcus.\nNEXT_SPEAKER: marcus-cmc")
    await waitFor(() => spoken.includes("start:director") && executed.includes("marcus-cmc"))
    // Marcus's request has already started while Elena is still speaking, but his reply is buffered.
    expect(entries).toEqual(["director"])
    expect(spoken).toEqual(["start:director"])
    llm.get("marcus-cmc")!.resolve("What is in the Module 3 package?\nNEXT_SPEAKER: sophie-reg")
    speech.get("director")!.resolve()
    await waitFor(() => spoken.includes("start:marcus-cmc"))
    expect(entries).toEqual(["director", "marcus-cmc"])
    await waitFor(() => executed.includes("sophie-reg"))
    expect(entries).toEqual(["director", "marcus-cmc"])
    llm.get("sophie-reg")!.resolve("Sophie will cover the regulatory path.")
    speech.get("marcus-cmc")!.resolve()
    await waitFor(() => spoken.includes("start:sophie-reg"))
    expect(entries).toEqual(["director", "marcus-cmc", "sophie-reg"])
    speech.get("sophie-reg")!.resolve()
    const result = await beatPromise
    expect(result.cancelled).toBe(false)
    expect(result.error).toBeUndefined()
    expect(executed).toEqual(["director", "marcus-cmc", "sophie-reg"])
    expect(spoken).toEqual([
      "start:director",
      "end:director",
      "start:marcus-cmc",
      "end:marcus-cmc",
      "start:sophie-reg",
      "end:sophie-reg",
    ])
  })

  test("aborts and discards a prefetched reply when the turn is interrupted", async () => {
    type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void }
    const deferred = <T,>(): Deferred<T> => {
      let resolve!: (value: T) => void
      const promise = new Promise<T>((res) => {
        resolve = res
      })
      return { promise, resolve }
    }
    const waitFor = async (condition: () => boolean) => {
      const started = Date.now()
      while (!condition()) {
        if (Date.now() - started > 2000) throw new Error("timed out waiting for huddle abort")
        await new Promise((resolve) => setTimeout(resolve, 1))
      }
    }
    const abort = new AbortController()
    const executed: string[] = []
    const entries: string[] = []
    const signals = new Map<string, AbortSignal>()
    const directorLlm = deferred<string>()
    const marcusLlm = deferred<string>()
    const directorSpeech = deferred<void>()
    const beatPromise = runDiscoveryBeat({
      topic: "Phase 1/2 PIND Strategy Review",
      roster,
      userMessage: "We have a Phase 1 program.",
      signal: abort.signal,
      createId: () => "abort-entry",
      executeTurn: async (turn) => {
        executed.push(turn.specialist.id)
        if (turn.signal) signals.set(turn.specialist.id, turn.signal)
        return await (turn.specialist.id === "director" ? directorLlm.promise : marcusLlm.promise)
      },
      speakTurn: async ({ specialist }) => {
        if (specialist.id === "director") await directorSpeech.promise
      },
      onEntry: (entry) => entries.push(entry.agentId!),
    })
    directorLlm.resolve("Thanks — let's bring in Marcus.\nNEXT_SPEAKER: marcus-cmc")
    await waitFor(() => executed.includes("marcus-cmc"))
    expect(entries).toEqual(["director"])
    abort.abort()
    expect(signals.get("marcus-cmc")?.aborted).toBe(true)
    // A stale prefetched reply resolving after the interruption must never be displayed.
    marcusLlm.resolve("Stale prefetched reply.\nNEXT_SPEAKER: sophie-reg")
    directorSpeech.resolve()
    const result = await beatPromise
    expect(result.cancelled).toBe(true)
    expect(entries).toEqual(["director"])
    expect(result.entries.map((entry) => entry.agentId)).toEqual(["director"])
    expect(executed).not.toContain("sophie-reg")
  })
})

describe("VT4.10 direct discipline routing, minutes dedupe, and literature actions", () => {
  const roster = ["sophie-reg", "jenny-md", "bob-biostats", "marcus-cmc"] as const

  test("routes an unaddressed CMC question straight to Marcus without an Elena handoff", async () => {
    const executed: string[] = []
    const beat = await runDiscoveryBeat({
      topic: "PIND 172578 CMC strategy",
      roster,
      userMessage:
        "we looked at Roche's process and yields are very low in E. coli refolding and PEGylation",
      createId: (() => {
        let id = 0
        return () => `topic-${++id}`
      })(),
      executeTurn: async (turn) => {
        executed.push(turn.specialist.id)
        return "Let's review the upstream yield and refolding conditions first."
      },
      onEntry: () => {},
    })
    expect(beat.error).toBeUndefined()
    expect(executed).toEqual(["marcus-cmc"])
    expect(beat.entries.map((entry) => entry.agentId)).toEqual(["marcus-cmc"])
    expect(beat.entries[0]!.text).toContain("upstream yield")
  })

  test("keeps Elena for direct Elena address, cross-functional messages, and inactive/unknown specialists", async () => {
    async function firstSpeaker(message: string) {
      const executed: string[] = []
      await runDiscoveryBeat({
        topic: "PIND 172578 strategy",
        roster,
        userMessage: message,
        executeTurn: async (turn) => {
          executed.push(turn.specialist.id)
          return "Short reply."
        },
      })
      return executed
    }
    expect(await firstSpeaker("Elena, what about the CMC process and E. coli yield?")).toEqual([
      "director",
    ])
    expect(
      await firstSpeaker(
        "We need to align CMC stability, the FDA regulatory pathway, and the clinical endpoint.",
      ),
    ).toEqual(["director"])
    expect(await firstSpeaker("What does PK/PD exposure and dosing look like?")).toEqual(["director"])
  })

  test("instructs specialists to emit ACTION for live literature or abstract requests", () => {
    const prompt = buildDiscoverySpecialistPrompt({
      topic: "PIND 172578 strategy",
      specialist: getVirtualTeamMember("sophie-reg")!,
      userMessage: "Can you pull the latest congress abstracts on PEGylation?",
    })
    expect(prompt).toContain("do not promise to pull it mid-call")
    expect(prompt).toContain("ACTION: <specific literature or abstract request>")
  })

  test("deduplicates confirmed facts and open unknowns in exported minutes", () => {
    const markdown = formatHuddleMinutesMarkdown({
      mode: "strategy",
      roundType: "kickoff",
      topic: "PIND 172578",
      participants: ["director", "sophie-reg"],
      entries: [],
      actionItems: [],
      discoveredFacts: [
        "Asset is PEG-IGF-1 for DMD",
        "asset is peg igf 1 for dmd.",
        "Goal is IND-enabling studies",
        "Goal is IND enabling studies.",
      ],
      openQuestions: [
        "Which clinical endpoint anchors the package?",
        "which clinical endpoint anchors the package",
        "Confirm CMC release specifications",
      ],
    })
    expect(markdown.match(/Asset is PEG-IGF-1 for DMD/g)).toHaveLength(1)
    expect(markdown).not.toContain("asset is peg igf 1 for dmd")
    expect(markdown.match(/Goal is IND-enabling studies/g)).toHaveLength(1)
    expect(markdown.match(/Which clinical endpoint anchors the package\?/g)).toHaveLength(1)
    expect(markdown).not.toContain("which clinical endpoint anchors the package")
  })
})

describe("VT4.11 minutes cleanup, WRAP_UP_PLAN marker, and streaming turn metadata", () => {
  const roster = ["sophie-reg", "jenny-md", "bob-biostats", "marcus-cmc"] as const

  test("strips internal markers from minutes, avoids duplicate X — X, and replaces raw specialist IDs", () => {
    const entries: HuddleTranscriptEntry[] = [
      createHuddleEntry({
        id: "e1",
        role: "specialist",
        agentId: "marcus-cmc",
        speakerName: "Marcus",
        text: "Build the CTD [[READY_FOR_AGENT]] [[OPEN_DOC: drafts/ctd.pdf]] [[OPEN_AUDIT]] [[WRAP_UP_PLAN]]",
        timestamp: Date.UTC(2026, 0, 1, 9, 0),
      }),
    ]
    const items = parseSpecialistActionItems(
      [
        "- **[marcus-cmc | High]** Build the CTD — Build the CTD",
        "- **[sophie-reg | High]** Confirm strategy — Confirm strategy",
        "- **[director | Medium]** Send plan — Send plan",
      ].join("\n"),
    )
    const markdown = formatHuddleMinutesMarkdown({
      mode: "strategy",
      roundType: "kickoff",
      topic: "PIND 172578",
      participants: ["director", "sophie-reg", "marcus-cmc"],
      entries,
      actionItems: items,
      discoveredFacts: ["Asset is PEG-IGF-1 [[READY_FOR_AGENT]]"],
      openQuestions: ["Confirm CMC release [[OPEN_AUDIT]]"],
      wrapUpPlan: "## Proposed Action Plan (for Agent Mode)\n1. Draft [[OPEN_DOC: drafts/a.pdf]]\n[[WRAP_UP_PLAN]]",
    })
    expect(markdown).not.toContain("[[READY_FOR_AGENT]]")
    expect(markdown).not.toContain("[[OPEN_DOC")
    expect(markdown).not.toContain("[[OPEN_AUDIT]]")
    expect(markdown).not.toContain("[[WRAP_UP_PLAN]]")
    expect(markdown).not.toContain("Build the CTD — Build the CTD")
    expect(markdown).not.toContain("Confirm strategy — Confirm strategy")
    expect(markdown).not.toContain("Send plan — Send plan")
    const actionSection = markdown.split("## Specialist Action Items")[1] ?? ""
    expect(actionSection.match(/Build the CTD/g)).toHaveLength(1)
    expect(markdown).toContain("- **Marcus (CMC & Biopharm) | High** Build the CTD")
    expect(markdown).toContain("- **Sophie (Regulatory Affairs) | High** Confirm strategy")
    expect(markdown).toContain("- **Elena (Project Director) | Medium** Send plan")
    for (const rawId of ["marcus-cmc", "sophie-reg", "director", "jenny-md", "bob-biostats"]) {
      expect(markdown).not.toContain(rawId)
    }
    expect(markdown).toContain("Marcus (CMC & Biopharm)")
  })

  test("detects and strips WRAP_UP_PLAN and auto-triggers only once per turn", () => {
    expect(WRAP_UP_PLAN_MARKER).toBe("[[WRAP_UP_PLAN]]")
    expect(hasWrapUpPlanMarker("We can write that up. [[WRAP_UP_PLAN]]")).toBe(true)
    for (const spaced of ["[ [WRAP_UP_PLAN] ]", "[[ WRAP_UP_PLAN ]]", "[[ WRAP_UP_PLAN ] ]"]) {
      expect(hasWrapUpPlanMarker(`We can write that up. ${spaced}`)).toBe(true)
      expect(stripWrapUpPlanMarker(`We can write that up. ${spaced}`).trim()).toBe(
        "We can write that up.",
      )
    }
    expect(hasWrapUpPlanMarker("We can write that up.")).toBe(false)
    expect(stripWrapUpPlanMarker("We can write that up. [[WRAP_UP_PLAN]]").trim()).toBe(
      "We can write that up.",
    )
    const directive = parseChairDirective(
      "I'll put the written action plan together now.\n[[WRAP_UP_PLAN]]",
      roster,
    )
    expect(directive.text).toBe("I'll put the written action plan together now.")
    expect(directive.wrapUpPlanRequested).toBe(true)
    expect(directive.text).not.toContain("WRAP_UP_PLAN")

    const trigger = createWrapUpPlanAutoTrigger()
    expect(trigger.claim("turn-1")).toBe(true)
    expect(trigger.claim("turn-1")).toBe(false)
    expect(trigger.claim("turn-2")).toBe(true)
    trigger.reset("turn-2")
    expect(trigger.claim("turn-2")).toBe(true)
  })

  test("instructs structured discovery rhythm and optional WRAP_UP_PLAN on explicit confirmation", async () => {
    const prompt = buildChairRoutingPrompt({
      topic: "PIND 172578 strategy",
      specialists: roster,
      userMessage: "I'm good for now — go ahead make an action plan.",
    })
    expect(prompt).toContain("3–5 focused qualifying questions")
    expect(prompt).toContain("goal/context, current data/status, key constraint, and immediate deliverable")
    expect(prompt).toContain("[[WRAP_UP_PLAN]]")
    expect(prompt).toContain("explicitly confirms")
    expect(prompt).toContain("1–2 crisp sentences")

    const specialistPrompt = buildDiscoverySpecialistPrompt({
      topic: "PIND 172578 strategy",
      specialist: getVirtualTeamMember("sophie-reg")!,
      userMessage: "What should we do next?",
    })
    expect(specialistPrompt).toContain("Keep live Team Meeting spoken turns tight: 1–2 crisp sentences")

    const entries: HuddleTranscriptEntry[] = []
    const beat = await runDiscoveryBeat({
      topic: "PIND 172578 strategy",
      roster,
      userMessage: "I'm good for now — go ahead make an action plan.",
      executeTurn: async () => "I'll put the written action plan together now.\n[[WRAP_UP_PLAN]]",
      onEntry: (entry) => entries.push(entry),
    })
    expect(beat.wrapUpPlanRequested).toBe(true)
    expect(entries[0]!.text).toBe("I'll put the written action plan together now.")
    expect(entries[0]!.text).not.toContain("WRAP_UP_PLAN")
  })

  test("marks active turns for streaming speech and prefetched follow-ups as non-streaming", async () => {
    const seen: Array<{ agent: string; streamSpeech?: boolean; speechKey?: string }> = []
    const beats = await runDiscoveryBeat({
      topic: "PIND 172578 strategy",
      roster,
      userMessage: "We have a Phase 1/2 asset and want a pre-IND briefing.",
      createId: (() => {
        let id = 0
        return () => `stream-${++id}`
      })(),
      executeTurn: async (turn) => {
        seen.push({
          agent: turn.specialist.id,
          streamSpeech: turn.streamSpeech,
          speechKey: turn.speechKey,
        })
        if (turn.specialist.id === "director") {
          return "Let's bring in Marcus.\nNEXT_SPEAKER: marcus-cmc"
        }
        return "What is your current CMC process?"
      },
      speakTurn: async () => {},
    })
    expect(beats.error).toBeUndefined()
    expect(seen.map((item) => item.agent)).toEqual(["director", "marcus-cmc"])
    expect(seen[0]!.streamSpeech).toBe(true)
    expect(seen[1]!.streamSpeech).toBe(false)
    expect(seen[0]!.speechKey).toBeTruthy()
    expect(seen[1]!.speechKey).toBeTruthy()
    expect(seen[0]!.speechKey).not.toBe(seen[1]!.speechKey)
  })
})
