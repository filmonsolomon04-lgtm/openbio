import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync, statSync } from "node:fs"
import { nextAdoptedPair, sessionPairCategory } from "./pair"
import {
  applyConsultRouting,
  buildConsultRoutingPreamble,
  consultRoutingAgent,
  directConsultAgentId,
  formatConsultChipLabel,
  formatConsultLabel,
  formatConsultRecipientLabel,
  getVirtualTeamMember,
  getVirtualTeamMembers,
  isDirectConsultSpecialist,
  isPlanFamilyAgent,
  isVirtualTeamAgent,
  normalizeConsult,
  parseVirtualTeamConsultMessage,
  VIRTUAL_TEAM_DISCLAIMER,
  VIRTUAL_TEAM_MEMBERS,
  type VirtualTeamId,
} from "./virtual-team"

import { resolveLocalPortraitSource } from "./virtual-team-avatar"
import { VIRTUAL_TEAM_PORTRAITS, virtualTeamPortraitSrc } from "./virtual-team-portraits"

const EXPECTED_IDS: VirtualTeamId[] = [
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
]

describe("virtual team registry", () => {
  test("contains the complete 11-role roster in four groups", () => {
    expect(VIRTUAL_TEAM_MEMBERS.map((member) => member.id)).toEqual(EXPECTED_IDS)
    expect(new Set(VIRTUAL_TEAM_MEMBERS.map((member) => member.id)).size).toBe(11)
    expect(VIRTUAL_TEAM_MEMBERS.filter((member) => member.group === "director").map((member) => member.id)).toEqual([
      "director",
    ])
    expect(VIRTUAL_TEAM_MEMBERS.filter((member) => member.group === "core")).toHaveLength(7)
    expect(VIRTUAL_TEAM_MEMBERS.filter((member) => member.group === "review").map((member) => member.id)).toEqual([
      "nadia-qa",
      "victor-redteam",
    ])
    expect(VIRTUAL_TEAM_MEMBERS.filter((member) => member.group === "utility").map((member) => member.id)).toEqual([
      "ectd-publisher",
    ])
  })

  test("agent IDs match all 11 agents in openbio/opencode.jsonc", () => {
    const config = JSON.parse(
      readFileSync(new URL("../../../../openbio/opencode.jsonc", import.meta.url), "utf8"),
    ) as { agent?: Record<string, unknown> }
    const agentIds = VIRTUAL_TEAM_MEMBERS.map((member) => member.id)
    for (const id of agentIds) expect(config.agent?.[id]).toBeDefined()
    expect(config.agent?.director).toMatchObject({ mode: "all", model: "opencode-go/deepseek-v4.1-flash" })
    expect(JSON.stringify(config.agent?.director)).toContain("clarifying questions")
    expect(JSON.stringify(config.agent?.director)).toContain("Do NOT immediately launch parallel")
    expect(JSON.stringify(config.agent?.director)).toContain("Start every reply directly with the substantive answer")
    for (const id of agentIds.filter((id) => id !== "director" && id !== "ectd-publisher")) {
      expect(config.agent?.[id]).toMatchObject({ mode: "all", model: "opencode-go/deepseek-v4.1-flash" })
      expect(JSON.stringify(config.agent?.[id])).toContain("Start every reply directly with the substantive answer")
    }
    expect(config.agent?.["ectd-publisher"]).toMatchObject({ mode: "subagent", model: "opencode-go/deepseek-v4.1-flash" })
  })

  test("classifies Virtual Team and Plan-family agents", () => {
    for (const id of EXPECTED_IDS) {
      expect(isVirtualTeamAgent(id)).toBe(true)
      expect(isPlanFamilyAgent(id)).toBe(true)
      expect(sessionPairCategory(id)).toBe("plan")
    }
    for (const id of EXPECTED_IDS.filter((id) => id !== "director" && id !== "ectd-publisher")) {
      expect(isDirectConsultSpecialist(id)).toBe(true)
      expect(directConsultAgentId({ kind: "specialists", ids: [id] })).toBe(id)
      expect(consultRoutingAgent({ kind: "specialists", ids: [id] })).toBe(id)
    }
    expect(isDirectConsultSpecialist("director")).toBe(false)
    expect(isDirectConsultSpecialist("ectd-publisher")).toBe(false)
    expect(directConsultAgentId({ kind: "specialists", ids: ["ectd-publisher"] })).toBeUndefined()
    expect(consultRoutingAgent({ kind: "specialists", ids: ["ectd-publisher"] })).toBe("director")
    expect(directConsultAgentId({ kind: "specialists", ids: ["sophie-reg", "jenny-md"] })).toBeUndefined()
    expect(consultRoutingAgent({ kind: "specialists", ids: ["sophie-reg", "jenny-md"] })).toBe("director")
    expect(consultRoutingAgent({ kind: "director" })).toBe("director")
    expect(consultRoutingAgent(null)).toBeUndefined()
    expect(isVirtualTeamAgent("plan")).toBe(false)
    expect(isPlanFamilyAgent("plan")).toBe(true)
    expect(sessionPairCategory("plan")).toBe("plan")
    expect(sessionPairCategory("chat")).toBe("chat")
    expect(sessionPairCategory("build")).toBe("agent")
    for (const agent of ["build", "chat", "general", "explore", undefined, ""]) {
      expect(isVirtualTeamAgent(agent)).toBe(false)
      expect(isPlanFamilyAgent(agent)).toBe(false)
    }
  })

  test("keeps fresh Agent pairs isolated while director sessions adopt the Plan slot", () => {
    const previous = { agent: "old-agent", plan: "old-plan", chat: "old-chat" }

    // A brand-new unlinked Agent session starts a fresh pair and clears inherited chat/plan IDs.
    expect(
      nextAdoptedPair({
        sessionID: "new-agent",
        sessionAgent: "build",
        current: previous,
      }),
    ).toEqual({ agent: "new-agent" })

    // A director session restores its existing active pair and moves only the plan slot.
    expect(
      nextAdoptedPair({
        sessionID: "director-session",
        sessionAgent: "director",
        current: previous,
        link: { agent: "agent-session", plan: "old-plan", chat: "chat-session" },
      }),
    ).toEqual({ agent: "agent-session", plan: "director-session", chat: "chat-session" })

    // A corrupt old link that stored director as agent is repaired without ever overwriting agent with director.
    expect(
      nextAdoptedPair({
        sessionID: "director-session",
        sessionAgent: "director",
        current: previous,
        link: { agent: "director-session" },
      }),
    ).toEqual({ plan: "director-session" })
  })

  test("looks up members and normalizes consult selections", () => {
    expect(getVirtualTeamMember("bob-biostats")).toMatchObject({ name: "Bob", title: "Biostatistician" })
    expect(getVirtualTeamMember("missing")).toBeUndefined()
    expect(getVirtualTeamMembers(["bob-biostats", "bob-biostats", "missing", "sophie-reg"]).map((m) => m.id)).toEqual([
      "bob-biostats",
      "sophie-reg",
    ])
    expect(normalizeConsult({ kind: "specialists", ids: ["bob-biostats", "bob-biostats"] })).toEqual({
      kind: "specialists",
      ids: ["bob-biostats"],
    })
    expect(normalizeConsult({ kind: "specialists", ids: [] })).toBeNull()
    expect(normalizeConsult(null)).toBeNull()
  })

  test("formats active consult labels and chip text", () => {
    expect(formatConsultLabel({ kind: "director" })).toBe("Elena · Project Director")
    expect(formatConsultLabel({ kind: "specialists", ids: ["bob-biostats"] })).toBe("Bob · Biostatistician")
    expect(
      formatConsultLabel({ kind: "specialists", ids: ["sophie-reg", "jenny-md", "bob-biostats"] }),
    ).toBe("3 Specialists: Sophie, Jenny MD, Bob")
    expect(formatConsultChipLabel({ kind: "director" })).toBe(
      "Consulting: Elena · Project Director · read-only",
    )
    expect(formatConsultChipLabel({ kind: "specialists", ids: ["bob-biostats"] })).toBe(
      "Consulting: Bob · Biostatistician · read-only",
    )
    expect(formatConsultChipLabel({ kind: "specialists", ids: ["ectd-publisher"] })).toBe(
      "Consulting: eCTD Publisher · Publishing & Layout (via Elena) · read-only",
    )
    expect(
      formatConsultChipLabel({ kind: "specialists", ids: ["sophie-reg", "jenny-md", "bob-biostats"] }),
    ).toBe("Consulting: Sophie, Jenny MD, Bob (via Elena) · read-only")
    expect(formatConsultLabel(null)).toBe("")
    expect(formatConsultRecipientLabel({ kind: "director" })).toBe("To Elena · Project Director")
    expect(formatConsultRecipientLabel({ kind: "specialists", ids: ["bob-biostats"] })).toBe(
      "To Bob · Biostatistician",
    )
    expect(formatConsultRecipientLabel({ kind: "specialists", ids: ["ectd-publisher"] })).toBe(
      "To eCTD Publisher · Publishing & Layout (via Elena)",
    )
    expect(
      formatConsultRecipientLabel({ kind: "specialists", ids: ["sophie-reg", "jenny-md", "bob-biostats"] }),
    ).toBe("To Sophie, Jenny MD, Bob (via Elena)")
  })

  test("parses consult preambles out of user messages without touching ordinary messages", () => {
    const director = parseVirtualTeamConsultMessage(
      applyConsultRouting({ kind: "director" }, "Help me frame the pre-IND plan."),
    )
    expect(director?.consult).toEqual({ kind: "director" })
    expect(director?.body).toBe("Help me frame the pre-IND plan.")

    const single = parseVirtualTeamConsultMessage(
      applyConsultRouting({ kind: "specialists", ids: ["bob-biostats"] }, "Review the SAP."),
    )
    expect(single?.consult).toEqual({ kind: "specialists", ids: ["bob-biostats"] })
    expect(single?.body).toBe("Review the SAP.")

    const multi = parseVirtualTeamConsultMessage(
      applyConsultRouting(
        { kind: "specialists", ids: ["sophie-reg", "jenny-md", "bob-biostats"] },
        "Run a combined review.",
      ),
    )
    expect(multi?.consult).toEqual({ kind: "specialists", ids: ["sophie-reg", "jenny-md", "bob-biostats"] })
    expect(multi?.body).toBe("Run a combined review.")
    expect(JSON.stringify({ director, single, multi })).not.toContain("[Virtual Team Consult]")

    expect(parseVirtualTeamConsultMessage("An ordinary message with [brackets].")).toBeNull()
    expect(parseVirtualTeamConsultMessage("[Virtual Team Consult]\nmalformed")).toBeNull()
  })

  test("builds structured collaborative and explicit-specialist routing preambles", () => {
    const direct = buildConsultRoutingPreamble({ kind: "director" })
    expect(direct).toContain("Requested lead: Elena (director)")
    expect(direct).toContain("respond directly first")
    expect(direct).toContain("clarifying questions")
    expect(direct).toContain("Do NOT immediately launch parallel task subagent calls")
    expect(direct).toContain("Send to Agent")

    const single = buildConsultRoutingPreamble({ kind: "specialists", ids: ["bob-biostats"] })
    expect(single).toContain("Requested specialist: Bob (bob-biostats)")
    expect(single).toContain("You are Bob (bob-biostats)")
    expect(single).not.toContain("You are Elena")
    expect(single).not.toContain("subagent_type")
    expect(single).toContain("Answer the user directly in your own voice")
    expect(single).toContain("Send to Agent")

    const utility = buildConsultRoutingPreamble({ kind: "specialists", ids: ["ectd-publisher"] })
    expect(utility).toContain("You are Elena (director), Project Director")
    expect(utility).toContain('subagent_type "ectd-publisher"')

    const multi = buildConsultRoutingPreamble({
      kind: "specialists",
      ids: ["sophie-reg", "jenny-md", "bob-biostats"],
    })
    expect(multi).toContain("Delegate directly to exactly these specialist IDs")
    expect(multi).toContain("sophie-reg")
    expect(multi).toContain("jenny-md")
    expect(multi).toContain("bob-biostats")
    expect(multi).toContain("attributed section per specialist")
    expect(multi).toContain("Send to Agent")

    expect(applyConsultRouting({ kind: "specialists", ids: ["bob-biostats"] }, "Review the SAP")).toBe(
      `${single}\n\nReview the SAP`,
    )
    expect(applyConsultRouting(null, "Review the SAP")).toBe("Review the SAP")
  })

  test("uses local or inline portraits only", () => {
    expect(VIRTUAL_TEAM_DISCLAIMER).toBe("AI Agent · Draft for Human Review")
    for (const member of VIRTUAL_TEAM_MEMBERS) {
      if (!member.photoSrc) continue
      expect(member.photoSrc).toMatch(/^(\/|\.\/|\.\.\/|data:image\/|blob:)/)
      expect(member.photoSrc).not.toMatch(/^https?:\/\//i)
    }
  })

  test("wires all 10 optimized local webp portraits and keeps eCTD Publisher on its SVG emblem", () => {
    const humanIds = EXPECTED_IDS.filter((id) => id !== "ectd-publisher")
    expect(Object.keys(VIRTUAL_TEAM_PORTRAITS).sort()).toEqual([...humanIds].sort())
    let totalBytes = 0
    for (const id of humanIds) {
      const member = getVirtualTeamMember(id)!
      const photoSrc = member.photoSrc
      expect(member.kind).toBe("human")
      expect(photoSrc).toBeDefined()
      if (!photoSrc) throw new Error(`${id} is missing a local portrait source`)
      expect(photoSrc).not.toMatch(/^https?:\/\//i)
      expect(virtualTeamPortraitSrc(id) ?? "missing").toBe(photoSrc)
      expect((VIRTUAL_TEAM_PORTRAITS as Record<string, string>)[id]).toBe(photoSrc)
      expect(resolveLocalPortraitSource(member)).toBe(photoSrc)
      const portraitPath = new URL(`./assets/portraits/${id}.webp`, import.meta.url)
      expect(existsSync(portraitPath), `${id}.webp exists`).toBe(true)
      const stats = statSync(portraitPath)
      totalBytes += stats.size
      expect(stats.size).toBeGreaterThan(8 * 1024)
      expect(stats.size).toBeLessThan(120 * 1024)
    }
    expect(totalBytes).toBeLessThan(1024 * 1024)

    const publisher = getVirtualTeamMember("ectd-publisher")!
    expect(publisher.kind).toBe("utility")
    expect(publisher.photoSrc).toBeUndefined()
    expect(virtualTeamPortraitSrc("ectd-publisher")).toBeUndefined()
    expect(resolveLocalPortraitSource(publisher, "/local/publisher.webp")).toBeUndefined()
    expect(resolveLocalPortraitSource(publisher, "https://example.com/publisher.webp")).toBeUndefined()

    const sophie = getVirtualTeamMember("sophie-reg")!
    expect(resolveLocalPortraitSource(sophie, "https://example.com/sophie.webp")).toBeUndefined()
    expect(resolveLocalPortraitSource(sophie, "http://example.com/sophie.webp")).toBeUndefined()
    expect(resolveLocalPortraitSource(sophie, "//example.com/sophie.webp")).toBeUndefined()
    expect(resolveLocalPortraitSource(sophie, "/local/sophie.webp")).toBe("/local/sophie.webp")
    expect(resolveLocalPortraitSource(sophie, "data:image/webp;base64,abc")).toBe(
      "data:image/webp;base64,abc",
    )
    expect(resolveLocalPortraitSource(sophie, "blob:local-portrait")).toBe("blob:local-portrait")
  })
})
