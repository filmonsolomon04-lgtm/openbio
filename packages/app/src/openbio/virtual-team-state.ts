import { createSignal } from "solid-js"
import { getVirtualTeamMembers, normalizeConsult, type VirtualTeamConsult, type VirtualTeamId } from "./virtual-team"

export const DEFAULT_CONSULT_SCOPE = "default"
const STORAGE_PREFIX = "openbio.consult."

const [drawerOpen, setDrawerOpen] = createSignal(false)
const [teamSelection, setTeamSelection] = createSignal<VirtualTeamId[]>([])
const [activeScope, setActiveScopeSignal] = createSignal<string>(DEFAULT_CONSULT_SCOPE)
const [revision, setRevision] = createSignal(0)
const [pendingFocus, setPendingFocus] = createSignal(false)
const [focusRevision, setFocusRevision] = createSignal(0)

const cache = new Map<string, VirtualTeamConsult | null>()

function storageKey(scope: string) {
  return `${STORAGE_PREFIX}${scope}`
}

function resolveScope(scope: string | undefined) {
  return scope && scope.length > 0 ? scope : DEFAULT_CONSULT_SCOPE
}

function load(scope: string): VirtualTeamConsult | null {
  const cached = cache.get(scope)
  if (cached !== undefined) return cached

  let value: VirtualTeamConsult | null = null
  try {
    const raw = typeof localStorage === "undefined" ? undefined : localStorage.getItem(storageKey(scope))
    if (raw) {
      const parsed = JSON.parse(raw) as unknown
      if (parsed && typeof parsed === "object") {
        const item = parsed as Record<string, unknown>
        if (item.kind === "director") value = { kind: "director" }
        if (item.kind === "specialists" && Array.isArray(item.ids)) {
          const ids = getVirtualTeamMembers(
            item.ids.filter((id): id is string => typeof id === "string"),
          ).map((member) => member.id)
          if (ids.length > 0) value = { kind: "specialists", ids }
        }
      }
    }
  } catch {
    value = null
  }

  cache.set(scope, value)
  return value
}

export function setActiveConsultScope(scope: string | undefined) {
  setActiveScopeSignal(resolveScope(scope))
}

export function activeConsultScope() {
  return activeScope()
}

export function readConsult(scope: string | undefined): VirtualTeamConsult | null {
  revision()
  return load(resolveScope(scope))
}

export function writeConsult(scope: string | undefined, consult: VirtualTeamConsult | null) {
  const key = resolveScope(scope)
  const next = normalizeConsult(consult)
  cache.set(key, next)
  try {
    if (typeof localStorage === "undefined") return
    if (next) localStorage.setItem(storageKey(key), JSON.stringify(next))
    else localStorage.removeItem(storageKey(key))
  } catch {
    // The in-memory consult target still works when storage is unavailable.
  } finally {
    setRevision((value) => value + 1)
  }
}

export function clearConsult(scope: string | undefined) {
  writeConsult(scope, null)
}

export function activeConsult() {
  return readConsult(activeScope())
}

export function useTeamDrawer() {
  return {
    open: drawerOpen,
    setOpen: setDrawerOpen,
    toggle: () => setDrawerOpen((value) => !value),
    close: () => setDrawerOpen(false),
  }
}

export function useTeamSelection() {
  return {
    selected: teamSelection,
    toggle: (id: VirtualTeamId) =>
      setTeamSelection((current) =>
        current.includes(id) ? current.filter((item) => item !== id) : [...current, id],
      ),
    clear: () => setTeamSelection([]),
  }
}

export function requestPromptFocus() {
  setPendingFocus(true)
  setFocusRevision((value) => value + 1)
}

export function consumePromptFocus() {
  focusRevision()
  if (!pendingFocus()) return false
  setPendingFocus(false)
  return true
}

type ConsultActivator = (
  consult: VirtualTeamConsult,
  options?: RequestVirtualTeamConsultOptions,
) => void | Promise<void>

export type RequestVirtualTeamConsultOptions = {
  prefill?: string
}

let activator: ConsultActivator | undefined

export function registerConsultActivator(next: ConsultActivator) {
  activator = next
  return () => {
    if (activator === next) activator = undefined
  }
}

export async function requestVirtualTeamConsult(
  consult: VirtualTeamConsult,
  options?: RequestVirtualTeamConsultOptions,
) {
  const normalized = normalizeConsult(consult)
  if (!normalized) return
  setTeamSelection([])
  writeConsult(activeScope(), normalized)
  setDrawerOpen(false)
  if (activator) await activator(normalized, options)
}

type MeetingRecordingSender = (prompt: string) => void | Promise<void>

let meetingRecordingSender: MeetingRecordingSender | undefined

export function registerMeetingRecordingSender(next: MeetingRecordingSender) {
  meetingRecordingSender = next
  return () => {
    if (meetingRecordingSender === next) meetingRecordingSender = undefined
  }
}

export async function sendMeetingRecordingPrompt(prompt: string) {
  if (!meetingRecordingSender) {
    throw new Error("No active OpenBio prompt composer is available.")
  }
  await meetingRecordingSender(prompt)
}
