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

const GENESIS_HASH = "GENESIS";
const MAX_REASON_CHARS = 4000;
const MAX_DIFF_CHARS = 6000;
const DIFF_TRUNCATION_MARKER = "\n... [diff truncated]";
const REGENERATED_PDF_TOLERANCE_MS = 1500;
const DEFAULT_APPROVER = "Project User";
const DEFAULT_EXECUTOR = "Agent (build)";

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
  const beforeSha256 = hashTextOrNone(input.before);
  const afterBytes = hasAfter ? undefined : readWorkspaceFileBytes(realDirectory, relPath);
  const afterSha256 = hasAfter
    ? sha256Hex(input.after!)
    : afterBytes
      ? sha256Hex(new Uint8Array(afterBytes))
      : "DELETED";
  const additions = typeof input.additions === "number" && Number.isFinite(input.additions) ? Math.max(0, Math.floor(input.additions)) : 0;
  const deletions = typeof input.deletions === "number" && Number.isFinite(input.deletions) ? Math.max(0, Math.floor(input.deletions)) : 0;
  const diff = capDiff(typeof input.diff === "string" ? input.diff : typeof input.patch === "string" ? input.patch : "");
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

export function recordAuditEntry(input: AuditEntryInput, opts?: AuditStoreOptions): AuditRecordResult {
  const realDirectory = validateWorkspaceDir(input.directory);
  const sessionId = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
  const messageId = typeof input.messageId === "string" ? input.messageId.trim() : "";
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

  const existing = ledger.entries.find(
    (entry) => entry.sessionId === sessionId && entry.messageId === messageId,
  );
  if (existing) {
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
  const changes = inputChanges.map((change) => normalizeAuditChange(change, realDirectory));
  const withPdfs = appendRegeneratedPdfs(changes, realDirectory, input.turnStartedAtMs);
  if (withPdfs.length === 0) {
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
  const entryWithoutHash: Omit<AuditEntry, "entryHash"> = {
    sequence,
    id: crypto.randomUUID(),
    timestampUtc: new Date().toISOString(),
    projectDirectory: realDirectory,
    sessionId,
    messageId,
    approvedBy,
    executedBy,
    reviewedBy: normalizedReviewedBy(input.reviewedBy),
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
  const integrity = verifyAuditEntries([...ledger.entries, entry]);
  return {
    recorded: true,
    duplicate: false,
    entry,
    integrity,
  };
}
