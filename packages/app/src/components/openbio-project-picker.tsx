import { getFilename } from "@opencode-ai/core/util/path"
import type { Path } from "@opencode-ai/sdk/v2/client"
import { ButtonV2 } from "@opencode-ai/ui/v2/button-v2"
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from "@opencode-ai/ui/v2/dialog-v2"
import { DividerV2 } from "@opencode-ai/ui/v2/divider-v2"
import { Icon as IconV2 } from "@opencode-ai/ui/v2/icon"
import { IconButtonV2 } from "@opencode-ai/ui/v2/icon-button-v2"
import { TextInputV2 } from "@opencode-ai/ui/v2/text-input-v2"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { createEffect, createMemo, createResource, For, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useGlobal } from "@/context/global"
import { useLanguage } from "@/context/language"
import { ServerConnection } from "@/context/server"
import {
  absoluteTreePath,
  displayPickerPath,
  pickerParent,
  pickerRoot,
  trimPickerPath,
} from "./directory-picker-domain"
import "./openbio-project-picker.css"

interface OpenBioProjectPickerProps {
  title?: string
  multiple?: boolean
  onSelect: (result: string | string[] | null) => void
  server: ServerConnection.Any
  start?: string
}

type DirectoryEntry = {
  name: string
  path: string
}

type Place = {
  id: "recent" | "projects" | "home" | "desktop" | "documents" | "downloads"
  label: string
  path: string
}

const hiddenFolder = (name: string) => name.startsWith(".") || name === "__pycache__"

function sortEntries(entries: DirectoryEntry[]) {
  return [...entries].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }))
}

export function OpenBioProjectPicker(props: OpenBioProjectPickerProps) {
  const global = useGlobal()
  const { sync, sdk, ...serverCtx } = global.ensureServerCtx(props.server)
  const dialog = useDialog()
  const language = useLanguage()

  const [store, setStore] = createStore({
    place: "browse" as "browse" | "recent",
    root: "",
    search: "",
    selected: "",
    showHidden: false,
    loading: false,
    error: false,
    places: [] as Place[],
    entries: [] as DirectoryEntry[],
  })

  let listRef: HTMLDivElement | undefined
  let navigation = 0
  let initialized = false

  const missingBase = createMemo(() => !(sync.data.path.home || sync.data.path.directory))
  const [fallbackPath] = createResource(
    () => (missingBase() ? true : undefined),
    async (): Promise<Path | undefined> => {
      if ((await sdk.protocol) !== "v1") return
      return sdk.client.path
        .get()
        .then((result) => result.data)
        .catch(() => undefined)
    },
    { initialValue: undefined },
  )
  const home = createMemo(() => sync.data.path.home || fallbackPath()?.home || "")
  const start = createMemo(() => props.start || home() || sync.data.path.directory || fallbackPath()?.directory || "")

  const recent = createMemo(() =>
    serverCtx.projects
      .list()
      .map((project) => ({
        name: project.name || getFilename(project.worktree),
        path: project.worktree,
        updated: project.time?.updated ?? project.time?.created ?? 0,
      }))
      .sort((a, b) => b.updated - a.updated)
      .slice(0, 12),
  )

  const visible = createMemo(() => {
    const query = store.search.trim().toLowerCase()
    return sortEntries(store.entries).filter((entry) => {
      if (!store.showHidden && hiddenFolder(entry.name)) return false
      if (!query) return true
      return entry.name.toLowerCase().includes(query)
    })
  })

  const recentRows = createMemo(() => {
    const query = store.search.trim().toLowerCase()
    return recent()
      .filter((entry) => !query || entry.name.toLowerCase().includes(query))
      .map(({ name, path }) => ({ name, path }))
  })

  const rows = createMemo(() => (store.place === "recent" ? recentRows() : visible()))
  const selectedPath = createMemo(() => store.selected || (store.place === "browse" ? store.root : ""))
  const crumbs = createMemo(() => {
    const current = trimPickerPath(store.root)
    if (!current) return []
    const homePath = trimPickerPath(home())
    const base =
      homePath && (current === homePath || current.startsWith(homePath + "/")) ? homePath : pickerRoot(current)
    const prefix = base === homePath ? "~" : base || "/"
    const relative = current === base ? "" : current.slice(base.length).replace(/^\/+/, "")
    const parts = relative.split("/").filter(Boolean)
    return [
      { label: prefix, path: base || "/" },
      ...parts.map((part, index) => ({
        label: part,
        path: absoluteTreePath(base || "/", parts.slice(0, index + 1).join("/")),
      })),
    ]
  })

  const placeLabel = (id: Place["id"]) => {
    if (id === "recent") return language.t("openbio.picker.recent")
    if (id === "projects") return language.t("home.projects")
    if (id === "home") return language.t("home.title")
    if (id === "desktop") return language.t("openbio.picker.desktop")
    if (id === "documents") return language.t("openbio.picker.documents")
    return language.t("openbio.picker.downloads")
  }

  async function loadPlaces() {
    const homePath = trimPickerPath(home())
    const candidates: Place[] = []
    if (homePath) {
      candidates.push(
        { id: "projects", label: placeLabel("projects"), path: absoluteTreePath(homePath, "Projects") },
        { id: "home", label: placeLabel("home"), path: homePath },
        { id: "desktop", label: placeLabel("desktop"), path: absoluteTreePath(homePath, "Desktop") },
        { id: "documents", label: placeLabel("documents"), path: absoluteTreePath(homePath, "Documents") },
        { id: "downloads", label: placeLabel("downloads"), path: absoluteTreePath(homePath, "Downloads") },
      )
    }
    const available = await Promise.all(
      candidates.map(async (place) => {
        const ok = await sdk.api.file
          .list({ location: { directory: place.path } })
          .then(() => true)
          .catch(() => false)
        return ok ? place : undefined
      }),
    )
    const places = [
      { id: "recent" as const, label: placeLabel("recent"), path: "" },
      ...available.filter((place): place is Place => !!place),
    ]
    setStore("places", places)
    return places
  }

  async function navigate(path: string) {
    const target = trimPickerPath(path)
    if (!target) return
    const token = ++navigation
    setStore("place", "browse")
    setStore("loading", true)
    setStore("error", false)
    setStore("selected", "")
    setStore("search", "")
    setStore("root", target)
    setStore("entries", [])
    const result = await sdk.api.file
      .list({ location: { directory: target } })
      .then((response) =>
        response.data
          .filter((entry) => entry.type === "directory")
          .map((entry) => ({
            name: getFilename(entry.path.replace(/[\\/]+$/, "")),
            path: absoluteTreePath(target, getFilename(entry.path.replace(/[\\/]+$/, ""))),
          })),
      )
      .catch(() => undefined)
    if (token !== navigation) return
    if (!result) {
      setStore("entries", [])
      setStore("error", true)
      setStore("loading", false)
      return
    }
    setStore("entries", result)
    setStore("loading", false)
    queueMicrotask(() => listRef?.focus({ preventScroll: true }))
  }

  function openPlace(place: Place) {
    if (place.id === "recent") {
      setStore("place", "recent")
      setStore("search", "")
      setStore("selected", "")
      setStore("error", false)
      queueMicrotask(() => listRef?.focus({ preventScroll: true }))
      return
    }
    void navigate(place.path)
  }

  function goUp() {
    if (store.place === "recent") return
    const parent = pickerParent(store.root)
    if (!parent || parent === store.root) return
    void navigate(parent)
  }

  function select(path: string) {
    setStore("selected", path)
  }

  function open(path: string) {
    setStore("selected", path)
    void navigate(path)
  }

  function move(delta: -1 | 1) {
    const list = rows()
    if (list.length === 0) return
    const current = list.findIndex((entry) => entry.path === store.selected)
    const index = current === -1 ? (delta === 1 ? 0 : list.length - 1) : current + delta
    const next = list[(index + list.length) % list.length]
    if (!next) return
    setStore("selected", next.path)
    listRef?.querySelector<HTMLElement>(`[data-path="${CSS.escape(next.path)}"]`)?.scrollIntoView({ block: "nearest" })
  }

  function onListKey(event: KeyboardEvent) {
    if (event.key === "ArrowDown") {
      event.preventDefault()
      move(1)
      return
    }
    if (event.key === "ArrowUp") {
      event.preventDefault()
      move(-1)
      return
    }
    if (event.key === "Enter") {
      event.preventDefault()
      if (store.selected) open(store.selected)
      return
    }
    if (event.key === "Escape") {
      event.preventDefault()
      dialog.close()
    }
  }

  function resolve() {
    const path = selectedPath()
    if (!path) return
    props.onSelect(props.multiple ? [path] : path)
    dialog.close()
  }

  createEffect(() => {
    if (initialized) return
    const initial = props.start || home() || start()
    if (!initial) return
    initialized = true
    void loadPlaces().then((places) => {
      const projects = places.find((place) => place.id === "projects")
      void navigate(props.start || projects?.path || home() || initial)
    })
  })

  createEffect(() => {
    const selected = store.selected
    if (!selected) return
    if (rows().some((entry) => entry.path === selected)) return
    setStore("selected", "")
  })

  return (
    <Dialog size="x-large" class="openbio-project-picker">
      <DialogHeader closeLabel={language.t("common.close")}>
        <DialogTitle>{props.title ?? language.t("command.project.open")}</DialogTitle>
      </DialogHeader>
      <DividerV2 />
      <DialogBody class="openbio-picker-body">
        <div class="openbio-picker-toolbar">
          <IconButtonV2
            type="button"
            variant="ghost-muted"
            size="small"
            icon={<IconV2 name="chevron-down" class="rotate-180" />}
            aria-label={language.t("openbio.picker.up")}
            title={language.t("openbio.picker.up")}
            disabled={store.place === "recent" || store.root === pickerRoot(store.root)}
            onClick={goUp}
          />
          <div class="openbio-picker-crumbs" aria-label={store.root}>
            <Show
              when={store.place === "browse"}
              fallback={
                <span class="openbio-picker-crumb" data-current>
                  {language.t("openbio.picker.recent")}
                </span>
              }
            >
              <For each={crumbs()}>
                {(crumb, index) => (
                  <>
                    <Show when={index() > 0}>
                      <span class="openbio-picker-crumb-sep">/</span>
                    </Show>
                    <button
                      type="button"
                      class="openbio-picker-crumb"
                      data-current={index() === crumbs().length - 1 ? "" : undefined}
                      onClick={() => void navigate(crumb.path)}
                    >
                      {crumb.label}
                    </button>
                  </>
                )}
              </For>
            </Show>
          </div>
          <TextInputV2
            value={store.search}
            autofocus
            autocomplete="off"
            spellcheck={false}
            class="openbio-picker-search"
            placeholder={language.t("dialog.directory.search.placeholder")}
            aria-label={language.t("dialog.directory.search.placeholder")}
            onInput={(event) => setStore("search", event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key !== "ArrowDown") return
              event.preventDefault()
              listRef?.focus({ preventScroll: true })
              move(1)
            }}
          />
          <label class="openbio-picker-hidden">
            <input
              type="checkbox"
              data-action="openbio-folder-show-hidden"
              checked={store.showHidden}
              onChange={(event) => setStore("showHidden", event.currentTarget.checked)}
            />
            <span>{language.t("openbio.picker.showHidden")}</span>
          </label>
        </div>

        <div class="openbio-picker-columns">
          <aside class="openbio-picker-places" aria-label={language.t("openbio.picker.places")}>
            <div class="openbio-picker-pane-title">{language.t("openbio.picker.places")}</div>
            <For each={store.places}>
              {(place) => (
                <button
                  type="button"
                  class="openbio-picker-place"
                  data-place={place.id}
                  data-active={
                    store.place === "recent"
                      ? place.id === "recent"
                        ? ""
                        : undefined
                      : place.path === store.root
                        ? ""
                        : undefined
                  }
                  onClick={() => openPlace(place)}
                >
                  <IconV2 name={place.id === "recent" ? "status-active" : "folder-add-left"} size="small" />
                  <span>{place.label}</span>
                </button>
              )}
            </For>
          </aside>

          <section class="openbio-picker-folders" aria-label={language.t("command.project.open")}>
            <div
              ref={listRef}
              class="openbio-picker-list"
              role="listbox"
              tabIndex={0}
              aria-activedescendant={store.selected ? `openbio-folder-${store.selected}` : undefined}
              onKeyDown={onListKey}
            >
              <Show when={store.loading}>
                <div class="openbio-picker-state">{language.t("common.loading")}</div>
              </Show>
              <Show when={!store.loading && store.error}>
                <div class="openbio-picker-state">{language.t("dialog.directory.readError")}</div>
              </Show>
              <Show when={!store.loading && !store.error && rows().length === 0}>
                <div class="openbio-picker-state">
                  {store.place === "recent" && !store.search
                    ? language.t("openbio.picker.noRecent")
                    : language.t("dialog.directory.empty")}
                </div>
              </Show>
              <For each={rows()}>
                {(entry) => (
                  <button
                    type="button"
                    id={`openbio-folder-${entry.path}`}
                    data-path={entry.path}
                    data-directory-path={entry.path}
                    data-selected={store.selected === entry.path ? "" : undefined}
                    class="openbio-picker-folder"
                    role="option"
                    aria-selected={store.selected === entry.path}
                    onClick={() => select(entry.path)}
                    onDblClick={() => open(entry.path)}
                  >
                    <IconV2 name="folder-add-left" size="small" />
                    <span>{entry.name}</span>
                  </button>
                )}
              </For>
            </div>
          </section>
        </div>
      </DialogBody>
      <DialogFooter>
        <div class="openbio-picker-selection">
          <Show when={selectedPath()} fallback={<span>{language.t("dialog.directory.action.selectFolder")}</span>}>
            {(path) => (
              <>
                <strong>{getFilename(path())}</strong>
                <span>{displayPickerPath(path(), "", home())}</span>
              </>
            )}
          </Show>
        </div>
        <ButtonV2 variant="neutral" onClick={() => dialog.close()}>
          {language.t("common.cancel")}
        </ButtonV2>
        <ButtonV2 variant="contrast" disabled={!selectedPath()} onClick={resolve}>
          {language.t("dialog.directory.action.selectFolder")}
        </ButtonV2>
      </DialogFooter>
    </Dialog>
  )
}
