import { useNavigate, useParams, useSearchParams } from "@solidjs/router"
import { createEffect, createMemo, createSignal, type Accessor } from "solid-js"
import { useLanguage } from "@/context/language"
import { useLocal } from "@/context/local"
import { useSDK } from "@/context/sdk"
import { useServer } from "@/context/server"
import { useSync } from "@/context/sync"
import { useTabs } from "@/context/tabs"
import { showToast } from "@/utils/toast"
import { isLocalSessionNotFoundError, isSessionNotFoundError } from "@/utils/server-errors"
import { normalizeSessionInfo } from "@/utils/session"
import { sessionHref } from "@/utils/session-route"
import { queuePromptPrefill } from "./handoff"
import {
  DEFAULT_CONSULT_SCOPE,
  readConsult,
  setActiveConsultScope,
} from "./virtual-team-state"
import { consultRoutingAgent, isPlanFamilyAgent } from "./virtual-team"

export type OpenBioMode = "agent" | "plan" | "chat"

export type OpenBioSelectOptions = {
  autoSubmit?: boolean
}

export type SessionPair = {
  agent?: string
  plan?: string
  chat?: string
}

export type OpenBioPairController = {
  mode: Accessor<OpenBioMode>
  pair: Accessor<SessionPair>
  isDraft: Accessor<boolean>
  projectID: Accessor<string | undefined>
  select: (mode: OpenBioMode, prefill?: string, options?: OpenBioSelectOptions) => Promise<void>
  newChat: () => Promise<void>
  newPlan: () => Promise<void>
}

const PREFIX = "openbio.pair."
const LINKS_PREFIX = "openbio.pairlinks."
const cache = new Map<string, SessionPair>()
const linksCache = new Map<string, Record<string, SessionPair>>()
const [revision, setRevision] = createSignal(0)
type DraftModeState = {
  get: () => OpenBioMode
  set: (mode: OpenBioMode) => void
}
const draftModes = new Map<string, DraftModeState>()

function draftModeSignal(draftID: string): DraftModeState {
  const cached = draftModes.get(draftID)
  if (cached) return cached
  const [get, set] = createSignal<OpenBioMode>("agent")
  const state: DraftModeState = { get, set: (mode) => set(mode) }
  draftModes.set(draftID, state)
  return state
}

export function pairKey(projectID: string) {
  return `${PREFIX}${projectID}`
}

function linksKey(projectID: string) {
  return `${LINKS_PREFIX}${projectID}`
}

function load(projectID: string): SessionPair {
  const cached = cache.get(projectID)
  if (cached) return cached

  let pair: SessionPair = {}
  try {
    const raw = typeof localStorage === "undefined" ? undefined : localStorage.getItem(pairKey(projectID))
    if (raw) {
      const parsed = JSON.parse(raw) as unknown
      if (parsed && typeof parsed === "object") {
        const value = parsed as Record<string, unknown>
        if (typeof value.agent === "string") pair = { ...pair, agent: value.agent }
        if (typeof value.plan === "string") pair = { ...pair, plan: value.plan }
        if (typeof value.chat === "string") pair = { ...pair, chat: value.chat }
      }
    }
  } catch {
    pair = {}
  }

  cache.set(projectID, pair)
  return pair
}

// Every session remembers the pair it belongs to. Reopening an older session
// restores its own agent/chat halves instead of the newest pair of the project.
function loadLinks(projectID: string): Record<string, SessionPair> {
  const cached = linksCache.get(projectID)
  if (cached) return cached

  const links: Record<string, SessionPair> = {}
  try {
    const raw = typeof localStorage === "undefined" ? undefined : localStorage.getItem(linksKey(projectID))
    if (raw) {
      const parsed = JSON.parse(raw) as unknown
      if (parsed && typeof parsed === "object") {
        for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
          if (!value || typeof value !== "object") continue
          const entry = value as Record<string, unknown>
          const pair: SessionPair = {}
          if (typeof entry.agent === "string") pair.agent = entry.agent
          if (typeof entry.plan === "string") pair.plan = entry.plan
          if (typeof entry.chat === "string") pair.chat = entry.chat
          if (pair.agent || pair.plan || pair.chat) links[id] = pair
        }
      }
    }
  } catch {
    // A broken map only costs the per-session links, the project pair still works.
  }

  linksCache.set(projectID, links)
  return links
}

function persist(projectID: string, pair: SessionPair, links: Record<string, SessionPair>) {
  cache.set(projectID, pair)
  linksCache.set(projectID, links)
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(pairKey(projectID), JSON.stringify(pair))
      localStorage.setItem(linksKey(projectID), JSON.stringify(links))
    }
  } catch {
    // Storage can be unavailable or full. The in-memory pair still works.
  }
  setRevision((value) => value + 1)
}

export function readPair(projectID: string): SessionPair {
  const pair = load(projectID)
  // Track writes so every reader updates when the pair changes.
  revision()
  return pair
}

// Store the pair of a project and remember it for both of its sessions.
function linkPair(projectID: string, pair: SessionPair) {
  const next: SessionPair = {}
  if (pair.agent) next.agent = pair.agent
  if (pair.plan) next.plan = pair.plan
  if (pair.chat) next.chat = pair.chat
  const links = { ...loadLinks(projectID) }
  if (next.agent) links[next.agent] = next
  if (next.plan) links[next.plan] = next
  if (next.chat) links[next.chat] = next
  persist(projectID, next, links)
}

export function writePair(projectID: string, patch: Partial<SessionPair>) {
  linkPair(projectID, { ...load(projectID), ...patch })
}

export function sessionPairCategory(agent?: string): keyof SessionPair {
  return agent === "chat" ? "chat" : isPlanFamilyAgent(agent) ? "plan" : "agent"
}

export function nextAdoptedPair(input: {
  sessionID: string
  sessionAgent?: string
  current?: SessionPair
  link?: SessionPair
}): SessionPair {
  const category = sessionPairCategory(input.sessionAgent)
  if (!input.link) {
    const fresh: SessionPair = {}
    fresh[category] = input.sessionID
    return fresh
  }
  const next: SessionPair = { ...input.link, [category]: input.sessionID }
  if (category !== "agent" && next.agent === input.sessionID) delete next.agent
  if (category === "chat" && next.plan === input.sessionID) delete next.plan
  if (category === "plan" && next.chat === input.sessionID) delete next.chat
  return next
}

// The pair the session on screen belongs to.
function resolvePair(projectID: string, sessionID: string | undefined): SessionPair {
  const project = load(projectID)
  // Track writes so every reader updates when the pair changes.
  revision()
  if (!sessionID) return project
  if (project.agent === sessionID || project.plan === sessionID || project.chat === sessionID) return project
  return loadLinks(projectID)[sessionID] ?? project
}

function missingSession(error: unknown, sessionID: string) {
  if (isSessionNotFoundError(error, sessionID) || isLocalSessionNotFoundError(error, sessionID)) return true
  if (error instanceof Error && error.message.includes(`Session not found: ${sessionID}`)) return true
  if (!(error instanceof Error) || !error.cause || typeof error.cause !== "object") return false
  const cause = error.cause as Record<string, unknown>
  if (cause.status === 404) return true
  const body = cause.body
  if (!body || typeof body !== "object") return false
  const value = body as Record<string, unknown>
  if (value.name === "NotFoundError") return true
  const data = value.data
  if (!data || typeof data !== "object") return false
  const message = (data as Record<string, unknown>).message
  return typeof message === "string" && message.includes(`Session not found: ${sessionID}`)
}

export function useOpenBioMode() {
  const params = useParams<{ id?: string }>()
  const sync = useSync()

  const projectID = createMemo(
    () => sync().project?.id ?? (params.id ? sync().session.get(params.id)?.projectID : undefined),
  )
  const pair = createMemo<SessionPair>(() => {
    const id = projectID()
    if (!id) return {}
    return resolvePair(id, params.id)
  })
  const mode = createMemo<OpenBioMode>(() => {
    const id = params.id
    const current = pair()
    const sessionAgent = id ? sync().session.get(id)?.agent : undefined
    if (sessionAgent === "chat") return "chat"
    if (isPlanFamilyAgent(sessionAgent)) return "plan"
    if (id && current.chat === id) return "chat"
    if (id && current.plan === id) return "plan"
    if (id && current.agent === id) return "agent"
    return "agent"
  })

  return { projectID, pair, mode }
}

export function useOpenBioPair(): OpenBioPairController {
  const params = useParams<{ id?: string }>()
  const sdk = useSDK()
  const sync = useSync()
  const server = useServer()
  const local = useLocal()
  const language = useLanguage()
  const tabs = useTabs()
  const navigate = useNavigate()
  const [search] = useSearchParams<{ draftId?: string }>()
  const state = useOpenBioMode()

  createEffect(() => setActiveConsultScope(state.projectID()))

  // A draft (/new-session?draftId=…) is a brand new, empty conversation. It owns its
  // mode locally and must never open an existing paired session: doing so would
  // promote the fresh draft into the old session and show prior history.
  const isDraft = () => !!search.draftId
  const draftMode = () => draftModeSignal(search.draftId ?? "").get()
  const setDraftMode = (mode: OpenBioMode) => draftModeSignal(search.draftId ?? "").set(mode)
  const mode = () => (isDraft() ? draftMode() : state.mode())

  // The pair of the session on screen. A session that is not linked yet owns a fresh
  // pair, so it can never inherit the partner of an older session.
  const currentPair = () => {
    const id = params.id
    const resolved = state.pair()
    if (!id) return resolved
    const session = sync().session.get(id)
    const sessionCategory = session ? sessionPairCategory(session.agent) : undefined
    const category: "plan" | "chat" | undefined = sessionCategory === "agent" ? undefined : sessionCategory
    if (category) {
      if (resolved.agent === id) {
        const cleaned: SessionPair = { ...resolved, [category]: id }
        delete cleaned.agent
        return cleaned
      }
      if (resolved[category] === id) return resolved
      return { [category]: id }
    }
    if (resolved.agent === id || resolved.plan === id || resolved.chat === id) return resolved
    return { agent: id }
  }

  const create = async (mode: OpenBioMode) => {
    try {
      const created = normalizeSessionInfo(
        await sdk().api.session.create({
          agent: mode === "chat" ? "chat" : mode === "plan" ? "plan" : "build",
          location: { directory: sdk().directory },
        }),
      )
      sync().session.remember(created)
      return created
    } catch (error) {
      showToast({
        title: language.t("prompt.toast.sessionCreateFailed.title"),
        description: error instanceof Error ? error.message : String(error),
      })
    }
  }

  const verify = async (sessionID: string): Promise<"present" | "missing" | "error"> => {
    try {
      const result: unknown = await sdk().api.session.get({ sessionID })
      return result ? "present" : "missing"
    } catch (error) {
      if (missingSession(error, sessionID)) return "missing"
      showToast({
        title: language.t("common.requestFailed"),
        description: error instanceof Error ? error.message : String(error),
      })
      return "error"
    }
  }

  const open = (sessionID: string) => {
    if (params.id === sessionID) return
    if (search.draftId) {
      tabs.promoteDraft(search.draftId, { server: server.key, sessionId: sessionID })
      return
    }
    if (params.id) {
      tabs.replaceSessionTab({ server: server.key, from: params.id, to: sessionID })
      return
    }
    navigate(sessionHref(server.key, sessionID))
  }

  const select = async (next: OpenBioMode, prefill?: string, options?: OpenBioSelectOptions) => {
    if (next === mode()) {
      if (!prefill) return
      const current = currentPair()
      const id = next === "chat" ? current.chat : next === "plan" ? current.plan : current.agent
      if (id) queuePromptPrefill(id, prefill, options)
      return
    }

    // On a draft, switching modes only retargets the fresh session. Submitting then
    // creates a new session for the chosen mode instead of reopening the pair.
    if (isDraft()) {
      setDraftMode(next)
      return
    }

    const projectID = state.projectID()
    if (!projectID) return

    const current = currentPair()
    const existing = next === "chat" ? current.chat : next === "plan" ? current.plan : current.agent
    if (existing) {
      const status = await verify(existing)
      if (status === "present") {
        if (prefill) queuePromptPrefill(existing, prefill, options)
        open(existing)
        return
      }
      if (status === "error") return
    }
    // A brand new session for this mode, linked to the other halves of this session's pair.
    const created = await create(next)
    if (!created) return
    if (prefill) queuePromptPrefill(created.id, prefill, options)
    linkPair(projectID, {
      agent: current.agent,
      plan: current.plan,
      chat: current.chat,
      [next]: created.id,
    })
    open(created.id)
  }

  const newPartner = async (mode: "plan" | "chat", prefill?: string, options?: OpenBioSelectOptions) => {
    if (isDraft()) {
      setDraftMode(mode)
      return
    }
    const projectID = state.projectID()
    if (!projectID) return
    const current = currentPair()
    const created = await create(mode)
    if (!created) return
    if (prefill) queuePromptPrefill(created.id, prefill, options)
    linkPair(projectID, {
      agent: current.agent,
      plan: current.plan,
      chat: current.chat,
      [mode]: created.id,
    })
    open(created.id)
  }

  // Adopt the session on screen. A session that already belongs to a pair restores
  // that pair, a brand new session starts a fresh pair and never inherits the
  // partner of an older session.
  createEffect(() => {
    const projectID = state.projectID()
    const id = params.id
    if (!projectID || !id) return
    const session = sync().session.get(id)
    if (!session) return
    const category = sessionPairCategory(session.agent)
    const project = load(projectID)
    revision()
    const link = loadLinks(projectID)[id]
    if (project[category] === id && !(category !== "agent" && project.agent === id)) return
    const next = nextAdoptedPair({
      sessionID: id,
      sessionAgent: session.agent,
      current: project,
      link,
    })
    if (next.agent === project.agent && next.plan === project.plan && next.chat === project.chat) return
    linkPair(projectID, next)
  })

  // Keep the agent selector aligned with the mode. Chat and Plan sessions always send to their own agent.
  createEffect(() => {
    const selected = mode()
    const consult = selected === "plan" ? readConsult(state.projectID() ?? DEFAULT_CONSULT_SCOPE) : null
    const wanted =
      selected === "chat"
        ? "chat"
        : selected === "plan"
          ? (consultRoutingAgent(consult) ?? "plan")
          : "build"
    const agents = local.agent.list()
    if (!agents.some((agent) => agent.name === wanted)) return
    const current = local.agent.current()?.name
    if (current === wanted) return
    if (selected === "agent" && current !== "chat" && current !== "plan") return
    local.agent.set(wanted)
  })

  return {
    mode,
    pair: currentPair,
    isDraft,
    projectID: state.projectID,
    select,
    newChat: () => newPartner("chat"),
    newPlan: () => newPartner("plan"),
  }
}
