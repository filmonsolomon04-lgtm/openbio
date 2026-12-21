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

const OPENING_REPLY =
  "Hi, thanks so much for setting up this call — I have Sophie, Jenny, Bob, and Marcus here with me today. We're looking forward to hearing a brief overview of the PEG IGF-1 program for DMD and what you're hoping to achieve. Where would you like to start?\nNEXT_SPEAKER: none"

test.describe("OpenBio Stage 4 Team Meeting CRO-call flywheel", () => {
  test("uses Team Meeting labels, dropdown-free setup, natural back-and-forth, and hands off the edited written plan to Agent", async ({
    page,
  }) => {
    test.setTimeout(240_000)
    const routingBeatOne = [
      "Thanks — that gives us a clear picture of the program to start with.",
      "FACT: Asset is PEG IGF-1 for DMD",
      "FACT: Goal is IND-enabling studies",
      "OPEN: Which clinical endpoint anchors the package?",
      "NEXT_SPEAKER: sophie-reg",
    ].join("\n")
    const routingBeatTwo = [
      "FACT: Prior FDA Type C meeting completed",
      "NEXT_SPEAKER: sophie-reg",
      "KEEP_SILENT: true",
    ].join("\n")
    const routingBeatThree = [
      "I think we've covered a lot of solid ground for a first draft — do you feel we've covered everything for now so we can put together the written actions for your review, or is there anything else you want to dig into first?",
      "NEXT_SPEAKER: none",
      "READY_FOR_WRAPUP: true",
    ].join("\n")
    const uneditedMarker = "UNEDITED_WRAPUP_MARKER"
    const wrapUpReply = [
      "Thanks everyone — we have enough for a focused first draft, and the team will regroup on the clinical and CMC checkpoints.",
      uneditedMarker,
      "",
      "## Meeting Summary & Confirmed Facts",
      "- PEG IGF-1 asset for DMD targeting IND-enabling studies.",
      "- Prior FDA Type C meeting completed.",
      "",
      "## Proposed Action Plan (for Agent Mode)",
      "1. Draft the clinical overview and endpoint rationale.",
      "2. Add a concise Module 3 gap summary.",
      "",
      "## Specialist Action Items",
      "- **[bob-biostats | High]** Draft endpoint estimand — Pre-specify the overall survival analysis.",
      "",
      "## Suggested Next Call Checkpoints",
      "- Review the endpoint estimand and sensitivity plan.",
      "- Confirm CMC release specifications.",
    ].join("\n")
    const harness = await setupHuddleHarness(page, {
      replyFor: ({ agent, text }) => {
        if (agent === "director") {
          if (text.includes("Latest message from the user: We're developing")) return routingBeatOne
          if (text.includes("Latest message from the user: We had a Type C meeting")) return routingBeatTwo
          if (text.includes("Latest message from the user: That covers everything")) return routingBeatThree
          if (text.includes("Proposed Action Plan (for Agent Mode)")) return wrapUpReply
          if (text.includes("opening this")) return OPENING_REPLY
          return "Let's keep going.\nNEXT_SPEAKER: none"
        }
        if (agent === "sophie-reg") {
          if (text.includes("Latest message from the user: We had a Type C meeting")) {
            return "Great context — should we pre-specify a sensitivity analysis around the endpoint you have in mind?"
          }
          return "Have you had any earlier FDA interaction on this asset, and is there a target endpoint in mind yet?"
        }
        if (agent === "bob-biostats") {
          return "Which endpoint assumption is most uncertain for the power calculation?"
        }
        return "Specialist should not be called in this meeting beat."
      },
    })
    try {
      await page.goto("/")
      await expectAppVisible(page.locator('[data-component="openbio-composer"]'))
      const homeMeetingButton = page.locator('[data-testid="openbio-home-huddle-btn"]')
      await expect(homeMeetingButton).toContainText("Team Meeting")
      await homeMeetingButton.click()

      const huddleView = page.locator('[data-testid="openbio-huddle-view"]')
      await expect(huddleView).toBeVisible()
      await expect(huddleView.locator('[data-testid="openbio-huddle-setup"]')).toBeVisible()
      await expect(huddleView.locator("h2")).toHaveText("Team Meeting")
      // Dropdown-free setup: no Huddle Mode or Call Round selects.
      await expect(huddleView.locator('[data-testid="openbio-huddle-mode-select"]')).toHaveCount(0)
      await expect(huddleView.locator('[data-testid="openbio-huddle-round-select"]')).toHaveCount(0)
      await expect(huddleView.locator('[data-testid="openbio-huddle-roster-count"]')).toHaveText("4 selected")

      const topicInput = huddleView.locator('[data-testid="openbio-huddle-topic-input"]')
      await expect(topicInput).toHaveValue("")
      await topicInput.fill("IND-enabling studies PEG IGF-1 in DMD")
      const agendaInput = huddleView.locator('[data-testid="openbio-meeting-agenda-input"]')
      await expect(agendaInput).toBeVisible()
      await agendaInput.fill("Confirm regulatory path, clinical endpoint plan, and CMC expectations.")
      const startButton = huddleView.locator('[data-testid="openbio-huddle-start-btn"]')
      await expect(startButton).toContainText("Start Team Meeting")
      await startButton.click()

      // Elena is visually the Meeting Chair with all 5 tiles in a compact 3-across, 2-row desktop grid.
      const tiles = huddleView.locator('[data-testid="openbio-huddle-tile"]')
      await expect(tiles).toHaveCount(5)
      const elenaTile = huddleView.locator('[data-testid="openbio-huddle-tile"][data-agent-id="director"]')
      await expect(elenaTile).toBeVisible()
      await expect(elenaTile).toHaveAttribute("data-chair", "true")
      await expect(elenaTile).toContainText("Meeting Chair")

      // Photo-mode tiles: local portraits loaded, 0 cartoon face overlays, prominent read-only badge.
      const tilePortraitState = await tiles.evaluateAll((items) =>
        items.map((tile) => {
          const img = tile.querySelector("[data-openbio-avatar] img") as HTMLImageElement | null
          return {
            agentId: tile.getAttribute("data-agent-id"),
            portraitMode: tile.getAttribute("data-portrait-mode"),
            avatarMode: tile.querySelector("[data-openbio-avatar]")?.getAttribute("data-avatar-mode"),
            overlays: tile.querySelectorAll(".openbio-huddle-face-overlay").length,
            badge: tile.querySelector(".openbio-huddle-readonly")?.textContent ?? "",
            src: img?.getAttribute("src") ?? "",
          }
        }),
      )
      expect(tilePortraitState).toHaveLength(5)
      for (const tile of tilePortraitState) {
        expect(tile.portraitMode).toBe("photo")
        expect(tile.avatarMode).toBe("photo")
        expect(tile.overlays).toBe(0)
        expect(tile.badge).toBe("AI Agent · read-only")
        expect(tile.src).not.toMatch(/^https?:/i)
      }
      await expect
        .poll(async () =>
          tiles.evaluateAll((items) =>
            items.every((tile) => {
              const img = tile.querySelector("[data-openbio-avatar] img") as HTMLImageElement | null
              return Boolean(img && img.complete && img.naturalWidth > 0)
            }),
          ),
        )
        .toBe(true)
      const gridColumns = await huddleView
        .locator(".openbio-huddle-grid")
        .evaluate((element) => getComputedStyle(element).gridTemplateColumns.split(" ").length)
      expect(gridColumns).toBe(3)
      const marcusTile = huddleView.locator('[data-testid="openbio-huddle-tile"][data-agent-id="marcus-cmc"]')
      const tileBox = await marcusTile.boundingBox()
      const replayBox = await marcusTile
        .locator('[data-testid="openbio-huddle-tile-replay-btn"]')
        .boundingBox()
      expect(tileBox).toBeTruthy()
      expect(replayBox).toBeTruthy()
      expect(replayBox!.y + replayBox!.height).toBeLessThanOrEqual(tileBox!.y + tileBox!.height + 2)

      // Warm natural opening auto-runs aloud and fills the untruncated caption bar.
      const caption = huddleView.locator('[data-testid="openbio-huddle-caption"]')
      await expect(caption).toBeVisible()
      await expect(elenaTile).toHaveAttribute("data-speaking", "true", { timeout: 20_000 })
      await expect(elenaTile.locator(".openbio-huddle-speaking-ring")).toBeVisible()
      await expect(elenaTile.locator('[data-testid="openbio-huddle-eq"]')).toBeVisible()
      const eqBarCount = await elenaTile.locator(".openbio-huddle-eq-bar").count()
      expect(eqBarCount).toBeGreaterThanOrEqual(5)
      expect(eqBarCount).toBeLessThanOrEqual(7)
      expect(await elenaTile.evaluate((tile) => tile.getAttribute("style") ?? "")).toContain(
        "--openbio-huddle-level",
      )
      await expect.poll(() => harness.speakRequests[0]?.agentId).toBe("director")
      await expect(caption).toContainText("Hi, thanks so much for setting up this call")
      await expect(caption).toContainText("We're looking forward to hearing a brief overview")
      await expect(huddleView.locator('[data-testid="openbio-huddle-send-btn"]')).toBeVisible({
        timeout: 20_000,
      })
      const captionTextStyle = await caption.locator(".openbio-huddle-caption-text").evaluate((element) => {
        const style = getComputedStyle(element)
        return { lineClamp: style.webkitLineClamp, overflow: style.overflow, text: element.textContent ?? "" }
      })
      expect(["none", "0", ""]).toContain(captionTextStyle.lineClamp)
      expect(captionTextStyle.text).toContain("We're looking forward to hearing a brief overview")
      expect(caption).not.toContainText("NEXT_SPEAKER")

      expect(harness.promptRequests).toHaveLength(1)
      const openingPrompt = harness.promptRequests[0]!.text
      expect(harness.promptRequests[0]?.agent).toBe("director")
      expect(openingPrompt).toContain("You are Elena (director)")
      expect(openingPrompt).toContain("Meeting Chair")
      expect(openingPrompt).toContain("Meeting topic: IND-enabling studies PEG IGF-1 in DMD")
      expect(openingPrompt).toContain("Confirm regulatory path, clinical endpoint plan, and CMC expectations.")
      expect(openingPrompt).toContain("invite the user to share a brief overview")
      expect(openingPrompt).toContain("NEXT_SPEAKER:")
      expect(openingPrompt).not.toContain("Round 1")
      expect(openingPrompt).not.toContain("qualifying question")

      // User intro -> Elena routes to exactly one specialist.
      const input = huddleView.locator('[data-testid="openbio-huddle-input"]')
      await input.fill("We're developing a PEG IGF-1 asset for DMD and need IND-enabling studies for a first-in-human program.")
      await huddleView.locator('[data-testid="openbio-huddle-send-btn"]').click()
      const sophieTile = huddleView.locator('[data-testid="openbio-huddle-tile"][data-agent-id="sophie-reg"]')
      await expect(sophieTile).toHaveAttribute("data-speaking", "true", { timeout: 30_000 })
      await expect(sophieTile.locator(".openbio-huddle-speaking-ring")).toBeVisible()
      await expect(sophieTile.locator('[data-testid="openbio-huddle-eq"]')).toBeVisible()
      await expect(caption).toContainText("Have you had any earlier FDA interaction on this asset")
      const facts = huddleView.locator('[data-testid="openbio-huddle-facts"]')
      await expect(facts).toContainText("Asset is PEG IGF-1 for DMD")
      await expect(facts).toContainText("Goal is IND-enabling studies")
      await expect(huddleView.locator('[data-testid="openbio-huddle-unknowns"]')).toContainText(
        "Which clinical endpoint anchors the package?",
      )
      await expect(huddleView.locator('[data-testid="openbio-huddle-send-btn"]')).toBeVisible({
        timeout: 20_000,
      })
      expect(harness.promptRequests.map((item) => item.agent)).toEqual([
        "director",
        "director",
        "sophie-reg",
      ])
      const directorSpeaksAfterBeatOne = harness.speakRequests.filter(
        (item) => item.agentId === "director",
      ).length
      const specialistPrompt = harness.promptRequests[2]!.text
      expect(specialistPrompt).toContain("at most ONE single, clear, conversational follow-up question")
      expect(specialistPrompt).toContain("1–2 short, natural spoken sentences")
      expect(specialistPrompt).toContain("Directly respond to what the user just said or asked")
      expect(specialistPrompt).toContain("IND-enabling studies PEG IGF-1 in DMD")
      expect(specialistPrompt).not.toContain("qualifying question")

      // Natural user ↔ specialist back-and-forth: Elena stays silent with KEEP_SILENT.
      await input.fill("We had a Type C meeting last year and are considering an overall survival endpoint.")
      await huddleView.locator('[data-testid="openbio-huddle-send-btn"]').click()
      await expect(caption).toContainText("should we pre-specify a sensitivity analysis")
      await expect(huddleView.locator('[data-testid="openbio-huddle-send-btn"]')).toBeVisible({
        timeout: 30_000,
      })
      expect(harness.promptRequests.map((item) => item.agent)).toEqual([
        "director",
        "director",
        "sophie-reg",
        "director",
        "sophie-reg",
      ])
      const transcript = huddleView.locator('[data-testid="openbio-huddle-transcript"]')
      const specialistEntries = transcript.locator(
        '[data-testid="openbio-huddle-transcript-entry"][data-role="specialist"]',
      )
      await expect(specialistEntries).toHaveCount(4)
      await expect(
        transcript.locator(
          '[data-testid="openbio-huddle-transcript-entry"][data-role="specialist"][data-agent-id="director"]',
        ),
      ).toHaveCount(2)
      await expect(transcript).not.toContainText("KEEP_SILENT")
      await expect(transcript).not.toContainText("NEXT_SPEAKER")
      expect(
        harness.speakRequests.filter((item) => item.agentId === "director").length,
      ).toBe(directorSpeaksAfterBeatOne)
      await expect(facts).toContainText("Prior FDA Type C meeting completed")
      expect(harness.promptRequests.some((item) => item.agent === "jenny-md")).toBe(false)
      expect(harness.promptRequests.some((item) => item.agent === "bob-biostats")).toBe(false)
      expect(harness.promptRequests.some((item) => item.agent === "marcus-cmc")).toBe(false)

      // Wrap-up check-in highlights Wrap Up & Build Draft Plan.
      await input.fill("That covers everything for now — go ahead and wrap it up.")
      await huddleView.locator('[data-testid="openbio-huddle-send-btn"]').click()
      const wrapUpButton = huddleView.locator('[data-testid="openbio-huddle-wrapup-btn"]')
      await expect(wrapUpButton).toHaveAttribute("data-ready", "true", { timeout: 30_000 })
      await expect(wrapUpButton).toHaveClass(/openbio-huddle-wrapup-btn-ready/)
      await expect(caption).toContainText("covered a lot of solid ground for a first draft")
      await expect(huddleView.locator('[data-testid="openbio-huddle-send-btn"]')).toBeVisible({
        timeout: 20_000,
      })

      await wrapUpButton.click()
      const planEditor = huddleView.locator('[data-testid="openbio-meeting-plan-editor"]')
      await expect(planEditor).toBeVisible({ timeout: 30_000 })
      await expect(planEditor).toHaveValue(/Meeting Summary & Confirmed Facts/)
      await expect(planEditor).toHaveValue(/Proposed Action Plan \(for Agent Mode\)/)
      await expect(planEditor).toHaveValue(/Suggested Next Call Checkpoints/)
      await expect(planEditor).toHaveValue(/Draft endpoint estimand/)
      const actionItem = huddleView.locator(
        '[data-testid="openbio-huddle-action-item"][data-agent-id="bob-biostats"]',
      )
      await expect(actionItem).toContainText("Draft endpoint estimand")
      const sendPlanButton = huddleView.locator('[data-testid="openbio-huddle-send-plan-btn"]')
      await expect(sendPlanButton).toContainText("Approve & Send to Agent →")
      expect(harness.promptRequests.at(-1)?.text).toContain("Proposed Action Plan (for Agent Mode)")
      expect(harness.promptRequests.at(-1)?.text).toContain("Suggested Next Call Checkpoints")

      // The user edits the written action plan before approving.
      const editedMarker = "EDITED_PLAN_MARKER prioritizing the clinical endpoint memo"
      const editedPlan = [
        "## Meeting Summary & Confirmed Facts",
        "- PEG IGF-1 for DMD with a prior Type C meeting.",
        "",
        "## Proposed Action Plan (for Agent Mode)",
        `1. ${editedMarker}.`,
        "2. Confirm the Module 3 stability summary.",
        "",
        "## Specialist Action Items",
        "- **[bob-biostats | High]** Draft endpoint estimand — Pre-specify the overall survival analysis.",
        "",
        "## Suggested Next Call Checkpoints",
        "- Review the edited action plan with the clinical team.",
      ].join("\n")
      await planEditor.fill(editedPlan)
      await expect(planEditor).toHaveValue(new RegExp(editedMarker))

      // Export Minutes reflects the Meeting Topic title and the user's edited plan text.
      const exportButton = huddleView.locator('[data-testid="openbio-huddle-export-btn"]')
      const [download] = await Promise.all([page.waitForEvent("download"), exportButton.click()])
      expect(download.suggestedFilename()).toBe("openbio-team-meeting-strategy.md")
      const downloadPath = await download.path()
      expect(downloadPath).toBeTruthy()
      const minutes = readFileSync(downloadPath!, "utf8")
      expect(minutes).toContain("# Team Meeting Minutes — IND-enabling studies PEG IGF-1 in DMD")
      expect(minutes).toContain("- **Meeting Topic:** IND-enabling studies PEG IGF-1 in DMD")
      expect(minutes).toContain("- **Brief Agenda / Overview:** Confirm regulatory path, clinical endpoint plan, and CMC expectations.")
      expect(minutes).toContain("## Meeting Summary & Confirmed Facts")
      expect(minutes).toContain("- Asset is PEG IGF-1 for DMD")
      expect(minutes).toContain("## Open Unknowns")
      expect(minutes).toContain("- Which clinical endpoint anchors the package?")
      expect(minutes).toContain("## Proposed Action Plan (for Agent Mode)")
      expect(minutes).toContain(editedMarker)
      expect(minutes).toContain("## Specialist Action Items")
      expect(minutes).toContain("Draft endpoint estimand")
      expect(minutes).toContain("## Suggested Next Call Checkpoints")
      expect(minutes).toContain("- Review the edited action plan with the clinical team.")
      expect(minutes).toContain("## Proposed Action Plan (for Agent Mode)")
      expect(minutes.split("## Proposed Action Plan (for Agent Mode)")[1]).not.toContain(uneditedMarker)
      expect(minutes).not.toContain("Team Huddle")

      // Approve & Send to Agent hands off the edited text, not the raw model output.
      await sendPlanButton.click()
      await expect(huddleView).toBeHidden()
      await expect.poll(() => new URL(page.url()).pathname).toContain(`/session/${agentSessionID}`)
      const modeToggle = page.locator('[data-component="openbio-mode-toggle"]')
      await expect(modeToggle.locator('[data-openbio-mode="agent"]')).toHaveAttribute("aria-pressed", "true")
      const editor = page
        .locator('[data-component="openbio-composer"]')
        .locator('[data-component="prompt-input"][contenteditable="true"]')
      await expect(editor).toContainText("Execute the following plan from Plan mode:")
      await expect(editor).toContainText(editedMarker)
      await expect(editor).not.toContainText(uneditedMarker)
      expect(harness.promptRequests).toHaveLength(7)
      expect(
        harness.createdSessions.some((item) => item.id === agentSessionID && item.body.agent === "build"),
      ).toBe(true)
      expect(harness.externalRequests).toEqual([])
    } finally {
      harness.cleanup()
    }
  })

  test("supports Hands-Free Call VAD, resumes listening after AI speech, interrupts cleanly, and tears down the mic", async ({
    page,
  }) => {
    test.setTimeout(240_000)
    const harness = await setupHuddleHarness(page, {
      handsFreeStub: true,
      voiceTranscript: "What should we confirm for the PEG IGF-1 package?",
      transcribeDelayMs: 1500,
      replyFor: ({ agent, text }) => {
        if (agent === "director") {
          if (text.includes("opening this")) {
            return "Hi, thanks for setting up the call — I'm Elena, joined by Sophie and Jenny. Tell us a little about what you'd like to cover today.\nNEXT_SPEAKER: none"
          }
          if (text.includes("Latest message from the user:")) {
            return "Thanks — let's bring in Jenny on the clinical question.\nNEXT_SPEAKER: jenny-md"
          }
          return "Let's keep going.\nNEXT_SPEAKER: none"
        }
        if (agent === "jenny-md") {
          return "Quick question: is the primary endpoint overall survival or progression-free survival?"
        }
        return "Sophie should not be called on this beat."
      },
    })
    try {
      await page.goto("/")
      await expectAppVisible(page.locator('[data-component="openbio-composer"]'))
      await page.locator('[data-testid="openbio-home-huddle-btn"]').click()

      const huddleView = page.locator('[data-testid="openbio-huddle-view"]')
      await expect(huddleView).toBeVisible()
      for (const agentId of ["bob-biostats", "marcus-cmc"]) {
        await huddleView
          .locator(`[data-testid="openbio-huddle-specialist-checkbox"][data-agent-id="${agentId}"]`)
          .uncheck()
      }
      await expect(huddleView.locator('[data-testid="openbio-huddle-roster-count"]')).toHaveText("2 selected")
      await huddleView
        .locator('[data-testid="openbio-huddle-topic-input"]')
        .fill("Hands-Free PEG Review")
      await huddleView.locator('[data-testid="openbio-huddle-start-btn"]').click()
      await expect(huddleView.locator('[data-testid="openbio-huddle-tile"]')).toHaveCount(3)
      await expect(huddleView.locator('[data-testid="openbio-huddle-send-btn"]')).toBeVisible({
        timeout: 20_000,
      })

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

      await page.evaluate(() => {
        ;(window as unknown as { __huddleVoiceTest: { level: number } }).__huddleVoiceTest.level = 0.2
      })
      await expect(status).toHaveAttribute("data-state", "hearing", { timeout: 15_000 })
      await expect(status).toContainText("Hearing you…")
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

      const transcript = huddleView.locator('[data-testid="openbio-huddle-transcript"]')
      await expect(transcript).toContainText("What should we confirm for the PEG IGF-1 package?")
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

      await handsFreeButton.click()
      await expect(handsFreeButton).toHaveAttribute("aria-pressed", "true")
      await expect(status).toHaveAttribute("data-state", "listening")
      const beforeLeave = await voiceState()
      const leaveButton = huddleView.locator('[data-testid="openbio-huddle-leave-btn"]')
      await expect(leaveButton).toContainText("Leave Meeting")
      await leaveButton.click()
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

  test("renders archived Team Meeting prompts as compact pills instead of raw instructions", async ({
    page,
  }) => {
    const archivedPrompt = [
      "[OpenBio Team Huddle]",
      "Mode: strategy",
      "Round: kickoff",
      "Stage: chair-opening",
      "Topic: IND-enabling studies PEG IGF-1 in DMD",
      "Speaker: Elena",
      "Agent: director",
      "WrapUp: false",
      "Question: Can you walk us through the PEG IGF-1 program?",
      "[/OpenBio Team Huddle]",
      "",
      "You are Elena (director) · Project Director, the Meeting Chair opening this Team Meeting.",
      "Open the call warmly right now in 2–3 natural spoken sentences.",
      "Meeting topic: IND-enabling studies PEG IGF-1 in DMD",
    ].join("\n")
    const messages = [
      {
        info: {
          id: "msg_archived_huddle_user",
          sessionID: planSessionID,
          role: "user",
          time: { created: Date.now() - 5_000 },
          agent: "director",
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
          agent: "director",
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
            text: "Thanks for setting up the call — tell us a little about the program.",
          },
        ],
      },
    ]
    const harness = await setupHuddleHarness(page, {
      initialSessions: [
        {
          id: planSessionID,
          projectID,
          directory: "",
          title: "Archived Team Meeting",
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
        "Team Meeting · IND-enabling studies PEG IGF-1 in DMD",
      )
      await expect(bubble.locator('[data-testid="openbio-huddle-archived-focus"]')).toHaveText(
        "Can you walk us through the PEG IGF-1 program?",
      )
      await expect(bubble).toContainText("To Elena")
      await expect(bubble).not.toContainText("You are Elena")
      await expect(bubble).not.toContainText("[OpenBio Team Huddle]")
      await expect(bubble).not.toContainText("NEXT_SPEAKER")
      expect(harness.externalRequests).toEqual([])
    } finally {
      harness.cleanup()
    }
  })
})

type HuddleReplyInput = { agent: string; text: string; index: number }

type HuddleHarnessOptions = {
  replies?: Record<string, string>
  replyFor?: (input: HuddleReplyInput) => string | undefined
  handsFreeStub?: boolean
  voiceTranscript?: string
  transcribeDelayMs?: number
  initialSessions?: Array<{ id: string } & Record<string, unknown>>
  messagesBySession?: Record<string, unknown[]>
}

async function setupHuddleHarness(page: Page, options: HuddleHarnessOptions = {}) {
  const directory = mkdtempSync(join(tmpdir(), "openbio-vt4-5-e2e-"))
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
        title: agent === "plan" ? "Team Meeting Plan" : "Team Meeting Agent",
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
      const index = promptRequests.length
      promptRequests.push({ sessionID, agent, text })
      const reply =
        options.replyFor?.({ agent, text, index }) ??
        options.replies?.[agent] ??
        `${agent} replies to the meeting.`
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
