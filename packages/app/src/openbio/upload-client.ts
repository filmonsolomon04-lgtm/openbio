export const UPLOAD_ACCEPT =
  ".pdf,.md,.txt,.docx,.doc,.xlsx,.xls,.csv,.pptx,.png,.jpg,.jpeg,.json,.yaml,.yml,.tex,.rtf"

export const MAX_UPLOAD_FILES = 20
export const MAX_UPLOAD_FILE_BYTES = 50 * 1024 * 1024

export type WorkspaceUploadItem = {
  originalName: string
  savedPath: string
  size: number
}

export type WorkspaceUploadResult = {
  ok: true
  uploaded: WorkspaceUploadItem[]
}

export class UploadApiError extends Error {
  status: number
  code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = "UploadApiError"
    this.status = status
    this.code = code
  }
}

export async function uploadWorkspaceFiles(input: {
  directory: string
  files: readonly File[]
  subdir?: string
  signal?: AbortSignal
}): Promise<WorkspaceUploadResult> {
  if (!input.directory) throw new UploadApiError(400, "invalid_workspace", "Workspace directory is required")
  if (input.files.length === 0) throw new UploadApiError(400, "no_files", "Choose at least one file to upload")
  if (input.files.length > MAX_UPLOAD_FILES) {
    throw new UploadApiError(400, "too_many_files", `At most ${MAX_UPLOAD_FILES} files can be uploaded at once`)
  }
  for (const file of input.files) {
    if (file.size > MAX_UPLOAD_FILE_BYTES) {
      throw new UploadApiError(413, "file_too_large", `${file.name} exceeds the 50 MB upload limit`)
    }
  }

  const form = new FormData()
  form.set("dir", input.directory)
  if (input.subdir !== undefined && input.subdir !== "") form.set("subdir", input.subdir)
  for (const file of input.files) form.append("files", file, file.name)

  let response: Response
  try {
    response = await fetch("/api/openbio/upload", {
      method: "POST",
      credentials: "include",
      headers: { "X-OpenBio-Upload": "1" },
      body: form,
      signal: input.signal,
    })
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error
    throw new UploadApiError(0, "network_error", error instanceof Error ? error.message : "Upload failed")
  }

  let body: Record<string, unknown> | undefined
  try {
    const parsed: unknown = await response.json()
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>
  } catch {
    body = undefined
  }
  if (!response.ok) {
    const code = typeof body?.error === "string" ? body.error : `http_${response.status}`
    const message =
      typeof body?.message === "string"
        ? body.message
        : response.statusText || `Upload failed (${response.status})`
    throw new UploadApiError(response.status, code, message)
  }
  const uploaded = Array.isArray(body?.uploaded) ? (body.uploaded as WorkspaceUploadItem[]) : []
  if (uploaded.length === 0) {
    throw new UploadApiError(500, "invalid_response", "Upload completed without saved files")
  }
  return { ok: true, uploaded }
}

export function formatUploadResult(uploaded: readonly WorkspaceUploadItem[]) {
  const names = uploaded.map((item) => item.savedPath).join(", ")
  const count = uploaded.length
  const title = count === 1 ? "Uploaded 1 file to workspace" : `Uploaded ${count} files to workspace`
  return names ? `${title}: ${names}` : title
}
