import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { budgetState, spendReport } from "./budget.ts";
import { config, paths } from "./config.ts";
import { db, getAsset, getJob, setSetting, type AssetRow, type JobRow } from "./db.ts";
import { cancelJob, createJobs, planJobs, startWorker } from "./jobs.ts";
import { libraryPath, registerAsset } from "./library.ts";
import { mimeFor } from "./media.ts";
import { MODELS, PRICES_VERIFIED } from "./models.ts";
import { keyStatus } from "./providers.ts";

type Handler = (req: http.IncomingMessage, res: http.ServerResponse, params: string[], url: URL) => Promise<unknown> | unknown;
const routes: { method: string; pattern: RegExp; handler: Handler }[] = [];
const route = (method: string, pattern: RegExp, handler: Handler) => routes.push({ method, pattern, handler });

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function readJsonBody(req: http.IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
}

const STATIC_TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css" };

function sendFile(res: http.ServerResponse, file: string, req: http.IncomingMessage) {
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new HttpError(404, "Not found");
  const size = fs.statSync(file).size;
  const type = STATIC_TYPES[path.extname(file)] ?? mimeFor(file);
  // Range support so <video> can seek.
  const range = req.headers.range?.match(/bytes=(\d*)-(\d*)/);
  if (range) {
    const start = range[1] ? Number(range[1]) : 0;
    const end = range[2] ? Number(range[2]) : size - 1;
    res.writeHead(206, { "Content-Type": type, "Content-Range": `bytes ${start}-${end}/${size}`, "Accept-Ranges": "bytes", "Content-Length": end - start + 1 });
    fs.createReadStream(file, { start, end }).pipe(res);
    return;
  }
  res.writeHead(200, { "Content-Type": type, "Content-Length": size, "Accept-Ranges": "bytes", "Cache-Control": "no-cache" });
  fs.createReadStream(file).pipe(res);
}

const publicAsset = (a: AssetRow) => ({
  id: a.id, kind: a.kind, name: a.name, mime: a.mime, bytes: a.bytes, width: a.width, height: a.height, duration: a.duration,
  url: `/assets/${a.id}`,
});

const publicJob = (j: JobRow) => ({
  ...j,
  params: JSON.parse(j.params),
  refs: (JSON.parse(j.refs) as string[]).map((id) => getAsset(id)).filter(Boolean).map((a) => publicAsset(a!)),
  outputs: (JSON.parse(j.outputs ?? "[]") as { path: string; kind: string }[]).map((o) => ({ ...o, url: `/library/${o.path.split(path.sep).map(encodeURIComponent).join("/")}` })),
  provider_meta: undefined,
});

// ---------------- API ----------------

route("GET", /^\/api\/state$/, () => ({
  models: MODELS.map(({ id, label, kind, provider, refs, params, note }) => ({ id, label, kind, provider, refs, params, note })),
  keys: keyStatus(),
  mock: config.mock,
  budget: budgetState(),
  pricesVerified: PRICES_VERIFIED,
  libraryDir: paths.library,
  envFile: paths.env,
}));

route("POST", /^\/api\/settings$/, async (req) => {
  const body = await readJsonBody(req);
  if (body.monthly_cap_usd !== undefined) {
    const cap = Number(body.monthly_cap_usd);
    if (!Number.isFinite(cap) || cap < 0) throw new HttpError(400, "Cap must be a positive number");
    setSetting("monthly_cap_usd", String(cap));
  }
  return budgetState();
});

route("GET", /^\/api\/spend$/, () => ({ ...budgetState(), ...spendReport() }));

route("POST", /^\/api\/assets$/, async (req) => {
  const name = decodeURIComponent(String(req.headers["x-filename"] || "upload"));
  const tmp = path.join(paths.uploads, `.tmp-${crypto.randomUUID()}`);
  await pipeline(req, fs.createWriteStream(tmp));
  return publicAsset(registerAsset(tmp, name, String(req.headers["content-type"] || "")));
});

route("POST", /^\/api\/assets\/from-job$/, async (req) => {
  const { jobId, index = 0 } = await readJsonBody(req);
  const job = getJob(jobId);
  const out = job && (JSON.parse(job.outputs ?? "[]") as { path: string }[])[index];
  if (!out) throw new HttpError(404, "No such output");
  const file = libraryPath(out.path);
  return publicAsset(registerAsset(file, path.basename(file), mimeFor(file), true));
});

// Local file path → reference asset (used by the MCP server). The file is copied, never moved.
route("POST", /^\/api\/assets\/from-path$/, async (req) => {
  const { path: src } = await readJsonBody(req);
  if (typeof src !== "string" || !path.isAbsolute(src) || !fs.existsSync(src) || !fs.statSync(src).isFile()) {
    throw new HttpError(400, "path must be an absolute path to an existing file");
  }
  const tmp = path.join(paths.uploads, `.tmp-${crypto.randomUUID()}`);
  fs.copyFileSync(src, tmp);
  return publicAsset(registerAsset(tmp, path.basename(src), mimeFor(src)));
});

route("GET", /^\/assets\/([\w-]+)$/, (req, res, [id]) => {
  const a = getAsset(id);
  if (!a) throw new HttpError(404, "Not found");
  sendFile(res, a.path, req);
});

route("POST", /^\/api\/estimate$/, async (req) => {
  const body = await readJsonBody(req);
  const plan = planJobs(body);
  return { perJob: plan.estimate, jobs: plan.jobs.length, total: plan.total, params: plan.params, budget: budgetState() };
});

route("POST", /^\/api\/jobs$/, async (req) => {
  const body = await readJsonBody(req);
  return { jobs: createJobs(body).map(publicJob), budget: budgetState() };
});

route("GET", /^\/api\/jobs$/, (_req, _res, _p, url) => {
  const where: string[] = [];
  const args: (string | number)[] = [];
  const status = url.searchParams.get("status");
  if (status === "active") where.push("status IN ('queued','submitting','running','downloading')");
  else if (status) (where.push("status = ?"), args.push(status));
  const model = url.searchParams.get("model");
  if (model) (where.push("model = ?"), args.push(model));
  const q = url.searchParams.get("q");
  if (q) (where.push("prompt LIKE ?"), args.push(`%${q}%`));
  const limit = Math.min(Number(url.searchParams.get("limit") || 60), 500);
  const rows = db
    .prepare(`SELECT * FROM jobs ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC LIMIT ?`)
    .all(...args, limit) as JobRow[];
  return { jobs: rows.map(publicJob), budget: budgetState() };
});

route("GET", /^\/api\/jobs\/([\w-]+)$/, (_req, _res, [id]) => {
  const j = getJob(id);
  if (!j) throw new HttpError(404, "Not found");
  return publicJob(j);
});

route("POST", /^\/api\/jobs\/([\w-]+)\/cancel$/, (_req, _res, [id]) => {
  cancelJob(id);
  return publicJob(getJob(id)!);
});

// ---------------- static ----------------

route("GET", /^\/library\/(.+)$/, (req, res, [rel]) => sendFile(res, libraryPath(decodeURIComponent(rel)), req));

route("GET", /^\/(.*)$/, (req, res, [rel]) => {
  const file = path.resolve(paths.web, rel || "index.html");
  if (!file.startsWith(paths.web)) throw new HttpError(404, "Not found");
  sendFile(res, file, req);
});

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://localhost");
  try {
    // Only this machine may drive the API: reject DNS-rebinding Hosts, and require a custom header on
    // every API call so other websites open in the browser cannot trigger (paid) requests cross-origin.
    const host = String(req.headers.host || "").replace(/:\d+$/, "");
    if (!["localhost", "127.0.0.1", "[::1]"].includes(host)) throw new HttpError(403, "Forbidden host");
    if (url.pathname.startsWith("/api/") && req.headers["x-studio"] !== "1") throw new HttpError(403, "Missing X-Studio header");
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = url.pathname.match(r.pattern);
      if (!m) continue;
      const out = await r.handler(req, res, m.slice(1), url);
      if (!res.headersSent) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(out ?? {}));
      }
      return;
    }
    throw new HttpError(404, "Not found");
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 400;
    if (!res.headersSent) {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
    }
  }
});

startWorker();
// Localhost only — this app spends money; it must never be reachable from the network.
server.listen(config.port, "127.0.0.1", () => {
  const keys = keyStatus();
  console.log(`Shai Studio running at http://localhost:${config.port}${config.mock ? "  [MOCK MODE — no API calls, no cost]" : ""}`);
  console.log(`Library: ${paths.library} · copies in ${paths.downloads}`);
  console.log(`Keys (${paths.env}, picked up live): fal ${keys.fal ? "✓" : "✗ missing"} · ModelArk ${keys.modelark ? "✓" : "✗ missing"}`);
});
