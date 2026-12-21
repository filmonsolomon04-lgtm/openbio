import { describe, expect, test } from "bun:test"
import { filterHistorySessions, groupHistorySessions, type HistorySessionLike } from "./history-utils"

function record(input: {
  id: string
  title?: string
  projectID: string
  projectName: string
  directory: string
  updated: number
  created?: number
}): HistorySessionLike {
  return {
    session: {
      id: input.id,
      title: input.title,
      directory: input.directory,
      time: {
        created: input.created ?? input.updated,
        updated: input.updated,
      },
    },
    project: {
      id: input.projectID,
      name: input.projectName,
      worktree: input.directory,
    },
    projectName: input.projectName,
  }
}

const now = new Date(2026, 11, 21, 12, 0, 0)
const todayLate = new Date(2026, 11, 21, 11, 30, 0).getTime()
const todayEarly = new Date(2026, 11, 21, 0, 5, 0).getTime()
const yesterday = new Date(2026, 11, 20, 23, 55, 0).getTime()
const olderA = new Date(2026, 11, 19, 15, 0, 0).getTime()
const olderB = new Date(2026, 11, 10, 9, 0, 0).getTime()

const records = [
  record({
    id: "ses_today_early",
    title: "Shared Manufacturing Dossier",
    projectID: "project-alpha",
    projectName: "Alpha Program",
    directory: "/workspace/alpha",
    updated: todayEarly,
  }),
  record({
    id: "ses_older_a",
    title: "Older Alpha note",
    projectID: "project-alpha",
    projectName: "Alpha Program",
    directory: "/workspace/alpha",
    updated: olderA,
  }),
  record({
    id: "ses_today_late",
    title: "FDA pre-IND strategy",
    projectID: "project-beta",
    projectName: "Beta Program",
    directory: "/workspace/beta",
    updated: todayLate,
  }),
  record({
    id: "ses_yesterday",
    title: "Biostatistics SAP review",
    projectID: "project-beta",
    projectName: "Beta Program",
    directory: "/workspace/beta",
    updated: yesterday,
  }),
  record({
    id: "ses_older_b",
    title: "Old Beta archive",
    projectID: "project-beta",
    projectName: "Beta Program",
    directory: "/workspace/beta",
    updated: olderB,
  }),
]

describe("OpenBio history utilities", () => {
  test("groups sessions into Today, Yesterday, and Older with newest-first ordering", () => {
    const groups = groupHistorySessions(records, now)
    expect(groups.map((group) => group.title)).toEqual(["Today", "Yesterday", "Older"])
    expect(groups[0]?.sessions.map((item) => item.session.id)).toEqual(["ses_today_late", "ses_today_early"])
    expect(groups[1]?.sessions.map((item) => item.session.id)).toEqual(["ses_yesterday"])
    expect(groups[2]?.sessions.map((item) => item.session.id)).toEqual(["ses_older_a", "ses_older_b"])
  })

  test("omits empty time groups", () => {
    const groups = groupHistorySessions([records[2]!], now)
    expect(groups.map((group) => group.title)).toEqual(["Today"])
    expect(groups[0]?.sessions.map((item) => item.session.id)).toEqual(["ses_today_late"])
  })

  test("filters case-insensitively by session title and project name", () => {
    expect(
      filterHistorySessions(records, { query: "pre-ind", scope: "all" }).map((item) => item.session.id),
    ).toEqual(["ses_today_late"])
    expect(
      filterHistorySessions(records, { query: "ALPHA PROGRAM", scope: "all" }).map((item) => item.session.id),
    ).toEqual(["ses_today_early", "ses_older_a"])
    expect(filterHistorySessions(records, { query: "no-such-session", scope: "all" })).toEqual([])
  })

  test("filters by Current project vs All projects scope", () => {
    const all = filterHistorySessions(records, {
      query: "",
      scope: "all",
      currentProjectID: "project-alpha",
      currentDirectory: "/workspace/alpha",
    })
    expect(all).toHaveLength(5)

    const current = filterHistorySessions(records, {
      query: "",
      scope: "current",
      currentProjectID: "project-alpha",
      currentDirectory: "/workspace/alpha",
    })
    expect(current.map((item) => item.session.id)).toEqual(["ses_today_early", "ses_older_a"])

    const byDirectory = filterHistorySessions(records, {
      query: "",
      scope: "current",
      currentDirectory: "/workspace/beta/",
    })
    expect(byDirectory.map((item) => item.session.id)).toEqual([
      "ses_today_late",
      "ses_yesterday",
      "ses_older_b",
    ])
  })
})
