import { DateTime } from "luxon"
import { For, Show, type Accessor } from "solid-js"
import { Icon as IconV2 } from "@opencode-ai/ui/v2/icon"
import { IconButtonV2 } from "@opencode-ai/ui/v2/icon-button-v2"
import { ProjectAvatar } from "@opencode-ai/ui/v2/project-avatar-v2"
import { TooltipV2 } from "@opencode-ai/ui/v2/tooltip-v2"
import { useDirectoryPicker } from "@/components/directory-picker"
import { OpenBioMark, OpenBioWordmark } from "@/components/openbio-wordmark"
import { useSettingsCommand } from "@/components/settings-dialog"
import { getProjectAvatarVariant, useLayout } from "@/context/layout"
import { useLanguage } from "@/context/language"
import { ServerConnection } from "@/context/server"
import { createHomeController } from "@/pages/home/home-controller"
import { createHomeSessionsController } from "@/pages/home/home-sessions-controller"
import { displayName, getProjectAvatarSource, homeProjectDirectories } from "@/pages/layout/helpers"
import { pathKey } from "@/utils/path-key"

const RECENT_LIMIT = 7

export function OpenBioRail(props: { opened: Accessor<boolean>; onToggle: () => void }) {
  const home = createHomeController()
  const sessions = createHomeSessionsController(home)
  const layout = useLayout()
  const language = useLanguage()
  const pickDirectory = useDirectoryPicker()
  const openSettings = useSettingsCommand()

  const activeProject = () => home.project.newSession()
  const activeDirectory = () => activeProject()?.worktree

  const isActive = (directory: string) => pathKey(activeDirectory() ?? "") === pathKey(directory)
  const isActiveSession = (id: string) => {
    const route = layout.route()
    return route.type === "session" && route.sessionId === id
  }

  const openProject = () => {
    const conn = home.server.focused() ?? home.server.list()[0]
    if (!conn) return
    pickDirectory({
      server: conn,
      title: language.t("command.project.open"),
      multiple: true,
      onSelect: (result) => {
        const directories = homeProjectDirectories(result)
        home.project.add(conn, directories)
        const directory = directories[0]
        if (directory) home.project.openProjectNewSession(conn, directory)
      },
    })
  }

  const selectProject = (directory: string) => {
    const conn = home.server.focused() ?? home.server.list()[0]
    if (!conn) return
    const ctx = home.server.context(conn)
    ctx.projects.open(directory)
    ctx.projects.touch(directory)
    home.selection.set({ server: ServerConnection.key(conn), directory })
    home.project.openProjectNewSession(conn, directory)
  }

  const recents = () => {
    const directory = activeDirectory()
    const records = sessions.data.searchRecords()
    if (!directory) return records.slice(0, RECENT_LIMIT)
    const key = pathKey(directory)
    return records.filter((record) => pathKey(record.session.directory) === key).slice(0, RECENT_LIMIT)
  }

  const timestamp = (value: number) => DateTime.fromMillis(value).toFormat("LLL d, HH:mm")

  return (
    <aside
      data-component="openbio-rail"
      classList={{ "openbio-rail-collapsed": !props.opened() }}
      style={{ width: props.opened() ? "250px" : "0px" }}
    >
      <Show when={props.opened()}>
        <div class="flex h-full min-h-0 w-[250px] flex-col">
          <div class="flex h-12 shrink-0 items-center justify-between pl-4 pr-2">
            <div data-slot="openbio-brand" class="min-w-0 truncate">
              <OpenBioMark />
              <OpenBioWordmark class="openbio-wordmark-sidebar" />
            </div>
            <TooltipV2 placement="right" value={language.t("command.sidebar.toggle")}>
              <IconButtonV2
                type="button"
                variant="ghost"
                size="normal"
                icon={<IconV2 name="collapse" size="small" />}
                onClick={props.onToggle}
                aria-label="Collapse sidebar"
              />
            </TooltipV2>
          </div>

          <div class="flex shrink-0 flex-col gap-0.5 px-2 pb-2">
            <button
              type="button"
              data-action="openbio-new-session"
              class="openbio-rail-action"
              onClick={() => home.project.openNewSession()}
            >
              <IconV2 name="plus" size="small" />
              <span>{language.t("command.session.new")}</span>
            </button>
            <button type="button" data-action="openbio-open-project" class="openbio-rail-action" onClick={openProject}>
              <IconV2 name="folder-add-left" size="small" />
              <span>{language.t("command.project.open")}</span>
            </button>
          </div>

          <div class="flex min-h-0 flex-1 flex-col overflow-y-auto px-2 pb-2">
            <div class="openbio-rail-label">Recents</div>
            <Show
              when={recents().length > 0}
              fallback={<div class="openbio-rail-empty">No sessions yet</div>}
            >
              <For each={recents()}>
                {(record) => (
                  <button
                    type="button"
                    data-component="openbio-rail-recent"
                    data-active={isActiveSession(record.session.id) ? "" : undefined}
                    class="openbio-rail-row"
                    title={record.session.title}
                    onClick={() => sessions.session.open(record.session)}
                  >
                    <span class="min-w-0 flex-1 truncate text-left">{record.session.title || "Untitled session"}</span>
                    <span class="openbio-rail-time">
                      {timestamp(record.session.time.updated ?? record.session.time.created)}
                    </span>
                  </button>
                )}
              </For>
            </Show>

            <div class="openbio-rail-label mt-3">{language.t("home.projects")}</div>
            <Show when={home.project.list().length > 0} fallback={<div class="openbio-rail-empty">No projects open</div>}>
              <For each={home.project.list()}>
                {(project) => {
                  const name = displayName(project)
                  return (
                    <button
                      type="button"
                      data-component="openbio-rail-project"
                      data-active={isActive(project.worktree) ? "" : undefined}
                      class="openbio-rail-row"
                      title={name}
                      onClick={() => selectProject(project.worktree)}
                    >
                      <ProjectAvatar
                        fallback={name}
                        src={getProjectAvatarSource(project.id, project.icon)}
                        variant={getProjectAvatarVariant(project.icon?.color)}
                        class="size-4"
                      />
                      <span class="min-w-0 flex-1 truncate text-left">{name}</span>
                    </button>
                  )
                }}
              </For>
            </Show>
          </div>

          <div class="shrink-0 border-t border-[#1b3440] p-2">
            <button type="button" data-action="openbio-settings" class="openbio-rail-action" onClick={openSettings}>
              <IconV2 name="settings-gear" size="small" />
              <span>{language.t("sidebar.settings")}</span>
            </button>
          </div>
        </div>
      </Show>
    </aside>
  )
}
