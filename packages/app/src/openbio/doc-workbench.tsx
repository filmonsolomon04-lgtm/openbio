import fuzzysort from "fuzzysort"
import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, type ParentProps } from "solid-js"
import { TooltipV2 } from "@opencode-ai/ui/v2/tooltip-v2"
import { useParams } from "@solidjs/router"
import { useLanguage } from "@/context/language"
import { useSync } from "@/context/sync"
import {
  createAutoOpenDocTracker,
  extractOpenDocDirectives,
  isArchivedDocPath,
  type AttachedPdfContext,
  type WorkspacePdfEntry,
} from "./doc-client"
import {
  attachDocToComposer,
  useDocWorkbench,
  useDocWorkbenchHeader,
  type DocWorkbenchController,
} from "./doc-state"
import { useOpenBioPair, type OpenBioPairController } from "./pair"
import { requestPromptFocus } from "./virtual-team-state"

function parentFolder(relPath: string) {
  const index = relPath.lastIndexOf("/")
  return relPath.slice(0, index)
}

function displayName(relPath: string) {
  const index = relPath.lastIndexOf("/")
  return index < 0 ? relPath : relPath.slice(index + 1)
}

function entryArchived(entry: WorkspacePdfEntry) {
  return entry.archived === true || isArchivedDocPath(entry.path)
}

function sortActiveFirst(entries: readonly WorkspacePdfEntry[]) {
  return [...entries].sort((a, b) => {
    const archivedA = entryArchived(a)
    const archivedB = entryArchived(b)
    if (archivedA !== archivedB) return archivedA ? 1 : -1
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0
  })
}

export function OpenBioDocWorkspaceShell(props: ParentProps) {
  const openbio = useOpenBioPair()
  const workbench = useDocWorkbench()

  return (
    <div
      data-component="openbio-workspace-split"
      data-doc-open={workbench.isOpen() ? "true" : undefined}
      class="openbio-workspace-split"
    >
      <div class="openbio-workspace-split-main">{props.children}</div>
      <OpenBioDocAutoOpenWatcher mode={openbio.mode} workbench={workbench} />
      <Show when={workbench.isOpen()}>
        <DocWorkbench openbio={openbio} />
      </Show>
    </div>
  )
}

type RawPart = {
  type: string
  text?: string
  synthetic?: boolean
  ignored?: boolean
}

function rawAssistantText(parts: readonly RawPart[]) {
  return parts
    .filter((part) => part.type === "text" && !part.synthetic && !part.ignored)
    .map((part) => (typeof part.text === "string" ? part.text.trim() : ""))
    .filter(Boolean)
    .join("\n\n")
}

export function OpenBioDocAutoOpenWatcher(props: {
  mode: () => "agent" | "plan" | "chat"
  workbench: DocWorkbenchController
}) {
  const params = useParams<{ id?: string }>()
  const sync = useSync()
  const tracker = createAutoOpenDocTracker()

  createEffect(() => {
    const sessionID = params.id
    if (!sessionID) return
    const messages = sync().data.message[sessionID] ?? []
    if (!tracker.isPrimed(sessionID)) tracker.prime(sessionID, messages.map((message) => message.id))
    const mode = props.mode()
    const idle = (sync().data.session_status?.[sessionID]?.type ?? "idle") === "idle"

    for (const message of messages) {
      if (message.role !== "assistant") continue
      if (tracker.isHistorical(sessionID, message.id)) continue
      const completed = typeof message.time?.completed === "number" || idle
      if (!completed) continue
      if (mode !== "plan" && mode !== "agent") {
        tracker.ignore(sessionID, message.id)
        continue
      }
      const raw = rawAssistantText(sync().data.part[message.id] ?? [])
      if (!raw.trim()) continue
      const directives = extractOpenDocDirectives(raw)
      if (directives.length === 0) {
        tracker.ignore(sessionID, message.id)
        continue
      }
      if (
        !tracker.claim({
          sessionID,
          messageID: message.id,
          completed: true,
          text: raw,
          mode,
        })
      ) {
        continue
      }
      for (const directive of directives) {
        void props.workbench.openRequestedPdf(directive)
      }
    }
  })

  return null
}

export function OpenBioDocToggle() {
  const header = useDocWorkbenchHeader()

  return (
    <TooltipV2 placement="bottom" value="Open project PDFs in the read-only viewer">
      <button
        type="button"
        data-testid="openbio-doc-toggle-btn"
        data-openbio-doc-toggle
        data-active={header.isOpen() ? "" : undefined}
        class="openbio-doc-toggle"
        aria-expanded={header.isOpen()}
        aria-controls="openbio-doc-workbench"
        onClick={() => header.toggle()}
      >
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
          <path
            d="M4 2.5h5l3 3v8H4zM9 2.5v3h3M6 8h4M6 10.5h4"
            stroke="currentColor"
            stroke-width="1.25"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
        <span>Documents</span>
        <Show when={header.tabCount() > 0}>
          <span data-testid="openbio-doc-toggle-count" class="openbio-doc-toggle-count">
            {header.tabCount()}
          </span>
        </Show>
      </button>
    </TooltipV2>
  )
}

export function DocWorkbench(props: { openbio: OpenBioPairController }) {
  const workbench = useDocWorkbench()
  const language = useLanguage()
  const [pickerOpen, setPickerOpen] = createSignal(false)
  let rootRef: HTMLDivElement | undefined
  let pickerRef: HTMLElement | undefined
  let browseRef: HTMLButtonElement | undefined

  const isChat = () => props.openbio.mode() === "chat"
  const activePath = () => workbench.activeTab()
  const activeEntry = createMemo<WorkspacePdfEntry | undefined>(() =>
    workbench.state.files.find((entry) => entry.path === activePath()),
  )
  const activeArchived = () => {
    const path = activePath()
    if (!path) return false
    const entry = activeEntry()
    return entry ? entryArchived(entry) : isArchivedDocPath(path)
  }
  const pathArchived = (path: string) => {
    const entry = workbench.state.files.find((item) => item.path === path)
    return entry ? entryArchived(entry) : isArchivedDocPath(path)
  }

  const filteredFiles = createMemo(() => {
    const files = workbench.state.files
    const query = workbench.state.searchQuery.trim()
    if (!query) return sortActiveFirst(files)
    return sortActiveFirst(
      fuzzysort.go(query, files, { keys: ["path", "name"], limit: 300 }).map((result) => result.obj),
    )
  })

  const quickFiles = createMemo(() => sortActiveFirst(workbench.state.files).slice(0, 12))

  let resizeActive = false
  const startResize = (event: PointerEvent) => {
    if (event.button !== 0 || !rootRef) return
    event.preventDefault()
    const container = rootRef.parentElement
    if (!container) return
    const width = container.getBoundingClientRect().width
    if (width <= 0) return
    const startX = event.clientX
    const startPct = workbench.splitWidthPct()
    resizeActive = true
    const onMove = (move: PointerEvent) => {
      if (!resizeActive) return
      const next = startPct + ((startX - move.clientX) / width) * 100
      workbench.setSplitWidthPct(next)
    }
    const onUp = () => {
      resizeActive = false
      window.removeEventListener("pointermove", onMove)
      window.removeEventListener("pointerup", onUp)
    }
    window.addEventListener("pointermove", onMove)
    window.addEventListener("pointerup", onUp)
  }

  const bridgeToComposer = async (action: "plan" | "agent") => {
    const pdfPath = activePath()
    if (!pdfPath) return
    const entry = activeEntry()
    const doc: AttachedPdfContext = {
      pdfPath,
      name: entry?.name ?? displayName(pdfPath),
      ...(entry?.companionSourcePath ? { companionSourcePath: entry.companionSourcePath } : {}),
      archived: entry ? entryArchived(entry) : isArchivedDocPath(pdfPath),
      action,
    }
    await props.openbio.select(action === "plan" ? "plan" : "agent")
    attachDocToComposer(doc)
    window.setTimeout(() => requestPromptFocus(), 60)
  }

  const openTab = () => {
    const url = workbench.state.rawBlobUrl
    if (!url) return
    window.open(url, "_blank", "noopener,noreferrer")
  }

  createEffect(
    on(
      () => workbench.activeTab(),
      () => setPickerOpen(false),
      { defer: true },
    ),
  )

  onMount(() => {
    void workbench.ensureWorkbenchLoaded()
    const check = () => {
      if (!workbench.isOpen()) return
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return
      void workbench.checkPdfUpdates()
    }
    const timer = window.setInterval(check, 5000)
    window.addEventListener("focus", check)
    const onPointerDown = (event: PointerEvent) => {
      if (!pickerOpen()) return
      const target = event.target as Node | null
      if (!target) return
      if (pickerRef?.contains(target) || browseRef?.contains(target)) return
      setPickerOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !pickerOpen()) return
      event.preventDefault()
      event.stopPropagation()
      setPickerOpen(false)
    }
    document.addEventListener("pointerdown", onPointerDown)
    window.addEventListener("keydown", onKeyDown)
    onCleanup(() => {
      window.clearInterval(timer)
      window.removeEventListener("focus", check)
      document.removeEventListener("pointerdown", onPointerDown)
      window.removeEventListener("keydown", onKeyDown)
    })
  })

  onCleanup(() => {
    workbench.releaseResources()
  })

  return (
    <aside
      id="openbio-doc-workbench"
      ref={rootRef}
      data-testid="openbio-doc-workbench"
      data-component="openbio-doc-workbench"
      class="openbio-doc-workbench"
      style={{ width: `${workbench.splitWidthPct()}%` }}
    >
      <div
        data-testid="openbio-doc-resize-handle"
        class="openbio-doc-resize-handle"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize PDF viewer"
        onPointerDown={startResize}
      />

      <header class="openbio-doc-header">
        <div class="openbio-doc-tabbar" data-testid="openbio-doc-tabbar">
          <button
            type="button"
            ref={browseRef}
            data-testid="openbio-doc-browse-btn"
            class="openbio-doc-browse-btn"
            aria-label="Browse project files"
            aria-expanded={pickerOpen()}
            onClick={() => setPickerOpen((value) => !value)}
          >
            + Files
          </button>
          <div class="openbio-doc-tabs" role="tablist" aria-label="Open PDF tabs">
            <For each={workbench.tabs()}>
              {(path) => {
                const active = () => activePath() === path
                return (
                  <div
                    data-testid="openbio-doc-tab"
                    data-path={path}
                    data-active={active() ? "" : undefined}
                    role="tab"
                    tabIndex={0}
                    aria-selected={active()}
                    title={path}
                    class="openbio-doc-tab"
                    onClick={() => void workbench.selectPdfTab(path)}
                    onKeyDown={(event) => {
                      if (event.key !== "Enter" && event.key !== " ") return
                      event.preventDefault()
                      void workbench.selectPdfTab(path)
                    }}
                  >
                    <span class="openbio-doc-tab-name">{displayName(path)}</span>
                    <Show when={pathArchived(path)}>
                      <span
                        data-testid="openbio-doc-tab-archived-badge"
                        class="openbio-doc-archived-badge"
                      >
                        {language.t("openbio.doc.archived")}
                      </span>
                    </Show>
                    <button
                      type="button"
                      data-testid="openbio-doc-tab-close"
                      class="openbio-doc-tab-close"
                      aria-label={`Close ${displayName(path)}`}
                      title="Close tab"
                      onClick={(event) => {
                        event.preventDefault()
                        event.stopPropagation()
                        void workbench.closePdfTab(path)
                      }}
                    >
                      ×
                    </button>
                  </div>
                )
              }}
            </For>
          </div>
          <button
            type="button"
            data-testid="openbio-doc-collapse-btn"
            class="openbio-doc-collapse-btn"
            aria-label="Collapse PDF pane"
            title="Collapse PDF pane"
            onClick={() => workbench.collapseWorkbench()}
          >
            «
          </button>
        </div>

        <Show when={activePath()}>
          <div class="openbio-doc-action-bar" data-testid="openbio-doc-action-bar">
            <Show
              when={!isChat()}
              fallback={
                <span data-testid="openbio-doc-chat-isolated-badge" class="openbio-doc-chat-isolated">
                  Chat AI cannot access project files
                </span>
              }
            >
              <button
                type="button"
                data-testid="openbio-doc-review-plan-btn"
                class="openbio-doc-action-btn"
                disabled={workbench.state.pdfLoading}
                onClick={() => void bridgeToComposer("plan")}
              >
                Suggest Edits in Plan
              </button>
              <button
                type="button"
                data-testid="openbio-doc-edit-agent-btn"
                class="openbio-doc-action-btn openbio-doc-action-primary"
                disabled={workbench.state.pdfLoading}
                onClick={() => void bridgeToComposer("agent")}
              >
                Send Edit to Agent →
              </button>
            </Show>
            <Show when={activeArchived()}>
              <span
                data-testid="openbio-doc-active-archived-badge"
                class="openbio-doc-archived-badge"
              >
                {language.t("openbio.doc.archived")}
              </span>
            </Show>
            <span data-testid="openbio-doc-readonly-pill" class="openbio-doc-readonly-pill">
              Read-only PDF
            </span>
            <Show when={workbench.state.pdfUpdatedNotice}>
              {(notice) => (
                <span data-testid="openbio-doc-updated-pill" class="openbio-doc-updated-pill" role="status">
                  {notice()}
                </span>
              )}
            </Show>
            <div class="openbio-doc-action-spacer" />
            <button
              type="button"
              data-testid="openbio-doc-open-tab-btn"
              class="openbio-doc-chip-btn"
              disabled={!workbench.state.rawBlobUrl}
              onClick={openTab}
            >
              Open in Tab
            </button>
          </div>
        </Show>
      </header>

      <Show when={pickerOpen()}>
        <section
          ref={pickerRef}
          data-testid="openbio-doc-picker"
          class="openbio-doc-picker-panel"
          data-component="openbio-doc-picker"
        >
          <div class="openbio-doc-picker-search-row">
            <input
              type="search"
              data-testid="openbio-doc-search"
              class="openbio-doc-search"
              placeholder="Search project files..."
              value={workbench.state.searchQuery}
              onInput={(event) => workbench.setSearchQuery(event.currentTarget.value)}
            />
            <button
              type="button"
              class="openbio-doc-chip-btn"
              data-testid="openbio-doc-refresh-btn"
              disabled={workbench.state.loadingList}
              onClick={() => void workbench.refreshFiles()}
            >
              {workbench.state.loadingList ? "Refreshing…" : "Refresh"}
            </button>
          </div>

          <Show when={workbench.state.listError}>
            {(error) => <div class="openbio-doc-inline-error">{error()}</div>}
          </Show>

          <div class="openbio-doc-picker-list" role="listbox" aria-label="Project PDFs">
            <Show
              when={filteredFiles().length > 0}
              fallback={
                <div class="openbio-doc-picker-empty">
                  {workbench.state.loadingList
                    ? "Loading project files…"
                    : workbench.state.files.length === 0
                      ? "No documents in this project yet"
                      : "No matching PDFs."}
                </div>
              }
            >
              <For each={filteredFiles()}>
                {(file) => (
                  <button
                    type="button"
                    data-testid="openbio-doc-item"
                    data-doc-path={file.path}
                    data-doc-kind="pdf"
                    class="openbio-doc-picker-item"
                    aria-selected={activePath() === file.path}
                    onClick={() => {
                      setPickerOpen(false)
                      workbench.setSearchQuery("")
                      void workbench.openPdfTab(file.path)
                    }}
                  >
                    <span class="openbio-doc-kind-badge" data-kind="pdf">
                      PDF
                    </span>
                    <span class="openbio-doc-item-text">
                      <span class="openbio-doc-item-name">{file.name}</span>
                      <span class="openbio-doc-item-folder">{parentFolder(file.path)}</span>
                    </span>
                    <Show when={entryArchived(file)}>
                      <span
                        data-testid="openbio-doc-archived-badge"
                        class="openbio-doc-archived-badge"
                      >
                        {language.t("openbio.doc.archived")}
                      </span>
                    </Show>
                  </button>
                )}
              </For>
            </Show>
          </div>
        </section>
      </Show>

      <div class="openbio-doc-body">
        <Show when={workbench.state.pdfLoading}>
          <div class="openbio-doc-loading" data-testid="openbio-doc-loading">
            Loading PDF…
          </div>
        </Show>

        <Show when={!workbench.state.pdfLoading && workbench.state.pdfError}>
          {(error) => (
            <div class="openbio-doc-error" data-testid="openbio-doc-error" role="alert">
              <strong>Unable to load PDF</strong>
              <span>{error()}</span>
              <button
                type="button"
                class="openbio-doc-banner-btn"
                onClick={() => void workbench.reloadActivePdf()}
              >
                Retry
              </button>
            </div>
          )}
        </Show>

        <Show
          when={
            !workbench.state.pdfLoading &&
            !workbench.state.pdfError &&
            workbench.tabs().length === 0
          }
        >
          <div class="openbio-doc-empty" data-testid="openbio-doc-empty">
            <div class="openbio-doc-empty-title">Project files</div>
            <Show
              when={quickFiles().length > 0}
              fallback={
                <p class="openbio-doc-empty-copy">
                  {workbench.state.loadingList
                    ? "Loading project files…"
                    : "No documents in this project yet"}
                </p>
              }
            >
              <p class="openbio-doc-empty-copy">
                Choose a project PDF to read it side-by-side. This viewer is strictly read-only — ask Agent
                to edit and recompile documents.
              </p>
              <div class="openbio-doc-quick-list">
                <div class="openbio-doc-quick-label">Project files</div>
                <For each={quickFiles()}>
                  {(file) => (
                    <button
                      type="button"
                      class="openbio-doc-quick-item"
                      data-testid="openbio-doc-quick-item"
                      data-doc-path={file.path}
                      onClick={() => void workbench.openPdfTab(file.path)}
                    >
                      <span class="openbio-doc-kind-badge" data-kind="pdf">
                        PDF
                      </span>
                      <span class="openbio-doc-quick-path">{file.path}</span>
                    </button>
                  )}
                </For>
              </div>
            </Show>
            <button type="button" class="openbio-doc-action-btn" onClick={() => setPickerOpen(true)}>
              Browse PDFs
            </button>
          </div>
        </Show>

        <Show
          when={
            !workbench.state.pdfLoading &&
            !workbench.state.pdfError &&
            activePath() &&
            workbench.state.rawBlobUrl
          }
        >
          <div class="openbio-doc-pdf-wrap" data-component="openbio-doc-pdf-viewer">
            <iframe
              data-testid="openbio-doc-pdf-frame"
              class="openbio-doc-pdf-frame"
              title={`PDF preview: ${displayName(activePath() ?? "document")}`}
              src={workbench.state.rawBlobUrl ?? undefined}
            />
          </div>
        </Show>
      </div>
    </aside>
  )
}
