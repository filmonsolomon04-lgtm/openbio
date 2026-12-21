import { describe, expect, test } from "bun:test"
import { cleanTextForSpeech, splitSpeechChunks } from "./voice-client"
import {
  AUTO_SPEAK_BLOCKED_NOTICE,
  AUTO_SPEAK_STORAGE_KEY,
  autoSpeak,
  autoSpeakAgentIdFor,
  createAutoSpeakTracker,
  createVoiceController,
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

    expect(cleaned).toContain("PIND 172578")
    expect(cleaned).toContain("505(b)(2)")
    expect(cleaned).toContain("AUC")
    expect(cleaned).toContain("FDA guidance")
    expect(cleaned).toContain("Final note with old wording.")
    expect(cleaned).not.toContain("https://")
    expect(cleaned).not.toContain("**")
    expect(cleaned).not.toContain("`")
    expect(cleaned).not.toContain("#")
    expect(cleaned).not.toContain("const ignored")
    expect(cleaned).not.toContain("---")
    expect(cleaned).not.toMatch(/\s{2,}/)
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
    expect(cleaned).toBe("The clinical protocol requires a pre-IND meeting with FDA.")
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
