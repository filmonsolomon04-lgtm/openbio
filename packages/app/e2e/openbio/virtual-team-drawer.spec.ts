import { expect, test, type Page, type Route } from "@playwright/test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { mockOpenCodeServer } from "../utils/mock-server"
import { expectAppVisible } from "../utils/waits"

const projectID = "proj_openbio_virtual_team"
const agentSessionID = "ses_openbio_vt_agent"
const planSessionPrefix = "ses_openbio_vt_plan"
const chatSessionPrefix = "ses_openbio_vt_chat"
const model = { providerID: "mock", modelID: "mock-model" }

const AGENTS = [
  { name: "build", mode: "primary", native: true, model },
  {
    name: "plan",
    description: "Read-only strategy, planning, and draft review (reads workspace files, never edits or runs commands)",
    mode: "primary",
    native: false,
    model,
  },
  { name: "chat", description: "Plain AI chat, no tools", mode: "primary", native: false, model },
  { name: "director", description: "Elena · Project Director", mode: "all", native: false, model },
  { name: "sophie-reg", description: "Sophie · Regulatory Affairs", mode: "all", native: false, model },
  { name: "jenny-md", description: "Jenny, MD · Clinical & Medical Reviewer", mode: "all", native: false, model },
  { name: "bob-biostats", description: "Bob · Biostatistician", mode: "all", native: false, model },
  { name: "marcus-cmc", description: "Marcus · CMC & Biopharm", mode: "all", native: false, model },
  { name: "hannah-clinpharm", description: "Hannah · Clinical Pharmacology", mode: "all", native: false, model },
  { name: "anders-nonclinical", description: "Anders · Nonclinical", mode: "all", native: false, model },
  { name: "claire-writer", description: "Claire · Medical Writer", mode: "all", native: false, model },
  { name: "nadia-qa", description: "Nadia · QA / QC Verifier", mode: "all", native: false, model },
  { name: "victor-redteam", description: "Victor · Red Team / Mock FDA", mode: "all", native: false, model },
  { name: "ectd-publisher", description: "eCTD Publisher · Publishing & Layout", mode: "subagent", native: false, model },
]

type PromptRequest = {
  sessionID: string
  body: {
    agent?: string
    parts?: Array<{ type?: string; text?: string }>
  }
}

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    headers: { "access-control-allow-origin": "*" },
    body: JSON.stringify(body),
  })
}

function noContent(route: Route) {
  return route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*" } })
}

function promptText(body: PromptRequest["body"]) {
  return (body.parts ?? [])
    .flatMap((part) => (part.type === "text" && typeof part.text === "string" ? [part.text] : []))
    .join("\n")
}

async function submitPrompt(page: Page, sessionID: string, text: string) {
  const composer = page.locator('[data-component="openbio-composer"]')
  const editor = composer.locator('[data-component="prompt-input"][contenteditable="true"]')
  await editor.fill(text)
  const request = page.waitForRequest((candidate) => {
    const url = new URL(candidate.url())
    return candidate.method() === "POST" && url.pathname === `/session/${sessionID}/prompt_async`
  })
  await composer.locator('[data-action="prompt-submit"]').click()
  return request
}

test.describe("OpenBio Virtual Team drawer and consult routing", () => {
  test("renders local portraits, routes single specialist directly, routes multi consults via Elena, and keeps Chat isolated", async ({
    page,
  }) => {
    test.setTimeout(240_000)
    const directory = mkdtempSync(join(tmpdir(), "openbio-vt1-2-e2e-"))
    const sessions: Array<{ id: string } & Record<string, unknown>> = [
      {
        id: agentSessionID,
        projectID,
        directory,
        title: "Agent session",
        agent: "build",
        time: { created: Date.now() - 10_000, updated: Date.now() - 5_000 },
      },
    ]
    const created: Array<{ sessionID: string; body: Record<string, unknown> }> = []
    const prompts: PromptRequest[] = []
    const externalRequests: string[] = []
    let planCount = 0
    let chatCount = 0

    page.on("request", (request) => {
      const url = new URL(request.url())
      if (url.protocol !== "http:" && url.protocol !== "https:") return
      if (url.hostname === "127.0.0.1" || url.hostname === "localhost") return
      externalRequests.push(request.url())
    })

    try {
      await mockOpenCodeServer(page, {
        directory,
        project: {
          id: projectID,
          name: "OpenBio Virtual Team E2E",
          worktree: directory,
          vcs: "git",
          sandboxes: [],
          time: { created: Date.now() - 60_000, updated: Date.now() },
        },
        provider: {
          all: [
            {
              id: "mock",
              name: "Mock",
              models: {
                "mock-model": {
                  id: "mock-model",
                  name: "Mock Model",
                  cost: { input: 0, output: 0 },
                  limit: { context: 200_000 },
                },
              },
            },
          ],
          connected: ["mock"],
          default: model,
        },
        sessions,
        pageMessages: () => ({ items: [] }),
        fileList: () => [],
      })

      await page.route("**/*", async (route) => {
        const url = new URL(route.request().url())
        const path = url.pathname

        if (path === "/agent" && route.request().method() === "GET") {
          return json(route, AGENTS)
        }

        if (path === "/session" && route.request().method() === "POST") {
          const body = (route.request().postDataJSON() ?? {}) as Record<string, unknown>
          const agent = typeof body.agent === "string" ? body.agent : "build"
          const id =
            agent === "plan"
              ? `${planSessionPrefix}_${++planCount}`
              : agent === "chat"
                ? `${chatSessionPrefix}_${++chatCount}`
                : `ses_openbio_vt_agent_${Date.now()}`
          const session = {
            id,
            projectID,
            directory,
            title: `${agent === "plan" ? "Plan" : agent === "chat" ? "Chat" : "Agent"} ${id}`,
            agent,
            time: { created: Date.now(), updated: Date.now() },
          }
          created.push({ sessionID: id, body })
          sessions.push(session)
          return json(route, session)
        }

        const session = path.match(/^\/session\/([^/]+)$/)
        if (session && route.request().method() === "GET") {
          const sessionID = session[1]!
          const reserved = sessionID === "status" || sessionID === "active"
          if (!reserved && !sessions.some((item) => item.id === sessionID)) {
            return json(route, { name: "NotFoundError", data: { message: `Session not found: ${sessionID}` } }, 404)
          }
        }

        const prompt = path.match(/^\/session\/([^/]+)\/prompt_async$/)
        if (prompt && route.request().method() === "POST") {
          prompts.push({
            sessionID: prompt[1]!,
            body: (route.request().postDataJSON() ?? {}) as PromptRequest["body"],
          })
          return noContent(route)
        }

        return route.fallback()
      })

      await page.addInitScript(
        ({ directory }) => {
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
              projects: { local: [{ worktree: directory, expanded: true }] },
              lastProject: { local: directory },
            }),
          )
        },
        { directory },
      )

      await page.goto(`/${base64Encode(directory)}/session/${agentSessionID}`)

      const composer = page.locator('[data-component="openbio-composer"]')
      const modeToggle = page.locator('[data-component="openbio-mode-toggle"]')
      const teamToggle = page.locator('[data-openbio-team-toggle]')
      const drawer = page.locator('[data-openbio-team-drawer]')
      const chip = page.locator('[data-openbio-consult-chip]')

      await expectAppVisible(composer)
      await expect(teamToggle).toBeVisible()
      await expect(teamToggle).toContainText("Team")
      await expect(teamToggle).toHaveAttribute("aria-expanded", "false")

      await teamToggle.click()
      await expect(drawer).toBeVisible()
      await expect(teamToggle).toHaveAttribute("aria-expanded", "true")
      await expect(drawer.getByRole("heading", { name: "Virtual Team" })).toBeVisible()
      await expect(drawer.getByText("AI Agents · Read-only advisory · Drafts for human review")).toBeVisible()
      await expect(drawer.locator("[data-section]")).toHaveCount(4)
      await expect(drawer.locator("[data-section='director'] [data-openbio-team-card]")).toHaveCount(1)
      await expect(drawer.locator("[data-section='core'] [data-openbio-team-card]")).toHaveCount(7)
      await expect(drawer.locator("[data-section='review'] [data-openbio-team-card]")).toHaveCount(2)
      await expect(drawer.locator("[data-section='utility'] [data-openbio-team-card]")).toHaveCount(1)
      await expect(drawer.locator("[data-openbio-team-card] [data-openbio-avatar]")).toHaveCount(11)
      await expect(
        drawer.locator("[data-openbio-team-card] [data-openbio-avatar][data-avatar-mode='photo']"),
      ).toHaveCount(10)
      await expect(
        drawer.locator("[data-openbio-team-card] [data-openbio-avatar][data-avatar-mode='svg']"),
      ).toHaveCount(1)
      await expect(
        drawer.locator(
          "[data-openbio-team-card] [data-openbio-avatar][data-avatar-kind='utility'][data-avatar-mode='svg'] svg",
        ),
      ).toHaveCount(1)
      const photoAvatars = drawer.locator(
        "[data-openbio-team-card] [data-openbio-avatar][data-avatar-mode='photo'] img",
      )
      await expect(photoAvatars).toHaveCount(10)
      await expect
        .poll(async () =>
          photoAvatars.evaluateAll((images) =>
            images.every((image) => {
              const img = image as HTMLImageElement
              const src = img.getAttribute("src") ?? ""
              return img.complete && img.naturalWidth > 0 && !/^https?:/i.test(src)
            }),
          ),
        )
        .toBe(true)
      for (const name of [
        "Elena · Project Director",
        "Sophie",
        "Jenny, MD",
        "Bob",
        "Marcus",
        "Hannah",
        "Anders",
        "Claire",
        "Nadia",
        "Victor",
        "eCTD Publisher",
      ]) {
        await expect(drawer.getByText(name, { exact: true }).first()).toBeVisible()
      }
      await expect(drawer.getByRole("button", { name: "Brief Elena" })).toBeVisible()
      expect(externalRequests).toEqual([])

      await page.keyboard.press("Escape")
      await expect(drawer).toBeHidden()
      await expect(teamToggle).toHaveAttribute("aria-expanded", "false")

      // 1-on-1 consult: starting in Agent, clicking Bob switches to Plan and routes directly to Bob.
      await teamToggle.click()
      await expect(drawer).toBeVisible()
      const planCreate = page.waitForRequest(
        (candidate) => candidate.method() === "POST" && new URL(candidate.url()).pathname === "/session",
      )
      await drawer.locator('[data-openbio-team-card="bob-biostats"]').click()
      await planCreate
      const planSessionID = `${planSessionPrefix}_1`
      await expect(page).toHaveURL(new RegExp(planSessionID))
      await expect(drawer).toBeHidden()
      await expect(modeToggle.locator('[data-openbio-mode="plan"]')).toHaveAttribute("aria-pressed", "true")
      await expect(chip).toBeVisible()
      await expect(chip.locator('[data-slot="openbio-consult-label"]')).toHaveText(
        "Consulting: Bob · Biostatistician · read-only",
      )
      await expect(chip.locator("[data-openbio-avatar='bob-biostats']")).toBeVisible()

      const singleRequest = await submitPrompt(page, planSessionID, "Review the statistical analysis plan")
      const singleBody = (await singleRequest).postDataJSON() as PromptRequest["body"]
      expect(singleBody.agent).toBe("bob-biostats")
      expect(promptText(singleBody)).toContain("bob-biostats")
      expect(promptText(singleBody)).toContain("You are Bob")
      expect(promptText(singleBody)).not.toContain("You are Elena")
      expect(promptText(singleBody)).toContain("Review the statistical analysis plan")
      expect(created.some((item) => item.sessionID === planSessionID && item.body.agent === "plan")).toBe(true)

      // Checking 1 specialist in the drawer shows the single-consult action and routes that specialist.
      await teamToggle.click()
      await expect(drawer).toBeVisible()
      await drawer.getByLabel("Select Jenny, MD for combined review").check()
      await expect(drawer.locator("[data-component='openbio-team-multiselect']")).toContainText("1 selected")
      await expect(drawer.locator('[data-action="openbio-consult-selected"]')).toHaveText("Consult Jenny, MD")
      await expect(drawer.getByRole("button", { name: "Clear" })).toBeVisible()
      await drawer.locator('[data-action="openbio-consult-selected"]').click()
      await expect(drawer).toBeHidden()
      await expect(chip.locator('[data-slot="openbio-consult-label"]')).toHaveText(
        "Consulting: Jenny, MD · Clinical & Medical Reviewer · read-only",
      )
      await expect(chip.locator("[data-openbio-avatar='jenny-md']")).toBeVisible()
      const jennyRequest = await submitPrompt(page, planSessionID, "Review the Phase 3 clinical protocol endpoints")
      const jennyBody = (await jennyRequest).postDataJSON() as PromptRequest["body"]
      expect(jennyBody.agent).toBe("jenny-md")
      expect(promptText(jennyBody)).toContain("You are Jenny, MD")
      expect(promptText(jennyBody)).not.toContain("You are Elena")

      // Multi-select consult: Sophie, Jenny MD, and Bob convene via Elena.
      await teamToggle.click()
      await expect(drawer).toBeVisible()
      await expect(drawer.locator("[data-component='openbio-team-multiselect']")).toHaveCount(0)
      await drawer.getByLabel("Select Sophie for combined review").check()
      await expect(drawer.locator("[data-component='openbio-team-multiselect']")).toBeVisible()
      await expect(drawer.locator('[data-action="openbio-consult-selected"]')).toHaveText("Consult Sophie")
      await drawer.getByLabel("Select Jenny, MD for combined review").check()
      await expect(drawer.locator('[data-action="openbio-consult-selected"]')).toHaveText(
        "Consult Selected (2)",
      )
      await drawer.getByLabel("Select Bob for combined review").check()
      await expect(drawer.locator('[data-action="openbio-consult-selected"]')).toHaveText(
        "Consult Selected (3)",
      )
      await expect(drawer.getByRole("button", { name: "Clear" })).toBeVisible()
      await drawer.locator('[data-action="openbio-consult-selected"]').click()
      await expect(drawer).toBeHidden()
      await expect(chip.locator('[data-slot="openbio-consult-label"]')).toHaveText(
        "Consulting: Sophie, Jenny MD, Bob (via Elena) · read-only",
      )

      const multiRequest = await submitPrompt(page, planSessionID, "Draft a cross-functional review memo")
      const multiBody = (await multiRequest).postDataJSON() as PromptRequest["body"]
      expect(multiBody.agent).toBe("director")
      expect(promptText(multiBody)).toContain("sophie-reg")
      expect(promptText(multiBody)).toContain("jenny-md")
      expect(promptText(multiBody)).toContain("bob-biostats")
      expect(promptText(multiBody)).toContain("Draft a cross-functional review memo")
      expect(created.some((item) => item.sessionID === planSessionID && item.body.agent === "plan")).toBe(true)

      // Clearing the chip returns to standard read-only Plan (agent: plan).
      await chip.locator('[data-action="openbio-clear-consult"]').click()
      await expect(chip).toBeHidden()
      await expect(modeToggle.locator('[data-openbio-mode="plan"]')).toHaveAttribute("aria-pressed", "true")
      const standardPlanRequest = await submitPrompt(page, planSessionID, "Standard plan after clearing consult")
      const standardPlanBody = (await standardPlanRequest).postDataJSON() as PromptRequest["body"]
      expect(standardPlanBody.agent).toBe("plan")
      expect(promptText(standardPlanBody)).toContain("Standard plan after clearing consult")
      expect(promptText(standardPlanBody)).not.toContain("[Virtual Team Consult]")

      // Chat stays isolated even while a consult target exists in Plan state.
      await teamToggle.click()
      await expect(drawer).toBeVisible()
      await drawer.locator('[data-openbio-team-card="bob-biostats"]').click()
      await expect(chip).toBeVisible()
      const chatCreate = page.waitForRequest(
        (candidate) => candidate.method() === "POST" && new URL(candidate.url()).pathname === "/session",
      )
      await modeToggle.locator('[data-openbio-mode="chat"]').click()
      await chatCreate
      const chatSessionID = `${chatSessionPrefix}_1`
      await expect(page).toHaveURL(new RegExp(chatSessionID))
      await expect(modeToggle.locator('[data-openbio-mode="chat"]')).toHaveAttribute("aria-pressed", "true")
      await expect(chip).toHaveCount(0)
      const chatRequest = await submitPrompt(page, chatSessionID, "Isolated chat message")
      const chatBody = (await chatRequest).postDataJSON() as PromptRequest["body"]
      expect(chatBody.agent).toBe("chat")
      expect(promptText(chatBody)).toContain("Isolated chat message")
      expect(promptText(chatBody)).not.toContain("[Virtual Team Consult]")
      expect(promptText(chatBody)).not.toContain("bob-biostats")
      expect(created.some((item) => item.sessionID === chatSessionID && item.body.agent === "chat")).toBe(true)
      expect(prompts.map((item) => item.sessionID)).toContain(chatSessionID)
      expect(externalRequests).toEqual([])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
