import { createSignal, Show } from "solid-js"
import { ButtonV2 } from "@opencode-ai/ui/v2/button-v2"
import { useFile } from "@/context/file"
import { useSDK } from "@/context/sdk"
import { showToast } from "@/utils/toast"
import { formatUploadResult, UPLOAD_ACCEPT, uploadWorkspaceFiles } from "./upload-client"

export function OpenBioUploadButton(props: { disabled?: boolean }) {
  const sdk = useSDK()
  const file = useFile()
  const [uploading, setUploading] = createSignal(false)
  const [status, setStatus] = createSignal("")
  let input: HTMLInputElement | undefined

  const refreshDirectories = (savedPaths: readonly string[]) => {
    const directories = new Set<string>([""])
    for (const savedPath of savedPaths) {
      const parts = savedPath.split("/")
      parts.pop()
      while (parts.length > 0) {
        const directory = parts.join("/")
        if (directory) directories.add(directory)
        parts.pop()
      }
    }
    for (const directory of directories) {
      void file.tree.refresh(directory)
    }
  }

  const onChange = async (event: Event) => {
    const target = event.currentTarget as HTMLInputElement
    const selected = [...(target.files ?? [])]
    target.value = ""
    if (selected.length === 0) return
    setUploading(true)
    setStatus(selected.length === 1 ? "Uploading 1 file…" : `Uploading ${selected.length} files…`)
    try {
      const result = await uploadWorkspaceFiles({ directory: sdk().directory, files: selected })
      const message = formatUploadResult(result.uploaded)
      setStatus(message)
      showToast({ variant: "success", title: message })
      refreshDirectories(result.uploaded.map((item) => item.savedPath))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      setStatus(`Upload failed: ${message}`)
      showToast({ variant: "error", title: "Upload failed", description: message })
    } finally {
      setUploading(false)
    }
  }

  return (
    <span class="inline-flex min-w-0 items-center gap-2" data-component="openbio-upload">
      <input
        ref={input}
        type="file"
        multiple
        accept={UPLOAD_ACCEPT}
        class="hidden"
        data-action="openbio-upload-input"
        onChange={onChange}
      />
      <ButtonV2
        data-action="openbio-upload-files"
        type="button"
        variant="ghost-muted"
        size="normal"
        icon="plus"
        disabled={uploading() || props.disabled}
        onClick={() => input?.click()}
      >
        {uploading() ? "Uploading…" : "Upload Files"}
      </ButtonV2>
      <Show when={status()}>
        <span
          class="max-w-[220px] truncate text-[11px] text-v2-text-text-muted"
          data-action="openbio-upload-status"
          role="status"
          title={status()}
        >
          {status()}
        </span>
      </Show>
    </span>
  )
}
