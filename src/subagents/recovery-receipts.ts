import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { chmodSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { z } from "zod"

import type { SubagentTokenUsage } from "./agent-sessions.js"

const RETENTION_MS = 30 * 24 * 60 * 60 * 1000
const TOKEN_PATTERN = /^ocx-recovery-[a-f0-9]{64}$/u
const receiptStatusSchema = z.enum([
  "running",
  "cancel_requested",
  "completed",
  "failed",
  "stopped",
  "unknown",
])
type ReceiptStatus = z.infer<typeof receiptStatusSchema>
const usageSchema = z.object({
  inputTokens: z.number().nonnegative().optional(),
  outputTokens: z.number().nonnegative().optional(),
  totalTokens: z.number().nonnegative().optional(),
  lastInputTokens: z.number().nonnegative().optional(),
})

export interface SubagentRecoveryReceipt {
  job_id: string
  status: ReceiptStatus
  terminal: boolean
  source: "openchatx-harness" | "unavailable"
  created_at?: string
  updated_at?: string
  expires_at?: string
  usage?: SubagentTokenUsage
}

export function unavailableReceipt(jobId: string): SubagentRecoveryReceipt {
  return { job_id: jobId, status: "unknown", terminal: false, source: "unavailable" }
}

function digest(token: string): Buffer {
  return createHash("sha256").update(token).digest()
}

/** Independent of transcript retention. Only opt-in job metadata and a token hash survive. */
export class SubagentRecoveryReceipts {
  private readonly db: DatabaseSync
  private closed = false

  constructor(filename: string) {
    mkdirSync(dirname(filename), { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(filename)
    chmodSync(filename, 0o600)
    this.db.exec(`
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS recovery_receipt (
        job_id TEXT PRIMARY KEY,
        token_hash BLOB NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        usage TEXT
      );
    `)
    // A restarted harness has no proof that the previous execution finished.
    this.db
      .prepare(
        "UPDATE recovery_receipt SET status='unknown',updated_at=? WHERE status IN ('running','cancel_requested')"
      )
      .run(new Date().toISOString())
    this.prune()
  }

  private prune(): void {
    this.db
      .prepare("DELETE FROM recovery_receipt WHERE expires_at<=?")
      .run(new Date().toISOString())
  }

  create(jobId: string): string {
    this.prune()
    const token = `ocx-recovery-${randomBytes(32).toString("hex")}`
    const now = new Date()
    this.db
      .prepare(
        "INSERT INTO recovery_receipt(job_id,token_hash,status,created_at,updated_at,expires_at) VALUES(?,?,?,?,?,?)"
      )
      .run(
        jobId,
        digest(token),
        "running",
        now.toISOString(),
        now.toISOString(),
        new Date(now.getTime() + RETENTION_MS).toISOString()
      )
    return token
  }

  has(jobId: string): boolean {
    return this.db.prepare("SELECT 1 FROM recovery_receipt WHERE job_id=?").get(jobId) !== undefined
  }

  read(jobId: string, token: string): SubagentRecoveryReceipt {
    this.prune()
    if (!TOKEN_PATTERN.test(token)) return unavailableReceipt(jobId)
    const row = this.db.prepare("SELECT * FROM recovery_receipt WHERE job_id=?").get(jobId)
    if (
      !row ||
      !(row.token_hash instanceof Uint8Array) ||
      row.token_hash.length !== 32 ||
      !timingSafeEqual(digest(token), row.token_hash)
    ) {
      return unavailableReceipt(jobId)
    }
    const parsed = receiptStatusSchema.safeParse(row.status)
    if (!parsed.success) return unavailableReceipt(jobId)
    const status = parsed.data
    return {
      job_id: jobId,
      status,
      terminal: status === "completed" || status === "failed" || status === "stopped",
      source: "openchatx-harness",
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
      expires_at: String(row.expires_at),
      ...(typeof row.usage === "string" ? { usage: usageSchema.parse(JSON.parse(row.usage)) } : {}),
    }
  }

  requestCancellation(jobId: string): void {
    if (this.closed) return
    this.db
      .prepare(
        "UPDATE recovery_receipt SET status='cancel_requested',updated_at=? WHERE job_id=? AND status='running'"
      )
      .run(new Date().toISOString(), jobId)
  }

  finish(
    jobId: string,
    status: "completed" | "failed" | "stopped" | "unknown",
    usage?: SubagentTokenUsage
  ): void {
    if (this.closed) return
    this.db
      .prepare(
        "UPDATE recovery_receipt SET status=?,updated_at=?,usage=? WHERE job_id=? AND status IN ('running','cancel_requested')"
      )
      .run(status, new Date().toISOString(), usage ? JSON.stringify(usage) : null, jobId)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db
      .prepare(
        "UPDATE recovery_receipt SET status='unknown',updated_at=? WHERE status IN ('running','cancel_requested')"
      )
      .run(new Date().toISOString())
    this.db.close()
  }
}
