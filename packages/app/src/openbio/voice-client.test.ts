import { describe, expect, test } from "bun:test"
import { cleanTextForSpeech, splitSpeechChunks } from "./voice-client"
import { createVoiceController, type SpeechAudioElement } from "./voice-state"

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
