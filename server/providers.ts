import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { config, dashscopeBase, secret, type SecretName } from "./config.ts";
import type { AssetRow } from "./db.ts";
import type { ProviderCall } from "./models.ts";

export type Output = { url: string; kind: "image" | "video" | "audio" };
export type PollResult =
  | { state: "pending" }
  | { state: "done"; outputs: Output[]; result: any }
  | { state: "failed"; error: string; result?: any };
export type Submitted = { requestId: string; meta: Record<string, unknown> };

export class ProviderError extends Error {}

function requireKey(name: SecretName) {
  const key = secret(name);
  if (!key) throw new ProviderError(`${name} is not set — paste it into ~/Studio/.env`);
  return key;
}

async function readJson(res: Response) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text.slice(0, 500) };
  }
}

function errorMessage(status: number, data: any) {
  const detail = data?.error?.message ?? data?.error?.code ?? data?.detail ?? data?.message ?? data?.raw;
  const text = typeof detail === "string" ? detail : JSON.stringify(detail);
  return `HTTP ${status}${text ? `: ${text}` : ""}`;
}

// ---------------- fal ----------------

const FAL_QUEUE = "https://queue.fal.run";
const FAL_REST = "https://rest.fal.ai";

const falHeaders = () => ({ Authorization: `Key ${requireKey("FAL_KEY")}`, "Content-Type": "application/json" });

/** Uploads a local file to fal storage and returns a public URL any provider can fetch. */
// Seedance (ModelArk, EvoLink, fal) rejects reference images under 300 px a side, and EvoLink reports it as
// "input media URL could not be fetched". Small images (logos, icons) are enlarged on upload so the
// shortest side is 512 px; the original file in the library is left untouched. macOS only (uses sips).
const MIN_SIDE = 300, TARGET_SIDE = 512;
export function uploadBytes(asset: AssetRow): Buffer {
  const w = asset.width ?? 0, h = asset.height ?? 0;
  if (asset.kind !== "image" || !w || !h || Math.min(w, h) >= MIN_SIDE || process.platform !== "darwin") {
    return fs.readFileSync(asset.path);
  }
  const k = TARGET_SIDE / Math.min(w, h);
  const out = path.join(os.tmpdir(), `studio-up-${asset.sha256.slice(0, 16)}${path.extname(asset.path).toLowerCase()}`);
  try {
    execFileSync("sips", ["-z", String(Math.round(h * k)), String(Math.round(w * k)), asset.path, "--out", out], { stdio: "ignore" });
    const buf = fs.readFileSync(out);
    fs.rmSync(out, { force: true });
    return buf;
  } catch {
    return fs.readFileSync(asset.path);
  }
}

export async function falUpload(asset: AssetRow): Promise<string> {
  if (asset.bytes > 90 * 1024 * 1024) throw new ProviderError(`${asset.name} is over 90 MB — trim it before using as a reference`);
  const init = await fetch(`${FAL_REST}/storage/upload/initiate?storage_type=fal-cdn-v3`, {
    method: "POST",
    headers: falHeaders(),
    // Plain ASCII name: some providers fail to fetch URLs with spaces, brackets or Hebrew letters in them.
    body: JSON.stringify({ content_type: asset.mime, file_name: `${asset.sha256.slice(0, 16)}${path.extname(asset.path).toLowerCase()}` }),
  });
  const data = await readJson(init);
  if (!init.ok) {
    const msg = errorMessage(init.status, data);
    if (/exhausted balance|user is locked/i.test(msg)) {
      throw new ProviderError("Your fal balance is empty — top up at fal.ai/dashboard/billing. Reference files are hosted through fal, so this blocks every model that uses references (not charged).");
    }
    throw new ProviderError(`fal upload init failed: ${msg}`);
  }
  const put = await fetch(data.upload_url, {
    method: "PUT",
    headers: { "Content-Type": asset.mime },
    body: uploadBytes(asset),
  });
  if (!put.ok) throw new ProviderError(`fal upload failed: HTTP ${put.status}`);
  return data.file_url;
}

/** Synchronous fal call for fast endpoints (LLMs). Returns the endpoint's JSON output. */
export async function falRun(endpoint: string, input: Record<string, unknown>): Promise<any> {
  const res = await fetch(`https://fal.run/${endpoint}`, { method: "POST", headers: falHeaders(), body: JSON.stringify(input) });
  const data = await readJson(res);
  if (!res.ok) {
    const msg = errorMessage(res.status, data);
    if (/exhausted balance|user is locked/i.test(msg)) throw new ProviderError("Your fal balance is empty — top up at fal.ai/dashboard/billing.");
    throw new ProviderError(`fal: ${msg}`);
  }
  return data;
}

async function falSubmit(endpoint: string, input: Record<string, unknown>): Promise<Submitted> {
  const res = await fetch(`${FAL_QUEUE}/${endpoint}`, { method: "POST", headers: falHeaders(), body: JSON.stringify(input) });
  const data = await readJson(res);
  if (!res.ok) {
    const msg = errorMessage(res.status, data);
    if (/exhausted balance|user is locked/i.test(msg)) throw new ProviderError("Your fal balance is empty — top up at fal.ai/dashboard/billing (not charged).");
    throw new ProviderError(`fal rejected the request: ${msg}`);
  }
  return { requestId: data.request_id, meta: { endpoint, status_url: data.status_url, response_url: data.response_url } };
}

async function falPoll(meta: Record<string, any>): Promise<PollResult> {
  const res = await fetch(meta.status_url, { headers: falHeaders() });
  const status = await readJson(res);
  if (!res.ok) return { state: "failed", error: `fal status: ${errorMessage(res.status, status)}` };
  if (status.status !== "COMPLETED") return { state: "pending" };
  const out = await fetch(meta.response_url, { headers: falHeaders() });
  const result = await readJson(out);
  if (!out.ok) {
    const msg = errorMessage(out.status, result);
    const hint = /likenesses of real people|real person/i.test(msg)
      ? "fal blocks realistic faces in Seedance references (not charged). Switch the model to \"Seedance 2.5 · EvoLink (human references)\", or use Kling v3 Pro / MiniMax H3."
      : msg;
    return { state: "failed", error: `fal: ${hint}`, result };
  }
  const outputs = falOutputs(result);
  if (!outputs.length) return { state: "failed", error: "fal returned no output files", result };
  return { state: "done", outputs, result };
}

function falOutputs(result: any): Output[] {
  const out: Output[] = [];
  if (result?.video?.url) out.push({ url: result.video.url, kind: "video" });
  for (const img of result?.images ?? []) if (img?.url) out.push({ url: img.url, kind: "image" });
  if (result?.image?.url) out.push({ url: result.image.url, kind: "image" });
  if (result?.audio?.url) out.push({ url: result.audio.url, kind: "audio" });
  return out;
}

// ---------------- Google Gemini API (Nano Banana 3), direct ----------------
// generateContent answers in one call, so the result is kept in memory until the worker's first poll.

const geminiResults = new Map<string, PollResult>();

async function geminiRun(call: Extract<ProviderCall, { provider: "gemini" }>): Promise<Submitted> {
  const key = requireKey("GEMINI_API_KEY");
  const parts: Record<string, unknown>[] = [{ text: call.prompt }];
  for (const img of call.images) parts.push({ inline_data: { mime_type: img.mime, data: uploadBytes(img.asset).toString("base64") } });
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${call.model}:generateContent`, {
    method: "POST",
    headers: { "x-goog-api-key": key, "Content-Type": "application/json" },
    body: JSON.stringify({ contents: [{ role: "user", parts }], generationConfig: call.generationConfig }),
  });
  const data = await readJson(res);
  if (!res.ok) {
    const msg = `HTTP ${res.status}: ${data?.error?.message ?? data?.raw ?? ""}`;
    const hint = /billing|free tier|quota|RESOURCE_EXHAUSTED|limit: 0/i.test(msg)
      ? " — Nano Banana 3 has no free tier. Turn on billing for this key's project in Google AI Studio (not charged)."
      : /API key not valid|API_KEY_INVALID|PERMISSION_DENIED/i.test(msg)
        ? " — the Gemini API key was refused. Check it under Keys."
        : "";
    throw new ProviderError(`Google rejected the request: ${msg}${hint}`);
  }
  const outputs: Output[] = [];
  for (const cand of data?.candidates ?? []) {
    for (const part of cand?.content?.parts ?? []) {
      const inline = part.inlineData ?? part.inline_data;
      if (inline?.data) outputs.push({ url: `data:${inline.mimeType ?? inline.mime_type ?? "image/png"};base64,${inline.data}`, kind: "image" });
    }
  }
  // Keep the bookkeeping, not the image bytes, in the job's record.
  const result = { modelVersion: data?.modelVersion, usageMetadata: data?.usageMetadata, finishReason: data?.candidates?.[0]?.finishReason, promptFeedback: data?.promptFeedback };
  const requestId = `gemini-${crypto.randomUUID()}`;
  if (outputs.length) {
    geminiResults.set(requestId, { state: "done", outputs, result });
  } else {
    const why = data?.promptFeedback?.blockReason ?? data?.candidates?.[0]?.finishReason ?? "no image returned";
    const text = (data?.candidates?.[0]?.content?.parts ?? []).map((x: any) => x.text).filter(Boolean).join(" ").slice(0, 300);
    geminiResults.set(requestId, { state: "failed", error: `Google returned no image (${why})${text ? `: ${text}` : ""}. Rephrase the prompt or change the reference.`, result });
  }
  return { requestId, meta: { model: call.model } };
}

/**
 * Text answer from Gemini (prompt assistant). Images go inline. Returns { output, usage: { cost } }.
 * Priced at Gemini Flash list rates ($0.30 / M in, $2.50 / M out incl. thinking) — an estimate, usually under a cent.
 */
export async function geminiText(system: string, text: string, images: AssetRow[]) {
  const key = requireKey("GEMINI_API_KEY");
  const parts: Record<string, unknown>[] = [{ text }];
  for (const a of images) parts.push({ inline_data: { mime_type: a.mime, data: uploadBytes(a).toString("base64") } });
  const res = await fetch("https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest:generateContent", {
    method: "POST",
    headers: { "x-goog-api-key": key, "Content-Type": "application/json" },
    body: JSON.stringify({
      system_instruction: { parts: [{ text: system }] },
      contents: [{ role: "user", parts }],
      generationConfig: { temperature: 0.7, maxOutputTokens: 4096 },
    }),
  });
  const data = await readJson(res);
  if (!res.ok) throw new ProviderError(`Prompt assistant (Google): HTTP ${res.status}: ${data?.error?.message ?? data?.raw ?? ""}`);
  const output = (data?.candidates?.[0]?.content?.parts ?? []).filter((p: any) => p.text && !p.thought).map((p: any) => p.text).join("").trim();
  const u = data?.usageMetadata ?? {};
  const cost = ((u.promptTokenCount ?? 0) * 0.3 + ((u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0)) * 2.5) / 1e6;
  return { output, usage: { cost }, error: output ? undefined : data?.candidates?.[0]?.finishReason ?? "empty answer" };
}

function geminiPoll(requestId: string): PollResult {
  const r = geminiResults.get(requestId);
  if (!r) return { state: "failed", error: "The result was lost when Shai Studio restarted during this job. Click Reuse to make it again." };
  geminiResults.delete(requestId);
  return r;
}

// ---------------- Black Forest Labs (FLUX 3.1 Video), direct ----------------

const bflHeaders = () => ({ "x-key": requireKey("BFL_API_KEY"), "Content-Type": "application/json" });

async function bflSubmit(endpoint: string, body: Record<string, unknown>): Promise<Submitted> {
  const res = await fetch(`https://api.bfl.ai/v1/${endpoint}`, { method: "POST", headers: bflHeaders(), body: JSON.stringify(body) });
  const data = await readJson(res);
  if (!res.ok || !data?.id || !data?.polling_url) {
    const detail = typeof data?.detail === "string" ? data.detail : JSON.stringify(data?.detail ?? data?.raw ?? data);
    const hint = res.status === 402 ? " — your BFL credits are used up (not charged). Top up at dashboard.bfl.ai."
      : res.status === 401 || res.status === 403 ? " — the BFL API key was refused. Check it under Keys."
      : res.status === 429 ? " — BFL is limiting how many jobs run at once. Wait a moment and click Reuse." : "";
    throw new ProviderError(`BFL rejected the request: HTTP ${res.status}: ${detail}${hint}`);
  }
  return { requestId: data.id, meta: { polling_url: data.polling_url } };
}

async function bflPoll(meta: Record<string, any>): Promise<PollResult> {
  const res = await fetch(meta.polling_url, { headers: bflHeaders() });
  const data = await readJson(res);
  const status = data?.status;
  if (status === "Ready") {
    const sample = data?.result?.sample;
    if (!sample) return { state: "failed", error: "BFL finished without a video URL", result: data };
    return { state: "done", outputs: [{ url: sample, kind: "video" }], result: { status, id: data.id } };
  }
  if (status === "Request Moderated" || status === "Content Moderated") {
    return { state: "failed", error: `BFL blocked this (${status}). Rephrase the prompt or change the references.`, result: data };
  }
  if (status === "Error" || status === "Task not found") {
    return { state: "failed", error: `BFL: ${status}${data?.result?.error ?? data?.details ? ` — ${JSON.stringify(data.result?.error ?? data.details)}` : ""}`, result: data };
  }
  if (!res.ok && res.status !== 503) return { state: "failed", error: `BFL status: HTTP ${res.status}`, result: data };
  return { state: "pending" };
}

// ---------------- Alibaba Model Studio (DashScope) — HappyWan, direct from Alibaba ----------------

const dashHeaders = () => ({ Authorization: `Bearer ${requireKey("DASHSCOPE_API_KEY")}`, "Content-Type": "application/json" });

async function dashSubmit(body: Record<string, unknown>): Promise<Submitted> {
  const res = await fetch(`${dashscopeBase()}/api/v1/services/aigc/video-generation/video-synthesis`, {
    method: "POST",
    headers: { ...dashHeaders(), "X-DashScope-Async": "enable" },
    body: JSON.stringify(body),
  });
  const data = await readJson(res);
  const taskId = data?.output?.task_id;
  if (!res.ok || !taskId) {
    const msg = `HTTP ${res.status}: ${data?.code ?? ""} ${data?.message ?? data?.raw ?? ""}`.trim();
    const hint = /Arrearage|overdue|balance/i.test(msg)
      ? " — your Alibaba Cloud account has no balance or an unpaid bill (not charged). Top up in the Alibaba Cloud console."
      : /InvalidApiKey|Unauthorized|401/i.test(msg)
        ? " — the Alibaba API key was refused. Check it under Keys, and that the workspace URL is from the same region as the key."
        : /Model\.AccessDenied|not.*activat|AccessDenied/i.test(msg)
          ? " — HappyWan is not enabled for this workspace yet. Open Model Studio → Models → HappyWan and activate it."
          : "";
    throw new ProviderError(`Alibaba rejected the request: ${msg}${hint}`);
  }
  return { requestId: taskId, meta: { model: body.model } };
}

async function dashPoll(requestId: string): Promise<PollResult> {
  const res = await fetch(`${dashscopeBase()}/api/v1/tasks/${encodeURIComponent(requestId)}`, { headers: dashHeaders() });
  const data = await readJson(res);
  if (!res.ok) return { state: "failed", error: `Alibaba status: HTTP ${res.status} ${data?.message ?? ""}` };
  const status = data?.output?.task_status;
  if (status === "SUCCEEDED") {
    const url = data.output.video_url;
    if (!url) return { state: "failed", error: "Alibaba finished without a video URL", result: data };
    return { state: "done", outputs: [{ url, kind: "video" }], result: data };
  }
  if (status === "FAILED" || status === "CANCELED" || status === "UNKNOWN") {
    return { state: "failed", error: `Alibaba: ${data.output.code ?? status} ${data.output.message ?? ""} (failed tasks are not charged)`.trim(), result: data };
  }
  return { state: "pending" };
}

// ---------------- BytePlus ModelArk ----------------

const arkHeaders = () => ({ Authorization: `Bearer ${requireKey("ARK_API_KEY")}`, "Content-Type": "application/json" });

async function arkSubmit(body: Record<string, unknown>): Promise<Submitted> {
  const res = await fetch(`${config.arkBaseUrl}/contents/generations/tasks`, {
    method: "POST",
    headers: arkHeaders(),
    body: JSON.stringify({ model: config.arkSeedanceModel, ...body }),
  });
  const data = await readJson(res);
  if (!res.ok || !data.id) {
    const msg = errorMessage(res.status, data);
    // Seedance refuses realistic human faces in references unless they come from ModelArk itself (trusted outputs)
    // or from the paid authorized-portrait library. Nothing is charged for a rejected request.
    const hint = /real person|real human|face/i.test(msg)
      ? " — ModelArk blocks realistic faces in reference images (not charged). Switch the model to \"Seedance 2.5 · EvoLink (human references)\", which accepts them, or use Kling v3 Pro / MiniMax H3."
      : "";
    const activation = /has not activated the model/i.test(msg)
      ? " — this model is not switched on in your ModelArk account yet (not charged). Console → Model activation → Media → Activate."
      : "";
    throw new ProviderError(`ModelArk rejected the request: ${msg}${hint}${activation}`);
  }
  return { requestId: data.id, meta: { model: body.model ?? config.arkSeedanceModel } };
}

async function arkPoll(requestId: string): Promise<PollResult> {
  const res = await fetch(`${config.arkBaseUrl}/contents/generations/tasks/${encodeURIComponent(requestId)}`, { headers: arkHeaders() });
  const data = await readJson(res);
  if (!res.ok) return { state: "failed", error: `ModelArk status: ${errorMessage(res.status, data)}` };
  switch (String(data.status).toLowerCase()) {
    case "succeeded": {
      const videoUrl = data.content?.video_url;
      if (!videoUrl) return { state: "failed", error: "ModelArk succeeded without a video_url", result: data };
      return { state: "done", outputs: [{ url: videoUrl, kind: "video" }], result: data };
    }
    case "failed":
    case "cancelled":
    case "canceled":
    case "expired":
      return { state: "failed", error: data.error?.message ?? `ModelArk task ${data.status}`, result: data };
    default:
      return { state: "pending" };
  }
}

// ---------------- EvoLink (Seedance reseller; tried for shots with human references) ----------------

const EVOLINK = "https://api.evolink.ai/v1";
const evolinkHeaders = () => ({ Authorization: `Bearer ${requireKey("EVOLINK_API_KEY")}`, "Content-Type": "application/json" });
const FACE_HINT = "this provider also refused the human reference (not charged). Use Kling v3 Pro or MiniMax H3 for this shot.";

async function evolinkSubmit(body: Record<string, unknown>): Promise<Submitted> {
  const res = await fetch(`${EVOLINK}/videos/generations`, { method: "POST", headers: evolinkHeaders(), body: JSON.stringify(body) });
  const data = await readJson(res);
  if (!res.ok || !data.id) {
    const msg = errorMessage(res.status, data);
    const balance = msg.match(/Account balance: [^;]+; this request is estimated at [^(]+\(≈\$[\d.]+\)/);
    if (res.status === 402 || /insufficient account balance/i.test(msg)) {
      throw new ProviderError(`Your EvoLink balance is too low for this request (not charged). ${balance ? `${balance[0]}. ` : ""}Top up at evolink.ai/dashboard/credits, then click Reuse.`);
    }
    throw new ProviderError(`EvoLink rejected the request: ${msg}${/real person|real human|likeness|face/i.test(msg) ? ` — ${FACE_HINT}` : ""}`);
  }
  return { requestId: data.id, meta: { model: body.model } };
}

/** The docs don't pin down where result URLs live, so accept the known shapes and fall back to any media URL. */
function evolinkVideoUrl(data: any): string | undefined {
  const direct = data?.results?.[0] ?? data?.result?.video_url ?? data?.result?.url ?? data?.video_url ?? data?.data?.video_url;
  if (typeof direct === "string") return direct;
  if (typeof direct?.url === "string") return direct.url;
  const found = JSON.stringify(data).match(/https?:[^"\\]+\.(?:mp4|mov)[^"\\]*/);
  return found?.[0];
}

async function evolinkPoll(requestId: string): Promise<PollResult> {
  const res = await fetch(`${EVOLINK}/tasks/${encodeURIComponent(requestId)}`, { headers: evolinkHeaders() });
  const data = await readJson(res);
  if (!res.ok) return { state: "failed", error: `EvoLink status: ${errorMessage(res.status, data)}` };
  if (data.status === "completed") {
    const videoUrl = evolinkVideoUrl(data);
    if (!videoUrl) return { state: "failed", error: "EvoLink finished without a video URL", result: data };
    return { state: "done", outputs: [{ url: videoUrl, kind: "video" }], result: data };
  }
  if (data.status === "failed") {
    const msg = data.error?.message ?? data.error?.code ?? "EvoLink task failed";
    return { state: "failed", error: `EvoLink: ${msg}${/real person|real human|likeness|face/i.test(String(msg)) ? ` — ${FACE_HINT}` : ""}`, result: data };
  }
  return { state: "pending" };
}

// ---------------- mock (STUDIO_MOCK=1: exercises the whole pipeline without network or cost) ----------------

const mockStarted = new Map<string, number>();

function mockSubmit(call: ProviderCall): Submitted {
  const requestId = `mock-${Math.random().toString(36).slice(2, 10)}`;
  mockStarted.set(requestId, Date.now());
  return { requestId, meta: { mock: true, call } };
}

function mockPoll(requestId: string, meta: any): PollResult {
  const started = mockStarted.get(requestId) ?? 0;
  if (Date.now() - started < 3000) return { state: "pending" };
  const endpoint: string = meta.call?.endpoint ?? (meta.call?.provider === "gemini" ? "image" : "modelark");
  const kind = /tts/.test(endpoint) ? "audio" : /video|seedance|kling|topaz|modelark|lipsync/.test(endpoint) ? "video" : "image";
  return { state: "done", outputs: [{ url: `mock:${kind}`, kind }], result: { mock: true, usage: { total_tokens: 100000 } } };
}

// ---------------- dispatch ----------------

export async function uploadAsset(asset: AssetRow) {
  if (config.mock) return `https://mock.invalid/${asset.sha256}`;
  return falUpload(asset);
}

export async function submit(call: ProviderCall): Promise<Submitted> {
  if (config.mock) return mockSubmit(call);
  if (call.provider === "fal") return falSubmit(call.endpoint, call.input);
  if (call.provider === "dashscope") return dashSubmit(call.body);
  if (call.provider === "gemini") return geminiRun(call);
  if (call.provider === "bfl") return bflSubmit(call.endpoint, call.body);
  return call.provider === "evolink" ? evolinkSubmit(call.body) : arkSubmit(call.body);
}

export async function poll(provider: string, requestId: string, meta: Record<string, unknown>): Promise<PollResult> {
  if (config.mock || meta.mock) return mockPoll(requestId, meta);
  if (provider === "fal") return falPoll(meta);
  if (provider === "dashscope") return dashPoll(requestId);
  if (provider === "gemini") return geminiPoll(requestId);
  if (provider === "bfl") return bflPoll(meta);
  return provider === "evolink" ? evolinkPoll(requestId) : arkPoll(requestId);
}

/** Free health check: asks fal for an upload slot (nothing is uploaded or billed). */
export async function checkFal(): Promise<{ ok: boolean; message: string }> {
  try {
    const res = await fetch(`${FAL_REST}/storage/upload/initiate?storage_type=fal-cdn-v3`, {
      method: "POST",
      headers: falHeaders(),
      body: JSON.stringify({ content_type: "text/plain", file_name: "health-check.txt" }),
    });
    if (res.ok) return { ok: true, message: "fal is reachable and the account is active" };
    return { ok: false, message: errorMessage(res.status, await readJson(res)) };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}

// ---------------- balances (shown in the top bar) ----------------

export type Balance = { provider: string; label: string; usd: number | null; note?: string; topUpUrl: string };
const EVOLINK_CREDITS_PER_USD = 68; // EvoLink quotes e.g. "116.38 Credits (≈$1.71)"
let balanceCache: { at: number; data: Balance[] } | null = null;

async function evolinkBalance(): Promise<Balance> {
  const base = { provider: "evolink", label: "EvoLink", topUpUrl: "https://evolink.ai/dashboard/credits" };
  try {
    const res = await fetch(`${EVOLINK}/credits`, { headers: evolinkHeaders() });
    const data = await readJson(res);
    const credits = data?.data?.user?.remaining_credits;
    if (!res.ok || typeof credits !== "number") return { ...base, usd: null, note: errorMessage(res.status, data) };
    return { ...base, usd: credits / EVOLINK_CREDITS_PER_USD };
  } catch (err) {
    return { ...base, usd: null, note: err instanceof Error ? err.message : String(err) };
  }
}

async function falBalance(): Promise<Balance> {
  const base = { provider: "fal", label: "fal", topUpUrl: "https://fal.ai/dashboard/billing" };
  try {
    // The balance endpoint needs an Admin-scope key; an optional FAL_ADMIN_KEY is used only for this read.
    const key = secret("FAL_ADMIN_KEY") || requireKey("FAL_KEY");
    const res = await fetch("https://api.fal.ai/v1/account/billing?expand=credits", { headers: { Authorization: `Key ${key}` } });
    const data = await readJson(res);
    const balance = data?.credits?.current_balance;
    if (res.ok && typeof balance === "number") return { ...base, usd: balance };
    // fal only reports the balance to keys with the Admin scope.
    return { ...base, usd: null, note: res.status === 401 || res.status === 403 ? "to show the fal balance, add an Admin-scope key as FAL_ADMIN_KEY in ~/Studio/.env" : errorMessage(res.status, data) };
  } catch (err) {
    return { ...base, usd: null, note: err instanceof Error ? err.message : String(err) };
  }
}

/** Live provider balances where the provider exposes them; cached briefly so the UI can poll. */
export async function balances(force = false): Promise<Balance[]> {
  if (!force && balanceCache && Date.now() - balanceCache.at < 60_000) return balanceCache.data;
  const out: Balance[] = [];
  if (config.mock) {
    out.push({ provider: "fal", label: "fal", usd: 42.5, topUpUrl: "https://fal.ai/dashboard/billing" });
    out.push({ provider: "evolink", label: "EvoLink", usd: 1.71, topUpUrl: "https://evolink.ai/dashboard/credits" });
  } else {
    if (secret("FAL_KEY")) out.push(await falBalance());
    if (secret("EVOLINK_API_KEY")) out.push(await evolinkBalance());
  }
  // ModelArk has no balance endpoint for inference API keys; link straight to its billing page.
  if (config.mock || secret("ARK_API_KEY")) {
    out.push({ provider: "modelark", label: "ModelArk", usd: null, note: "balance is only shown in the BytePlus console", topUpUrl: "https://console.byteplus.com/finance/saving-plan" });
  }
  balanceCache = { at: Date.now(), data: out };
  return out;
}

export function keyStatus() {
  return {
    fal: Boolean(secret("FAL_KEY")),
    modelark: Boolean(secret("ARK_API_KEY")),
    evolink: Boolean(secret("EVOLINK_API_KEY")),
    dashscope: Boolean(secret("DASHSCOPE_API_KEY")),
    dashscope_url: Boolean(secret("DASHSCOPE_BASE_URL")),
    gemini: Boolean(secret("GEMINI_API_KEY")),
    bfl: Boolean(secret("BFL_API_KEY")),
  };
}
