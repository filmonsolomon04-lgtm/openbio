import { expect, test } from "@playwright/test"
import { mockOpenCodeServer } from "../utils/mock-server"
import { expectAppVisible } from "../utils/waits"

const directory = "/tmp/openbio-workspace"
const projectID = "proj_openbio_non_git"

test.describe("OpenBio non-git project header", () => {
  test.beforeEach(() => {
    test.setTimeout(180_000)
  })

  test("uses the folder name when a non-git project worktree is the filesystem root", async ({ page }) => {
    await mockOpenCodeServer(page, {
      directory,
      project: {
        id: projectID,
        name: "",
        worktree: "/",
        vcs: "none",
        sandboxes: [],
        time: { created: 1_700_000_000_000, updated: 1_700_000_100_000 },
      },
      provider: {
        all: [{ id: "mock", name: "Mock", models: { "mock-model": { id: "mock-model", name: "Mock" } } }],
        connected: ["mock"],
        default: { providerID: "mock", modelID: "mock-model" },
      },
      sessions: [],
      pageMessages: () => ({ items: [] }),
      fileList: () => [],
    })

    await page.addInitScript((input) => {
      localStorage.setItem(
        "opencode.global.dat:server",
        JSON.stringify({
          projects: { local: [{ worktree: input, expanded: true }] },
          lastProject: { local: input },
        }),
      )
    }, directory)

    await page.goto("/")

    const header = page.locator('[data-component="openbio-landing-header"]')
    await expectAppVisible(header)
    await expect(header.getByRole("heading", { name: "openbio-workspace", exact: true })).toBeVisible()
    await expect(header.locator('[data-component="openbio-program-monogram"]')).toHaveText("O")
    await expect(header.getByRole("heading", { name: "/", exact: true })).toHaveCount(0)
  })
})
