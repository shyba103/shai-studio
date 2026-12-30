import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssetRow } from "../server/db.ts";
import { checkRefs, getModel, normalizeParams, type Refs } from "../server/models.ts";

const asset = (kind: AssetRow["kind"], extra: Partial<AssetRow> = {}): AssetRow => ({
  id: `${kind}-id`, sha256: "x", kind, mime: `${kind}/x`, name: `${kind}.bin`, path: "/tmp/x", bytes: 1,
  width: null, height: null, duration: null, remote_url: `https://cdn.test/${kind}`, created_at: "", ...extra,
});
const refs = (r: Partial<Refs> = {}): Refs => ({ image: [], video: [], audio: [], ...r });
const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 0.005, `${a} ≈ ${b}`);

test("Seedance 2.5 ModelArk 1080p 9:16 costs $11.70 per M tokens", () => {
  const m = getModel("seedance-2.5");
  const p = normalizeParams(m, {});
  assert.equal(p.resolution, "1080p");
  // Real job: 1080 × 1920 × 121 frames / 1024 = 245,025 tokens × $11.70/M
  close(m.estimate(p, refs()).usd, (245025 * 11.7) / 1e6);
});

test("Seedance 720p uses 1248×704 frames", () => {
  const m = getModel("seedance-2.5");
  const est = m.estimate(normalizeParams(m, { resolution: "720p", ratio: "16:9", duration: 5 }), refs());
  close(est.usd, ((1248 * 704 * 121) / 1024 * 10.7) / 1e6);
});

test("Seedance with a reference video bills input seconds at the video rate", () => {
  const m = getModel("seedance-2.5");
  const p = normalizeParams(m, { duration: 5 });
  const est = m.estimate(p, refs({ video: [asset("video", { duration: 10 })] }));
  close(est.usd, (((1080 * 1920 * 121) / 1024 + 48600 * 10) * 7.0) / 1e6);
});

test("ModelArk actual cost comes from token usage", () => {
  const m = getModel("seedance-2.5");
  const p = normalizeParams(m, {});
  close(m.actualCost!({ usage: { completion_tokens: 245025 } }, p, refs())!, 2.8668);
});

test("ModelArk request uses omni reference roles", () => {
  const m = getModel("seedance-2.5");
  const call = m.build("hi @Image 1", normalizeParams(m, {}), refs({ image: [asset("image")], audio: [asset("audio")] }));
  assert.equal(call.provider, "modelark");
  const content = (call as any).body.content;
  assert.deepEqual(content.map((c: any) => c.role ?? c.type), ["text", "reference_image", "reference_audio"]);
  assert.equal((call as any).body.watermark, false);
});

test("Seedance first/last frame mode validates and maps roles", () => {
  const m = getModel("seedance-2.5");
  const p = normalizeParams(m, { image_role: "first_last" });
  assert.throws(() => m.validate!(p, refs({ image: [asset("image")] })), /exactly 2/);
  const call = m.build("x", p, refs({ image: [asset("image"), asset("image")] })) as any;
  assert.deepEqual(call.body.content.slice(1).map((c: any) => c.role), ["first_frame", "last_frame"]);
});

test("fal Seedance picks the endpoint from the references", () => {
  const m = getModel("seedance-2.5-fal");
  const p = normalizeParams(m, {});
  assert.equal((m.build("x", p, refs()) as any).endpoint, "bytedance/seedance-2.5/text-to-video");
  assert.equal((m.build("x", p, refs({ image: [asset("image")] })) as any).endpoint, "bytedance/seedance-2.5/reference-to-video");
});

test("GPT Image switches to edit with references and prices per image", () => {
  const m = getModel("gpt-image-2.5-sunburst");
  const p = normalizeParams(m, { quality: "high", size: "1:1 · 1024×1024", num_images: 2 });
  close(m.estimate(p, refs()).usd, 0.10536);
  assert.match((m.build("x", p, refs({ image: [asset("image")] })) as any).endpoint, /sunburst\/edit$/);
});

test("Topaz prices by output resolution", () => {
  const m = getModel("topaz-upscale");
  const v = asset("video", { duration: 10, width: 704, height: 1248 });
  close(m.estimate(normalizeParams(m, { target: "1080p" }), refs({ video: [v] })).usd, 0.2);
  close(m.estimate(normalizeParams(m, { target: "4k" }), refs({ video: [v] })).usd, 0.8);
});

test("params are validated before anything is sent", () => {
  const m = getModel("seedance-2.5");
  assert.throws(() => normalizeParams(m, { duration: 45 }), /≤ 30/);
  assert.throws(() => normalizeParams(m, { resolution: "4k" }), /not one of/);
  assert.throws(() => checkRefs(getModel("kling-v3-pro"), refs({ video: [asset("video")] })), /does not take video/);
});

test("Seedance draft is 480p and finals render from the draft task", () => {
  const m = getModel("seedance-2.5");
  assert.throws(() => m.validate!(normalizeParams(m, { draft: true }), refs()), /always 480p/);
  const draft = normalizeParams(m, { draft: true, resolution: "480p" });
  assert.equal((m.build("x", draft, refs()) as any).body.draft, true);
  const final = { ...normalizeParams(m, { resolution: "1080p" }), draft_task_id: "cgt-123" };
  const body = (m.build("x", final, refs()) as any).body;
  assert.deepEqual(body.content, [{ type: "draft_task", draft_task: { id: "cgt-123" } }]);
  assert.equal(body.resolution, "1080p");
});

test("MiniMax H3 picks endpoint by mode and prices per second", () => {
  const m = getModel("minimax-h3");
  const p = normalizeParams(m, {});
  close(m.estimate(p, refs()).usd, 0.8);
  close(m.estimate(normalizeParams(m, { tier: "turbo" }), refs()).usd, 0.4);
  assert.equal((m.build("x", p, refs()) as any).endpoint, "minimax/h3-max/text-to-video");
  assert.equal((m.build("x", p, refs({ image: [asset("image")] })) as any).endpoint, "minimax/h3-max/image-to-video");
  const ref = normalizeParams(m, { image_role: "reference" });
  const call = m.build("x", ref, refs({ image: [asset("image")], audio: [asset("audio")] })) as any;
  assert.equal(call.endpoint, "minimax/h3-max/reference-to-video");
  assert.deepEqual(call.input.reference_audio_urls, ["https://cdn.test/audio"]);
  assert.throws(() => m.validate!(normalizeParams(m, { tier: "turbo", image_role: "reference" }), refs({ image: [asset("image")] })), /Turbo/);
});

test("Seedance 2.0 uses its own model id, rates and 1088-line 1080p", () => {
  const m = getModel("seedance-2.0");
  const p = normalizeParams(m, {});
  close(m.estimate(p, refs()).usd, (1088 * 1920 * 24 * 5 / 1024) * 7.7 / 1e6);
  assert.equal((m.build("x", p, refs()) as any).body.model, "dreamina-seedance-2-0-260128");
  const fast = normalizeParams(m, { variant: "fast", resolution: "720p" });
  assert.equal((m.build("x", fast, refs()) as any).body.model, "dreamina-seedance-2-0-fast-260128");
  close(m.estimate(fast, refs()).usd, (704 * 1248 * 24 * 5 / 1024) * 4.2 / 1e6);
  assert.throws(() => m.validate!(normalizeParams(m, { variant: "fast" }), refs()), /up to 720p/);
  assert.throws(() => normalizeParams(m, { duration: 20 }), /≤ 15/);
});

test("GPT Image sizes are explicit pixel sizes; old names still work", () => {
  const m = getModel("gpt-image-2.5-sunburst");
  const wide = m.build("x", normalizeParams(m, { size: "16:9 · 1920×1080 (Full HD)" }), refs()) as any;
  assert.deepEqual(wide.input.image_size, { width: 1920, height: 1080 });
  const tall = m.build("x", normalizeParams(m, {}), refs()) as any;
  assert.deepEqual(tall.input.image_size, { width: 1080, height: 1920 });
  assert.equal(normalizeParams(m, { size: "16:9 horizontal" }).size, "16:9 · 1920×1080 (Full HD)");
  assert.equal(normalizeParams(m, { size: "portrait_16_9" }).size, "9:16 · 1080×1920 (Full HD)");
  const small = m.build("x", normalizeParams(m, { size: "16:9 · 1088×608 (small, fast)" }), refs()) as any;
  assert.equal(small.input.image_size, "landscape_16_9");
});

test("EvoLink Seedance builds per-mode model ids and per-second prices", () => {
  const m = getModel("seedance-2.5-evolink");
  const p = normalizeParams(m, { resolution: "480p", duration: 4 });
  close(m.estimate(p, refs()).usd, 0.552);
  const call = m.build("x @Image 1", p, refs({ image: [asset("image")] })) as any;
  assert.equal(call.provider, "evolink");
  assert.equal(call.body.model, "seedance-2.5-reference-to-video");
  assert.deepEqual(call.body.image_urls, ["https://cdn.test/image"]);
  assert.equal(call.body.quality, "480p");
  assert.equal((m.build("x", p, refs()) as any).body.model, "seedance-2.5-text-to-video");
});

test("EvoLink reports the exact cost it billed", () => {
  const m = getModel("seedance-2.5-evolink");
  assert.equal(m.actualCost!({ usage: { cost: { usd: 0.55 } } }, {}, refs()), 0.55);
});

test("EvoLink draft and draft-to-video requests", () => {
  const m = getModel("seedance-2.5-evolink");
  assert.equal(m.draftTtlHours, 24);
  assert.throws(() => m.validate!(normalizeParams(m, { draft: true }), refs()), /always 480p/);
  const draft = m.build("x", normalizeParams(m, { draft: true, resolution: "480p" }), refs({ image: [asset("image")] })) as any;
  assert.equal(draft.body.draft, true);
  const final = m.build("x", { ...normalizeParams(m, {}), draft_task_id: "task-1" }, refs({ image: [asset("image")] })) as any;
  assert.deepEqual(final.body, { model: "seedance-2.5-draft-to-video", source_task_id: "task-1" });
});

test("EvoLink Seedance 2.0 uses the 2.0 model family and prices", () => {
  const m = getModel("seedance-2.0-evolink");
  const p = normalizeParams(m, { resolution: "1080p", duration: 5 });
  close(m.estimate(p, refs()).usd, 2.485);
  const call = m.build("x", p, refs({ image: [asset("image")] })) as any;
  assert.equal(call.body.model, "seedance-2.0-reference-to-video");
  assert.equal(call.body.draft, undefined);
  const fast = normalizeParams(m, { variant: "fast", resolution: "720p" });
  assert.equal((m.build("x", fast, refs()) as any).body.model, "seedance-2.0-fast-text-to-video");
  assert.throws(() => m.validate!(normalizeParams(m, { variant: "fast" }), refs()), /up to 720p/);
});

test("Nano Banana 2.1 uses the new endpoints and prices", () => {
  const m = getModel("nano-banana-2.1");
  const p = normalizeParams(m, {});
  assert.equal(p.resolution, "2K");
  close(m.estimate(p, refs()).usd, 0.059);
  assert.equal((m.build("x", p, refs()) as any).endpoint, "google/nano-banana-2.1");
  const edit = m.build("x", p, refs({ image: [asset("image")] })) as any;
  assert.equal(edit.endpoint, "google/nano-banana-2.1/edit");
  assert.equal(edit.input.thinking_level, "medium");
});

test("MAGI-2 via EvoLink: $0.08 per second and one model id per mode", () => {
  const m = getModel("magi-2-evolink");
  const p = normalizeParams(m, { duration: 10 });
  close(m.estimate(p, refs()).usd, 0.8);
  assert.equal((m.build("x", p, refs()) as any).body.model, "magi-2-text-to-video");
  const ref = m.build("x", p, refs({ image: [asset("image")], audio: [asset("audio", { duration: 12 })] })) as any;
  assert.equal(ref.body.model, "magi-2-reference-to-video");
  assert.equal(ref.body.quality, "1080p");
  assert.deepEqual(ref.body.audio_urls, ["https://cdn.test/audio"]);
  const frames = normalizeParams(m, { image_role: "first_last" });
  assert.throws(() => m.validate!(frames, refs({ image: [asset("image")] })), /exactly 2 images/);
  assert.equal((m.build("x", frames, refs({ image: [asset("image"), asset("image")] })) as any).body.model, "magi-2-image-to-video");
  assert.throws(() => m.validate!(p, refs({ video: [asset("video", { duration: 20 }), asset("video", { duration: 15 })] })), /at most 30 s/);
});

test("Voice models are priced by the text and lip sync by clip length", () => {
  const eleven = getModel("elevenlabs-v3");
  close(eleven.estimate(normalizeParams(eleven, {}), refs(), "x".repeat(500)).usd, 0.05);
  const call = eleven.build("שלום", normalizeParams(eleven, { language: "he" }), refs()) as any;
  assert.equal(call.endpoint, "fal-ai/elevenlabs/tts/eleven-v3");
  assert.equal(call.input.text, "שלום");
  assert.equal(call.input.language_code, "he");
  const gemini = getModel("gemini-tts");
  assert.equal((gemini.build("hi", normalizeParams(gemini, { quality: "pro" }), refs()) as any).input.model, "gemini-2.5-pro-tts");
  const sync = getModel("sync-3");
  assert.throws(() => sync.validate!(normalizeParams(sync, {}), refs({ video: [asset("video")] })), /1 video and 1 audio/);
  const pair = refs({ video: [asset("video", { duration: 30 })], audio: [asset("audio", { duration: 12 })] });
  close(sync.estimate(normalizeParams(sync, {}), pair).usd, 4);
  close(getModel("veed-lipsync").estimate({}, pair).usd, 0.2);
  assert.deepEqual((sync.build("", normalizeParams(sync, {}), pair) as any).input, { video_url: "https://cdn.test/video", audio_url: "https://cdn.test/audio", sync_mode: "cut_off" });
});

test("Grok Imagine routes by mode, renames @Image labels and prices per second", () => {
  const m = getModel("grok-imagine-1.5");
  const p = normalizeParams(m, { duration: 10, resolution: "720p" });
  close(m.estimate(p, refs()).usd, 1.4);
  assert.equal((m.build("x", p, refs()) as any).endpoint, "xai/grok-imagine-video/v1.5/text-to-video");
  const two = refs({ image: [asset("image"), asset("image")] });
  close(m.estimate(p, two).usd, 1.42);
  const ref = m.build("@Image 1 hugs @Image2", p, two) as any;
  assert.equal(ref.endpoint, "xai/grok-imagine-video/v1.5/reference-to-video");
  assert.equal(ref.input.prompt, "<IMAGE_0> hugs <IMAGE_1>");
  assert.throws(() => m.validate!(normalizeParams(m, { resolution: "1080p" }), two), /720p/);
  const frames = m.build("x", normalizeParams(m, { image_role: "first_last" }), two) as any;
  assert.equal(frames.endpoint, "xai/grok-imagine-video/v1.5/image-to-video");
  assert.ok(frames.input.end_image_url);
  const ext = getModel("grok-extend");
  close(ext.estimate(normalizeParams(ext, {}), refs({ video: [asset("video", { duration: 6 })] })).usd, 0.48);
});

test("ElevenLabs voice to voice needs one audio clip and is priced per minute", () => {
  const m = getModel("elevenlabs-voice-changer");
  const p = normalizeParams(m, { voice: "Rachel", remove_noise: "yes" });
  assert.throws(() => m.validate!(p, refs()), /exactly 1 audio clip/);
  const clip = refs({ audio: [asset("audio", { duration: 120 })] });
  close(m.estimate(p, clip).usd, 0.6);
  const call = m.build("", p, clip) as any;
  assert.equal(call.endpoint, "fal-ai/elevenlabs/voice-changer");
  assert.equal(call.input.audio_url, "https://cdn.test/audio");
  assert.equal(call.input.voice, "Rachel");
  assert.equal(call.input.remove_background_noise, true);
});

test("HappyWan builds Alibaba requests per mode and prices input + output seconds", () => {
  const m = getModel("happywan");
  const p = normalizeParams(m, { duration: 10, resolution: "1080P" });
  const t2v = m.build("a cat", p, refs()) as any;
  assert.equal(t2v.provider, "dashscope");
  assert.equal(t2v.body.model, "happywan");
  assert.equal(t2v.body.parameters.reference_task_type, "auto");
  assert.equal(t2v.body.input.media, undefined);
  const ref = m.build("@Image 1 sings @Audio1", p, refs({ image: [asset("image")], audio: [asset("audio")] })) as any;
  assert.equal(ref.body.input.prompt, "Image 1 sings Audio 1");
  assert.deepEqual(ref.body.input.media.map((x: any) => x.type), ["reference_image", "reference_audio"]);
  assert.equal(ref.body.parameters.reference_task_type, "reference");
  const edit = m.build("make it night", normalizeParams(m, { image_role: "edit" }), refs({ video: [asset("video", { duration: 8 })] })) as any;
  assert.equal(edit.body.parameters.duration, -1);
  assert.equal(edit.body.parameters.ratio, "adaptive");
  assert.throws(() => m.validate!(normalizeParams(m, { image_role: "first_last" }), refs({ image: [asset("image")] })), /exactly 2 images/);
  const est = m.estimate(normalizeParams(m, { image_role: "edit", resolution: "720P" }), refs({ video: [asset("video", { duration: 8 })] }));
  assert.ok(est.usd > 0 && est.lines[0].includes("8s out"));
});

test("Nano Banana 3 goes straight to Google with the right image settings and price", () => {
  const m = getModel("nano-banana-3");
  const p = normalizeParams(m, { resolution: "4K", aspect_ratio: "9:16" });
  close(m.estimate(p, refs()).usd, 0.113);
  const call = m.build("a hat", p, refs({ image: [asset("image")] })) as any;
  assert.equal(call.provider, "gemini");
  assert.equal(call.model, "gemini-nano-banana-3");
  assert.deepEqual(call.generationConfig.imageConfig, { imageSize: "4K", aspectRatio: "9:16" });
  assert.equal(call.images.length, 1);
  assert.equal((m.build("x", normalizeParams(m, {}), refs()) as any).generationConfig.imageConfig.aspectRatio, undefined);
  assert.throws(() => m.validate!(p, refs({ image: [asset("image", { bytes: 20 * 1024 * 1024 })] })), /18 MB/);
  close(m.actualCost!({ usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 1680, candidatesTokensDetails: [{ modality: "IMAGE", tokenCount: 1680 }] } }, p, refs())!, 0.0519);
});

test("FLUX 3.1 Video builds BFL requests and prices per second", () => {
  const m = getModel("flux-3.1-video");
  const p = normalizeParams(m, { duration: 10, resolution: "fhd", mode: "quality" });
  const plain = m.estimate(p, refs()).usd;
  assert.ok(plain > 0 && plain <= 2.2 + 1e-9);
  assert.ok(m.estimate(p, refs({ image: [asset("image")] })).usd > plain);
  const call = m.build("@Image 1 dances to @Audio 1", p, refs({ image: [asset("image")], audio: [asset("audio")] })) as any;
  assert.equal(call.provider, "bfl");
  assert.equal(call.endpoint, "flux-3.1-video");
  assert.equal(call.body.prompt, "image 1 dances to audio 1");
  assert.deepEqual(call.body.references.map((r: any) => r.type), ["image", "audio"]);
  const ff = m.build("x", normalizeParams(m, { image_role: "first_frame" }), refs({ image: [asset("image")] })) as any;
  assert.equal(ff.body.start_frame, "https://cdn.test/image");
  assert.equal(ff.body.references, undefined);
  assert.throws(() => m.validate!(p, refs({ image: Array(9).fill(asset("image")) })), /up to 8/);
});

test("Talking-photo models take 1 image + 1 audio and are priced by audio length", () => {
  const pair = refs({ image: [asset("image")], audio: [asset("audio", { duration: 10 })] });
  const omni = getModel("omnihuman-1.5");
  const op = normalizeParams(omni, {});
  assert.equal(op.resolution, "720p");
  close(omni.estimate(op, pair).usd, 1.6);
  const oc = omni.build("smiles", op, pair) as any;
  assert.equal(oc.endpoint, "fal-ai/bytedance/omnihuman/v1.5");
  assert.deepEqual(oc.input, { image_url: "https://cdn.test/image", audio_url: "https://cdn.test/audio", resolution: "720p", prompt: "smiles", turbo_mode: false });
  const long = refs({ image: [asset("image")], audio: [asset("audio", { duration: 40 })] });
  assert.throws(() => omni.validate!(normalizeParams(omni, { resolution: "1080p" }), long), /at most 30 s/);
  omni.validate!(op, long);
  assert.throws(() => omni.validate!(op, refs({ image: [asset("image")] })), /1 image and 1 audio/);
  close(getModel("kling-avatar-v2-pro").estimate({}, pair).usd, 1.15);
  close(getModel("kling-avatar-v2-standard").estimate({}, pair).usd, 0.562);
  assert.equal((getModel("kling-avatar-v2-pro").build("", {}, pair) as any).input.prompt, undefined);
  const fabric = getModel("veed-fabric-1.0");
  close(fabric.estimate(normalizeParams(fabric, { resolution: "720p" }), pair).usd, 1.5);
  assert.equal((fabric.build("ignored", normalizeParams(fabric, {}), pair) as any).input.prompt, undefined);
  const inf = getModel("infinitalk");
  const ic = inf.build("", normalizeParams(inf, {}), pair) as any;
  assert.equal(ic.input.num_frames, 251);
  assert.ok(ic.input.prompt.length > 0);
  close(getModel("sync-2-pro").estimate({}, refs({ video: [asset("video", { duration: 12 })], audio: [asset("audio", { duration: 12 })] })).usd, 1);
});
