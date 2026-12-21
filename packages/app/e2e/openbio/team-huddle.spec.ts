import { expect, test, type Page, type Route } from "@playwright/test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { base64Encode } from "@opencode-ai/core/util/encode"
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
  "marcus-cmc":
    "Module 3 release specifications need a clear justification in the briefing package. We should show the control strategy and stability rationale without adding unnecessary detail. That will make the CMC story easier for the agency to assess.\n- **[marcus-cmc | Low]** Confirm Module 3 stability — Add stability summary to the briefing package.",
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

  test("runs a Mock FDA Pre-IND agency challenge with prioritized gap list and Agent handoff", async ({ page }) => {
    test.setTimeout(240_000)
    const harness = await setupHuddleHarness(page)
    try {
      await page.goto("/")
      await expectAppVisible(page.locator('[data-component="openbio-composer"]'))
      await page.locator('[data-testid="openbio-home-huddle-btn"]').click()

      const huddleView = page.locator('[data-testid="openbio-huddle-view"]')
      await expect(huddleView).toBeVisible()
      await huddleView
        .locator('[data-testid="openbio-huddle-mode-select"]')
        .selectOption("mock-fda-pre-ind")

      const rosterCount = huddleView.locator('[data-testid="openbio-huddle-roster-count"]')
      await expect(rosterCount).toHaveText("4 selected")
      for (const agentId of ["sophie-reg", "jenny-md", "bob-biostats", "marcus-cmc"]) {
        await expect(
          huddleView.locator(
            `[data-testid="openbio-huddle-specialist-checkbox"][data-agent-id="${agentId}"]`,
          ),
        ).toBeChecked()
      }
      const wrapUp = huddleView.locator('[data-testid="openbio-huddle-wrapup-toggle"]')
      await expect(wrapUp).toBeChecked()
      await expect(wrapUp).toBeDisabled()

      await huddleView
        .locator('[data-testid="openbio-huddle-topic-input"]')
        .fill("Phase 1/2 PIND Strategy Review")
      await huddleView.locator('[data-testid="openbio-huddle-start-btn"]').click()

      await expect(huddleView.locator('[data-testid="openbio-huddle-mode-badge"]')).toContainText(
        "Mock FDA Pre-IND Rehearsal · Read-only",
      )
      const tiles = huddleView.locator('[data-testid="openbio-huddle-tile"]')
      await expect(tiles).toHaveCount(4)
      await expect(
        huddleView.locator('[data-testid="openbio-huddle-tile"][data-agent-id="sophie-reg"]'),
      ).toBeVisible()
      await expect(
        huddleView.locator('[data-testid="openbio-huddle-tile"][data-agent-id="jenny-md"]'),
      ).toBeVisible()
      await expect(
        huddleView.locator('[data-testid="openbio-huddle-tile"][data-agent-id="bob-biostats"]'),
      ).toBeVisible()
      await expect(
        huddleView.locator('[data-testid="openbio-huddle-tile"][data-agent-id="marcus-cmc"]'),
      ).toBeVisible()
      await expect(huddleView.locator('[data-testid="openbio-huddle-tab-actions"]')).toContainText(
        "Gap List (0)",
      )

      const exportButton = huddleView.locator('[data-testid="openbio-huddle-export-btn"]')
      await expect(exportButton).toBeVisible()
      await expect(exportButton).toBeDisabled()

      const challengeButton = huddleView.locator('[data-testid="openbio-huddle-run-challenge-btn"]')
      await expect(challengeButton).toBeVisible()
      await challengeButton.click()
      await expect(challengeButton).toHaveCount(0)

      await expect(huddleView.locator('[data-testid="openbio-huddle-send-btn"]')).toBeVisible({
        timeout: 90_000,
      })
      await expect(exportButton).toBeEnabled()

      expect(harness.promptRequests).toHaveLength(5)
      expect(harness.promptRequests.map((item) => item.agent)).toEqual([
        "sophie-reg",
        "jenny-md",
        "bob-biostats",
        "marcus-cmc",
        "director",
      ])
      expect(harness.promptRequests.every((item) => item.sessionID === planSessionID)).toBe(true)
      expect(harness.promptRequests[0]!.text).toContain("Mock FDA Pre-IND Meeting Rehearsal")
      expect(harness.promptRequests[0]!.text).toContain("Inspect relevant workspace drafts and documents")
      expect(harness.promptRequests[0]!.text).toContain("Regulatory pathway and agency questions")
      expect(harness.promptRequests[0]!.text).toContain("<Gap Title> — <Remediation action>")
      expect(harness.promptRequests[1]!.text).toContain("Clinical endpoints and safety")
      expect(harness.promptRequests[2]!.text).toContain("Biostatistics power and estimands")
      expect(harness.promptRequests[3]!.text).toContain("CMC Module 3 and OPQ")
      expect(harness.promptRequests[4]!.text).toContain("Prioritized Agency Gap List")
      expect(harness.promptRequests[4]!.text).toContain("High → Medium → Low")
      expect(harness.promptRequests[0]!.text).toContain("Run the opening agency challenge against our current briefing package.")

      const transcript = huddleView.locator('[data-testid="openbio-huddle-transcript"]')
      await expect(transcript).toContainText(
        "Run the opening agency challenge against our current briefing package.",
      )
      await expect(transcript.locator('[data-testid="openbio-huddle-transcript-entry"]')).toHaveCount(6)

      const [download] = await Promise.all([page.waitForEvent("download"), exportButton.click()])
      expect(download.suggestedFilename()).toBe("openbio-team-huddle-mock-fda-pre-ind.md")
      const downloadPath = await download.path()
      expect(downloadPath).toBeTruthy()
      const minutes = readFileSync(downloadPath!, "utf8")
      expect(minutes).toContain("# Team Huddle Minutes — Mock FDA Pre-IND")
      expect(minutes).toContain("- **Topic:** Phase 1/2 PIND Strategy Review")
      expect(minutes).toContain("## Transcript")
      expect(minutes).toContain("## Prioritized Gap List")
      expect(minutes).toContain("bob-biostats")

      await huddleView.locator('[data-testid="openbio-huddle-tab-actions"]').click()
      await expect(huddleView.locator('[data-testid="openbio-huddle-tab-actions"]')).toContainText(
        "Gap List (5)",
      )
      const actions = huddleView.locator('[data-testid="openbio-huddle-actions"]')
      const gapItems = actions.locator('[data-testid="openbio-huddle-action-item"]')
      await expect(gapItems).toHaveCount(5)
      const priorities = await gapItems.evaluateAll((items) =>
        items.map((item) => item.getAttribute("data-priority")),
      )
      expect(priorities).toEqual(["High", "High", "Medium", "Medium", "Low"])
      await expect(
        actions.locator('[data-testid="openbio-huddle-action-item"][data-agent-id="marcus-cmc"]'),
      ).toContainText("Confirm Module 3 stability")

      const bobGap = actions.locator('[data-testid="openbio-huddle-action-item"][data-agent-id="bob-biostats"]')
      await bobGap.locator('[data-testid="openbio-huddle-send-agent-btn"]').click()
      await expect(huddleView).toBeHidden()
      await expect.poll(() => new URL(page.url()).pathname).toContain(`/session/${agentSessionID}`)
      const modeToggle = page.locator('[data-component="openbio-mode-toggle"]')
      await expect(modeToggle.locator('[data-openbio-mode="agent"]')).toHaveAttribute("aria-pressed", "true")
      const editor = page
        .locator('[data-component="openbio-composer"]')
        .locator('[data-component="prompt-input"][contenteditable="true"]')
      await expect(editor).toContainText("Execute the following plan from Plan mode:")
      await expect(editor).toContainText("Verify sample size")
      expect(harness.externalRequests).toEqual([])
    } finally {
      harness.cleanup()
    }
  })

  test("supports Hands-Free Call VAD, pauses during team speech, interrupts cleanly, and tears down the mic", async ({
    page,
  }) => {
    test.setTimeout(240_000)
    const harness = await setupHuddleHarness(page, {
      handsFreeStub: true,
      voiceTranscript: "What should we confirm for the Phase 1/2 PIND package?",
      transcribeDelayMs: 1500,
    })
    try {
      await page.goto("/")
      await expectAppVisible(page.locator('[data-component="openbio-composer"]'))
      await page.locator('[data-testid="openbio-home-huddle-btn"]').click()

      const huddleView = page.locator('[data-testid="openbio-huddle-view"]')
      await expect(huddleView).toBeVisible()
      await huddleView.locator('[data-testid="openbio-huddle-preset-clinical"]').click()
      await expect(huddleView.locator('[data-testid="openbio-huddle-roster-count"]')).toHaveText("2 selected")
      await huddleView
        .locator('[data-testid="openbio-huddle-topic-input"]')
        .fill("Hands-Free PIND Review")
      await huddleView.locator('[data-testid="openbio-huddle-start-btn"]').click()
      await expect(huddleView.locator('[data-testid="openbio-huddle-tile"]')).toHaveCount(2)

      const handsFreeButton = huddleView.locator('[data-testid="openbio-huddle-handsfree-btn"]')
      const status = huddleView.locator('[data-testid="openbio-huddle-handsfree-status"]')
      await expect(handsFreeButton).toHaveAttribute("aria-pressed", "false")
      await handsFreeButton.click()
      await expect(handsFreeButton).toHaveAttribute("aria-pressed", "true")
      await expect(status).toBeVisible()
      await expect(status).toHaveAttribute("data-state", "listening")
      await expect(status).toContainText("Listening — speak freely")
      await expect(huddleView.locator(".openbio-huddle-mic-meter")).toBeVisible()

      const voiceState = () =>
        page.evaluate(
          () =>
            (
              window as unknown as {
                __huddleVoiceTest: {
                  tracksStopped: number
                  streamsCreated: number
                  audioContextsClosed: number
                  speechFrames: number
                  level: number
                }
              }
            ).__huddleVoiceTest,
        )

      // Simulate local speech above the VAD threshold, then quiet to finalize and auto-send.
      await page.evaluate(() => {
        ;(window as unknown as { __huddleVoiceTest: { level: number } }).__huddleVoiceTest.level = 0.2
      })
      await expect(status).toHaveAttribute("data-state", "hearing", { timeout: 15_000 })
      await expect(status).toContainText("Hearing you…")
      // Keep the level above threshold long enough to satisfy minSpeechMs (400 ms).
      await expect
        .poll(async () => (await voiceState()).speechFrames, { timeout: 10_000 })
        .toBeGreaterThanOrEqual(30)
      await page.evaluate(() => {
        ;(window as unknown as { __huddleVoiceTest: { level: number } }).__huddleVoiceTest.level = 0
      })
      await expect(status).toHaveAttribute("data-state", "transcribing", { timeout: 15_000 })
      await expect(status).toContainText("Transcribing locally…")
      await expect.poll(() => harness.transcribeRequests.length, { timeout: 15_000 }).toBe(1)
      expect(harness.transcribeRequests[0]?.voiceHeader).toBe("1")

      // Auto-send starts the round and pauses the mic while the team thinks/speaks.
      const transcript = huddleView.locator('[data-testid="openbio-huddle-transcript"]')
      await expect(transcript).toContainText(
        "What should we confirm for the Phase 1/2 PIND package?",
      )
      await expect(status).toHaveAttribute("data-state", "paused_for_ai", { timeout: 15_000 })
      await expect(status).toContainText("Team speaking (mic paused)")

      const interruptButton = huddleView.locator('[data-testid="openbio-huddle-interrupt-btn"]')
      await expect(interruptButton).toBeVisible()
      const jennyTile = huddleView.locator('[data-testid="openbio-huddle-tile"][data-agent-id="jenny-md"]')
      await expect(jennyTile).toHaveAttribute("data-speaking", "true", { timeout: 30_000 })
      await expect.poll(() => harness.speakRequests.at(-1)?.agentId).toBe("jenny-md")

      await interruptButton.click()
      await expect(jennyTile).toHaveAttribute("data-speaking", "false")
      await expect(interruptButton).toHaveCount(0)
      await expect(huddleView.locator('[data-testid="openbio-huddle-send-btn"]')).toBeVisible({
        timeout: 15_000,
      })
      await expect(status).toHaveAttribute("data-state", "listening", { timeout: 15_000 })
      await expect(status).toContainText("Listening — speak freely")

      // Toggling Hands-Free OFF stops tracks and closes the AudioContext.
      const beforeOff = await voiceState()
      expect(beforeOff.streamsCreated).toBeGreaterThanOrEqual(1)
      await handsFreeButton.click()
      await expect(handsFreeButton).toHaveAttribute("aria-pressed", "false")
      await expect(status).toHaveCount(0)
      await expect
        .poll(async () => (await voiceState()).tracksStopped)
        .toBeGreaterThanOrEqual(1)
      await expect
        .poll(async () => (await voiceState()).audioContextsClosed)
        .toBeGreaterThanOrEqual(1)

      // Denied mic permission shows a dismissible plain-language notice.
      await page.evaluate(() => {
        ;(
          window as unknown as {
            __huddleVoiceTest: { denyNext: boolean }
          }
        ).__huddleVoiceTest.denyNext = true
      })
      await handsFreeButton.click()
      await expect(handsFreeButton).toHaveAttribute("aria-pressed", "false")
      const notice = huddleView.locator('[data-testid="openbio-huddle-handsfree-notice"]')
      await expect(notice).toBeVisible()
      await expect(notice).toContainText("Microphone access was blocked")
      await notice.locator("button").click()
      await expect(notice).toHaveCount(0)

      // Re-enable, then Leave Huddle and confirm track/context cleanup.
      await handsFreeButton.click()
      await expect(handsFreeButton).toHaveAttribute("aria-pressed", "true")
      await expect(status).toHaveAttribute("data-state", "listening")
      const beforeLeave = await voiceState()
      await huddleView.locator('[data-testid="openbio-huddle-leave-btn"]').click()
      await expect(huddleView).toBeHidden()
      await expect
        .poll(async () => (await voiceState()).tracksStopped)
        .toBeGreaterThan(beforeLeave.tracksStopped)
      await expect
        .poll(async () => (await voiceState()).audioContextsClosed)
        .toBeGreaterThan(beforeLeave.audioContextsClosed)

      expect(harness.externalRequests).toEqual([])
    } finally {
      harness.cleanup()
    }
  })

  test("renders archived Huddle prompts as compact pills instead of raw prompt instructions", async ({ page }) => {
    const archivedPrompt = [
      "[OpenBio Team Huddle]",
      "Mode: mock-fda-pre-ind",
      "Topic: Phase 1/2 PIND Strategy Review",
      "Speaker: Sophie",
      "Agent: sophie-reg",
      "WrapUp: false",
      "Question: How should we position the Phase 1/2 PIND strategy?",
      "[/OpenBio Team Huddle]",
      "",
      "You are Sophie (sophie-reg) · Regulatory Affairs, serving on a Mock FDA Pre-IND Meeting Rehearsal.",
      "Inspect relevant workspace drafts and documents in read-only Plan mode if they are present.",
      "Meeting topic: Phase 1/2 PIND Strategy Review",
      "Current question from the user: How should we position the Phase 1/2 PIND strategy?",
    ].join("\n")
    const messages = [
      {
        info: {
          id: "msg_archived_huddle_user",
          sessionID: planSessionID,
          role: "user",
          time: { created: Date.now() - 5_000 },
          agent: "sophie-reg",
          model,
        },
        parts: [
          {
            id: "prt_archived_huddle_user_text",
            sessionID: planSessionID,
            messageID: "msg_archived_huddle_user",
            type: "text",
            text: archivedPrompt,
          },
        ],
      },
      {
        info: {
          id: "msg_archived_huddle_assistant",
          sessionID: planSessionID,
          parentID: "msg_archived_huddle_user",
          role: "assistant",
          time: { created: Date.now() - 4_000, completed: Date.now() - 1_000 },
          agent: "sophie-reg",
          model,
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        },
        parts: [
          {
            id: "prt_archived_huddle_assistant_text",
            sessionID: planSessionID,
            messageID: "msg_archived_huddle_assistant",
            type: "text",
            text: "Sophie challenge: the briefing needs a sharper agency question list.",
          },
        ],
      },
    ]
    const harness = await setupHuddleHarness(page, {
      initialSessions: [
        {
          id: planSessionID,
          projectID,
          directory: "", // replaced by the harness with its temporary directory
          title: "Archived Team Huddle",
          agent: "plan",
          time: { created: Date.now() - 10_000, updated: Date.now() - 1_000 },
        },
      ],
      messagesBySession: { [planSessionID]: messages },
    })
    try {
      await page.goto(`/${base64Encode(harness.directory)}/session/${planSessionID}`)
      await expectAppVisible(page.locator('[data-component="openbio-composer"]'))

      const bubble = page.locator("[data-openbio-huddle-message]")
      await expect(bubble).toBeVisible()
      await expect(bubble.locator('[data-testid="openbio-huddle-archived-pill"]')).toContainText(
        "Team Huddle · Mock FDA Pre-IND · Phase 1/2 PIND Strategy Review",
      )
      await expect(bubble.locator('[data-testid="openbio-huddle-archived-focus"]')).toHaveText(
        "How should we position the Phase 1/2 PIND strategy?",
      )
      await expect(bubble).toContainText("To Sophie")
      await expect(bubble).not.toContainText("You are Sophie")
      await expect(bubble).not.toContainText("[OpenBio Team Huddle]")
      expect(harness.externalRequests).toEqual([])
    } finally {
      harness.cleanup()
    }
  })
})

type HuddleHarnessOptions = {
  replies?: Record<string, string>
  handsFreeStub?: boolean
  voiceTranscript?: string
  transcribeDelayMs?: number
  initialSessions?: Array<{ id: string } & Record<string, unknown>>
  messagesBySession?: Record<string, unknown[]>
}

async function setupHuddleHarness(page: Page, options: HuddleHarnessOptions = {}) {
  const directory = mkdtempSync(join(tmpdir(), "openbio-vt4-2-e2e-"))
  const sessions: Array<{ id: string } & Record<string, unknown>> = (options.initialSessions ?? []).map(
    (session) => ({
      ...session,
      directory,
    }),
  )
  const pendingEvents: Array<{ directory: string; payload: Record<string, unknown> }> = []
  const promptRequests: Array<{ sessionID: string; agent?: string; text: string }> = []
  const speakRequests: Array<{ agentId?: string; text?: string }> = []
  const createdSessions: Array<{ id: string; body: Record<string, unknown> }> = []
  const transcribeRequests: Array<{ voiceHeader?: string; contentType: string }> = []
  const externalRequests: string[] = []
  const replies = options.replies ?? REPLIES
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
    pageMessages: (sessionID) => ({ items: options.messagesBySession?.[sessionID] ?? [] }),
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
      const id = agent === "plan" ? planSessionID : agent === "chat" ? "ses_vt_huddle_chat_1" : agentSessionID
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
      const reply = replies[agent] ?? `${agent} replies to the huddle.`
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
    if (url.pathname === "/api/openbio/voice/transcribe" && request.method() === "POST") {
      transcribeRequests.push({
        voiceHeader: request.headers()["x-openbio-voice"],
        contentType: request.headers()["content-type"] ?? "",
      })
      if (options.transcribeDelayMs) {
        await new Promise((resolve) => setTimeout(resolve, options.transcribeDelayMs))
      }
      return json(route, {
        ok: true,
        text: options.voiceTranscript ?? "Hands-free follow-up question",
        language: "en",
        duration_sec: 1.2,
        elapsed_sec: 0.3,
        rtf: 0.25,
        segments: [{ start: 0, end: 1.2, text: options.voiceTranscript ?? "Hands-free follow-up question" }],
      })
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

  if (options.handsFreeStub) {
    await page.addInitScript(() => {
      const state = {
        tracksStopped: 0,
        streamsCreated: 0,
        audioContextsClosed: 0,
        recordersStopped: 0,
        speechFrames: 0,
        level: 0,
        denyNext: false,
      }
      ;(window as unknown as { __huddleVoiceTest: typeof state }).__huddleVoiceTest = state

      const mediaDevices = {
        getUserMedia: async () => {
          if (state.denyNext) {
            state.denyNext = false
            const error = new Error("Permission denied")
            error.name = "NotAllowedError"
            throw error
          }
          state.streamsCreated += 1
          const track = {
            kind: "audio",
            stop: () => {
              state.tracksStopped += 1
            },
          }
          return {
            getTracks: () => [track],
            getAudioTracks: () => [track],
          }
        },
      }
      Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: mediaDevices })

      class FakeAudioContext {
        state = "running"
        createMediaStreamSource() {
          return { connect: () => {}, disconnect: () => {} }
        }
        createAnalyser() {
          return {
            fftSize: 256,
            smoothingTimeConstant: 0,
            connect: () => {},
            disconnect: () => {},
            getByteTimeDomainData: (buffer: Uint8Array) => {
              const level = state.level
              if (level > 0) state.speechFrames += 1
              for (let index = 0; index < buffer.length; index++) {
                if (level <= 0) {
                  buffer[index] = 128
                  continue
                }
                const sign = index % 2 === 0 ? 1 : -1
                buffer[index] = Math.max(0, Math.min(255, Math.round(128 + sign * level * 128)))
              }
            },
          }
        }
        resume() {
          return Promise.resolve()
        }
        close() {
          state.audioContextsClosed += 1
          this.state = "closed"
          return Promise.resolve()
        }
      }
      Object.defineProperty(window, "AudioContext", {
        configurable: true,
        writable: true,
        value: FakeAudioContext,
      })

      class FakeMediaRecorder {
        static isTypeSupported(type: string) {
          return ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"].includes(type)
        }
        state = "inactive"
        mimeType: string
        ondataavailable: ((event: { data: Blob }) => void) | null = null
        onstop: (() => void) | null = null
        onerror: (() => void) | null = null
        constructor(_stream: unknown, recorderOptions?: { mimeType?: string }) {
          this.mimeType = recorderOptions?.mimeType ?? "audio/webm"
        }
        start() {
          this.state = "recording"
        }
        stop() {
          if (this.state === "inactive") return
          this.state = "inactive"
          state.recordersStopped += 1
          setTimeout(() => {
            this.ondataavailable?.({ data: new Blob(["huddle-voice"], { type: this.mimeType }) })
            this.onstop?.()
          }, 10)
        }
      }
      Object.defineProperty(window, "MediaRecorder", {
        configurable: true,
        writable: true,
        value: FakeMediaRecorder,
      })
    })
  }

  return {
    directory,
    promptRequests,
    speakRequests,
    createdSessions,
    transcribeRequests,
    externalRequests,
    cleanup: () => rmSync(directory, { recursive: true, force: true }),
  }
}
