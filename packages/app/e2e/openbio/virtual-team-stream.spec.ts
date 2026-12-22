import { expect, test, type Page, type Route } from "@playwright/test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { mockOpenCodeServer } from "../utils/mock-server"
import { expectAppVisible } from "../utils/waits"

const projectID = "proj_openbio_vt_stream"
const directorSessionID = "ses_vt_stream_director"
const newAgentSessionID = "ses_vt_stream_agent_1"
const chatSessionID = "ses_vt_stream_chat_1"
const model = { providerID: "mock", modelID: "mock-model" }

const AGENTS = [
  { name: "build", mode: "primary", native: true, model },
  { name: "plan", mode: "primary", native: false, model },
  { name: "chat", mode: "primary", native: false, model },
  { name: "director", description: "Elena · Project Director", mode: "all", native: false, model },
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

const rawConsultMessage = `[Virtual Team Consult]
Requested specialist: Bob (bob-biostats) · Biostatistician.
You are Bob (bob-biostats) · Biostatistician. Answer the user directly in your own voice; do not delegate or rewrap the reply. Start directly with the substantive answer and finish with prioritized recommendations ready for Send to Agent →.
[/Virtual Team Consult]

Review the Phase 2 SAP endpoints for regulatory adequacy.`

const userMessage = {
  info: {
    id: "msg_vt_stream_user",
    sessionID: directorSessionID,
    role: "user",
    time: { created: Date.now() - 8_000 },
    agent: "director",
    model,
  },
  parts: [
    {
      id: "prt_vt_stream_user_text",
      sessionID: directorSessionID,
      messageID: "msg_vt_stream_user",
      type: "text",
      text: rawConsultMessage,
    },
  ],
}

const assistantMessage = {
  info: {
    id: "msg_vt_stream_assistant",
    sessionID: directorSessionID,
    parentID: "msg_vt_stream_user",
    role: "assistant",
    time: { created: Date.now() - 7_000, completed: Date.now() - 2_000 },
    agent: "director",
    model,
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  },
  parts: [
    {
      id: "prt_vt_stream_task",
      sessionID: directorSessionID,
      messageID: "msg_vt_stream_assistant",
      type: "tool",
      tool: "task",
      callID: "call_vt_stream_task",
      state: {
        status: "completed",
        input: {
          description: "Review Phase 2 SAP endpoints",
          subagent_type: "bob-biostats",
          prompt: "Review the SAP endpoints for regulatory adequacy.",
        },
        output:
          '<task id="ses_vt_stream_bob"><task_result>Bob notes that the primary endpoint and estimand should be explicitly aligned with the Phase 3 confirmatory strategy.</task_result></task>',
        title: "Review Phase 2 SAP endpoints",
        metadata: { sessionId: "ses_vt_stream_bob" },
        time: { start: Date.now() - 6_000, end: Date.now() - 3_000 },
      },
    },
    {
      id: "prt_vt_stream_assistant_text",
      sessionID: directorSessionID,
      messageID: "msg_vt_stream_assistant",
      type: "text",
      text: "Elena summary: Bob confirmed the endpoints need tighter alignment before endorsement.\n[[READY_FOR_AGENT]]",
    },
  ],
}

test.describe("OpenBio Virtual Team stream attribution and Plan routing", () => {
  test("keeps director in Plan, cleans user bubbles, renders Elena and Bob cards, hands off to Agent, and isolates Chat", async ({
    page,
  }) => {
    test.setTimeout(240_000)
    const directory = mkdtempSync(join(tmpdir(), "openbio-vt1-3-e2e-"))
    const sessions: Array<{ id: string } & Record<string, unknown>> = [
      {
        id: directorSessionID,
        projectID,
        directory,
        title: "FDA pre-IND strategy",
        agent: "director",
        time: { created: Date.now() - 10_000, updated: Date.now() - 1_000 },
      },
    ]
    const messages = new Map<string, unknown[]>([[directorSessionID, [userMessage, assistantMessage]]])
    const created: Array<{ sessionID: string; body: Record<string, unknown> }> = []
    const prompts: PromptRequest[] = []

    try {
      await mockOpenCodeServer(page, {
        directory,
        project: {
          id: projectID,
          name: "OpenBio Virtual Team Stream E2E",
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

      await page.route("**/*", async (route) => {
        const url = new URL(route.request().url())
        const path = url.pathname

        if (path === "/agent" && route.request().method() === "GET") return json(route, AGENTS)

        if (path === "/session" && route.request().method() === "POST") {
          const body = (route.request().postDataJSON() ?? {}) as Record<string, unknown>
          const agent = typeof body.agent === "string" ? body.agent : "build"
          const id =
            agent === "chat"
              ? chatSessionID
              : agent === "build" || agent === "director"
                ? newAgentSessionID
                : `ses_vt_stream_${agent}`
          const session = {
            id,
            projectID,
            directory,
            title: `${agent === "chat" ? "Chat" : "Agent"} ${id}`,
            agent,
            time: { created: Date.now(), updated: Date.now() },
          }
          created.push({ sessionID: id, body })
          if (!sessions.some((item) => item.id === id)) sessions.push(session)
          return json(route, session)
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
        ({ directory, projectID }) => {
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
          localStorage.setItem(
            `openbio.consult.${projectID}`,
            JSON.stringify({ kind: "specialists", ids: ["bob-biostats"] }),
          )
        },
        { directory, projectID },
      )

      await page.goto(`/${base64Encode(directory)}/session/${directorSessionID}`)

      const composer = page.locator('[data-component="openbio-composer"]')
      const modeToggle = page.locator('[data-component="openbio-mode-toggle"]')
      const planMode = modeToggle.locator('[data-openbio-mode="plan"]')
      const agentMode = modeToggle.locator('[data-openbio-mode="agent"]')
      const userBubble = page.locator('[data-component="user-message"]')
      const recipientBadge = page.locator('[data-component="openbio-user-consult-badge"]')
      const assistantHeader = page.locator('[data-component="openbio-assistant-header"]')
      const specialistCard = page.locator(
        '[data-component="openbio-specialist-card"][data-openbio-specialist="bob-biostats"]',
      )

      await expectAppVisible(composer)
      await expect(planMode).toHaveAttribute("aria-pressed", "true")
      await expect(agentMode).toHaveAttribute("aria-pressed", "false")
      await expect(modeToggle.locator('[data-openbio-mode="plan"]')).toHaveCSS(
        "background-color",
        "rgb(27, 52, 64)",
      )

      // A director session is linked as the Plan half, never overwriting the Agent pair.
      await expect
        .poll(() =>
          page.evaluate(
            (key) => JSON.parse(localStorage.getItem(key) ?? "{}"),
            `openbio.pairlinks.${projectID}`,
          ),
        )
        .toMatchObject({
          [directorSessionID]: { plan: directorSessionID },
        })
      const pairlinks = await page.evaluate(
        (key) => JSON.parse(localStorage.getItem(key) ?? "{}"),
        `openbio.pairlinks.${projectID}`,
      )
      expect(pairlinks[directorSessionID].agent).not.toBe(directorSessionID)

      // User bubble hides the raw consult preamble and shows a clean recipient badge.
      await expect(userBubble).toContainText("Review the Phase 2 SAP endpoints for regulatory adequacy.")
      await expect(userBubble).not.toContainText("[Virtual Team Consult]")
      await expect(userBubble).not.toContainText("Requested specialist")
      await expect(page.getByText(/\[Virtual Team Consult\]/)).toHaveCount(0)
      await expect(recipientBadge).toBeVisible()
      await expect(recipientBadge).toContainText("To Bob · Biostatistician")
      await expect(recipientBadge).not.toContainText("via Elena")
      await expect(recipientBadge.locator("[data-openbio-avatar='bob-biostats'][data-avatar-mode='photo'] img")).toBeVisible()

      // Elena's assistant message has an attributed editorial header and Send to Agent handoff.
      await expect(assistantHeader).toBeVisible()
      await expect(assistantHeader).toContainText("Elena")
      await expect(assistantHeader).toContainText("Project Director")
      await expect(assistantHeader).toContainText("AI Agent · read-only")
      await expect(assistantHeader.locator("[data-openbio-avatar='director'][data-avatar-mode='photo'] img")).toBeVisible()
      await expect(assistantHeader).toHaveCSS("border-inline-start-color", "rgb(201, 167, 90)")

      // Delegated Bob task renders as a specialist stream card instead of a raw task row.
      await expect(specialistCard).toBeVisible()
      await expect(specialistCard).toContainText("Bob")
      await expect(specialistCard).toContainText("Biostatistician")
      await expect(specialistCard).toContainText("AI Agent · read-only")
      await expect(specialistCard).toContainText("Review complete")
      await expect(specialistCard).toContainText("primary endpoint and estimand")
      await expect(specialistCard.locator("[data-openbio-avatar='bob-biostats'][data-avatar-mode='photo'] img")).toBeVisible()

      await expect(page.locator("body")).not.toContainText("[[READY_FOR_AGENT")
      const sendToAgent = page.locator('[data-action="openbio-send-to-agent"]')
      await expect(sendToAgent).toBeVisible()
      await expect(sendToAgent).toHaveText("Send to Agent →")
      await expect(page.locator('[data-action="openbio-review-in-plan"]')).toHaveCount(0)

      // Sending a follow-up to direct specialist Bob keeps the toggle on Plan, never Agent.
      const editor = composer.locator('[data-component="prompt-input"][contenteditable="true"]')
      await editor.fill("Follow up on the SAP review")
      const followupRequest = page.waitForRequest((candidate) => {
        const url = new URL(candidate.url())
        return candidate.method() === "POST" && url.pathname === `/session/${directorSessionID}/prompt_async`
      })
      await composer.locator('[data-action="prompt-submit"]').click()
      const followupBody = (await followupRequest).postDataJSON() as PromptRequest["body"]
      expect(followupBody.agent).toBe("bob-biostats")
      expect(promptText(followupBody)).toContain("You are Bob")
      expect(promptText(followupBody)).not.toContain("You are Elena")
      await expect(planMode).toHaveAttribute("aria-pressed", "true")
      await expect(agentMode).toHaveAttribute("aria-pressed", "false")
      await expect(sendToAgent).toBeVisible()

      // Send to Agent transitions to Agent with the Elena reply prefilled, without auto-sending.
      const agentCreate = page.waitForRequest(
        (candidate) => candidate.method() === "POST" && new URL(candidate.url()).pathname === "/session",
      )
      await sendToAgent.click()
      await agentCreate
      await expect(page).toHaveURL(new RegExp(newAgentSessionID))
      await expect(agentMode).toHaveAttribute("aria-pressed", "true")
      const agentEditor = page.locator(
        '[data-component="openbio-composer"] [data-component="prompt-input"][contenteditable="true"]',
      )
      await expect(agentEditor).toContainText("Execute the following plan from Plan mode:")
      await expect(agentEditor).toContainText("Elena summary: Bob confirmed")
      await expect(agentEditor).not.toContainText("READY_FOR_AGENT")
      await expect(agentEditor).toBeFocused()
      expect(created.some((item) => item.sessionID === newAgentSessionID && item.body.agent === "build")).toBe(true)
      expect(prompts.some((item) => item.sessionID === newAgentSessionID)).toBe(false)

      // Chat stays completely isolated even though a consult state remains stored.
      const chatCreate = page.waitForRequest(
        (candidate) => candidate.method() === "POST" && new URL(candidate.url()).pathname === "/session",
      )
      await modeToggle.locator('[data-openbio-mode="chat"]').click()
      await chatCreate
      await expect(page).toHaveURL(new RegExp(chatSessionID))
      await expect(modeToggle.locator('[data-openbio-mode="chat"]')).toHaveAttribute("aria-pressed", "true")
      await expect(page.locator('[data-openbio-consult-chip]')).toHaveCount(0)
      const chatEditor = page.locator(
        '[data-component="openbio-composer"] [data-component="prompt-input"][contenteditable="true"]',
      )
      await chatEditor.fill("Isolated chat message")
      const chatRequest = page.waitForRequest((candidate) => {
        const url = new URL(candidate.url())
        return candidate.method() === "POST" && url.pathname === `/session/${chatSessionID}/prompt_async`
      })
      await page.locator('[data-component="openbio-composer"] [data-action="prompt-submit"]').click()
      const chatBody = (await chatRequest).postDataJSON() as PromptRequest["body"]
      expect(chatBody.agent).toBe("chat")
      expect(promptText(chatBody)).toContain("Isolated chat message")
      expect(promptText(chatBody)).not.toContain("[Virtual Team Consult]")
      expect(promptText(chatBody)).not.toContain("bob-biostats")
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
