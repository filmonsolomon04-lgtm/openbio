import { expect, test, type Route } from "@playwright/test"
import { mockOpenCodeServer } from "../utils/mock-server"
import { expectAppVisible } from "../utils/waits"

const alpha = "/workspace/alpha-program"
const beta = "/workspace/beta-program"
const model = { providerID: "mock", modelID: "mock-model" }

const projectAlpha = {
  id: "proj_vt15_alpha",
  name: "Alpha Program",
  worktree: alpha,
  vcs: "git",
  sandboxes: [],
  time: { created: 1_700_000_000_000, updated: 1_700_000_100_000 },
}

const projectBeta = {
  id: "proj_vt15_beta",
  name: "Beta Program",
  worktree: beta,
  vcs: "git",
  sandboxes: [],
  time: { created: 1_700_000_000_000, updated: 1_700_000_200_000 },
}

const AGENTS = [
  { name: "build", mode: "primary", native: true, model },
  { name: "plan", mode: "primary", native: false, model },
  { name: "chat", mode: "primary", native: false, model },
  { name: "director", mode: "all", native: false, model },
  { name: "sophie-reg", mode: "all", native: false, model },
  { name: "jenny-md", mode: "all", native: false, model },
  { name: "bob-biostats", mode: "all", native: false, model },
  { name: "marcus-cmc", mode: "all", native: false, model },
  { name: "hannah-clinpharm", mode: "all", native: false, model },
  { name: "anders-nonclinical", mode: "all", native: false, model },
  { name: "claire-writer", mode: "all", native: false, model },
  { name: "nadia-qa", mode: "all", native: false, model },
  { name: "victor-redteam", mode: "all", native: false, model },
  { name: "ectd-publisher", mode: "subagent", native: false, model },
]

const longBetaTitle =
  "Beta Program clinical protocol synopsis with an intentionally long untruncated session title that must remain fully readable in History"

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    headers: { "access-control-allow-origin": "*" },
    body: JSON.stringify(body),
  })
}

test.describe("OpenBio Virtual Team home and searchable History", () => {
  test("replaces workflow presets with the team centerpiece and provides full-width grouped History", async ({ page }) => {
    test.setTimeout(240_000)
    const now = new Date()
    const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
    const todayLate = now.getTime() - 1000
    const todayEarly = Math.max(startToday + 1000, now.getTime() - 2000)
    const yesterday = startToday - 60 * 60 * 1000
    const older = startToday - 4 * 24 * 60 * 60 * 1000

    const sessions = [
      {
        id: "ses_vt15_alpha_today",
        projectID: projectAlpha.id,
        directory: alpha,
        title: "Alpha today regulatory strategy memo",
        agent: "director",
        model,
        time: { created: todayEarly, updated: todayEarly },
      },
      {
        id: "ses_vt15_beta_today",
        projectID: projectBeta.id,
        directory: beta,
        title: longBetaTitle,
        agent: "build",
        model,
        time: { created: todayLate, updated: todayLate },
      },
      {
        id: "ses_vt15_alpha_yesterday",
        projectID: projectAlpha.id,
        directory: alpha,
        title: "Alpha yesterday CMC stability dossier review",
        agent: "build",
        model,
        time: { created: yesterday, updated: yesterday },
      },
      {
        id: "ses_vt15_beta_older",
        projectID: projectBeta.id,
        directory: beta,
        title: "Beta older clinical protocol archive",
        agent: "build",
        model,
        time: { created: older, updated: older },
      },
    ]

    await mockOpenCodeServer(page, {
      directory: alpha,
      project: projectAlpha,
      provider: {
        all: [{ id: "mock", name: "Mock", models: { "mock-model": { id: "mock-model", name: "Mock Model" } } }],
        connected: ["mock"],
        default: model,
      },
      sessions,
      pageMessages: () => ({ items: [] }),
      fileList: () => [],
    })

    await page.route("**/*", async (route) => {
      const url = new URL(route.request().url())
      if (url.pathname === "/project" && route.request().method() === "GET") {
        return json(route, [projectAlpha, projectBeta])
      }
      if (url.pathname === "/api/project" && route.request().method() === "GET") {
        return json(route, [projectAlpha, projectBeta])
      }
      if (url.pathname === "/project/current" && route.request().method() === "GET") {
        const directory = (url.searchParams.get("directory") ?? "").replace(/\/+$/, "")
        if (directory === beta) return json(route, projectBeta)
        if (directory === alpha) return json(route, projectAlpha)
      }
      if (url.pathname === "/api/project/current" && route.request().method() === "GET") {
        const directory = (url.searchParams.get("directory") ?? "").replace(/\/+$/, "")
        if (directory === beta) return json(route, { id: projectBeta.id, directory: beta })
        if (directory === alpha) return json(route, { id: projectAlpha.id, directory: alpha })
      }
      if ((url.pathname === "/path" || url.pathname === "/api/path") && route.request().method() === "GET") {
        const requested = (url.searchParams.get("directory") ?? "").replace(/\/+$/, "")
        const directory = requested === beta ? beta : alpha
        return json(route, {
          state: directory,
          config: directory,
          worktree: directory,
          directory,
          home: "/home/test",
        })
      }
      if (url.pathname === "/agent" && route.request().method() === "GET") {
        return json(route, AGENTS)
      }
      return route.fallback()
    })

    await page.addInitScript(
      ({ alpha, beta }) => {
        localStorage.setItem(
          "settings.v3",
          JSON.stringify({
            general: {
              newLayoutDesigns: true,
              editToolPartsExpanded: true,
              showReasoningSummaries: true,
            },
          }),
        )
        localStorage.setItem(
          "opencode.global.dat:server",
          JSON.stringify({
            projects: {
              local: [
                { worktree: alpha, expanded: true },
                { worktree: beta, expanded: true },
              ],
            },
            lastProject: { local: alpha },
          }),
        )
      },
      { alpha, beta },
    )

    await page.goto("/")

    const composer = page.locator('[data-component="openbio-composer"]')
    const rail = page.locator('[data-component="openbio-rail"]')
    const teamHome = page.locator("[data-openbio-team-home]")
    const teamHomeGrid = teamHome.locator("[data-component='openbio-home-team-grid']")
    const chip = page.locator("[data-openbio-consult-chip]")
    const modeToggle = page.locator('[data-component="openbio-mode-toggle"]')
    const planMode = modeToggle.locator('[data-openbio-mode="plan"]')
    const teamToggle = page.locator("[data-openbio-team-toggle]")
    const drawer = page.locator("[data-openbio-team-drawer]")

    await expectAppVisible(composer)
    await expect(rail).toBeVisible()
    await expect(rail.locator("[data-openbio-nav-history]")).toContainText("History")
    await expect(rail.locator("[data-component='openbio-rail-recent']")).toHaveCount(0)
    await expect(rail.getByText("Recents", { exact: true })).toHaveCount(0)

    // Virtual Team centerpiece replaces workflow cards and recent sessions.
    await expect(teamHome).toBeVisible()
    await expect(teamHome.getByRole("heading", { name: "Your Virtual Team" })).toBeVisible()
    await expect(teamHome).toContainText("AI Agents · Read-only advisory · Drafts for human review")
    await expect(teamHome.locator("[data-component='openbio-home-lead']")).toContainText("Elena · Project Director")
    await expect(teamHome.locator("[data-action='openbio-home-brief-elena']")).toHaveText("Brief Elena")
    await expect(teamHomeGrid.locator("[data-openbio-home-specialist]")).toHaveCount(9)
    await expect(teamHomeGrid.locator("[data-openbio-home-specialist='ectd-publisher']")).toHaveCount(0)
    await expect(teamHomeGrid.getByText("Review Bench", { exact: true })).toHaveCount(2)
    await expect(teamHomeGrid.locator("[data-openbio-home-specialist='sophie-reg']")).toContainText("Sophie")
    await expect(teamHomeGrid.locator("[data-openbio-home-specialist='marcus-cmc']")).toContainText("Marcus")
    await expect(teamHomeGrid.locator("[data-openbio-home-specialist='anders-nonclinical']")).toContainText("Anders")
    await expect(page.locator('[data-component="openbio-workflow-hub"]')).toHaveCount(0)
    await expect(page.locator('[data-component="openbio-workflow-card"]')).toHaveCount(0)
    await expect(page.locator('[data-component="openbio-recent-sessions"]')).toHaveCount(0)

    // Clicking Bob switches to Plan and shows the active consult chip, focusing the prompt.
    await teamHomeGrid.locator("[data-openbio-home-specialist='bob-biostats'] .openbio-team-card-name").click()
    await expect(planMode).toHaveAttribute("aria-pressed", "true")
    await expect(chip).toBeVisible()
    await expect(chip).toContainText("Consulting: Bob · Biostatistician · read-only")
    await expect(chip).not.toContainText("via Elena")
    await expect(composer.locator('[data-component="prompt-input"][contenteditable="true"]')).toBeFocused()

    // Checking 1 specialist immediately shows the inline action bar and consults that specialist.
    await teamHome.getByLabel("Select Jenny, MD for combined review").check()
    await expect(teamHome.locator("[data-component='openbio-home-multiselect']")).toContainText("1 selected")
    await expect(teamHome.locator('[data-action="openbio-home-consult-selected"]')).toHaveText(
      "Consult Jenny, MD",
    )
    await expect(teamHome.locator('[data-action="openbio-home-clear-selected"]')).toBeVisible()
    await teamHome.locator('[data-action="openbio-home-consult-selected"]').click()
    await expect(planMode).toHaveAttribute("aria-pressed", "true")
    await expect(chip).toContainText("Consulting: Jenny, MD · Clinical & Medical Reviewer · read-only")
    await expect(chip).not.toContainText("via Elena")
    await expect(teamHome.locator("[data-component='openbio-home-multiselect']")).toHaveCount(0)
    await expect(teamHome.getByLabel("Select Jenny, MD for combined review")).not.toBeChecked()

    // Multi-select on the centerpiece is synced with the right-side Team drawer.
    await teamHome.getByLabel("Select Sophie for combined review").check()
    await teamHome.getByLabel("Select Marcus for combined review").check()
    await expect(teamHome.locator("[data-component='openbio-home-multiselect']")).toContainText("2 selected")
    await expect(teamHome.locator('[data-action="openbio-home-consult-selected"]')).toHaveText("Consult Selected (2)")

    await teamToggle.click()
    await expect(drawer).toBeVisible()
    await expect(drawer.getByLabel("Select Sophie for combined review")).toBeChecked()
    await expect(drawer.getByLabel("Select Marcus for combined review")).toBeChecked()
    await page.keyboard.press("Escape")
    await expect(drawer).toBeHidden()

    await teamHome.getByLabel("Select Anders for combined review").check()
    await expect(teamHome.locator("[data-component='openbio-home-multiselect']")).toContainText("3 selected")
    await expect(teamHome.locator('[data-action="openbio-home-consult-selected"]')).toHaveText("Consult Selected (3)")
    await teamHome.locator('[data-action="openbio-home-consult-selected"]').click()
    await expect(planMode).toHaveAttribute("aria-pressed", "true")
    await expect(chip).toContainText("Consulting: Sophie, Marcus, Anders (via Elena) · read-only")

    // Open the full-width History view from the left rail.
    await rail.locator("[data-openbio-nav-history]").click()
    await expect(page).toHaveURL(/\/history$/)
    const history = page.locator("[data-openbio-history-view]")
    await expect(history).toBeVisible()
    await expect(rail.locator("[data-openbio-nav-history]")).toHaveAttribute("data-active", "")
    const box = await history.boundingBox()
    const viewport = page.viewportSize()
    expect(box).not.toBeNull()
    expect(viewport).not.toBeNull()
    expect(box!.width).toBeGreaterThan(viewport!.width * 0.55)
    await expect(history.getByRole("button", { name: /New session/ })).toBeVisible()
    await expect(history.locator("[data-openbio-history-search]")).toHaveAttribute(
      "placeholder",
      "Search sessions…",
    )
    await expect(history.locator("[data-openbio-history-scope='all']")).toHaveAttribute("aria-pressed", "true")
    await expect(history.locator("[data-openbio-history-scope='current']")).toHaveAttribute("aria-pressed", "false")

    // Default All projects shows Today / Yesterday / Older groups across projects.
    await expect(history.locator("[data-openbio-history-group='today']")).toBeVisible()
    await expect(history.locator("[data-openbio-history-group='yesterday']")).toBeVisible()
    await expect(history.locator("[data-openbio-history-group='older']")).toBeVisible()
    await expect(history.locator("[data-component='openbio-history-row']")).toHaveCount(4)
    const longRow = history.locator("[data-session-id='ses_vt15_beta_today']")
    await expect(longRow).toContainText(longBetaTitle)
    await expect(longRow.locator(".openbio-history-row-project")).toHaveText("Beta Program")
    await expect(longRow.locator(".openbio-history-row-time")).toHaveCSS("font-variant-numeric", "tabular-nums")

    // Current project scope filters to Alpha only.
    await history.locator("[data-openbio-history-scope='current']").click()
    await expect(history.locator("[data-openbio-history-scope='current']")).toHaveAttribute("aria-pressed", "true")
    await expect(history.locator("[data-component='openbio-history-row']")).toHaveCount(2)
    await expect(history.locator("[data-session-id='ses_vt15_alpha_today']")).toBeVisible()
    await expect(history.locator("[data-session-id='ses_vt15_alpha_yesterday']")).toBeVisible()
    await expect(history.locator("[data-session-id='ses_vt15_beta_today']")).toHaveCount(0)
    await expect(history.locator("[data-session-id='ses_vt15_beta_older']")).toHaveCount(0)
    await expect(history.locator("[data-openbio-history-group='older']")).toHaveCount(0)

    // All projects + live search by title and project name + no-results clear search.
    await history.locator("[data-openbio-history-scope='all']").click()
    const search = history.locator("[data-openbio-history-search]")
    await search.fill("stability")
    await expect(history.locator("[data-component='openbio-history-row']")).toHaveCount(1)
    await expect(history.locator("[data-session-id='ses_vt15_alpha_yesterday']")).toBeVisible()
    await search.fill("Beta Program")
    await expect(history.locator("[data-component='openbio-history-row']")).toHaveCount(2)
    await expect(history.locator("[data-session-id='ses_vt15_beta_today']")).toBeVisible()
    await expect(history.locator("[data-session-id='ses_vt15_beta_older']")).toBeVisible()
    await search.fill("zzz-no-such-session")
    await expect(history.getByText("No matching sessions", { exact: true })).toBeVisible()
    await history.locator('[data-action="openbio-history-clear-search"]').click()
    await expect(history.locator("[data-component='openbio-history-row']")).toHaveCount(4)

    // Clicking a cross-project row switches to that session and active project.
    await history.locator("[data-session-id='ses_vt15_beta_older']").click()
    await expect(page).toHaveURL(/ses_vt15_beta_older/)
    await expect(history).toHaveCount(0)
    await expect(composer).toBeVisible()
    await expect(
      rail.locator("[data-component='openbio-rail-project']").filter({ hasText: "Beta Program" }),
    ).toHaveAttribute("data-active", "")

    // Team drawer still opens and closes cleanly inside an active session.
    await expect(teamToggle).toBeVisible()
    await teamToggle.click()
    await expect(drawer).toBeVisible()
    await expect(drawer.getByRole("heading", { name: "Virtual Team" })).toBeVisible()
    await drawer.locator('[data-action="openbio-close-team"]').click()
    await expect(drawer).toBeHidden()
  })
})
