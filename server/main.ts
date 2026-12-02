import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { ASSIST_MAX_USD, assistPrompt } from "./assist.ts";
import { backupState, runBackup, startBackups } from "./backup.ts";
import { budgetState, spendReport } from "./budget.ts";
import { config, paths, saveSecrets } from "./config.ts";
import { db, getAsset, getJob, getSetting, setSetting, type AssetRow, type JobRow } from "./db.ts";
import { cancelJob, createJobs, planJobs, startWorker } from "./jobs.ts";
import { libraryPath, registerAsset } from "./library.ts";
import { mimeFor } from "./media.ts";
import { MODELS, PRICES_VERIFIED } from "./models.ts";
import { balances, checkFal, keyStatus } from "./providers.ts";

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
  models: MODELS.map(({ id, label, group, kind, provider, refs, params, note, frames, noPrompt }) => ({ id, label, group, kind, provider, refs, params, note, frames, noPrompt })),
  keys: keyStatus(),
  mock: config.mock,
  budget: budgetState(),
  pricesVerified: PRICES_VERIFIED,
  libraryDir: paths.library,
  envFile: paths.env,
  assistMaxUsd: ASSIST_MAX_USD,
  backup: backupState(),
}));

route("POST", /^\/api\/backup$/, async (req) => {
  if (!isLocal(req)) throw new HttpError(403, "Local only");
  await runBackup();
  return backupState();
});

route("POST", /^\/api\/settings$/, async (req) => {
  const body = await readJsonBody(req);
  if (body.monthly_cap_usd !== undefined) {
    const cap = Number(body.monthly_cap_usd);
    if (!Number.isFinite(cap) || cap < 0) throw new HttpError(400, "Cap must be a positive number");
    setSetting("monthly_cap_usd", String(cap));
  }
  return budgetState();
});

// Keys screen: the owner pastes provider keys in the browser instead of editing ~/Studio/.env by hand.
route("POST", /^\/api\/keys$/, async (req) => {
  if (!isLocal(req)) throw new HttpError(403, "Keys can only be changed on the computer running Shai Studio");
  saveSecrets(await readJsonBody(req));
  return { keys: keyStatus() };
});

route("GET", /^\/api\/balances$/, async (_req, _res, _p, url) => ({ balances: await balances(url.searchParams.get("fresh") === "1") }));

route("GET", /^\/api\/check$/, async () => ({ fal: await checkFal() }));

route("GET", /^\/api\/spend$/, () => ({ ...budgetState(), ...spendReport() }));

route("POST", /^\/api\/assets$/, async (req) => {
  const name = decodeURIComponent(String(req.headers["x-filename"] || "upload"));
  const tmp = path.join(paths.uploads, `.tmp-${crypto.randomUUID()}`);
  await pipeline(req, fs.createWriteStream(tmp));
  return publicAsset(registerAsset(tmp, name, String(req.headers["content-type"] || "")));
});

// Reference library: everything uploaded before, newest / most recently used first.
route("GET", /^\/api\/assets$/, (_req, _res, _p, url) => {
  const kind = url.searchParams.get("kind");
  const rows = db
    .prepare(`SELECT * FROM assets WHERE hidden = 0 ${kind ? "AND kind = ?" : ""} ORDER BY COALESCE(last_used_at, created_at) DESC LIMIT 300`)
    .all(...(kind ? [kind] : [])) as AssetRow[];
  return { assets: rows.filter((a) => fs.existsSync(a.path)).map(publicAsset) };
});

// Removes a reference from the library view only; the file and past jobs are untouched.
route("POST", /^\/api\/assets\/([\w-]+)\/hide$/, (_req, _res, [id]) => {
  db.prepare("UPDATE assets SET hidden = 1 WHERE id = ?").run(id);
  return { ok: true };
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
  if (!isLocal(req)) throw new HttpError(403, "Local only");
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

// Prompt assistant (a small paid LLM call; the UI button states the cost).
route("POST", /^\/api\/assist$/, async (req) => ({ ...(await assistPrompt(await readJsonBody(req))), budget: budgetState() }));

route("POST", /^\/api\/jobs$/, async (req) => {
  const body = await readJsonBody(req);
  return { jobs: createJobs(body).map(publicJob), budget: budgetState() };
});

route("GET", /^\/api\/jobs$/, (_req, _res, _p, url) => {
  const where: string[] = ["model != 'prompt-assistant'"]; // assistant calls count toward spend but aren't generations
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

// ---------------- remote access ----------------
// Owner-requested: use the studio from any of his computers. Off until switched on in the UI (on this Mac).
// When on, the app listens on all interfaces (home Wi-Fi, Tailscale) and every non-local request must carry
// the access token (link ?token=… once, then an HttpOnly cookie). Rotating the token revokes old links.

const TOKEN_COOKIE = "shai_studio_token";

function isLocal(req: http.IncomingMessage) {
  const a = req.socket.remoteAddress || "";
  return a === "127.0.0.1" || a === "::1" || a === "::ffff:127.0.0.1";
}

const remoteEnabled = () => getSetting("remote_enabled") === "1";

function remoteToken() {
  let t = getSetting("remote_token");
  if (!t) {
    t = crypto.randomBytes(24).toString("base64url");
    setSetting("remote_token", t);
  }
  return t;
}

function tokenMatches(given: string | undefined) {
  const expected = Buffer.from(remoteToken());
  const actual = Buffer.from(given || "");
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function cookie(req: http.IncomingMessage, name: string) {
  return String(req.headers.cookie || "").split(/;\s*/).find((c) => c.startsWith(`${name}=`))?.slice(name.length + 1);
}

/** Returns true when the request was fully handled (redirect after token login). */
function authorizeRemote(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
  if (!remoteEnabled()) throw new HttpError(403, "Remote access is off");
  const queryToken = url.searchParams.get("token");
  if (queryToken && tokenMatches(queryToken)) {
    url.searchParams.delete("token");
    res.writeHead(302, {
      "Set-Cookie": `${TOKEN_COOKIE}=${queryToken}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`,
      Location: url.pathname + url.search,
    });
    res.end();
    return true;
  }
  if (!tokenMatches(cookie(req, TOKEN_COOKIE))) throw new HttpError(401, "Open Shai Studio with your access link");
  return false;
}

function remoteLinks() {
  const token = remoteToken();
  const links: { label: string; url: string }[] = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family !== "IPv4" || a.internal) continue;
      const label = a.address.startsWith("100.") ? "Tailscale — works anywhere" : `Home network only (${name})`;
      links.push({ label, url: `http://${a.address}:${config.port}/?token=${token}` });
    }
  }
  return links;
}

route("GET", /^\/api\/remote$/, (req) => {
  if (!isLocal(req)) throw new HttpError(403, "Local only");
  return { enabled: remoteEnabled(), links: remoteEnabled() ? remoteLinks() : [] };
});

route("POST", /^\/api\/remote$/, async (req) => {
  if (!isLocal(req)) throw new HttpError(403, "Local only");
  const body = await readJsonBody(req);
  if (body.rotate) setSetting("remote_token", crypto.randomBytes(24).toString("base64url"));
  if (typeof body.enabled === "boolean") {
    setSetting("remote_enabled", body.enabled ? "1" : "0");
    setImmediate(listen);
  }
  return { enabled: remoteEnabled(), links: remoteEnabled() ? remoteLinks() : [] };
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
    // Local callers: reject DNS-rebinding Hosts. Remote callers (only when enabled): require the access token.
    // Every API call also needs a custom header so other websites in the browser can't trigger paid requests.
    if (isLocal(req)) {
      const host = String(req.headers.host || "").replace(/:\d+$/, "");
      if (!["localhost", "127.0.0.1", "[::1]"].includes(host)) throw new HttpError(403, "Forbidden host");
    } else if (authorizeRemote(req, res, url)) {
      return;
    }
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

// This app spends money: localhost only, unless the owner switches on token-protected remote access.
let firstListen = true;
function listen() {
  const host = remoteEnabled() ? "0.0.0.0" : "127.0.0.1";
  const start = () =>
    server.listen(config.port, host, () => {
      console.log(`Remote access: ${remoteEnabled() ? "ON (access link required from other devices)" : "off"}`);
      if (!firstListen) return;
      firstListen = false;
      const keys = keyStatus();
      console.log(`Shai Studio running at http://localhost:${config.port}${config.mock ? "  [MOCK MODE — no API calls, no cost]" : ""}`);
      console.log(`Library: ${paths.library}`);
      console.log(`Backup: ${backupState().dir ?? "off (no Google Drive folder found; set STUDIO_BACKUP)"}`);
      console.log(`Keys (${paths.env}, picked up live): fal ${keys.fal ? "✓" : "✗ missing"} · ModelArk ${keys.modelark ? "✓" : "✗ missing"} · EvoLink ${keys.evolink ? "✓" : "– (optional)"}`);
    });
  if (server.listening) {
    server.close(start);
    server.closeAllConnections();
  } else {
    start();
  }
}

startWorker();
if (!config.mock) startBackups();
listen();
