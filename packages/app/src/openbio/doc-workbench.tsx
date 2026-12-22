import fuzzysort from "fuzzysort"
import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, type ParentProps } from "solid-js"
import { Portal } from "solid-js/web"
import { TooltipV2 } from "@opencode-ai/ui/v2/tooltip-v2"
import { useTitlebarRightMount } from "@/components/titlebar"
import { useOpenBioPair } from "./pair"
import {
  findCompanionSourceFile,
  formatDocPromptBridge,
  type WorkspaceDocEntry,
  type WorkspaceDocKind,
} from "./doc-client"
import { renderMarkdownPreview } from "./doc-preview"
import { useDocWorkbench } from "./doc-state"
import { requestPromptFocus } from "./virtual-team-state"

function parentFolder(relPath: string) {
  const index = relPath.lastIndexOf("/")
  return index < 0 ? "workspace root" : relPath.slice(0, index)
}

function displayName(relPath: string) {
  const index = relPath.lastIndexOf("/")
  return index < 0 ? relPath : relPath.slice(index + 1)
}

function entryKindLabel(kind: WorkspaceDocKind) {
  if (kind === "markdown") return "MD"
  if (kind === "pdf") return "PDF"
  if (kind === "image") return "IMG"
  return "TXT"
}

export function OpenBioDocWorkspaceShell(props: ParentProps) {
  const openbio = useOpenBioPair()
  const workbench = useDocWorkbench()
  const isChat = () => openbio.mode() === "chat"

  createEffect(() => {
    if (isChat()) workbench.closeWorkbench()
  })

  return (
    <div
      data-component="openbio-workspace-split"
      data-doc-open={!isChat() && workbench.isOpen() ? "true" : undefined}
      class="openbio-workspace-split"
    >
      <div class="openbio-workspace-split-main">{props.children}</div>
      <Show when={!isChat()}>
        <OpenBioDocToggle />
        <Show when={workbench.isOpen()}>
          <DocWorkbench />
        </Show>
      </Show>
    </div>
  )
}

export function OpenBioDocToggle() {
  const workbench = useDocWorkbench()
  const rightMount = useTitlebarRightMount()

  return (
    <Show when={rightMount()} keyed>
      {(mount) => (
        <Portal mount={mount}>
          <TooltipV2 placement="bottom" value="Open workspace documents and PDFs">
            <button
              type="button"
              data-testid="openbio-doc-toggle-btn"
              data-openbio-doc-toggle
              data-active={workbench.isOpen() ? "" : undefined}
              class="openbio-doc-toggle"
              aria-expanded={workbench.isOpen()}
              aria-controls="openbio-doc-workbench"
              onClick={() => workbench.toggleWorkbench()}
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
            </button>
          </TooltipV2>
        </Portal>
      )}
    </Show>
  )
}

function wordCount(text: string) {
  const trimmed = text.trim()
  if (!trimmed) return 0
  return trimmed.split(/\s+/).length
}

export function DocWorkbench() {
  const workbench = useDocWorkbench()
  const openbio = useOpenBioPair()
  const [pickerOpen, setPickerOpen] = createSignal(false)
  const [selectionText, setSelectionText] = createSignal("")
  let rootRef: HTMLDivElement | undefined
  let previewRef: HTMLDivElement | undefined
  let editorRef: HTMLTextAreaElement | undefined

  const currentKind = () => workbench.state.currentKind
  const isMarkdown = () => currentKind() === "markdown"
  const isEditor = () => currentKind() === "text" || (isMarkdown() && workbench.viewMode() === "edit")
  const selectedEntry = createMemo(() =>
    workbench.state.files.find((entry) => entry.path === workbench.selectedPath()),
  )
  const companionSource = createMemo(() => {
    const path = workbench.selectedPath()
    if (!path || currentKind() !== "pdf") return undefined
    return findCompanionSourceFile(path, workbench.state.files)
  })

  const filteredFiles = createMemo(() => {
    const filter = workbench.filter()
    const files = workbench.state.files.filter((entry) => {
      if (filter === "markdown") return entry.kind === "markdown"
      if (filter === "pdf") return entry.kind === "pdf"
      return true
    })
    const query = workbench.state.searchQuery.trim()
    if (!query) return files
    return fuzzysort
      .go(query, files, { keys: ["path", "name"], limit: 300 })
      .map((result) => result.obj)
  })

  const quickFiles = createMemo(() =>
    workbench.state.files
      .filter((entry) => entry.kind === "markdown" || entry.kind === "pdf")
      .slice(0, 10),
  )

  const readPreviewSelection = () => {
    if (typeof window === "undefined") return ""
    const selection = window.getSelection()
    if (!selection || selection.isCollapsed) return ""
    const text = selection.toString().trim()
    if (!text) return ""
    const anchor = selection.anchorNode
    const focus = selection.focusNode
    if (previewRef && anchor && focus && previewRef.contains(anchor) && previewRef.contains(focus)) return text
    return ""
  }

  const updatePreviewSelection = () => {
    const selected = readPreviewSelection()
    if (selected) setSelectionText(selected)
  }

  const updateEditorSelection = () => {
    const editor = editorRef
    if (!editor) return
    const { selectionStart, selectionEnd, value } = editor
    if (selectionEnd > selectionStart) setSelectionText(value.slice(selectionStart, selectionEnd))
  }

  const captureSelection = () => {
    const editor = editorRef
    if (editor && isEditor()) {
      const { selectionStart, selectionEnd, value } = editor
      if (selectionEnd > selectionStart) return value.slice(selectionStart, selectionEnd)
    }
    const live = readPreviewSelection()
    if (live) return live
    return selectionText()
  }

  const isPdfOrImage = (kind: WorkspaceDocKind | null) => kind === "pdf" || kind === "image"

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

  const save = () => {
    void workbench.saveFile()
  }

  const bridgeToComposer = async (action: "plan" | "agent") => {
    const path = workbench.selectedPath()
    if (!path) return
    const kind = currentKind() ?? selectedEntry()?.kind ?? "markdown"
    const companion = kind === "pdf" ? companionSource() : undefined
    const prompt = formatDocPromptBridge({
      action,
      path,
      kind,
      companionSourcePath: companion?.path,
      selection: captureSelection(),
    })
    await openbio.select(action === "plan" ? "plan" : "agent", prompt, { autoSubmit: false })
    window.setTimeout(() => requestPromptFocus(), 60)
  }

  const openTab = () => {
    const url = workbench.state.rawBlobUrl
    if (!url) return
    window.open(url, "_blank", "noopener,noreferrer")
  }

  createEffect(
    on(
      () => workbench.selectedPath(),
      () => {
        setSelectionText("")
        setPickerOpen(false)
      },
      { defer: true },
    ),
  )

  onMount(() => {
    const check = () => {
      if (!workbench.isOpen()) return
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return
      void workbench.checkExternalChanges()
    }
    const timer = window.setInterval(check, 4500)
    const onSelectionChange = () => updatePreviewSelection()
    window.addEventListener("focus", check)
    document.addEventListener("selectionchange", onSelectionChange)
    onCleanup(() => {
      window.clearInterval(timer)
      window.removeEventListener("focus", check)
      document.removeEventListener("selectionchange", onSelectionChange)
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
        aria-label="Resize document workbench"
        onPointerDown={startResize}
      />

      <header class="openbio-doc-toolbar">
        <div class="openbio-doc-toolbar-row">
          <button
            type="button"
            data-testid="openbio-doc-picker-btn"
            class="openbio-doc-toolbar-btn openbio-doc-picker-btn"
            aria-expanded={pickerOpen()}
            onClick={() => setPickerOpen((value) => !value)}
          >
            <span class="openbio-doc-picker-label">Documents</span>
            <span class="openbio-doc-picker-current">
              {workbench.selectedPath() ? displayName(workbench.selectedPath()!) : "Choose a file"}
            </span>
          </button>

          <Show when={isMarkdown()}>
            <div class="openbio-doc-mode-switch" role="group" aria-label="Markdown view mode">
              <button
                type="button"
                data-testid="openbio-doc-mode-preview"
                aria-pressed={workbench.viewMode() === "preview"}
                class="openbio-doc-segment"
                onClick={() => workbench.setViewMode("preview")}
              >
                Preview
              </button>
              <button
                type="button"
                data-testid="openbio-doc-mode-edit"
                aria-pressed={workbench.viewMode() === "edit"}
                class="openbio-doc-segment"
                onClick={() => workbench.setViewMode("edit")}
              >
                Edit
              </button>
            </div>
          </Show>

          <Show when={currentKind() === "pdf" && companionSource()}>
            {(companion) => (
              <button
                type="button"
                data-testid="openbio-doc-companion-btn"
                class="openbio-doc-chip-btn"
                onClick={() => void workbench.selectFile(companion().path)}
              >
                Open Source ({companion().name})
              </button>
            )}
          </Show>

          <Show when={currentKind() === "pdf"}>
            <button type="button" class="openbio-doc-chip-btn" onClick={openTab}>
              Open in Tab
            </button>
          </Show>

          <div class="openbio-doc-toolbar-spacer" />

          <button
            type="button"
            data-testid="openbio-doc-review-plan-btn"
            class="openbio-doc-action-btn"
            disabled={!workbench.selectedPath() || workbench.state.docLoading}
            onClick={() => void bridgeToComposer("plan")}
          >
            Review in Plan
          </button>
          <button
            type="button"
            data-testid="openbio-doc-edit-agent-btn"
            class="openbio-doc-action-btn openbio-doc-action-primary"
            disabled={!workbench.selectedPath() || workbench.state.docLoading}
            onClick={() => void bridgeToComposer("agent")}
          >
            Edit in Agent →
          </button>
          <button
            type="button"
            data-testid="openbio-doc-close-btn"
            class="openbio-doc-close-btn"
            aria-label="Close document workbench"
            onClick={() => workbench.closeWorkbench()}
          >
            ×
          </button>
        </div>
      </header>

      <Show when={pickerOpen()}>
        <section class="openbio-doc-picker-panel" data-component="openbio-doc-picker">
          <div class="openbio-doc-picker-search-row">
            <input
              type="search"
              data-testid="openbio-doc-search"
              class="openbio-doc-search"
              placeholder="Search workspace documents"
              value={workbench.state.searchQuery}
              onInput={(event) => workbench.setSearchQuery(event.currentTarget.value)}
            />
            <button
              type="button"
              class="openbio-doc-chip-btn"
              disabled={workbench.state.loadingList}
              onClick={() => void workbench.refreshFiles()}
            >
              {workbench.state.loadingList ? "Refreshing…" : "Refresh"}
            </button>
          </div>
          <div class="openbio-doc-filter-row" role="group" aria-label="Document type filter">
            <For each={["all", "markdown", "pdf"] as const}>
              {(filter) => (
                <button
                  type="button"
                  class="openbio-doc-filter-chip"
                  data-filter={filter}
                  aria-pressed={workbench.filter() === filter}
                  onClick={() => workbench.setFilter(filter)}
                >
                  {filter === "all" ? "All" : filter === "markdown" ? "Markdown" : "PDF"}
                </button>
              )}
            </For>
          </div>

          <Show when={workbench.state.listError}>
            {(error) => <div class="openbio-doc-inline-error">{error()}</div>}
          </Show>

          <div class="openbio-doc-picker-list" role="listbox" aria-label="Workspace documents">
            <Show
              when={filteredFiles().length > 0}
              fallback={
                <div class="openbio-doc-picker-empty">
                  {workbench.state.loadingList
                    ? "Loading documents…"
                    : workbench.state.files.length === 0
                      ? "No workspace Markdown, PDF, or text files found."
                      : "No matching documents."}
                </div>
              }
            >
              <For each={filteredFiles()}>
                {(file) => (
                  <button
                    type="button"
                    data-testid="openbio-doc-item"
                    data-doc-path={file.path}
                    data-doc-kind={file.kind}
                    class="openbio-doc-picker-item"
                    aria-selected={workbench.selectedPath() === file.path}
                    onClick={() => {
                      setPickerOpen(false)
                      void workbench.selectFile(file.path)
                    }}
                  >
                    <span class="openbio-doc-kind-badge" data-kind={file.kind}>
                      {entryKindLabel(file.kind)}
                    </span>
                    <span class="openbio-doc-item-text">
                      <span class="openbio-doc-item-name">{file.name}</span>
                      <span class="openbio-doc-item-folder">{parentFolder(file.path)}</span>
                    </span>
                  </button>
                )}
              </For>
            </Show>
          </div>
        </section>
      </Show>

      <Show when={workbench.state.diskChangedExternally}>
        <div class="openbio-doc-banner" data-testid="openbio-doc-disk-changed" role="status">
          <span>File updated on disk</span>
          <button
            type="button"
            class="openbio-doc-banner-btn"
            onClick={() => void workbench.reloadFile()}
          >
            Reload
          </button>
        </div>
      </Show>

      <Show when={workbench.state.conflictMtimeMs !== null}>
        <div class="openbio-doc-banner openbio-doc-banner-conflict" data-testid="openbio-doc-conflict" role="alert">
          <span>409 Conflict · File changed on disk since last load</span>
          <button
            type="button"
            class="openbio-doc-banner-btn"
            onClick={() => void workbench.reloadFile()}
          >
            Reload Disk Version
          </button>
          <button
            type="button"
            class="openbio-doc-banner-btn openbio-doc-banner-btn-danger"
            disabled={workbench.state.saving}
            onClick={() => void workbench.forceOverwriteDisk()}
          >
            Overwrite Disk
          </button>
        </div>
      </Show>

      <div class="openbio-doc-body">
        <Show when={workbench.state.docLoading}>
          <div class="openbio-doc-loading" data-testid="openbio-doc-loading">
            Loading document…
          </div>
        </Show>

        <Show when={!workbench.state.docLoading && workbench.state.docError}>
          {(error) => (
            <div class="openbio-doc-error" data-testid="openbio-doc-error" role="alert">
              <strong>Unable to load document</strong>
              <span>{error()}</span>
              <button
                type="button"
                class="openbio-doc-banner-btn"
                onClick={() => {
                  if (workbench.selectedPath()) void workbench.reloadFile()
                  else void workbench.refreshFiles()
                }}
              >
                Retry
              </button>
            </div>
          )}
        </Show>

        <Show when={!workbench.state.docLoading && !workbench.state.docError && !workbench.selectedPath()}>
          <div class="openbio-doc-empty" data-testid="openbio-doc-empty">
            <div class="openbio-doc-empty-title">Workspace Documents</div>
            <p class="openbio-doc-empty-copy">
              Choose a Markdown draft, regulatory text file, or PDF from this workspace to preview, review, or
              edit it without leaving your session.
            </p>
            <button
              type="button"
              class="openbio-doc-action-btn"
              onClick={() => setPickerOpen(true)}
            >
              Browse documents
            </button>
            <Show when={quickFiles().length > 0}>
              <div class="openbio-doc-quick-list">
                <div class="openbio-doc-quick-label">Workspace documents</div>
                <For each={quickFiles()}>
                  {(file) => (
                    <button
                      type="button"
                      class="openbio-doc-quick-item"
                      data-testid="openbio-doc-quick-item"
                      data-doc-path={file.path}
                      onClick={() => void workbench.selectFile(file.path)}
                    >
                      <span class="openbio-doc-kind-badge" data-kind={file.kind}>
                        {entryKindLabel(file.kind)}
                      </span>
                      <span class="openbio-doc-quick-path">{file.path}</span>
                    </button>
                  )}
                </For>
              </div>
            </Show>
          </div>
        </Show>

        <Show
          when={
            !workbench.state.docLoading &&
            !workbench.state.docError &&
            workbench.selectedPath() &&
            isPdfOrImage(currentKind()) &&
            !isEditor()
          }
        >
          <Show when={currentKind() === "pdf"}>
            <div class="openbio-doc-pdf-wrap" data-component="openbio-doc-pdf-viewer">
              <Show
                when={workbench.state.rawBlobUrl}
                fallback={<div class="openbio-doc-loading">Preparing PDF preview…</div>}
              >
                {(url) => (
                  <iframe
                    data-testid="openbio-doc-pdf-frame"
                    class="openbio-doc-pdf-frame"
                    title={`PDF preview: ${displayName(workbench.selectedPath() ?? "document")}`}
                    src={url()}
                  />
                )}
              </Show>
              <div class="openbio-doc-pdf-caption">
                {companionSource()
                  ? `PDF preview · edits apply to source ${companionSource()!.name}`
                  : "PDF preview · local offline viewer"}
              </div>
            </div>
          </Show>
          <Show when={currentKind() === "image"}>
            <div class="openbio-doc-image-wrap">
              <Show
                when={workbench.state.rawBlobUrl}
                fallback={<div class="openbio-doc-loading">Preparing image preview…</div>}
              >
                {(url) => (
                  <img
                    data-testid="openbio-doc-image"
                    class="openbio-doc-image"
                    alt={displayName(workbench.selectedPath() ?? "image")}
                    src={url()}
                  />
                )}
              </Show>
            </div>
          </Show>
        </Show>

        <Show
          when={
            !workbench.state.docLoading &&
            !workbench.state.docError &&
            workbench.selectedPath() &&
            !isPdfOrImage(currentKind()) &&
            isMarkdown() &&
            workbench.viewMode() === "preview"
          }
        >
          <div class="openbio-doc-preview-wrap">
            <div
              ref={previewRef}
              data-testid="openbio-doc-preview"
              class="openbio-doc-preview openbio-doc-prose"
              onMouseUp={updatePreviewSelection}
              onKeyUp={updatePreviewSelection}
              innerHTML={renderMarkdownPreview(workbench.state.draftContent)}
            />
          </div>
          <div class="openbio-doc-footer">
            <span class="openbio-doc-footer-meta">
              {wordCount(workbench.state.draftContent)} words
            </span>
            <span
              class="openbio-doc-dirty"
              data-dirty={workbench.isDirty() ? "true" : "false"}
              data-testid="openbio-doc-dirty"
            >
              {workbench.state.saveNotice
                ? workbench.state.saveNotice
                : workbench.isDirty()
                  ? "Unsaved changes"
                  : "Saved"}
            </span>
            <div class="openbio-doc-footer-spacer" />
            <button
              type="button"
              class="openbio-doc-footer-btn"
              disabled={!workbench.isDirty() || workbench.state.saving}
              onClick={() => workbench.revertDraft()}
            >
              Revert
            </button>
            <button
              type="button"
              data-testid="openbio-doc-save-btn"
              class="openbio-doc-footer-btn openbio-doc-footer-btn-primary"
              disabled={!workbench.isDirty() || workbench.state.saving}
              onClick={save}
            >
              {workbench.state.saving ? "Saving…" : "Save"}
            </button>
          </div>
        </Show>

        <Show
          when={
            !workbench.state.docLoading &&
            !workbench.state.docError &&
            workbench.selectedPath() &&
            !isPdfOrImage(currentKind()) &&
            isEditor()
          }
        >
          <textarea
            ref={editorRef}
            data-testid="openbio-doc-editor"
            class="openbio-doc-editor"
            value={workbench.state.draftContent}
            spellcheck={false}
            aria-label={`Edit ${displayName(workbench.selectedPath() ?? "document")}`}
            onInput={(event) => workbench.setDraftContent(event.currentTarget.value)}
            onSelect={updateEditorSelection}
            onKeyDown={(event) => {
              if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
                event.preventDefault()
                save()
              }
            }}
          />
          <div class="openbio-doc-footer">
            <span class="openbio-doc-footer-meta">
              {wordCount(workbench.state.draftContent)} words
            </span>
            <span
              class="openbio-doc-dirty"
              data-dirty={workbench.isDirty() ? "true" : "false"}
              data-testid="openbio-doc-dirty"
            >
              {workbench.state.saveNotice
                ? workbench.state.saveNotice
                : workbench.isDirty()
                  ? "Unsaved changes"
                  : "Saved"}
            </span>
            <div class="openbio-doc-footer-spacer" />
            <button
              type="button"
              class="openbio-doc-footer-btn"
              disabled={!workbench.isDirty() || workbench.state.saving}
              onClick={() => workbench.revertDraft()}
            >
              Revert
            </button>
            <button
              type="button"
              data-testid="openbio-doc-save-btn"
              class="openbio-doc-footer-btn openbio-doc-footer-btn-primary"
              disabled={!workbench.isDirty() || workbench.state.saving}
              onClick={save}
            >
              {workbench.state.saving ? "Saving…" : "Save"}
            </button>
          </div>
        </Show>
      </div>
    </aside>
  )
}
