import { createEffect, Show } from "solid-js"
import { useDirectoryPicker } from "@/components/directory-picker"
import { OpenBioWordmark } from "@/components/openbio-wordmark"
import { useLanguage } from "@/context/language"
import { ServerConnection } from "@/context/server"
import { useTabs } from "@/context/tabs"
import { createHomeController } from "./home/home-controller"
import { homeProjectDirectories } from "./layout/helpers"

export function NewHome() {
  const home = createHomeController()
  const tabs = useTabs()
  const language = useLanguage()
  const pickDirectory = useDirectoryPicker()

  let started = false

  createEffect(() => {
    if (started || !tabs.ready()) return
    const conn = home.server.focused()
    const project = home.project.newSession()
    if (!conn || !project) return
    started = true

    const ctx = home.server.focusedContext()
    ctx?.projects.open(project.worktree)
    ctx?.projects.touch(project.worktree)
    home.selection.set({ server: ServerConnection.key(conn), directory: project.worktree })

    const existing = tabs.store.find((tab) => tab.type === "draft" && tab.directory === project.worktree)
    if (existing) {
      tabs.select(existing)
      return
    }
    void tabs.newDraft({ server: ServerConnection.key(conn), directory: project.worktree })
  })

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

  return (
    <Show
      when={home.project.list().length === 0}
      fallback={<div data-component="openbio-home-redirect" class="size-full bg-v2-background-bg-base" />}
    >
      <div
        data-component="openbio-home"
        class="flex size-full min-h-0 flex-col items-center justify-center px-6 text-center"
      >
        <OpenBioWordmark class="openbio-wordmark-hero" />
        <p class="mt-6 max-w-[420px] text-14-regular text-v2-text-text-muted">
          Open a project to start working with OpenBio.
        </p>
        <button
          type="button"
          data-action="home-add-project-row"
          class="openbio-rail-action openbio-home-open-project mt-6"
          onClick={openProject}
        >
          {language.t("command.project.open")}
        </button>
      </div>
    </Show>
  )
}
