import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DocServiceError, listWorkspaceDocs, validateWorkspaceDir } from "../doc/doc-service";

export type AuditChangeStatus = "created" | "modified" | "deleted" | "regenerated";

export type AuditChangeRecord = {
  path: string;
  status: AuditChangeStatus;
  beforeSha256: string;
  afterSha256: string;
  additions: number;
  deletions: number;
  diff?: string;
  sizeBytes?: number;
};

export type AuditEntry = {
  sequence: number;
  id: string;
  timestampUtc: string;
  projectDirectory: string;
  sessionId: string;
  messageId: string;
  turnId?: string;
  approvedBy: string;
  executedBy: string;
  reviewedBy: string[];
  reasonForChange: string;
  changes: AuditChangeRecord[];
  prevEntryHash: string;
  entryHash: string;
};

export type AuditIntegrity = {
  valid: boolean;
  checkedCount: number;
  brokenAtSequence?: number;
  reason?: string;
};

export type AuditChangeInput = {
  file?: string;
  path?: string;
  status?: string;
  before?: string;
  after?: string;
  beforeSha256?: string;
  afterSha256?: string;
  additions?: number;
  deletions?: number;
  diff?: string;
  patch?: string;
  sizeBytes?: number;
};

export type AuditEntryInput = {
  directory: string;
  sessionId: string;
  messageId: string;
  turnId?: string;
  approvedBy?: string;
  executedBy?: string;
  reviewedBy?: string[];
  reasonForChange: string;
  changes?: AuditChangeInput[];
  turnStartedAtMs?: number;
};

export type AuditStoreOptions = {
  storeDir?: string;
};

export type AuditListResult = {
  directory: string;
  entries: AuditEntry[];
  integrity: AuditIntegrity;
};

export type AuditRecordResult = {
  recorded: boolean;
  duplicate?: boolean;
  skipped?: boolean;
  reason?: string;
  entry?: AuditEntry;
  integrity: AuditIntegrity;
};

export type AuditSnapshotInput = {
  directory: string;
  sessionId: string;
  turnId: string;
};

export type AuditSnapshotResult = {
  directory: string;
  sessionId: string;
  turnId: string;
  files: number;
  capturedAtUtc: string;
};

const GENESIS_HASH = "GENESIS";
const MAX_REASON_CHARS = 4000;
const MAX_DIFF_CHARS = 6000;
const DIFF_TRUNCATION_MARKER = "\n... [diff truncated]";
const REGENERATED_PDF_TOLERANCE_MS = 1500;
const DEFAULT_APPROVER = "Project User";
const DEFAULT_EXECUTOR = "Agent (build)";
const SNAPSHOT_SKIP_DIRECTORIES = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".venv",
  ".cache",
  "__pycache__",
  ".next",
  ".turbo",
  "coverage",
  ".playwright-report",
  "test-results",
]);
const SNAPSHOT_SKIP_ROOT_FILES = new Set([
  ".openbio-password",
  "server.log",
  "server.pid",
  "ui.log",
  "ui.pid",
]);
const SNAPSHOT_MAX_FILE_BYTES = 20 * 1024 * 1024;
const SNAPSHOT_MAX_FILES = 5000;
const SNAPSHOT_MAX_ENTRIES = 200;

type SnapshotFile = {
  sha256: string;
  size: number;
  text?: string;
};

type WorkspaceSnapshot = {
  directory: string;
  createdAt: number;
  files: Map<string, SnapshotFile>;
};

const workspaceSnapshots = new Map<string, WorkspaceSnapshot>();

function sha256Hex(value: string | Uint8Array): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function auditRoot(storeDir?: string): string {
  return path.resolve(
    storeDir || process.env.OPENBIO_AUDIT_DIR || path.join(os.homedir(), ".local/share/openbio-store/audit"),
  );
}

function ensureAuditRoot(root: string): void {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
}

function ledgerPathFor(realDirectory: string, root: string): string {
  return path.join(root, `${sha256Hex(realDirectory).slice(0, 16)}.jsonl`);
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => canonicalize(item));
  if (value && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      const item = source[key];
      if (item !== undefined) result[key] = canonicalize(item);
    }
    return result;
  }
  return value;
}

export function computeEntryHash(entry: Omit<AuditEntry, "entryHash"> & { entryHash?: string }): string {
  const { entryHash: _ignored, ...rest } = entry as AuditEntry;
  return sha256Hex(JSON.stringify(canonicalize(rest)));
}

export function verifyAuditEntries(entries: readonly AuditEntry[]): AuditIntegrity {
  let prevHash = GENESIS_HASH;
  let checkedCount = 0;
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    checkedCount++;
    if (!entry || typeof entry !== "object") {
      return {
        valid: false,
        checkedCount,
        brokenAtSequence: index + 1,
        reason: "malformed_entry",
      };
    }
    const expectedSequence = index + 1;
    if (entry.sequence !== expectedSequence) {
      return {
        valid: false,
        checkedCount,
        brokenAtSequence: expectedSequence,
        reason: "sequence_mismatch",
      };
    }
    if (entry.prevEntryHash !== prevHash) {
      return {
        valid: false,
        checkedCount,
        brokenAtSequence: entry.sequence,
        reason: "prev_hash_mismatch",
      };
    }
    if (entry.entryHash !== computeEntryHash(entry)) {
      return {
        valid: false,
        checkedCount,
        brokenAtSequence: entry.sequence,
        reason: "entry_hash_mismatch",
      };
    }
    prevHash = entry.entryHash;
  }
  return { valid: true, checkedCount };
}

function readLedger(realDirectory: string, root: string): { entries: AuditEntry[]; integrity: AuditIntegrity } {
  const ledgerPath = ledgerPathFor(realDirectory, root);
  if (!fs.existsSync(ledgerPath)) {
    return { entries: [], integrity: { valid: true, checkedCount: 0 } };
  }
  const raw = fs.readFileSync(ledgerPath, "utf8");
  const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const entries: AuditEntry[] = [];
  let corruptAtSequence: number | undefined;
  for (let index = 0; index < lines.length; index++) {
    try {
      const parsed: unknown = JSON.parse(lines[index]!);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("not an object");
      }
      entries.push(parsed as AuditEntry);
    } catch {
      if (corruptAtSequence === undefined) corruptAtSequence = index + 1;
    }
  }
  const verified = verifyAuditEntries(entries);
  if (corruptAtSequence !== undefined) {
    return {
      entries,
      integrity: {
        valid: false,
        checkedCount: lines.length,
        brokenAtSequence: corruptAtSequence,
        reason: "invalid_json",
      },
    };
  }
  return { entries, integrity: verified };
}

export function listAuditEntries(directory: string, opts?: AuditStoreOptions): AuditListResult {
  const realDirectory = validateWorkspaceDir(directory);
  const root = auditRoot(opts?.storeDir);
  const ledger = readLedger(realDirectory, root);
  return { directory: realDirectory, entries: ledger.entries, integrity: ledger.integrity };
}

function normalizeChangePath(raw: string): string {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new DocServiceError(400, "invalid_path", "Audit change file path is required");
  }
  if (raw.includes("\0")) {
    throw new DocServiceError(400, "invalid_path", "Audit change path contains NUL byte");
  }
  const slash = raw.replace(/\\/g, "/").trim();
  if (slash.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(slash) || path.isAbsolute(raw)) {
    throw new DocServiceError(400, "invalid_path", "Absolute audit change paths are not allowed");
  }
  const normalized = path.posix.normalize(slash).replace(/^\.\//, "");
  if (
    normalized.length === 0 ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.startsWith("/")
  ) {
    throw new DocServiceError(400, "invalid_path", "Audit change path is not safe");
  }
  return normalized;
}

function capDiff(diff: string | undefined): string {
  const value = diff ?? "";
  if (value.length <= MAX_DIFF_CHARS) return value;
  return `${value.slice(0, MAX_DIFF_CHARS - DIFF_TRUNCATION_MARKER.length)}${DIFF_TRUNCATION_MARKER}`;
}

function hashTextOrNone(value: string | undefined): string {
  return typeof value === "string" ? sha256Hex(value) : "NONE";
}

function readWorkspaceFileBytes(realDirectory: string, relPath: string): Buffer | undefined {
  const target = path.resolve(realDirectory, relPath);
  if (!target.startsWith(realDirectory + path.sep)) return undefined;
  try {
    const stat = fs.statSync(target);
    if (!stat.isFile()) return undefined;
    return fs.readFileSync(target);
  } catch {
    return undefined;
  }
}

function resolveStatus(input: AuditChangeInput, hasBefore: boolean, hasAfter: boolean): AuditChangeStatus {
  const raw = typeof input.status === "string" ? input.status.toLowerCase() : "";
  if (raw === "created" || raw === "added") return "created";
  if (raw === "deleted") return "deleted";
  if (raw === "regenerated") return "regenerated";
  if (raw === "modified") return "modified";
  if (!hasBefore && hasAfter) return "created";
  if (hasBefore && !hasAfter) return "deleted";
  return "modified";
}

function normalizeAuditChange(input: AuditChangeInput, realDirectory: string): AuditChangeRecord {
  const rawPath = typeof input.file === "string" ? input.file : typeof input.path === "string" ? input.path : "";
  const relPath = normalizeChangePath(rawPath);
  const hasBefore = typeof input.before === "string";
  const hasAfter = typeof input.after === "string";
  const status = resolveStatus(input, hasBefore, hasAfter);
  const beforeSha256 =
    typeof input.before === "string"
      ? sha256Hex(input.before)
      : typeof input.beforeSha256 === "string" && input.beforeSha256.trim()
        ? input.beforeSha256.trim()
        : hashTextOrNone(input.before);
  const afterBytes = hasAfter ? undefined : readWorkspaceFileBytes(realDirectory, relPath);
  const afterSha256 = hasAfter
    ? sha256Hex(input.after!)
    : typeof input.afterSha256 === "string" && input.afterSha256.trim()
      ? input.afterSha256.trim()
      : afterBytes
        ? sha256Hex(new Uint8Array(afterBytes))
        : "DELETED";
  const providedDiff =
    typeof input.diff === "string" ? input.diff : typeof input.patch === "string" ? input.patch : "";
  let additions = typeof input.additions === "number" && Number.isFinite(input.additions) ? Math.max(0, Math.floor(input.additions)) : 0;
  let deletions = typeof input.deletions === "number" && Number.isFinite(input.deletions) ? Math.max(0, Math.floor(input.deletions)) : 0;
  let diff = capDiff(providedDiff);
  if (!providedDiff && hasBefore && hasAfter && input.before !== input.after) {
    const generated = buildUnifiedDiff(relPath, input.before!, input.after!);
    if (typeof input.additions !== "number") additions = generated.additions;
    if (typeof input.deletions !== "number") deletions = generated.deletions;
    diff = capDiff(generated.diff);
  }
  return {
    path: relPath,
    status,
    beforeSha256,
    afterSha256,
    additions,
    deletions,
    diff,
    ...(afterBytes ? { sizeBytes: afterBytes.byteLength } : typeof input.sizeBytes === "number" ? { sizeBytes: input.sizeBytes } : {}),
  };
}

function normalizedReviewedBy(input: string[] | undefined): string[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of input) {
    if (typeof item !== "string") continue;
    const value = item.trim();
    if (!value) continue;
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(value);
  }
  return result;
}

function appendRegeneratedPdfs(
  changes: AuditChangeRecord[],
  realDirectory: string,
  turnStartedAtMs: number | undefined,
): AuditChangeRecord[] {
  if (typeof turnStartedAtMs !== "number" || !Number.isFinite(turnStartedAtMs)) return changes;
  const existing = new Set(changes.map((change) => change.path.toLowerCase()));
  const listed = listWorkspaceDocs(realDirectory);
  const additions: AuditChangeRecord[] = [];
  for (const pdf of listed.files) {
    if (pdf.mtimeMs < turnStartedAtMs - REGENERATED_PDF_TOLERANCE_MS) continue;
    if (existing.has(pdf.path.toLowerCase())) continue;
    const bytes = readWorkspaceFileBytes(realDirectory, pdf.path);
    if (!bytes) continue;
    additions.push({
      path: pdf.path,
      status: "regenerated",
      beforeSha256: "UNKNOWN",
      afterSha256: sha256Hex(new Uint8Array(bytes)),
      additions: 0,
      deletions: 0,
      sizeBytes: bytes.byteLength,
    });
    existing.add(pdf.path.toLowerCase());
  }
  return additions.length > 0 ? [...changes, ...additions] : changes;
}

function snapshotKeyFor(realDirectory: string, sessionId: string, turnId: string): string {
  return `${sha256Hex(realDirectory)}\u0000${sessionId}\u0000${turnId}`;
}

function isLikelyBinary(bytes: Buffer, relPath: string): boolean {
  if (relPath.toLowerCase().endsWith(".pdf")) return true;
  const limit = Math.min(bytes.length, 8000);
  for (let index = 0; index < limit; index++) {
    if (bytes[index] === 0) return true;
  }
  return false;
}

function scanWorkspaceFiles(realDirectory: string): Map<string, SnapshotFile> {
  const files = new Map<string, SnapshotFile>();
  let count = 0;

  const walk = (dir: string): void => {
    if (count >= SNAPSHOT_MAX_FILES) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (count >= SNAPSHOT_MAX_FILES) return;
      const fullPath = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (SNAPSHOT_SKIP_DIRECTORIES.has(entry.name)) continue;
        walk(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;
      const relPath = path.relative(realDirectory, fullPath).split(path.sep).join("/");
      if (!relPath.includes("/") && SNAPSHOT_SKIP_ROOT_FILES.has(entry.name)) continue;
      let stat: fs.Stats;
      try {
        stat = fs.statSync(fullPath);
      } catch {
        continue;
      }
      if (!stat.isFile() || stat.size > SNAPSHOT_MAX_FILE_BYTES) continue;
      let bytes: Buffer;
      try {
        bytes = fs.readFileSync(fullPath);
      } catch {
        continue;
      }
      const binary = isLikelyBinary(bytes, relPath);
      files.set(relPath, {
        sha256: sha256Hex(new Uint8Array(bytes)),
        size: bytes.byteLength,
        ...(binary ? {} : { text: bytes.toString("utf8") }),
      });
      count++;
    }
  };

  walk(realDirectory);
  return files;
}

function pruneSnapshots(): void {
  while (workspaceSnapshots.size > SNAPSHOT_MAX_ENTRIES) {
    const oldest = workspaceSnapshots.keys().next();
    if (oldest.done) break;
    workspaceSnapshots.delete(oldest.value);
  }
}

export function captureAuditSnapshot(
  input: AuditSnapshotInput,
  opts?: AuditStoreOptions,
): AuditSnapshotResult {
  const realDirectory = validateWorkspaceDir(input.directory);
  const sessionId = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
  const turnId = typeof input.turnId === "string" ? input.turnId.trim() : "";
  if (!sessionId) throw new DocServiceError(400, "invalid_audit_input", "sessionId is required");
  if (!turnId) throw new DocServiceError(400, "invalid_audit_input", "turnId is required");
  const files = scanWorkspaceFiles(realDirectory);
  const key = snapshotKeyFor(realDirectory, sessionId, turnId);
  workspaceSnapshots.set(key, { directory: realDirectory, createdAt: Date.now(), files });
  pruneSnapshots();
  return {
    directory: realDirectory,
    sessionId,
    turnId,
    files: files.size,
    capturedAtUtc: new Date().toISOString(),
  };
}

function splitDiffLines(text: string): string[] {
  if (text.length === 0) return [];
  const normalized = text.replace(/\r\n?/g, "\n");
  const trimmed = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  return trimmed.split("\n");
}

function buildUnifiedDiff(
  relPath: string,
  beforeText: string,
  afterText: string,
): { additions: number; deletions: number; diff: string } {
  const beforeLines = splitDiffLines(beforeText);
  const afterLines = splitDiffLines(afterText);
  const n = beforeLines.length;
  const m = afterLines.length;
  const ops: Array<{ type: " " | "-" | "+"; line: string }> = [];
  let additions = 0;
  let deletions = 0;

  if (n * m > 400_000) {
    for (const line of beforeLines) {
      ops.push({ type: "-", line });
      deletions++;
    }
    for (const line of afterLines) {
      ops.push({ type: "+", line });
      additions++;
    }
  } else {
    const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i]![j] =
          beforeLines[i] === afterLines[j]
            ? dp[i + 1]![j + 1]! + 1
            : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (beforeLines[i] === afterLines[j]) {
        ops.push({ type: " ", line: beforeLines[i]! });
        i++;
        j++;
      } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
        ops.push({ type: "-", line: beforeLines[i]! });
        deletions++;
        i++;
      } else {
        ops.push({ type: "+", line: afterLines[j]! });
        additions++;
        j++;
      }
    }
    while (i < n) {
      ops.push({ type: "-", line: beforeLines[i]! });
      deletions++;
      i++;
    }
    while (j < m) {
      ops.push({ type: "+", line: afterLines[j]! });
      additions++;
      j++;
    }
  }

  const oldRange = n === 0 ? "0,0" : `1,${n}`;
  const newRange = m === 0 ? "0,0" : `1,${m}`;
  const body = ops.map((op) => `${op.type}${op.line}`).join("\n");
  return {
    additions,
    deletions,
    diff: `--- a/${relPath}\n+++ b/${relPath}\n@@ -${oldRange} +${newRange} @@\n${body}`,
  };
}

function snapshotDeltaChanges(
  before: Map<string, SnapshotFile>,
  after: Map<string, SnapshotFile>,
): AuditChangeInput[] {
  const paths = [...new Set([...before.keys(), ...after.keys()])].sort();
  const changes: AuditChangeInput[] = [];
  for (const relPath of paths) {
    const oldEntry = before.get(relPath);
    const newEntry = after.get(relPath);
    if (oldEntry && newEntry && oldEntry.sha256 === newEntry.sha256) continue;
    const isPdf = relPath.toLowerCase().endsWith(".pdf");
    if (oldEntry && !newEntry) {
      const diff = oldEntry.text !== undefined
        ? buildUnifiedDiff(relPath, oldEntry.text, "")
        : { additions: 0, deletions: 0, diff: "" };
      changes.push({
        file: relPath,
        status: "deleted",
        beforeSha256: oldEntry.sha256,
        afterSha256: "DELETED",
        additions: diff.additions,
        deletions: diff.deletions,
        diff: diff.diff,
        sizeBytes: 0,
      });
      continue;
    }
    if (!oldEntry && newEntry) {
      if (isPdf) {
        changes.push({
          file: relPath,
          status: "regenerated",
          beforeSha256: "NONE",
          afterSha256: newEntry.sha256,
          additions: 0,
          deletions: 0,
          sizeBytes: newEntry.size,
        });
        continue;
      }
      const diff = newEntry.text !== undefined
        ? buildUnifiedDiff(relPath, "", newEntry.text)
        : { additions: 0, deletions: 0, diff: "" };
      changes.push({
        file: relPath,
        status: "created",
        beforeSha256: "NONE",
        afterSha256: newEntry.sha256,
        additions: diff.additions,
        deletions: diff.deletions,
        diff: diff.diff,
        sizeBytes: newEntry.size,
      });
      continue;
    }
    if (oldEntry && newEntry) {
      if (isPdf) {
        changes.push({
          file: relPath,
          status: "regenerated",
          beforeSha256: oldEntry.sha256,
          afterSha256: newEntry.sha256,
          additions: 0,
          deletions: 0,
          sizeBytes: newEntry.size,
        });
        continue;
      }
      const diff =
        oldEntry.text !== undefined && newEntry.text !== undefined
          ? buildUnifiedDiff(relPath, oldEntry.text, newEntry.text)
          : { additions: 0, deletions: 0, diff: "" };
      changes.push({
        file: relPath,
        status: "modified",
        beforeSha256: oldEntry.sha256,
        afterSha256: newEntry.sha256,
        additions: diff.additions,
        deletions: diff.deletions,
        diff: diff.diff,
        sizeBytes: newEntry.size,
      });
    }
  }
  return changes;
}

export function recordAuditEntry(input: AuditEntryInput, opts?: AuditStoreOptions): AuditRecordResult {
  const realDirectory = validateWorkspaceDir(input.directory);
  const sessionId = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
  const messageId = typeof input.messageId === "string" ? input.messageId.trim() : "";
  const turnIdRaw = typeof input.turnId === "string" ? input.turnId.trim() : "";
  const turnId = turnIdRaw || undefined;
  if (!sessionId) throw new DocServiceError(400, "invalid_audit_input", "sessionId is required");
  if (!messageId) throw new DocServiceError(400, "invalid_audit_input", "messageId is required");
  const reasonRaw = typeof input.reasonForChange === "string" ? input.reasonForChange.trim() : "";
  if (!reasonRaw) throw new DocServiceError(400, "invalid_audit_input", "reasonForChange is required");
  const reasonForChange = reasonRaw.slice(0, MAX_REASON_CHARS);
  if (input.changes !== undefined && !Array.isArray(input.changes)) {
    throw new DocServiceError(400, "invalid_audit_input", "changes must be an array");
  }

  const root = auditRoot(opts?.storeDir);
  const ledger = readLedger(realDirectory, root);
  const snapshotKey = turnId ? snapshotKeyFor(realDirectory, sessionId, turnId) : "";

  const existing = ledger.entries.find(
    (entry) =>
      entry.sessionId === sessionId &&
      (entry.messageId === messageId ||
        Boolean(turnId && (entry.turnId === turnId || entry.messageId === turnId))),
  );
  if (existing) {
    if (snapshotKey) workspaceSnapshots.delete(snapshotKey);
    return {
      recorded: false,
      duplicate: true,
      entry: existing,
      integrity: ledger.integrity,
    };
  }

  if (!ledger.integrity.valid) {
    throw new DocServiceError(
      409,
      "chain_integrity_broken",
      "Audit chain integrity is broken; refusing to append a new entry",
      { integrity: ledger.integrity },
    );
  }

  const inputChanges = input.changes ?? [];
  const snapshot = snapshotKey ? workspaceSnapshots.get(snapshotKey) : undefined;
  let rawChanges: AuditChangeInput[] = inputChanges;
  if (snapshot) {
    const snapshotChanges = snapshotDeltaChanges(snapshot.files, scanWorkspaceFiles(realDirectory));
    const snapshotPaths = new Set(
      snapshotChanges
        .map((change) => change.file ?? change.path ?? "")
        .filter((value) => value.length > 0)
        .map((value) => normalizeChangePath(value)),
    );
    const supplemental = inputChanges.filter((change) => {
      const raw = typeof change.file === "string" ? change.file : typeof change.path === "string" ? change.path : "";
      if (!raw) return true;
      try {
        return !snapshotPaths.has(normalizeChangePath(raw));
      } catch {
        return true;
      }
    });
    rawChanges = [...snapshotChanges, ...supplemental];
  }
  const changes = rawChanges.map((change) => normalizeAuditChange(change, realDirectory));
  const withPdfs = appendRegeneratedPdfs(changes, realDirectory, input.turnStartedAtMs);
  if (withPdfs.length === 0) {
    if (snapshotKey) workspaceSnapshots.delete(snapshotKey);
    return {
      recorded: false,
      skipped: true,
      reason: "no_file_changes",
      integrity: ledger.integrity,
    };
  }

  const previous = ledger.entries.at(-1);
  const sequence = ledger.entries.length + 1;
  const prevEntryHash = previous ? previous.entryHash : GENESIS_HASH;
  const approvedBy =
    typeof input.approvedBy === "string" && input.approvedBy.trim().length > 0
      ? input.approvedBy.trim()
      : DEFAULT_APPROVER;
  const executedBy =
    typeof input.executedBy === "string" && input.executedBy.trim().length > 0
      ? input.executedBy.trim()
      : DEFAULT_EXECUTOR;
  let reviewedBy = normalizedReviewedBy(input.reviewedBy);
  if (
    /^\s*Execute the following plan from Plan mode:/i.test(reasonRaw) &&
    !reviewedBy.some((item) => item.toLowerCase() === "elena (project director)")
  ) {
    reviewedBy = ["Elena (Project Director)", ...reviewedBy];
  }
  const entryWithoutHash: Omit<AuditEntry, "entryHash"> = {
    sequence,
    id: crypto.randomUUID(),
    timestampUtc: new Date().toISOString(),
    projectDirectory: realDirectory,
    sessionId,
    messageId,
    ...(turnId ? { turnId } : {}),
    approvedBy,
    executedBy,
    reviewedBy,
    reasonForChange,
    changes: withPdfs,
    prevEntryHash,
  };
  const entry: AuditEntry = {
    ...entryWithoutHash,
    entryHash: computeEntryHash(entryWithoutHash),
  };

  ensureAuditRoot(root);
  const ledgerPath = ledgerPathFor(realDirectory, root);
  fs.appendFileSync(ledgerPath, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
  if (snapshotKey) workspaceSnapshots.delete(snapshotKey);
  const integrity = verifyAuditEntries([...ledger.entries, entry]);
  return {
    recorded: true,
    duplicate: false,
    entry,
    integrity,
  };
}
