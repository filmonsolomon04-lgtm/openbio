import { describe, expect, test } from "bun:test"
import {
  buildVoiceTranscriptionPrompt,
  cleanTextForSpeech,
  filterVoiceTranscript,
  normalizeBiotechSpeechText,
  spellDigitsGrouped,
  splitCompletedSpeechSentences,
  splitSpeechChunks,
} from "./voice-client"
import {
  AUTO_SEND_STORAGE_KEY,
  AUTO_SPEAK_BLOCKED_NOTICE,
  AUTO_SPEAK_STORAGE_KEY,
  autoSend,
  autoSpeak,
  autoSpeakAgentIdFor,
  createAutoSpeakTracker,
  createVoiceController,
  setAutoSend,
  setAutoSpeak,
  type SpeechAudioElement,
} from "./voice-state"

describe("voice speech preparation", () => {
  test("cleanTextForSpeech strips markdown while preserving regulatory terms", () => {
    const input = [
      "# PIND 172578",
      "",
      "Use **505(b)(2)** with `AUC` and [FDA guidance](https://www.fda.gov/guidance).",
      "",
      "---",
      "",
      "```ts",
      "const ignored = 1",
      "```",
      "",
      "Final note with ~~old~~ wording.",
    ].join("\n")
    const cleaned = cleanTextForSpeech(input)

    expect(cleaned).toContain("P I N D, one seven two, five seven eight")
    expect(cleaned).not.toContain("172578")
    expect(cleaned).toContain("five oh five b two")
    expect(cleaned).toContain("AUC")
    expect(cleaned).toContain("F D A guidance")
    expect(cleaned).toContain("Final note with old wording.")
    expect(cleaned).not.toContain("https://")
    expect(cleaned).not.toContain("**")
    expect(cleaned).not.toContain("`")
    expect(cleaned).not.toContain("#")
    expect(cleaned).not.toContain("const ignored")
    expect(cleaned).not.toContain("---")
    expect(cleaned).not.toMatch(/\s{2,}/)
  })

  test("normalizeBiotechSpeechText digit-spells regulatory and study identifiers", () => {
    expect(normalizeBiotechSpeechText("PIND 172578")).toContain("P I N D, one seven two, five seven eight")
    expect(normalizeBiotechSpeechText("PIND 172578")).not.toContain("172578")
    expect(normalizeBiotechSpeechText("ANDA 085635")).toContain("A N D A, zero eight five, six three five")
    expect(normalizeBiotechSpeechText("ODD 21-8559")).toContain("O D D, two one, eight five five nine")
    expect(normalizeBiotechSpeechText("NDA 216318")).toContain("N D A, two one six, three one eight")
    const ref = normalizeBiotechSpeechText("Ref ID 5437652")
    expect(ref).toContain("five four three seven, six five two")
    expect(ref).not.toContain("5437652")
    const nct = normalizeBiotechSpeechText("NCT02571205")
    expect(nct).toContain("N C T, zero two five seven, one two zero five")
    expect(nct).not.toContain("02571205")
    const eudract = normalizeBiotechSpeechText("EudraCT 2015-003195-68")
    expect(eudract).toContain("two zero one five")
    expect(eudract).toContain("zero zero three one nine five")
    expect(eudract).not.toContain("2015-003195-68")
    expect(spellDigitsGrouped("21-8559")).toBe("two one, eight five five nine")
    expect(spellDigitsGrouped("085635")).toBe("zero eight five, six three five")
    expect(spellDigitsGrouped("5437")).toBe("five four three seven")
  })

  test("keeps real years, counts, durations, and doses natural while expanding units", () => {
    const output = normalizeBiotechSpeechText(
      "In 2026, 15 patients received 100 mg/mL over 24 months with 250 mg and 4 weeks.",
    )
    expect(output).toContain("2026")
    expect(output).toContain("15 patients")
    expect(output).toContain("24 months")
    expect(output).toContain("250 mg")
    expect(output).toContain("4 weeks")
    expect(output).toContain("100 milligrams per milliliter")
    expect(output).not.toContain("mg/mL")
  })

  test("eliminates spoken slashes and backticks while expanding pathways, units, and acronyms", () => {
    const output = normalizeBiotechSpeechText(
      "QA / QC, FDA/EMA, PK/PD, Nonclinical / Pharm-Tox, Clinical / Medical, Red Team / Mock FDA, Type B / Type C, `drafts/`, 15/15, pre-approval/post-approval, and/or, yes/no, mg/kg, nmol/L, 505(b)(2), 351(a), 351(k), 21 CFR.",
    )
    expect(output).not.toContain("/")
    expect(output).not.toContain("`")
    expect(output).not.toContain("_")
    expect(output).toContain("Q A and Q C")
    expect(output).toContain("F D A and E M A")
    expect(output).toContain("P K P D")
    expect(output).toContain("Nonclinical and Pharm Tox")
    expect(output).toContain("Clinical and Medical")
    expect(output).toContain("Red Team and Mock F D A")
    expect(output).toContain("Type B or Type C")
    expect(output).toContain("drafts")
    expect(output).not.toContain("drafts and")
    expect(output).toContain("15 of 15")
    expect(output).toContain("pre-approval and post-approval")
    expect(output).toContain("and or")
    expect(output).toContain("yes or no")
    expect(output).toContain("milligrams per kilogram")
    expect(output).toContain("nanomoles per liter")
    expect(output).toContain("five oh five b two")
    expect(output).toContain("three fifty-one a")
    expect(output).toContain("three fifty-one k")
    expect(output).toContain("21 C F R")

    const acro = normalizeBiotechSpeechText(
      "Pre-IND PIND IND NDA BLA ANDA ODD DMD CMC CSR WRO eCTD OPQ OCP BIMO SAP DGE DN1 FDA EMA and Jenny, MD.",
    )
    expect(acro).toContain("Pre I N D")
    expect(acro).toContain("P I N D")
    expect(acro).toContain("I N D")
    expect(acro).toContain("N D A")
    expect(acro).toContain("B L A")
    expect(acro).toContain("A N D A")
    expect(acro).toContain("O D D")
    expect(acro).toContain("D M D")
    expect(acro).toContain("C M C")
    expect(acro).toContain("C S R")
    expect(acro).toContain("W R O")
    expect(acro).toContain("e C T D")
    expect(acro).toContain("O P Q")
    expect(acro).toContain("O C P")
    expect(acro).toContain("B I M O")
    expect(acro).toContain("S A P")
    expect(acro).toContain("D G E")
    expect(acro).toContain("D N one")
    expect(acro).toContain("F D A")
    expect(acro).toContain("E M A")
    expect(acro).toContain("M D")
  })

  test("Elena's normal doc-open sentence normalizes cleanly with zero slashes or backticks", () => {
    const sample =
      "Here is the PIND meeting request — I've opened it in the viewer for you. Let me know what you'd like to review or if I should bring in Sophie (Regulatory Affairs) or Nadia (QA / QC)."
    const output = normalizeBiotechSpeechText(sample)
    expect(output).toContain("P I N D meeting request")
    expect(output).toContain("Q A and Q C")
    expect(output).not.toContain("/")
    expect(output).not.toContain("`")
  })

  test("cleanTextForSpeech strips leading metadata boilerplate and warning/decor emojis", () => {
    const input = [
      "**From Elena (Project Director)** — workspace preamble",
      "",
      "Workspace note: no GUARDRAILS.md or skills/ found; read-only; nothing was edited.",
      "Read-only; nothing was edited.",
      "",
      "⚠️ The clinical protocol requires a pre-IND meeting with FDA.",
    ].join("\n")
    const cleaned = cleanTextForSpeech(input)
    expect(cleaned).toBe("The clinical protocol requires a pre I N D meeting with F D A.")
    expect(cleaned).not.toContain("Workspace note")
    expect(cleaned).not.toContain("From Elena")
    expect(cleaned).not.toContain("nothing was edited")
    expect(cleaned).not.toContain("⚠")

    // Ordinary prose that merely begins with “From …” is preserved.
    const ordinary = cleanTextForSpeech("From the data (n=120), we conclude the endpoint is met.")
    expect(ordinary).toContain("From the data (n=120), we conclude")
  })

  test("splitSpeechChunks keeps the first chunk short and respects sentence boundaries", () => {
    const first = "The regulatory strategy is ready for review."
    const second = "The clinical protocol requires a robust biostatistical analysis plan."
    const third = "Please confirm the PIND 172578 meeting date."
    const chunks = splitSpeechChunks(`${first} ${second} ${third}`)

    expect(chunks[0]).toBe(first)
    expect(chunks[0]!.length).toBeLessThanOrEqual(180)
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(320)
      expect(chunk).toMatch(/[.!?]$/)
    }
    expect(chunks.join(" ")).toContain("biostatistical analysis plan.")
    expect(chunks.join(" ")).toContain("PIND 172578")
    expect(chunks.join(" ")).toBe(`${first} ${second} ${third}`)
  })

  test("splitSpeechChunks caps total spoken text and handles oversized single sentences", () => {
    const longText = Array.from(
      { length: 20 },
      (_, index) => `Sentence ${index + 1} covers the regulatory clinical protocol and biostatistics.`,
    ).join(" ")
    const capped = splitSpeechChunks(longText, { maxTotalChars: 140 })
    expect(capped.length).toBeGreaterThan(0)
    expect(capped.join(" ").length).toBeLessThanOrEqual(140)

    const oneLongSentence = `${"regulatory strategy ".repeat(60).trim()}.`
    const chunks = splitSpeechChunks(oneLongSentence, { firstMaxChars: 70, nextMaxChars: 110 })
    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks[0]!.length).toBeLessThanOrEqual(70)
    for (const chunk of chunks) expect(chunk.length).toBeGreaterThan(0)
    for (const chunk of chunks.slice(1)) expect(chunk.length).toBeLessThanOrEqual(110)

    const unbroken = "x".repeat(500)
    const hardChunks = splitSpeechChunks(unbroken, { firstMaxChars: 60, nextMaxChars: 90 })
    expect(hardChunks.length).toBeGreaterThan(1)
    for (const chunk of hardChunks) expect(chunk.length).toBeGreaterThan(0)
    expect(hardChunks.join("")).toBe(unbroken)
  })
})

describe("voice single-active-player controller", () => {
  type Deferred<T> = {
    promise: Promise<T>
    resolve: (value: T) => void
    reject: (reason?: unknown) => void
  }

  function deferred<T>(): Deferred<T> {
    let resolve!: (value: T) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((res, rej) => {
      resolve = res
      reject = rej
    })
    return { promise, resolve, reject }
  }

  function setup() {
    const fetchCalls: Array<{ text: string; agentId?: string; signal?: AbortSignal; pending: Deferred<Blob> }> = []
    const audios: Array<{
      element: SpeechAudioElement
      playCalls: number
      pauseCalls: number
    }> = []
    const createdUrls: string[] = []
    const revokedUrls: string[] = []
    let urlCounter = 0

    const controller = createVoiceController({
      fetchSpeechAudio: (params, signal) => {
        const pending = deferred<Blob>()
        fetchCalls.push({ text: params.text, agentId: params.agentId, signal, pending })
        signal?.addEventListener("abort", () => {
          const error = new Error("aborted")
          error.name = "AbortError"
          pending.reject(error)
        })
        return pending.promise
      },
      fetchVoiceStatus: async () => ({
        ok: true,
        available: true,
        stt_ready: true,
        tts_ready: true,
        max_upload_bytes: 1024,
        max_speak_chars: 4000,
        voices: [],
      }),
      createAudio: (url) => {
        const record = {
          element: null as unknown as SpeechAudioElement,
          playCalls: 0,
          pauseCalls: 0,
        }
        const element: SpeechAudioElement = {
          src: url,
          onended: null,
          onerror: null,
          currentTime: 0,
          play() {
            record.playCalls++
            return Promise.resolve()
          },
          pause() {
            record.pauseCalls++
          },
        }
        record.element = element
        audios.push(record)
        return element
      },
      createObjectURL: () => {
        const url = `blob:voice-${++urlCounter}`
        createdUrls.push(url)
        return url
      },
      revokeObjectURL: (url) => {
        revokedUrls.push(url)
      },
    })

    return { controller, fetchCalls, audios, createdUrls, revokedUrls }
  }

  async function flush() {
    await Promise.resolve()
    await Promise.resolve()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }

  test("starting a second message aborts the first fetch and switches activeKey", async () => {
    const { controller, fetchCalls, audios, revokedUrls } = setup()
    const firstBlob = new Blob(["first"], { type: "audio/wav" })
    const secondBlob = new Blob(["second"], { type: "audio/wav" })

    const firstRun = controller.speakMessage({
      key: "elena:1",
      agentId: "director",
      text: "The regulatory strategy is ready for review.",
    })
    await flush()
    expect(controller.state.activeKey).toBe("elena:1")
    expect(controller.state.playbackPhase).toBe("loading")
    expect(fetchCalls).toHaveLength(1)
    expect(fetchCalls[0]!.agentId).toBe("director")
    expect(fetchCalls[0]!.signal?.aborted).toBe(false)

    const secondRun = controller.speakMessage({
      key: "sophie:2",
      agentId: "sophie-reg",
      text: "The clinical protocol requires a biostatistical plan.",
    })
    expect(fetchCalls[0]!.signal?.aborted).toBe(true)
    expect(controller.state.activeKey).toBe("sophie:2")
    expect(controller.state.playbackPhase).toBe("loading")
    await flush()
    expect(fetchCalls).toHaveLength(2)
    expect(fetchCalls[1]!.agentId).toBe("sophie-reg")

    fetchCalls[0]!.pending.resolve(firstBlob)
    fetchCalls[1]!.pending.resolve(secondBlob)
    await flush()
    expect(controller.state.activeKey).toBe("sophie:2")
    expect(controller.state.playbackPhase).toBe("playing")
    expect(audios).toHaveLength(1)
    expect(audios[0]!.element.src).toBe("blob:voice-1")
    expect(audios[0]!.playCalls).toBe(1)

    controller.stopSpeaking()
    expect(revokedUrls).toContain("blob:voice-1")
    await firstRun
    await secondRun
  })

  test("streams sentence 1 playback, prefetches sentence 2 while playing, and aborts cleanly", async () => {
    const { controller, fetchCalls, audios } = setup()
    const firstBlob = new Blob(["first"], { type: "audio/wav" })
    const secondBlob = new Blob(["second"], { type: "audio/wav" })
    const handle = controller.speakStreamingMessage({
      key: "stream:1",
      agentId: "director",
      firstMaxChars: 140,
    })
    handle.pushText("First sentence.")
    await flush()
    expect(fetchCalls).toHaveLength(1)
    expect(fetchCalls[0]!.text).toContain("First sentence.")

    fetchCalls[0]!.pending.resolve(firstBlob)
    await flush()
    expect(controller.state.playbackPhase).toBe("playing")
    expect(audios).toHaveLength(1)
    expect(audios[0]!.playCalls).toBe(1)

    // Sentence 2 is synthesized while Sentence 1 is still playing.
    handle.pushText("Second sentence.")
    await flush()
    expect(fetchCalls).toHaveLength(2)
    expect(fetchCalls[1]!.text).toContain("Second sentence.")
    expect(fetchCalls[1]!.signal?.aborted).toBe(false)
    expect(audios).toHaveLength(1)

    controller.stopSpeaking()
    expect(fetchCalls[1]!.signal?.aborted).toBe(true)
    expect(audios[0]!.pauseCalls).toBe(1)
    await handle.done
    // A stale prefetched sentence resolving after stop is discarded.
    fetchCalls[1]!.pending.resolve(secondBlob)
    await flush()
    expect(audios).toHaveLength(1)
  })

  test("stopSpeaking halts playback and resets state cleanly", async () => {
    const { controller, fetchCalls, audios, revokedUrls } = setup()
    const blob = new Blob(["audio"], { type: "audio/wav" })
    const run = controller.speakMessage({
      key: "bob:1",
      agentId: "bob-biostats",
      text: "Primary endpoints are aligned.",
    })
    await flush()
    fetchCalls[0]!.pending.resolve(blob)
    await flush()

    expect(controller.state.activeKey).toBe("bob:1")
    expect(controller.state.playbackPhase).toBe("playing")
    expect(audios[0]!.playCalls).toBe(1)

    controller.stopSpeaking()

    expect(controller.state.activeKey).toBeNull()
    expect(controller.state.playbackPhase).toBe("idle")
    expect(controller.state.playbackError).toBeNull()
    expect(fetchCalls[0]!.signal?.aborted).toBe(true)
    expect(audios[0]!.pauseCalls).toBe(1)
    expect(revokedUrls).toEqual(["blob:voice-1"])
    await run

    controller.stopSpeaking()
    expect(controller.state.activeKey).toBeNull()
    expect(controller.state.playbackPhase).toBe("idle")
  })
})

describe("voice auto-speak mode and agent mapping", () => {
  test("enables Plan director/specialist and Chat replies, and suppresses Agent/build", () => {
    expect(autoSpeakAgentIdFor("plan", "director")).toBe("director")
    expect(autoSpeakAgentIdFor("plan", "jenny-md")).toBe("jenny-md")
    expect(autoSpeakAgentIdFor("plan", "sophie-reg")).toBe("sophie-reg")
    expect(autoSpeakAgentIdFor("plan", "plan")).toBeUndefined()
    expect(autoSpeakAgentIdFor("plan", "chat")).toBeUndefined()
    expect(autoSpeakAgentIdFor("chat", "chat")).toBe("chat")
    expect(autoSpeakAgentIdFor("chat", "director")).toBeUndefined()
    expect(autoSpeakAgentIdFor("agent", "director")).toBeUndefined()
    expect(autoSpeakAgentIdFor("agent", "build")).toBeUndefined()
    expect(autoSpeakAgentIdFor("agent", "chat")).toBeUndefined()
  })
})

describe("voice auto-speak preference and history guard", () => {
  test("autoSpeak defaults false, persists to localStorage, and survives storage errors", () => {
    const previous = (() => {
      try {
        return localStorage.getItem(AUTO_SPEAK_STORAGE_KEY)
      } catch {
        return null
      }
    })()
    try {
      try {
        localStorage.removeItem(AUTO_SPEAK_STORAGE_KEY)
      } catch {}
      const first = createVoiceController()
      expect(first.state.autoSpeak).toBe(false)
      first.setAutoSpeak(true)
      expect(first.state.autoSpeak).toBe(true)
      expect(localStorage.getItem(AUTO_SPEAK_STORAGE_KEY)).toBe("true")

      const second = createVoiceController()
      expect(second.state.autoSpeak).toBe(true)
      first.setAutoSpeak(false)
      expect(localStorage.getItem(AUTO_SPEAK_STORAGE_KEY)).toBe("false")

      const singletonBefore = autoSpeak()
      setAutoSpeak(!singletonBefore)
      expect(autoSpeak()).toBe(!singletonBefore)
      expect(localStorage.getItem(AUTO_SPEAK_STORAGE_KEY)).toBe(String(!singletonBefore))
      setAutoSpeak(singletonBefore)

      const proto = Object.getPrototypeOf(localStorage)
      const originalGet = proto.getItem
      const originalSet = proto.setItem
      try {
        proto.getItem = () => {
          throw new Error("storage blocked")
        }
        proto.setItem = () => {
          throw new Error("storage blocked")
        }
        const safe = createVoiceController()
        expect(safe.state.autoSpeak).toBe(false)
        expect(() => safe.setAutoSpeak(true)).not.toThrow()
        expect(safe.state.autoSpeak).toBe(true)
      } finally {
        proto.getItem = originalGet
        proto.setItem = originalSet
      }
    } finally {
      try {
        if (previous === null) localStorage.removeItem(AUTO_SPEAK_STORAGE_KEY)
        else localStorage.setItem(AUTO_SPEAK_STORAGE_KEY, previous)
      } catch {}
    }
  })

  test("only newly completed non-empty replies are claimed once; historical messages are skipped", () => {
    const tracker = createAutoSpeakTracker()
    tracker.prime("session-1", ["hist-1", "hist-2"])

    expect(
      tracker.claim({ sessionID: "session-1", messageID: "hist-1", completed: true, text: "Historical reply." }),
    ).toBe(false)
    expect(tracker.claim({ sessionID: "session-1", messageID: "new-1", completed: false, text: "Streaming" })).toBe(
      false,
    )
    expect(tracker.claim({ sessionID: "session-1", messageID: "new-1", completed: true, text: "   " })).toBe(false)
    expect(
      tracker.claim({ sessionID: "session-1", messageID: "new-1", completed: true, text: "New Elena reply." }),
    ).toBe(true)
    expect(tracker.lastSpoken("session-1")).toBe("new-1")
    expect(
      tracker.claim({ sessionID: "session-1", messageID: "new-1", completed: true, text: "New Elena reply." }),
    ).toBe(false)
    expect(
      tracker.claim({ sessionID: "session-1", messageID: "new-2", completed: true, text: "Second new reply." }),
    ).toBe(true)
    expect(tracker.lastSpoken("session-1")).toBe("new-2")

    // Priming a new session marks its pre-existing messages as historical.
    tracker.prime("session-2", ["old-a"])
    expect(tracker.claim({ sessionID: "session-2", messageID: "old-a", completed: true, text: "Old." })).toBe(false)
    // A reply completed while Auto-speak was OFF is ignored if the toggle is enabled later.
    tracker.prime("session-3", [])
    tracker.ignore("session-3", "off-1")
    expect(tracker.claim({ sessionID: "session-3", messageID: "off-1", completed: true, text: "Missed." })).toBe(false)
    expect(tracker.claim({ sessionID: "session-3", messageID: "on-1", completed: true, text: "New." })).toBe(true)
  })

  test("NotAllowedError surfaces a dismissible polite auto-speak notice without crashing", async () => {
    const controller = createVoiceController({
      fetchSpeechAudio: async () => new Blob(["audio"], { type: "audio/wav" }),
      fetchVoiceStatus: async () => ({
        ok: true,
        available: true,
        stt_ready: true,
        tts_ready: true,
        max_upload_bytes: 1024,
        max_speak_chars: 4000,
        voices: [],
      }),
      createAudio: (url) => ({
        src: url,
        onended: null,
        onerror: null,
        currentTime: 0,
        play() {
          const error = new Error("Autoplay blocked")
          error.name = "NotAllowedError"
          return Promise.reject(error)
        },
        pause() {},
      }),
      createObjectURL: () => "blob:blocked",
      revokeObjectURL: () => {},
    })

    const run = controller.speakMessage({
      key: "assistant:msg-new",
      agentId: "director",
      text: "The regulatory strategy is ready.",
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    await run

    expect(controller.state.activeKey).toBeNull()
    expect(controller.state.playbackPhase).toBe("idle")
    expect(controller.state.playbackError).toBe(AUTO_SPEAK_BLOCKED_NOTICE)
    expect(controller.state.autoplayNotice).toBe(AUTO_SPEAK_BLOCKED_NOTICE)
    controller.dismissAutoplayNotice()
    expect(controller.state.autoplayNotice).toBeNull()
  })
})

describe("voice filename and readiness-marker speech safety", () => {
  test("strips READY_FOR_AGENT and parenthetical filenames/paths from spoken text", () => {
    const cleaned = cleanTextForSpeech(
      "Here is the current PIND meeting request — I've opened it in the viewer for you. [[READY_FOR_AGENT]]",
    )
    expect(cleaned).not.toContain("READY_FOR_AGENT")
    expect(cleaned).not.toContain("[[")
    expect(cleaned).toContain("P I N D meeting request")

    const files = normalizeBiotechSpeechText(
      "Opened (`pind_briefing_package.pdf`) and (drafts/pind_meeting_request.pdf) and (briefing_package.md).",
    )
    expect(files).not.toContain("pind_briefing_package")
    expect(files).not.toContain("pind_meeting_request")
    expect(files).not.toContain("briefing_package")
    expect(files).not.toContain(".pdf")
    expect(files).not.toContain(".md")
    expect(files).not.toContain("`")
  })

  test("speaks standalone filenames and paths as plain words without directories or extensions", () => {
    const spoken = normalizeBiotechSpeechText(
      "Open drafts/pind_briefing_package.pdf and regulatory_review_notes.md and data/results.json and summary.csv.",
    )
    expect(spoken).not.toContain("drafts")
    expect(spoken).not.toContain(".pdf")
    expect(spoken).not.toContain(".md")
    expect(spoken).not.toContain(".json")
    expect(spoken).not.toContain(".csv")
    expect(spoken).not.toContain("_")
    expect(spoken).not.toContain("/")
    expect(spoken).toContain("pind briefing package")
    expect(spoken).toContain("regulatory review notes")
    expect(spoken).toContain("results")
    expect(spoken).toContain("summary")
  })

  test("does not split TTS sentences on initials or common abbreviations", () => {
    const text =
      "Project Manager E. Andrew and Dr. Smith reviewed Fig. 2 (e.g., U.S. FDA, Ph.D., et al.) today. Next sentence starts here."
    const spoken = cleanTextForSpeech(text)
    const chunks = splitSpeechChunks(spoken)
    expect(chunks[0]).toContain("E. Andrew")
    expect(chunks[0]).toContain("Dr. Smith")
    expect(chunks[0]).toContain("Fig. 2")
    expect(chunks[0]).toContain("et al.) today.")
    expect(chunks[0]).not.toContain("Next sentence")
    expect(chunks[1]).toBe("Next sentence starts here.")
    const initialsChunks = splitSpeechChunks("Authors J. R. Smith and Ms. Jones met St. Louis today. Next.")
    expect(initialsChunks[0]).toContain("J. R. Smith")
    expect(initialsChunks[0]).toContain("Ms. Jones")
    expect(initialsChunks[0]).toContain("St. Louis today.")
    expect(initialsChunks[0]).not.toContain("Next.")
  })
})

describe("voice TTS strips Team Meeting control tags", () => {
  test("never speaks FACT, OPEN, DECISION, ACTION, NEXT_SPEAKER, or other internal directives", () => {
    const cleaned = cleanTextForSpeech(
      [
        "Let's lock the CMC plan first.",
        "FACT: CMC is Phase 1",
        "OPEN: Stability package",
        "DECISION: Use Module 3",
        "ACTION: Confirm stability summary",
        "NEXT_SPEAKER: none",
      ].join("\n"),
    )
    expect(cleaned).not.toContain("FACT:")
    expect(cleaned).not.toContain("OPEN:")
    expect(cleaned).not.toContain("DECISION:")
    expect(cleaned).not.toContain("ACTION:")
    expect(cleaned).not.toContain("NEXT_SPEAKER")
    expect(cleaned).toBe("Let's lock the C M C plan first.")

    const inline = cleanTextForSpeech(
      "Thanks, that helps. fact: CMC is Phase 1 next_speaker: sophie-reg",
    )
    expect(inline).not.toMatch(/fact:|next_speaker:|sophie-reg/i)
    expect(inline).toContain("Thanks, that helps.")

    const audit = cleanTextForSpeech("I've opened the Audit Trail panel for you. [[OPEN_AUDIT]]")
    expect(audit).not.toContain("OPEN_AUDIT")
    expect(audit).not.toContain("[[")
    expect(audit).toContain("Audit Trail panel")
  })
})

describe("voice transcription prompt and noise filter", () => {
  test("builds a concise biotech vocabulary prompt with meeting context and active team names", () => {
    const prompt = buildVoiceTranscriptionPrompt({
      topic: "PIND 172578 CMC review",
      agenda: "Review Roche process yields and PEGylation",
      teamMembers: ["Elena", "Marcus", "Sophie"],
    })
    for (const term of [
      "Roche",
      "PEG-IGF-1",
      "PEGylation",
      "E. coli",
      "solubilisation",
      "refolding",
      "purification",
      "PIND",
      "IND",
      "NDA",
      "505(b)(2)",
      "DMD",
      "Testosterone Cypionate",
      "CMC",
      "PK/PD",
      "eCTD",
      "FDA",
      "EMA",
      "Sarcomed AB",
      "PIND 172578 CMC review",
      "Review Roche process yields and PEGylation",
      "Elena, Marcus, Sophie",
    ]) {
      expect(prompt).toContain(term)
    }
    expect(buildVoiceTranscriptionPrompt({ topic: "x".repeat(5000) }).length).toBeLessThanOrEqual(1200)
  })

  test("filters empty, punctuation-only, and short-clip Whisper hallucination noise", () => {
    expect(filterVoiceTranscript("")).toBe("")
    expect(filterVoiceTranscript("... !!!")).toBe("")
    expect(filterVoiceTranscript("WOOO!", { durationSec: 0.8 })).toBe("")
    expect(filterVoiceTranscript("woo", { durationSec: 1.2 })).toBe("")
    expect(filterVoiceTranscript("Thank you.", { durationSec: 1.5 })).toBe("")
    expect(filterVoiceTranscript("Thanks for watching.", { durationSec: 2 })).toBe("")
    expect(filterVoiceTranscript("Bye.", { durationSec: 0.6 })).toBe("")
    expect(filterVoiceTranscript("you", { durationSec: 1 })).toBe("")
    expect(
      filterVoiceTranscript("PIND 172578 nonclinical bridging gap", { durationSec: 1.2 }),
    ).toBe("PIND 172578 nonclinical bridging gap")
    // A long enough clip is not treated as a short noise hallucination.
    expect(filterVoiceTranscript("Thank you.", { durationSec: 9 })).toBe("Thank you.")
  })

  test("Auto-send defaults ON and persists the toggle safely", () => {
    const previous = localStorage.getItem(AUTO_SEND_STORAGE_KEY)
    try {
      localStorage.removeItem(AUTO_SEND_STORAGE_KEY)
      const controller = createVoiceController()
      expect(controller.state.autoSend).toBe(true)
      controller.setAutoSend(false)
      expect(controller.state.autoSend).toBe(false)
      expect(localStorage.getItem(AUTO_SEND_STORAGE_KEY)).toBe("false")
      const second = createVoiceController()
      expect(second.state.autoSend).toBe(false)
      setAutoSend(true)
      expect(autoSend()).toBe(true)
      expect(localStorage.getItem(AUTO_SEND_STORAGE_KEY)).toBe("true")
    } finally {
      if (previous === null) localStorage.removeItem(AUTO_SEND_STORAGE_KEY)
      else localStorage.setItem(AUTO_SEND_STORAGE_KEY, previous)
    }
  })
})

describe("VT4.11 TTS script cleanup, No. normalization, and streaming sentences", () => {
  test("strips Japanese and other non-Latin scripts, normalizes No., and strips WRAP_UP_PLAN", () => {
    const cleaned = cleanTextForSpeech(
      "Somazon (ソマゾン) 10 mg — approval No. 20600AMZ01434000 [[WRAP_UP_PLAN]]",
    )
    expect(cleaned).not.toMatch(/[ソマゾン]/)
    expect(cleaned).not.toContain("japanese letter")
    expect(cleaned).not.toContain("WRAP_UP_PLAN")
    expect(cleaned).not.toContain("[[")
    expect(cleaned).toContain("Somazon 10 mg")
    expect(cleaned).toContain("approval number 20600AMZ01434000")
    expect(cleaned).not.toContain("No.")

    const inline = normalizeBiotechSpeechText(
      "Drug 中文 name (中文 gloss) and Русский text (عربي) plus 한국어.",
    )
    expect(inline).not.toMatch(/[中文Русскийعربي한국어]/)
    expect(inline).not.toContain("()")
    expect(inline).toContain("Drug")
    expect(inline).toContain("name and")
    expect(inline).toContain("text")
  })

  test("extracts complete streaming sentences with abbreviation safety", () => {
    expect(splitCompletedSpeechSentences("First sentence. Second sentence.")).toEqual({
      sentences: ["First sentence.", "Second sentence."],
      remainder: "",
    })
    expect(splitCompletedSpeechSentences("First sentence. Second")).toEqual({
      sentences: ["First sentence."],
      remainder: "Second",
    })
    expect(splitCompletedSpeechSentences("Dr. Smith is here. Next")).toEqual({
      sentences: ["Dr. Smith is here."],
      remainder: "Next",
    })
    expect(splitCompletedSpeechSentences("I think we")).toEqual({
      sentences: [],
      remainder: "I think we",
    })
  })
})
