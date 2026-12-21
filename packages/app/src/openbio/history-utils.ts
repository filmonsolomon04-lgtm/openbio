import { pathKey } from "@/utils/path-key"

export type HistoryScope = "all" | "current"

export type HistorySessionLike = {
  session: {
    id: string
    title?: string
    directory?: string
    time: {
      created: number
      updated?: number
    }
  }
  project?: {
    id?: string
    name?: string
    worktree?: string
    sandboxes?: string[]
  } | null
  projectName: string
}

export type HistoryGroup<T extends HistorySessionLike = HistorySessionLike> = {
  id: "today" | "yesterday" | "older"
  title: "Today" | "Yesterday" | "Older"
  sessions: T[]
}

export function historySessionTime(record: HistorySessionLike) {
  return record.session.time.updated ?? record.session.time.created
}

export function filterHistorySessions<T extends HistorySessionLike>(
  records: readonly T[],
  input: {
    query: string
    scope: HistoryScope
    currentProjectID?: string
    currentDirectory?: string
  },
) {
  const query = input.query.trim().toLowerCase()
  const current = input.currentDirectory ? pathKey(input.currentDirectory) : undefined
  return records.filter((record) => {
    if (input.scope === "current") {
      const matchesProjectID = !!input.currentProjectID && record.project?.id === input.currentProjectID
      const matchesDirectory =
        !!current &&
        (pathKey(record.session.directory ?? "") === current ||
          pathKey(record.project?.worktree ?? "") === current ||
          !!record.project?.sandboxes?.some((sandbox) => pathKey(sandbox) === current))
      if (!matchesProjectID && !matchesDirectory) return false
    }
    if (!query) return true
    const title = (record.session.title ?? "").toLowerCase()
    const project = `${record.projectName} ${record.project?.name ?? ""}`.toLowerCase()
    return title.includes(query) || project.includes(query)
  })
}

export function groupHistorySessions<T extends HistorySessionLike>(
  records: readonly T[],
  now: Date = new Date(),
): HistoryGroup<T>[] {
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const startYesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime()
  const groups: Record<HistoryGroup<T>["id"], HistoryGroup<T>> = {
    today: { id: "today", title: "Today", sessions: [] },
    yesterday: { id: "yesterday", title: "Yesterday", sessions: [] },
    older: { id: "older", title: "Older", sessions: [] },
  }

  const sorted = [...records].sort((a, b) => {
    const byTime = historySessionTime(b) - historySessionTime(a)
    if (byTime !== 0) return byTime
    return a.session.id < b.session.id ? -1 : a.session.id > b.session.id ? 1 : 0
  })

  for (const record of sorted) {
    const time = historySessionTime(record)
    if (time >= startToday) groups.today.sessions.push(record)
    else if (time >= startYesterday) groups.yesterday.sessions.push(record)
    else groups.older.sessions.push(record)
  }

  return [groups.today, groups.yesterday, groups.older].filter((group) => group.sessions.length > 0)
}
