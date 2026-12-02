import crypto from "node:crypto";
import { assertWithinCap } from "./budget.ts";
import { config } from "./config.ts";
import { db, getAsset, getJob, monthKey, now, updateJob, type AssetRow, type JobRow } from "./db.ts";
import { saveOutputs } from "./library.ts";
import { checkRefs, getModel, normalizeParams, type Params, type Refs } from "./models.ts";
import { poll, submit, uploadAsset } from "./providers.ts";

export type JobRequest = {
  model: string;
  params?: Params;
  refs?: string[];
  /** One job per prompt (shot list). */
  prompts: string[];
  /** The owner's original text before the prompt assistant rewrote it; kept so it can be restored later. */
  brief?: string;
  /** Variations per prompt. */
  count?: number;
  /** When set, each variation after the first gets a random seed (models that support seeds). */
  vary_seed?: boolean;
  parent_id?: string;
  /** Render the final 1080p video of a Seedance draft job (same take). Other fields are taken from the draft. */
  draft_of?: string;
};


/** Turns a "final from draft" request into a regular request priced at 1080p with the draft's settings. */
function expandDraft(req: JobRequest): JobRequest & { draftTaskId?: string } {
  if (!req.draft_of) return req;
  const draft = getJob(req.draft_of);
  const ttlHours = draft ? getModel(draft.model).draftTtlHours : undefined;
  if (!draft || !ttlHours || !JSON.parse(draft.params).draft) throw new Error("Not a Seedance draft job");
  if (draft.status !== "done" || !draft.provider_request_id) throw new Error("The draft has not finished yet");
  if (Date.now() - Date.parse(draft.finished_at ?? draft.created_at) > ttlHours * 3600 * 1000) {
    throw new Error(`This draft expired — finals must be rendered within ${ttlHours >= 48 ? `${ttlHours / 24} days` : `${ttlHours} hours`}`);
  }
  const params = { ...JSON.parse(draft.params), resolution: "1080p", draft: false };
  return { model: draft.model, params, refs: JSON.parse(draft.refs), prompts: [draft.prompt], brief: draft.brief ?? undefined, count: 1, parent_id: draft.id, draftTaskId: draft.provider_request_id };
}

export function loadRefs(ids: string[]): Refs {
  const refs: Refs = { image: [], video: [], audio: [] };
  for (const id of ids) {
    const a = getAsset(id);
    if (!a) throw new Error(`Unknown reference: ${id}`);
    refs[a.kind].push(a);
  }
  return refs;
}

/** Validates the request and prices every job it would create. Never talks to a provider. */
export function planJobs(original: JobRequest) {
  const req = expandDraft(original);
  const model = getModel(req.model);
  const params = normalizeParams(model, req.params);
  const refIds = req.refs ?? [];
  const refs = loadRefs(refIds);
  checkRefs(model, refs);
  model.validate?.(params, refs);
  const prompts = (req.prompts ?? []).map((p) => p.trim()).filter(Boolean);
  if (!prompts.length && !model.noPrompt) throw new Error(model.kind === "audio" ? "Type the text to speak first" : "Write a prompt first");
  const count = Math.min(Math.max(Math.round(req.count ?? 1), 1), 20);
  const hasSeed = model.params.some((s) => s.key === "seed");

  const jobs: { prompt: string; params: Params }[] = [];
  for (const prompt of prompts.length ? prompts : [""]) {
    for (let i = 0; i < count; i++) {
      const p = { ...params };
      if (hasSeed && req.vary_seed && i > 0) p.seed = crypto.randomInt(1, 2 ** 31 - 1);
      jobs.push({ prompt, params: p });
    }
  }
  if (req.draftTaskId) for (const j of jobs) j.params.draft_task_id = req.draftTaskId;
  const longest = prompts.reduce((a, b) => (b.length > a.length ? b : a), "");
  const estimate = model.estimate(params, refs, longest);
  return { model, params, refIds, refs, jobs, estimate, total: estimate.usd * jobs.length };
}

/**
 * Creates queued jobs. `confirmedTotal` must be the total the owner saw and approved in the UI (or MCP);
 * nothing is created if the price changed or the monthly cap would be exceeded.
 */
export function createJobs(req: JobRequest & { confirmedTotal: number }) {
  const plan = planJobs(req);
  const parentId = req.draft_of ?? req.parent_id ?? null;
  if (!(typeof req.confirmedTotal === "number" && req.confirmedTotal + 1e-6 >= plan.total)) {
    throw new Error(`Price confirmation mismatch: this request costs $${plan.total.toFixed(3)}. Re-check the estimate and confirm again.`);
  }
  assertWithinCap(plan.total);
  const batchId = plan.jobs.length > 1 ? crypto.randomUUID() : null;
  const created: JobRow[] = [];
  const insert = db.prepare(
    `INSERT INTO jobs (id, batch_id, model, prompt, brief, params, refs, status, provider, cost_estimate, parent_id, created_at, month)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)`,
  );
  const brief = typeof req.brief === "string" && req.brief.trim() ? req.brief.trim() : null;
  for (const j of plan.jobs) {
    const id = crypto.randomUUID();
    insert.run(id, batchId, plan.model.id, j.prompt, brief && brief !== j.prompt ? brief : null, JSON.stringify(j.params), JSON.stringify(plan.refIds), plan.model.provider,
      plan.estimate.usd, parentId, now(), monthKey());
    created.push(getJob(id)!);
  }
  // Keep the reference library sorted by what was used most recently.
  for (const id of plan.refIds) db.prepare("UPDATE assets SET last_used_at = ?, hidden = 0 WHERE id = ?").run(now(), id);
  kick();
  return created;
}

export function cancelJob(id: string) {
  const job = getJob(id);
  if (!job) throw new Error("No such job");
  if (job.status !== "queued") throw new Error("Only queued jobs can be cancelled (already sent to the provider)");
  updateJob(id, { status: "cancelled", finished_at: now() });
}

// ---------------- worker ----------------

const inFlight = new Set<string>();
let timer: NodeJS.Timeout | undefined;

export async function ensureUploaded(a: AssetRow) {
  if (a.remote_url) return a;
  // Uploading is safe to repeat, so ride out a brief network blip instead of failing the job.
  let remote: string;
  try {
    remote = await uploadAsset(a);
  } catch (err) {
    if (!(err instanceof TypeError)) throw err; // fetch network errors are TypeErrors; provider refusals are not
    await new Promise((r) => setTimeout(r, 2000));
    remote = await uploadAsset(a);
  }
  db.prepare("UPDATE assets SET remote_url = ? WHERE id = ?").run(remote, a.id);
  return { ...a, remote_url: remote };
}

async function start(job: JobRow) {
  updateJob(job.id, { status: "submitting", started_at: now() });
  const model = getModel(job.model);
  const params = JSON.parse(job.params);
  const refs = loadRefs(JSON.parse(job.refs));
  for (const kind of ["image", "video", "audio"] as const) {
    refs[kind] = await Promise.all(refs[kind].map(ensureUploaded));
  }
  const call = model.build(job.prompt, params, refs);
  const { requestId, meta } = await submit(call);
  updateJob(job.id, { status: "running", provider_request_id: requestId, provider_meta: JSON.stringify(meta) });
}

async function check(job: JobRow) {
  const meta = JSON.parse(job.provider_meta ?? "{}");
  const r = await poll(job.provider, job.provider_request_id!, meta);
  if (r.state === "pending") return;
  if (r.state === "failed") {
    let error = r.error;
    // The provider could not download a reference: forget the hosted copies so the next try uploads them afresh.
    if (/could not be fetched|inaccessible/i.test(error ?? "")) {
      for (const id of JSON.parse(job.refs) as string[]) db.prepare("UPDATE assets SET remote_url = NULL WHERE id = ?").run(id);
      error = `${error} — Shai Studio will upload the references again: click Reuse. If it fails twice, one of the reference files is in a format this provider rejects (re-add it as JPG or PNG).`;
    }
    updateJob(job.id, { status: "failed", error, finished_at: now() });
    return;
  }
  updateJob(job.id, { status: "downloading" });
  const model = getModel(job.model);
  const actual = model.actualCost?.(r.result, JSON.parse(job.params), loadRefs(JSON.parse(job.refs)));
  const saved = await saveOutputs(getJob(job.id)!, r.outputs, r.result);
  updateJob(job.id, {
    status: "done",
    outputs: JSON.stringify(saved),
    cost_actual: config.mock ? 0 : (actual ?? null),
    finished_at: now(),
  });
}

async function run(job: JobRow, fn: (j: JobRow) => Promise<void>) {
  inFlight.add(job.id);
  try {
    await fn(job);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const current = getJob(job.id);
    // A failure before the provider accepted the job costs nothing; after that, keep polling on transient errors.
    if (!current?.provider_request_id) {
      const friendly = /^fetch failed$/i.test(message)
        ? "Network error before the job was sent — not charged. Click Reuse to try again."
        : message;
      updateJob(job.id, { status: "failed", error: friendly, finished_at: now() });
    } else if (current.status === "downloading") {
      updateJob(job.id, { status: "running", error: `Retrying download: ${message}` });
    } else {
      updateJob(job.id, { error: `Transient: ${message}` });
    }
  } finally {
    inFlight.delete(job.id);
  }
}

function tick() {
  const active = db.prepare("SELECT * FROM jobs WHERE status IN ('submitting', 'running', 'downloading')").all() as JobRow[];
  for (const job of active) {
    if (job.status === "running" && !inFlight.has(job.id)) run(job, check);
  }
  const free = config.concurrency - active.length;
  if (free > 0) {
    const queued = db.prepare("SELECT * FROM jobs WHERE status = 'queued' ORDER BY created_at LIMIT ?").all(free) as JobRow[];
    for (const job of queued) run(job, start);
  }
}

export function kick() {
  setImmediate(tick);
}

export function startWorker() {
  // Recover from a restart. A job that was mid-submit may or may not have reached the provider;
  // failing it (instead of resubmitting) avoids paying twice.
  db.prepare(
    "UPDATE jobs SET status = 'failed', error = 'Interrupted while submitting — check the provider dashboard before re-running' WHERE status = 'submitting' AND provider_request_id IS NULL",
  ).run();
  db.prepare("UPDATE jobs SET status = 'running' WHERE status IN ('submitting', 'downloading') AND provider_request_id IS NOT NULL").run();
  timer = setInterval(tick, config.mock ? 1000 : 4000);
  kick();
}

export function stopWorker() {
  clearInterval(timer);
}
