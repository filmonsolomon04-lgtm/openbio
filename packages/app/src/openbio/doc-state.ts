import { createEffect } from "solid-js"
import { createStore } from "solid-js/store"
import { useSDK } from "@/context/sdk"
import {
  DocApiError,
  fetchWorkspaceRawBlob,
  listWorkspaceDocs,
  readWorkspaceDoc,
  writeWorkspaceDoc,
  type WorkspaceDocEntry,
  type WorkspaceDocKind,
} from "./doc-client"

export type DocFilter = "all" | "markdown" | "pdf"
export type DocViewMode = "preview" | "edit"

export const DOC_DEFAULT_SPLIT_WIDTH_PCT = 46
export const DOC_MIN_SPLIT_WIDTH_PCT = 30
export const DOC_MAX_SPLIT_WIDTH_PCT = 65
export const DOC_EXTERNAL_CHECK_INTERVAL_MS = 4500

export type PersistedDocState = {
  open: boolean
  selectedPath: string | null
  splitWidthPct: number
  filter: DocFilter
  viewMode: DocViewMode
}

export type DocRuntimeState = {
  files: WorkspaceDocEntry[]
  loadingList: boolean
  listError: string | null
  searchQuery: string
  docLoading: boolean
  docError: string | null
  savedContent: string
  draftContent: string
  mtimeMs: number | null
  currentSize: number
  currentKind: WorkspaceDocKind | null
  saving: boolean
  saveNotice: string | null
  conflictMtimeMs: number | null
  diskChangedExternally: boolean
  rawBlobUrl: string | null
  rawMimeType: string | null
}

const DEFAULT_PERSISTED: PersistedDocState = {
  open: false,
  selectedPath: null,
  splitWidthPct: DOC_DEFAULT_SPLIT_WIDTH_PCT,
  filter: "all",
  viewMode: "preview",
}

const DEFAULT_RUNTIME: DocRuntimeState = {
  files: [],
  loadingList: false,
  listError: null,
  searchQuery: "",
  docLoading: false,
  docError: null,
  savedContent: "",
  draftContent: "",
  mtimeMs: null,
  currentSize: 0,
  currentKind: null,
  saving: false,
  saveNotice: null,
  conflictMtimeMs: null,
  diskChangedExternally: false,
  rawBlobUrl: null,
  rawMimeType: null,
}

let activeDirectory = ""
let rawRevoke: (() => void) | undefined
let listAbort: AbortController | undefined
let fileAbort: AbortController | undefined
let fileLoadId = 0

const [persistedState, setPersistedState] = createStore<PersistedDocState>({ ...DEFAULT_PERSISTED })
const [state, setState] = createStore<DocRuntimeState>({ ...DEFAULT_RUNTIME })

function clampWidth(value: number) {
  if (!Number.isFinite(value)) return DOC_DEFAULT_SPLIT_WIDTH_PCT
  return Math.min(DOC_MAX_SPLIT_WIDTH_PCT, Math.max(DOC_MIN_SPLIT_WIDTH_PCT, Math.round(value * 10) / 10))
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
        selectedPath: persistedState.selectedPath,
        splitWidthPct: persistedState.splitWidthPct,
        filter: persistedState.filter,
        viewMode: persistedState.viewMode,
      } satisfies PersistedDocState),
    )
  } catch {
    // Persistence is best-effort when storage is blocked or full.
  }
}

function loadPersisted(directory: string): PersistedDocState {
  try {
    if (typeof localStorage === "undefined") return { ...DEFAULT_PERSISTED }
    const raw = localStorage.getItem(storageKey(directory))
    if (!raw) return { ...DEFAULT_PERSISTED }
    const value = JSON.parse(raw) as unknown
    if (!value || typeof value !== "object" || Array.isArray(value)) return { ...DEFAULT_PERSISTED }
    const input = value as Record<string, unknown>
    const filter = input.filter === "markdown" || input.filter === "pdf" ? input.filter : "all"
    const viewMode = input.viewMode === "edit" ? "edit" : "preview"
    return {
      open: input.open === true,
      selectedPath: typeof input.selectedPath === "string" && input.selectedPath.length > 0 ? input.selectedPath : null,
      splitWidthPct: clampWidth(typeof input.splitWidthPct === "number" ? input.splitWidthPct : DOC_DEFAULT_SPLIT_WIDTH_PCT),
      filter,
      viewMode,
    }
  } catch {
    return { ...DEFAULT_PERSISTED }
  }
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
}

function cancelFileLoad() {
  fileLoadId++
  fileAbort?.abort()
  fileAbort = undefined
}

function resetRuntime() {
  cancelFileLoad()
  listAbort?.abort()
  listAbort = undefined
  clearRawBlob()
  setState({ ...DEFAULT_RUNTIME })
}

function activateDirectory(directory: string) {
  if (!directory || directory === activeDirectory) return
  activeDirectory = directory
  resetRuntime()
  setPersistedState({ ...loadPersisted(directory) })
}

function inferKind(relPath: string): WorkspaceDocKind | null {
  const lower = relPath.toLowerCase()
  if (lower.endsWith(".md") || lower.endsWith(".mdx") || lower.endsWith(".markdown")) return "markdown"
  if (lower.endsWith(".pdf")) return "pdf"
  if (lower.endsWith(".png") || lower.endsWith(".jpg") || lower.endsWith(".jpeg") || lower.endsWith(".webp")) {
    return "image"
  }
  if (lower.endsWith(".txt") || lower.endsWith(".json") || lower.endsWith(".jsonc")) return "text"
  return null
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
    const result = await listWorkspaceDocs(directory, abort.signal)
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

async function selectFile(relPath: string) {
  const directory = activeDirectory
  if (!directory || !relPath) return
  cancelFileLoad()
  const loadId = fileLoadId
  const abort = new AbortController()
  fileAbort = abort
  clearRawBlob()
  setPersistedState("selectedPath", relPath)
  persist()

  const entry = state.files.find((item) => item.path === relPath)
  const kind = entry?.kind ?? inferKind(relPath)
  setState({
    docLoading: true,
    docError: null,
    savedContent: "",
    draftContent: "",
    mtimeMs: entry?.mtimeMs ?? null,
    currentSize: entry?.size ?? 0,
    currentKind: kind,
    saving: false,
    saveNotice: null,
    conflictMtimeMs: null,
    diskChangedExternally: false,
  })

  try {
    if (kind === "pdf" || kind === "image") {
      const raw = await fetchWorkspaceRawBlob(directory, relPath, abort.signal)
      if (loadId !== fileLoadId || abort.signal.aborted || activeDirectory !== directory) {
        raw.revoke()
        return
      }
      rawRevoke = raw.revoke
      setState({
        rawBlobUrl: raw.blobUrl,
        rawMimeType: raw.mimeType,
        docLoading: false,
        currentKind: kind,
      })
      return
    }

    const result = await readWorkspaceDoc(directory, relPath, abort.signal)
    if (loadId !== fileLoadId || abort.signal.aborted || activeDirectory !== directory) return
    setState({
      savedContent: result.content,
      draftContent: result.content,
      mtimeMs: result.mtimeMs,
      currentSize: result.size,
      currentKind: result.kind,
      docLoading: false,
      docError: null,
    })
  } catch (error) {
    if (loadId !== fileLoadId || abort.signal.aborted || activeDirectory !== directory) return
    if (error instanceof Error && error.name === "AbortError") return
    setState("docLoading", false)
    setState("docError", errorMessage(error))
  } finally {
    if (fileAbort === abort) fileAbort = undefined
  }
}

async function openWorkbench() {
  setPersistedState("open", true)
  persist()
  await refreshFiles()
  const selected = persistedState.selectedPath
  if (selected && !state.docError) {
    const stillPresent = state.files.length === 0 || state.files.some((item) => item.path === selected)
    if (stillPresent) await selectFile(selected)
  }
}

function closeWorkbench() {
  setPersistedState("open", false)
  persist()
  resetRuntime()
}

function toggleWorkbench() {
  if (persistedState.open) {
    closeWorkbench()
    return
  }
  void openWorkbench()
}

function setSplitWidthPct(value: number) {
  setPersistedState("splitWidthPct", clampWidth(value))
  persist()
}

function setFilter(value: DocFilter) {
  setPersistedState("filter", value)
  persist()
}

function setViewMode(value: DocViewMode) {
  setPersistedState("viewMode", value)
  persist()
}

function setSearchQuery(value: string) {
  setState("searchQuery", value)
}

function setDraftContent(value: string) {
  setState("draftContent", value)
  setState("saveNotice", null)
}

function revertDraft() {
  setState("draftContent", state.savedContent)
  setState("saveNotice", "Reverted")
}

async function reloadFile() {
  const selected = persistedState.selectedPath
  if (selected) await selectFile(selected)
}

async function saveFile(options?: { force?: boolean }) {
  const directory = activeDirectory
  const relPath = persistedState.selectedPath
  if (!directory || !relPath || state.saving) return false
  if (state.currentKind !== "markdown" && state.currentKind !== "text") return false
  const content = state.draftContent
  setState("saving", true)
  setState("saveNotice", null)
  try {
    const result = await writeWorkspaceDoc({
      directory,
      path: relPath,
      content,
      expectedMtimeMs: state.mtimeMs ?? undefined,
      force: options?.force === true,
    })
    if (directory !== activeDirectory || persistedState.selectedPath !== relPath) return false
    setState("savedContent", content)
    setState("mtimeMs", result.mtimeMs)
    setState("currentSize", result.size)
    setState("conflictMtimeMs", null)
    setState("diskChangedExternally", false)
    setState("saveNotice", "Saved")
    setState("files", (files) =>
      files.map((entry) =>
        entry.path === relPath ? { ...entry, mtimeMs: result.mtimeMs, size: result.size } : entry,
      ),
    )
    return true
  } catch (error) {
    if (directory !== activeDirectory || persistedState.selectedPath !== relPath) return false
    if (error instanceof DocApiError && error.status === 409) {
      setState("conflictMtimeMs", error.currentMtimeMs ?? null)
      setState("saveNotice", null)
      return false
    }
    setState("saveNotice", `Save failed: ${errorMessage(error)}`)
    return false
  } finally {
    if (activeDirectory === directory && persistedState.selectedPath === relPath) setState("saving", false)
  }
}

async function forceOverwriteDisk() {
  return saveFile({ force: true })
}

async function checkExternalChanges() {
  if (!persistedState.open) return
  const directory = activeDirectory
  const relPath = persistedState.selectedPath
  if (!directory || !relPath || state.saving || state.docLoading || state.conflictMtimeMs !== null) return
  if (state.currentKind !== "markdown" && state.currentKind !== "text") return
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return
  if (typeof state.mtimeMs !== "number") return
  try {
    const result = await readWorkspaceDoc(directory, relPath)
    if (activeDirectory !== directory || persistedState.selectedPath !== relPath) return
    if (typeof state.mtimeMs !== "number" || Math.abs(result.mtimeMs - state.mtimeMs) <= 1) return
    if (state.draftContent === state.savedContent) {
      setState("savedContent", result.content)
      setState("draftContent", result.content)
      setState("mtimeMs", result.mtimeMs)
      setState("currentSize", result.size)
      setState("saveNotice", "Updated from disk")
      return
    }
    setState("diskChangedExternally", true)
  } catch {
    // Ignore transient external-check failures; the next poll retries.
  }
}

function releaseResources() {
  collapseInlineState()
}

function collapseInlineState() {
  cancelFileLoad()
  listAbort?.abort()
  listAbort = undefined
  clearRawBlob()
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
    selectedPath: () => persistedState.selectedPath,
    splitWidthPct: () => persistedState.splitWidthPct,
    filter: () => persistedState.filter,
    viewMode: () => persistedState.viewMode,
    isDirty: () => state.draftContent !== state.savedContent,
    openWorkbench,
    closeWorkbench,
    toggleWorkbench,
    selectFile,
    reloadFile,
    refreshFiles,
    saveFile,
    forceOverwriteDisk,
    revertDraft,
    setSplitWidthPct,
    setFilter,
    setViewMode,
    setSearchQuery,
    setDraftContent,
    checkExternalChanges,
    releaseResources,
  }
}

export type DocWorkbenchController = ReturnType<typeof useDocWorkbench>
