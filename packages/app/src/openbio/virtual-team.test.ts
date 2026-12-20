import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import {
  applyConsultRouting,
  buildConsultRoutingPreamble,
  formatConsultChipLabel,
  formatConsultLabel,
  getVirtualTeamMember,
  getVirtualTeamMembers,
  normalizeConsult,
  VIRTUAL_TEAM_MEMBERS,
  type VirtualTeamId,
} from "./virtual-team"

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
    expect(config.agent?.director).toMatchObject({ mode: "all", model: "opencode-go/glm-5.3" })
    for (const id of agentIds.filter((id) => id !== "director")) {
      expect(config.agent?.[id]).toMatchObject({ mode: "subagent", model: "opencode-go/glm-5.3" })
    }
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
      "Consulting: Bob · Biostatistician (via Elena) · read-only",
    )
    expect(
      formatConsultChipLabel({ kind: "specialists", ids: ["sophie-reg", "jenny-md", "bob-biostats"] }),
    ).toBe("Consulting: Sophie, Jenny MD, Bob (via Elena) · read-only")
    expect(formatConsultLabel(null)).toBe("")
  })

  test("builds structured director, single-specialist, and multi-specialist routing preambles", () => {
    const direct = buildConsultRoutingPreamble({ kind: "director" })
    expect(direct).toContain("Requested lead: Elena (director)")
    expect(direct).toContain("Answer directly or coordinate freely")
    expect(direct).toContain("Send to Agent")

    const single = buildConsultRoutingPreamble({ kind: "specialists", ids: ["bob-biostats"] })
    expect(single).toContain("Requested specialist: Bob (bob-biostats)")
    expect(single).toContain("Delegate this request specifically to bob-biostats")
    expect(single).toContain("Send to Agent")

    const multi = buildConsultRoutingPreamble({
      kind: "specialists",
      ids: ["sophie-reg", "jenny-md", "bob-biostats"],
    })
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
    for (const member of VIRTUAL_TEAM_MEMBERS) {
      if (!member.photoSrc) continue
      expect(member.photoSrc).toMatch(/^(\/|\.\/|\.\.\/|data:image\/|blob:)/)
    }
  })
})
