import { expect, test, type Page, type Route } from "@playwright/test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { mockOpenCodeServer } from "../utils/mock-server"
import { expectAppVisible } from "../utils/waits"

const projectID = "proj_openbio_vt_huddle"
const planSessionID = "ses_vt_huddle_plan_1"
const agentSessionID = "ses_vt_huddle_agent_1"
const model = { providerID: "mock", modelID: "mock-model" }

const VT_IDS = [
  "director",
  "sophie-reg",
  "jenny-md",
  "bob-biostats",
  "marcus-cmc",
  "hannah-clinpharm",
  "anders-nonclinical",
  "claire-writer",
  "nadia-qa",
  "victor-redteam",
  "ectd-publisher",
]

const AGENTS = [
  { name: "build", mode: "primary", native: true, model },
  { name: "plan", mode: "primary", native: false, model },
  { name: "chat", mode: "primary", native: false, model },
  ...VT_IDS.map((name) => ({
    name,
    mode: name === "ectd-publisher" ? "subagent" : "all",
    native: false,
    model,
  })),
]

const VOICE_STATUS = {
  ok: true,
  available: true,
  stt_ready: true,
  tts_ready: true,
  tts_engine: "piper",
  max_upload_bytes: 150 * 1024 * 1024,
  max_speak_chars: 4000,
  voices: [...VT_IDS, "chat"].map((id) => ({ id, voice: `voice-${id}`, lang: "en-us", label: id })),
}

const REPLIES: Record<string, string> = {
  "sophie-reg":
    "We should confirm the PIND 172578 regulatory path first because the 505(b)(2) bridging package is the critical path. Keeping the briefing concise will help the agency review the decision cleanly. I would lock the regulatory story before adding more data.\n- **[sophie-reg | High]** Confirm PIND strategy — Draft the pre-IND regulatory briefing package.",
  "jenny-md":
    "The clinical evidence needs to support the proposed indication without ambiguity. We should tighten eligibility criteria and resolve the open safety question before the meeting. The first-in-human exposure margin should stay visible to the team.\n- **[jenny-md | Medium]** Tighten eligibility criteria — Review Phase 1/2 inclusion criteria.",
  "bob-biostats":
    "The primary endpoint should have a pre-specified sensitivity analysis. Small sample sizes make assumptions especially important, so align the SAP before the agency meeting. That will let the team defend the design with confidence.\n- **[bob-biostats | High]** Verify sample size — Run sensitivity analysis for the Phase 3 primary endpoint.",
  director:
    "The team agrees that the PIND 172578 regulatory path is the gating item. Clinical and statistical work must align on the endpoint and briefing package before the meeting. The next step is to assign owners and move into execution.\n- **[sophie-reg | High]** Confirm PIND strategy — Draft the pre-IND regulatory briefing package.\n- **[nadia-qa | Medium]** Verify dossier consistency — Cross-check Module 2 summaries.",
}

type PromptBody = {
  messageID?: string
  agent?: string
  parts?: Array<{ type?: string; text?: string }>
}

function promptText(body: PromptBody) {
  return (body.parts ?? [])
    .flatMap((part) => (part.type === "text" && typeof part.text === "string" ? [part.text] : []))
    .join("\n")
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

function silentWav(seconds: number) {
  const sampleRate = 24000
  const channels = 1
  const bitsPerSample = 16
  const frames = Math.round(sampleRate * seconds)
  const dataSize = frames * channels * (bitsPerSample / 8)
  const buffer = Buffer.alloc(44 + dataSize)
  buffer.write("RIFF", 0)
  buffer.writeUInt32LE(36 + dataSize, 4)
  buffer.write("WAVE", 8)
  buffer.write("fmt ", 12)
  buffer.writeUInt32LE(16, 16)
  buffer.writeUInt16LE(1, 20)
  buffer.writeUInt16LE(channels, 22)
  buffer.writeUInt32LE(sampleRate, 24)
  buffer.writeUInt32LE(sampleRate * channels * (bitsPerSample / 8), 28)
  buffer.writeUInt16LE(channels * (bitsPerSample / 8), 32)
  buffer.writeUInt16LE(bitsPerSample, 34)
  buffer.write("data", 36)
  buffer.writeUInt32LE(dataSize, 40)
  return buffer
}

const WAV_BYTES = silentWav(1.8)

test.describe("OpenBio Stage 4 Team Huddle room", () => {
  test("runs a sequential multi-specialist huddle with animated tiles, live transcript, action items, and Agent handoff", async ({
    page,
  }) => {
    test.setTimeout(240_000)
    const directory = mkdtempSync(join(tmpdir(), "openbio-vt4-1-e2e-"))
    const sessions: Array<{ id: string } & Record<string, unknown>> = []
    const pendingEvents: Array<{ directory: string; payload: Record<string, unknown> }> = []
    const promptRequests: Array<{ sessionID: string; agent?: string; text: string }> = []
    const speakRequests: Array<{ agentId?: string; text?: string }> = []
    const createdSessions: Array<{ id: string; body: Record<string, unknown> }> = []
    const externalRequests: string[] = []
    let replyCounter = 0

    page.on("request", (request) => {
      const url = new URL(request.url())
      if (url.protocol !== "http:" && url.protocol !== "https:") return
      if (url.hostname === "127.0.0.1" || url.hostname === "localhost") return
      externalRequests.push(request.url())
    })

    const pushReply = (sessionID: string, agent: string, parentID: string, text: string) => {
      replyCounter += 1
      const messageID = `msg_vt_huddle_reply_${replyCounter}`
      const assistant = {
        info: {
          id: messageID,
          sessionID,
          parentID,
          role: "assistant",
          time: { created: Date.now() - 100, completed: Date.now() },
          agent,
          model,
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        },
        parts: [
          {
            id: `prt_${messageID}`,
            sessionID,
            messageID,
            type: "text",
            text,
          },
        ],
      }
      pendingEvents.push(
        {
          directory,
          payload: { id: `evt_msg_${messageID}`, type: "message.updated", properties: { info: assistant.info } },
        },
        {
          directory,
          payload: {
            id: `evt_part_${messageID}`,
            type: "message.part.updated",
            properties: { part: assistant.parts[0] },
          },
        },
      )
      return assistant
    }

    try {
      await mockOpenCodeServer(page, {
        directory,
        project: {
          id: projectID,
          name: "OpenBio Huddle E2E",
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
        events: () => pendingEvents.splice(0),
        eventRetry: 16,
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
          const id =
            agent === "plan"
              ? planSessionID
              : agent === "chat"
                ? "ses_vt_huddle_chat_1"
                : agentSessionID
          const session = {
            id,
            projectID,
            directory,
            title: agent === "plan" ? "Team Huddle Plan" : "Team Huddle Agent",
            agent,
            model,
            time: { created: Date.now() - 10_000, updated: Date.now() - 1_000 },
          }
          createdSessions.push({ id, body })
          if (!sessions.some((item) => item.id === id)) sessions.push(session)
          return json(route, session)
        }

        const prompt = path.match(/^\/session\/([^/]+)\/prompt_async$/)
        if (prompt && request.method() === "POST") {
          const sessionID = prompt[1]!
          const body = (request.postDataJSON() ?? {}) as PromptBody
          const agent = body.agent ?? "plan"
          const text = promptText(body)
          promptRequests.push({ sessionID, agent, text })
          const reply = REPLIES[agent] ?? `${agent} replies to the huddle.`
          const parentID = body.messageID ?? `msg_vt_huddle_user_${replyCounter + 1}`
          pushReply(sessionID, agent, parentID, reply)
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
        if (url.pathname === "/api/openbio/voice/speak" && request.method() === "POST") {
          expect(request.headers()["x-openbio-voice"]).toBe("1")
          const body = (request.postDataJSON() ?? {}) as { agentId?: string; text?: string }
          speakRequests.push(body)
          return route.fulfill({
            status: 200,
            contentType: "audio/wav",
            headers: {
              "cache-control": "no-store",
              "x-openbio-voice-agent": body.agentId ?? "director",
              "x-openbio-voice-id": `voice-${body.agentId ?? "director"}`,
              "x-openbio-voice-cache": "miss",
            },
            body: WAV_BYTES,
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
      const homeHuddleButton = page.locator('[data-testid="openbio-home-huddle-btn"]')
      const teamToggle = page.locator("[data-openbio-team-toggle]")
      const drawer = page.locator("[data-openbio-team-drawer]")
      const drawerHuddleButton = page.locator('[data-testid="openbio-drawer-huddle-btn"]')
      const huddleView = page.locator('[data-testid="openbio-huddle-view"]')

      await expectAppVisible(composer)
      await expect(homeHuddleButton).toBeVisible()

      // Both entry points exist; open from the drawer button check then use the Home banner.
      await teamToggle.click()
      await expect(drawer).toBeVisible()
      await expect(drawerHuddleButton).toBeVisible()
      await page.keyboard.press("Escape")
      await expect(drawer).toBeHidden()

      await homeHuddleButton.click()
      await expect(huddleView).toBeVisible()
      await expect(huddleView.locator('[data-testid="openbio-huddle-setup"]')).toBeVisible()
      await expect(huddleView.locator('[data-testid="openbio-huddle-roster-count"]')).toHaveText("4 selected")

      // Pick 3 specialists: Sophie, Jenny, Bob (uncheck Marcus from the default 4).
      const marcusCheckbox = huddleView.locator(
        '[data-testid="openbio-huddle-specialist-checkbox"][data-agent-id="marcus-cmc"]',
      )
      await expect(marcusCheckbox).toBeChecked()
      await marcusCheckbox.uncheck()
      await expect(huddleView.locator('[data-testid="openbio-huddle-roster-count"]')).toHaveText("3 selected")

      await huddleView
        .locator('[data-testid="openbio-huddle-topic-input"]')
        .fill("Phase 1/2 PIND Strategy Review")
      await huddleView.locator('[data-testid="openbio-huddle-start-btn"]').click()

      const tiles = huddleView.locator('[data-testid="openbio-huddle-tile"]')
      await expect(tiles).toHaveCount(3)
      const sophie = huddleView.locator('[data-testid="openbio-huddle-tile"][data-agent-id="sophie-reg"]')
      const jenny = huddleView.locator('[data-testid="openbio-huddle-tile"][data-agent-id="jenny-md"]')
      const bob = huddleView.locator('[data-testid="openbio-huddle-tile"][data-agent-id="bob-biostats"]')
      await expect(sophie).toBeVisible()
      await expect(jenny).toBeVisible()
      await expect(bob).toBeVisible()
      await expect(sophie).toHaveAttribute("data-speaking", "false")
      await expect(jenny).toHaveAttribute("data-speaking", "false")
      await expect(bob).toHaveAttribute("data-speaking", "false")
      await expect(sophie.locator('[data-openbio-avatar="sophie-reg"] svg')).toBeVisible()
      await expect(jenny.locator('[data-openbio-avatar="jenny-md"] svg')).toBeVisible()
      await expect(bob.locator('[data-openbio-avatar="bob-biostats"] svg')).toBeVisible()
      await expect(sophie).toContainText("AI Agent · read-only")
      await expect(sophie).toContainText("Idle")

      // Ask the team and verify sequential replies, tile voice transitions, and transcript/action items.
      await huddleView
        .locator('[data-testid="openbio-huddle-input"]')
        .fill("How should we position the Phase 1/2 PIND strategy?")
      await huddleView.locator('[data-testid="openbio-huddle-send-btn"]').click()

      await expect(huddleView).toBeVisible()
      await expect(sophie).toHaveAttribute("data-speaking", "true", { timeout: 20_000 })
      await expect.poll(() => speakRequests.at(-1)?.agentId).toBe("sophie-reg")
      await expect(sophie.locator('[data-testid="openbio-huddle-eq"]')).toBeVisible()
      await expect(sophie.locator('[data-testid="openbio-huddle-eq"] .openbio-huddle-eq-bar')).toHaveCount(5)

      await expect(jenny).toHaveAttribute("data-speaking", "true", { timeout: 20_000 })
      await expect.poll(() => speakRequests.at(-1)?.agentId).toBe("jenny-md")
      await expect(sophie).toHaveAttribute("data-speaking", "false")

      await expect(bob).toHaveAttribute("data-speaking", "true", { timeout: 20_000 })
      await expect.poll(() => speakRequests.at(-1)?.agentId).toBe("bob-biostats")
      await expect(jenny).toHaveAttribute("data-speaking", "false")

      await expect.poll(() => speakRequests.at(-1)?.agentId, { timeout: 20_000 }).toBe("director")
      await expect(bob).toHaveAttribute("data-speaking", "false")
      await expect(huddleView.locator('[data-testid="openbio-huddle-send-btn"]')).toBeVisible({
        timeout: 20_000,
      })

      expect(promptRequests).toHaveLength(4)
      expect(promptRequests.map((item) => item.agent)).toEqual([
        "sophie-reg",
        "jenny-md",
        "bob-biostats",
        "director",
      ])
      expect(promptRequests.every((item) => item.sessionID === planSessionID)).toBe(true)
      expect(promptRequests[0]!.text).toContain("Phase 1/2 PIND Strategy Review")
      expect(promptRequests[0]!.text).toContain("3–5 concise spoken sentences")
      expect(promptRequests[1]!.text).toContain("Sophie (sophie-reg): We should confirm the PIND 172578")
      expect(promptRequests[2]!.text).toContain("Jenny, MD (jenny-md): The clinical evidence needs")
      expect(promptRequests[3]!.text).toContain("3-sentence synthesis")
      expect(promptRequests[3]!.text).toContain("Bob (bob-biostats): The primary endpoint")
      expect(createdSessions[0]?.body.agent).toBe("plan")
      expect(createdSessions[0]?.id).toBe(planSessionID)

      const spokeOrder = speakRequests
        .map((item) => item.agentId)
        .filter((agentId, index, list) => agentId !== list[index - 1])
      expect(spokeOrder).toEqual(["sophie-reg", "jenny-md", "bob-biostats", "director"])
      const firstSpeakFor = (agentId: string) =>
        speakRequests.find((item) => item.agentId === agentId)?.text
      expect(firstSpeakFor("sophie-reg")).toContain("We should confirm the PIND 172578")
      expect(firstSpeakFor("jenny-md")).toContain("The clinical evidence needs")
      expect(firstSpeakFor("bob-biostats")).toContain("The primary endpoint should")
      expect(firstSpeakFor("director")).toContain("The team agrees")

      const transcript = huddleView.locator('[data-testid="openbio-huddle-transcript"]')
      await expect(transcript).toBeVisible()
      const transcriptEntries = transcript.locator('[data-testid="openbio-huddle-transcript-entry"]')
      await expect(transcriptEntries).toHaveCount(5)
      const userEntry = transcript.locator('[data-testid="openbio-huddle-transcript-entry"][data-role="user"]')
      await expect(userEntry).toContainText("How should we position the Phase 1/2 PIND strategy?")
      const specialistEntries = transcript.locator(
        '[data-testid="openbio-huddle-transcript-entry"][data-role="specialist"]',
      )
      await expect(specialistEntries).toHaveCount(4)
      await expect(transcript).toContainText("We should confirm the PIND 172578 regulatory path first")
      await expect(transcript).toContainText("The clinical evidence needs to support")
      await expect(transcript).toContainText("The primary endpoint should have a pre-specified")
      await expect(transcript).toContainText("The team agrees that the PIND 172578 regulatory path")
      await expect(
        transcript.locator(
          '[data-testid="openbio-huddle-transcript-entry"][data-agent-id="sophie-reg"] [data-testid="openbio-voice-listen-btn"]',
        ),
      ).toBeVisible()

      await huddleView.locator('[data-testid="openbio-huddle-tab-actions"]').click()
      await expect(huddleView.locator('[data-testid="openbio-huddle-tab-actions"]')).toContainText(
        "Action Items (4)",
      )
      const actions = huddleView.locator('[data-testid="openbio-huddle-actions"]')
      await expect(actions).toBeVisible()
      const actionItems = actions.locator('[data-testid="openbio-huddle-action-item"]')
      await expect(actionItems).toHaveCount(4)
      await expect(
        actions.locator('[data-testid="openbio-huddle-action-item"][data-agent-id="sophie-reg"]'),
      ).toHaveCount(1)
      const bobAction = actions.locator('[data-testid="openbio-huddle-action-item"][data-agent-id="bob-biostats"]')
      await expect(bobAction).toContainText("Verify sample size")
      await expect(bobAction).toContainText("High")
      await expect(
        actions.locator('[data-testid="openbio-huddle-action-item"][data-agent-id="nadia-qa"]'),
      ).toContainText("Verify dossier consistency")

      await bobAction.locator('[data-testid="openbio-huddle-send-agent-btn"]').click()
      await expect(huddleView).toBeHidden()
      await expect.poll(() => new URL(page.url()).pathname).toContain(`/session/${agentSessionID}`)
      const modeToggle = page.locator('[data-component="openbio-mode-toggle"]')
      await expect(modeToggle.locator('[data-openbio-mode="agent"]')).toHaveAttribute("aria-pressed", "true")
      const editor = composer.locator('[data-component="prompt-input"][contenteditable="true"]')
      await expect(editor).toContainText("Execute the following plan from Plan mode:")
      await expect(editor).toContainText("Verify sample size")
      expect(promptRequests).toHaveLength(4)
      expect(createdSessions.some((item) => item.id === agentSessionID && item.body.agent === "build")).toBe(true)

      expect(externalRequests).toEqual([])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
