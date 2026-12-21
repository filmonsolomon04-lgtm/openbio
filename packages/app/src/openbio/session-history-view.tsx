import { DateTime } from "luxon"
import { createMemo, createSignal, For, Show } from "solid-js"
import { ServerConnection } from "@/context/server"
import { createHomeController } from "@/pages/home/home-controller"
import { createHomeSessionsController, type HomeSessionRecord } from "@/pages/home/home-sessions-controller"
import { filterHistorySessions, groupHistorySessions, historySessionTime, type HistoryScope } from "./history-utils"

export function OpenBioHistoryView() {
  const home = createHomeController()
  const sessions = createHomeSessionsController(home, { allProjects: true })
  const [query, setQuery] = createSignal("")
  const [scope, setScope] = createSignal<HistoryScope>("all")

  const currentProject = createMemo(() => home.project.selected() ?? home.project.newSession())
  const filtered = createMemo(() =>
    filterHistorySessions(sessions.data.searchRecords(), {
      query: query(),
      scope: scope(),
      currentProjectID: currentProject()?.id,
      currentDirectory: currentProject()?.worktree,
    }),
  )
  const groups = createMemo(() => groupHistorySessions(filtered()))
  const hasQuery = () => query().trim().length > 0

  const openSession = (record: HomeSessionRecord) => {
    const conn = home.server.focused()
    const directory = record.project?.worktree ?? record.session.directory
    if (conn && directory) {
      home.selection.set({ server: ServerConnection.key(conn), directory })
      const ctx = home.server.focusedContext()
      ctx?.projects.open(directory)
      ctx?.projects.touch(directory)
    }
    sessions.session.open(record.session)
  }

  const timestamp = (record: HomeSessionRecord) => {
    try {
      return DateTime.fromMillis(historySessionTime(record)).toFormat("LLL d, HH:mm")
    } catch {
      return ""
    }
  }

  return (
    <section data-openbio-history-view data-component="openbio-history-view" class="openbio-history-view">
      <header class="openbio-history-header">
        <div class="openbio-history-heading">
          <div class="openbio-history-kicker">Workspace</div>
          <h1>History</h1>
          <p>Search and reopen sessions across your OpenBio projects.</p>
        </div>
        <button
          type="button"
          data-action="openbio-history-new-session"
          class="openbio-history-new-session"
          onClick={() => home.project.openNewSession()}
        >
          <span aria-hidden="true">+</span>
          New session
        </button>
      </header>

      <div class="openbio-history-toolbar">
        <label class="openbio-history-search">
          <svg viewBox="0 0 16 16" width="16" height="16" fill="none" aria-hidden="true">
            <path
              d="M14 14L10.3454 10.3454M6.88889 11.7778C9.58889 11.7778 11.7778 9.58889 11.7778 6.88889C11.7778 4.18889 9.58889 2 6.88889 2C4.18889 2 2 4.18889 2 6.88889C2 9.58889 4.18889 11.7778 6.88889 11.7778Z"
              stroke="currentColor"
              stroke-width="1.4"
              stroke-linecap="round"
            />
          </svg>
          <input
            data-openbio-history-search
            type="search"
            placeholder="Search sessions…"
            aria-label="Search sessions"
            value={query()}
            onInput={(event) => setQuery(event.currentTarget.value)}
          />
          <Show when={hasQuery()}>
            <button
              type="button"
              data-action="openbio-history-clear-input"
              class="openbio-history-search-clear"
              aria-label="Clear search"
              onClick={() => setQuery("")}
            >
              ×
            </button>
          </Show>
        </label>

        <div
          data-component="openbio-history-scope"
          class="openbio-history-scope"
          role="group"
          aria-label="Session scope"
        >
          <button
            type="button"
            data-openbio-history-scope="all"
            aria-pressed={scope() === "all"}
            classList={{
              "openbio-history-scope-active": scope() === "all",
            }}
            onClick={() => setScope("all")}
          >
            All projects
          </button>
          <button
            type="button"
            data-openbio-history-scope="current"
            aria-pressed={scope() === "current"}
            classList={{
              "openbio-history-scope-active": scope() === "current",
            }}
            onClick={() => setScope("current")}
          >
            Current project
          </button>
        </div>
      </div>

      <div class="openbio-history-body">
        <Show
          when={groups().length > 0}
          fallback={
            <div data-component="openbio-history-empty" class="openbio-history-empty">
              <div class="openbio-history-empty-title">
                {hasQuery() ? "No matching sessions" : "No sessions yet"}
              </div>
              <Show when={hasQuery()}>
                <button
                  type="button"
                  data-action="openbio-history-clear-search"
                  class="openbio-team-link"
                  onClick={() => setQuery("")}
                >
                  Clear search
                </button>
              </Show>
            </div>
          }
        >
          <For each={groups()}>
            {(group) => (
              <section data-openbio-history-group={group.id} class="openbio-history-group">
                <h2>{group.title}</h2>
                <div class="openbio-history-group-rows">
                  <For each={group.sessions}>
                    {(record) => {
                      const title = () => record.session.title || "Untitled session"
                      const initial = () => record.projectName.trim().charAt(0).toUpperCase() || "P"
                      return (
                        <button
                          type="button"
                          data-component="openbio-history-row"
                          data-session-id={record.session.id}
                          class="openbio-history-row"
                          onClick={() => openSession(record)}
                        >
                          <span class="openbio-history-monogram" aria-hidden="true">
                            {initial()}
                          </span>
                          <span class="openbio-history-row-main">
                            <span class="openbio-history-row-title">{title()}</span>
                            <span class="openbio-history-row-project">{record.projectName}</span>
                          </span>
                          <span class="openbio-history-row-time">{timestamp(record)}</span>
                        </button>
                      )
                    }}
                  </For>
                </div>
              </section>
            )}
          </For>
        </Show>
      </div>
    </section>
  )
}
