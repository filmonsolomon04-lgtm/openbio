import path from "node:path";
import fs from "node:fs";
import {
  readVoiceRegistry,
  VoiceRequestError,
  VoiceUnavailableError,
  voiceWorker,
  type VoiceAgent,
} from "./voice/worker-client";
import { DocServiceError, listWorkspaceDocs, readWorkspaceRaw } from "./doc/doc-service";
import {
  captureAuditSnapshot,
  listAuditEntries,
  recordAuditEntry,
  type AuditChangeInput,
} from "./audit/audit-service";
import {
  MAX_UPLOAD_FILE_BYTES,
  MAX_UPLOAD_FILES,
  saveWorkspaceUploads,
  UploadServiceError,
} from "./upload/upload-service";

const distDir = path.resolve(import.meta.dir, "../packages/app/dist");
const pwFile =
  process.env.OPENBIO_PASSWORD_FILE ||
  path.join(process.env.HOME || "", "Projects/openbio-workspace/.openbio-password");
const password = (process.env.OPENCODE_SERVER_PASSWORD || "").trim() || fs.readFileSync(pwFile, "utf8").trim();
const username = (process.env.OPENCODE_SERVER_USERNAME || "opencode").trim() || "opencode";
const expectedAuth = "Basic " + Buffer.from(`${username}:${password}`).toString("base64");
const backend = "http://127.0.0.1:4096";
const bindHost = (process.env.OPENBIO_BIND_HOST || "127.0.0.1").trim() || "127.0.0.1";

const localAllowedOrigins = new Set(["http://127.0.0.1:4444", "http://localhost:4444"]);

function normalizeOrigin(raw: string): string | undefined {
  const value = raw.trim();
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

const publicAllowedOrigins = new Set(
  (process.env.OPENBIO_PUBLIC_ORIGINS || "")
    .split(",")
    .map(normalizeOrigin)
    .filter((origin): origin is string => Boolean(origin)),
);

function isAllowedOrigin(origin: string | null, host?: string | null): boolean {
  if (!origin) return true;
  if (localAllowedOrigins.has(origin)) return true;
  if (publicAllowedOrigins.has(origin)) return true;
  if (host) {
    try {
      if (new URL(origin).host === host) return true;
    } catch {
      return false;
    }
  }
  return false;
}

function positiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.floor(value);
}

const maxSpeakChars = positiveIntEnv("OPENBIO_VOICE_MAX_SPEAK_CHARS", 4000);
const maxUploadBytes = positiveIntEnv("OPENBIO_VOICE_MAX_UPLOAD_BYTES", 150 * 1024 * 1024);

const allowedAudioExtensions = new Set([".wav", ".mp3", ".m4a", ".mp4", ".webm", ".ogg"]);
const audioContentTypes: Record<string, string> = {
  "audio/wav": ".wav",
  "audio/x-wav": ".wav",
  "audio/mpeg": ".mp3",
  "audio/mp3": ".mp3",
  "audio/mp4": ".m4a",
  "audio/m4a": ".m4a",
  "audio/x-m4a": ".m4a",
  "audio/webm": ".webm",
  "audio/ogg": ".ogg",
  "video/mp4": ".mp4",
};

function jsonResponse(body: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

function normalizeContentType(value: string | null): string {
  return (value || "").split(";")[0]?.trim().toLowerCase() || "";
}

function voiceErrorResponse(error: unknown): Response {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof VoiceUnavailableError) {
    return jsonResponse({ ok: false, error: message }, 503);
  }
  if (error instanceof VoiceRequestError) {
    return jsonResponse({ ok: false, error: message }, 400);
  }
  return jsonResponse({ ok: false, error: message }, 500);
}

function docErrorResponse(error: unknown): Response {
  if (error instanceof DocServiceError) {
    return jsonResponse({ ...error.details, error: error.code, message: error.message }, error.status);
  }
  const message = error instanceof Error ? error.message : String(error);
  return jsonResponse({ error: "internal_error", message }, 500);
}

function uploadErrorResponse(error: unknown): Response {
  if (error instanceof UploadServiceError) {
    return jsonResponse(
      { ok: false, ...error.details, error: error.code, message: error.message },
      error.status,
    );
  }
  const message = error instanceof Error ? error.message : String(error);
  return jsonResponse({ ok: false, error: "internal_error", message }, 500);
}

const maxUploadRequestBytes =
  MAX_UPLOAD_FILES * MAX_UPLOAD_FILE_BYTES + 10 * 1024 * 1024;

async function handleUploadRequest(req: Request): Promise<Response> {
  const lengthHeader = req.headers.get("content-length");
  if (lengthHeader) {
    const declared = Number(lengthHeader);
    if (Number.isFinite(declared) && declared > maxUploadRequestBytes) {
      return jsonResponse(
        { ok: false, error: "request_too_large", message: "Upload request is too large" },
        413,
      );
    }
  }

  const contentType = req.headers.get("content-type") || "";
  if (normalizeContentType(contentType) !== "multipart/form-data") {
    return jsonResponse(
      { ok: false, error: "invalid_content_type", message: "multipart/form-data is required" },
      400,
    );
  }

  let raw: Uint8Array;
  try {
    raw = new Uint8Array(await req.arrayBuffer());
  } catch {
    return jsonResponse({ ok: false, error: "invalid_body", message: "Unable to read request body" }, 400);
  }
  if (raw.byteLength > maxUploadRequestBytes) {
    return jsonResponse(
      { ok: false, error: "request_too_large", message: "Upload request is too large" },
      413,
    );
  }

  let form: FormData;
  try {
    const formRequest = new Request("http://127.0.0.1:4444/api/openbio/upload", {
      method: "POST",
      headers: { "content-type": contentType },
      body: raw,
    });
    form = await formRequest.formData();
  } catch {
    return jsonResponse(
      { ok: false, error: "invalid_multipart", message: "Invalid multipart form data" },
      400,
    );
  }

  const dir = form.get("dir");
  if (typeof dir !== "string") {
    return jsonResponse(
      { ok: false, error: "invalid_workspace", message: "multipart field 'dir' is required" },
      400,
    );
  }
  const subdir = form.get("subdir");
  if (subdir !== null && subdir !== undefined && typeof subdir !== "string") {
    return jsonResponse(
      { ok: false, error: "invalid_subdir", message: "multipart field 'subdir' must be a string" },
      400,
    );
  }

  const entries = form.getAll("files");
  if (entries.length === 0) {
    return jsonResponse(
      { ok: false, error: "no_files", message: "multipart field 'files' requires at least one file" },
      400,
    );
  }
  if (entries.length > MAX_UPLOAD_FILES) {
    return jsonResponse(
      { ok: false, error: "too_many_files", message: `At most ${MAX_UPLOAD_FILES} files are allowed` },
      400,
    );
  }

  const files: Array<{ name: string; data: Uint8Array }> = [];
  for (const entry of entries) {
    if (!entry || typeof entry === "string" || typeof entry.arrayBuffer !== "function") {
      return jsonResponse(
        { ok: false, error: "invalid_file", message: "multipart field 'files' must contain files" },
        400,
      );
    }
    if (entry.size > MAX_UPLOAD_FILE_BYTES) {
      return jsonResponse(
        {
          ok: false,
          error: "file_too_large",
          message: `File exceeds maximum size of ${MAX_UPLOAD_FILE_BYTES} bytes`,
        },
        413,
      );
    }
    const data = new Uint8Array(await entry.arrayBuffer());
    if (data.byteLength > MAX_UPLOAD_FILE_BYTES) {
      return jsonResponse(
        {
          ok: false,
          error: "file_too_large",
          message: `File exceeds maximum size of ${MAX_UPLOAD_FILE_BYTES} bytes`,
        },
        413,
      );
    }
    files.push({ name: entry.name, data });
  }

  try {
    const result = saveWorkspaceUploads({ dir, subdir: typeof subdir === "string" ? subdir : "", files });
    return jsonResponse({ ok: true, uploaded: result.uploaded });
  } catch (error) {
    return uploadErrorResponse(error);
  }
}

function docRawFilename(filePath: string): string {
  const name = path.basename(filePath);
  return name.replace(/["\\\r\n]/g, "_") || "document";
}

const DOC_READ_ONLY_MESSAGE = "Document viewer is strictly read-only; edits must be executed by Agent.";

function docReadOnlyResponse(): Response {
  return jsonResponse({ error: "read_only", message: DOC_READ_ONLY_MESSAGE }, 405);
}

const AUDIT_APPEND_ONLY_MESSAGE =
  "Audit trail is strictly append-only and cannot be modified or deleted.";

function auditAppendOnlyResponse(): Response {
  return jsonResponse({ error: "append_only", message: AUDIT_APPEND_ONLY_MESSAGE }, 405, {
    Allow: "GET, POST",
  });
}

async function handleVoiceStatus(): Promise<Response> {
  const status = await voiceWorker.getStatus();
  let voices: Array<Pick<VoiceAgent, "id" | "voice" | "lang" | "label">> = [];
  let registryError = "";
  try {
    voices = readVoiceRegistry().map(({ id, voice, lang, label }) => ({ id, voice, lang, label }));
  } catch (error) {
    registryError = error instanceof Error ? error.message : String(error);
  }

  const available = status.available && !registryError;
  const ok = status.ok && available;
  const body: Record<string, unknown> = {
    ok,
    available,
    stt_ready: status.stt_ready,
    tts_ready: status.tts_ready,
    tts_engine: status.tts_engine,
    max_upload_bytes: maxUploadBytes,
    max_speak_chars: maxSpeakChars,
    voices,
  };
  if (!ok) {
    body.reason =
      registryError ||
      status.reason ||
      (status.missing.length ? status.missing.join("; ") : "Voice engine unavailable");
  }
  return jsonResponse(body);
}

async function handleVoiceSpeak(req: Request): Promise<Response> {
  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return jsonResponse({ ok: false, error: "Invalid JSON body" }, 400);
  }
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    return jsonResponse({ ok: false, error: "JSON body must be an object" }, 400);
  }

  const body = rawBody as Record<string, unknown>;
  if (typeof body.text !== "string" || body.text.trim().length === 0) {
    return jsonResponse({ ok: false, error: "text must be a non-empty string" }, 400);
  }
  if (body.text.length > maxSpeakChars) {
    return jsonResponse(
      { ok: false, error: `text exceeds maximum length of ${maxSpeakChars} characters` },
      400,
    );
  }

  let agentId: string | undefined;
  if (body.agentId !== undefined) {
    if (typeof body.agentId !== "string" || body.agentId.trim().length === 0) {
      return jsonResponse({ ok: false, error: "agentId must be a non-empty string" }, 400);
    }
    agentId = body.agentId.trim();
  }

  let voice: string | undefined;
  if (body.voice !== undefined) {
    if (typeof body.voice !== "string" || body.voice.trim().length === 0) {
      return jsonResponse({ ok: false, error: "voice must be a non-empty string" }, 400);
    }
    voice = body.voice.trim();
  }

  let speed: number | undefined;
  if (body.speed !== undefined) {
    if (typeof body.speed !== "number" || !Number.isFinite(body.speed) || body.speed < 0.5 || body.speed > 2) {
      return jsonResponse({ ok: false, error: "speed must be a number between 0.5 and 2.0" }, 400);
    }
    speed = body.speed;
  }

  if (agentId) {
    try {
      const exists = readVoiceRegistry().some((entry) => entry.id === agentId);
      if (!exists) return jsonResponse({ ok: false, error: `Unknown agent: ${agentId}` }, 400);
    } catch (error) {
      return jsonResponse(
        { ok: false, error: error instanceof Error ? error.message : String(error) },
        500,
      );
    }
  }

  try {
    const result = await voiceWorker.speak({ text: body.text, agentId, voice, speed });
    return new Response(result.audio, {
      status: 200,
      headers: {
        "Content-Type": "audio/wav",
        "Content-Length": String(result.audio.byteLength),
        "Cache-Control": "no-store",
        "X-OpenBio-Voice-Agent": result.agent,
        "X-OpenBio-Voice-Id": result.voice,
        "X-OpenBio-Voice-Duration": result.duration_sec.toFixed(3),
        "X-OpenBio-Voice-Elapsed": result.elapsed_sec.toFixed(3),
        "X-OpenBio-Voice-Cache": result.cache,
      },
    });
  } catch (error) {
    return voiceErrorResponse(error);
  }
}

async function handleVoiceTranscribe(req: Request, url?: URL): Promise<Response> {
  const lengthHeader = req.headers.get("content-length");
  if (lengthHeader) {
    const declared = Number(lengthHeader);
    if (Number.isFinite(declared) && declared > maxUploadBytes) {
      return jsonResponse(
        { ok: false, error: `Upload exceeds maximum size of ${maxUploadBytes} bytes` },
        413,
      );
    }
  }

  let raw: Uint8Array;
  try {
    raw = new Uint8Array(await req.arrayBuffer());
  } catch {
    return jsonResponse({ ok: false, error: "Unable to read request body" }, 400);
  }
  if (raw.byteLength === 0) {
    return jsonResponse({ ok: false, error: "Audio upload is empty" }, 400);
  }
  if (raw.byteLength > maxUploadBytes) {
    return jsonResponse(
      { ok: false, error: `Upload exceeds maximum size of ${maxUploadBytes} bytes` },
      413,
    );
  }

  const contentType = req.headers.get("content-type") || "";
  const normalizedType = normalizeContentType(contentType);
  let data: Uint8Array;
  let extension: string;
  let prompt: string | undefined;
  const queryPrompt = url?.searchParams.get("prompt")?.trim();
  if (queryPrompt) prompt = queryPrompt;

  if (normalizedType === "multipart/form-data") {
    let form: FormData;
    try {
      const formRequest = new Request("http://127.0.0.1:4444/api/openbio/voice/transcribe", {
        method: "POST",
        headers: { "content-type": contentType },
        body: raw,
      });
      form = await formRequest.formData();
    } catch {
      return jsonResponse({ ok: false, error: "Invalid multipart form data" }, 400);
    }

    const file = form.get("file");
    if (!file || typeof file === "string") {
      return jsonResponse({ ok: false, error: "multipart field 'file' is required" }, 400);
    }
    const promptField = form.get("prompt");
    if (promptField !== null && promptField !== undefined) {
      if (typeof promptField !== "string") {
        return jsonResponse({ ok: false, error: "prompt must be a string" }, 400);
      }
      const trimmedPrompt = promptField.trim();
      if (trimmedPrompt) prompt = trimmedPrompt;
    }
    const blob = file as Blob & { name?: string; type?: string };
    if (blob.size === 0) {
      return jsonResponse({ ok: false, error: "Audio upload is empty" }, 400);
    }
    if (blob.size > maxUploadBytes) {
      return jsonResponse(
        { ok: false, error: `Upload exceeds maximum size of ${maxUploadBytes} bytes` },
        413,
      );
    }
    data = new Uint8Array(await blob.arrayBuffer());
    if (data.byteLength === 0) {
      return jsonResponse({ ok: false, error: "Audio upload is empty" }, 400);
    }

    const fileExtension = path.extname(blob.name || "").toLowerCase();
    if (fileExtension) {
      if (!allowedAudioExtensions.has(fileExtension)) {
        return jsonResponse(
          { ok: false, error: `Unsupported audio extension: ${fileExtension}` },
          400,
        );
      }
      extension = fileExtension;
    } else {
      const blobType = normalizeContentType(blob.type || "");
      const mapped = audioContentTypes[blobType];
      if (!mapped) {
        return jsonResponse(
          { ok: false, error: `Unsupported audio content type: ${blobType || "missing"}` },
          400,
        );
      }
      extension = mapped;
    }
  } else {
    const mapped = audioContentTypes[normalizedType];
    if (!mapped) {
      return jsonResponse(
        { ok: false, error: `Unsupported audio content type: ${normalizedType || "missing"}` },
        400,
      );
    }
    data = raw;
    extension = mapped;
  }

  if (prompt !== undefined && prompt.length > 2000) {
    return jsonResponse({ ok: false, error: "prompt exceeds maximum length of 2000 characters" }, 400);
  }

  try {
    const result = await voiceWorker.transcribeAudio(data, extension, prompt);
    return jsonResponse({
      ok: result.ok,
      text: result.text,
      language: result.language,
      duration_sec: result.duration_sec,
      elapsed_sec: result.elapsed_sec,
      rtf: result.rtf,
      segments: result.segments,
    });
  } catch (error) {
    return voiceErrorResponse(error);
  }
}

function isAuditRequestPath(pathname: string): boolean {
  return pathname === "/api/openbio/audit" || pathname.startsWith("/api/openbio/audit/");
}

async function handleAuditRequest(req: Request, url: URL): Promise<Response> {
  try {
    if (!isAllowedOrigin(req.headers.get("origin"), req.headers.get("host"))) {
      return jsonResponse({ error: "forbidden", message: "Forbidden" }, 403);
    }
    if (req.method === "DELETE" || req.method === "PUT" || req.method === "PATCH") {
      return auditAppendOnlyResponse();
    }
    if (req.headers.get("x-openbio-audit") !== "1") {
      return jsonResponse(
        { error: "forbidden", message: "Missing or invalid X-OpenBio-Audit header" },
        403,
      );
    }

    if (url.pathname === "/api/openbio/audit/list") {
      if (req.method !== "GET") {
        return jsonResponse(
          { error: "method_not_allowed", message: "Method not allowed" },
          405,
          { Allow: "GET" },
        );
      }
      const result = listAuditEntries(url.searchParams.get("directory") || "");
      return jsonResponse({
        directory: result.directory,
        entries: result.entries,
        integrity: result.integrity,
      });
    }

    if (url.pathname === "/api/openbio/audit/snapshot") {
      if (req.method !== "POST") {
        return jsonResponse(
          { error: "method_not_allowed", message: "Method not allowed" },
          405,
          { Allow: "POST" },
        );
      }
      let rawBody: unknown;
      try {
        rawBody = await req.json();
      } catch {
        return jsonResponse({ error: "invalid_json", message: "Invalid JSON body" }, 400);
      }
      if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
        return jsonResponse(
          { error: "invalid_audit_input", message: "Audit snapshot body must be an object" },
          400,
        );
      }
      const body = rawBody as Record<string, unknown>;
      const result = captureAuditSnapshot({
        directory: typeof body.directory === "string" ? body.directory : "",
        sessionId: typeof body.sessionId === "string" ? body.sessionId : "",
        turnId: typeof body.turnId === "string" ? body.turnId : "",
      });
      return jsonResponse({ ok: true, ...result });
    }

    if (url.pathname === "/api/openbio/audit/record") {
      if (req.method !== "POST") {
        return jsonResponse(
          { error: "method_not_allowed", message: "Method not allowed" },
          405,
          { Allow: "POST" },
        );
      }
      let rawBody: unknown;
      try {
        rawBody = await req.json();
      } catch {
        return jsonResponse({ error: "invalid_json", message: "Invalid JSON body" }, 400);
      }
      if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
        return jsonResponse(
          { error: "invalid_audit_input", message: "Audit record body must be an object" },
          400,
        );
      }
      const body = rawBody as Record<string, unknown>;
      const directory =
        typeof body.directory === "string"
          ? body.directory
          : typeof body.projectDirectory === "string"
            ? body.projectDirectory
            : url.searchParams.get("directory") || "";
      const result = recordAuditEntry({
        directory,
        sessionId: typeof body.sessionId === "string" ? body.sessionId : "",
        messageId: typeof body.messageId === "string" ? body.messageId : "",
        turnId: typeof body.turnId === "string" ? body.turnId : undefined,
        approvedBy: typeof body.approvedBy === "string" ? body.approvedBy : undefined,
        executedBy: typeof body.executedBy === "string" ? body.executedBy : undefined,
        reviewedBy: Array.isArray(body.reviewedBy)
          ? body.reviewedBy.filter((item): item is string => typeof item === "string")
          : undefined,
        reasonForChange: typeof body.reasonForChange === "string" ? body.reasonForChange : "",
        changes: body.changes as AuditChangeInput[] | undefined,
        turnStartedAtMs:
          typeof body.turnStartedAtMs === "number" ? body.turnStartedAtMs : undefined,
      });
      return jsonResponse(result);
    }

    return jsonResponse({ error: "not_found", message: "Not found" }, 404);
  } catch (error) {
    if (error instanceof DocServiceError) return docErrorResponse(error);
    const message = error instanceof Error ? error.message : String(error);
    return jsonResponse({ error: "internal_error", message }, 500);
  }
}

type WebSocketProxyData = {
  targetUrl: string;
  authorization: string;
  origin?: string;
  protocols: string[];
  upstream?: WebSocket;
  queue: Array<string | Uint8Array>;
  closed: boolean;
};

function parseWebSocketProtocols(value: string | null): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function websocketTarget(url: URL): string {
  const target = new URL(url.pathname + url.search, backend);
  if (target.protocol === "http:") target.protocol = "ws:";
  if (target.protocol === "https:") target.protocol = "wss:";
  return target.toString();
}

function forwardWebSocketClientFrame(ws: Bun.ServerWebSocket<WebSocketProxyData>, frame: string | Uint8Array) {
  const data = ws.data;
  const upstream = data.upstream;
  if (upstream && upstream.readyState === WebSocket.OPEN) {
    try {
      upstream.send(frame);
    } catch {
      // Ignore frames racing with upstream close.
    }
    return;
  }
  if (data.queue.length < 256) data.queue.push(frame);
}

Bun.serve<WebSocketProxyData>({
  hostname: bindHost,
  port: 4444,
  idleTimeout: 0,
  async fetch(req, server) {
    const url = new URL(req.url);
    if (req.headers.get("authorization") !== expectedAuth) {
      if (isAuditRequestPath(url.pathname)) {
        return jsonResponse(
          { error: "unauthorized", message: "Unauthorized" },
          401,
          { "WWW-Authenticate": 'Basic realm="OpenBio"' },
        );
      }
      return new Response("Unauthorized", {
        status: 401,
        headers: { "WWW-Authenticate": 'Basic realm="OpenBio"' },
      });
    }

    if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
      const origin = req.headers.get("origin");
      if (!isAllowedOrigin(origin, req.headers.get("host"))) {
        return jsonResponse({ error: "forbidden", message: "Forbidden" }, 403);
      }
      const upgraded = server.upgrade(req, {
        data: {
          targetUrl: websocketTarget(url),
          authorization: expectedAuth,
          origin: origin || undefined,
          protocols: parseWebSocketProtocols(req.headers.get("sec-websocket-protocol")),
          queue: [],
          closed: false,
        },
      });
      if (upgraded) return;
      return new Response("WebSocket upgrade failed", { status: 400 });
    }

    if (isAuditRequestPath(url.pathname)) {
      return handleAuditRequest(req, url);
    }

    if (url.pathname === "/api/openbio/upload") {
      if (!isAllowedOrigin(req.headers.get("origin"), req.headers.get("host"))) {
        return jsonResponse({ ok: false, error: "Forbidden" }, 403);
      }
      if (req.method !== "POST") {
        return jsonResponse(
          { ok: false, error: "method_not_allowed", message: "Method not allowed" },
          405,
          { Allow: "POST" },
        );
      }
      return handleUploadRequest(req);
    }

    if (url.pathname.startsWith("/api/openbio/doc/")) {
      if (!isAllowedOrigin(req.headers.get("origin"), req.headers.get("host"))) {
        return jsonResponse({ error: "forbidden", message: "Forbidden" }, 403);
      }
      if (req.headers.get("x-openbio-doc") !== "1") {
        return jsonResponse(
          { error: "forbidden", message: "Missing or invalid X-OpenBio-Doc header" },
          403,
        );
      }

      if (url.pathname === "/api/openbio/doc/list") {
        if (req.method !== "GET") {
          return jsonResponse(
            { error: "method_not_allowed", message: "Method not allowed" },
            405,
            { Allow: "GET" },
          );
        }
        try {
          const result = listWorkspaceDocs(url.searchParams.get("directory") || "");
          return jsonResponse({ ok: true, ...result });
        } catch (error) {
          return docErrorResponse(error);
        }
      }

      if (url.pathname === "/api/openbio/doc/read" || url.pathname === "/api/openbio/doc/write") {
        return docReadOnlyResponse();
      }

      if (url.pathname === "/api/openbio/doc/raw") {
        if (req.method !== "GET") {
          return jsonResponse(
            { error: "method_not_allowed", message: "Method not allowed" },
            405,
            { Allow: "GET" },
          );
        }
        try {
          const result = readWorkspaceRaw(
            url.searchParams.get("directory") || "",
            url.searchParams.get("path") || "",
          );
          const bytes = new Uint8Array(fs.readFileSync(result.filePath));
          return new Response(bytes, {
            status: 200,
            headers: {
              "Content-Type": result.mimeType,
              "Content-Length": String(bytes.byteLength),
              "Content-Disposition": `inline; filename="${docRawFilename(result.path)}"`,
              "X-Content-Type-Options": "nosniff",
              "X-OpenBio-Doc-Mtime": String(result.mtimeMs),
              "Cache-Control": "no-store",
            },
          });
        } catch (error) {
          return docErrorResponse(error);
        }
      }

      return jsonResponse({ error: "not_found", message: "Not found" }, 404);
    }

    if (url.pathname.startsWith("/api/openbio/voice/")) {
      if (!isAllowedOrigin(req.headers.get("origin"), req.headers.get("host"))) {
        return jsonResponse({ ok: false, error: "Forbidden" }, 403);
      }
      if (req.method === "POST" && req.headers.get("x-openbio-voice") !== "1") {
        return jsonResponse({ ok: false, error: "Forbidden" }, 403);
      }

      if (url.pathname === "/api/openbio/voice/status") {
        if (req.method !== "GET") {
          return jsonResponse({ ok: false, error: "Method not allowed" }, 405, { Allow: "GET" });
        }
        return handleVoiceStatus();
      }
      if (url.pathname === "/api/openbio/voice/speak") {
        if (req.method !== "POST") {
          return jsonResponse({ ok: false, error: "Method not allowed" }, 405, { Allow: "POST" });
        }
        return handleVoiceSpeak(req);
      }
      if (url.pathname === "/api/openbio/voice/transcribe" || url.pathname === "/api/openbio/voice/stt") {
        if (req.method !== "POST") {
          return jsonResponse({ ok: false, error: "Method not allowed" }, 405, { Allow: "POST" });
        }
        return handleVoiceTranscribe(req, url);
      }
      return jsonResponse({ ok: false, error: "Not found" }, 404);
    }

    // Never let an unmatched OpenBio API path fall through to the SPA HTML
    // fallback or the backend proxy. Every /api/openbio/* response is JSON.
    if (url.pathname === "/api/openbio" || url.pathname.startsWith("/api/openbio/")) {
      return jsonResponse({ error: "not_found", message: "Not found" }, 404);
    }

    const relPath = url.pathname === "/" ? "/index.html" : url.pathname;
    const safePath = path.resolve(distDir, "." + relPath);

    if (safePath.startsWith(distDir) && (req.method === "GET" || req.method === "HEAD")) {
      const file = Bun.file(safePath);
      if (await file.exists()) {
        return new Response(file);
      }
    }

    const accept = req.headers.get("accept") || "";
    if (
      (req.method === "GET" || req.method === "HEAD") &&
      accept.includes("text/html") &&
      !url.pathname.startsWith("/api/") &&
      url.pathname !== "/doc"
    ) {
      return new Response(Bun.file(path.join(distDir, "index.html")));
    }

    const headers = new Headers(req.headers);
    headers.set("authorization", expectedAuth);
    headers.set("host", "127.0.0.1:4096");
    headers.delete("accept-encoding");

    const res = await fetch(backend + url.pathname + url.search, {
      method: req.method,
      headers,
      body: req.method === "GET" || req.method === "HEAD" ? undefined : req.body,
    });

    const outHeaders = new Headers(res.headers);
    outHeaders.delete("content-encoding");
    outHeaders.delete("content-length");
    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers: outHeaders,
    });
  },
  websocket: {
    open(ws) {
      const data = ws.data;
      const headers: Record<string, string> = { Authorization: data.authorization };
      if (data.origin) headers.Origin = data.origin;
      const upstream = new WebSocket(data.targetUrl, {
        headers,
        ...(data.protocols.length > 0 ? { protocols: data.protocols } : {}),
      });
      data.upstream = upstream;
      upstream.addEventListener("open", () => {
        for (const frame of data.queue.splice(0)) {
          try {
            upstream.send(frame);
          } catch {
            break;
          }
        }
      });
      upstream.addEventListener("message", (event) => {
        if (data.closed) return;
        try {
          const payload = event.data;
          if (typeof payload === "string") {
            ws.send(payload);
          } else if (payload instanceof ArrayBuffer) {
            ws.send(new Uint8Array(payload));
          } else if (ArrayBuffer.isView(payload)) {
            ws.send(new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength));
          } else {
            ws.send(payload as string);
          }
        } catch {
          // Client disconnected while forwarding upstream data.
        }
      });
      upstream.addEventListener("close", (event) => {
        data.closed = true;
        try {
          ws.close(event.code && event.code !== 1005 ? event.code : 1000, event.reason || "");
        } catch {
          try {
            ws.close();
          } catch {
            // Already closed.
          }
        }
      });
      upstream.addEventListener("error", () => {
        data.closed = true;
        try {
          ws.close(1011, "Upstream WebSocket error");
        } catch {
          // Already closed.
        }
      });
    },
    message(ws, message) {
      const frame = typeof message === "string" ? message : new Uint8Array(message);
      forwardWebSocketClientFrame(ws, frame);
    },
    close(ws, code, reason) {
      const data = ws.data;
      data.closed = true;
      const upstream = data.upstream;
      if (!upstream) return;
      try {
        upstream.close(code && code !== 1005 ? code : 1000, reason || "");
      } catch {
        try {
          upstream.close();
        } catch {
          // Already closed.
        }
      }
    },
  },
});

console.log(`OpenBio UI + proxy listening on http://${bindHost}:4444`);
