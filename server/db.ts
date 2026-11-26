import { DatabaseSync } from "node:sqlite";
import { paths } from "./config.ts";

export const db = new DatabaseSync(process.env.STUDIO_DB || paths.db);

db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS assets (
    id TEXT PRIMARY KEY,
    sha256 TEXT UNIQUE NOT NULL,
    kind TEXT NOT NULL,            -- image | video | audio
    mime TEXT NOT NULL,
    name TEXT NOT NULL,
    path TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    width INTEGER,
    height INTEGER,
    duration REAL,
    remote_url TEXT,               -- public URL (fal storage) providers can fetch
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY,
    batch_id TEXT,
    model TEXT NOT NULL,
    prompt TEXT NOT NULL,
    params TEXT NOT NULL,          -- JSON
    refs TEXT NOT NULL,            -- JSON array of asset ids
    status TEXT NOT NULL,          -- queued | submitting | running | downloading | done | failed | cancelled
    error TEXT,
    provider TEXT NOT NULL,
    provider_request_id TEXT,
    provider_meta TEXT,            -- JSON (poll URLs etc.)
    cost_estimate REAL NOT NULL,
    cost_actual REAL,
    outputs TEXT,                  -- JSON array of {path, kind}
    parent_id TEXT,                -- job this was derived from (re-run / variation / upscale)
    created_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT,
    month TEXT NOT NULL            -- YYYY-MM (local), for spend tracking
  );
  CREATE INDEX IF NOT EXISTS jobs_month ON jobs(month);
  CREATE INDEX IF NOT EXISTS jobs_status ON jobs(status);
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`);

// The owner's own text (usually Hebrew) that the prompt assistant rewrote into this job's prompt.
try {
  db.exec("ALTER TABLE jobs ADD COLUMN brief TEXT");
  // One-time backfill for images made before this column existed: the assistant call made for the same model
  // shortly before a job is, almost always, the brief that produced its prompt.
  db.exec(`
    UPDATE jobs SET brief = (
      SELECT a.prompt FROM jobs a
      WHERE a.model = 'prompt-assistant'
        AND json_extract(a.params, '$.for') = jobs.model
        AND a.created_at <= jobs.created_at
        AND a.created_at >= strftime('%Y-%m-%dT%H:%M:%fZ', jobs.created_at, '-30 minutes')
      ORDER BY a.created_at DESC LIMIT 1
    )
    WHERE model != 'prompt-assistant' AND prompt NOT GLOB '*[א-ת]*'
  `);
  db.exec("UPDATE jobs SET brief = NULL WHERE brief = prompt");
} catch {
  // Already present.
}

// Columns added after the first release (reference library).
for (const column of ["hidden INTEGER NOT NULL DEFAULT 0", "last_used_at TEXT"]) {
  try {
    db.exec(`ALTER TABLE assets ADD COLUMN ${column}`);
  } catch {
    // Already present.
  }
}

export function now() {
  return new Date().toISOString();
}

export function monthKey(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

export function getSetting(key: string): string | undefined {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value;
}

export function setSetting(key: string, value: string) {
  db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}

export type AssetRow = {
  id: string;
  sha256: string;
  kind: "image" | "video" | "audio";
  mime: string;
  name: string;
  path: string;
  bytes: number;
  width: number | null;
  height: number | null;
  duration: number | null;
  remote_url: string | null;
  created_at: string;
};

export type JobRow = {
  id: string;
  batch_id: string | null;
  model: string;
  prompt: string;
  brief: string | null;
  params: string;
  refs: string;
  status: string;
  error: string | null;
  provider: string;
  provider_request_id: string | null;
  provider_meta: string | null;
  cost_estimate: number;
  cost_actual: number | null;
  outputs: string | null;
  parent_id: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  month: string;
};

export function getAsset(id: string) {
  return db.prepare("SELECT * FROM assets WHERE id = ?").get(id) as AssetRow | undefined;
}

export function getJob(id: string) {
  return db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as JobRow | undefined;
}

export function updateJob(id: string, fields: Partial<JobRow>) {
  const keys = Object.keys(fields);
  if (!keys.length) return;
  const sql = `UPDATE jobs SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`;
  db.prepare(sql).run(...keys.map((k) => (fields as any)[k] ?? null), id);
}
