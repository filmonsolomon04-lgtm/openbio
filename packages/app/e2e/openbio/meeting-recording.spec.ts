import { expect, test, type Page, type Route } from "@playwright/test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { mockOpenCodeServer } from "../utils/mock-server"
import { expectAppVisible } from "../utils/waits"

const projectID = "proj_openbio_vt_meeting"
const planSessionID = "ses_vt_meeting_plan_1"
const agentSessionID = "ses_vt_meeting_agent_1"
const model = { providerID: "mock", modelID: "mock-model" }

const AGENTS = [
  { name: "build", mode: "primary", native: true, model },
  { name: "plan", mode: "primary", native: false, model },
  { name: "chat", mode: "primary", native: false, model },
  { name: "director", mode: "all", native: false, model },
  { name: "sophie-reg", mode: "subagent", native: false, model },
  { name: "jenny-md", mode: "subagent", native: false, model },
  { name: "bob-biostats", mode: "subagent", native: false, model },
  { name: "marcus-cmc", mode: "subagent", native: false, model },
  { name: "hannah-clinpharm", mode: "subagent", native: false, model },
  { name: "anders-nonclinical", mode: "subagent", native: false, model },
  { name: "claire-writer", mode: "subagent", native: false, model },
  { name: "nadia-qa", mode: "subagent", native: false, model },
  { name: "victor-redteam", mode: "subagent", native: false, model },
  { name: "ectd-publisher", mode: "subagent", native: false, model },
]

const VOICE_STATUS = {
  ok: true,
  available: true,
  stt_ready: true,
  tts_ready: true,
  max_upload_bytes: 150 * 1024 * 1024,
  max_speak_chars: 4000,
  voices: AGENTS.filter((agent) => agent.name === "director" || agent.mode === "subagent").map((agent) => ({
    id: agent.name,
    voice: `voice-${agent.name}`,
    lang: "en-us",
    label: agent.name,
  })),
}

const TRANSCRIBED_TEXT =
  "Elena: confirm the PIND 172578 regulatory strategy and the pre-IND meeting plan. Bob: verify the Phase 3 clinical trial sample size assumptions."
const EDITED_TRANSCRIPT =
  "Edited transcript: confirm the PIND 172578 regulatory strategy and the pre-IND meeting plan. Bob must verify the Phase 3 clinical sample size assumptions."

const ASSISTANT_MINUTES = `## 1. Executive Summary
- The team aligned on the PIND 172578 regulatory strategy and the pre-IND meeting plan.
- Bob will confirm the Phase 3 clinical sample size assumptions.

## 2. Key Decisions & Open Questions
- Decision: Continue with the 505(b)(2) bridging package.
- Open question: Confirm the final pre-IND meeting date.

## 3. Specialist Action Items
- **[sophie-reg | High]** Confirm PIND 172578 strategy — Draft the pre-IND regulatory briefing package for Elena.
- **[bob-biostats | High]** Verify clinical trial sample size — Run sensitivity analysis for the Phase 3 primary endpoint.`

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

function userPromptText(body: { parts?: Array<{ type?: string; text?: string }> }) {
  return (body.parts ?? [])
    .flatMap((part) => (part.type === "text" && typeof part.text === "string" ? [part.text] : []))
    .join("\n")
}

function makeMessages(sessionID: string, prompt: string, now: number) {
  const userID = `msg_vt_meeting_user_${now}`
  const assistantID = `msg_vt_meeting_assistant_${now}`
  const user = {
    info: {
      id: userID,
      sessionID,
      role: "user",
      time: { created: now - 1000 },
      agent: "director",
      model,
    },
    parts: [
      {
        id: `prt_vt_meeting_user_${now}`,
        sessionID,
        messageID: userID,
        type: "text",
        text: prompt,
      },
    ],
  }
  const assistant = {
    info: {
      id: assistantID,
      sessionID,
      parentID: userID,
      role: "assistant",
      time: { created: now - 500, completed: now - 100 },
      agent: "director",
      model,
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts: [
      {
        id: `prt_vt_meeting_assistant_${now}`,
        sessionID,
        messageID: assistantID,
        type: "text",
        text: ASSISTANT_MINUTES,
      },
    ],
  }
  return [user, assistant]
}

test.describe("OpenBio Stage 2 upload meeting recording workflow", () => {
  test("transcribes locally, sends minutes to Elena in Plan mode, renders action items, Brief Sophie, and Agent handoff with zero external requests", async ({
    page,
  }) => {
    test.setTimeout(240_000)
    const directory = mkdtempSync(join(tmpdir(), "openbio-vt2-4-e2e-"))
    const sessions: Array<{ id: string } & Record<string, unknown>> = []
    const messagesBySession = new Map<string, unknown[]>()
    const createdSessions: Array<{ id: string; body: Record<string, unknown> }> = []
    const prompts: Array<{ sessionID: string; text: string; agent?: string }> = []
    const transcribeRequests: Array<{ header?: string; contentType: string }> = []
    const externalRequests: string[] = []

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
          name: "OpenBio Meeting E2E",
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
        pageMessages: (sessionID) => ({ items: messagesBySession.get(sessionID) ?? [] }),
        fileList: () => [],
      })

      await page.route("**/*", async (route) => {
        const request = route.request()
        const url = new URL(request.url())
        const path = url.pathname

        if (path === "/agent" && request.method() === "GET") return json(route, AGENTS)

        if (path === "/session" && request.method() === "POST") {
          const body = (request.postDataJSON() ?? {}) as Record<string, unknown>
          const agent = typeof body.agent === "string" ? body.agent : "build"
          const id = agent === "build" ? agentSessionID : planSessionID
          const session = {
            id,
            projectID,
            directory,
            title: agent === "build" ? "Agent Meeting Action" : "Weekly PIND Review",
            agent,
            model,
            time: { created: Date.now() - 10_000, updated: Date.now() - 1_000 },
          }
          createdSessions.push({ id, body })
          if (!sessions.some((item) => item.id === id)) sessions.push(session)
          return json(route, session)
        }

        const promptMatch = path.match(/^\/session\/([^/]+)\/prompt_async$/)
        if (promptMatch && request.method() === "POST") {
          const sessionID = promptMatch[1]!
          const body = (request.postDataJSON() ?? {}) as {
            agent?: string
            parts?: Array<{ type?: string; text?: string }>
          }
          const text = userPromptText(body)
          prompts.push({ sessionID, text, agent: body.agent })
          messagesBySession.set(sessionID, makeMessages(sessionID, text, Date.now()))
          return noContent(route)
        }

        return route.fallback()
      })

      await page.route("**/api/openbio/voice/**", async (route) => {
        const request = route.request()
        const url = new URL(request.url())

        if (url.pathname === "/api/openbio/voice/status" && request.method() === "GET") {
          return json(route, VOICE_STATUS)
        }
        if (url.pathname === "/api/openbio/voice/transcribe" && request.method() === "POST") {
          transcribeRequests.push({
            header: request.headers()["x-openbio-voice"],
            contentType: request.headers()["content-type"] ?? "",
          })
          return json(route, {
            ok: true,
            text: TRANSCRIBED_TEXT,
            language: "en",
            duration_sec: 14,
            elapsed_sec: 1.4,
            rtf: 0.1,
            segments: [
              { start: 0, end: 7, text: "Elena: confirm the PIND 172578 regulatory strategy and the pre-IND meeting plan." },
              { start: 7, end: 14, text: "Bob: verify the Phase 3 clinical trial sample size assumptions." },
            ],
          })
        }
        return route.fulfill({ status: 404, contentType: "application/json", body: '{"ok":false}' })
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

      await page.goto("/")

      const composer = page.locator('[data-component="openbio-composer"]')
      const modeToggle = page.locator('[data-component="openbio-mode-toggle"]')
      const planMode = modeToggle.locator('[data-openbio-mode="plan"]')
      const agentMode = modeToggle.locator('[data-openbio-mode="agent"]')
      const teamToggle = page.locator("[data-openbio-team-toggle]")
      const drawer = page.locator("[data-openbio-team-drawer]")
      const editor = composer.locator('[data-component="prompt-input"][contenteditable="true"]')

      await expectAppVisible(composer)
      await expect(page.locator('[data-testid="openbio-upload-meeting-btn"]')).toBeVisible()

      await teamToggle.click()
      await expect(drawer).toBeVisible()
      await expect(drawer.locator('[data-testid="openbio-drawer-upload-meeting-btn"]')).toBeVisible()
      await page.keyboard.press("Escape")
      await expect(drawer).toBeHidden()

      await page.locator('[data-testid="openbio-upload-meeting-btn"]').click()
      const modal = page.locator('[data-testid="openbio-meeting-modal"]')
      await expect(modal).toBeVisible()
      await expect(modal.locator('[data-testid="openbio-meeting-privacy-notice"]')).toHaveText(
        "100% local & offline — audio never leaves your laptop",
      )

      const fileInput = modal.locator('[data-testid="openbio-meeting-file-input"]')
      await fileInput.setInputFiles({
        name: "weekly-pind-review.m4a",
        mimeType: "audio/mp4",
        buffer: Buffer.from("mock-local-m4a-audio"),
      })
      await expect(modal.locator('[data-testid="openbio-meeting-file-meta"]')).toContainText(
        "weekly-pind-review.m4a",
      )
      const titleInput = modal.locator('[data-testid="openbio-meeting-title"]')
      await expect(titleInput).toHaveValue("weekly-pind-review")
      await titleInput.fill("Weekly PIND Review")

      await modal.locator('[data-testid="openbio-meeting-transcribe-btn"]').click()
      await expect.poll(() => transcribeRequests.length).toBe(1)
      expect(transcribeRequests[0]?.header).toBe("1")
      expect(transcribeRequests[0]?.contentType).toContain("multipart/form-data")

      const transcript = modal.locator('[data-testid="openbio-meeting-transcript"]')
      await expect(transcript).toHaveValue(TRANSCRIBED_TEXT)
      await expect(modal.locator('[data-testid="openbio-meeting-include-timestamps"]')).toBeVisible()

      await modal.locator('[data-testid="openbio-meeting-include-timestamps"]').check()
      await expect(transcript).toHaveValue(/\[00:00\] Elena: confirm the PIND 172578/)
      await modal.locator('[data-testid="openbio-meeting-include-timestamps"]').uncheck()
      await expect(transcript).toHaveValue(TRANSCRIBED_TEXT)
      await transcript.fill(EDITED_TRANSCRIPT)

      await modal.locator('[data-testid="openbio-meeting-send-btn"]').click()
      await expect.poll(() => prompts.length).toBe(1)
      await expect(modal).toBeHidden()
      await expect.poll(() => new URL(page.url()).pathname).toContain(`/session/${planSessionID}`)
      await expect(planMode).toHaveAttribute("aria-pressed", "true")
      expect(createdSessions[0]?.body.agent).toBe("director")
      expect(prompts[0]?.agent).toBe("director")
      expect(prompts[0]?.sessionID).toBe(planSessionID)
      expect(prompts[0]?.text).toContain("[OpenBio Meeting Recording]")
      expect(prompts[0]?.text).toContain("Title: Weekly PIND Review")
      expect(prompts[0]?.text).toContain(EDITED_TRANSCRIPT)

      // Load the mocked assistant minutes for the newly created Plan session.
      await page.reload()
      await expectAppVisible(composer)
      await expect(planMode).toHaveAttribute("aria-pressed", "true")

      const meetingPill = page.locator('[data-testid="openbio-meeting-recording-pill"]')
      await expect(meetingPill).toBeVisible()
      await expect(meetingPill).toContainText("Meeting Recording · Weekly PIND Review")
      const userBubble = page.locator('[data-component="user-message"]')
      await expect(userBubble).not.toContainText("[OpenBio Meeting Recording]")
      await expect(userBubble).not.toContainText("You are Elena (director), Project Director")
      const preview = page.locator('[data-testid="openbio-meeting-recording-preview"]')
      await expect(preview).toBeVisible()
      await preview.locator("summary").click()
      await expect(preview).toContainText("Edited transcript: confirm the PIND 172578 regulatory strategy")

      const actionItems = page.locator('[data-testid="openbio-meeting-action-items"]')
      await expect(actionItems).toBeVisible()
      await expect(actionItems.locator('[data-testid="openbio-action-item"]')).toHaveCount(2)
      const sophieItem = actionItems.locator('[data-testid="openbio-action-item"][data-agent-id="sophie-reg"]')
      const bobItem = actionItems.locator('[data-testid="openbio-action-item"][data-agent-id="bob-biostats"]')
      await expect(sophieItem).toContainText("Sophie")
      await expect(sophieItem).toContainText("Regulatory Affairs")
      await expect(sophieItem).toContainText("High")
      await expect(sophieItem.locator('[data-openbio-avatar="sophie-reg"] svg')).toBeVisible()
      await expect(bobItem).toContainText("Bob")
      await expect(bobItem).toContainText("Biostatistician")
      await expect(bobItem.locator('[data-openbio-avatar="bob-biostats"] svg')).toBeVisible()

      await actionItems.locator('[data-testid="openbio-action-brief-btn"][data-agent-id="sophie-reg"]').click()
      await expect(planMode).toHaveAttribute("aria-pressed", "true")
      const consultChip = page.locator("[data-openbio-consult-chip]")
      await expect(consultChip).toBeVisible()
      await expect(consultChip).toContainText("Consulting: Sophie")
      await expect(editor).toContainText("Draft the pre-IND regulatory briefing package for Elena.")
      await expect(editor).toBeFocused()

      await page.locator('[data-testid="openbio-action-agent-btn"][data-agent-id="bob-biostats"]').click()
      await expect.poll(() => new URL(page.url()).pathname).toContain(`/session/${agentSessionID}`)
      await expect(agentMode).toHaveAttribute("aria-pressed", "true")
      await expect(editor).toContainText("Execute the following plan from Plan mode:")
      await expect(editor).toContainText("Verify clinical trial sample size")
      expect(prompts).toHaveLength(1)

      expect(externalRequests).toEqual([])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
