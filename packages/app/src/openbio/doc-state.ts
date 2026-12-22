import { createEffect, createSignal } from "solid-js"
import { createStore } from "solid-js/store"
import { useSDK } from "@/context/sdk"
import {
  fetchWorkspacePdfBlob,
  isArchivedDocPath,
  listWorkspacePdfs,
  resolveRequestedPdfPath,
  type AttachedPdfContext,
  type WorkspacePdfEntry,
} from "./doc-client"

export const DOC_DEFAULT_SPLIT_WIDTH_PCT = 46
export const DOC_MIN_SPLIT_WIDTH_PCT = 30
export const DOC_MAX_SPLIT_WIDTH_PCT = 65
export const DOC_EXTERNAL_CHECK_INTERVAL_MS = 5000
export const DOC_UPDATED_NOTICE_MS = 2400

export type PdfTabState = {
  open: boolean
  tabs: string[]
  activeTab: string | null
  splitWidthPct: number
}

export type DocRuntimeState = {
  files: WorkspacePdfEntry[]
  loadingList: boolean
  listError: string | null
  searchQuery: string
  pdfLoading: boolean
  pdfError: string | null
  loadedTabPath: string | null
  rawBlobUrl: string | null
  rawMimeType: string | null
  mtimeMs: number | null
  pdfUpdatedNotice: string | null
}

const DEFAULT_PERSISTED: PdfTabState = {
  open: false,
  tabs: [],
  activeTab: null,
  splitWidthPct: DOC_DEFAULT_SPLIT_WIDTH_PCT,
}

const DEFAULT_RUNTIME: DocRuntimeState = {
  files: [],
  loadingList: false,
  listError: null,
  searchQuery: "",
  pdfLoading: false,
  pdfError: null,
  loadedTabPath: null,
  rawBlobUrl: null,
  rawMimeType: null,
  mtimeMs: null,
  pdfUpdatedNotice: null,
}

let activeDirectory = ""
let rawRevoke: (() => void) | undefined
let listAbort: AbortController | undefined
let pdfAbort: AbortController | undefined
let pdfLoadId = 0
let updatedNoticeTimer: ReturnType<typeof setTimeout> | undefined

const [persistedState, setPersistedState] = createStore<PdfTabState>({ ...DEFAULT_PERSISTED })
const [state, setState] = createStore<DocRuntimeState>({ ...DEFAULT_RUNTIME })
const [attachedDocState, setAttachedDocState] = createSignal<AttachedPdfContext | null>(null)

export function attachedDoc() {
  return attachedDocState()
}

export function attachDocToComposer(doc: AttachedPdfContext) {
  setAttachedDocState({ ...doc })
}

export function clearAttachedDoc() {
  setAttachedDocState(null)
}

export function consumeAttachedDoc() {
  const current = attachedDocState()
  if (current) setAttachedDocState(null)
  return current
}

export function openDocTabsContext(): {
  activeTab: string
  openTabs: string[]
  activeEntry?: WorkspacePdfEntry
} | null {
  if (!persistedState.open) return null
  const tabs = [...persistedState.tabs]
  if (tabs.length === 0) return null
  const activeTab =
    persistedState.activeTab && tabs.includes(persistedState.activeTab) ? persistedState.activeTab : tabs[0]!
  const activeEntry = state.files.find((entry) => entry.path === activeTab)
  return {
    activeTab,
    openTabs: tabs.filter((path) => path !== activeTab),
    ...(activeEntry ? { activeEntry } : {}),
  }
}

export function consumePromptDocContext(action: "plan" | "agent"): AttachedPdfContext | null {
  const attached = consumeAttachedDoc()
  const tabs = openDocTabsContext()
  if (attached) {
    if (!tabs) return attached
    const activeTab = tabs.activeTab !== attached.pdfPath ? tabs.activeTab : undefined
    const openTabs = tabs.openTabs.filter(
      (path) => path !== attached.pdfPath && path !== activeTab,
    )
    if (!activeTab && openTabs.length === 0) return attached
    return {
      ...attached,
      ...(activeTab ? { activeTab } : {}),
      ...(openTabs.length > 0 ? { openTabs } : {}),
    }
  }
  if (!tabs) return null
  const activeEntry = tabs.activeEntry
  const name = activeEntry?.name ?? tabs.activeTab.split("/").at(-1) ?? tabs.activeTab
  return {
    pdfPath: tabs.activeTab,
    name,
    ...(activeEntry?.companionSourcePath ? { companionSourcePath: activeEntry.companionSourcePath } : {}),
    ...((activeEntry?.archived ?? isArchivedDocPath(tabs.activeTab)) ? { archived: true } : {}),
    action,
    ...(tabs.openTabs.length > 0 ? { openTabs: tabs.openTabs } : {}),
    implicit: true,
  }
}

function clampWidth(value: number) {
  if (!Number.isFinite(value)) return DOC_DEFAULT_SPLIT_WIDTH_PCT
  return Math.min(DOC_MAX_SPLIT_WIDTH_PCT, Math.max(DOC_MIN_SPLIT_WIDTH_PCT, Math.round(value * 10) / 10))
}

export function openPdfTabState(state: PdfTabState, path: string): PdfTabState {
  if (!path) return state
  const tabs = state.tabs.includes(path) ? [...state.tabs] : [...state.tabs, path]
  return { ...state, open: true, tabs, activeTab: path }
}

export function selectPdfTabState(state: PdfTabState, path: string): PdfTabState {
  if (!state.tabs.includes(path)) return state
  return { ...state, activeTab: path }
}

export function closePdfTabState(state: PdfTabState, path: string): PdfTabState {
  const index = state.tabs.indexOf(path)
  if (index < 0) return state
  const tabs = state.tabs.filter((tab) => tab !== path)
  if (state.activeTab !== path) return { ...state, tabs }
  const adjacent = tabs.length === 0 ? null : tabs[Math.min(index, tabs.length - 1)] ?? null
  return { ...state, tabs, activeTab: adjacent }
}

export function collapseWorkbenchState(state: PdfTabState): PdfTabState {
  return { ...state, open: false }
}

function storageKey(directory: string) {
  return `openbio.doc.${directory}`
}

function persist() {
  if (!activeDirectory) return
  try {
    if (typeof localStorage === "undefined") return
    localStorage.setItem(
      storageKey(activeDirectory),
      JSON.stringify({
        open: persistedState.open,
        tabs: persistedState.tabs,
        activeTab: persistedState.activeTab,
        splitWidthPct: persistedState.splitWidthPct,
      } satisfies PdfTabState),
    )
  } catch {
    // Persistence is best-effort when storage is blocked or full.
  }
}

function loadPersisted(directory: string): PdfTabState {
  try {
    if (typeof localStorage === "undefined") return { ...DEFAULT_PERSISTED }
    const raw = localStorage.getItem(storageKey(directory))
    if (!raw) return { ...DEFAULT_PERSISTED }
    const value = JSON.parse(raw) as unknown
    if (!value || typeof value !== "object" || Array.isArray(value)) return { ...DEFAULT_PERSISTED }
    const input = value as Record<string, unknown>
    const tabs = Array.isArray(input.tabs)
      ? [...new Set(input.tabs.filter((item): item is string => typeof item === "string" && item.length > 0))]
      : []
    const activeTab =
      typeof input.activeTab === "string" && tabs.includes(input.activeTab) ? input.activeTab : null
    return {
      open: input.open === true,
      tabs,
      activeTab,
      splitWidthPct: clampWidth(typeof input.splitWidthPct === "number" ? input.splitWidthPct : DOC_DEFAULT_SPLIT_WIDTH_PCT),
    }
  } catch {
    return { ...DEFAULT_PERSISTED }
  }
}

function clearUpdatedNotice() {
  if (updatedNoticeTimer !== undefined) {
    clearTimeout(updatedNoticeTimer)
    updatedNoticeTimer = undefined
  }
  setState("pdfUpdatedNotice", null)
}

function showUpdatedNotice(text: string) {
  clearUpdatedNotice()
  setState("pdfUpdatedNotice", text)
  updatedNoticeTimer = setTimeout(() => {
    updatedNoticeTimer = undefined
    setState("pdfUpdatedNotice", null)
  }, DOC_UPDATED_NOTICE_MS)
}

function clearRawBlob() {
  const revoke = rawRevoke
  rawRevoke = undefined
  if (revoke) {
    try {
      revoke()
    } catch {
      // Ignore double-revoke or unavailable blob URLs.
    }
  }
  setState("rawBlobUrl", null)
  setState("rawMimeType", null)
  setState("loadedTabPath", null)
  setState("mtimeMs", null)
}

function cancelPdfLoad() {
  pdfLoadId++
  pdfAbort?.abort()
  pdfAbort = undefined
}

function resetRuntime() {
  cancelPdfLoad()
  listAbort?.abort()
  listAbort = undefined
  clearUpdatedNotice()
  clearRawBlob()
  setState({ ...DEFAULT_RUNTIME })
}

function activateDirectory(directory: string) {
  if (!directory || directory === activeDirectory) return
  activeDirectory = directory
  setAttachedDocState(null)
  resetRuntime()
  setPersistedState({ ...loadPersisted(directory) })
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

async function refreshFiles() {
  const directory = activeDirectory
  if (!directory) return
  listAbort?.abort()
  const abort = new AbortController()
  listAbort = abort
  setState("loadingList", true)
  setState("listError", null)
  try {
    const result = await listWorkspacePdfs(directory, abort.signal)
    if (abort.signal.aborted || activeDirectory !== directory) return
    setState("files", Array.isArray(result.files) ? result.files : [])
  } catch (error) {
    if (abort.signal.aborted || activeDirectory !== directory) return
    setState("listError", errorMessage(error))
  } finally {
    if (listAbort === abort) listAbort = undefined
    if (!abort.signal.aborted && activeDirectory === directory) setState("loadingList", false)
  }
}

async function loadPdf(path: string, options?: { force?: boolean; notice?: string }) {
  const directory = activeDirectory
  if (!directory || !path) return false
  if (
    options?.force !== true &&
    state.loadedTabPath === path &&
    state.rawBlobUrl &&
    !state.pdfLoading &&
    !state.pdfError
  ) {
    return true
  }

  cancelPdfLoad()
  const loadId = pdfLoadId
  const abort = new AbortController()
  pdfAbort = abort
  clearUpdatedNotice()
  clearRawBlob()
  setState("pdfLoading", true)
  setState("pdfError", null)

  try {
    const raw = await fetchWorkspacePdfBlob(directory, path, abort.signal)
    if (
      loadId !== pdfLoadId ||
      abort.signal.aborted ||
      activeDirectory !== directory ||
      persistedState.activeTab !== path
    ) {
      raw.revoke()
      return false
    }
    rawRevoke = raw.revoke
    const entry = state.files.find((item) => item.path === path)
    setState({
      rawBlobUrl: raw.blobUrl,
      rawMimeType: raw.mimeType,
      loadedTabPath: path,
      mtimeMs: raw.mtimeMs ?? entry?.mtimeMs ?? null,
      pdfLoading: false,
      pdfError: null,
    })
    if (options?.notice) showUpdatedNotice(options.notice)
    return true
  } catch (error) {
    if (loadId !== pdfLoadId || abort.signal.aborted || activeDirectory !== directory) return false
    if (error instanceof Error && error.name === "AbortError") return false
    setState("pdfLoading", false)
    setState("pdfError", errorMessage(error))
    return false
  } finally {
    if (pdfAbort === abort) pdfAbort = undefined
  }
}

async function openWorkbench() {
  const directory = activeDirectory
  setPersistedState("open", true)
  persist()
  await refreshFiles()
  if (activeDirectory !== directory) return
  const active = persistedState.activeTab
  if (active && persistedState.tabs.includes(active)) await loadPdf(active)
}

function collapseWorkbench() {
  setPersistedState({ ...collapseWorkbenchState(persistedState) })
  persist()
  cancelPdfLoad()
  clearUpdatedNotice()
  clearRawBlob()
  setState("pdfLoading", false)
  setState("pdfError", null)
}

function toggleWorkbench() {
  if (persistedState.open) {
    collapseWorkbench()
    return
  }
  void openWorkbench()
}

async function openPdfTab(path: string) {
  if (!path) return false
  const next = openPdfTabState(persistedState, path)
  setPersistedState({ open: next.open, tabs: next.tabs, activeTab: next.activeTab })
  persist()
  return loadPdf(path)
}

async function selectPdfTab(path: string) {
  if (!persistedState.tabs.includes(path)) return openPdfTab(path)
  if (persistedState.activeTab === path && state.loadedTabPath === path && state.rawBlobUrl) return true
  const next = selectPdfTabState(persistedState, path)
  setPersistedState("activeTab", next.activeTab)
  persist()
  return loadPdf(path)
}

async function closePdfTab(path: string) {
  const wasActive = persistedState.activeTab === path
  const next = closePdfTabState(persistedState, path)
  if (next === persistedState) return
  setPersistedState({ tabs: next.tabs, activeTab: next.activeTab })
  persist()
  if (!wasActive) return
  cancelPdfLoad()
  clearUpdatedNotice()
  clearRawBlob()
  setState("pdfLoading", false)
  setState("pdfError", null)
  if (next.activeTab) await loadPdf(next.activeTab)
}

async function openRequestedPdf(requestedPath: string) {
  const directory = activeDirectory
  if (!directory || !requestedPath) return undefined
  let resolved = resolveRequestedPdfPath(requestedPath, state.files)
  if (!resolved) {
    await refreshFiles()
    if (activeDirectory !== directory) return undefined
    resolved = resolveRequestedPdfPath(requestedPath, state.files)
  }
  if (!resolved) return undefined
  await openPdfTab(resolved)
  return resolved
}

async function ensureWorkbenchLoaded() {
  if (!persistedState.open) return
  if (state.loadingList) return
  if (state.files.length === 0) await refreshFiles()
  const active = persistedState.activeTab
  if (active && persistedState.tabs.includes(active)) await loadPdf(active)
}

async function reloadActivePdf() {
  const active = persistedState.activeTab
  if (active) await loadPdf(active, { force: true })
}

async function checkPdfUpdates() {
  if (!persistedState.open) return
  const directory = activeDirectory
  const active = persistedState.activeTab
  if (!directory || !active || state.pdfLoading) return
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return
  try {
    const result = await listWorkspacePdfs(directory)
    if (activeDirectory !== directory || persistedState.activeTab !== active) return
    setState("files", Array.isArray(result.files) ? result.files : [])
    const entry = state.files.find((item) => item.path === active)
    if (!entry || typeof state.mtimeMs !== "number") return
    if (Math.abs(entry.mtimeMs - state.mtimeMs) <= 1) return
    await loadPdf(active, { force: true, notice: "PDF updated" })
  } catch {
    // Ignore transient polling failures; the next poll retries.
  }
}

function setSplitWidthPct(value: number) {
  setPersistedState("splitWidthPct", clampWidth(value))
  persist()
}

function setSearchQuery(value: string) {
  setState("searchQuery", value)
}

export function useDocWorkbenchHeader() {
  return {
    isOpen: () => persistedState.open,
    tabCount: () => persistedState.tabs.length,
    toggle: toggleWorkbench,
  }
}

export function clampDocSplitWidthPct(value: number) {
  return clampWidth(value)
}

export function useDocWorkbench() {
  const sdk = useSDK()
  createEffect(() => {
    activateDirectory(sdk().directory)
  })

  return {
    state,
    persisted: persistedState,
    activeDirectory: () => activeDirectory,
    isOpen: () => persistedState.open,
    tabs: () => persistedState.tabs,
    activeTab: () => persistedState.activeTab,
    splitWidthPct: () => persistedState.splitWidthPct,
    openWorkbench,
    collapseWorkbench,
    closeWorkbench: collapseWorkbench,
    toggleWorkbench,
    openPdfTab,
    selectPdfTab,
    closePdfTab,
    openRequestedPdf,
    ensureWorkbenchLoaded,
    refreshFiles,
    reloadActivePdf,
    checkPdfUpdates,
    setSplitWidthPct,
    setSearchQuery,
    releaseResources,
  }
}

function releaseResources() {
  cancelPdfLoad()
  listAbort?.abort()
  listAbort = undefined
  clearUpdatedNotice()
  clearRawBlob()
  setState("pdfLoading", false)
}

export type DocWorkbenchController = ReturnType<typeof useDocWorkbench>
