import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { paths } from "./config.ts";
import { db, getAsset, now, type AssetRow, type JobRow } from "./db.ts";
import { extFor, kindOf, mimeFor, probe } from "./media.ts";
import type { Output } from "./providers.ts";

export type SavedOutput = { path: string; kind: "image" | "video" | "audio" };

const MOCK_SVG = (label: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="720" height="1280"><rect width="100%" height="100%" fill="#222"/><text x="50%" y="50%" fill="#aaa" font-size="40" text-anchor="middle" font-family="sans-serif">MOCK ${label}</text></svg>`;

function stamp(d: Date) {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** Downloads provider outputs straight into ~/Studio/library/YYYY-MM/ with a JSON sidecar per job. */
export async function saveOutputs(job: JobRow, outputs: Output[], result: unknown): Promise<SavedOutput[]> {
  const created = new Date(job.created_at);
  const dir = path.join(paths.library, job.month);
  fs.mkdirSync(dir, { recursive: true });
  const base = `${stamp(created)}_${job.model}_${job.id.slice(0, 6)}`;
  const saved: SavedOutput[] = [];

  for (const [i, out] of outputs.entries()) {
    const suffix = outputs.length > 1 ? `_${i + 1}` : "";
    if (out.url.startsWith("mock:")) {
      const file = path.join(dir, `${base}${suffix}.svg`);
      fs.writeFileSync(file, MOCK_SVG(out.kind));
      saved.push({ path: path.relative(paths.library, file), kind: "image" });
      continue;
    }
    const res = await fetch(out.url);
    if (!res.ok || !res.body) throw new Error(`Download failed (HTTP ${res.status})`);
    const mime = res.headers.get("content-type")?.split(";")[0] ?? "";
    const ext = extFor(mime) || path.extname(new URL(out.url).pathname) || (out.kind === "video" ? ".mp4" : ".png");
    const file = path.join(dir, `${base}${suffix}${ext}`);
    const tmp = `${file}.part`;
    await pipeline(Readable.fromWeb(res.body as any), fs.createWriteStream(tmp));
    fs.renameSync(tmp, file);
    copyToDownloads(file);
    saved.push({ path: path.relative(paths.library, file), kind: out.kind });
  }

  const refs = (JSON.parse(job.refs) as string[]).map((id) => getAsset(id)).filter(Boolean) as AssetRow[];
  const sidecar = {
    id: job.id,
    model: job.model,
    provider: job.provider,
    provider_request_id: job.provider_request_id,
    prompt: job.prompt,
    params: JSON.parse(job.params),
    references: refs.map((r) => ({ name: r.name, kind: r.kind, sha256: r.sha256, path: r.path })),
    cost_estimate_usd: job.cost_estimate,
    created_at: job.created_at,
    files: saved.map((s) => path.basename(s.path)),
    provider_result: result,
  };
  fs.writeFileSync(path.join(dir, `${base}.json`), JSON.stringify(sidecar, null, 2));
  return saved;
}

/** Puts a copy of an output in ~/Downloads (hard link when possible). Never fails the job. */
export function copyToDownloads(file: string) {
  const target = path.join(paths.downloads, `Shai Studio ${path.basename(file)}`);
  try {
    if (fs.existsSync(target)) return;
    try {
      fs.linkSync(file, target);
    } catch {
      fs.copyFileSync(file, target);
    }
  } catch (err) {
    console.warn(`Could not copy to Downloads: ${err instanceof Error ? err.message : err}`);
  }
}

export function libraryPath(rel: string) {
  const abs = path.resolve(paths.library, rel);
  if (!abs.startsWith(paths.library + path.sep)) throw new Error("Bad path");
  return abs;
}

/** Registers a file as a reference asset (deduplicated by content hash). Moves `tmpFile` into uploads unless `keepInPlace`. */
export function registerAsset(file: string, name: string, mimeHint: string, keepInPlace = false): AssetRow {
  const sha256 = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  const existing = db.prepare("SELECT * FROM assets WHERE sha256 = ?").get(sha256) as AssetRow | undefined;
  if (existing && fs.existsSync(existing.path)) {
    if (!keepInPlace) fs.rmSync(file, { force: true });
    db.prepare("UPDATE assets SET hidden = 0 WHERE id = ?").run(existing.id); // re-uploading brings it back to the library
    return existing;
  }
  const mime = mimeHint && mimeHint !== "application/octet-stream" ? mimeHint : mimeFor(name);
  const kind = kindOf(mime);
  if (!kind) {
    if (!keepInPlace) fs.rmSync(file, { force: true });
    throw new Error(`Unsupported file type: ${mime || name}`);
  }
  let finalPath = file;
  if (!keepInPlace) {
    finalPath = path.join(paths.uploads, `${sha256.slice(0, 16)}${extFor(mime) || path.extname(name)}`);
    fs.renameSync(file, finalPath);
  }
  const meta = probe(finalPath, mime);
  const row: AssetRow = {
    id: crypto.randomUUID(),
    sha256,
    kind,
    mime,
    name,
    path: finalPath,
    bytes: fs.statSync(finalPath).size,
    width: meta.width ?? null,
    height: meta.height ?? null,
    duration: meta.duration ?? null,
    remote_url: null,
    created_at: now(),
  };
  db.prepare("DELETE FROM assets WHERE sha256 = ?").run(sha256);
  db.prepare(
    `INSERT INTO assets (id, sha256, kind, mime, name, path, bytes, width, height, duration, remote_url, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(row.id, row.sha256, row.kind, row.mime, row.name, row.path, row.bytes, row.width, row.height, row.duration, row.remote_url, row.created_at);
  return row;
}
