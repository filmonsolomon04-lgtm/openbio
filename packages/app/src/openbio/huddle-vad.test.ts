import { describe, expect, test } from "bun:test"
import {
  DEFAULT_VAD_CONFIG,
  createVadDetector,
  evaluateVadLevel,
  type VadEvent,
} from "./huddle-vad"

describe("evaluateVadLevel", () => {
  test("compares clamped RMS against the speech threshold", () => {
    expect(DEFAULT_VAD_CONFIG).toEqual({
      speechThreshold: 0.025,
      minSpeechMs: 400,
      silenceMs: 1500,
      shortSpeechThresholdMs: 1200,
      shortSpeechSilenceMs: 2200,
      maxUtteranceMs: 45000,
    })
    expect(evaluateVadLevel(0)).toEqual({ level: 0, isSpeech: false })
    expect(evaluateVadLevel(0.0249)).toEqual({ level: 0.0249, isSpeech: false })
    expect(evaluateVadLevel(0.025)).toEqual({ level: 0.025, isSpeech: true })
    expect(evaluateVadLevel(0.4)).toEqual({ level: 0.4, isSpeech: true })
    expect(evaluateVadLevel(2)).toEqual({ level: 1, isSpeech: true })
    expect(evaluateVadLevel(-0.2)).toEqual({ level: 0, isSpeech: false })
    expect(evaluateVadLevel(Number.NaN)).toEqual({ level: 0, isSpeech: false })
    expect(evaluateVadLevel(0.03, { speechThreshold: 0.05 })).toEqual({ level: 0.03, isSpeech: false })
  })
})

describe("createVadDetector", () => {
  test("ignores ambient noise while listening", () => {
    const events: VadEvent[] = []
    const detector = createVadDetector({}, (event) => events.push(event))
    expect(detector.getState()).toBe("off")
    detector.startListening()
    expect(detector.getState()).toBe("listening")

    for (let time = 0; time <= 3200; time += 100) {
      expect(detector.processLevel(0.01, time)).toEqual([])
      expect(detector.getState()).toBe("listening")
    }
    expect(events).toEqual([])
    detector.stop()
    expect(detector.getState()).toBe("off")
  })

  test("discards a short spike shorter than minSpeechMs instead of uploading it", () => {
    const events: VadEvent[] = []
    const detector = createVadDetector({}, (event) => events.push(event))
    detector.startListening()

    expect(detector.processLevel(0.2, 0).map((event) => event.type)).toEqual(["startCapture"])
    expect(detector.getState()).toBe("hearing")
    detector.processLevel(0.2, 100)
    detector.processLevel(0.01, 200)

    // A very short utterance uses the forgiving 2200 ms silence window before discard.
    expect(detector.processLevel(0, 1600)).toEqual([])
    const discarded = detector.processLevel(0, 2300)
    expect(discarded).toEqual([
      { type: "discardCapture", reason: "too-short", speechMs: 200, durationMs: 2300 },
    ])
    expect(detector.getState()).toBe("listening")
    expect(events.map((event) => event.type)).toEqual(["startCapture", "discardCapture"])

    // A second valid utterance still works after a discarded noise spike.
    expect(detector.processLevel(0.2, 3000).map((event) => event.type)).toEqual(["startCapture"])
    expect(detector.getState()).toBe("hearing")
  })

  test("uses adaptive silence: short pauses wait ~2.2s while full sentences commit at ~1.5s", () => {
    const shortEvents: VadEvent[] = []
    const shortDetector = createVadDetector({}, (event) => shortEvents.push(event))
    shortDetector.startListening()
    expect(shortDetector.processLevel(0.2, 0).map((event) => event.type)).toEqual(["startCapture"])
    shortDetector.processLevel(0.2, 300)
    expect(shortDetector.processLevel(0.01, 500)).toEqual([])
    expect(shortDetector.processLevel(0.01, 2400)).toEqual([])
    expect(shortDetector.getState()).toBe("hearing")
    const shortCommitted = shortDetector.processLevel(0, 2500)
    expect(shortCommitted).toEqual([
      { type: "commitCapture", reason: "silence", speechMs: 500, durationMs: 2500 },
    ])
    expect(shortDetector.getState()).toBe("transcribing")
    expect(shortEvents.map((event) => event.type)).toEqual(["startCapture", "commitCapture"])

    const events: VadEvent[] = []
    const detector = createVadDetector({}, (event) => events.push(event))
    detector.startListening()
    expect(detector.processLevel(0.2, 0).map((event) => event.type)).toEqual(["startCapture"])
    for (let time = 200; time <= 1200; time += 200) detector.processLevel(0.2, time)
    expect(detector.processLevel(0.01, 1300)).toEqual([])
    expect(detector.processLevel(0.01, 2000)).toEqual([])
    expect(detector.getState()).toBe("hearing")
    const committed = detector.processLevel(0, 2700)
    expect(committed).toEqual([
      { type: "commitCapture", reason: "silence", speechMs: 1300, durationMs: 2700 },
    ])
    expect(detector.getState()).toBe("transcribing")
    expect(events.map((event) => event.type)).toEqual(["startCapture", "commitCapture"])
  })

  test("commits a continuous utterance cleanly at the max-duration cap", () => {
    const events: VadEvent[] = []
    const detector = createVadDetector({}, (event) => events.push(event))
    detector.startListening()

    for (let time = 0; time < DEFAULT_VAD_CONFIG.maxUtteranceMs; time += 100) {
      expect(detector.processLevel(0.2, time).length).toBe(time === 0 ? 1 : 0)
    }
    expect(detector.getState()).toBe("hearing")

    const committed = detector.processLevel(0.2, DEFAULT_VAD_CONFIG.maxUtteranceMs)
    expect(committed).toEqual([
      { type: "commitCapture", reason: "max-duration", speechMs: 45000, durationMs: 45000 },
    ])
    expect(detector.getState()).toBe("transcribing")
    expect(events.map((event) => event.type)).toEqual(["startCapture", "commitCapture"])
  })

  test("pauseForAi discards partial capture, suppresses echo, and resumeListening re-arms cleanly", () => {
    const events: VadEvent[] = []
    const detector = createVadDetector({}, (event) => events.push(event))
    detector.startListening()

    expect(detector.processLevel(0.2, 0).map((event) => event.type)).toEqual(["startCapture"])
    detector.processLevel(0.2, 100)
    expect(detector.getState()).toBe("hearing")

    expect(detector.pauseForAi()).toEqual([
      { type: "discardCapture", reason: "paused", speechMs: 100, durationMs: 100 },
    ])
    expect(detector.getState()).toBe("paused_for_ai")

    // Specialist speech/echo is fully ignored while paused.
    expect(detector.processLevel(0.9, 200)).toEqual([])
    expect(detector.processLevel(0.9, 500)).toEqual([])
    expect(detector.processLevel(0.9, 2000)).toEqual([])
    expect(detector.getState()).toBe("paused_for_ai")

    detector.resumeListening()
    expect(detector.getState()).toBe("listening")
    expect(detector.processLevel(0.2, 3000).map((event) => event.type)).toEqual(["startCapture"])
    expect(detector.getState()).toBe("hearing")
    expect(events.map((event) => event.type)).toEqual([
      "startCapture",
      "discardCapture",
      "startCapture",
    ])

    // Pausing while listening suppresses capture without emitting a discard.
    const idle = createVadDetector()
    idle.startListening()
    expect(idle.pauseForAi()).toEqual([])
    expect(idle.getState()).toBe("paused_for_ai")
    expect(idle.processLevel(0.5, 100)).toEqual([])
    idle.resumeListening()
    expect(idle.processLevel(0.5, 200).map((event) => event.type)).toEqual(["startCapture"])
  })

  test("supports custom thresholds and ignores levels while off or transcribing", () => {
    const detector = createVadDetector({
      speechThreshold: 0.1,
      minSpeechMs: 200,
      silenceMs: 500,
      shortSpeechThresholdMs: 0,
    })
    expect(detector.processLevel(0.5, 0)).toEqual([])
    detector.startListening()
    expect(detector.processLevel(0.08, 0)).toEqual([])
    expect(detector.processLevel(0.2, 100).map((event) => event.type)).toEqual(["startCapture"])
    detector.processLevel(0.2, 300)
    expect(detector.processLevel(0, 400)).toEqual([])
    expect(detector.processLevel(0, 900).map((event) => event.type)).toEqual(["commitCapture"])
    expect(detector.getState()).toBe("transcribing")
    expect(detector.processLevel(0.9, 1000)).toEqual([])
    detector.resumeListening()
    expect(detector.processLevel(0.9, 1100).map((event) => event.type)).toEqual(["startCapture"])
    detector.stop()
    expect(detector.processLevel(0.9, 1200)).toEqual([])
  })
})
