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
  // 1088 × 1920 × 24 / 1024 = 48,960 tokens/s × 5 s × $11.70/M
  close(m.estimate(p, refs()).usd, 2.864);
});

test("Seedance 720p matches the ModelArk pricing table (1248×704, 102,960 tokens per 5 s)", () => {
  const m = getModel("seedance-2.5");
  const est = m.estimate(normalizeParams(m, { resolution: "720p", ratio: "16:9", duration: 5 }), refs());
  close(est.usd, (102960 * 10.7) / 1e6);
});

test("Seedance with a reference video bills input seconds at the video rate", () => {
  const m = getModel("seedance-2.5");
  const p = normalizeParams(m, { duration: 5 });
  const est = m.estimate(p, refs({ video: [asset("video", { duration: 10 })] }));
  close(est.usd, (48960 * 15 * 7.0) / 1e6);
});

test("ModelArk actual cost comes from token usage", () => {
  const m = getModel("seedance-2.5");
  const p = normalizeParams(m, {});
  close(m.actualCost!({ usage: { completion_tokens: 244800 } }, p, refs())!, 2.864);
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
  const p = normalizeParams(m, { quality: "high", size: "square_hd", num_images: 2 });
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
