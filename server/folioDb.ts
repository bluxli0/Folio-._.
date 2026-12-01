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
