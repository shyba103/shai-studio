// Prompt assistant: turns the owner's brief (usually Hebrew) into an English prompt written for the selected
// model, looking at the reference images when there are any. Runs on an LLM through fal (same FAL_KEY).
import crypto from "node:crypto";
import { assertWithinCap } from "./budget.ts";
import { config, secret } from "./config.ts";
import { db, monthKey, now } from "./db.ts";
import { ensureUploaded, loadRefs } from "./jobs.ts";
import { getModel, normalizeParams, type ModelDef, type Params, type Refs } from "./models.ts";
import { falRun, geminiText } from "./providers.ts";

export const ASSIST_MODEL = "anthropic/claude-sonnet-5";
/** Upper bound used for the cap check; the real cost (usually well under a cent) is recorded afterwards. */
export const ASSIST_MAX_USD = 0.05;

const GUIDES: Record<string, string> = {
  seedance: `Seedance (ByteDance) video prompt rules:
- One flowing paragraph for a single shot; for longer clips use time-coded beats ("0–3s: …", "3–7s: …") that fit the clip length.
- Order: subject + action, then environment, then camera (shot size, movement, lens feel), then lighting / style, then sound.
- It generates audio: describe ambience, music mood, and any spoken line in quotes with the language it is spoken in.
- Refer to reference files exactly by their labels (e.g. @Image 1, @Video 1, @Audio 1) and say what each one provides
  (identity, wardrobe, layout, motion, voice). In first-frame / first-last-frame mode do not use @ labels; describe the motion that starts from the frame.
- Keep it concrete and physical; avoid vague words like "epic" or "stunning". State what must stay consistent.`,
  kling: `Kling video prompt rules:
- The start frame already defines the look: describe only what changes — subject motion, camera move, pacing, and the end state.
- 2–4 sentences. Name the camera move explicitly (slow push-in, orbit left, handheld follow, static).
- If there is an end frame, describe the transition that leads into it.
- It can generate audio: add a short line about ambience or dialogue if useful.`,
  minimax: `MiniMax H3 video prompt rules:
- Clear subject + action + camera direction + mood, in 2–5 sentences. Camera commands in plain words (pan left, tilt up, dolly in, tracking shot).
- It generates native audio with lip-sync: put spoken lines in quotes and name the language.
- With a start frame, describe the motion from that frame; in reference mode, say what each reference is used for.`,
  image: `Image prompt rules:
- Describe subject, setting, composition and framing, lighting, lens / depth of field, colour palette, and style or medium.
- Put any text that must appear in the image in double quotes, exactly as it should be written (keep Hebrew text in Hebrew).
- When reference images are supplied, say precisely what to keep from each and what to change.
- 3–6 sentences, concrete and visual. No keyword soup.`,
  upscale: "",
};

function guideFor(model: ModelDef) {
  if (model.id.startsWith("seedance")) return GUIDES.seedance;
  if (model.id.startsWith("kling")) return GUIDES.kling;
  if (model.id.startsWith("minimax")) return GUIDES.minimax;
  return model.kind === "image" ? GUIDES.image : GUIDES.seedance;
}

function refSummary(model: ModelDef, params: Params, refs: Refs) {
  const frames = model.frames === "always" || params.image_role === "first_last" ? 2 : params.image_role === "first_frame" ? 1 : 0;
  const lines: string[] = [];
  refs.image.forEach((a, i) => lines.push(frames && i < frames ? (i === 0 ? "Start frame (image)" : "End frame (image)") : `@Image ${i + 1}`));
  refs.video.forEach((a, i) => lines.push(`@Video ${i + 1}${a.duration ? ` (${a.duration}s)` : ""}`));
  refs.audio.forEach((a, i) => lines.push(`@Audio ${i + 1}${a.duration ? ` (${a.duration}s)` : ""}`));
  return lines;
}

export async function assistPrompt(req: { model: string; params?: Params; refs?: string[]; text: string }) {
  const brief = String(req.text ?? "").trim();
  if (!brief) throw new Error("Write what you want first (Hebrew is fine)");
  const model = getModel(req.model);
  if (model.noPrompt) throw new Error("This model doesn't use a prompt");
  if (model.kind === "audio") throw new Error("Voice models speak your text exactly as written — type it in the language you want to hear");
  const params = normalizeParams(model, req.params);
  const refs = loadRefs(req.refs ?? []);
  assertWithinCap(ASSIST_MAX_USD);

  const settings = Object.entries(params)
    .filter(([k, v]) => v != null && !["seed", "draft", "content_filter", "prompt_expansion"].includes(k))
    .map(([k, v]) => `${k}: ${v}`)
    .join(", ");
  const labels = refSummary(model, params, refs);
  const system = `You write production-ready prompts for AI ${model.kind} generation models.
Target model: ${model.label}. Settings: ${settings || "defaults"}.
${labels.length ? `Reference files attached by the user, in order: ${labels.join("; ")}. The images are shown to you below in that order.` : "No reference files."}

${guideFor(model)}

Task: turn the user's brief (often in Hebrew) into the best English prompt for this model.
- Stay faithful to what they asked for; add only the cinematic / visual detail needed to make it specific. Do not invent brands, people, or story beats.
- Respect the clip length and aspect ratio in the settings.
- If the brief is already a good English prompt, tighten it rather than rewriting it.
- Output only the prompt text — no preamble, no quotes around it, no markdown, no explanations.`;

  // With a Gemini key the assistant runs straight on Google (cheapest, no middleman); otherwise through fal.
  const viaGoogle = !config.mock && Boolean(secret("GEMINI_API_KEY"));
  let result: any;
  if (config.mock) {
    result = { output: `[MOCK EN PROMPT for ${model.id}] ${brief}`, usage: { cost: 0 } };
  } else if (viaGoogle) {
    result = await geminiText(system, brief, refs.image.slice(0, 6));
  } else {
    // Let the model see the reference images (already hosted for generation anyway).
    const images = (await Promise.all(refs.image.slice(0, 6).map(ensureUploaded))).map((a) => a.remote_url!);
    const input: Record<string, unknown> = { model: ASSIST_MODEL, system_prompt: system, prompt: brief, temperature: 0.7, max_tokens: 1200 };
    result = await falRun(images.length ? "openrouter/router/vision" : "openrouter/router", images.length ? { ...input, image_urls: images } : input);
  }

  const prompt = String(result?.output ?? "").trim();
  if (!prompt) throw new Error(result?.error ? `Prompt assistant failed: ${result.error}` : "Prompt assistant returned nothing");
  const cost = typeof result?.usage?.cost === "number" ? result.usage.cost : 0.01;

  // Recorded as a (hidden) job so the monthly spend and cap stay complete.
  db.prepare(
    `INSERT INTO jobs (id, model, prompt, params, refs, status, provider, cost_estimate, cost_actual, outputs, created_at, started_at, finished_at, month)
     VALUES (?, 'prompt-assistant', ?, ?, '[]', 'done', ?, ?, ?, '[]', ?, ?, ?, ?)`,
  ).run(crypto.randomUUID(), brief, viaGoogle ? "gemini" : "fal", JSON.stringify({ for: model.id }), cost, cost, now(), now(), now(), monthKey());
  return { prompt, cost };
}
