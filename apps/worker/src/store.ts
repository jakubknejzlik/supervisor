import { z } from 'zod';
import { canonical } from '@supervisor/core/canonical';
import { DurableObject } from 'cloudflare:workers';
import { matchesCategory } from '@supervisor/core/category';
import { validateNextAction } from '@supervisor/core/next-action';
import { displayTimezone } from '@supervisor/core/i18n';
import { waitingOnYou } from '@supervisor/core/identity';
import { isOpen, supervisionItem, encodeSupervisionCursor, decodeSupervisionCursor, SUPERVISION_PAGE_DEFAULT, SUPERVISION_SCAN_MAX, type SupervisionItem } from '@supervisor/core/supervision';
import { schemas, isWrite, StoreError, taskSummary, type Tool, type Identity, type RecordValue, type RelationshipView } from '@supervisor/core/schema';
import { normalizeTags } from '@supervisor/core/tags';
import { validateOrigin, matchRequestProblem, requestRelation, requestKeys, type MatchRequest } from '@supervisor/core/origin';
import { SOURCE_ATTEMPTS_SHOWN, SOURCE_CHECK_INTERVAL_DEFAULT, SOURCE_CHECK_MODE_DEFAULT, SOURCE_HANDOFF_ANSWER_MINUTES, SOURCE_HANDOFF_UNANSWERED_NOTE, sourceSchedule, sourceCheckProblem, createSourceArguments, updateSourceArguments, deleteSourceArguments, sourceId, type RecordSourceCheck, type SourceAttempt, type SourceCheckMode, type SourceHandoff, type SourceView } from '@supervisor/core/sources';

type Row = { id: string; data: string; rev: number; checkedAt: string | null; updatedAt: string };
type Audit = { seq: number; at: string; actor: string; clientId: string | null; source: string | null; tool: string; recordId: string; fromRev: number; toRev: number; changedFields: string; note: string | null };
const decode = ({ id, data, rev, checkedAt, updatedAt }: Row): RecordValue => ({ id, data: JSON.parse(data), rev, checkedAt, updatedAt });
type SourceRow = { id: string; type: string; name: string; source_key: string | null; rev: number; enabled: number; hints: string | null; created_at: string; updated_at: string; last_attempt_at: string | null; last_attempt_result: SourceAttempt['result'] | null; last_attempt_reason: SourceAttempt['reason']; last_attempt_note: string | null; last_complete_success_at: string | null; checkpoint: string | null; check_interval_minutes: number; check_mode: SourceCheckMode };
type HandoffRow = { id: string; source_id: string; started_at: string; answer_by: string; state: 'pending' | 'recorded' | 'unanswered'; closed_at: string | null; result: SourceAttempt['result'] | null; reason: SourceAttempt['reason']; note: string | null; checkpoint: string | null };
type AttemptRow = { source_id: string; at: string; result: SourceAttempt['result']; reason: SourceAttempt['reason']; note: string | null };
const handoffView = (row: HandoffRow): SourceHandoff => ({ id: row.id, startedAt: row.started_at, answerBy: row.answer_by });
// `now` only derives the read-time schedule (`nextCheckAt`, `due`); nothing is stored.
// `handoff` is the source's outstanding handoff, if any.
const sourceView = (row: SourceRow, now: number, handoff: HandoffRow | undefined): SourceView => ({
  id: row.id, type: row.type, name: row.name, key: row.source_key ?? null, rev: row.rev ?? 1, enabled: row.enabled === 1, hints: row.hints ?? null, createdAt: row.created_at, updatedAt: row.updated_at,
  lastAttempt: row.last_attempt_at && row.last_attempt_result ? { at: row.last_attempt_at, result: row.last_attempt_result, reason: row.last_attempt_reason, note: row.last_attempt_note } : null,
  lastCompleteSuccessAt: row.last_complete_success_at, checkpoint: row.checkpoint, checkIntervalMinutes: row.check_interval_minutes,
  ...sourceSchedule({ enabled: row.enabled === 1, checkIntervalMinutes: row.check_interval_minutes, lastAttemptAt: row.last_attempt_at, handoffAnswerBy: handoff?.answer_by ?? null }, now),
  checkMode: row.check_mode ?? SOURCE_CHECK_MODE_DEFAULT, handoff: handoff ? handoffView(handoff) : null,
});
const attemptView = (row: AttemptRow): SourceAttempt => ({ at: row.at, result: row.result, reason: row.reason, note: row.note });
export type SourceAction = 'create' | 'update' | 'delete';
type Edge = { kind: RelationshipView['type']; from_id: string; to_id: string };
const relationshipView = (edge: Pick<Edge, 'kind' | 'from_id'>, taskId: string, other: Pick<RecordValue, 'id' | 'data'>): RelationshipView => ({
  type: edge.kind,
  perspective: edge.kind === 'relates_to' ? 'relates_to' : edge.from_id === taskId ? 'blocks' : 'is_blocked_by',
  otherTask: taskSummary(other),
});

// Attachment RPC is metadata-only and deliberately absent from Tool/schemas.
// These values are serializable DO results; they never authorize deletion implicitly.
export const PENDING_UPLOAD_GRACE_MS = 24 * 60 * 60 * 1000;
export const FILE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const UPLOAD_LEASE_MS = 5 * 60 * 1000;
export const ATTACHMENT_ALARM_BACKOFF_MS = 60 * 1000;
const attachmentId = z.string().min(1).max(200);
const operationKey = z.string().uuid();
export const uploadArguments = z.object({
  taskId: attachmentId,
  name: z.string().min(1).max(255).refine(value => !/[\/\\\x00-\x1f\x7f]/.test(value) && value !== '.' && value !== '..'),
  contentType: z.string().min(1).max(127).regex(/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/),
  size: z.number().int().min(1).max(2_097_152), sha256: z.string().regex(/^[a-f0-9]{64}$/), idempotencyKey: operationKey,
}).strict();
export const attachArguments = z.object({
  fileId: z.string().uuid(), taskIds: z.array(attachmentId).min(1).max(100).refine(ids => new Set(ids).size === ids.length),
  idempotencyKey: operationKey,
}).strict();
export const unlinkArguments = z.object({ fileId: z.string().uuid(), taskId: attachmentId, idempotencyKey: operationKey }).strict();
export const listFilesArguments = z.object({
  taskId: attachmentId, limit: z.number().int().min(1).max(100).default(100), cursor: z.string().min(1).max(512).optional(),
}).strict();
const reservationSchema = z.object({
  operationId: z.string().uuid(), fileId: z.string().uuid(), generation: z.number().int().positive(),
  objectKey: z.string(), fence: z.number().int().positive(), expiresAt: z.number(), leaseExpiresAt: z.number(),
}).strict();
export type UploadArguments = z.infer<typeof uploadArguments>;
export type UploadReservation = z.infer<typeof reservationSchema>;
const publishArguments = z.object({ reservation: reservationSchema, verified: z.object({
  size: z.number().int(), sha256: z.string(), contentType: z.string(),
  classification: z.enum(['download', 'png', 'jpeg', 'webp', 'eml']),
}).strict() }).strict();
export type PublishArguments = z.infer<typeof publishArguments>;
export type AttachmentError = 'invalid_arguments' | 'insufficient_scope' | 'record_not_found' | 'file_not_found' | 'content_mismatch' | 'idempotency_conflict' | 'upload_expired' | 'file_deleting' | 'upload_pending' | 'lease_held' | 'lease_expired' | 'fenced' | 'reservation_expired';
/**
 * Slice 3 (Worker) may delete only on delete_reserved with matching objectKey /
 * generation. Every other result, unknown or transport failure retains both the
 * object and pending inventory. Lease ownership never grants cleanup authority.
 * Slice 4 (alarm executor) deletes only generations claimed deleting by the DO,
 * never on the strength of a request-level rejection (including grace expiry).
 */
export type AttachmentFailure =
  | { outcome: 'rejected'; error: AttachmentError; objectDisposition: 'retain'; retryAfter?: number }
  | { outcome: 'rejected'; error: AttachmentError; objectDisposition: 'delete_reserved'; objectKey: string; generation: number; fence: number }
  | { outcome: 'internal_error'; error: 'internal_error'; objectDisposition: 'retain' }
  | { outcome: 'unknown'; error: 'upload_pending'; objectDisposition: 'retain' };
export type UploadResult = AttachmentFailure
  | { outcome: 'reserved'; reservation: UploadReservation; replay: boolean; leaseState: 'acquired' | 'in_progress' | 'takeover'; verifyExistingObject: boolean }
  | { outcome: 'committed'; receipt: FileReceipt };
export type FileMetadata = {
  id: string; name: string; contentType: string; classification: PublishArguments['verified']['classification'];
  size: number; sha256: string; state: 'ready' | 'tombstoned' | 'deleting' | 'deleted'; creator: { issuer: string; sub: string }; createdAt: string;
};
export type FileReceipt = { file: FileMetadata; taskIds: string[]; version: number; operationId: string; removed?: boolean };
type OperationRow = { id: string; file_id: string; generation: number; actor_issuer: string; actor_subject: string; operation: string; idempotency_key: string; fingerprint: string; status: 'reserved' | 'committed' | 'rejected'; receipt: string | null; error: AttachmentError | null };
type PendingRow = { operation_id: string; file_id: string; generation: number; object_key: string; fence: number; created_at: number; expires_at: number; lease_expires_at: number; next_due_at: number | null; state: 'prepared' | 'pending' | 'uncertain' | 'resolved' | 'rejected' | 'deleting' | 'deleted'; arguments: string };
type FileRow = { id: string; object_key: string; generation: number; size: number; sha256: string; content_type: string; classification: FileMetadata['classification']; name: string; actor_issuer: string; actor_subject: string; created_at: string; updated_at: string; state: 'ready' | 'tombstoned' | 'deleting' | 'deleted'; retention_deadline: number | null };
class AttachmentRejection extends Error { constructor(public code: AttachmentError) { super(code); } }
const rejectAttachment = (code: AttachmentError): never => { throw new AttachmentRejection(code); };
const attachmentFailure = (error: unknown): AttachmentFailure => error instanceof AttachmentRejection
  ? { outcome: 'rejected', error: error.code, objectDisposition: 'retain' }
  : error instanceof z.ZodError ? { outcome: 'rejected', error: 'invalid_arguments', objectDisposition: 'retain' } : { outcome: 'unknown', error: 'upload_pending', objectDisposition: 'retain' };
const reservationView = (p: PendingRow): UploadReservation => ({ operationId: p.operation_id, fileId: p.file_id, generation: p.generation, objectKey: p.object_key, fence: p.fence, expiresAt: p.expires_at, leaseExpiresAt: p.lease_expires_at });
const fileView = (f: FileRow): FileMetadata => ({ id: f.id, name: f.name, size: f.size, sha256: f.sha256, contentType: f.content_type, classification: f.classification, state: f.state, creator: { issuer: f.actor_issuer, sub: f.actor_subject }, createdAt: f.created_at });

type Tombstone = { object_key: string; file_id: string; generation: number; status: 'claimed' | 'swept'; state: 'deleting' | 'deleted'; next_sweep_at: number; sweep_delay: number };
export type StoreEnv = { ATTACHMENTS?: R2Bucket; ATTACHMENTS_ENABLED?: string; DISPLAY_TIMEZONE?: string };
export class SupervisorStore extends DurableObject<StoreEnv> {
  constructor(ctx: DurableObjectState, env: StoreEnv) {
    super(ctx, env);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS records (
      id TEXT PRIMARY KEY, data JSON NOT NULL, rev INTEGER NOT NULL,
      checkedAt TEXT NULL, updatedAt TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS audit (seq INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT NOT NULL, actor TEXT NOT NULL, tool TEXT NOT NULL, recordId TEXT NOT NULL,
      fromRev INTEGER NOT NULL, toRev INTEGER NOT NULL, changedFields JSON NOT NULL, note TEXT);`);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS store_state (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), version INTEGER NOT NULL);
      INSERT OR IGNORE INTO store_state(singleton,version) VALUES(1,0);`);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS task_relationships (
      kind TEXT NOT NULL CHECK(kind IN ('relates_to', 'blocks')),
      from_id TEXT NOT NULL, to_id TEXT NOT NULL,
      created_by TEXT NOT NULL, created_at TEXT NOT NULL,
      PRIMARY KEY(kind, from_id, to_id), CHECK(from_id <> to_id),
      CHECK(kind <> 'relates_to' OR from_id COLLATE BINARY < to_id COLLATE BINARY));
      CREATE INDEX IF NOT EXISTS task_relationships_from ON task_relationships(from_id);
      CREATE INDEX IF NOT EXISTS task_relationships_to ON task_relationships(to_id);`);
    // Source registry. The last attempt and the last complete success are stored
    // on the row; attempts keep only the latest dashboard history per source.
    // Deleted sources leave a name-only tombstone so linked tasks keep a label.
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS sources (
      id TEXT PRIMARY KEY, type TEXT NOT NULL, name TEXT NOT NULL,
      enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)),
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      last_attempt_at TEXT, last_attempt_result TEXT CHECK(last_attempt_result IN ('success','incomplete','failed')),
      last_attempt_reason TEXT, last_attempt_note TEXT,
      last_complete_success_at TEXT, checkpoint TEXT,
      check_interval_minutes INTEGER NOT NULL DEFAULT 0 CHECK(check_interval_minutes >= 0),
      check_mode TEXT NOT NULL DEFAULT 'direct' CHECK(check_mode IN ('direct','handoff')),
      source_key TEXT, rev INTEGER NOT NULL DEFAULT 1 CHECK(rev >= 1));
      CREATE TABLE IF NOT EXISTS source_attempts (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, source_id TEXT NOT NULL, at TEXT NOT NULL,
      result TEXT NOT NULL CHECK(result IN ('success','incomplete','failed')),
      reason TEXT, note TEXT, CHECK((result = 'success') = (reason IS NULL)));
      CREATE INDEX IF NOT EXISTS source_attempts_source ON source_attempts(source_id, seq);
      CREATE TABLE IF NOT EXISTS deleted_sources (
      id TEXT PRIMARY KEY, type TEXT NOT NULL, name TEXT NOT NULL, deleted_at TEXT NOT NULL);`);
    // Per-source retrieval hints. Rows created before hints existed upgrade in
    // place with no hints; identity, history and checkpoints are untouched.
    if (!ctx.storage.sql.exec<{ name: string }>('PRAGMA table_info(sources)').toArray().some(column => column.name === 'hints')) {
      ctx.storage.sql.exec('ALTER TABLE sources ADD COLUMN hints TEXT');
    }
    // Rows created before check intervals existed get 0 ("every check"), so
    // their effective frequency is unchanged until someone edits it.
    if (!ctx.storage.sql.exec<{ name: string }>('PRAGMA table_info(sources)').toArray().some(column => column.name === 'check_interval_minutes')) {
      ctx.storage.sql.exec('ALTER TABLE sources ADD COLUMN check_interval_minutes INTEGER NOT NULL DEFAULT 0 CHECK(check_interval_minutes >= 0)');
    }
    // Rows created before handoffs existed are checked directly, as before.
    if (!ctx.storage.sql.exec<{ name: string }>('PRAGMA table_info(sources)').toArray().some(column => column.name === 'check_mode')) {
      ctx.storage.sql.exec("ALTER TABLE sources ADD COLUMN check_mode TEXT NOT NULL DEFAULT 'direct' CHECK(check_mode IN ('direct','handoff'))");
    }
    // Rows created before stable keys and configuration revisions existed have
    // no key and start at revision 1; identity, history and checkpoints stay.
    if (!ctx.storage.sql.exec<{ name: string }>('PRAGMA table_info(sources)').toArray().some(column => column.name === 'source_key')) {
      ctx.storage.sql.exec('ALTER TABLE sources ADD COLUMN source_key TEXT');
    }
    if (!ctx.storage.sql.exec<{ name: string }>('PRAGMA table_info(sources)').toArray().some(column => column.name === 'rev')) {
      ctx.storage.sql.exec('ALTER TABLE sources ADD COLUMN rev INTEGER NOT NULL DEFAULT 1 CHECK(rev >= 1)');
    }
    // One row per stable source identity: a repeated or concurrent create with
    // the same type and key can never add a second row. Names may repeat.
    ctx.storage.sql.exec('CREATE UNIQUE INDEX IF NOT EXISTS sources_type_key ON sources(type, source_key) WHERE source_key IS NOT NULL');
    // Webhook handoffs of due checks. At most one is pending per source; a closed
    // handoff keeps its recorded result so a repeated return is recognised.
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS source_handoffs (
      id TEXT PRIMARY KEY, source_id TEXT NOT NULL, started_at TEXT NOT NULL, answer_by TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','recorded','unanswered')), closed_at TEXT,
      result TEXT, reason TEXT, note TEXT, checkpoint TEXT);
      CREATE UNIQUE INDEX IF NOT EXISTS source_handoffs_pending ON source_handoffs(source_id) WHERE state = 'pending';
      CREATE INDEX IF NOT EXISTS source_handoffs_source ON source_handoffs(source_id, started_at);`);
    // Old read-only unit fixtures omit storage transactions; real DO storage always supplies them.
    if (ctx.storage.transactionSync) ctx.blockConcurrencyWhile(async () => {
      const existing = await ctx.storage.getAlarm();
      const due = ctx.storage.transactionSync(() => {
        this.migrateAttachments();
        return this.migrateAttachmentGC();
      });
      // Even a read-only first request must persist the backfill's deadline.
      await this.armAttachments(due, existing);
    });
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    // Preserve historical audit attribution when adding optional columns.
    const columns = ctx.storage.sql.exec<{ name: string }>('PRAGMA table_info(audit)').toArray();
    for (const name of ['source', 'clientId']) {
      if (!columns.some(column => column.name === name)) ctx.storage.sql.exec(`ALTER TABLE audit ADD COLUMN ${name} TEXT`);
    }
  }
  private migrateAttachments() {
    const sql = this.ctx.storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL)`);
    if (sql.exec("SELECT id FROM schema_migrations WHERE id='attachments-v1'").toArray().length) return;
    sql.exec(`CREATE TABLE files (
      id TEXT PRIMARY KEY, object_key TEXT NOT NULL UNIQUE, generation INTEGER NOT NULL CHECK(generation > 0),
      size INTEGER NOT NULL CHECK(size BETWEEN 1 AND 2097152), sha256 TEXT NOT NULL CHECK(length(sha256)=64),
      content_type TEXT NOT NULL, classification TEXT NOT NULL CHECK(classification IN ('download','png','jpeg','webp','eml')),
      name TEXT NOT NULL, actor_issuer TEXT NOT NULL, actor_subject TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('ready','tombstoned','deleting','deleted')), retention_deadline INTEGER,
      CHECK(object_key='files/v1/' || id || '/' || generation),
      CHECK(state <> 'tombstoned' OR retention_deadline IS NOT NULL), CHECK(state <> 'ready' OR retention_deadline IS NULL));
      CREATE TABLE task_files (
      task_id TEXT NOT NULL REFERENCES records(id), file_id TEXT NOT NULL REFERENCES files(id),
      actor_issuer TEXT NOT NULL, actor_subject TEXT NOT NULL, created_at TEXT NOT NULL,
      PRIMARY KEY(task_id,file_id));
      CREATE INDEX task_files_file ON task_files(file_id);
      CREATE INDEX files_retention ON files(state,retention_deadline);
      CREATE TABLE file_operations (
      id TEXT PRIMARY KEY, file_id TEXT NOT NULL, generation INTEGER NOT NULL CHECK(generation > 0),
      actor_issuer TEXT NOT NULL, actor_subject TEXT NOT NULL,
      operation TEXT NOT NULL CHECK(operation IN ('upload_file','link_file','unlink_file')), idempotency_key TEXT NOT NULL,
      fingerprint TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('reserved','committed','rejected')),
      receipt JSON, error TEXT, created_at TEXT NOT NULL,
      UNIQUE(actor_issuer,actor_subject,operation,idempotency_key), UNIQUE(id,file_id,generation),
      CHECK((status='committed' AND receipt IS NOT NULL) OR (status<>'committed' AND receipt IS NULL)));
      CREATE TABLE pending_uploads (
      operation_id TEXT PRIMARY KEY, file_id TEXT NOT NULL UNIQUE,
      generation INTEGER NOT NULL CHECK(generation > 0), object_key TEXT NOT NULL UNIQUE,
      fence INTEGER NOT NULL CHECK(typeof(fence)='integer' AND fence > 0), created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      lease_expires_at INTEGER NOT NULL, next_due_at INTEGER,
      state TEXT NOT NULL CHECK(state IN ('prepared','pending','uncertain','resolved','rejected','deleting')),
      arguments JSON NOT NULL, CHECK(lease_expires_at <= expires_at), CHECK(expires_at > created_at),
      CHECK(object_key='files/v1/' || file_id || '/' || generation),
      FOREIGN KEY(operation_id,file_id,generation) REFERENCES file_operations(id,file_id,generation));
      CREATE INDEX pending_uploads_due ON pending_uploads(state,next_due_at);
      CREATE TRIGGER operation_immutable_identity BEFORE UPDATE OF id,file_id,generation,actor_issuer,actor_subject,operation,idempotency_key,fingerprint ON file_operations
      BEGIN SELECT RAISE(ABORT,'immutable operation'); END;
      CREATE TRIGGER operation_immutable_receipt BEFORE UPDATE ON file_operations WHEN OLD.status='committed'
      BEGIN SELECT RAISE(ABORT,'immutable receipt'); END;
      CREATE TRIGGER files_immutable_generation BEFORE UPDATE OF id,object_key,generation ON files
      BEGIN SELECT RAISE(ABORT,'immutable generation'); END;
      CREATE TRIGGER pending_immutable_generation BEFORE UPDATE OF operation_id,file_id,object_key,generation,created_at,expires_at,arguments ON pending_uploads
      BEGIN SELECT RAISE(ABORT,'immutable reservation'); END;
      CREATE TRIGGER pending_lease_takeover BEFORE UPDATE OF fence,lease_expires_at ON pending_uploads
      WHEN NEW.fence<>OLD.fence+1 OR NEW.lease_expires_at<=OLD.lease_expires_at
        OR OLD.state NOT IN ('prepared','pending','uncertain')
        OR NOT EXISTS (SELECT 1 FROM file_operations WHERE id=OLD.operation_id AND status='reserved')
      BEGIN SELECT RAISE(ABORT,'invalid lease takeover'); END;`);
    sql.exec("INSERT INTO schema_migrations (id,applied_at) VALUES ('attachments-v1', ?)", new Date().toISOString());
  }
  private migrateAttachmentGC() {
    const sql = this.ctx.storage.sql;
    const pendingSchema = sql.exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type='table' AND name='pending_uploads'").one().sql;
    if (pendingSchema.includes("'deleting','deleted'")) return this.attachmentDue();
    sql.exec(`CREATE TABLE IF NOT EXISTS object_tombstones (
      object_key TEXT PRIMARY KEY, file_id TEXT NOT NULL, generation INTEGER NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('claimed','swept')),
      state TEXT NOT NULL CHECK(state IN ('deleting','deleted')),
      claimed_at INTEGER NOT NULL, deleted_at INTEGER, last_swept_at INTEGER,
      next_sweep_at INTEGER NOT NULL, resurrections INTEGER NOT NULL DEFAULT 0,
      sweep_delay INTEGER NOT NULL DEFAULT 60000,
      UNIQUE(object_key,generation));
      CREATE INDEX IF NOT EXISTS object_tombstones_due ON object_tombstones(next_sweep_at);`);
    // Preserve every v1 reservation and its constraints/triggers, adding only a
    // terminal state. No operation or file generation loses its immutability.
    const schema = sql.exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type='table' AND name='pending_uploads'").one().sql;
    const dependents = sql.exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE tbl_name='pending_uploads' AND type IN ('index','trigger') AND sql IS NOT NULL").toArray();
    sql.exec(schema.replace(/CREATE TABLE "?pending_uploads"?/, 'CREATE TABLE pending_uploads_v2').replace("'rejected','deleting'", "'rejected','deleting','deleted'"));
    sql.exec('INSERT INTO pending_uploads_v2 SELECT * FROM pending_uploads; DROP TABLE pending_uploads; ALTER TABLE pending_uploads_v2 RENAME TO pending_uploads;');
    for (const row of dependents) sql.exec(row.sql);
    sql.exec(`DROP TRIGGER operation_immutable_identity;
      CREATE TRIGGER operation_immutable_identity BEFORE UPDATE OF id,file_id,actor_issuer,actor_subject,operation,idempotency_key,fingerprint ON file_operations
      BEGIN SELECT RAISE(ABORT,'immutable operation'); END;
      CREATE TRIGGER IF NOT EXISTS operation_generation_replacement BEFORE UPDATE OF generation ON file_operations
      WHEN OLD.status<>'reserved' OR NEW.generation<>OLD.generation+1
        OR NOT EXISTS (SELECT 1 FROM object_tombstones WHERE file_id=OLD.file_id AND generation=OLD.generation AND status='claimed')
      BEGIN SELECT RAISE(ABORT,'immutable operation generation'); END;`);
    // Upgrade claims left by older runtimes without losing their inventory.
    const now = this.attachmentNow();
    sql.exec(`INSERT OR IGNORE INTO object_tombstones
      (object_key,file_id,generation,status,state,claimed_at,next_sweep_at)
      SELECT object_key,id,generation,'claimed','deleting',?,? FROM files WHERE state='deleting'
      UNION ALL SELECT object_key,file_id,generation,'claimed','deleting',?,? FROM pending_uploads WHERE state='deleting'`, now, now, now, now);
    return this.attachmentDue();
  }
  private hasObjectTombstone(key: string, generation: number) {
    return this.ctx.storage.sql.exec('SELECT 1 FROM object_tombstones WHERE object_key=? AND generation=?', key, generation).toArray().length > 0;
  }
  // T1: called only inside a transactionSync, before any object I/O.
  private claimObject(key: string, fileId: string, generation: number, now: number) {
    const sql = this.ctx.storage.sql;
    sql.exec("UPDATE files SET state='deleting',updated_at=? WHERE object_key=? AND generation=? AND state<>'deleted'", new Date(now).toISOString(), key, generation);
    sql.exec("UPDATE pending_uploads SET state='deleting',next_due_at=NULL WHERE object_key=? AND generation=? AND state<>'deleted'", key, generation);
    sql.exec(`INSERT OR IGNORE INTO object_tombstones
      (object_key,file_id,generation,status,state,claimed_at,deleted_at,next_sweep_at)
      VALUES (?,?,?,'claimed','deleting',?,NULL,?)`, key, fileId, generation, now, now);
  }
  async replaceUpload(raw: UploadReservation, identity: Identity): Promise<UploadResult> {
    try {
      const result = this.ctx.storage.transactionSync(() => {
        this.attachmentActor(identity);
        const r = reservationSchema.parse(raw), p = this.pending(r.operationId), now = this.attachmentNow();
        const op = this.ctx.storage.sql.exec<OperationRow>('SELECT * FROM file_operations WHERE id=?', r.operationId).toArray()[0];
        if (!p || !op || op.actor_issuer !== identity.issuer || op.actor_subject !== identity.sub) rejectAttachment('invalid_arguments');
        if (this.hasObjectTombstone(r.objectKey, r.generation)) rejectAttachment('file_deleting');
        if (p.fence !== r.fence || canonical(reservationView(p)) !== canonical(r)) rejectAttachment('fenced');
        if (p.state === 'deleting' || p.state === 'deleted' || this.hasObjectTombstone(p.object_key, p.generation)) rejectAttachment('file_deleting');
        if (op.status !== 'reserved' || this.attachmentFile(p.file_id)) rejectAttachment('file_deleting');
        if (now >= p.expires_at || now >= p.lease_expires_at) rejectAttachment('lease_expired');
        this.claimObject(p.object_key, p.file_id, p.generation, now);
        // Retired generation state lives in its own durable tombstone. Redirect
        // only the active reservation; never update immutable key columns.
        const sql = this.ctx.storage.sql;
        sql.exec('DELETE FROM pending_uploads WHERE operation_id=?', p.operation_id);
        sql.exec('UPDATE file_operations SET generation=generation+1 WHERE id=?', op.id);
        p.generation++; p.object_key = `files/v1/${p.file_id}/${p.generation}`; p.fence++; p.state = 'prepared';
        sql.exec('INSERT INTO pending_uploads (operation_id,file_id,generation,object_key,fence,created_at,expires_at,lease_expires_at,next_due_at,state,arguments) VALUES (?,?,?,?,?,?,?,?,?,?,?)', p.operation_id, p.file_id, p.generation, p.object_key, p.fence, p.created_at, p.expires_at, p.lease_expires_at, p.next_due_at, p.state, p.arguments);
        return { outcome: 'reserved' as const, reservation: reservationView(p), replay: true, leaseState: 'acquired' as const, verifyExistingObject: false };
      });
      await this.afterAttachment();
      return result;
    } catch (error) { return this.attachmentTransactionFailure(error); }
  }
  private attachmentActor(identity: Identity, capability: 'supervisor:read' | 'supervisor:write' = 'supervisor:write') {
    if (!identity || typeof identity.issuer !== 'string' || !identity.issuer.trim() || typeof identity.sub !== 'string' || !identity.sub.trim()) rejectAttachment('invalid_arguments');
    if (!Array.isArray(identity.capabilities) || !identity.capabilities.includes(capability)) rejectAttachment('insufficient_scope');
  }
  private attachmentOperation(identity: Identity, operation: string, key: string, fingerprint: string) {
    const op = this.ctx.storage.sql.exec<OperationRow>('SELECT * FROM file_operations WHERE actor_issuer=? AND actor_subject=? AND operation=? AND idempotency_key=?', identity.issuer, identity.sub, operation, key).toArray()[0];
    if (op && op.fingerprint !== fingerprint) rejectAttachment('idempotency_conflict');
    return op;
  }
  private pending(operationId: string) {
    return this.ctx.storage.sql.exec<PendingRow>('SELECT * FROM pending_uploads WHERE operation_id=?', operationId).toArray()[0];
  }
  private attachmentFile(fileId: string) {
    return this.ctx.storage.sql.exec<FileRow>('SELECT * FROM files WHERE id=?', fileId).toArray()[0];
  }
  private fileTaskIds(fileId: string) {
    return this.ctx.storage.sql.exec<{ task_id: string }>('SELECT task_id FROM task_files WHERE file_id=? ORDER BY task_id', fileId).toArray().map(row => row.task_id);
  }
  private attachmentAudit(operation: string, fileId: string, task: Row, identity: Identity, at: string) {
    this.ctx.storage.sql.exec('INSERT INTO audit (at,actor,clientId,source,tool,recordId,fromRev,toRev,changedFields,note) VALUES (?,?,?,NULL,?,?,?,?,?,?)', at, identity.email, identity.clientId, operation, task.id, task.rev, task.rev, '["attachments"]', `${operation}:${fileId}`);
  }
  private saveAttachmentReceipt(operationId: string, receipt: FileReceipt) {
    this.ctx.storage.sql.exec("UPDATE file_operations SET status='committed',receipt=? WHERE id=?", JSON.stringify(receipt), operationId);
  }
  // Scheduling and notifications happen after commit. Failure here cannot turn a
  // committed mutation into a confirmed rejection; its durable receipt wins.
  private async afterAttachment(version?: number, ids: string[] = []) {
    try { await this.scheduleAttachments(); } catch { /* SQL inventory survives for reconciliation */ }
    if (version !== undefined) try { await this.broadcast(version, ids); } catch { /* replay remains authoritative */ }
  }
  protected attachmentNow(): number { return Date.now(); }
  /**
   * A retry holding the current fence may replay an active lease; a caller
   * without that proof gets lease_held (retryAfter is milliseconds). After lease
   * expiry anyone with the same actor/key/fingerprint may take over atomically.
   * Only the lease/fence renew: fixed grace and cleanup deadline never extend.
   * Known pre-commit SQL/programming exceptions roll back and return internal_error,
   * not unknown: the DO knows that no transaction committed. Transport/lost-answer
   * uncertainty must still be reconciled by the caller, without deleting content.
   */
  async reserveUpload(raw: UploadArguments, identity: Identity, lease?: { fence: number }): Promise<UploadResult> {
    try {
      const result = this.ctx.storage.transactionSync(() => {
        this.attachmentActor(identity);
        const args = uploadArguments.parse(raw);
        const fingerprint = canonical(args), now = this.attachmentNow();
        const old = this.attachmentOperation(identity, 'upload_file', args.idempotencyKey, fingerprint);
        if (old?.status === 'committed') return { outcome: 'committed' as const, receipt: JSON.parse(old.receipt!) as FileReceipt };
        if (old) {
          const p = this.pending(old.id);
          if (!p) throw new Error('Missing reservation');
          if (p.state === 'deleting' || p.state === 'deleted' || this.hasObjectTombstone(p.object_key, p.generation)) rejectAttachment('file_deleting');
          if (old.status === 'rejected') rejectAttachment(old.error ?? 'reservation_expired');
          if (p.expires_at <= now) rejectAttachment('reservation_expired');
          if (p.lease_expires_at > now) {
            if (lease?.fence !== p.fence) return { outcome: 'rejected' as const, error: 'lease_held' as const, objectDisposition: 'retain' as const, retryAfter: p.lease_expires_at - now };
            return { outcome: 'reserved' as const, reservation: reservationView(p), replay: true, leaseState: 'in_progress' as const, verifyExistingObject: false };
          }
          // Renew only the lease. The Worker verifies the original key and
          // requests a separate fenced replacement only on proven mismatch.
          p.fence++;
          p.lease_expires_at = Math.min(now + UPLOAD_LEASE_MS, p.expires_at);
          this.ctx.storage.sql.exec('UPDATE pending_uploads SET fence=?,lease_expires_at=? WHERE operation_id=?', p.fence, p.lease_expires_at, p.operation_id);
          return { outcome: 'reserved' as const, reservation: reservationView(p), replay: true, leaseState: 'takeover' as const, verifyExistingObject: true };
        }
        if (!this.row(args.taskId)) rejectAttachment('record_not_found');
        const operationId = crypto.randomUUID(), fileId = crypto.randomUUID(), generation = 1;
        const p: PendingRow = { operation_id: operationId, file_id: fileId, generation, object_key: `files/v1/${fileId}/${generation}`, fence: 1, created_at: now, expires_at: now + PENDING_UPLOAD_GRACE_MS, lease_expires_at: now + UPLOAD_LEASE_MS, next_due_at: now + PENDING_UPLOAD_GRACE_MS, state: 'prepared', arguments: JSON.stringify(args) };
        this.ctx.storage.sql.exec("INSERT INTO file_operations (id,file_id,generation,actor_issuer,actor_subject,operation,idempotency_key,fingerprint,status,created_at) VALUES (?,?,?,?,?,'upload_file',?,?,'reserved',?)", operationId, fileId, generation, identity.issuer, identity.sub, args.idempotencyKey, fingerprint, new Date(now).toISOString());
        this.ctx.storage.sql.exec('INSERT INTO pending_uploads (operation_id,file_id,generation,object_key,fence,created_at,expires_at,lease_expires_at,next_due_at,state,arguments) VALUES (?,?,?,?,?,?,?,?,?,?,?)', p.operation_id, p.file_id, p.generation, p.object_key, p.fence, p.created_at, p.expires_at, p.lease_expires_at, p.next_due_at, p.state, p.arguments);
        return { outcome: 'reserved' as const, reservation: reservationView(p), replay: false, leaseState: 'acquired' as const, verifyExistingObject: false };
      });
      await this.afterAttachment();
      return result;
    } catch (error) { return this.attachmentTransactionFailure(error); }
  }
  private attachmentTransactionFailure(error: unknown): AttachmentFailure {
    if (error instanceof AttachmentRejection || error instanceof z.ZodError) return attachmentFailure(error);
    return { outcome: 'internal_error', error: 'internal_error', objectDisposition: 'retain' };
  }
  async publishUpload(raw: PublishArguments, identity: Identity): Promise<AttachmentFailure | { outcome: 'committed'; receipt: FileReceipt; replay: boolean }> {
    try {
      const result = this.ctx.storage.transactionSync(() => {
        this.attachmentActor(identity);
        // Parse the reservation separately so malformed verification can still
        // fence the known attempt before returning a confirmed rejection.
        const r = reservationSchema.parse(raw?.reservation);
        const p = this.pending(r.operationId);
        const op = this.ctx.storage.sql.exec<OperationRow>('SELECT * FROM file_operations WHERE id=?', r.operationId).toArray()[0];
        if (op?.status !== 'committed' && op?.actor_issuer === identity.issuer && op.actor_subject === identity.sub
          && r.fileId === op.file_id && this.hasObjectTombstone(r.objectKey, r.generation)) rejectAttachment('file_deleting');
        if (!p || !op || op.actor_issuer !== identity.issuer || op.actor_subject !== identity.sub
          || p.file_id !== r.fileId || p.object_key !== r.objectKey || p.generation !== r.generation) rejectAttachment('invalid_arguments');
        // Check fence before receipt replay or any terminal mutation. An old
        // holder shares the new holder's key and can NEVER authorize its deletion.
        if (p.fence !== r.fence) rejectAttachment('fenced');
        if (canonical(reservationView(p)) !== canonical(r)) rejectAttachment('invalid_arguments');
        if (op.status === 'committed') return { outcome: 'committed' as const, receipt: JSON.parse(op.receipt!) as FileReceipt, replay: true };
        const parsed = publishArguments.safeParse(raw);
        const args: UploadArguments = JSON.parse(p.arguments);
        const file = this.attachmentFile(p.file_id);
        if (this.hasObjectTombstone(p.object_key, p.generation) || p.state === 'deleted' || p.state === 'deleting' || file?.state === 'deleting' || file?.state === 'deleted') rejectAttachment('file_deleting');
        if (op.status === 'rejected') rejectAttachment(op.error ?? 'reservation_expired');
        const now = this.attachmentNow();
        // Expiry belongs to the alarm; lease expiry is transient and leaves the
        // operation/pending row available for a same-key takeover within grace.
        if (p.expires_at <= now) rejectAttachment('reservation_expired');
        if (p.lease_expires_at <= now) rejectAttachment('lease_expired');
        let reason: AttachmentError | undefined;
        if (!parsed.success) reason = 'invalid_arguments';
        else if (parsed.data.verified.size !== args.size || parsed.data.verified.sha256 !== args.sha256 || parsed.data.verified.contentType !== args.contentType) reason = 'content_mismatch';
        else if (!this.row(args.taskId)) reason = 'record_not_found';
        if (reason) {
          this.ctx.storage.sql.exec("UPDATE file_operations SET status='rejected',error=? WHERE id=?", reason, op.id);
          this.ctx.storage.sql.exec("UPDATE pending_uploads SET state='rejected',next_due_at=expires_at WHERE operation_id=?", op.id);
          return { outcome: 'rejected' as const, error: reason, objectDisposition: 'delete_reserved' as const, objectKey: p.object_key, generation: p.generation, fence: p.fence };
        }
        const at = new Date(now).toISOString();
        const verified = parsed.success ? parsed.data.verified : rejectAttachment('invalid_arguments');
        this.ctx.storage.sql.exec("INSERT INTO files (id,object_key,generation,size,sha256,content_type,classification,name,actor_issuer,actor_subject,created_at,updated_at,state,retention_deadline) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'ready',NULL)", p.file_id, p.object_key, p.generation, args.size, args.sha256, verified.contentType, verified.classification, args.name, identity.issuer, identity.sub, at, at);
        this.ctx.storage.sql.exec('INSERT INTO task_files (task_id,file_id,actor_issuer,actor_subject,created_at) VALUES (?,?,?,?,?)', args.taskId, p.file_id, identity.issuer, identity.sub, at);
        this.attachmentAudit('publishUpload', p.file_id, this.row(args.taskId)!, identity, at);
        const receipt: FileReceipt = { file: fileView(this.attachmentFile(p.file_id)!), taskIds: [args.taskId], version: this.bump(), operationId: op.id };
        this.saveAttachmentReceipt(op.id, receipt);
        this.ctx.storage.sql.exec("UPDATE pending_uploads SET state='resolved',next_due_at=NULL WHERE operation_id=?", op.id);
        return { outcome: 'committed' as const, receipt, replay: false };
      });
      await this.afterAttachment(result.outcome === 'committed' && !result.replay ? result.receipt.version : undefined, result.outcome === 'committed' ? result.receipt.taskIds : []);
      return result;
    } catch (error) {
      // A transactionSync exception is a known rollback, never an ambiguous
      // commit. Typed ownership/lease errors retain the shared reserved key.
      return this.attachmentTransactionFailure(error);
    }
  }
  async statusByObjectKey(raw: { objectKey: string; operationId: string; generation: number }, identity: Identity): Promise<AttachmentFailure | { outcome: 'absent' } | { outcome: 'known'; reservation: UploadReservation; pendingState: PendingRow['state']; fileState: FileRow['state'] | null; taskIds: string[]; operationStatus: OperationRow['status']; receipt: FileReceipt | null }> {
    try {
      this.attachmentActor(identity); // writers can reconcile without read scope
      const args = z.object({ objectKey: z.string().min(1), operationId: z.string().uuid(), generation: z.number().int().positive() }).strict().parse(raw);
      return this.ctx.storage.transactionSync(() => {
        const p = this.ctx.storage.sql.exec<PendingRow>('SELECT * FROM pending_uploads WHERE object_key=?', args.objectKey).toArray()[0];
        if (!p) {
          if (this.ctx.storage.sql.exec('SELECT id FROM files WHERE object_key=?', args.objectKey).toArray().length) throw new Error('Missing cleanup inventory');
          return { outcome: 'absent' as const };
        }
        const op = this.ctx.storage.sql.exec<OperationRow>('SELECT * FROM file_operations WHERE id=?', p.operation_id).toArray()[0];
        if (!op) throw new Error('Missing operation');
        if (op.actor_issuer !== identity.issuer || op.actor_subject !== identity.sub || p.operation_id !== args.operationId || p.generation !== args.generation) rejectAttachment('invalid_arguments');
        return { outcome: 'known' as const, reservation: reservationView(p), pendingState: p.state, fileState: this.attachmentFile(p.file_id)?.state ?? null, taskIds: this.fileTaskIds(p.file_id), operationStatus: op.status, receipt: op.receipt ? JSON.parse(op.receipt) as FileReceipt : null };
      });
    } catch (error) { return attachmentFailure(error); }
  }
  // Internal metadata-only authorization for each raw download. Never expose
  // object keys in public receipts, lists or dashboard snapshots.
  async downloadFile(raw: { taskId: string; fileId: string }, identity: Identity) {
    try {
      if (!identity.capabilities.includes('supervisor:read')) rejectAttachment('insufficient_scope');
      const args = z.object({ taskId: attachmentId, fileId: attachmentId }).strict().parse(raw);
      const file = this.ctx.storage.sql.exec<FileRow>(`SELECT f.* FROM files f
        JOIN task_files l ON l.file_id=f.id WHERE l.task_id=? AND f.id=? AND f.state='ready'
        AND EXISTS (SELECT 1 FROM file_operations o WHERE o.file_id=f.id AND o.operation='upload_file' AND o.status='committed')`, args.taskId, args.fileId).toArray()[0];
      if (!file || this.hasObjectTombstone(file.object_key, file.generation)) rejectAttachment('file_not_found');
      return { outcome: 'ready' as const, file: fileView(file), objectKey: file.object_key };
    } catch (error) { return attachmentFailure(error); }
  }
  private attachmentCursorKey?: Promise<CryptoKey>;
  private cursorKey() {
    return this.attachmentCursorKey ??= this.ctx.blockConcurrencyWhile(async () => {
      let secret = await this.ctx.storage.get<Uint8Array>('attachment-cursor-key');
      if (!secret) {
        secret = crypto.getRandomValues(new Uint8Array(32));
        await this.ctx.storage.put('attachment-cursor-key', secret);
      }
      return crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
    });
  }
  async listTaskFiles(raw: { taskId: string; limit?: number; cursor?: string }, identity: Identity) {
    try {
      this.attachmentActor(identity, 'supervisor:read');
      const args = listFilesArguments.parse(raw), key = await this.cursorKey();
      let after = '';
      if (args.cursor) {
        // The MAC binds the keyset position to this task and DO, surviving restarts.
        const match = /^([0-9a-f-]{36})\.([0-9a-f]{64})$/.exec(args.cursor);
        if (!match || !z.string().uuid().safeParse(match[1]).success) return attachmentFailure(new AttachmentRejection('invalid_arguments'));
        after = match[1];
        const signature = Uint8Array.from(match[2].match(/../g)!, byte => parseInt(byte, 16));
        if (!await crypto.subtle.verify('HMAC', key, signature, new TextEncoder().encode(JSON.stringify([args.taskId, after])))) rejectAttachment('invalid_arguments');
      }
      const page = this.ctx.storage.transactionSync(() => {
        if (!this.row(args.taskId)) rejectAttachment('record_not_found');
        const rows = this.ctx.storage.sql.exec<FileRow>(`SELECT f.* FROM files f
          JOIN task_files l ON l.file_id=f.id WHERE l.task_id=? AND f.state='ready' AND f.id>?
          AND EXISTS (SELECT 1 FROM file_operations o WHERE o.file_id=f.id AND o.operation='upload_file' AND o.status='committed')
          ORDER BY f.id LIMIT ?`, args.taskId, after, args.limit + 1).toArray();
        return { files: rows.slice(0, args.limit).map(fileView), more: rows.length > args.limit, version: this.state().version };
      });
      let nextCursor: string | null = null;
      if (page.more) {
        const last = page.files.at(-1)!.id;
        const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(JSON.stringify([args.taskId, last])));
        nextCursor = last + '.' + Array.from(new Uint8Array(mac), byte => byte.toString(16).padStart(2, '0')).join('');
      }
      return { outcome: 'listed' as const, files: page.files, nextCursor, version: page.version };
    } catch (error) { return attachmentFailure(error); }
  }
  async linkFile(raw: { fileId: string; taskIds: string[]; idempotencyKey: string }, identity: Identity) {
    return this.mutateFileLinks('link_file', raw, identity);
  }
  async unlinkFile(raw: { fileId: string; taskId: string; idempotencyKey: string }, identity: Identity) {
    return this.mutateFileLinks('unlink_file', raw, identity);
  }
  private async mutateFileLinks(operation: 'link_file' | 'unlink_file', raw: unknown, identity: Identity): Promise<AttachmentFailure | { outcome: 'committed'; receipt: FileReceipt; replay: boolean }> {
    try {
      const result = this.ctx.storage.transactionSync(() => {
        this.attachmentActor(identity);
        const args = operation === 'link_file' ? attachArguments.parse(raw) : unlinkArguments.parse(raw);
        const taskIds = 'taskIds' in args ? [...args.taskIds].sort() : [args.taskId];
        const fingerprint = canonical({ ...args, ...('taskIds' in args ? { taskIds } : {}) });
        const old = this.attachmentOperation(identity, operation, args.idempotencyKey, fingerprint);
        if (old?.status === 'committed') return { outcome: 'committed' as const, receipt: JSON.parse(old.receipt!) as FileReceipt, replay: true, changed: false, changedTaskIds: [] as string[] };
        const file = this.attachmentFile(args.fileId);
        if (!file) rejectAttachment('file_not_found');
        if (this.hasObjectTombstone(file.object_key, file.generation) || file.state === 'deleting' || file.state === 'deleted') rejectAttachment('file_deleting');
        const tasks = taskIds.map(id => this.row(id) ?? rejectAttachment('record_not_found'));
        const at = new Date(this.attachmentNow()).toISOString(), operationId = crypto.randomUUID();
        const changedTaskIds: string[] = [];
        for (const task of tasks) {
          const changed = operation === 'link_file'
            ? this.ctx.storage.sql.exec('INSERT OR IGNORE INTO task_files (task_id,file_id,actor_issuer,actor_subject,created_at) VALUES (?,?,?,?,?)', task.id, file.id, identity.issuer, identity.sub, at).rowsWritten
            : this.ctx.storage.sql.exec('DELETE FROM task_files WHERE task_id=? AND file_id=?', task.id, file.id).rowsWritten;
          if (changed > 0) { changedTaskIds.push(task.id); this.attachmentAudit(operation === 'link_file' ? 'linkFile' : 'unlinkFile', file.id, task, identity, at); }
        }
        const changed = changedTaskIds.length > 0;
        if (changed) {
          const linked = this.fileTaskIds(file.id).length > 0;
          this.ctx.storage.sql.exec('UPDATE files SET state=?,retention_deadline=?,updated_at=? WHERE id=?', linked ? 'ready' : 'tombstoned', linked ? null : this.attachmentNow() + FILE_RETENTION_MS, at, file.id);
        }
        const receipt: FileReceipt = { file: fileView(this.attachmentFile(file.id)!), taskIds: this.fileTaskIds(file.id), version: changed ? this.bump() : this.state().version, operationId, ...(operation === 'unlink_file' ? { removed: changed } : {}) };
        this.ctx.storage.sql.exec("INSERT INTO file_operations (id,file_id,generation,actor_issuer,actor_subject,operation,idempotency_key,fingerprint,status,receipt,created_at) VALUES (?,?,?,?,?,?,?,?,'committed',?,?)", operationId, file.id, file.generation, identity.issuer, identity.sub, operation, args.idempotencyKey, fingerprint, JSON.stringify(receipt), at);
        return { outcome: 'committed' as const, receipt, replay: false, changed, changedTaskIds };
      });
      await this.afterAttachment(result.changedTaskIds.length > 0 ? result.receipt.version : undefined, result.changedTaskIds);
      return { outcome: result.outcome, receipt: result.receipt, replay: result.replay };
    } catch (error) { return attachmentFailure(error); }
  }
  private attachmentDue() {
    // T1 (or migration backfill) represents every deleting generation in
    // object_tombstones. Both claimed and swept rows remain scheduled work.
    return this.ctx.storage.sql.exec<{ due: number | null }>(`SELECT min(due) AS due FROM (
      SELECT CASE WHEN state='uncertain' THEN ? ELSE next_due_at END AS due FROM pending_uploads
        WHERE state IN ('prepared','pending','uncertain','rejected')
      UNION ALL SELECT retention_deadline FROM files WHERE state='tombstoned'
      UNION ALL SELECT next_sweep_at FROM object_tombstones WHERE ?=1)`, this.attachmentNow() + ATTACHMENT_ALARM_BACKOFF_MS, this.env.ATTACHMENTS_ENABLED === 'true' && this.env.ATTACHMENTS ? 1 : 0).one().due;
  }
  private async armAttachments(due: number | null, existing: number | null, fromAlarm = false, failed = false, fallback?: number) {
    const now = this.attachmentNow();
    let target = due === null ? null : Math.max(now, due);
    if (failed) target = target === null ? now + ATTACHMENT_ALARM_BACKOFF_MS : Math.max(target, now + ATTACHMENT_ALARM_BACKOFF_MS);
    const computedTarget = target;
    // A handler may consume overdue deadlines and its own crash fallback, but
    // must preserve an earlier future deadline installed by concurrent work.
    if (!fromAlarm || (!failed && target !== null && existing !== fallback && existing !== null && existing > now)) {
      if (existing !== null) target = target === null ? existing : Math.min(existing, target);
    }
    // Called immediately after the synchronous queue read: no yield before the
    // alarm API call, including deletion of the fallback on successful empty GC.
    if (target !== null) await this.ctx.storage.setAlarm(target);
    else if (fromAlarm) await this.ctx.storage.deleteAlarm();
    return computedTarget;
  }
  private async scheduleAttachments(fromAlarm = false, failed = false, fallback?: number) {
    // Read the existing alarm before the final queue snapshot so any work
    // arriving during an earlier R2 await is included without a later yield.
    const existing = await this.ctx.storage.getAlarm();
    const due = this.ctx.storage.transactionSync(() => this.attachmentDue());
    return this.armAttachments(due, existing, fromAlarm, failed, fallback);
  }
  protected attachmentBucket(): R2Bucket | undefined { return this.env.ATTACHMENTS; }
  protected async attachmentGCBarrier(_point: 'before_io' | 'after_io', _key: string): Promise<void> {}
  private servedGeneration(t: Pick<Tombstone, 'object_key' | 'generation'>) {
    return this.ctx.storage.sql.exec(`SELECT 1 FROM files WHERE object_key=? AND generation=?
      AND state IN ('ready','tombstoned')`, t.object_key, t.generation).toArray().length > 0;
  }
  private async executeAttachmentGC() {
    const bucket = this.attachmentBucket();
    if (this.env.ATTACHMENTS_ENABLED !== 'true' || !bucket) return;
    const sql = this.ctx.storage.sql;
    // Bound work items, not calls: a present re-sweep uses HEAD + DELETE,
    // so 100 items make at most 200 R2 calls per alarm run.
    const due = sql.exec<Tombstone>('SELECT * FROM object_tombstones WHERE next_sweep_at<=? ORDER BY next_sweep_at,object_key LIMIT 100', this.attachmentNow()).toArray();
    for (const t of due) {
      // The exact CURRENT served generation wins over stale inventory. A linked
      // g2 never protects g1, and no request can revive a legitimately claimed key.
      if (this.servedGeneration(t)) {
        sql.exec('UPDATE object_tombstones SET next_sweep_at=? WHERE object_key=?', this.attachmentNow() + 86400000, t.object_key);
        continue;
      }
      try {
        if (t.status === 'claimed') {
          await this.attachmentGCBarrier('before_io', t.object_key);
          await bucket.delete(t.object_key); // outside T1 and T2
          await this.attachmentGCBarrier('after_io', t.object_key);
          this.ctx.storage.transactionSync(() => {
            // T2 is keyed by the claim, never the active file/reservation ID.
            const claim = sql.exec<Tombstone>("SELECT * FROM object_tombstones WHERE object_key=? AND generation=? AND status='claimed'", t.object_key, t.generation).toArray()[0];
            if (!claim || this.servedGeneration(t)) return;
            if (sql.exec(`SELECT 1 FROM files WHERE object_key=? AND generation=? AND state<>'deleting'
              UNION ALL SELECT 1 FROM pending_uploads WHERE object_key=? AND generation=? AND state<>'deleting'`, t.object_key, t.generation, t.object_key, t.generation).toArray().length) return;
            const now = this.attachmentNow();
            sql.exec("UPDATE object_tombstones SET status='swept',state='deleted',deleted_at=?,last_swept_at=?,next_sweep_at=? WHERE object_key=? AND generation=?", now, now, now + ATTACHMENT_ALARM_BACKOFF_MS, t.object_key, t.generation);
            sql.exec("UPDATE files SET state='deleted',updated_at=? WHERE object_key=? AND generation=? AND state='deleting'", new Date(now).toISOString(), t.object_key, t.generation);
            sql.exec("UPDATE pending_uploads SET state='deleted' WHERE object_key=? AND generation=? AND state='deleting'", t.object_key, t.generation);
          });
        } else {
          const object = await bucket.head(t.object_key);
          if (object) await bucket.delete(t.object_key);
          const delay = object ? ATTACHMENT_ALARM_BACKOFF_MS : Math.min(t.sweep_delay * 2, 86400000);
          const now = this.attachmentNow();
          sql.exec("UPDATE object_tombstones SET last_swept_at=?,next_sweep_at=?,sweep_delay=?,resurrections=resurrections+? WHERE object_key=? AND generation=? AND status='swept'", now, now + delay, delay, object ? 1 : 0, t.object_key, t.generation);
        }
      } catch {
        sql.exec('UPDATE object_tombstones SET next_sweep_at=? WHERE object_key=? AND generation=?', this.attachmentNow() + ATTACHMENT_ALARM_BACKOFF_MS, t.object_key, t.generation);
      }
    }
  }
  async alarm() {
    if (this.env.ATTACHMENTS_ENABLED !== 'true') return;
    // Persist a fallback before work, including a thrown/unknown claim step.
    // Runtime automatic retries are finite and are never our retry mechanism.
    let failed = false;
    const fallback = this.attachmentNow() + ATTACHMENT_ALARM_BACKOFF_MS;
    try {
      await this.ctx.storage.setAlarm(fallback);
      const result = await this.attachmentAlarmStep();
      failed = result.outcome === 'unknown';
      if (!failed) await this.executeAttachmentGC();
    } catch { failed = true; }
    finally {
      try { await this.scheduleAttachments(true, failed, fallback); }
      catch {
        try { await this.ctx.storage.setAlarm(this.attachmentNow() + ATTACHMENT_ALARM_BACKOFF_MS); }
        catch { /* Storage is unavailable; never rely on a thrown runtime retry. */ }
      }
    }
  }
  async attachmentAlarmStep(): Promise<{ outcome: 'processed'; claimed: number; writes: number; nextAlarmAt: number | null } | { outcome: 'unknown'; error: 'upload_pending' }> {
    try {
      const result = this.ctx.storage.transactionSync(() => {
        const sql = this.ctx.storage.sql, now = this.attachmentNow();
        let claimed = 0, writes = 0;
        for (const p of sql.exec<PendingRow>("SELECT * FROM pending_uploads WHERE state IN ('prepared','pending','uncertain','rejected') AND ((state<>'uncertain' AND next_due_at<=?) OR EXISTS (SELECT 1 FROM files WHERE files.id=pending_uploads.file_id)) ORDER BY next_due_at,operation_id LIMIT 100", now).toArray()) {
          // Published generations use file retention, never pending expiry.
          const file = this.attachmentFile(p.file_id);
          const current = file?.object_key === p.object_key && file.generation === p.generation;
          // Current published content uses retention; superseded keys do not.
          if (current && (file.state === 'ready' || file.state === 'tombstoned')) {
            writes += sql.exec("UPDATE pending_uploads SET state='resolved',next_due_at=NULL WHERE operation_id=?", p.operation_id).rowsWritten;
            continue;
          }
          if (p.expires_at > now || p.state === 'uncertain') continue;
          writes += sql.exec("UPDATE pending_uploads SET state='deleting',next_due_at=NULL WHERE operation_id=?", p.operation_id).rowsWritten;
          writes += sql.exec("UPDATE file_operations SET status='rejected',error='upload_expired' WHERE id=? AND status='reserved'", p.operation_id).rowsWritten;
          this.claimObject(p.object_key, p.file_id, p.generation, now);
          claimed++;
        }
        for (const file of sql.exec<FileRow>("SELECT * FROM files WHERE state='tombstoned' AND retention_deadline<=? ORDER BY retention_deadline,id LIMIT ?", now, 100 - claimed).toArray()) {
          if (this.fileTaskIds(file.id).length) continue;
          writes += sql.exec("UPDATE files SET state='deleting',updated_at=? WHERE id=?", new Date(now).toISOString(), file.id).rowsWritten;
          writes += sql.exec("UPDATE pending_uploads SET state='deleting',next_due_at=NULL WHERE object_key=? AND generation=? AND state<>'deleting'", file.object_key, file.generation).rowsWritten;
          this.claimObject(file.object_key, file.id, file.generation, now);
          claimed++;
        }
        return { outcome: 'processed' as const, claimed, writes };
      });
      const nextAlarmAt = await this.scheduleAttachments();
      return { ...result, nextAlarmAt };
    } catch { return { outcome: 'unknown', error: 'upload_pending' }; }
  }

  private state() {
    return this.ctx.storage.sql.exec<{ version: number }>('SELECT version FROM store_state WHERE singleton=1').one();
  }
  private bump() {
    this.ctx.storage.sql.exec('UPDATE store_state SET version=version+1 WHERE singleton=1');
    return this.state().version;
  }
  private async broadcast(version: number, ids: string[]) {
    // Failed writes never reach this path. Bound invalidation hints; all clients
    // refetch the full snapshot, including when ids is empty.
    await this.ctx.storage.sync();
    const event = JSON.stringify({ type: 'changed', version, ids: ids.length <= 100 ? ids : [] });
    for (const socket of this.ctx.getWebSockets()) {
      try { socket.send(event); } catch { try { socket.close(1011, 'Reconnect'); } catch { /* already closed */ } }
    }
  }
  async fetch(request: Request) {
    if (new URL(request.url).pathname !== '/api/ws') return new Response(null, { status: 404 });
    if (request.method !== 'GET' || request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return new Response(null, { status: 426 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    // Closes the snapshot -> subscribe race, including after reconnect.
    server.send(JSON.stringify({ type: 'changed', version: this.state().version, ids: [] }));
    return new Response(null, { status: 101, webSocket: client });
  }
  webSocketMessage(socket: WebSocket, _message: string | ArrayBuffer) { socket.close(1008, 'Only ping is supported'); }
  webSocketClose(socket: WebSocket, code: number, reason: string) {
    if (code !== 1006) socket.close(code === 1005 ? undefined : code, reason);
  }
  webSocketError(socket: WebSocket) { socket.close(1011, 'Reconnect'); }
  private row(id: string) {
    return this.ctx.storage.sql.exec<Row>('SELECT * FROM records WHERE id = ?', id).toArray()[0];
  }
  private relationships(taskId: string): RelationshipView[] {
    return this.ctx.storage.sql.exec<{ kind: RelationshipView['type']; from_id: string; id: string; data: string }>(`
      SELECT edge.kind, edge.from_id, other.id, other.data
      FROM task_relationships edge JOIN records other
        ON other.id = CASE WHEN edge.from_id = ? THEN edge.to_id ELSE edge.from_id END
      WHERE edge.from_id = ? OR edge.to_id = ?
      ORDER BY edge.kind, edge.from_id, edge.to_id`, taskId, taskId, taskId).toArray()
      .map(row => relationshipView(row, taskId, { id: row.id, data: JSON.parse(row.data) }));
  }
  async call(tool: Tool, raw: unknown, identity: Identity): Promise<string> {
    return this.serialized(() => this.execute(tool, raw, identity));
  }
  // RPC errors do not preserve custom properties: serialize inside the DO boundary.
  private async serialized(run: () => Promise<unknown>): Promise<string> {
    try { return JSON.stringify({ value: await run() }); }
    catch (error) {
      if (error instanceof StoreError) return JSON.stringify({ error: { error: error.code, ...(error.currentRev !== undefined ? { currentRev: error.currentRev } : {}), ...(error.taskId !== undefined ? { taskId: error.taskId } : {}) } });
      if (error instanceof Error && error.name === 'ZodError') return JSON.stringify({ error: { error: 'invalid_arguments' } });
      throw error;
    }
  }
  protected sourceNow(): number { return Date.now(); }
  private sourceRow(id: string) {
    return this.ctx.storage.sql.exec<SourceRow>('SELECT * FROM sources WHERE id = ?', id).toArray()[0];
  }
  // The default list is what the existing check scans now: enabled sources whose
  // interval has elapsed since their last attempt. Listing records nothing.
  private listSources(includeDisabled: boolean, includeNotDue: boolean) {
    const now = this.sourceNow(), handoffs = this.pendingHandoffs();
    return this.ctx.storage.sql.exec<SourceRow>('SELECT * FROM sources ORDER BY type, name, id').toArray()
      .map(row => sourceView(row, now, handoffs.get(row.id)))
      .filter(source => source.enabled ? source.due || includeNotDue : includeDisabled);
  }
  // A missing row is never recreated; a deleted one is reported as such.
  private missingSource(id: string): never {
    const deleted = this.ctx.storage.sql.exec('SELECT 1 FROM deleted_sources WHERE id = ?', id).toArray().length > 0;
    throw new StoreError(deleted ? 'source_deleted' : 'source_not_found');
  }
  private sourceAudit(tool: string, id: string, identity: Identity, at: string, changedFields: string[], note: string | null) {
    this.ctx.storage.sql.exec('INSERT INTO audit (at, actor, clientId, source, tool, recordId, fromRev, toRev, changedFields, note) VALUES (?, ?, ?, NULL, ?, ?, 0, 0, ?, ?)', at, identity.email, identity.clientId, tool, `source:${id}`, JSON.stringify(changedFields), note);
  }
  private pendingHandoffs() {
    return new Map(this.ctx.storage.sql.exec<HandoffRow>("SELECT * FROM source_handoffs WHERE state = 'pending'").toArray().map(row => [row.source_id, row]));
  }
  private pendingHandoff(sourceId: string): HandoffRow | undefined {
    return this.ctx.storage.sql.exec<HandoffRow>("SELECT * FROM source_handoffs WHERE source_id = ? AND state = 'pending'", sourceId).toArray()[0];
  }
  private currentSourceView(id: string) {
    return sourceView(this.sourceRow(id)!, this.sourceNow(), this.pendingHandoff(id));
  }
  // Stores one attempt in the history and on the source row. Only a complete
  // success moves the last complete success and the checkpoint.
  private storeSourceAttempt(row: SourceRow, at: string, check: Pick<RecordSourceCheck, 'result' | 'reason' | 'note' | 'checkpoint'>, identity: Identity, tool: string, extraChanged: string[]) {
    const sql = this.ctx.storage.sql;
    const success = check.result === 'success';
    const reason = check.reason ?? null, note = check.note ?? null;
    sql.exec('INSERT INTO source_attempts (source_id, at, result, reason, note) VALUES (?, ?, ?, ?, ?)', row.id, at, check.result, reason, note);
    sql.exec('DELETE FROM source_attempts WHERE source_id = ? AND seq NOT IN (SELECT seq FROM source_attempts WHERE source_id = ? ORDER BY seq DESC LIMIT ?)', row.id, row.id, SOURCE_ATTEMPTS_SHOWN);
    const lastCompleteSuccessAt = success ? at : row.last_complete_success_at;
    const checkpoint = success && check.checkpoint !== undefined ? check.checkpoint : row.checkpoint;
    sql.exec('UPDATE sources SET last_attempt_at = ?, last_attempt_result = ?, last_attempt_reason = ?, last_attempt_note = ?, last_complete_success_at = ?, checkpoint = ? WHERE id = ?', at, check.result, reason, note, lastCompleteSuccessAt, checkpoint, row.id);
    const changed = ['lastAttempt', ...(success ? ['lastCompleteSuccessAt'] : []), ...(checkpoint !== row.checkpoint ? ['checkpoint'] : []), ...extraChanged];
    this.sourceAudit(tool, row.id, identity, at, changed, reason ? `${check.result}:${reason}` : check.result);
    return { at, result: check.result, reason, note };
  }
  // Closes a handoff with its recorded result; older closed handoffs beyond the
  // shown history are dropped.
  private closeHandoff(handoff: HandoffRow, state: 'recorded' | 'unanswered', at: string, check: Pick<RecordSourceCheck, 'result' | 'reason' | 'note' | 'checkpoint'>) {
    const sql = this.ctx.storage.sql;
    sql.exec('UPDATE source_handoffs SET state = ?, closed_at = ?, result = ?, reason = ?, note = ?, checkpoint = ? WHERE id = ?', state, at, check.result, check.reason ?? null, check.note ?? null, check.checkpoint ?? null, handoff.id);
    sql.exec("DELETE FROM source_handoffs WHERE source_id = ? AND state <> 'pending' AND id NOT IN (SELECT id FROM source_handoffs WHERE source_id = ? AND state <> 'pending' ORDER BY started_at DESC LIMIT ?)", handoff.source_id, handoff.source_id, SOURCE_ATTEMPTS_SHOWN);
  }
  // A pending handoff whose answer window has passed becomes the failed attempt
  // it is: recorded at its `answerBy`, never moving the last complete success.
  // There is no scheduler; this runs when the check next acts on the source.
  private settleUnansweredHandoff(row: SourceRow, now: number, identity: Identity): { pending?: HandoffRow; settled: boolean } {
    const handoff = this.pendingHandoff(row.id);
    if (!handoff || now < Date.parse(handoff.answer_by)) return { pending: handoff, settled: false };
    const unanswered = { result: 'failed', reason: 'timeout', note: SOURCE_HANDOFF_UNANSWERED_NOTE } as const;
    this.storeSourceAttempt(row, handoff.answer_by, unanswered, identity, 'handoff_unanswered', ['handoff']);
    this.closeHandoff(handoff, 'unanswered', handoff.answer_by, unanswered);
    return { settled: true };
  }
  // Records one attempt of the existing check. A result for a disabled source is
  // still recorded. Only a complete success moves the last complete success and
  // the checkpoint; no attempt changes tasks or the source configuration.
  // A handoff source takes results only through its handoff, and a source with
  // an outstanding handoff takes no direct result.
  private recordSourceCheck(check: RecordSourceCheck, identity: Identity) {
    const row = this.sourceRow(check.sourceId) ?? this.missingSource(check.sourceId);
    const now = this.sourceNow(), at = new Date(now).toISOString();
    if (check.handoffId !== undefined) return this.recordHandoffResult(row, check, at, identity);
    if (row.check_mode === 'handoff') throw new StoreError('handoff_required');
    if (this.settleUnansweredHandoff(row, now, identity).pending) throw new StoreError('handoff_outstanding');
    const attempt = this.storeSourceAttempt(this.sourceRow(row.id)!, at, check, identity, 'record_source_check', []);
    return { value: { source: this.currentSourceView(row.id), attempt }, version: this.bump() };
  }
  // The answer to one handoff, recorded once. A repeated identical return is
  // acknowledged without a second attempt; any other return for a closed
  // handoff is rejected.
  private recordHandoffResult(row: SourceRow, check: RecordSourceCheck, at: string, identity: Identity) {
    const handoff = this.ctx.storage.sql.exec<HandoffRow>('SELECT * FROM source_handoffs WHERE id = ?', check.handoffId!).toArray()[0];
    if (!handoff || handoff.source_id !== row.id) throw new StoreError('handoff_not_found');
    if (handoff.state !== 'pending') {
      const same = handoff.state === 'recorded' && handoff.result === check.result && handoff.reason === (check.reason ?? null)
        && handoff.note === (check.note ?? null) && handoff.checkpoint === (check.checkpoint ?? null);
      if (!same) throw new StoreError('handoff_closed');
      return { value: { source: this.currentSourceView(row.id), attempt: { at: handoff.closed_at!, result: handoff.result!, reason: handoff.reason, note: handoff.note }, duplicate: true } };
    }
    if (this.settleUnansweredHandoff(row, Date.parse(at), identity).settled) {
      // Return the rejection so the timeout commits; throw only after the transaction.
      return { error: new StoreError('handoff_closed'), version: this.bump() };
    }
    const attempt = this.storeSourceAttempt(row, at, check, identity, 'record_source_check', ['handoff']);
    this.closeHandoff(handoff, 'recorded', at, check);
    return { value: { source: this.currentSourceView(row.id), attempt }, version: this.bump() };
  }
  // Starts the one handoff of a due handoff source. While a handoff is
  // outstanding it is returned again with `created: false`, so the check never
  // sends a second one; a source that is not due gets none.
  private startSourceHandoff(id: string, identity: Identity) {
    const row = this.sourceRow(id) ?? this.missingSource(id);
    if (row.check_mode !== 'handoff') throw new StoreError('handoff_not_configured');
    const now = this.sourceNow(), at = new Date(now).toISOString();
    const { pending, settled } = this.settleUnansweredHandoff(row, now, identity);
    if (pending) return { value: { created: false, handoff: handoffView(pending), source: this.currentSourceView(id) } };
    if (!this.currentSourceView(id).due) return { value: { created: false, handoff: null, source: this.currentSourceView(id) }, ...(settled ? { version: this.bump() } : {}) };
    const handoff = crypto.randomUUID(), answerBy = new Date(now + SOURCE_HANDOFF_ANSWER_MINUTES * 60000).toISOString();
    this.ctx.storage.sql.exec("INSERT INTO source_handoffs (id, source_id, started_at, answer_by, state) VALUES (?, ?, ?, ?, 'pending')", handoff, id, at, answerBy);
    this.sourceAudit('start_source_handoff', id, identity, at, ['handoff'], `handoff:${handoff}`);
    return { value: { created: true, handoff: { id: handoff, startedAt: at, answerBy }, source: this.currentSourceView(id) }, version: this.bump() };
  }
  // Dashboard settings: manual add, enable/disable, check interval and confirmed delete.
  async manageSource(action: SourceAction, id: string | null, raw: unknown, identity: Identity): Promise<string> {
    return this.serialized(async () => {
      if (!identity.capabilities.includes('supervisor:write')) throw new StoreError('insufficient_scope');
      return this.changeSource(action, id, raw, identity);
    });
  }
  // The one registry write path, shared by the dashboard settings routes and the
  // MCP create_source / update_source tools: same validation, same rows, same audit.
  private async changeSource(action: SourceAction, id: string | null, raw: unknown, identity: Identity) {
    const sql = this.ctx.storage.sql;
    const result = this.ctx.storage.transactionSync(() => {
      const now = this.sourceNow(), at = new Date(now).toISOString();
      if (action === 'create') {
        // A new source always stores an explicit interval, shown in the dashboard.
        const { type, name, key = null, hints = null, checkIntervalMinutes = SOURCE_CHECK_INTERVAL_DEFAULT, checkMode = SOURCE_CHECK_MODE_DEFAULT } = createSourceArguments.parse(raw);
        // A repeated create of the same stable identity returns the existing row
        // unchanged (created: false), without audit, version or broadcast.
        const existing = key === null ? undefined : sql.exec<SourceRow>('SELECT * FROM sources WHERE type = ? AND source_key = ?', type, key).toArray()[0];
        if (existing) return { value: { created: false, source: sourceView(existing, now, this.pendingHandoff(existing.id)) } };
        const created = crypto.randomUUID();
        sql.exec('INSERT INTO sources (id, type, name, source_key, rev, enabled, hints, created_at, updated_at, check_interval_minutes, check_mode) VALUES (?, ?, ?, ?, 1, 1, ?, ?, ?, ?, ?)', created, type, name, key, hints, at, at, checkIntervalMinutes, checkMode);
        // The audit names changed fields only; hint text stays out of the audit trail.
        this.sourceAudit('create_source', created, identity, at, ['type', 'name', ...(key === null ? [] : ['key']), 'enabled', ...(hints === null ? [] : ['hints']), 'checkIntervalMinutes', ...(checkMode === SOURCE_CHECK_MODE_DEFAULT ? [] : ['checkMode'])], `${type}:${name}`);
        return { value: { created: true, source: sourceView(this.sourceRow(created)!, now, undefined) }, version: this.bump() };
      }
      const key = sourceId.parse(id);
      if (action === 'update') {
        const update = updateSourceArguments.parse(raw);
        const row = this.sourceRow(key) ?? this.missingSource(key);
        const hints = row.hints ?? null, rev = row.rev ?? 1;
        // An edit based on an older configuration revision or older hints never
        // overwrites a newer one, and the rejected patch changes nothing else it
        // carried (enabled, interval, mode, key).
        if (update.expectedRev !== undefined && update.expectedRev !== rev) throw new StoreError('source_conflict');
        if (update.expectedHints !== undefined && update.expectedHints !== hints) throw new StoreError('source_conflict');
        // A stable key is set once: on a source without one, and only when no
        // other source of the same type already has it.
        const storedKey = row.source_key ?? null, nextKey = update.key ?? storedKey;
        if (nextKey !== storedKey && (storedKey !== null || sql.exec('SELECT 1 FROM sources WHERE type = ? AND source_key = ? AND id <> ?', row.type, nextKey, key).toArray().length)) throw new StoreError('source_key_conflict');
        const enabled = update.enabled ?? row.enabled === 1, nextHints = update.hints === undefined ? hints : update.hints;
        const interval = update.checkIntervalMinutes ?? row.check_interval_minutes, mode = update.checkMode ?? row.check_mode;
        const enabledChanged = enabled !== (row.enabled === 1), hintsChanged = nextHints !== hints, intervalChanged = interval !== row.check_interval_minutes, modeChanged = mode !== row.check_mode, keyChanged = nextKey !== storedKey;
        if (!enabledChanged && !hintsChanged && !intervalChanged && !modeChanged && !keyChanged) return { value: { source: sourceView(row, now, this.pendingHandoff(key)) } };
        // Identity, task links, history, last attempt, last complete success and
        // checkpoint stay on the row; the next due time follows the new interval
        // from the stored last attempt.
        // An outstanding handoff stays open when the check mode changes; its answer is still recorded.
        sql.exec('UPDATE sources SET enabled = ?, hints = ?, check_interval_minutes = ?, check_mode = ?, source_key = ?, rev = ?, updated_at = ? WHERE id = ?', enabled ? 1 : 0, nextHints, interval, mode, nextKey, rev + 1, at, key);
        if (enabledChanged) this.sourceAudit(enabled ? 'enable_source' : 'disable_source', key, identity, at, ['enabled'], `${row.type}:${row.name}`);
        if (hintsChanged) this.sourceAudit('update_source_hints', key, identity, at, ['hints'], `${row.type}:${row.name}`);
        if (intervalChanged) this.sourceAudit('set_source_interval', key, identity, at, ['checkIntervalMinutes'], `${row.check_interval_minutes}->${interval}`);
        if (modeChanged) this.sourceAudit('set_source_check_mode', key, identity, at, ['checkMode'], `${row.check_mode}->${mode}`);
        if (keyChanged) this.sourceAudit('set_source_key', key, identity, at, ['key'], `${row.type}:${row.name}`);
        return { value: { source: sourceView(this.sourceRow(key)!, now, this.pendingHandoff(key)) }, version: this.bump() };
      }
      deleteSourceArguments.parse(raw);
      const row = this.sourceRow(key) ?? this.missingSource(key);
      // Removes the row and its dashboard check history only. Audit rows, tasks
      // and their stored links remain; the tombstone keeps the last known name.
      sql.exec('DELETE FROM source_attempts WHERE source_id = ?', key);
      sql.exec('DELETE FROM source_handoffs WHERE source_id = ?', key);
      sql.exec('DELETE FROM sources WHERE id = ?', key);
      sql.exec('INSERT OR REPLACE INTO deleted_sources (id, type, name, deleted_at) VALUES (?, ?, ?, ?)', key, row.type, row.name, at);
      this.sourceAudit('delete_source', key, identity, at, ['deleted'], `${row.type}:${row.name}`);
      return { value: { deleted: true, id: key }, version: this.bump() };
    });
    if (result.version !== undefined) await this.broadcast(result.version, []);
    return result.value;
  }
  // Read-only lookup of an incoming request against open and completed tasks:
  // no write, audit, version or broadcast. Stored origins are never rewritten.
  private matchRequest(request: MatchRequest) {
    const matches: unknown[] = [], candidates: unknown[] = [];
    for (const row of this.ctx.storage.sql.exec<Row>("SELECT * FROM records WHERE json_type(data, '$.origin') = 'object' ORDER BY id")) {
      const record = decode(row), relation = requestRelation(record.data.origin, request);
      if (!relation) continue;
      const summary = taskSummary(record);
      const task = { ...summary, rev: record.rev, completed: summary.state === 'done', origin: record.data.origin };
      if (relation.kind === 'match') matches.push({ ...task, via: relation.via });
      else candidates.push({ ...task, reason: relation.reason });
    }
    return { matches, candidates };
  }
  // Called inside the upsert transaction: a verified request (origin or repeat)
  // newly recorded on a task must not already be tracked by another task, so two
  // scanners that both found no match cannot both record it. Identities the task
  // already had stay valid, so existing records keep working unchanged.
  private claimRequests(id: string, before: unknown, after: unknown) {
    const kept = new Set(requestKeys(before)), added = requestKeys(after).filter(key => !kept.has(key));
    if (!added.length) return;
    for (const row of this.ctx.storage.sql.exec<{ id: string; origin: string }>("SELECT id, json_extract(data, '$.origin') AS origin FROM records WHERE id <> ? AND json_type(data, '$.origin') = 'object' ORDER BY id", id)) {
      const held = new Set(requestKeys(JSON.parse(row.origin)));
      if (added.some(key => held.has(key))) throw new StoreError('request_already_tracked', undefined, row.id);
    }
  }
  // Only the authenticated Worker can invoke RPC or forward a WS upgrade.
  async execute(tool: Tool, raw: unknown, identity: Identity) {
    if (!Object.hasOwn(schemas, tool)) throw new StoreError('unknown_tool');
    const capability = isWrite(tool) ? 'supervisor:write' : 'supervisor:read';
    if (!identity.capabilities.includes(capability)) throw new StoreError('insufficient_scope');
    const relationshipWrite = tool === 'add_task_relationship' || tool === 'remove_task_relationship';
    // Relationship validation and mutation share the same synchronous transaction.
    const args = relationshipWrite ? raw : schemas[tool].parse(raw);
    const sql = this.ctx.storage.sql;
    if (tool === 'list_task_relationships') {
      const { taskId } = args as { taskId: string };
      if (!this.row(taskId)) throw new StoreError('record_not_found');
      return this.relationships(taskId);
    }
    if (tool === 'add_task_relationship' || tool === 'remove_task_relationship') {
      const result = this.ctx.storage.transactionSync(() => {
        const { type, fromTaskId, toTaskId } = schemas[tool].parse(raw);
        const from = this.row(fromTaskId), to = this.row(toTaskId);
        if (!from || !to) throw new StoreError('record_not_found');
        if (fromTaskId === toTaskId) throw new StoreError('self_relationship');
        // SQLite BINARY compares UTF-8 bytes, including supplementary characters.
        const { from_id, to_id } = type === 'relates_to'
          ? sql.exec<{ from_id: string; to_id: string }>('SELECT min(?, ? COLLATE BINARY) AS from_id, max(?, ? COLLATE BINARY) AS to_id', fromTaskId, toTaskId, fromTaskId, toTaskId).one()
          : { from_id: fromTaskId, to_id: toTaskId };
        const at = new Date().toISOString();
        const changes = tool === 'add_task_relationship'
          ? sql.exec('INSERT OR IGNORE INTO task_relationships (kind, from_id, to_id, created_by, created_at) VALUES (?, ?, ?, ?, ?)', type, from_id, to_id, identity.email, at).rowsWritten
          : sql.exec('DELETE FROM task_relationships WHERE kind = ? AND from_id = ? AND to_id = ?', type, from_id, to_id).rowsWritten;
        const value = tool === 'add_task_relationship'
          ? { created: changes > 0, relationship: { type, fromTaskId: from_id, toTaskId: to_id } }
          : { removed: changes > 0 };
        if (!changes) return { value };
        for (const [task, other] of [[from, to], [to, from]]) {
          sql.exec('INSERT INTO audit (at, actor, clientId, source, tool, recordId, fromRev, toRev, changedFields, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', at, identity.email, identity.clientId, null, tool, task.id, task.rev, task.rev, '["relationships"]', `${type}:${other.id}`);
        }
        return { value, version: this.bump(), ids: [from_id, to_id] };
      });
      if (result.version !== undefined) await this.broadcast(result.version, result.ids!);
      return result.value;
    }
    if (tool === 'list_records') {
      const { prefix = '', category, sourceId: linkedTo, withoutSource = false, open = false, waitingOnYou: requested = false, updatedSince, limit = 100 } = args as { prefix?: string; category?: string; sourceId?: string; withoutSource?: boolean; open?: boolean; waitingOnYou?: boolean; updatedSince?: string; limit?: number };
      if (linkedTo !== undefined && withoutSource) throw new StoreError('invalid_arguments');
      // Validated here, not in the published schema, so a bad instant is `invalid_arguments`.
      const since = updatedSince === undefined ? undefined : z.string().datetime({ offset: true }).safeParse(updatedSince).success ? Date.parse(updatedSince) : NaN;
      if (Number.isNaN(since)) throw new StoreError('invalid_arguments');
      // The stored link only: a disabled or deleted source keeps its tasks, and
      // a task without a string `sourceId` (legacy, never linked or cleared) has
      // no link. Open and completed tasks alike; nothing is resolved or rewritten.
      const link = linkedTo !== undefined ? " AND json_type(data, '$.sourceId') = 'text' AND json_extract(data, '$.sourceId') = ?"
        : withoutSource ? " AND json_type(data, '$.sourceId') IS NOT 'text'" : '';
      const bindings = linkedTo !== undefined ? [prefix, linkedTo] : [prefix];
      // instr treats %/_ literally and handles Unicode prefixes without JS length.
      // Read-time filters on stored data, applied before `limit`: `open` is the
      // supervision rule and `waitingOnYou` the dashboard's viewer rule for the
      // verified caller; neither reads free text nor writes anything.
      if (category !== undefined || open || requested || since !== undefined) {
        const matches: RecordValue[] = [];
        for (const row of sql.exec<Row>(`SELECT * FROM records WHERE instr(id, ?) = 1${link} ORDER BY id`, ...bindings)) {
          const record = decode(row);
          if (category !== undefined && !matchesCategory(record.data, category)) continue;
          if (open && !isOpen(record.data)) continue;
          if (requested && !waitingOnYou(record.data, identity)) continue;
          if (since !== undefined && !(Date.parse(record.updatedAt) >= since)) continue;
          matches.push(record);
          if (matches.length === limit) break;
        }
        return matches;
      }
      return sql.exec<Row>(`SELECT * FROM records WHERE instr(id, ?) = 1${link} ORDER BY id LIMIT ?`, ...bindings, limit).toArray().map(decode);
    }
    if (tool === 'list_supervision_items') {
      const { limit = SUPERVISION_PAGE_DEFAULT, cursor } = args as { limit?: number; cursor?: string };
      const position = cursor === undefined ? { after: '', asOf: Date.now() } : decodeSupervisionCursor(cursor);
      if (!position) throw new StoreError('invalid_arguments');
      // Read-only keyset scan in binary ID order: no write, audit, version or broadcast.
      const rows = sql.exec<Row>('SELECT * FROM records WHERE id > ? ORDER BY id LIMIT ?', position.after, SUPERVISION_SCAN_MAX + 1).toArray();
      const timezone = displayTimezone(this.env.DISPLAY_TIMEZONE), items: SupervisionItem[] = [];
      let scanned = 0;
      while (scanned < Math.min(rows.length, SUPERVISION_SCAN_MAX) && items.length < limit) {
        const item = supervisionItem(decode(rows[scanned++]), position.asOf, timezone, identity);
        if (item) items.push(item);
      }
      const nextCursor = scanned < rows.length ? encodeSupervisionCursor(rows[scanned - 1].id, position.asOf) : null;
      return { asOf: new Date(position.asOf).toISOString(), items, nextCursor };
    }
    if (tool === 'list_sources') {
      const { includeDisabled = false, includeNotDue = false } = args as { includeDisabled?: boolean; includeNotDue?: boolean };
      return { sources: this.listSources(includeDisabled, includeNotDue) };
    }
    // Registry maintenance over MCP runs the dashboard settings path; there is no
    // MCP delete.
    if (tool === 'create_source') return this.changeSource('create', null, args, identity);
    if (tool === 'update_source') {
      const { sourceId: id, ...update } = args as { sourceId: string };
      return this.changeSource('update', id, update, identity);
    }
    if (tool === 'record_source_check' || tool === 'start_source_handoff') {
      const check = args as RecordSourceCheck;
      if (tool === 'record_source_check' && sourceCheckProblem(check)) throw new StoreError('invalid_arguments');
      const result: { value?: unknown; error?: StoreError; version?: number } = this.ctx.storage.transactionSync(() => tool === 'record_source_check' ? this.recordSourceCheck(check, identity) : this.startSourceHandoff(check.sourceId, identity));
      if (result.version !== undefined) await this.broadcast(result.version, []);
      if (result.error) throw result.error;
      return result.value;
    }
    if (tool === 'match_request') {
      const request = args as MatchRequest;
      if (matchRequestProblem(request)) throw new StoreError('invalid_arguments');
      return this.matchRequest(request);
    }
    if (tool === 'get_record') {
      const row = this.row((args as { id: string }).id);
      if (!row) throw new StoreError('record_not_found');
      return decode(row);
    }
    if (tool === 'get_audit') {
      const { recordId, limit = 100 } = args as { recordId?: string; limit?: number };
      return sql.exec<Audit>('SELECT * FROM audit WHERE (? IS NULL OR recordId = ?) ORDER BY seq DESC LIMIT ?', recordId ?? null, recordId ?? null, limit).toArray().map(row => ({ ...row, changedFields: JSON.parse(row.changedFields) }));
    }
    const { id, expectedRev } = args as { id: string; expectedRev: number };
    if (tool === 'upsert_record') {
      const patch = (args as { patch: object }).patch;
      if (this.env.ATTACHMENTS_ENABLED === 'true' && Object.hasOwn(patch, 'attachmentCount')) throw new StoreError('invalid_arguments');
      if (Object.hasOwn(patch, 'checkedAt') || Object.hasOwn(patch, 'lastCheck')) throw new StoreError('checkedAt_requires_check_tool');
      // Enforced here rather than in recordPatch so the advertised tool schema stays unchanged.
      validateNextAction((patch as { nextAction?: unknown }).nextAction);
      // Same rule for the task origin; null clears it, omission keeps it.
      if (Object.hasOwn(patch, 'origin')) validateOrigin((patch as { origin?: unknown }).origin);
      // Tags are stored trimmed, once per case variant; [] or null clears them.
      if (Object.hasOwn(patch, 'tags')) {
        const tags = normalizeTags((patch as { tags?: unknown }).tags);
        if (tags === undefined) throw new StoreError('invalid_arguments');
        (patch as { tags?: unknown }).tags = tags;
      }
      // A task links to the source registry by ID; null clears the link.
      const link = (patch as { sourceId?: unknown }).sourceId;
      if (link !== undefined && link !== null && !sourceId.safeParse(link).success) throw new StoreError('invalid_arguments');
    }
    // Synchronous SQLite transaction: revision test, record and audit commit together.
    const result = this.ctx.storage.transactionSync(() => {
      const old = this.row(id);
      if (tool === 'delete_record' && !old) throw new StoreError('record_not_found');
      const currentRev = old?.rev ?? 0;
      if (expectedRev !== currentRev) throw new StoreError('rev_conflict', currentRev);
      if (tool === 'check_record' && !old) throw new StoreError('record_not_found');
      const at = new Date().toISOString();
      if (tool === 'delete_record') {
        if (sql.exec('SELECT 1 FROM task_relationships WHERE from_id = ? OR to_id = ? LIMIT 1', id, id).toArray().length) throw new StoreError('record_has_relationships');
        if (sql.exec('SELECT 1 FROM task_files WHERE task_id = ? LIMIT 1', id).toArray().length) throw new StoreError('record_has_attachments');
        // Use the same clock/expiry boundary as publishUpload. Even uncertain
        // reservations cannot publish after grace; the alarm owns R2 cleanup.
        if (sql.exec("SELECT 1 FROM pending_uploads WHERE state IN ('prepared','pending','uncertain') AND expires_at > ? AND json_extract(arguments,'$.taskId') = ? LIMIT 1", this.attachmentNow(), id).toArray().length) throw new StoreError('record_has_pending_uploads');
        sql.exec('DELETE FROM records WHERE id = ?', id);
        sql.exec('INSERT INTO audit (at, actor, clientId, source, tool, recordId, fromRev, toRev, changedFields, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', at, identity.email, identity.clientId, null, tool, id, currentRev, 0, '["deleted"]', null);
        return { value: { deleted: true, id, fromRev: currentRev }, version: this.bump() };
      }
      const data = old ? JSON.parse(old.data) : {};
      // New links must name an existing source; an unchanged link to a deleted
      // source stays valid so the task keeps rendering it as deleted.
      const link = tool === 'upsert_record' ? (args as { patch: { sourceId?: unknown } }).patch.sourceId : undefined;
      if (typeof link === 'string' && link !== data.sourceId && !this.sourceRow(link)) this.missingSource(link);
      const check = args as import('zod').z.infer<typeof schemas.check_record>;
      const patch = tool === 'upsert_record' ? (args as { patch: Record<string, unknown> }).patch : {
        lastCheck: {
          result: check.result, source: check.source,
          ...(check.sourceRef !== undefined ? { sourceRef: check.sourceRef } : {}),
          ...(check.claimedAt !== undefined ? { claimedAt: check.claimedAt } : {}),
          evidence: check.evidence ?? [], recordedAt: at, actor: identity.email, clientId: identity.clientId,
        },
      };
      const merged = { ...data, ...patch };
      if (tool === 'upsert_record' && Object.hasOwn(patch, 'origin')) this.claimRequests(id, data.origin, merged.origin);
      const checkedAt = tool === 'check_record' ? at : old?.checkedAt ?? null;
      const changedFields = Object.keys(patch).filter(key => JSON.stringify(data[key]) !== JSON.stringify(merged[key])).map(key => `data.${key}`).sort();
      if (tool === 'check_record') changedFields.push('checkedAt');
      changedFields.push('rev', 'updatedAt');
      sql.exec('INSERT INTO records (id, data, rev, checkedAt, updatedAt) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET data=excluded.data, rev=excluded.rev, checkedAt=excluded.checkedAt, updatedAt=excluded.updatedAt', id, JSON.stringify(merged), currentRev + 1, checkedAt, at);
      sql.exec('INSERT INTO audit (at, actor, clientId, source, tool, recordId, fromRev, toRev, changedFields, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', at, identity.email, identity.clientId, tool === 'check_record' ? check.source : null, tool, id, currentRev, currentRev + 1, JSON.stringify(changedFields), tool === 'check_record' ? check.result : null);
      return { value: { id, data: merged, rev: currentRev + 1, checkedAt, updatedAt: at }, version: this.bump() };
    });
    await this.broadcast(result.version, [id]);
    return result.value;
  }
  async dashboard() {
    // This snapshot is one synchronous read, not the paginated MCP list default.
    const version = this.state().version;
    const records = this.ctx.storage.sql.exec<Row>('SELECT * FROM records ORDER BY id').toArray()
      .map(row => ({ ...decode(row), attachmentCount: 0, relationships: [] as RelationshipView[] }));
    const byId = new Map(records.map(record => [record.id, record]));
    for (const row of this.ctx.storage.sql.exec<{ task_id: string; count: number }>("SELECT l.task_id,count(*) AS count FROM task_files l JOIN files f ON f.id=l.file_id WHERE f.state='ready' GROUP BY l.task_id")) {
      const record = byId.get(row.task_id); if (record) record.attachmentCount = row.count;
    }
    // One ordered edge read; appending both perspectives preserves per-task order.
    for (const edge of this.ctx.storage.sql.exec<Edge>('SELECT kind, from_id, to_id FROM task_relationships ORDER BY kind, from_id, to_id')) {
      const from = byId.get(edge.from_id), to = byId.get(edge.to_id);
      if (from && to) {
        from.relationships.push(relationshipView(edge, from.id, to));
        to.relationships.push(relationshipView(edge, to.id, from));
      }
    }
    const now = this.sourceNow(), handoffs = this.pendingHandoffs();
    const sources = this.ctx.storage.sql.exec<SourceRow>('SELECT * FROM sources ORDER BY type, name, id').toArray()
      .map(row => ({ ...sourceView(row, now, handoffs.get(row.id)), attempts: [] as SourceAttempt[] }));
    const sourcesById = new Map(sources.map(source => [source.id, source]));
    for (const row of this.ctx.storage.sql.exec<AttemptRow>('SELECT source_id, at, result, reason, note FROM source_attempts ORDER BY seq DESC')) {
      const source = sourcesById.get(row.source_id);
      if (source && source.attempts.length < SOURCE_ATTEMPTS_SHOWN) source.attempts.push(attemptView(row));
    }
    // Every name-only tombstone: tasks label their link with it, and Settings
    // keeps a deleted source's task view even when no task links to it anymore.
    const deletedSources = this.ctx.storage.sql.exec<{ id: string; type: string; name: string }>('SELECT id, type, name FROM deleted_sources ORDER BY id').toArray();
    return { version, records, sources, deletedSources };
  }
}
