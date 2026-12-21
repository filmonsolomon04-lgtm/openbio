import { expect, test, type Route } from "@playwright/test"
import { mockOpenCodeServer } from "../utils/mock-server"
import { expectAppVisible } from "../utils/waits"

const home = "C:/OpenCode"
const projects = `${home}/Projects`
const alpha = `${projects}/alpha`
const beta = `${projects}/beta`

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    headers: { "access-control-allow-origin": "*" },
    body: JSON.stringify(body),
  })
}

function node(name: string, type: "file" | "directory") {
  return { name, path: name, absolute: `${projects}/${name}`, type, ignored: false }
}

test.describe("OpenBio project picker and home contrast", () => {
  test.beforeEach(() => {
    test.setTimeout(180_000)
  })

  test("browses folders, hides dot-folders, navigates, and opens a project", async ({ page }) => {
    await mockOpenCodeServer(page, {
      directory: home,
      project: { id: "proj_openbio_picker", name: "OpenCode", worktree: home, vcs: "git", sandboxes: [] },
      provider: {
        all: [{ id: "mock", name: "Mock", models: { "mock-model": { id: "mock-model", name: "Mock" } } }],
        connected: ["mock"],
        default: { providerID: "mock", modelID: "mock-model" },
      },
      sessions: [],
      pageMessages: () => ({ items: [] }),
      fileList: () => [],
    })

    // The shared mock only receives the relative path. This handler keeps the
    // directory query so the test can model a real two-pane desktop browser.
    await page.route("**/*", async (route) => {
      const url = new URL(route.request().url())
      if (url.pathname === "/project/current") {
        const directory = (url.searchParams.get("directory") ?? "").replace(/\/+$/, "")
        if (directory === alpha) {
          return json(route, {
            id: "proj_openbio_alpha",
            name: "alpha",
            worktree: alpha,
            vcs: "git",
            sandboxes: [],
            time: { created: 1_700_000_000_000, updated: 1_700_000_100_000 },
          })
        }
        return route.fallback()
      }
      if (url.pathname !== "/file" || route.request().method() !== "GET") return route.fallback()
      if (url.searchParams.get("path")) return route.fallback()
      const directory = (url.searchParams.get("directory") ?? "").replace(/\/+$/, "")
      if (directory === home) return json(route, [])
      if (directory === projects) {
        return json(route, [
          node(".git", "directory"),
          node(".bun", "directory"),
          node("__pycache__", "directory"),
          node("alpha", "directory"),
          node("beta", "directory"),
          node("notes.txt", "file"),
        ])
      }
      if (directory === beta) return json(route, [node("nested", "directory")])
      if ([`${home}/Desktop`, `${home}/Documents`, `${home}/Downloads`].includes(directory)) {
        return json(route, { error: "Not found" }, 404)
      }
      return route.fallback()
    })

    await page.addInitScript(() => {
      localStorage.setItem("opencode.global.dat:server", JSON.stringify({ projects: { local: [] }, lastProject: {} }))
    })

    await page.goto("/")
    const add = page.locator('[data-action="home-add-project-row"]')
    await expectAppVisible(add)
    await add.click()

    const dialog = page.locator('[data-component="dialog-v2"]')
    await expectAppVisible(dialog)
    const picker = dialog.locator(".openbio-project-picker")
    await expect(picker.getByText("Places", { exact: true })).toBeVisible()
    await expect(picker.getByText("Recent", { exact: true })).toBeVisible()
    await expect(picker.locator('[data-place="projects"]')).toBeVisible()
    await expect(picker.locator('[data-place="home"]')).toBeVisible()

    // Default view is ~/Projects, dot-folders and __pycache__ are hidden.
    await expect(picker.locator(`[data-path="${alpha}"]`)).toBeVisible()
    await expect(picker.locator(`[data-path="${beta}"]`)).toBeVisible()
    await expect(picker.locator(`[data-path="${projects}/.git"]`)).toHaveCount(0)
    await expect(picker.locator(`[data-path="${projects}/.bun"]`)).toHaveCount(0)
    await expect(picker.locator(`[data-path="${projects}/__pycache__"]`)).toHaveCount(0)

    const search = picker.getByPlaceholder("Search folders")
    await search.fill("alp")
    await expect(picker.locator(`[data-path="${alpha}"]`)).toBeVisible()
    await expect(picker.locator(`[data-path="${beta}"]`)).toHaveCount(0)
    await search.fill("")
    await expect(picker.locator(`[data-path="${beta}"]`)).toBeVisible()

    // Show hidden reveals dot-folders, then hide them again.
    await picker.locator('[data-action="openbio-folder-show-hidden"]').check()
    await expect(picker.locator(`[data-path="${projects}/.git"]`)).toBeVisible()
    await expect(picker.locator(`[data-path="${projects}/.bun"]`)).toBeVisible()
    await expect(picker.locator(`[data-path="${projects}/__pycache__"]`)).toBeVisible()
    await picker.locator('[data-action="openbio-folder-show-hidden"]').uncheck()
    await expect(picker.locator(`[data-path="${projects}/.git"]`)).toHaveCount(0)

    // Double-click opens into a folder, and Up returns to the parent view.
    await picker.locator(`[data-path="${beta}"]`).dblclick()
    await expect(picker.locator(`[data-path="${beta}/nested"]`)).toBeVisible()
    await picker.getByRole("button", { name: "Up one folder" }).click()
    await expect(picker.locator(`[data-path="${alpha}"]`)).toBeVisible()

    await picker.locator(`[data-path="${alpha}"]`).click()
    await expect(picker.locator(`[data-path="${alpha}"]`)).toHaveAttribute("data-selected", "")
    await picker.getByRole("button", { name: "Select folder" }).click()

    await expect(dialog).toHaveCount(0)
    await expect(
      page.locator('[data-component="openbio-rail-project"]:visible').filter({ hasText: "alpha" }),
    ).toHaveCount(1)
    await expect(page.locator('[data-component="openbio-rail"]')).toBeVisible()
    await expect(page.locator('[data-component="openbio-home"] aside[aria-label="Projects"]')).toHaveCount(0)
  })

  test("uses vivid repo thumbnails and readable history text on the unified workspace", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "dark" })
    await mockOpenCodeServer(page, {
      directory: alpha,
      project: {
        id: "proj_openbio_alpha",
        name: "alpha",
        worktree: alpha,
        vcs: "git",
        sandboxes: [],
        time: { created: 1_700_000_000_000, updated: 1_700_000_100_000 },
      },
      provider: {
        all: [{ id: "mock", name: "Mock", models: { "mock-model": { id: "mock-model", name: "Mock" } } }],
        connected: ["mock"],
        default: { providerID: "mock", modelID: "mock-model" },
      },
      sessions: [
        {
          id: "ses_openbio_alpha",
          projectID: "proj_openbio_alpha",
          directory: alpha,
          title: "Readable session",
          version: "1.19.6",
          time: { created: 1_700_000_000_000, updated: 1_700_000_100_000 },
        },
      ],
      pageMessages: () => ({ items: [] }),
      fileList: () => [],
    })
    await page.addInitScript((directory) => {
      localStorage.setItem(
        "opencode.global.dat:server",
        JSON.stringify({
          projects: { local: [{ worktree: directory, expanded: true }] },
          lastProject: { local: directory },
        }),
      )
    }, alpha)

    await page.goto("/")
    const rail = page.locator('[data-component="openbio-rail"]')
    await expectAppVisible(rail)
    await expect(rail).toHaveCSS("background-color", "rgb(9, 21, 28)")

    const project = rail.locator('[data-component="openbio-rail-project"]').filter({ hasText: "alpha" })
    await expectAppVisible(project)

    const avatar = project.locator('[data-slot="project-avatar-surface"]')
    await expect(avatar).not.toHaveAttribute("data-variant", "gray")
    await expect(avatar).not.toHaveCSS("background-color", "rgb(92, 92, 92)")
    await expect(avatar).toHaveCSS("text-transform", "uppercase")
    await expect(avatar).toHaveText("a")

    await expect(project).toHaveCSS("color", "rgb(255, 255, 255)")
    await expect(rail.getByText("Recents", { exact: true })).toHaveCount(0)
    await expect(rail.locator('[data-component="openbio-rail-recent"]')).toHaveCount(0)

    await rail.locator("[data-openbio-nav-history]").click()
    const history = page.locator("[data-openbio-history-view]")
    await expectAppVisible(history)
    const row = history.locator('[data-component="openbio-history-row"]').filter({ hasText: "Readable session" })
    await expectAppVisible(row)
    const timestamp = row.locator(".openbio-history-row-time")
    await expect(timestamp).toBeVisible()
    await expect(timestamp).toHaveCSS("font-variant-numeric", "tabular-nums")

    await page.locator('[data-action="openbio-new-session"]').click()
    const header = page.locator('[data-component="openbio-landing-header"]')
    await expectAppVisible(header)
    await expect(header.getByRole("heading", { name: "alpha" })).toBeVisible()
  })
})
