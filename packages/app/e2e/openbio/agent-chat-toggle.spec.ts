import { expect, test, type Page, type Route } from "@playwright/test"
import { mkdtempSync, rmSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { mockOpenCodeServer } from "../utils/mock-server"
import { expectAppVisible } from "../utils/waits"

const projectID = "proj_openbio_agent_chat"
const agentSessionID = "ses_openbio_agent"
const chatSessionPrefix = "ses_openbio_chat"
const planSessionPrefix = "ses_openbio_plan"
const newAgentSessionPrefix = "ses_openbio_agent_new"
const model = { providerID: "mock", modelID: "mock-model" }

type MockMessage = {
  info: Record<string, unknown> & { id: string; role: "user" }
  parts: Array<Record<string, unknown> & { id: string; type: string }>
}

type CreateRequest = {
  sessionID: string
  body: Record<string, unknown>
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

function userMessage(input: {
  id: string
  sessionID: string
  agent: string
  text: string
  created: number
}): MockMessage {
  return {
    info: {
      id: input.id,
      sessionID: input.sessionID,
      role: "user",
      time: { created: input.created },
      agent: input.agent,
      model,
    },
    parts: [
      {
        id: `prt_${input.id}`,
        sessionID: input.sessionID,
        messageID: input.id,
        type: "text",
        text: input.text,
      },
    ],
  }
}

async function sendPrompt(page: Page, text: string, sessionID: string) {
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

test.describe("OpenBio agent/chat toggle", () => {
  test("switches modes, keeps per-project histories separate, and survives reload", async ({ page }) => {
    test.setTimeout(240_000)
    const directory = mkdtempSync(join(tmpdir(), "openbio-m2-e2e-"))
    const created: CreateRequest[] = []
    const messages = new Map<string, MockMessage[]>()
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

    messages.set(agentSessionID, [
      userMessage({
        id: "msg_agent_history",
        sessionID: agentSessionID,
        agent: "build",
        text: "AGENT_HISTORY_MARKER",
        created: Date.now() - 4_000,
      }),
    ])

    let chatCount = 0
    let planCount = 0
    let agentCount = 0
    let messageCount = 0

    try {
      await mockOpenCodeServer(page, {
        directory,
        project: {
          id: projectID,
          name: "OpenBio E2E",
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
        pageMessages: (sessionID) => ({ items: messages.get(sessionID) ?? [] }),
        fileList: () => [],
      })

      // Registered after the shared mock so this handler runs first for the endpoints the feature owns.
      await page.route("**/*", async (route) => {
        const url = new URL(route.request().url())
        const path = url.pathname

        if (path === "/agent" && route.request().method() === "GET") {
          return json(route, [
            { name: "build", mode: "primary", native: true, model },
            {
              name: "plan",
              description:
                "Read-only strategy, planning, and draft review (reads workspace files, never edits or runs commands)",
              mode: "primary",
              native: false,
              model,
            },
            {
              name: "chat",
              description: "Plain AI chat, no tools",
              mode: "primary",
              native: false,
              model,
            },
          ])
        }

        if (path === "/session" && route.request().method() === "POST") {
          const body = (route.request().postDataJSON() ?? {}) as Record<string, unknown>
          const agent = typeof body.agent === "string" ? body.agent : "chat"
          const id =
            agent === "chat"
              ? `${chatSessionPrefix}_${++chatCount}`
              : agent === "plan"
                ? `${planSessionPrefix}_${++planCount}`
                : `${newAgentSessionPrefix}_${++agentCount}`
          const session = {
            id,
            projectID,
            directory,
            title: `${agent === "chat" ? "Chat" : agent === "plan" ? "Plan" : "Agent"} ${id}`,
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
          const sessionID = prompt[1]!
          const body = (route.request().postDataJSON() ?? {}) as {
            messageID?: string
            agent?: string
            parts?: Array<Record<string, unknown> & { type: string; text?: string }>
          }
          const id = body.messageID ?? `msg_${++messageCount}`
          const text = (body.parts ?? [])
            .flatMap((part) => (part.type === "text" && typeof part.text === "string" ? [part.text] : []))
            .join("\n")
          messages.set(sessionID, [
            ...(messages.get(sessionID) ?? []),
            userMessage({
              id,
              sessionID,
              agent: body.agent ?? "build",
              text,
              created: Date.now(),
            }),
          ])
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
      const toggle = page.locator('[data-component="openbio-mode-toggle"]')
      const agent = toggle.locator('[data-openbio-mode="agent"]')
      const plan = toggle.locator('[data-openbio-mode="plan"]')
      const chat = toggle.locator('[data-openbio-mode="chat"]')
      const input = composer.locator('[data-component="prompt-input-v2"]')
      const agentControl = page.locator('[aria-label="Choose agent"]')
      const tabs = page.locator("[data-titlebar-tab-slot]")

      await expectAppVisible(toggle)
      await expect(tabs).toHaveCount(1)
      await expect(page.locator('[aria-label="Toggle debug tools"]')).toBeHidden()
      await expect(page.locator('aside[aria-label="Development performance diagnostics"]')).toBeHidden()
      await expect(page.locator('[aria-label="Help"]')).toBeHidden()
      await expect(page).toHaveTitle("OpenBio")
      const rail = page.locator('[data-component="openbio-rail"]')
      await expect(rail).toBeVisible()
      await expect(rail).toHaveCSS("background-color", "rgb(9, 21, 28)")
      await expect(rail).toHaveCSS("border-inline-end-color", "rgb(27, 52, 64)")
      const railBox = await rail.boundingBox()
      const viewport = page.viewportSize()
      expect(railBox).not.toBeNull()
      expect(viewport).not.toBeNull()
      expect(Math.round(railBox!.height)).toBeGreaterThanOrEqual(viewport!.height - 2)
      expect(Math.round(railBox!.width)).toBeGreaterThanOrEqual(240)
      await expect(page.getByRole("button", { name: "Home", exact: true })).toHaveCount(0)
      await expect(page.locator('[data-slot="openbio-brand"]')).toHaveText("OpenBio")
      await expect(page.locator('[data-slot="openbio-brand"] .openbio-wordmark-open')).toHaveCSS(
        "color",
        "rgb(255, 255, 255)",
      )
      await expect(page.locator('[data-slot="openbio-brand"] .openbio-wordmark-bio')).toHaveCSS(
        "color",
        "rgb(201, 167, 90)",
      )

      // Agent is the default mode, with the agent placeholder and no accent border.
      await expect(agent).toHaveAttribute("aria-pressed", "true")
      await expect(agent).toHaveCSS("background-color", "rgb(9, 21, 28)")
      await expect(plan).toHaveAttribute("aria-pressed", "false")
      await expect(chat).toHaveAttribute("aria-pressed", "false")
      await expect(agentControl).toBeHidden()
      await expect(composer.locator('[data-action="prompt-model"]')).toBeVisible()
      await expect(composer.locator('[data-component="openbio-model-badge"]')).toHaveText("OpenBio")
      await expect(composer.locator('[data-action="prompt-model"] span.hidden')).toHaveText("Mock Model")
      await expect(composer.getByText("Ask the agent to do something", { exact: true })).toBeVisible()
      await expect(input).toHaveCSS("border-top-width", "1px")
      await expect(input).toHaveCSS("border-top-color", "rgb(226, 229, 233)")
      await expect
        .poll(() => page.evaluate((key) => localStorage.getItem(key), `openbio.pair.${projectID}`))
        .not.toBeNull()

      // The first switch to Chat creates exactly one chat session.
      const firstCreate = page.waitForRequest(
        (candidate) => candidate.method() === "POST" && new URL(candidate.url()).pathname === "/session",
      )
      await chat.click()
      await firstCreate
      await expect(page).toHaveURL(new RegExp(`${chatSessionPrefix}_1`))
      await expect(tabs).toHaveCount(1)
      await expect(chat).toHaveAttribute("aria-pressed", "true")
      await expect(chat).toHaveCSS("background-color", "rgb(250, 246, 236)")
      await expect(chat).toHaveCSS("color", "rgb(138, 106, 31)")
      await expect(chat).toHaveCSS("border-top-color", "rgb(138, 106, 31)")
      await expect(composer.getByText("Chat with the AI, no files touched", { exact: true })).toBeVisible()
      await expect(input).toHaveCSS("border-top-width", "1px")
      await expect(input).toHaveCSS("border-top-color", "rgb(138, 106, 31)")
      await expect(composer.locator('[data-action="openbio-new-chat"]')).toBeVisible()
      await expect(agentControl).toContainText("chat")

      const pairAfterCreate = await page.evaluate(
        (key) => JSON.parse(localStorage.getItem(key) ?? "{}"),
        `openbio.pair.${projectID}`,
      )
      expect(pairAfterCreate).toEqual({
        agent: agentSessionID,
        chat: `${chatSessionPrefix}_1`,
      })
      expect(created.length).toBe(1)

      // Chat sends to the chat session with the chat agent, and touches no files or permissions.
      const chatRequest = await sendPrompt(
        page,
        "CHAT_HISTORY_MARKER create m2_chat_only.txt",
        `${chatSessionPrefix}_1`,
      )
      expect(chatRequest.postDataJSON()).toMatchObject({ agent: "chat" })
      expect(existsSync(join(directory, "m2_chat_only.txt"))).toBe(false)
      await expect(page.locator('[data-component="dock-prompt"][data-kind="permission"]')).toHaveCount(0)
      await expect(page.getByText(/CHAT_HISTORY_MARKER/)).toBeVisible()
      await expect(page.locator('[data-slot="openbio-chat-tag"]')).toHaveCSS("color", "rgb(138, 106, 31)")

      // Switching back to Agent reuses the agent session instead of creating anything.
      await agent.click()
      await expect(page).toHaveURL(new RegExp(agentSessionID))
      await expect(tabs).toHaveCount(1)
      await expect(agent).toHaveAttribute("aria-pressed", "true")
      await expect(composer.getByText("Ask the agent to do something", { exact: true })).toBeVisible()
      await expect(input).toHaveCSS("border-top-width", "1px")
      await expect(input).toHaveCSS("border-top-color", "rgb(226, 229, 233)")
      await expect(page.getByText(/AGENT_HISTORY_MARKER/)).toBeVisible()
      await expect(page.getByText(/CHAT_HISTORY_MARKER/)).toHaveCount(0)
      await expect(agentControl).toContainText("build")

      const agentRequest = await sendPrompt(page, "AGENT_SENT_MARKER send to build", agentSessionID)
      expect(agentRequest.postDataJSON()).toMatchObject({ agent: "build" })

      // Returning to Chat shows only chat history, and does not create another session.
      await chat.click()
      await expect(page).toHaveURL(new RegExp(`${chatSessionPrefix}_1`))
      await expect(tabs).toHaveCount(1)
      await expect(page.getByText(/CHAT_HISTORY_MARKER/)).toBeVisible()
      await expect(page.getByText(/AGENT_HISTORY_MARKER/)).toHaveCount(0)
      expect(created.length).toBe(1)

      // Switching to Plan creates a plan-locked session with read-only styling and its own history.
      const planCreate = page.waitForRequest(
        (candidate) => candidate.method() === "POST" && new URL(candidate.url()).pathname === "/session",
      )
      await plan.click()
      await planCreate
      const oldPlanSessionID = `${planSessionPrefix}_1`
      await expect(page).toHaveURL(new RegExp(oldPlanSessionID))
      await expect(tabs).toHaveCount(1)
      await expect(plan).toHaveAttribute("aria-pressed", "true")
      await expect(plan).toHaveCSS("background-color", "rgb(27, 52, 64)")
      await expect(plan).toHaveCSS("color", "rgb(255, 255, 255)")
      await expect(
        composer.getByText("Plan strategy or review drafts (read-only, no files edited)", { exact: true }),
      ).toBeVisible()
      await expect(input).toHaveCSS("border-top-width", "1px")
      await expect(input).toHaveCSS("border-top-color", "rgb(27, 52, 64)")
      await expect(composer.locator('[data-action="openbio-new-plan"]')).toBeVisible()
      await expect(agentControl).toContainText("plan")
      await expect(page.getByText(/CHAT_HISTORY_MARKER/)).toHaveCount(0)
      await expect(page.getByText(/AGENT_HISTORY_MARKER/)).toHaveCount(0)
      await expect
        .poll(() => page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? "{}"), `openbio.pair.${projectID}`))
        .toEqual({ agent: agentSessionID, plan: oldPlanSessionID, chat: `${chatSessionPrefix}_1` })
      expect(created.find((item) => item.sessionID === oldPlanSessionID)?.body).toMatchObject({ agent: "plan" })

      const planRequest = await sendPrompt(page, "PLAN_HISTORY_MARKER review the strategy", oldPlanSessionID)
      expect(planRequest.postDataJSON()).toMatchObject({ agent: "plan" })
      await expect(page.getByText(/PLAN_HISTORY_MARKER/)).toBeVisible()
      await expect(page.locator('[data-slot="openbio-plan-tag"]')).toHaveText("plan · read-only")
      await expect(page.locator('[data-slot="openbio-plan-tag"]')).toHaveCSS("color", "rgb(27, 52, 64)")
      expect(created.length).toBe(2)

      // Agent, Chat, and Plan keep three separate histories and never create duplicate sessions.
      await agent.click()
      await expect(page).toHaveURL(new RegExp(agentSessionID))
      await expect(tabs).toHaveCount(1)
      await expect(agent).toHaveAttribute("aria-pressed", "true")
      await expect(page.getByText(/AGENT_SENT_MARKER/)).toBeVisible()
      await expect(page.getByText(/PLAN_HISTORY_MARKER/)).toHaveCount(0)

      await chat.click()
      await expect(page).toHaveURL(new RegExp(`${chatSessionPrefix}_1`))
      await expect(tabs).toHaveCount(1)
      await expect(page.getByText(/CHAT_HISTORY_MARKER/)).toBeVisible()
      await expect(page.getByText(/PLAN_HISTORY_MARKER/)).toHaveCount(0)

      await plan.click()
      await expect(page).toHaveURL(new RegExp(oldPlanSessionID))
      await expect(tabs).toHaveCount(1)
      await expect(page.getByText(/PLAN_HISTORY_MARKER/)).toBeVisible()
      await expect(page.getByText(/CHAT_HISTORY_MARKER/)).toHaveCount(0)
      await expect(page.getByText(/AGENT_HISTORY_MARKER/)).toHaveCount(0)
      expect(created.length).toBe(2)

      // Return to Chat to verify all three modes survive a reload.
      await chat.click()
      await expect(page).toHaveURL(new RegExp(`${chatSessionPrefix}_1`))
      await expect(chat).toHaveAttribute("aria-pressed", "true")

      // Chat history, mode, and the session pair survive a browser reload.
      await page.reload()
      await expectAppVisible(toggle)
      await expect(tabs).toHaveCount(1)
      await expect(chat).toHaveAttribute("aria-pressed", "true")
      await expect(composer.getByText("Chat with the AI, no files touched", { exact: true })).toBeVisible()
      await expect(input).toHaveCSS("border-top-width", "1px")
      await expect(page.getByText(/CHAT_HISTORY_MARKER/)).toBeVisible()
      await expect
        .poll(() => page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? "{}"), `openbio.pair.${projectID}`))
        .toEqual({ agent: agentSessionID, plan: oldPlanSessionID, chat: `${chatSessionPrefix}_1` })

      // Plan mode and its separate history also survive reload.
      await plan.click()
      await expect(page).toHaveURL(new RegExp(oldPlanSessionID))
      await expect(tabs).toHaveCount(1)
      await expect(plan).toHaveAttribute("aria-pressed", "true")
      await expect(
        composer.getByText("Plan strategy or review drafts (read-only, no files edited)", { exact: true }),
      ).toBeVisible()
      await expect(input).toHaveCSS("border-top-width", "1px")
      await expect(input).toHaveCSS("border-top-color", "rgb(27, 52, 64)")
      await expect(page.getByText(/PLAN_HISTORY_MARKER/)).toBeVisible()
      await expect(page.locator('[data-slot="openbio-plan-tag"]')).toHaveText("plan · read-only")
      await expect(page.getByText(/CHAT_HISTORY_MARKER/)).toHaveCount(0)
      expect(created.length).toBe(2)

      await agent.click()
      await expect(page).toHaveURL(new RegExp(agentSessionID))
      await expect(tabs).toHaveCount(1)
      await expect(page.getByText(/AGENT_HISTORY_MARKER/)).toBeVisible()
      await expect(page.getByText(/AGENT_SENT_MARKER/)).toBeVisible()
      await expect(page.getByText(/CHAT_HISTORY_MARKER/)).toHaveCount(0)

      // New chat replaces the chat half of the pair with a fresh session.
      await chat.click()
      await expect(page).toHaveURL(new RegExp(`${chatSessionPrefix}_1`))
      await expect(tabs).toHaveCount(1)
      const nextCreate = page.waitForRequest(
        (candidate) => candidate.method() === "POST" && new URL(candidate.url()).pathname === "/session",
      )
      await composer.locator('[data-action="openbio-new-chat"]').click()
      await nextCreate
      await expect(page).toHaveURL(new RegExp(`${chatSessionPrefix}_2`))
      await expect(tabs).toHaveCount(1)
      await expect
        .poll(() => page.evaluate((key) => localStorage.getItem(key), `openbio.pair.${projectID}`))
        .toContain(`${chatSessionPrefix}_2`)
      expect(created.length).toBe(3)
      await expect(page.getByText(/CHAT_HISTORY_MARKER/)).toHaveCount(0)

      // A stale saved chat session is discarded and replaced without landing on the not-found page.
      await agent.click()
      await expect(page).toHaveURL(new RegExp(agentSessionID))
      await page.evaluate(({ key, value }) => localStorage.setItem(key, JSON.stringify(value)), {
        key: `openbio.pair.${projectID}`,
        value: { agent: agentSessionID, plan: oldPlanSessionID, chat: "ses_openbio_stale_chat" },
      })
      await page.reload()
      await expectAppVisible(toggle)
      await expect(agent).toHaveAttribute("aria-pressed", "true")
      await expect(tabs).toHaveCount(1)

      const staleCreate = page.waitForRequest(
        (candidate) => candidate.method() === "POST" && new URL(candidate.url()).pathname === "/session",
      )
      await chat.click()
      await staleCreate
      await expect(page).toHaveURL(new RegExp(`${chatSessionPrefix}_3`))
      await expect(tabs).toHaveCount(1)
      await expect(page.getByText(/cannot be found/i)).toHaveCount(0)
      await expect
        .poll(() => page.evaluate((key) => localStorage.getItem(key), `openbio.pair.${projectID}`))
        .toContain(`${chatSessionPrefix}_3`)
      expect(created.length).toBe(4)

      // The empty new-session screen uses the full-bleed program header and no watermark.
      await page.getByRole("button", { name: "New session", exact: true }).click()
      await expect(page.locator('[data-component="session-new-design"] [data-slot="openbio-wordmark"]')).toHaveCount(0)
      const programHeader = page.locator('[data-component="openbio-landing-header"]')
      await expect(programHeader).toBeVisible()
      await expect(programHeader.getByRole("heading", { name: "OpenBio E2E" })).toBeVisible()
      await expect(programHeader.locator('[data-component="openbio-program-monogram"]')).toHaveCSS(
        "background-color",
        "rgb(27, 52, 64)",
      )
      await expect(programHeader).not.toContainText(directory)
      await expect(page.getByText("Local", { exact: true })).toHaveCount(0)
      await expect(page.locator('[data-slot="openbio-brand"] [data-slot="openbio-wordmark"]')).toHaveCSS("opacity", "1")
      await expect(page.locator('[data-slot="openbio-brand"] [data-slot="openbio-mark"]')).toBeVisible()

      // Starting a new session shows an empty conversation, not the previous history.
      const draftRoot = page.locator('[data-component="session-new-design"]')
      const draftEditor = composer.locator('[data-component="prompt-input"][contenteditable="true"]')
      await expect(page.getByText(/AGENT_HISTORY_MARKER/)).toHaveCount(0)
      await expect(page.getByText(/AGENT_SENT_MARKER/)).toHaveCount(0)
      await expect(page.getByText(/CHAT_HISTORY_MARKER/)).toHaveCount(0)
      await expect(page.getByText(/PLAN_HISTORY_MARKER/)).toHaveCount(0)
      await expect.poll(async () => (await draftEditor.innerText()).trim()).toBe("")

      // The six real workflow cards render below the prompt and sit above the activity panel.
      const workflow = page.locator('[data-component="openbio-workflow-hub"]')
      await expect(workflow.getByRole("heading", { name: "Drug Development Workflows" })).toBeVisible()
      const cards = workflow.locator('[data-component="openbio-workflow-card"]')
      await expect(cards).toHaveCount(6)
      await expect(cards.filter({ hasText: "Clinical & Safety" })).toHaveCount(1)
      await expect(cards.filter({ hasText: "Dossier Audit & Gap Check" })).toHaveCount(1)
      const recentPanel = page.locator('[data-component="openbio-recent-sessions"]')
      await expect(recentPanel.getByText("Recent Sessions", { exact: true })).toBeVisible()
      const workflowBox = await workflow.boundingBox()
      const recentBox = await recentPanel.boundingBox()
      expect(workflowBox).not.toBeNull()
      expect(recentBox).not.toBeNull()
      expect(recentBox!.y).toBeGreaterThan(workflowBox!.y + workflowBox!.height - 1)
      const recentAgent = recentPanel
        .locator('[data-component="openbio-recent-session"]')
        .filter({ hasText: "Agent session" })
      await expect(recentAgent.locator('[data-component="openbio-recent-time"]')).toBeVisible()

      // A workflow card pre-fills the prompt and focuses it without submitting.
      let promptRequests = 0
      const countPromptRequest = (request: import("@playwright/test").Request) => {
        const url = new URL(request.url())
        if (request.method() === "POST" && /\/prompt_async$/.test(url.pathname)) promptRequests++
      }
      page.on("request", countPromptRequest)
      const createdBeforeWorkflow = created.length
      await cards.filter({ hasText: "Dossier Audit & Gap Check" }).click()
      await expect(draftEditor).toBeFocused()
      await expect(draftEditor).toContainText("Help me audit this dossier for gaps")
      expect(promptRequests).toBe(0)
      expect(created.length).toBe(createdBeforeWorkflow)
      page.off("request", countPromptRequest)
      await draftEditor.fill("")
      await expect.poll(async () => (await draftEditor.innerText()).trim()).toBe("")

      // Switching mode on the draft stays on the fresh session instead of reopening the old pair.
      const draftChat = draftRoot.locator('button[data-openbio-mode="chat"]')
      await draftChat.click()
      await expect(draftChat).toHaveAttribute("aria-pressed", "true")
      await expect(draftRoot.locator('[data-action="openbio-new-chat"]')).toHaveCount(0)
      await expect(draftRoot).toBeVisible()
      await expect(page.getByText(/CHAT_HISTORY_MARKER/)).toHaveCount(0)
      await expect(page.getByText(/AGENT_HISTORY_MARKER/)).toHaveCount(0)
      await expect(page.getByText(/PLAN_HISTORY_MARKER/)).toHaveCount(0)
      await expect.poll(async () => (await draftEditor.innerText()).trim()).toBe("")

      // Plan mode is also draft-local and shows its own read-only placeholder and border.
      const draftPlan = draftRoot.locator('button[data-openbio-mode="plan"]')
      await draftPlan.click()
      await expect(draftPlan).toHaveAttribute("aria-pressed", "true")
      await expect(draftRoot.locator('[data-action="openbio-new-plan"]')).toHaveCount(0)
      await expect(draftRoot).toBeVisible()
      await expect(
        composer.getByText("Plan strategy or review drafts (read-only, no files edited)", { exact: true }),
      ).toBeVisible()
      await expect(input).toHaveCSS("border-top-color", "rgb(27, 52, 64)")
      await expect(page.getByText(/PLAN_HISTORY_MARKER/)).toHaveCount(0)
      await expect(page.getByText(/CHAT_HISTORY_MARKER/)).toHaveCount(0)
      await expect.poll(async () => (await draftEditor.innerText()).trim()).toBe("")

      // Sending a message in Agent mode on the draft creates a brand new agent session.
      const draftAgent = draftRoot.locator('button[data-openbio-mode="agent"]')
      await draftAgent.click()
      await expect(draftAgent).toHaveAttribute("aria-pressed", "true")
      await expect(page.getByText(/CHAT_HISTORY_MARKER/)).toHaveCount(0)
      await expect(page.getByText(/AGENT_HISTORY_MARKER/)).toHaveCount(0)

      const draftCreate = page.waitForRequest(
        (candidate) => candidate.method() === "POST" && new URL(candidate.url()).pathname === "/session",
      )
      await draftEditor.fill("NEW_SESSION_MARKER")
      await expect(composer.locator('[data-action="prompt-submit"]')).toBeEnabled()
      await composer.locator('[data-action="prompt-submit"]').click()
      await draftCreate
      const newAgentSessionID = `${newAgentSessionPrefix}_1`
      await expect(page).toHaveURL(new RegExp(newAgentSessionID))
      await expect(page.getByText(/NEW_SESSION_MARKER/)).toBeVisible()

      // The new session owns a fresh pair: it does not inherit the chat session of the
      // previous pair.
      await expect
        .poll(() => page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? "{}"), `openbio.pair.${projectID}`))
        .toEqual({ agent: newAgentSessionID })

      // Switching to Chat inside the new session creates its own empty chat session
      // instead of opening the chat history of the previous pair.
      const newChatCreate = page.waitForRequest(
        (candidate) => candidate.method() === "POST" && new URL(candidate.url()).pathname === "/session",
      )
      await chat.click()
      await newChatCreate
      const newChatSessionID = `${chatSessionPrefix}_4`
      await expect(page).toHaveURL(new RegExp(newChatSessionID))
      // The new session keeps its own tab, next to the tab of the previous pair.
      await expect(tabs).toHaveCount(2)
      await expect(chat).toHaveAttribute("aria-pressed", "true")
      await expect(page.getByText(/CHAT_HISTORY_MARKER/)).toHaveCount(0)
      await expect(page.getByText(/AGENT_HISTORY_MARKER/)).toHaveCount(0)
      await expect(page.getByText(/NEW_SESSION_MARKER/)).toHaveCount(0)
      await expect
        .poll(() => page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? "{}"), `openbio.pair.${projectID}`))
        .toEqual({ agent: newAgentSessionID, chat: newChatSessionID })

      // Plan switching in the new session creates its own plan partner and never reuses the older plan.
      const newPlanCreate = page.waitForRequest(
        (candidate) => candidate.method() === "POST" && new URL(candidate.url()).pathname === "/session",
      )
      await plan.click()
      await newPlanCreate
      const newPlanSessionID = `${planSessionPrefix}_2`
      await expect(page).toHaveURL(new RegExp(newPlanSessionID))
      await expect(tabs).toHaveCount(2)
      await expect(plan).toHaveAttribute("aria-pressed", "true")
      await expect(
        composer.getByText("Plan strategy or review drafts (read-only, no files edited)", { exact: true }),
      ).toBeVisible()
      await expect(input).toHaveCSS("border-top-color", "rgb(27, 52, 64)")
      await expect(page.getByText(/PLAN_HISTORY_MARKER/)).toHaveCount(0)
      await expect(page.getByText(/CHAT_HISTORY_MARKER/)).toHaveCount(0)
      await expect(page.getByText(/AGENT_HISTORY_MARKER/)).toHaveCount(0)
      await expect(page.getByText(/NEW_SESSION_MARKER/)).toHaveCount(0)
      await expect
        .poll(() => page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? "{}"), `openbio.pair.${projectID}`))
        .toEqual({ agent: newAgentSessionID, plan: newPlanSessionID, chat: newChatSessionID })
      expect(created.find((item) => item.sessionID === newPlanSessionID)?.body).toMatchObject({ agent: "plan" })

      const newPlanRequest = await sendPrompt(page, "NEW_PLAN_MARKER draft the plan", newPlanSessionID)
      expect(newPlanRequest.postDataJSON()).toMatchObject({ agent: "plan" })
      await expect(page.getByText(/NEW_PLAN_MARKER/)).toBeVisible()
      await expect(page.locator('[data-slot="openbio-plan-tag"]')).toHaveText("plan · read-only")

      // New plan replaces only the Plan half of the new session's pair.
      const resetPlanCreate = page.waitForRequest(
        (candidate) => candidate.method() === "POST" && new URL(candidate.url()).pathname === "/session",
      )
      await composer.locator('[data-action="openbio-new-plan"]').click()
      await resetPlanCreate
      const resetPlanSessionID = `${planSessionPrefix}_3`
      await expect(page).toHaveURL(new RegExp(resetPlanSessionID))
      await expect(tabs).toHaveCount(2)
      await expect(plan).toHaveAttribute("aria-pressed", "true")
      await expect(page.getByText(/NEW_PLAN_MARKER/)).toHaveCount(0)
      await expect(page.getByText(/PLAN_HISTORY_MARKER/)).toHaveCount(0)
      await expect
        .poll(() => page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? "{}"), `openbio.pair.${projectID}`))
        .toEqual({ agent: newAgentSessionID, plan: resetPlanSessionID, chat: newChatSessionID })

      // The older session keeps its own pair.
      const links = await page.evaluate(
        (key) => JSON.parse(localStorage.getItem(key) ?? "{}"),
        `openbio.pairlinks.${projectID}`,
      )
      expect(links[agentSessionID]).toEqual({
        agent: agentSessionID,
        plan: oldPlanSessionID,
        chat: `${chatSessionPrefix}_3`,
      })
      expect(links[oldPlanSessionID]).toEqual({
        agent: agentSessionID,
        plan: oldPlanSessionID,
        chat: `${chatSessionPrefix}_3`,
      })
      expect(links[newAgentSessionID]).toEqual({
        agent: newAgentSessionID,
        plan: resetPlanSessionID,
        chat: newChatSessionID,
      })
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
