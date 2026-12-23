import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { Portal } from "solid-js/web"
import { useParams } from "@solidjs/router"
import { TooltipV2 } from "@opencode-ai/ui/v2/tooltip-v2"
import { useLanguage } from "@/context/language"
import { useSDK } from "@/context/sdk"
import { useSync } from "@/context/sync"
import {
  captureAuditTurnSnapshot,
  createAuditRecordTracker,
  filterAuditEntriesByDocument,
  formatAuditLedgerCsv,
  formatAuditReportMarkdown,
  listAuditDocumentPaths,
  type AuditEntry,
  type AuditIntegrity,
  type AuditRecordChangePayload,
} from "./audit-client"
import {
  createOpenAuditTracker,
  setAuditMode,
  useAuditHeaderState,
  useAuditState,
} from "./audit-state"
import { useOpenBioMode } from "./pair"
import { isPlanFamilyAgent } from "./virtual-team"

const EMPTY_INTEGRITY: AuditIntegrity = { valid: false, checkedCount: 0 }

function downloadTextFile(filename: string, content: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType })
  const url = URL.createObjectURL(blob)
  const link = document.createElement("a")
  link.href = url
  link.download = filename
  link.style.display = "none"
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function auditEntrySearchText(entry: AuditEntry) {
  return [
    `#${entry.sequence}`,
    entry.id,
    entry.timestampUtc,
    entry.approvedBy,
    entry.executedBy,
    entry.reviewedBy.join(" "),
    entry.reasonForChange,
    entry.entryHash,
    entry.prevEntryHash,
    ...entry.changes.flatMap((change) => [
      change.path,
      change.status,
      change.beforeSha256,
      change.afterSha256,
      change.diff ?? "",
    ]),
  ]
    .join(" ")
    .toLowerCase()
}

export function OpenBioAuditToggle() {
  const language = useLanguage()
  const header = useAuditHeaderState()
  return (
    <Show when={header.visible()}>
      <TooltipV2 placement="bottom" value={language.t("openbio.audit.toggleTooltip")}>
        <button
          type="button"
          data-testid="openbio-audit-toggle-btn"
          data-openbio-audit-toggle
          data-active={header.isOpen() ? "" : undefined}
          class="openbio-audit-toggle"
          aria-expanded={header.isOpen()}
          aria-controls="openbio-audit-panel"
          onClick={header.toggle}
        >
          <svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true">
            <path
              d="M8 1.8 13 3.8v3.6c0 3-2 5.5-5 6.8-3-1.3-5-3.8-5-6.8V3.8L8 1.8Z"
              stroke="currentColor"
              stroke-width="1.25"
              stroke-linejoin="round"
            />
            <path
              d="m5.8 7.9 1.5 1.5 3-3.1"
              stroke="currentColor"
              stroke-width="1.25"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
          <span>{language.t("openbio.audit.button")}</span>
        </button>
      </TooltipV2>
    </Show>
  )
}

export function OpenBioAuditPanel() {
  const language = useLanguage()
  const openbio = useOpenBioMode()
  const sdk = useSDK()
  const sync = useSync()
  const params = useParams<{ id?: string }>()
  const state = useAuditState()
  const tracker = createAuditRecordTracker()
  const openTracker = createOpenAuditTracker()
  const [selectedDocument, setSelectedDocument] = createSignal("")
  const snapshotPromises = new Map<string, Promise<unknown>>()
  const snapshotStarted = new Set<string>()

  const ensureTurnSnapshot = (directory: string, sessionID: string, turnId: string) => {
    const key = `${directory}\u0000${sessionID}\u0000${turnId}`
    const existing = snapshotPromises.get(key)
    if (existing) return existing
    if (!directory || !sessionID || !turnId) return Promise.resolve(undefined)
    const promise = captureAuditTurnSnapshot({
      directory,
      sessionId: sessionID,
      turnId,
    }).catch(() => undefined)
    snapshotPromises.set(key, promise)
    return promise
  }

  createEffect(() => {
    setAuditMode(openbio.mode())
  })

  createEffect(() => {
    const mode = openbio.mode()
    const directory = sdk().directory
    if (mode === "chat" || !state.isOpen() || !directory) return
    void state.refreshAudit(directory)
  })

  createEffect(() => {
    const mode = openbio.mode()
    const sessionID = params.id
    if (!sessionID) return
    const messages = sync().data.message[sessionID]
    if (!messages) return
    if (!openTracker.isPrimed(sessionID)) {
      openTracker.prime(sessionID, messages.map((message) => message.id))
    }
    const idle = (sync().data.session_status?.[sessionID]?.type ?? "idle") === "idle"
    for (const message of messages) {
      if (message.role !== "assistant") continue
      if (openTracker.isHistorical(sessionID, message.id)) continue
      const completed = typeof message.time?.completed === "number" || idle
      if (!completed) continue
      const parts = sync().data.part[message.id] ?? []
      const raw = parts
        .filter(
          (part): part is Extract<typeof part, { type: "text" }> =>
            part.type === "text" && !part.synthetic && !part.ignored && typeof part.text === "string",
        )
        .map((part) => part.text)
        .join("\n\n")
      if (!raw.trim()) continue
      if (openTracker.claim({ sessionID, messageID: message.id, completed: true, text: raw, mode })) {
        state.open()
      }
    }
  })

  createEffect(() => {
    const mode = openbio.mode()
    const sessionID = params.id
    if (!sessionID || mode !== "agent") return
    const messages = sync().data.message[sessionID]
    if (!messages) return
    const session = sync().session.get(sessionID)
    const sessionAgent = session?.agent
    if (sessionAgent === "chat" || (sessionAgent && isPlanFamilyAgent(sessionAgent))) return
    if (!tracker.isPrimed(sessionID)) tracker.prime(sessionID, messages.map((message) => message.id))
    const idle = (sync().data.session_status?.[sessionID]?.type ?? "idle") === "idle"
    const directory = sdk().directory
    if (directory) {
      for (const message of messages) {
        if (message.role !== "user") continue
        if (tracker.isHistorical(sessionID, message.id)) continue
        const key = `${directory}\u0000${sessionID}\u0000${message.id}`
        if (snapshotStarted.has(key)) continue
        snapshotStarted.add(key)
        void ensureTurnSnapshot(directory, sessionID, message.id)
      }
    }

    for (const message of messages) {
      if (message.role !== "assistant") continue
      const agent = message.agent ?? sessionAgent
      if (agent !== "build") continue
      if (tracker.isHistorical(sessionID, message.id)) continue
      const completed = typeof message.time?.completed === "number" || idle
      if (!completed) continue
      const parentID = (message as { parentID?: string }).parentID
      const userMessage =
        (parentID ? messages.find((item) => item.id === parentID && item.role === "user") : undefined) ??
        [...messages]
          .reverse()
          .find(
            (item) =>
              item.role === "user" &&
              (item.time?.created ?? 0) <= (message.time?.created ?? Number.MAX_SAFE_INTEGER),
          )
      const turnId = parentID ?? userMessage?.id ?? message.id
      if (
        !tracker.claim({
          sessionID,
          messageID: message.id,
          turnID: turnId,
          completed: true,
          agent: "build",
          mode,
        })
      ) {
        continue
      }
      const userParts = userMessage ? (sync().data.part[userMessage.id] ?? []) : []
      const userMessageText = userParts
        .filter(
          (part): part is Extract<typeof part, { type: "text" }> =>
            part.type === "text" && !part.synthetic && typeof part.text === "string",
        )
        .map((part) => part.text)
        .join("\n")
      const turnStartedAtMs = userMessage?.time?.created ?? message.time?.created ?? Date.now()
      const turnDirectory = directory || sdk().directory

      void (async () => {
        let diffs: Array<{
          file?: string
          path?: string
          status?: string
          additions?: number
          deletions?: number
          patch?: string
          diff?: string
        }> = Array.isArray(sync().data.session_diff?.[sessionID])
          ? sync().data.session_diff[sessionID]!
          : []
        if (diffs.length === 0) {
          try {
            const response = await sdk().client.session.diff({ sessionID })
            diffs = Array.isArray(response.data) ? response.data : []
          } catch {
            diffs = []
          }
        }
        if (openbio.mode() === "chat") return
        const changes: AuditRecordChangePayload[] = diffs.flatMap((diff) => {
          const file = typeof diff.file === "string" ? diff.file : typeof diff.path === "string" ? diff.path : ""
          if (!file) return []
          const status =
            diff.status === "added"
              ? "created"
              : diff.status === "deleted"
                ? "deleted"
                : "modified"
          return [
            {
              file,
              status,
              additions: typeof diff.additions === "number" ? diff.additions : 0,
              deletions: typeof diff.deletions === "number" ? diff.deletions : 0,
              diff: typeof diff.patch === "string" ? diff.patch : typeof diff.diff === "string" ? diff.diff : "",
            },
          ]
        })
        try {
          await ensureTurnSnapshot(turnDirectory, sessionID, turnId)
          await state.recordCompletedAgentTurn({
            directory: turnDirectory,
            sessionId: sessionID,
            messageId: message.id,
            turnId,
            userMessageText,
            changes,
            turnStartedAtMs,
          })
          const snapshotKey = `${turnDirectory}\u0000${sessionID}\u0000${turnId}`
          snapshotPromises.delete(snapshotKey)
          snapshotStarted.delete(snapshotKey)
        } catch {
          // Audit capture is best-effort in the UI; the append-only ledger rejects invalid input.
        }
      })()
    }
  })

  onMount(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !state.isOpen()) return
      event.preventDefault()
      state.close()
    }
    window.addEventListener("keydown", onKeyDown)
    onCleanup(() => window.removeEventListener("keydown", onKeyDown))
  })

  const documentPaths = createMemo(() => listAuditDocumentPaths(state.entries()))

  const filteredEntries = createMemo(() => {
    const sorted = [...state.entries()].sort((a, b) => b.sequence - a.sequence)
    const byDocument = filterAuditEntriesByDocument(sorted, selectedDocument())
    const query = state.searchQuery().trim().toLowerCase()
    if (!query) return byDocument
    return byDocument.filter((entry) => auditEntrySearchText(entry).includes(query))
  })

  const integrityValid = () => state.error() === null && state.integrity()?.valid === true
  const integrityWarning = () => state.error() === null && state.integrity()?.valid === false
  const integrityUnavailable = () => !integrityValid() && !integrityWarning()
  const integrityLabel = () =>
    integrityValid()
      ? language.t("openbio.audit.chainVerified")
      : integrityWarning()
        ? language.t("openbio.audit.integrityWarning")
        : language.t("openbio.audit.integrityUnavailable")

  const projectLabel = () => {
    const projectName = sync().project?.name?.trim()
    if (projectName) return projectName
    const directory = sdk().directory
    const segments = directory.split(/[\\/]/).filter((segment) => segment.length > 0)
    return segments.at(-1) ?? directory
  }

  const exportReport = () => {
    const markdown = formatAuditReportMarkdown(
      filteredEntries(),
      state.integrity() ?? EMPTY_INTEGRITY,
      projectLabel(),
    )
    downloadTextFile("openbio-audit-report.md", markdown, "text/markdown;charset=utf-8")
  }

  const exportLedger = () => {
    const csv = formatAuditLedgerCsv(filteredEntries())
    downloadTextFile("openbio-audit-ledger.csv", csv, "text/csv;charset=utf-8")
  }

  return (
    <Show when={openbio.mode() !== "chat" && state.isOpen()}>
      <Portal>
        <div
          class="openbio-audit-backdrop"
          onClick={(event) => {
            if (event.target === event.currentTarget) state.close()
          }}
        >
          <section
            id="openbio-audit-panel"
            data-testid="openbio-audit-panel"
            class="openbio-audit-panel"
            role="dialog"
            aria-modal="true"
            aria-label={language.t("openbio.audit.title")}
          >
            <header class="openbio-audit-header">
              <div class="openbio-audit-heading">
                <h2>{language.t("openbio.audit.title")}</h2>
                <p>{language.t("openbio.audit.subtitle")}</p>
              </div>
              <span
                data-testid="openbio-audit-integrity"
                data-integrity={integrityValid() ? "valid" : integrityWarning() ? "warning" : "unavailable"}
                class="openbio-audit-integrity"
                classList={{
                  "openbio-audit-integrity-warning": integrityWarning(),
                  "openbio-audit-integrity-unavailable": integrityUnavailable(),
                }}
                role="status"
              >
                {integrityLabel()}
              </span>
              <button
                type="button"
                data-testid="openbio-audit-close"
                class="openbio-audit-close"
                aria-label={language.t("openbio.audit.close")}
                title={language.t("openbio.audit.close")}
                onClick={state.close}
              >
                ×
              </button>
            </header>

            <div class="openbio-audit-controls">
              <label class="openbio-audit-approver">
                <span>{language.t("openbio.audit.approvedBy")}</span>
                <input
                  type="text"
                  data-testid="openbio-audit-approver-input"
                  class="openbio-audit-input"
                  value={state.approverName()}
                  onInput={(event) => state.setApproverName(event.currentTarget.value)}
                />
              </label>
              <input
                type="search"
                data-testid="openbio-audit-search"
                class="openbio-audit-input openbio-audit-search"
                placeholder={language.t("openbio.audit.searchPlaceholder")}
                value={state.searchQuery()}
                onInput={(event) => state.setSearchQuery(event.currentTarget.value)}
              />
              <select
                data-testid="openbio-audit-document-filter"
                class="openbio-audit-input openbio-audit-document-filter"
                aria-label={language.t("openbio.audit.documentFilterLabel")}
                value={selectedDocument()}
                onChange={(event) => setSelectedDocument(event.currentTarget.value)}
              >
                <option value="">{language.t("openbio.audit.allDocuments")}</option>
                <For each={documentPaths()}>
                  {(path) => <option value={path}>{path}</option>}
                </For>
              </select>
              <button
                type="button"
                data-testid="openbio-audit-refresh"
                class="openbio-audit-action-btn"
                disabled={state.loading()}
                onClick={() => void state.refreshAudit(sdk().directory)}
              >
                {state.loading()
                  ? language.t("openbio.audit.refreshing")
                  : language.t("openbio.audit.refresh")}
              </button>
              <button
                type="button"
                data-testid="openbio-audit-export-md"
                class="openbio-audit-action-btn"
                onClick={exportReport}
              >
                {language.t("openbio.audit.exportMd")}
              </button>
              <button
                type="button"
                data-testid="openbio-audit-export-csv"
                class="openbio-audit-action-btn"
                onClick={exportLedger}
              >
                {language.t("openbio.audit.exportCsv")}
              </button>
            </div>

            <Show when={state.error()}>
              {(message) => (
                <div class="openbio-audit-error" role="alert">
                  {message()}
                </div>
              )}
            </Show>

            <div class="openbio-audit-body">
              <Show
                when={filteredEntries().length > 0}
                fallback={
                  <div class="openbio-audit-empty" data-testid="openbio-audit-empty">
                    <strong>
                      {state.error()
                        ? language.t("openbio.audit.loadErrorTitle")
                        : state.entries().length > 0
                          ? language.t("openbio.audit.noResults")
                          : language.t("openbio.audit.emptyTitle")}
                    </strong>
                    <Show when={state.entries().length === 0 && !state.error()}>
                      <p>{language.t("openbio.audit.emptyBody")}</p>
                    </Show>
                    <Show when={state.loading()}>
                      <p>{language.t("openbio.audit.loading")}</p>
                    </Show>
                  </div>
                }
              >
                <For each={filteredEntries()}>
                  {(entry) => (
                    <article
                      data-testid="openbio-audit-entry"
                      data-sequence={entry.sequence}
                      class="openbio-audit-entry"
                    >
                      <div class="openbio-audit-entry-head">
                        <span class="openbio-audit-sequence">#{entry.sequence}</span>
                        <span class="openbio-audit-timestamp" title={entry.timestampUtc}>
                          {entry.timestampUtc}
                        </span>
                      </div>
                      <div class="openbio-audit-meta-grid">
                        <div class="openbio-audit-meta">
                          <span class="openbio-audit-label">{language.t("openbio.audit.approvedBy")}</span>
                          <span>{entry.approvedBy}</span>
                        </div>
                        <div class="openbio-audit-meta">
                          <span class="openbio-audit-label">{language.t("openbio.audit.executedBy")}</span>
                          <span>{entry.executedBy}</span>
                        </div>
                        <Show when={entry.reviewedBy.length > 0}>
                          <div class="openbio-audit-meta openbio-audit-meta-wide">
                            <span class="openbio-audit-label">{language.t("openbio.audit.reviewedBy")}</span>
                            <span class="openbio-audit-reviewers">
                              <For each={entry.reviewedBy}>
                                {(reviewer) => (
                                  <span class="openbio-audit-reviewer-chip">{reviewer}</span>
                                )}
                              </For>
                            </span>
                          </div>
                        </Show>
                      </div>
                      <div class="openbio-audit-reason">
                        <span class="openbio-audit-label">{language.t("openbio.audit.reason")}</span>
                        <p>{entry.reasonForChange}</p>
                      </div>
                      <div class="openbio-audit-changes">
                        <span class="openbio-audit-label">{language.t("openbio.audit.changes")}</span>
                        <For each={entry.changes}>
                          {(change) => (
                            <div
                              data-testid="openbio-audit-change"
                              data-path={change.path}
                              data-status={change.status}
                              data-before-sha256={change.beforeSha256}
                              data-after-sha256={change.afterSha256}
                              class="openbio-audit-change"
                            >
                              <div class="openbio-audit-change-head">
                                <span class="openbio-audit-status" data-status={change.status}>
                                  {change.status}
                                </span>
                                <span class="openbio-audit-change-path">{change.path}</span>
                                <span class="openbio-audit-change-count">
                                  +{change.additions} / -{change.deletions}
                                </span>
                              </div>
                              <div
                                class="openbio-audit-hash-row"
                                title={`${change.beforeSha256} → ${change.afterSha256}`}
                              >
                                <code>{change.beforeSha256.slice(0, 12)}</code>
                                <span aria-hidden="true">→</span>
                                <code>{change.afterSha256.slice(0, 12)}</code>
                                <span class="openbio-audit-sr-only">
                                  {change.beforeSha256} {change.afterSha256}
                                </span>
                              </div>
                              <Show when={change.diff}>
                                {(diff) => (
                                  <details data-testid="openbio-audit-diff" class="openbio-audit-diff">
                                    <summary>{language.t("openbio.audit.viewDiff")}</summary>
                                    <pre>{diff()}</pre>
                                  </details>
                                )}
                              </Show>
                            </div>
                          )}
                        </For>
                      </div>
                      <div class="openbio-audit-chain">
                        <span class="openbio-audit-label">{language.t("openbio.audit.entryHash")}</span>
                        <code title={entry.entryHash}>{entry.entryHash}</code>
                      </div>
                    </article>
                  )}
                </For>
              </Show>
            </div>
          </section>
        </div>
      </Portal>
    </Show>
  )
}
