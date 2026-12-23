import { expect, test, type Page, type Route } from "@playwright/test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { base64Encode } from "@opencode-ai/core/util/encode"
import { mockOpenCodeServer } from "../utils/mock-server"
import { expectAppVisible } from "../utils/waits"

const projectID = "proj_openbio_vt_voice"
const sessionID = "ses_vt_voice_director"
const chatSessionID = "ses_vt_voice_chat"
const agentSessionID = "ses_vt_voice_build"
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

type PromptRequest = {
  body: {
    agent?: string
    parts?: Array<{ type?: string; text?: string }>
  }
}

function promptText(body: PromptRequest["body"]) {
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
  const frames = sampleRate * seconds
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

const WAV_BYTES = silentWav(3)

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

const TRANSCRIPT = {
  ok: true,
  text: "PIND 172578 nonclinical bridging gap",
  language: "en",
  duration_sec: 1.2,
  elapsed_sec: 0.4,
  rtf: 0.33,
  segments: [{ start: 0, end: 1.2, text: "PIND 172578 nonclinical bridging gap" }],
}

const userMessage = {
  info: {
    id: "msg_vt_voice_user",
    sessionID,
    role: "user",
    time: { created: Date.now() - 8_000 },
    agent: "director",
    model,
  },
  parts: [
    {
      id: "prt_vt_voice_user_text",
      sessionID,
      messageID: "msg_vt_voice_user",
      type: "text",
      text: "Draft the pre-IND regulatory strategy.",
    },
  ],
}

const assistantMessage = {
  info: {
    id: "msg_vt_voice_assistant",
    sessionID,
    parentID: "msg_vt_voice_user",
    role: "assistant",
    time: { created: Date.now() - 7_000, completed: Date.now() - 2_000 },
    agent: "director",
    model,
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  },
  parts: [
    {
      id: "prt_vt_voice_task",
      sessionID,
      messageID: "msg_vt_voice_assistant",
      type: "tool",
      tool: "task",
      callID: "call_vt_voice_task",
      state: {
        status: "completed",
        input: {
          description: "Review the pre-IND bridging strategy",
          subagent_type: "sophie-reg",
          prompt: "Review the pre-IND bridging strategy.",
        },
        output:
          '<task id="ses_vt_voice_sophie"><task_result>Sophie notes the 505(b)(2) bridging package needs a pre-IND meeting.</task_result></task>',
        title: "Review the pre-IND bridging strategy",
        metadata: { sessionId: "ses_vt_voice_sophie" },
        time: { start: Date.now() - 6_000, end: Date.now() - 3_000 },
      },
    },
    {
      id: "prt_vt_voice_assistant_text",
      sessionID,
      messageID: "msg_vt_voice_assistant",
      type: "text",
      text: "Elena summary: align the regulatory briefing before the pre-IND meeting.",
    },
  ],
}

const chatUserMessage = {
  info: {
    id: "msg_vt_voice_chat_user",
    sessionID: chatSessionID,
    role: "user",
    time: { created: Date.now() - 8_000 },
    agent: "chat",
    model,
  },
  parts: [
    {
      id: "prt_vt_voice_chat_user_text",
      sessionID: chatSessionID,
      messageID: "msg_vt_voice_chat_user",
      type: "text",
      text: "What is a pre-IND meeting?",
    },
  ],
}

test.describe("OpenBio Stage 2 voice briefing and specialist listen controls", () => {
  test("records a local voice briefing and plays single-active specialist/Elena speech with zero external requests", async ({
    page,
  }) => {
    test.setTimeout(240_000)
    const directory = mkdtempSync(join(tmpdir(), "openbio-vt2-3-e2e-"))
    const sessions = [
      {
        id: sessionID,
        projectID,
        directory,
        title: "Voice briefing",
        agent: "director",
        time: { created: Date.now() - 10_000, updated: Date.now() - 1_000 },
      },
      {
        id: chatSessionID,
        projectID,
        directory,
        title: "Voice chat",
        agent: "chat",
        time: { created: Date.now() - 9_000, updated: Date.now() - 1_000 },
      },
      {
        id: agentSessionID,
        projectID,
        directory,
        title: "Voice agent",
        agent: "build",
        time: { created: Date.now() - 9_000, updated: Date.now() - 1_000 },
      },
    ]
    const messages = [userMessage, assistantMessage]
    const chatMessages = [chatUserMessage]
    const pendingEvents: Array<{ directory: string; payload: Record<string, unknown> }> = []
    let replyCounter = 0
    const speakRequests: Array<{ agentId?: string; text?: string }> = []
    const transcribeRequests: Array<{ voiceHeader?: string; contentType: string }> = []
    const voiceRequestUrls: string[] = []
    const externalRequests: string[] = []
    const promptRequests: string[] = []

    const pushAssistantReply = (
      targetSessionID: string,
      agent: string,
      parentID: string,
      text: string,
      targetMessages: unknown[],
    ) => {
      replyCounter += 1
      const messageID = `msg_vt_voice_auto_${Date.now()}_${replyCounter}`
      const assistant = {
        info: {
          id: messageID,
          sessionID: targetSessionID,
          parentID,
          role: "assistant",
          time: { created: Date.now() - 500, completed: Date.now() },
          agent,
          model,
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        },
        parts: [
          {
            id: `prt_${messageID}`,
            sessionID: targetSessionID,
            messageID,
            type: "text",
            text,
          },
        ],
      }
      targetMessages.push(assistant)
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
      return messageID
    }
    const pushElenaReply = (text: string) =>
      pushAssistantReply(sessionID, "director", userMessage.info.id, text, messages)
    const pushJennyReply = (text: string) =>
      pushAssistantReply(sessionID, "jenny-md", userMessage.info.id, text, messages)
    const pushChatReply = (text: string) =>
      pushAssistantReply(chatSessionID, "chat", chatUserMessage.info.id, text, chatMessages)

    page.on("request", (request) => {
      const url = new URL(request.url())
      if (url.pathname.endsWith("/prompt_async")) promptRequests.push(request.url())
      if (
        url.protocol !== "data:" &&
        url.protocol !== "blob:" &&
        url.hostname !== "127.0.0.1" &&
        url.hostname !== "localhost"
      ) {
        externalRequests.push(request.url())
      }
    })

    try {
      await mockOpenCodeServer(page, {
        directory,
        project: {
          id: projectID,
          name: "OpenBio Voice E2E",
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
        pageMessages: (id) => ({ items: id === sessionID ? messages : id === chatSessionID ? chatMessages : [] }),
        events: () => pendingEvents.splice(0),
        eventRetry: 16,
        fileList: () => [],
      })

      await page.route("**/*", async (route) => {
        const url = new URL(route.request().url())
        if (url.pathname === "/agent" && route.request().method() === "GET") return json(route, AGENTS)
        if (url.pathname === "/session" && route.request().method() === "POST") {
          const body = (route.request().postDataJSON() ?? {}) as Record<string, unknown>
          const agent = typeof body.agent === "string" ? body.agent : "build"
          const id = agent === "chat" ? chatSessionID : agent === "build" ? agentSessionID : sessionID
          const session = {
            id,
            projectID,
            directory,
            title: "Voice E2E",
            agent,
            time: { created: Date.now(), updated: Date.now() },
          }
          if (!sessions.some((item) => item.id === id)) sessions.push(session)
          return json(route, session)
        }
        const prompt = url.pathname.match(/^\/session\/([^/]+)\/prompt_async$/)
        if (prompt && route.request().method() === "POST") return noContent(route)
        return route.fallback()
      })

      await page.route("**/api/openbio/voice/**", async (route) => {
        const request = route.request()
        const url = new URL(request.url())
        voiceRequestUrls.push(request.url())

        if (url.pathname === "/api/openbio/voice/status" && request.method() === "GET") {
          return json(route, VOICE_STATUS)
        }
        if (url.pathname === "/api/openbio/voice/transcribe" && request.method() === "POST") {
          transcribeRequests.push({
            voiceHeader: request.headers()["x-openbio-voice"],
            contentType: request.headers()["content-type"] ?? "",
          })
          return json(route, TRANSCRIPT)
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
          localStorage.setItem("openbio.voice.autoSpeak", "true")
        },
        { directory },
      )

      await page.addInitScript(() => {
        const state = { tracksStopped: 0, recorderStarted: 0, recorderStopped: 0 }
        ;(window as unknown as { __voiceTest: typeof state }).__voiceTest = state

        const track = { stop: () => void state.tracksStopped++, kind: "audio" }
        const fakeStream = {
          getTracks: () => [track],
          getAudioTracks: () => [track],
        }
        Object.defineProperty(navigator, "mediaDevices", {
          configurable: true,
          value: { getUserMedia: async () => fakeStream },
        })

        class FakeMediaRecorder {
          static isTypeSupported(type: string) {
            return [
              "audio/webm;codecs=opus",
              "audio/webm",
              "audio/ogg;codecs=opus",
              "audio/mp4",
            ].includes(type)
          }
          state = "inactive"
          mimeType: string
          ondataavailable: ((event: { data: Blob }) => void) | null = null
          onstop: (() => void) | null = null
          onerror: (() => void) | null = null
          constructor(_stream: unknown, options?: { mimeType?: string }) {
            this.mimeType = options?.mimeType ?? "audio/webm"
          }
          start() {
            this.state = "recording"
            state.recorderStarted++
            setTimeout(() => {
              this.ondataavailable?.({ data: new Blob(["voice-brief"], { type: this.mimeType }) })
            }, 10)
          }
          stop() {
            if (this.state === "inactive") return
            this.state = "inactive"
            state.recorderStopped++
            setTimeout(() => this.onstop?.(), 10)
          }
        }
        Object.defineProperty(window, "MediaRecorder", {
          configurable: true,
          writable: true,
          value: FakeMediaRecorder,
        })
      })

      await page.goto(`/${base64Encode(directory)}/session/${sessionID}`)

      const composer = page.locator('[data-component="openbio-composer"]')
      const editor = composer.locator('[data-component="prompt-input"][contenteditable="true"]')
      const mic = composer.locator('[data-testid="openbio-voice-mic-btn"]')
      const autoSendBtn = composer.locator('[data-testid="openbio-voice-autosend-btn"]')
      const autoSpeakBtn = composer.locator('[data-testid="openbio-voice-autospeak-btn"]')
      const modeToggle = page.locator('[data-component="openbio-mode-toggle"]')
      const teamToggle = page.locator("[data-openbio-team-toggle]")
      const drawer = page.locator("[data-openbio-team-drawer]")
      const chip = page.locator("[data-openbio-consult-chip]")
      const elenaListen = page.locator(
        '[data-component="openbio-assistant-header"] [data-testid="openbio-voice-listen-btn"][data-agent-id="director"]',
      )
      const sophieListen = page.locator(
        '[data-component="openbio-specialist-card"][data-openbio-specialist="sophie-reg"] [data-testid="openbio-voice-listen-btn"][data-agent-id="sophie-reg"]',
      )

      await expectAppVisible(composer)
      await expect(mic).toBeVisible()
      await expect(mic).toHaveAttribute("data-state", "idle")
      await expect(mic).toHaveAttribute("title", "Voice briefing (local offline)")
      await expect(autoSendBtn).toBeVisible()
      await expect(autoSendBtn).toHaveAttribute("aria-pressed", "true")
      // Switch to manual stop/edit-before-send mode for the manual mic flow below.
      await autoSendBtn.click()
      await expect(autoSendBtn).toHaveAttribute("aria-pressed", "false")
      await expect(autoSpeakBtn).toBeVisible()
      await expect(autoSpeakBtn).toHaveAttribute("aria-pressed", "true")
      await expect(autoSpeakBtn).toHaveAttribute("title", "Auto-speak replies in Plan and Chat (local offline)")
      await page.waitForTimeout(400)
      expect(speakRequests).toHaveLength(0)

      // Toggling Auto-speak off/on must never speak the pre-existing historical Elena reply.
      await autoSpeakBtn.click()
      await expect(autoSpeakBtn).toHaveAttribute("aria-pressed", "false")
      await autoSpeakBtn.click()
      await expect(autoSpeakBtn).toHaveAttribute("aria-pressed", "true")
      await page.waitForTimeout(300)
      expect(speakRequests).toHaveLength(0)

      // 1. Simulated local recording transcribes into the prompt without auto-sending.
      await mic.click()
      await expect(mic).toHaveAttribute("data-state", "recording")
      await expect(mic).toContainText(/0:\d{2}/)
      await mic.click()
      await expect(editor).toContainText("PIND 172578 nonclinical bridging gap")
      await expect(editor).toBeFocused()
      await expect(mic).toHaveAttribute("data-state", "idle")
      expect(transcribeRequests).toHaveLength(1)
      expect(transcribeRequests[0]?.voiceHeader).toBe("1")
      expect(transcribeRequests[0]?.contentType).toContain("multipart/form-data")
      expect(promptRequests).toHaveLength(0)
      const captureState = await page.evaluate(
        () => (window as unknown as { __voiceTest: { tracksStopped: number; recorderStopped: number } }).__voiceTest,
      )
      expect(captureState.tracksStopped).toBeGreaterThanOrEqual(1)
      expect(captureState.recorderStopped).toBeGreaterThanOrEqual(1)

      // 2. Elena and Sophie cards both expose Listen buttons.
      await expect(elenaListen).toBeVisible()
      await expect(elenaListen).toContainText("Listen")
      await expect(sophieListen).toBeVisible()
      await expect(sophieListen).toContainText("Listen")

      await sophieListen.click()
      await expect.poll(() => speakRequests.length).toBe(1)
      expect(speakRequests[0]?.agentId).toBe("sophie-reg")
      expect(speakRequests[0]?.text).toContain("Sophie notes")
      await expect(sophieListen).toHaveAttribute("data-state", "playing")
      await expect(sophieListen).toContainText("Stop")

      // 3. Starting Elena while Sophie plays aborts/switches playback cleanly.
      await elenaListen.click()
      await expect.poll(() => speakRequests.length).toBe(2)
      expect(speakRequests[1]?.agentId).toBe("director")
      expect(speakRequests[1]?.text).toContain("Elena summary")
      await expect(elenaListen).toHaveAttribute("data-state", "playing")
      await expect(sophieListen).toHaveAttribute("data-state", "idle")

      // 4. Stop returns the active button to idle without starting another request.
      await elenaListen.click()
      await expect(elenaListen).toHaveAttribute("data-state", "idle")
      await expect(elenaListen).toContainText("Listen")
      expect(speakRequests).toHaveLength(2)

      // 5. A newly completed Elena reply auto-speaks once while Auto-speak is ON.
      pushElenaReply("Elena update: the Phase 3 protocol timeline is confirmed for next week.")
      await expect.poll(() => speakRequests.length, { timeout: 10_000 }).toBe(3)
      expect(speakRequests[2]?.agentId).toBe("director")
      expect(speakRequests[2]?.text).toContain("Phase 3 protocol timeline")
      const playingListen = page.locator('[data-testid="openbio-voice-listen-btn"][data-state="playing"]')
      await expect(playingListen).toHaveCount(1)

      // 6. Clicking Mic while audio plays stops playback immediately before recording.
      await mic.click()
      await expect(playingListen).toHaveCount(0)
      await expect(mic).toHaveAttribute("data-state", "recording")
      await mic.click()
      await expect.poll(() => transcribeRequests.length).toBe(2)
      await expect(mic).toHaveAttribute("data-state", "idle")

      // 7. Turning Auto-speak OFF stops automatic calls for subsequent new replies.
      await autoSpeakBtn.click()
      await expect(autoSpeakBtn).toHaveAttribute("aria-pressed", "false")
      const beforeDisabledReply = speakRequests.length
      pushElenaReply("Elena final: keep the pre-IND plan on hold until QA verifies the dossier.")
      await expect(page.getByText("Elena final: keep the pre-IND plan on hold until QA verifies the dossier.")).toBeVisible({
        timeout: 10_000,
      })
      await page.waitForTimeout(500)
      expect(speakRequests).toHaveLength(beforeDisabledReply)

      // 8. Selecting Jenny, MD alone routes directly to jenny-md with a clean consult pill.
      await expect(mic).toBeVisible()
      await expect(autoSpeakBtn).toBeVisible()
      await teamToggle.click()
      await expect(drawer).toBeVisible()
      await drawer.locator('[data-openbio-team-card="jenny-md"]').click()
      await expect(drawer).toBeHidden()
      await expect(chip).toBeVisible()
      await expect(chip.locator('[data-slot="openbio-consult-label"]')).toHaveText(
        "Consulting: Jenny, MD · Clinical & Medical Reviewer · read-only",
      )

      await editor.fill("Assess the Phase 3 clinical protocol endpoints.")
      const jennyRequestPromise = page.waitForRequest((candidate) => {
        const url = new URL(candidate.url())
        return candidate.method() === "POST" && url.pathname === `/session/${sessionID}/prompt_async`
      })
      await composer.locator('[data-action="prompt-submit"]').click()
      const jennyRequest = await jennyRequestPromise
      const jennyBody = jennyRequest.postDataJSON() as PromptRequest["body"]
      expect(jennyBody.agent).toBe("jenny-md")
      const jennyPrompt = promptText(jennyBody)
      expect(jennyPrompt).toContain("You are Jenny, MD")
      expect(jennyPrompt).not.toContain("You are Elena")
      expect(jennyPrompt).toContain("Assess the Phase 3 clinical protocol endpoints.")

      // Re-enable Auto-speak: a newly completed direct specialist reply auto-speaks in Jenny's voice.
      await expect(autoSpeakBtn).toHaveAttribute("aria-pressed", "false")
      await autoSpeakBtn.click()
      await expect(autoSpeakBtn).toHaveAttribute("aria-pressed", "true")
      const beforeJennyReply = speakRequests.length
      pushJennyReply("Jenny clinical note: tighten the Phase 3 eligibility criteria before the pre-IND meeting.")
      await expect.poll(() => speakRequests.length, { timeout: 10_000 }).toBe(beforeJennyReply + 1)
      expect(speakRequests.at(-1)?.agentId).toBe("jenny-md")
      expect(speakRequests.at(-1)?.text).toContain("Jenny clinical note")
      const jennyHeader = page.locator(
        '[data-component="openbio-assistant-header"][data-openbio-agent="jenny-md"]',
      )
      await expect(jennyHeader).toBeVisible()
      await expect(jennyHeader).toContainText("Jenny, MD")
      await expect(jennyHeader).toContainText("Clinical & Medical Reviewer")
      await expect(
        jennyHeader.locator('[data-testid="openbio-voice-listen-btn"][data-agent-id="jenny-md"]'),
      ).toBeVisible()

      // 9. Auto-speak is shown in Plan and Chat, hidden in Agent; Mic stays visible in all 3 modes.
      await modeToggle.locator('[data-openbio-mode="agent"]').click()
      await expect(page).toHaveURL(new RegExp(agentSessionID))
      await expect(modeToggle.locator('[data-openbio-mode="agent"]')).toHaveAttribute("aria-pressed", "true")
      await expect(autoSpeakBtn).toHaveCount(0)
      await expect(mic).toBeVisible()

      await modeToggle.locator('[data-openbio-mode="chat"]').click()
      await expect(page).toHaveURL(new RegExp(chatSessionID))
      await expect(modeToggle.locator('[data-openbio-mode="chat"]')).toHaveAttribute("aria-pressed", "true")
      await expect(autoSpeakBtn).toBeVisible()
      await expect(mic).toBeVisible()

      // 10. A newly completed Chat reply auto-speaks with agentId "chat" and exposes Listen/Stop.
      const beforeChatReply = speakRequests.length
      pushChatReply("Chat reply: confirm the pre-IND meeting agenda with the FDA.")
      await expect.poll(() => speakRequests.length, { timeout: 10_000 }).toBe(beforeChatReply + 1)
      expect(speakRequests.at(-1)?.agentId).toBe("chat")
      expect(speakRequests.at(-1)?.text).toContain("Chat reply")
      const chatListen = page.locator(
        '[data-component="openbio-chat-voice"] [data-testid="openbio-voice-listen-btn"][data-agent-id="chat"]',
      )
      await expect(chatListen).toBeVisible()
      await expect(chatListen).toHaveAttribute("data-state", "playing")
      await expect(chatListen).toContainText("Stop")
      await chatListen.click()
      await expect(chatListen).toHaveAttribute("data-state", "idle")

      // 11. Every voice request stayed same-origin and no external requests were made.
      const appOrigin = new URL(page.url()).origin
      expect(voiceRequestUrls.length).toBeGreaterThan(0)
      for (const url of voiceRequestUrls) {
        expect(new URL(url).origin).toBe(appOrigin)
        expect(new URL(url).pathname.startsWith("/api/openbio/voice/")).toBe(true)
      }
      expect(externalRequests).toEqual([])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
