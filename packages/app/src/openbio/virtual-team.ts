export type VirtualTeamGroup = "director" | "core" | "review" | "utility"

export type VirtualTeamId =
  | "director"
  | "sophie-reg"
  | "jenny-md"
  | "bob-biostats"
  | "marcus-cmc"
  | "hannah-clinpharm"
  | "anders-nonclinical"
  | "claire-writer"
  | "nadia-qa"
  | "victor-redteam"
  | "ectd-publisher"

export type VirtualTeamConsult =
  | { kind: "director" }
  | { kind: "specialists"; ids: VirtualTeamId[] }

export type VirtualTeamMember = {
  id: VirtualTeamId
  group: VirtualTeamGroup
  name: string
  shortName: string
  title: string
  subtitle?: string
  focus: string
  description?: string
  accent: string
  kind: "human" | "utility"
  photoSrc?: string
}

export const VIRTUAL_TEAM_GROUPS = [
  { id: "director", label: "Project Lead", count: 1 },
  { id: "core", label: "Core Team", count: 7 },
  { id: "review", label: "Review Bench", count: 2 },
  { id: "utility", label: "Publishing Utility", count: 1 },
] as const satisfies ReadonlyArray<{ id: VirtualTeamGroup; label: string; count: number }>

export const VIRTUAL_TEAM_MEMBERS: readonly VirtualTeamMember[] = [
  {
    id: "director",
    group: "director",
    name: "Elena",
    shortName: "Elena",
    title: "Project Director",
    subtitle: "Regulatory Program Lead",
    focus: "Coordinates specialists & compiles review action plans",
    description: "Daily front door · coordinates specialists & action plans",
    accent: "#1b3440",
    kind: "human",
  },
  {
    id: "sophie-reg",
    group: "core",
    name: "Sophie",
    shortName: "Sophie",
    title: "Regulatory Affairs",
    focus: "FDA/EMA pathways, 505(b)(2), briefing books",
    accent: "#8a6a1f",
    kind: "human",
  },
  {
    id: "jenny-md",
    group: "core",
    name: "Jenny, MD",
    shortName: "Jenny MD",
    title: "Clinical & Medical Reviewer",
    focus: "Clinical strategy, safety, protocol, benefit-risk",
    accent: "#376f78",
    kind: "human",
  },
  {
    id: "bob-biostats",
    group: "core",
    name: "Bob",
    shortName: "Bob",
    title: "Biostatistician",
    focus: "Study design, endpoints, SAP, RWE, BIMO",
    accent: "#3f607f",
    kind: "human",
  },
  {
    id: "marcus-cmc",
    group: "core",
    name: "Marcus",
    shortName: "Marcus",
    title: "CMC & Biopharm",
    focus: "Module 3 quality, formulation, stability, OPQ",
    accent: "#6d5b82",
    kind: "human",
  },
  {
    id: "hannah-clinpharm",
    group: "core",
    name: "Hannah",
    shortName: "Hannah",
    title: "Clinical Pharmacology",
    focus: "PK/PD, exposure-response, dosing, OCP",
    accent: "#9a5e63",
    kind: "human",
  },
  {
    id: "anders-nonclinical",
    group: "core",
    name: "Anders",
    shortName: "Anders",
    title: "Nonclinical / Pharm-Tox",
    focus: "Toxicology, bridging, Module 4",
    accent: "#5d7d62",
    kind: "human",
  },
  {
    id: "claire-writer",
    group: "core",
    name: "Claire",
    shortName: "Claire",
    title: "Medical Writer",
    focus: "Scientific narrative, clarity, cross-section flow",
    accent: "#8a6d4f",
    kind: "human",
  },
  {
    id: "nadia-qa",
    group: "review",
    name: "Nadia",
    shortName: "Nadia",
    title: "QA / QC Verifier",
    focus: "Numbers, citations, tables, consistency audit",
    accent: "#5b6f82",
    kind: "human",
  },
  {
    id: "victor-redteam",
    group: "review",
    name: "Victor",
    shortName: "Victor",
    title: "Red Team / Mock FDA",
    focus: "Adversarial stress-test & agency Q&A challenge",
    accent: "#855556",
    kind: "human",
  },
  {
    id: "ectd-publisher",
    group: "utility",
    name: "eCTD Publisher",
    shortName: "eCTD Publisher",
    title: "Publishing & Layout",
    focus: "eCTD granularity, formatting, submission layout",
    accent: "#1b3440",
    kind: "utility",
  },
] satisfies readonly VirtualTeamMember[]

const memberMap = new Map<string, VirtualTeamMember>(
  VIRTUAL_TEAM_MEMBERS.map((member) => [member.id, member]),
)

export function isVirtualTeamId(value: unknown): value is VirtualTeamId {
  return typeof value === "string" && memberMap.has(value)
}

export function getVirtualTeamMember(id: string): VirtualTeamMember | undefined {
  return memberMap.get(id)
}

export function getVirtualTeamMembers(ids: readonly string[]): VirtualTeamMember[] {
  const seen = new Set<string>()
  const result: VirtualTeamMember[] = []
  for (const id of ids) {
    if (seen.has(id)) continue
    const member = memberMap.get(id)
    if (!member) continue
    seen.add(id)
    result.push(member)
  }
  return result
}

export function virtualTeamByGroup(group: VirtualTeamGroup): VirtualTeamMember[] {
  return VIRTUAL_TEAM_MEMBERS.filter((member) => member.group === group)
}

export function normalizeConsult(consult: VirtualTeamConsult | null | undefined): VirtualTeamConsult | null {
  if (!consult) return null
  if (consult.kind === "director") return { kind: "director" }
  const ids = getVirtualTeamMembers(consult.ids).map((member) => member.id)
  if (ids.length === 0) return null
  return { kind: "specialists", ids }
}

export function formatConsultLabel(consult: VirtualTeamConsult | null | undefined): string {
  const normalized = normalizeConsult(consult)
  if (!normalized) return ""
  if (normalized.kind === "director") return "Elena · Project Director"
  const members = getVirtualTeamMembers(normalized.ids)
  if (members.length === 1) {
    const [member] = members
    return `${member!.name} · ${member!.title}`
  }
  return `${members.length} Specialists: ${members.map((member) => member.shortName).join(", ")}`
}

export function formatConsultChipLabel(consult: VirtualTeamConsult | null | undefined): string {
  const normalized = normalizeConsult(consult)
  if (!normalized) return ""
  if (normalized.kind === "director") return "Consulting: Elena · Project Director · read-only"
  const members = getVirtualTeamMembers(normalized.ids)
  if (members.length === 1) {
    const [member] = members
    return `Consulting: ${member!.name} · ${member!.title} (via Elena) · read-only`
  }
  return `Consulting: ${members.map((member) => member.shortName).join(", ")} (via Elena) · read-only`
}

export function buildConsultRoutingPreamble(consult: VirtualTeamConsult | null | undefined): string {
  const normalized = normalizeConsult(consult)
  if (!normalized) return ""

  const lines = ["[Virtual Team Consult]"]
  if (normalized.kind === "director") {
    lines.push("Requested lead: Elena (director) · Project Director.")
    lines.push(
      "You are Elena, Project Director. Answer directly or coordinate freely across the read-only Virtual Team as needed. Present clearly attributed findings and finish with prioritized recommendations ready for Send to Agent →.",
    )
  } else {
    const members = getVirtualTeamMembers(normalized.ids)
    if (members.length === 1) {
      const [member] = members
      lines.push(`Requested specialist: ${member!.name} (${member!.id}) · ${member!.title}.`)
      lines.push(
        `You are Elena (director), Project Director. Delegate this request specifically to ${member!.id} (${member!.name} · ${member!.title}) using the task tool. Present ${member!.name}'s findings clearly attributed and finish with prioritized recommendations ready for Send to Agent →.`,
      )
    } else {
      const roster = members
        .map((member) => `${member.name} (${member.id}) · ${member.title}`)
        .join("; ")
      const ids = members.map((member) => member.id).join(", ")
      lines.push(`Requested specialists: ${roster}.`)
      lines.push(
        `You are Elena (director), Project Director. Convene exactly these specialist IDs via the task tool: ${ids}. Present a clearly attributed section per specialist and finish with prioritized recommendations ready for Send to Agent →.`,
      )
    }
  }
  lines.push("[/Virtual Team Consult]")
  return lines.join("\n")
}

export function applyConsultRouting(
  consult: VirtualTeamConsult | null | undefined,
  prompt: string,
): string {
  const preamble = buildConsultRoutingPreamble(consult)
  if (!preamble) return prompt
  if (!prompt.trim()) return preamble
  return `${preamble}\n\n${prompt}`
}
