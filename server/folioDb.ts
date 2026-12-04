import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FOLIO_DATA_DIR = path.resolve(__dirname, '..', '.folio-data');
const DB_PATH = path.join(FOLIO_DATA_DIR, 'folio_memory.db');
const WORKSPACES_ROOT = path.join(FOLIO_DATA_DIR, 'workspaces');

const MAX_SQLITE_INLINE_TEXT_BYTES = 512 * 1024;
const MAX_SQLITE_BLOB_BYTES = 8 * 1024 * 1024;
const MAX_FTS_INDEX_TEXT_CHARS = 8 * 1024 * 1024;
const FILE_CHUNK_SIZE = 4000;

let dbInstance: DatabaseSync | null = null;

function getDb(): DatabaseSync {
  if (dbInstance) return dbInstance;
  fs.mkdirSync(FOLIO_DATA_DIR, { recursive: true });
  const db = new DatabaseSync(DB_PATH);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA temp_store = MEMORY;

    CREATE TABLE IF NOT EXISTS stored_files (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL DEFAULT 'global',
      workspace_id TEXT NOT NULL DEFAULT 'folio-sandbox-1',
      workspace_path TEXT,
      name TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      is_text INTEGER NOT NULL DEFAULT 0,
      sha256 TEXT NOT NULL,
      summary TEXT,
      inline_text TEXT,
      blob_data BLOB,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_stored_files_thread ON stored_files(thread_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_stored_files_sha ON stored_files(sha256);

    CREATE TABLE IF NOT EXISTS stored_file_chunks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_id TEXT NOT NULL,
      chunk_index INTEGER NOT NULL,
      content TEXT NOT NULL,
      UNIQUE(file_id, chunk_index)
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS stored_file_chunks_fts USING fts5(
      file_id UNINDEXED,
      chunk_index UNINDEXED,
      content
    );

    CREATE TABLE IF NOT EXISTS archived_turns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT NOT NULL,
      turn_index INTEGER NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      token_estimate INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      UNIQUE(thread_id, turn_index)
    );

    CREATE INDEX IF NOT EXISTS idx_archived_turns_thread ON archived_turns(thread_id, turn_index);

    CREATE VIRTUAL TABLE IF NOT EXISTS archived_turns_fts USING fts5(
      thread_id UNINDEXED,
      turn_index UNINDEXED,
      role UNINDEXED,
      content
    );

    CREATE TABLE IF NOT EXISTS stored_file_frames (
      file_id TEXT NOT NULL,
      frame_index INTEGER NOT NULL,
      timestamp_sec REAL NOT NULL,
      timestamp_label TEXT NOT NULL,
      width INTEGER NOT NULL DEFAULT 0,
      height INTEGER NOT NULL DEFAULT 0,
      mime_type TEXT NOT NULL DEFAULT 'image/jpeg',
      frame_data BLOB NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (file_id, frame_index)
    );

    CREATE TABLE IF NOT EXISTS chat_threads (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      model_id TEXT NOT NULL,
      retention TEXT NOT NULL DEFAULT 'permanent',
      group_name TEXT,
      updated_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      payload_json TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_chat_threads_updated ON chat_threads(updated_at DESC);

    CREATE TABLE IF NOT EXISTS chat_jobs (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      status TEXT NOT NULL,
      model_id TEXT,
      fallback_from TEXT,
      thoughts TEXT NOT NULL DEFAULT '',
      text TEXT NOT NULL DEFAULT '',
      tool_calls_json TEXT,
      audit_json TEXT,
      error TEXT,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_chat_jobs_thread ON chat_jobs(thread_id, updated_at DESC);
  `);
  dbInstance = db;
  return db;
}

export interface StoredFileMetadata {
  id: string;
  threadId: string;
  workspaceId: string;
  workspacePath?: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  isText: boolean;
  sha256: string;
  summary: string;
  createdAt: number;
  storage: 'folio-db';
}

function sanitizeSafeId(raw?: string, fallbackPrefix = 'file'): string {
  const cleaned = (raw || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 120);
  if (cleaned.length >= 1) return cleaned;
  return `${fallbackPrefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

function buildFtsQuery(rawQuery: string): string {
  const tokens = (rawQuery || '')
    .toLowerCase()
    .match(/[a-z0-9_]{2,}/g);
  if (!tokens || tokens.length === 0) return '';
  const unique = Array.from(new Set(tokens)).slice(0, 8);
  return unique.map((t) => `"${t}"`).join(' OR ');
}

function resolveDiskFile(workspaceId: string, workspacePath?: string): string | null {
  if (!workspacePath) return null;
  const safeWs = workspaceId.replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeWs) return null;
  const wsDir = path.resolve(WORKSPACES_ROOT, safeWs);
  const resolved = path.resolve(wsDir, workspacePath.replace(/^\/+/, ''));
  if (!resolved.startsWith(wsDir + path.sep) && resolved !== wsDir) return null;
  if (!fs.existsSync(resolved)) return null;
  return resolved;
}

export function storeFileInDb(input: {
  id?: string;
  threadId?: string;
  workspaceId?: string;
  workspacePath?: string;
  name: string;
  mimeType: string;
  sizeBytes?: number;
  isText: boolean;
  textContent?: string;
  base64Data?: string;
  buffer?: Buffer;
}): StoredFileMetadata {
  const db = getDb();
  const threadId = sanitizeSafeId(input.threadId, 'global');
  const workspaceId = sanitizeSafeId(input.workspaceId || 'folio-sandbox-1', 'ws');
  const safeName = (input.name || 'file.bin').slice(0, 256);
  const safeMime = (input.mimeType || 'application/octet-stream').slice(0, 128);

  let rawBuffer: Buffer | undefined = input.buffer;
  if (!rawBuffer && typeof input.base64Data === 'string' && input.base64Data.length > 0) {
    rawBuffer = Buffer.from(input.base64Data, 'base64');
  }
  const textContent = typeof input.textContent === 'string' ? input.textContent : undefined;

  let diskPath: string | null = null;
  if (!rawBuffer && !textContent && input.workspacePath) {
    diskPath = resolveDiskFile(workspaceId, input.workspacePath);
  }

  const hasher = crypto.createHash('sha256');
  let computedSize = input.sizeBytes ?? 0;

  if (rawBuffer) {
    hasher.update(rawBuffer);
    if (!computedSize) computedSize = rawBuffer.length;
  } else if (textContent !== undefined) {
    const utf8 = Buffer.from(textContent, 'utf8');
    hasher.update(utf8);
    if (!computedSize) computedSize = utf8.length;
  } else if (diskPath) {
    const st = fs.statSync(diskPath);
    computedSize = st.size;
    if (st.size <= 32 * 1024 * 1024) {
      hasher.update(fs.readFileSync(diskPath));
    } else {
      hasher.update(`${safeName}:${st.size}:${st.mtimeMs}`);
    }
  } else {
    hasher.update(`${safeName}:${computedSize}:${Date.now()}`);
  }

  const sha256 = hasher.digest('hex');

  const existing = db
    .prepare(
      `SELECT id, thread_id, workspace_id, workspace_path, name, mime_type, size_bytes, is_text, sha256, summary, created_at
       FROM stored_files WHERE sha256 = ? AND thread_id = ? LIMIT 1`
    )
    .get(sha256, threadId) as Record<string, unknown> | undefined;

  if (existing) {
    return {
      id: String(existing.id),
      threadId: String(existing.thread_id),
      workspaceId: String(existing.workspace_id),
      workspacePath: existing.workspace_path ? String(existing.workspace_path) : undefined,
      name: String(existing.name),
      mimeType: String(existing.mime_type),
      sizeBytes: Number(existing.size_bytes),
      isText: Boolean(existing.is_text),
      sha256: String(existing.sha256),
      summary: String(existing.summary || ''),
      createdAt: Number(existing.created_at),
      storage: 'folio-db',
    };
  }

  const fileId = sanitizeSafeId(input.id, 'file');
  const now = Date.now();

  let indexableText = textContent;
  if (indexableText === undefined && input.isText && rawBuffer && rawBuffer.length <= MAX_FTS_INDEX_TEXT_CHARS) {
    indexableText = rawBuffer.toString('utf8');
  } else if (indexableText === undefined && input.isText && diskPath) {
    const st = fs.statSync(diskPath);
    if (st.size <= MAX_FTS_INDEX_TEXT_CHARS) {
      indexableText = fs.readFileSync(diskPath, 'utf8');
    }
  }

  const summary = indexableText
    ? indexableText.slice(0, 600).replace(/\s+/g, ' ').trim()
    : `${safeName} (${safeMime}, ${computedSize} bytes)`;

  const inlineText =
    indexableText && Buffer.byteLength(indexableText, 'utf8') <= MAX_SQLITE_INLINE_TEXT_BYTES
      ? indexableText
      : null;

  const blobData =
    !input.isText && rawBuffer && rawBuffer.length <= MAX_SQLITE_BLOB_BYTES
      ? new Uint8Array(rawBuffer)
      : null;

  db.prepare(
    `INSERT OR REPLACE INTO stored_files
      (id, thread_id, workspace_id, workspace_path, name, mime_type, size_bytes, is_text, sha256, summary, inline_text, blob_data, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    fileId,
    threadId,
    workspaceId,
    input.workspacePath || null,
    safeName,
    safeMime,
    computedSize,
    input.isText ? 1 : 0,
    sha256,
    summary,
    inlineText,
    blobData,
    now
  );

  if (indexableText && indexableText.length > 0) {
    const capped = indexableText.slice(0, MAX_FTS_INDEX_TEXT_CHARS);
    db.prepare(`DELETE FROM stored_file_chunks WHERE file_id = ?`).run(fileId);
    db.prepare(`DELETE FROM stored_file_chunks_fts WHERE file_id = ?`).run(fileId);
    const insChunk = db.prepare(
      `INSERT INTO stored_file_chunks (file_id, chunk_index, content) VALUES (?, ?, ?)`
    );
    const insFts = db.prepare(
      `INSERT INTO stored_file_chunks_fts (file_id, chunk_index, content) VALUES (?, ?, ?)`
    );
    let idx = 0;
    for (let offset = 0; offset < capped.length; offset += FILE_CHUNK_SIZE) {
      const piece = capped.slice(offset, offset + FILE_CHUNK_SIZE);
      insChunk.run(fileId, idx, piece);
      insFts.run(fileId, idx, piece);
      idx += 1;
    }
  }

  return {
    id: fileId,
    threadId,
    workspaceId,
    workspacePath: input.workspacePath,
    name: safeName,
    mimeType: safeMime,
    sizeBytes: computedSize,
    isText: input.isText,
    sha256,
    summary,
    createdAt: now,
    storage: 'folio-db',
  };
}

export function getStoredFileMeta(fileId: string): StoredFileMetadata | null {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT id, thread_id, workspace_id, workspace_path, name, mime_type, size_bytes, is_text, sha256, summary, created_at
       FROM stored_files WHERE id = ? LIMIT 1`
    )
    .get(fileId) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    id: String(row.id),
    threadId: String(row.thread_id),
    workspaceId: String(row.workspace_id),
    workspacePath: row.workspace_path ? String(row.workspace_path) : undefined,
    name: String(row.name),
    mimeType: String(row.mime_type),
    sizeBytes: Number(row.size_bytes),
    isText: Boolean(row.is_text),
    sha256: String(row.sha256),
    summary: String(row.summary || ''),
    createdAt: Number(row.created_at),
    storage: 'folio-db',
  };
}

export function getStoredFileBinary(fileId: string): { meta: StoredFileMetadata; data: Buffer } | null {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT id, thread_id, workspace_id, workspace_path, name, mime_type, size_bytes, is_text, sha256, summary, inline_text, blob_data, created_at
       FROM stored_files WHERE id = ? LIMIT 1`
    )
    .get(fileId) as Record<string, unknown> | undefined;
  if (!row) return null;

  const meta: StoredFileMetadata = {
    id: String(row.id),
    threadId: String(row.thread_id),
    workspaceId: String(row.workspace_id),
    workspacePath: row.workspace_path ? String(row.workspace_path) : undefined,
    name: String(row.name),
    mimeType: String(row.mime_type),
    sizeBytes: Number(row.size_bytes),
    isText: Boolean(row.is_text),
    sha256: String(row.sha256),
    summary: String(row.summary || ''),
    createdAt: Number(row.created_at),
    storage: 'folio-db',
  };

  if (row.blob_data instanceof Uint8Array) {
    return { meta, data: Buffer.from(row.blob_data) };
  }
  if (typeof row.inline_text === 'string') {
    return { meta, data: Buffer.from(row.inline_text, 'utf8') };
  }
  const chunkRows = db
    .prepare(`SELECT content FROM stored_file_chunks WHERE file_id = ? ORDER BY chunk_index ASC`)
    .all(fileId) as Array<{ content: string }>;
  if (chunkRows.length > 0) {
    return { meta, data: Buffer.from(chunkRows.map((c) => c.content).join(''), 'utf8') };
  }
  const diskPath = resolveDiskFile(meta.workspaceId, meta.workspacePath);
  if (diskPath) {
    return { meta, data: fs.readFileSync(diskPath) };
  }
  return null;
}

export function readStoredFileSlice(
  fileId: string,
  opts: { startOffset?: number; maxChars?: number; query?: string } = {}
): {
  meta: StoredFileMetadata;
  content?: string;
  matches?: Array<{ chunkIndex: number; snippet: string }>;
  totalBytes: number;
  startOffset: number;
  nextOffset: number;
  hasMore: boolean;
} | null {
  const db = getDb();
  const meta = getStoredFileMeta(fileId);
  if (!meta) return null;

  if (opts.query && opts.query.trim()) {
    const fts = buildFtsQuery(opts.query);
    if (fts) {
      const hits = db
        .prepare(
          `SELECT chunk_index, content FROM stored_file_chunks_fts
           WHERE file_id = ? AND stored_file_chunks_fts MATCH ?
           LIMIT 6`
        )
        .all(fileId, fts) as Array<{ chunk_index: number; content: string }>;
      return {
        meta,
        matches: hits.map((h) => ({
          chunkIndex: Number(h.chunk_index),
          snippet: String(h.content).slice(0, 1800),
        })),
        totalBytes: meta.sizeBytes,
        startOffset: 0,
        nextOffset: 0,
        hasMore: false,
      };
    }
  }

  const maxChars = Math.min(48_000, Math.max(512, opts.maxChars ?? 24_000));
  const startOffset = Math.max(0, opts.startOffset ?? 0);

  const row = db
    .prepare(`SELECT inline_text FROM stored_files WHERE id = ? LIMIT 1`)
    .get(fileId) as { inline_text?: string | null } | undefined;

  if (typeof row?.inline_text === 'string') {
    const slice = row.inline_text.slice(startOffset, startOffset + maxChars);
    const nextOffset = startOffset + slice.length;
    return {
      meta,
      content: slice,
      totalBytes: row.inline_text.length,
      startOffset,
      nextOffset,
      hasMore: nextOffset < row.inline_text.length,
    };
  }

  const diskPath = resolveDiskFile(meta.workspaceId, meta.workspacePath);
  if (diskPath) {
    const st = fs.statSync(diskPath);
    const safeStart = Math.min(startOffset, st.size);
    const toRead = Math.min(maxChars, Math.max(0, st.size - safeStart));
    let content = '';
    if (toRead > 0) {
      const fd = fs.openSync(diskPath, 'r');
      try {
        const buf = Buffer.alloc(toRead);
        const bytesRead = fs.readSync(fd, buf, 0, toRead, safeStart);
        content = buf.subarray(0, bytesRead).toString('utf8');
      } finally {
        fs.closeSync(fd);
      }
    }
    const nextOffset = safeStart + content.length;
    return {
      meta,
      content,
      totalBytes: st.size,
      startOffset: safeStart,
      nextOffset,
      hasMore: nextOffset < st.size,
    };
  }

  const chunks = db
    .prepare(`SELECT content FROM stored_file_chunks WHERE file_id = ? ORDER BY chunk_index ASC`)
    .all(fileId) as Array<{ content: string }>;
  const full = chunks.map((c) => c.content).join('');
  const slice = full.slice(startOffset, startOffset + maxChars);
  const nextOffset = startOffset + slice.length;
  return {
    meta,
    content: slice,
    totalBytes: full.length,
    startOffset,
    nextOffset,
    hasMore: nextOffset < full.length,
  };
}

export function listStoredFiles(threadId?: string, limit = 60): StoredFileMetadata[] {
  const db = getDb();
  const safeLimit = Math.min(200, Math.max(1, limit));
  const rows = threadId
    ? (db
        .prepare(
          `SELECT id, thread_id, workspace_id, workspace_path, name, mime_type, size_bytes, is_text, sha256, summary, created_at
           FROM stored_files WHERE thread_id = ? ORDER BY created_at DESC LIMIT ?`
        )
        .all(sanitizeSafeId(threadId, 'global'), safeLimit) as Array<Record<string, unknown>>)
    : (db
        .prepare(
          `SELECT id, thread_id, workspace_id, workspace_path, name, mime_type, size_bytes, is_text, sha256, summary, created_at
           FROM stored_files ORDER BY created_at DESC LIMIT ?`
        )
        .all(safeLimit) as Array<Record<string, unknown>>);

  return rows.map((row) => ({
    id: String(row.id),
    threadId: String(row.thread_id),
    workspaceId: String(row.workspace_id),
    workspacePath: row.workspace_path ? String(row.workspace_path) : undefined,
    name: String(row.name),
    mimeType: String(row.mime_type),
    sizeBytes: Number(row.size_bytes),
    isText: Boolean(row.is_text),
    sha256: String(row.sha256),
    summary: String(row.summary || ''),
    createdAt: Number(row.created_at),
    storage: 'folio-db',
  }));
}

export function archiveThreadTurns(
  threadId: string,
  turns: Array<{ turnIndex: number; role: 'user' | 'model'; content: string; tokenEstimate?: number }>
): { archivedCount: number } {
  const cleanThread = sanitizeSafeId(threadId, 'thread');
  if (!turns || turns.length === 0) return { archivedCount: 0 };
  const db = getDb();
  const now = Date.now();
  let archivedCount = 0;

  const upsertTurn = db.prepare(
    `INSERT INTO archived_turns (thread_id, turn_index, role, content, token_estimate, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(thread_id, turn_index) DO UPDATE SET
       role = excluded.role,
       content = excluded.content,
       token_estimate = excluded.token_estimate`
  );
  const delFts = db.prepare(`DELETE FROM archived_turns_fts WHERE thread_id = ? AND turn_index = ?`);
  const insFts = db.prepare(
    `INSERT INTO archived_turns_fts (thread_id, turn_index, role, content) VALUES (?, ?, ?, ?)`
  );

  for (const t of turns) {
    const content = (t.content || '').trim();
    if (!content) continue;
    const tokEst = t.tokenEstimate ?? Math.ceil(content.length / 3.6);
    upsertTurn.run(cleanThread, t.turnIndex, t.role, content, tokEst, now);
    delFts.run(cleanThread, t.turnIndex);
    insFts.run(cleanThread, t.turnIndex, t.role, content);
    archivedCount += 1;
  }

  return { archivedCount };
}

export interface ArchivedTurnHit {
  turnIndex: number;
  role: string;
  content: string;
  tokenEstimate: number;
}

export function searchArchivedMemory(
  threadId: string,
  queryText: string,
  limit = 5
): ArchivedTurnHit[] {
  const cleanThread = sanitizeSafeId(threadId, 'thread');
  const db = getDb();
  const safeLimit = Math.min(10, Math.max(1, limit));
  const ftsQuery = buildFtsQuery(queryText);

  if (ftsQuery) {
    try {
      const rows = db
        .prepare(
          `SELECT a.turn_index, a.role, a.content, a.token_estimate
           FROM archived_turns_fts f
           JOIN archived_turns a ON a.thread_id = f.thread_id AND a.turn_index = f.turn_index
           WHERE f.thread_id = ? AND archived_turns_fts MATCH ?
           ORDER BY bm25(archived_turns_fts)
           LIMIT ?`
        )
        .all(cleanThread, ftsQuery, safeLimit) as Array<Record<string, unknown>>;
      if (rows.length > 0) {
        return rows.map((r) => ({
          turnIndex: Number(r.turn_index),
          role: String(r.role),
          content: String(r.content),
          tokenEstimate: Number(r.token_estimate),
        }));
      }
    } catch {
      // Fallback to recent turns below
    }
  }

  const fallbackRows = db
    .prepare(
      `SELECT turn_index, role, content, token_estimate
       FROM archived_turns
       WHERE thread_id = ?
       ORDER BY turn_index DESC
       LIMIT ?`
    )
    .all(cleanThread, safeLimit) as Array<Record<string, unknown>>;

  return fallbackRows
    .map((r) => ({
      turnIndex: Number(r.turn_index),
      role: String(r.role),
      content: String(r.content),
      tokenEstimate: Number(r.token_estimate),
    }))
    .reverse();
}

export function readArchivedTurnRange(
  threadId: string,
  startTurn = 0,
  endTurn = 20
): ArchivedTurnHit[] {
  const cleanThread = sanitizeSafeId(threadId, 'thread');
  const db = getDb();
  const safeStart = Math.max(0, Math.floor(startTurn));
  const safeEnd = Math.min(safeStart + 25, Math.max(safeStart, Math.floor(endTurn)));
  const rows = db
    .prepare(
      `SELECT turn_index, role, content, token_estimate
       FROM archived_turns
       WHERE thread_id = ? AND turn_index >= ? AND turn_index <= ?
       ORDER BY turn_index ASC`
    )
    .all(cleanThread, safeStart, safeEnd) as Array<Record<string, unknown>>;

  return rows.map((r) => ({
    turnIndex: Number(r.turn_index),
    role: String(r.role),
    content: String(r.content),
    tokenEstimate: Number(r.token_estimate),
  }));
}

export function getThreadArchiveStats(threadId: string): { archivedTurns: number; archivedTokens: number } {
  const cleanThread = sanitizeSafeId(threadId, 'thread');
  const db = getDb();
  const row = db
    .prepare(
      `SELECT COUNT(*) AS cnt, COALESCE(SUM(token_estimate), 0) AS toks
       FROM archived_turns WHERE thread_id = ?`
    )
    .get(cleanThread) as { cnt?: number; toks?: number } | undefined;
  return {
    archivedTurns: Number(row?.cnt ?? 0),
    archivedTokens: Number(row?.toks ?? 0),
  };
}

export interface StoredVideoFrameRecord {
  fileId: string;
  frameIndex: number;
  timestampSec: number;
  timestampLabel: string;
  width: number;
  height: number;
  mimeType: string;
  frameData: Buffer;
}

export function saveStoredVideoFrames(
  fileId: string,
  frames: Array<{
    frameIndex: number;
    timestampSec: number;
    timestampLabel: string;
    width: number;
    height: number;
    mimeType?: string;
    frameData: Buffer;
  }>
): void {
  const db = getDb();
  const cleanId = sanitizeSafeId(fileId, 'file');
  const now = Date.now();
  db.prepare(`DELETE FROM stored_file_frames WHERE file_id = ?`).run(cleanId);
  const ins = db.prepare(
    `INSERT INTO stored_file_frames
      (file_id, frame_index, timestamp_sec, timestamp_label, width, height, mime_type, frame_data, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  for (const f of frames) {
    ins.run(
      cleanId,
      f.frameIndex,
      f.timestampSec,
      f.timestampLabel,
      f.width,
      f.height,
      f.mimeType || 'image/jpeg',
      new Uint8Array(f.frameData),
      now
    );
  }
}

export function getStoredVideoFrames(fileId: string): StoredVideoFrameRecord[] {
  const db = getDb();
  const cleanId = sanitizeSafeId(fileId, 'file');
  const rows = db
    .prepare(
      `SELECT file_id, frame_index, timestamp_sec, timestamp_label, width, height, mime_type, frame_data
       FROM stored_file_frames WHERE file_id = ? ORDER BY frame_index ASC`
    )
    .all(cleanId) as Array<Record<string, unknown>>;
  return rows
    .filter((r) => r.frame_data instanceof Uint8Array)
    .map((r) => ({
      fileId: String(r.file_id),
      frameIndex: Number(r.frame_index),
      timestampSec: Number(r.timestamp_sec),
      timestampLabel: String(r.timestamp_label),
      width: Number(r.width || 0),
      height: Number(r.height || 0),
      mimeType: String(r.mime_type || 'image/jpeg'),
      frameData: Buffer.from(r.frame_data as Uint8Array),
    }));
}

export function getStoredVideoFrame(fileId: string, frameIndex: number): StoredVideoFrameRecord | null {
  const db = getDb();
  const cleanId = sanitizeSafeId(fileId, 'file');
  const row = db
    .prepare(
      `SELECT file_id, frame_index, timestamp_sec, timestamp_label, width, height, mime_type, frame_data
       FROM stored_file_frames WHERE file_id = ? AND frame_index = ? LIMIT 1`
    )
    .get(cleanId, Math.floor(frameIndex)) as Record<string, unknown> | undefined;
  if (!row || !(row.frame_data instanceof Uint8Array)) return null;
  return {
    fileId: String(row.file_id),
    frameIndex: Number(row.frame_index),
    timestampSec: Number(row.timestamp_sec),
    timestampLabel: String(row.timestamp_label),
    width: Number(row.width || 0),
    height: Number(row.height || 0),
    mimeType: String(row.mime_type || 'image/jpeg'),
    frameData: Buffer.from(row.frame_data as Uint8Array),
  };
}

export function getStoredFileDiskPath(fileId: string): { meta: StoredFileMetadata; diskPath: string } | null {
  const meta = getStoredFileMeta(fileId);
  if (!meta) return null;
  const diskPath = resolveDiskFile(meta.workspaceId, meta.workspacePath);
  if (!diskPath) return null;
  return { meta, diskPath };
}

function compactThreadForSqlite(raw: Record<string, unknown>): Record<string, unknown> | null {
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id || !/^[a-zA-Z0-9_-]{3,128}$/.test(id)) return null;
  if (raw.incognito === true || raw.retention === 'session') return null;

  const now = Date.now();
  const expiresAt = typeof raw.expiresAt === 'number' ? raw.expiresAt : undefined;
  if (expiresAt && expiresAt <= now) return null;

  const rawMessages = Array.isArray(raw.messages) ? raw.messages : [];
  const compactMessages = rawMessages.slice(-250).map((m) => {
    if (!m || typeof m !== 'object') return m;
    const msg = m as Record<string, unknown>;
    const rawAttachments = Array.isArray(msg.attachments) ? msg.attachments : undefined;
    const compactAttachments = rawAttachments?.map((a) => {
      if (!a || typeof a !== 'object') return a;
      const att = a as Record<string, unknown>;
      const dbFileId = typeof att.dbFileId === 'string' ? att.dbFileId : undefined;
      const isText = Boolean(att.isText);
      const rawText = typeof att.textContent === 'string' ? att.textContent : undefined;
      const rawData = typeof att.data === 'string' ? att.data : undefined;
      const rawPreview = typeof att.previewUrl === 'string' ? att.previewUrl : undefined;
      return {
        ...att,
        textContent: rawText
          ? rawText.length > 32_000
            ? `${rawText.slice(0, 32_000)}\n... [truncated]`
            : rawText
          : undefined,
        data: dbFileId || (rawData && rawData.length > 192_000) ? undefined : rawData,
        previewUrl:
          dbFileId && !isText
            ? `/api/db/files/${encodeURIComponent(dbFileId)}/content`
            : rawPreview && rawPreview.length > 192_000
            ? undefined
            : rawPreview,
      };
    });
    const rawImages = Array.isArray(msg.imageResults) ? msg.imageResults : undefined;
    const compactImages = rawImages?.slice(0, 4).map((img) => {
      if (!img || typeof img !== 'object') return img;
      const im = img as Record<string, unknown>;
      const d = typeof im.dataUrl === 'string' ? im.dataUrl : '';
      return d.length <= 240_000 ? im : { mimeType: im.mimeType, prompt: im.prompt };
    });
    return {
      ...msg,
      ...(compactAttachments ? { attachments: compactAttachments } : {}),
      ...(compactImages ? { imageResults: compactImages } : {}),
    };
  });

  const createdAt = typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? Math.floor(raw.createdAt) : now;
  const updatedAt = typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? Math.floor(raw.updatedAt) : now;

  return {
    ...raw,
    id,
    title: typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim().slice(0, 200) : 'New chat',
    modelId: typeof raw.modelId === 'string' ? raw.modelId : 'auto',
    retention: typeof raw.retention === 'string' ? raw.retention : 'permanent',
    createdAt,
    updatedAt,
    messages: compactMessages,
  };
}

export function upsertChatThread(rawThread: Record<string, unknown>): boolean {
  const compact = compactThreadForSqlite(rawThread);
  if (!compact) return false;
  const db = getDb();
  const payloadJson = JSON.stringify(compact);
  if (Buffer.byteLength(payloadJson, 'utf8') > 4 * 1024 * 1024) {
    return false;
  }
  db.prepare(
    `INSERT INTO chat_threads (id, title, model_id, retention, group_name, updated_at, created_at, payload_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       title = excluded.title,
       model_id = excluded.model_id,
       retention = excluded.retention,
       group_name = excluded.group_name,
       updated_at = excluded.updated_at,
       payload_json = excluded.payload_json
     WHERE excluded.updated_at >= chat_threads.updated_at`
  ).run(
    String(compact.id),
    String(compact.title),
    String(compact.modelId),
    String(compact.retention),
    typeof compact.groupName === 'string' ? compact.groupName.slice(0, 120) : null,
    Number(compact.updatedAt),
    Number(compact.createdAt),
    payloadJson
  );
  return true;
}

export function upsertChatThreadsBulk(threads: Array<Record<string, unknown>>): { savedCount: number } {
  let savedCount = 0;
  for (const t of threads) {
    if (upsertChatThread(t)) {
      savedCount += 1;
    }
  }
  return { savedCount };
}

export function listChatThreads(limit = 120): Array<Record<string, unknown>> {
  const db = getDb();
  const safeLimit = Math.min(300, Math.max(1, Math.floor(limit)));
  const rows = db
    .prepare(
      `SELECT id, payload_json FROM chat_threads ORDER BY updated_at DESC LIMIT ?`
    )
    .all(safeLimit) as Array<{ id: string; payload_json: string }>;

  const now = Date.now();
  const out: Array<Record<string, unknown>> = [];
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.payload_json) as Record<string, unknown>;
      const expiresAt = typeof parsed.expiresAt === 'number' ? parsed.expiresAt : undefined;
      if (expiresAt && expiresAt <= now) {
        db.prepare(`DELETE FROM chat_threads WHERE id = ?`).run(row.id);
        continue;
      }
      out.push(parsed);
    } catch {
      // Skip malformed row
    }
  }
  return out;
}

export function deleteChatThread(id: string): { deleted: boolean } {
  const cleanId = sanitizeSafeId(id, 'thread');
  const db = getDb();
  const info = db.prepare(`DELETE FROM chat_threads WHERE id = ?`).run(cleanId) as { changes?: number };
  return { deleted: Number(info?.changes ?? 0) > 0 };
}

export interface FolioDbBackupSnapshot {
  version: 1;
  exportedAt: string;
  threads: Array<Record<string, unknown>>;
  archivedTurns: Array<{
    threadId: string;
    turnIndex: number;
    role: string;
    content: string;
    tokenEstimate: number;
    createdAt: number;
  }>;
  storedFiles: Array<{
    id: string;
    threadId: string;
    workspaceId: string;
    workspacePath?: string;
    name: string;
    mimeType: string;
    sizeBytes: number;
    isText: boolean;
    sha256: string;
    summary: string;
    inlineText?: string;
    createdAt: number;
  }>;
}

export function exportFolioDbBackupSnapshot(): FolioDbBackupSnapshot {
  const db = getDb();
  const threads = listChatThreads(200);

  const turnRows = db
    .prepare(
      `SELECT thread_id, turn_index, role, content, token_estimate, created_at
       FROM archived_turns
       ORDER BY created_at DESC, turn_index ASC
       LIMIT 1500`
    )
    .all() as Array<Record<string, unknown>>;

  const fileRows = db
    .prepare(
      `SELECT id, thread_id, workspace_id, workspace_path, name, mime_type, size_bytes, is_text, sha256, summary, inline_text, created_at
       FROM stored_files
       ORDER BY created_at DESC
       LIMIT 200`
    )
    .all() as Array<Record<string, unknown>>;

  return {
    version: 1,
    exportedAt: new Date().toISOString(),
    threads,
    archivedTurns: turnRows.map((r) => ({
      threadId: String(r.thread_id),
      turnIndex: Number(r.turn_index),
      role: String(r.role),
      content: String(r.content).slice(0, 16_000),
      tokenEstimate: Number(r.token_estimate || 0),
      createdAt: Number(r.created_at || Date.now()),
    })),
    storedFiles: fileRows.map((r) => ({
      id: String(r.id),
      threadId: String(r.thread_id),
      workspaceId: String(r.workspace_id),
      workspacePath: r.workspace_path ? String(r.workspace_path) : undefined,
      name: String(r.name),
      mimeType: String(r.mime_type),
      sizeBytes: Number(r.size_bytes || 0),
      isText: Boolean(r.is_text),
      sha256: String(r.sha256),
      summary: String(r.summary || ''),
      inlineText:
        typeof r.inline_text === 'string' && r.inline_text.length <= 256 * 1024
          ? r.inline_text
          : undefined,
      createdAt: Number(r.created_at || Date.now()),
    })),
  };
}

export function importFolioDbBackupSnapshot(snapshot: unknown): {
  threadsRestored: number;
  archivedTurnsRestored: number;
  filesRestored: number;
} {
  if (!snapshot || typeof snapshot !== 'object') {
    throw new Error('Invalid DB backup snapshot.');
  }
  const snap = snapshot as Partial<FolioDbBackupSnapshot>;
  const db = getDb();

  let threadsRestored = 0;
  if (Array.isArray(snap.threads)) {
    const res = upsertChatThreadsBulk(
      snap.threads.filter((t): t is Record<string, unknown> => Boolean(t && typeof t === 'object'))
    );
    threadsRestored = res.savedCount;
  }

  let archivedTurnsRestored = 0;
  if (Array.isArray(snap.archivedTurns)) {
    const insTurn = db.prepare(
      `INSERT OR IGNORE INTO archived_turns (thread_id, turn_index, role, content, token_estimate, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    );
    const insFts = db.prepare(
      `INSERT INTO archived_turns_fts (thread_id, turn_index, role, content) VALUES (?, ?, ?, ?)`
    );
    const hasFts = db.prepare(
      `SELECT 1 FROM archived_turns WHERE thread_id = ? AND turn_index = ? LIMIT 1`
    );
    for (const t of snap.archivedTurns.slice(0, 2000)) {
      if (!t || typeof t !== 'object') continue;
      const threadId = sanitizeSafeId(String(t.threadId || ''), 'thread');
      const turnIndex = Math.max(0, Math.floor(Number(t.turnIndex || 0)));
      const content = typeof t.content === 'string' ? t.content : '';
      if (!content) continue;
      const existed = hasFts.get(threadId, turnIndex);
      if (existed) continue;
      insTurn.run(
        threadId,
        turnIndex,
        t.role === 'model' ? 'model' : 'user',
        content,
        Math.max(0, Math.floor(Number(t.tokenEstimate || Math.ceil(content.length / 3.6)))),
        Math.floor(Number(t.createdAt || Date.now()))
      );
      insFts.run(threadId, turnIndex, t.role === 'model' ? 'model' : 'user', content);
      archivedTurnsRestored += 1;
    }
  }

  let filesRestored = 0;
  if (Array.isArray(snap.storedFiles)) {
    const hasFile = db.prepare(`SELECT id FROM stored_files WHERE id = ? LIMIT 1`);
    const insFile = db.prepare(
      `INSERT OR IGNORE INTO stored_files
        (id, thread_id, workspace_id, workspace_path, name, mime_type, size_bytes, is_text, sha256, summary, inline_text, blob_data, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`
    );
    for (const f of snap.storedFiles.slice(0, 300)) {
      if (!f || typeof f !== 'object') continue;
      const fileId = sanitizeSafeId(String(f.id || ''), 'file');
      if (hasFile.get(fileId)) continue;
      insFile.run(
        fileId,
        sanitizeSafeId(String(f.threadId || 'global'), 'global'),
        sanitizeSafeId(String(f.workspaceId || 'folio-sandbox-1'), 'ws'),
        typeof f.workspacePath === 'string' ? f.workspacePath.slice(0, 512) : null,
        String(f.name || 'file').slice(0, 256),
        String(f.mimeType || 'application/octet-stream').slice(0, 128),
        Math.max(0, Math.floor(Number(f.sizeBytes || 0))),
        f.isText ? 1 : 0,
        String(f.sha256 || '').slice(0, 128),
        String(f.summary || '').slice(0, 2000),
        typeof f.inlineText === 'string' ? f.inlineText : null,
        Math.floor(Number(f.createdAt || Date.now()))
      );
      filesRestored += 1;
    }
  }

  return { threadsRestored, archivedTurnsRestored, filesRestored };
}

export interface ChatJobRecord {
  id: string;
  threadId: string;
  messageId: string;
  status: 'running' | 'done' | 'error';
  modelId?: string;
  fallbackFrom?: string;
  thoughts: string;
  text: string;
  toolCalls?: unknown[];
  audit?: unknown;
  error?: string;
  durationMs: number;
  createdAt?: number;
  updatedAt?: number;
}

let lastJobPruneTime = 0;
function pruneOldChatJobs() {
  const now = Date.now();
  if (now - lastJobPruneTime < 300_000) return;
  lastJobPruneTime = now;
  try {
    const db = getDb();
    const cutoff = now - 6 * 3600 * 1000;
    db.prepare(`DELETE FROM chat_jobs WHERE status IN ('done', 'error') AND updated_at < ?`).run(cutoff);
  } catch {
    // Non-fatal
  }
}

export function upsertChatJob(job: ChatJobRecord): void {
  pruneOldChatJobs();
  const db = getDb();
  const now = Date.now();
  const stmt = db.prepare(`
    INSERT INTO chat_jobs (
      id, thread_id, message_id, status, model_id, fallback_from,
      thoughts, text, tool_calls_json, audit_json, error, duration_ms,
      created_at, updated_at
    ) VALUES (
      ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?,
      ?, ?
    )
    ON CONFLICT(id) DO UPDATE SET
      status = excluded.status,
      model_id = coalesce(excluded.model_id, chat_jobs.model_id),
      fallback_from = coalesce(excluded.fallback_from, chat_jobs.fallback_from),
      thoughts = excluded.thoughts,
      text = excluded.text,
      tool_calls_json = coalesce(excluded.tool_calls_json, chat_jobs.tool_calls_json),
      audit_json = coalesce(excluded.audit_json, chat_jobs.audit_json),
      error = excluded.error,
      duration_ms = excluded.duration_ms,
      updated_at = excluded.updated_at
  `);

  stmt.run(
    job.id,
    job.threadId || 'global',
    job.messageId,
    job.status,
    job.modelId || null,
    job.fallbackFrom || null,
    job.thoughts || '',
    job.text || '',
    job.toolCalls ? JSON.stringify(job.toolCalls) : null,
    job.audit ? JSON.stringify(job.audit) : null,
    job.error || null,
    Math.max(0, Math.floor(job.durationMs || 0)),
    job.createdAt || now,
    now
  );
}

export function getChatJob(id: string): ChatJobRecord | null {
  pruneOldChatJobs();
  const db = getDb();
  const row = db.prepare(`SELECT * FROM chat_jobs WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
  if (!row) return null;

  let toolCalls: unknown[] | undefined;
  if (typeof row.tool_calls_json === 'string' && row.tool_calls_json) {
    try {
      toolCalls = JSON.parse(row.tool_calls_json) as unknown[];
    } catch {}
  }

  let audit: unknown | undefined;
  if (typeof row.audit_json === 'string' && row.audit_json) {
    try {
      audit = JSON.parse(row.audit_json) as unknown;
    } catch {}
  }

  return {
    id: String(row.id),
    threadId: String(row.thread_id),
    messageId: String(row.message_id),
    status: row.status as 'running' | 'done' | 'error',
    modelId: row.model_id ? String(row.model_id) : undefined,
    fallbackFrom: row.fallback_from ? String(row.fallback_from) : undefined,
    thoughts: String(row.thoughts || ''),
    text: String(row.text || ''),
    toolCalls,
    audit,
    error: row.error ? String(row.error) : undefined,
    durationMs: Number(row.duration_ms || 0),
    createdAt: Number(row.created_at || 0),
    updatedAt: Number(row.updated_at || 0),
  };
}

