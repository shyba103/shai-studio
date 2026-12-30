import { dashscopeBase } from "./config.ts";
import type { AssetRow } from "./db.ts";

// Prices verified 2026-09-29 against provider pricing pages. Estimates are shown before every run;
// ModelArk jobs also record the exact cost from the returned token usage.
export const PRICES_VERIFIED = "2026-10-07";

export type ParamSpec = {
  key: string;
  label: string;
  type: "select" | "number" | "boolean";
  options?: (string | number)[];
  default: string | number | boolean | null;
  min?: number;
  max?: number;
  help?: string;
  /** Legacy option values mapped to current ones. */
  aliases?: Record<string, string>;
};

export type Refs = { image: AssetRow[]; video: AssetRow[]; audio: AssetRow[] };
export type Params = Record<string, any>;
export type Estimate = { usd: number; approx: boolean; lines: string[]; warnings: string[] };

export type ProviderCall =
  | { provider: "fal"; endpoint: string; input: Record<string, unknown> }
  | { provider: "modelark"; body: Record<string, unknown> }
  | { provider: "evolink"; body: Record<string, unknown> }
  | { provider: "dashscope"; body: Record<string, unknown> }
  | { provider: "bfl"; endpoint: string; body: Record<string, unknown> }
  | { provider: "gemini"; model: string; prompt: string; images: { path: string; mime: string; asset: AssetRow }[]; generationConfig: Record<string, unknown> };

export type ModelDef = {
  id: string;
  label: string;
  /** Menu section. */
  group: string;
  kind: "image" | "video" | "audio";
  /** The model works from its references alone; the prompt box is ignored. */
  noPrompt?: boolean;
  provider: "fal" | "modelark" | "evolink" | "dashscope" | "gemini" | "bfl";
  refs: { image?: number; video?: number; audio?: number };
  params: ParamSpec[];
  note?: string;
  /** "always": images are a start frame and an optional end frame (the UI labels them that way). */
  frames?: "always";
  /** Set on models with a `draft` param: how long a finished draft can still be rendered as a final. */
  draftTtlHours?: number;
  /** Throws on invalid combinations so nothing is sent (or charged) for a bad request. */
  validate?(p: Params, refs: Refs): void;
  /** `prompt` is the longest prompt of the request (text-to-speech is priced by its length). */
  estimate(p: Params, refs: Refs, prompt?: string): Estimate;
  build(prompt: string, p: Params, refs: Refs): ProviderCall;
  /** Exact cost from the provider response, when the provider reports usage. */
  actualCost?(result: any, p: Params, refs: Refs): number | undefined;
};

const url = (a: AssetRow) => {
  if (!a.remote_url) throw new Error(`Reference "${a.name}" has not been uploaded`);
  return a.remote_url;
};

// ---------- Seedance 2.5 (token-billed: tokens = W × H × frames / 1024, frames = 24 × seconds + 1) ----------
// Verified 2026-09-30 against a real job: 1080×1920, 5 s → 121 frames → 245,025 tokens.

const SEEDANCE_DIMS: Record<string, Record<string, [number, number]>> = {
  "480p": { "16:9": [864, 480], "9:16": [480, 864], "1:1": [640, 640], "4:3": [736, 544], "3:4": [544, 736], "21:9": [1120, 480] },
  "720p": { "16:9": [1248, 704], "9:16": [704, 1248], "1:1": [960, 960], "4:3": [1120, 832], "3:4": [832, 1120], "21:9": [1504, 640] },
  "1080p": { "16:9": [1920, 1080], "9:16": [1080, 1920], "1:1": [1440, 1440], "4:3": [1664, 1248], "3:4": [1248, 1664], "21:9": [2176, 928] },
};

// USD per million tokens. ModelArk: 480p/720p 10.70 (6.40 with video input); 1080p 11.70 (7.00 with video input).
// fal: $0.0214/1k tokens ≤720p, $0.0234/1k at 1080p, ×0.6 with video input.
const SEEDANCE_RATES = {
  modelark: { sd: [10.7, 6.4], hd: [11.7, 7.0] },
  fal: { sd: [21.4, 21.4 * 0.6], hd: [23.4, 23.4 * 0.6] },
} as const;

const seedanceParams: ParamSpec[] = [
  { key: "resolution", label: "Resolution", type: "select", options: ["480p", "720p", "1080p"], default: "1080p" },
  { key: "ratio", label: "Aspect", type: "select", options: ["9:16", "16:9", "1:1", "4:3", "3:4", "21:9", "adaptive"], default: "9:16" },
  { key: "duration", label: "Seconds", type: "number", min: 4, max: 30, default: 5 },
  { key: "generate_audio", label: "Audio", type: "boolean", default: true },
  {
    key: "image_role",
    label: "Images as",
    type: "select",
    options: ["reference", "first_frame", "first_last"],
    default: "reference",
    help: "reference = omni reference (@Image 1…); first_frame / first_last = animate from frames",
  },
  { key: "seed", label: "Seed", type: "number", default: null, help: "empty = random" },
];

// Draft mode (ModelArk only): a 480p preview billed like any 480p video; "Final 1080p" later re-renders the
// same take from the draft task id (valid 7 days), billed at 1080p.
const seedanceArkParams: ParamSpec[] = [
  ...seedanceParams,
  { key: "draft", label: "Draft (480p preview)", type: "boolean", default: false, help: "cheap 480p preview; then Final 1080p renders the same take" },
];

function seedanceValidate(p: Params, refs: Refs) {
  if (p.draft && p.resolution !== "480p") throw new Error("Draft previews are always 480p — set Resolution to 480p");
  if (p.image_role === "first_frame" && refs.image.length !== 1) throw new Error("first_frame needs exactly 1 image");
  if (p.image_role === "first_last" && refs.image.length !== 2) throw new Error("first_last needs exactly 2 images (first, last)");
  if (p.image_role !== "reference" && (refs.video.length || refs.audio.length))
    throw new Error("Video/audio references only work with image_role = reference");
}

function seedanceTokens(p: Params, refs: Refs) {
  const ratio = p.ratio === "adaptive" ? "16:9" : p.ratio;
  const [w, h] = SEEDANCE_DIMS[p.resolution][ratio];
  const perSecond = (w * h * 24) / 1024;
  const perFrame = (w * h) / 1024;
  const warnings: string[] = [];
  let inputSeconds = 0;
  for (const v of refs.video) {
    if (v.duration == null) warnings.push(`Unknown length for ${v.name}; assuming 15 s of input video`);
    inputSeconds += v.duration ?? 15;
  }
  return { w, h, perSecond, outputTokens: perFrame * (24 * p.duration + 1), inputTokens: perSecond * inputSeconds, inputSeconds, warnings };
}

function seedanceEstimate(provider: "modelark" | "fal") {
  return (p: Params, refs: Refs): Estimate => {
    const t = seedanceTokens(p, refs);
    const tier = p.resolution === "1080p" ? "hd" : "sd";
    const hasVideo = refs.video.length > 0;
    const rate = SEEDANCE_RATES[provider][tier][hasVideo ? 1 : 0];
    const tokens = t.outputTokens + t.inputTokens;
    const usd = (tokens * rate) / 1e6;
    const lines = [
      `${p.duration}s × ${t.w}×${t.h} @24fps ≈ ${Math.round(t.outputTokens).toLocaleString()} tokens`,
      ...(hasVideo ? [`+ ${t.inputSeconds}s input video ≈ ${Math.round(t.inputTokens).toLocaleString()} tokens`] : []),
      `× $${rate.toFixed(2)}/M tokens${hasVideo ? " (video-input rate)" : ""} = $${usd.toFixed(3)} ($${(usd / p.duration).toFixed(3)}/s)`,
    ];
    // fal's exact output dimensions differ slightly from ModelArk's, so its figure is within ~10%.
    return { usd, approx: provider === "fal" || p.ratio === "adaptive", lines, warnings: t.warnings };
  };
}

const seedanceModelArk: ModelDef = {
  id: "seedance-2.5",
  label: "Seedance 2.5 · ModelArk (no people · cheapest 2.5)",
  group: "Video — references without people",
  kind: "video",
  provider: "modelark",
  refs: { image: 30, video: 10, audio: 10 },
  params: seedanceArkParams,
  draftTtlHours: 7 * 24,
  note: "Cheapest route, native 1080p (10-bit HEVC). Refer to refs in the prompt as @Image 1, @Video 1, @Audio 1.",
  validate: seedanceValidate,
  estimate: seedanceEstimate("modelark"),
  build(prompt, p, refs) {
    if (p.draft_task_id) {
      // Final render of a draft: the model reuses prompt, references, ratio and duration from the draft.
      return { provider: "modelark", body: { content: [{ type: "draft_task", draft_task: { id: p.draft_task_id } }], resolution: p.resolution, watermark: false } };
    }
    const content: Record<string, unknown>[] = [{ type: "text", text: prompt }];
    const imageRoles =
      p.image_role === "first_frame" ? ["first_frame"] : p.image_role === "first_last" ? ["first_frame", "last_frame"] : null;
    refs.image.forEach((a, i) =>
      content.push({ type: "image_url", image_url: { url: url(a) }, role: imageRoles ? imageRoles[i] : "reference_image" }),
    );
    for (const a of refs.video) content.push({ type: "video_url", video_url: { url: url(a) }, role: "reference_video" });
    for (const a of refs.audio) content.push({ type: "audio_url", audio_url: { url: url(a) }, role: "reference_audio" });
    const body: Record<string, unknown> = {
      content,
      resolution: p.resolution,
      ratio: p.ratio,
      duration: p.duration,
      generate_audio: p.generate_audio,
      watermark: false,
    };
    if (p.seed != null) body.seed = p.seed;
    if (p.draft) body.draft = true;
    return { provider: "modelark", body };
  },
  actualCost(result, p, refs) {
    const tokens = result?.usage?.total_tokens ?? result?.usage?.completion_tokens;
    if (typeof tokens !== "number") return undefined;
    const rate = SEEDANCE_RATES.modelark[p.resolution === "1080p" ? "hd" : "sd"][refs.video.length ? 1 : 0];
    return (tokens * rate) / 1e6;
  },
};

const seedanceFal: ModelDef = {
  ...seedanceModelArk,
  id: "seedance-2.5-fal",
  label: "Seedance 2.5 · fal (fallback, ~2× price)",
  group: "Video — references without people",
  provider: "fal",
  params: seedanceParams,
  refs: { image: 9, video: 3, audio: 3 },
  note: "Same model via fal — use only if ModelArk is unavailable.",
  estimate: seedanceEstimate("fal"),
  actualCost: undefined,
  build(prompt, p, refs) {
    const common: Record<string, unknown> = {
      prompt,
      resolution: p.resolution,
      aspect_ratio: p.ratio === "adaptive" ? "auto" : p.ratio,
      duration: String(p.duration),
      generate_audio: p.generate_audio,
    };
    if (p.seed != null) common.seed = p.seed;
    if (p.image_role !== "reference") {
      return {
        provider: "fal",
        endpoint: "bytedance/seedance-2.5/image-to-video",
        input: { ...common, image_url: url(refs.image[0]), ...(refs.image[1] ? { end_image_url: url(refs.image[1]) } : {}) },
      };
    }
    if (refs.image.length || refs.video.length || refs.audio.length) {
      return {
        provider: "fal",
        endpoint: "bytedance/seedance-2.5/reference-to-video",
        input: {
          ...common,
          ...(refs.image.length ? { image_urls: refs.image.map(url) } : {}),
          ...(refs.video.length ? { video_urls: refs.video.map(url) } : {}),
          ...(refs.audio.length ? { audio_urls: refs.audio.map(url) } : {}),
        },
      };
    }
    return { provider: "fal", endpoint: "bytedance/seedance-2.5/text-to-video", input: common };
  },
};

// ---------- Seedance 2.0 / 2.0 Fast (ModelArk) ----------
// Same API as 2.5, 4–15 s. Billed on 24 frames per second (no extra frame) at 1088-line 1080p sizes,
// per the ModelArk pricing table (1920×1088 × 5 s = 244,800 tokens). Fast has no 1080p.
const SEEDANCE20_IDS = { standard: "dreamina-seedance-2-0-260128", fast: "dreamina-seedance-2-0-fast-260128" } as const;
const SEEDANCE20_RATES = {
  standard: { sd: [7.0, 4.3], hd: [7.7, 4.7] },
  fast: { sd: [5.6 * 0.75, 3.3 * 0.75], hd: [NaN, NaN] }, // 25% time-limited discount on ModelArk
} as const;
const SEEDANCE20_DIMS: Record<string, Record<string, [number, number]>> = {
  ...SEEDANCE_DIMS,
  "1080p": { "16:9": [1920, 1088], "9:16": [1088, 1920], "1:1": [1440, 1440], "4:3": [1664, 1248], "3:4": [1248, 1664], "21:9": [2176, 928] },
};

function seedance20Rate(p: Params, refs: Refs) {
  return SEEDANCE20_RATES[p.variant as "standard" | "fast"][p.resolution === "1080p" ? "hd" : "sd"][refs.video.length ? 1 : 0];
}

const seedance20: ModelDef = {
  id: "seedance-2.0",
  label: "Seedance 2.0 · ModelArk (no people · cheapest 2.0)",
  group: "Video — references without people",
  kind: "video",
  provider: "modelark",
  refs: { image: 9, video: 3, audio: 3 },
  params: [
    { key: "variant", label: "Variant", type: "select", options: ["standard", "fast"], default: "standard", help: "fast = cheaper, up to 720p" },
    ...seedanceParams.map((p) => (p.key === "duration" ? { ...p, max: 15 } : p)),
  ],
  note: "Cheaper than 2.5 (1080p ≈ $0.38/s). Same @Image 1 / @Video 1 / @Audio 1 references; realistic faces are blocked like 2.5.",
  validate(p, refs) {
    if (p.variant === "fast" && p.resolution === "1080p") throw new Error("Seedance 2.0 Fast goes up to 720p — pick 720p or variant standard");
    seedanceValidate(p, refs);
  },
  estimate(p, refs) {
    const ratio = p.ratio === "adaptive" ? "16:9" : p.ratio;
    const [w, h] = SEEDANCE20_DIMS[p.resolution][ratio];
    const perSecond = (w * h * 24) / 1024;
    const inputSeconds = refs.video.reduce((sum, v) => sum + (v.duration ?? 15), 0);
    const tokens = perSecond * (p.duration + inputSeconds);
    const rate = seedance20Rate(p, refs);
    const usd = (tokens * rate) / 1e6;
    return {
      usd,
      approx: p.ratio === "adaptive",
      lines: [
        `${p.duration}s × ${w}×${h} @24fps ≈ ${Math.round(perSecond * p.duration).toLocaleString()} tokens`,
        ...(refs.video.length ? [`+ ${inputSeconds}s input video ≈ ${Math.round(perSecond * inputSeconds).toLocaleString()} tokens`] : []),
        `× $${rate.toFixed(2)}/M tokens (${p.variant}) = $${usd.toFixed(3)} ($${(usd / p.duration).toFixed(3)}/s)`,
      ],
      warnings: refs.video.some((v) => v.duration == null) ? ["Unknown reference video length; assuming 15 s"] : [],
    };
  },
  build(prompt, p, refs) {
    const call = seedanceModelArk.build(prompt, { ...p, draft: false }, refs) as { provider: "modelark"; body: Record<string, unknown> };
    return { provider: "modelark", body: { ...call.body, model: SEEDANCE20_IDS[p.variant as "standard" | "fast"] } };
  },
  actualCost(result, p, refs) {
    const tokens = result?.usage?.total_tokens ?? result?.usage?.completion_tokens;
    return typeof tokens === "number" ? (tokens * seedance20Rate(p, refs)) / 1e6 : undefined;
  },
};

// ---------- Seedance 2.5 via EvoLink (per second; for shots with realistic human references) ----------
// EvoLink documents "AIGC realistic human materials" support, which ModelArk and fal refuse.
const EVOLINK_PRICE = {
  novideo: { "480p": 0.138, "720p": 0.296, "1080p": 0.739 },
  video: { "480p": 0.084, "720p": 0.18, "1080p": 0.45 },
} as const;

const seedanceEvolink: ModelDef = {
  id: "seedance-2.5-evolink",
  label: "Seedance 2.5 · EvoLink (people OK)",
  group: "Video — people OK",
  kind: "video",
  provider: "evolink",
  refs: { image: 30, video: 10, audio: 10 },
  params: [
    ...seedanceParams.filter((p) => p.key !== "seed"),
    { key: "content_filter", label: "Content filter", type: "boolean", default: true, help: "off = fewer refusals, +10% price" },
    { key: "draft", label: "Draft (480p preview)", type: "boolean", default: false, help: "cheap 480p preview; Final 1080p renders the same take (within 24 h)" },
  ],
  draftTtlHours: 24,
  note: "Same Seedance 2.5 through EvoLink — try this when ModelArk refuses a reference with a person. Needs EVOLINK_API_KEY.",
  validate: seedanceValidate,
  estimate(p, refs) {
    const hasVideo = refs.video.length > 0;
    const rate = EVOLINK_PRICE[hasVideo ? "video" : "novideo"][p.resolution as "480p" | "720p" | "1080p"] * (p.content_filter ? 1 : 1.1);
    const inputSeconds = refs.video.reduce((sum, v) => sum + (v.duration ?? 15), 0);
    const usd = rate * (p.duration + inputSeconds);
    return {
      usd,
      approx: true,
      lines: [`${p.duration}s${hasVideo ? ` + ${inputSeconds}s input video` : ""} × $${rate.toFixed(3)}/s (${p.resolution}${p.content_filter ? "" : ", filter off"})`],
      warnings: [],
    };
  },
  build(prompt, p, refs) {
    const body: Record<string, unknown> = {
      prompt,
      duration: p.duration,
      quality: p.resolution,
      aspect_ratio: p.ratio,
      generate_audio: p.generate_audio,
      content_filter: p.content_filter,
    };
    // Final render of a draft: EvoLink reuses everything from the draft task and accepts no other fields.
    if (p.draft_task_id) return { provider: "evolink", body: { model: "seedance-2.5-draft-to-video", source_task_id: p.draft_task_id } };
    if (p.draft) body.draft = true;
    const hasRefs = refs.image.length + refs.video.length + refs.audio.length > 0;
    if (!hasRefs) return { provider: "evolink", body: { ...body, model: "seedance-2.5-text-to-video" } };
    if (p.image_role !== "reference") {
      return { provider: "evolink", body: { ...body, model: "seedance-2.5-image-to-video", image_urls: refs.image.map(url) } };
    }
    return {
      provider: "evolink",
      body: {
        ...body,
        model: "seedance-2.5-reference-to-video",
        ...(refs.image.length ? { image_urls: refs.image.map(url) } : {}),
        ...(refs.video.length ? { video_urls: refs.video.map(url) } : {}),
        ...(refs.audio.length ? { audio_urls: refs.audio.map(url) } : {}),
      },
    };
  },
  actualCost(result) {
    const usd = result?.usage?.cost?.usd;
    return typeof usd === "number" ? usd : undefined;
  },
};

// ---------- MAGI-2 (Sand AI) via EvoLink: 4–30 s, 1080p only, native audio, billed per output second ----------
// Price from evolink.ai/pricing on 2026-11-29 ("from $0.080 / output sec"); the job records what EvoLink billed.
const MAGI2_USD_PER_SECOND = 0.08;

const magi2: ModelDef = {
  id: "magi-2-evolink",
  label: "MAGI-2 · EvoLink (up to 30 s, cheap)",
  group: "Video — people OK",
  kind: "video",
  provider: "evolink",
  refs: { image: 10, video: 5, audio: 5 },
  params: [
    { key: "ratio", label: "Aspect", type: "select", options: ["9:16", "16:9", "1:1", "4:3", "3:4", "21:9"], default: "9:16" },
    { key: "duration", label: "Seconds", type: "number", min: 4, max: 30, default: 5 },
    { key: "generate_audio", label: "Audio", type: "boolean", default: true },
    {
      key: "image_role",
      label: "Images as",
      type: "select",
      options: ["reference", "first_frame", "first_last"],
      default: "reference",
      help: "reference = up to 10 images, 5 videos, 5 audio clips; first_frame / first_last = animate from frames",
    },
  ],
  note: "Sand AI's MAGI-2 through EvoLink: 1080p with sound, 4–30 seconds in one clip, about a tenth of the Seedance price. New model — compare quality before relying on it. Needs EVOLINK_API_KEY.",
  validate(p, refs) {
    if (p.image_role === "first_frame" && refs.image.length !== 1) throw new Error("first_frame needs exactly 1 image");
    if (p.image_role === "first_last" && refs.image.length !== 2) throw new Error("first_last needs exactly 2 images (first, last)");
    if (p.image_role !== "reference") {
      if (refs.video.length || refs.audio.length) throw new Error("Video/audio references only work with image_role = reference");
      if (p.ratio === "21:9") throw new Error("21:9 is not available when animating from frames — pick another aspect");
    }
    for (const kind of ["video", "audio"] as const) {
      const total = refs[kind].reduce((sum, a) => sum + (a.duration ?? 0), 0);
      if (total > 30) throw new Error(`MAGI-2 accepts at most 30 s of ${kind} references in total (you have ${total.toFixed(0)} s)`);
      const bad = refs[kind].find((a) => a.duration != null && a.duration < 2);
      if (bad) throw new Error(`"${bad.name}" is shorter than 2 s — MAGI-2 needs ${kind} references of 2–30 s`);
    }
  },
  estimate(p) {
    return { usd: MAGI2_USD_PER_SECOND * p.duration, approx: true, lines: [`${p.duration}s × $${MAGI2_USD_PER_SECOND.toFixed(2)}/s (1080p, audio included)`], warnings: [] };
  },
  build(prompt, p, refs) {
    const body: Record<string, unknown> = { prompt, duration: p.duration, quality: "1080p", aspect_ratio: p.ratio, generate_audio: p.generate_audio };
    const hasRefs = refs.image.length + refs.video.length + refs.audio.length > 0;
    if (!hasRefs) return { provider: "evolink", body: { ...body, model: "magi-2-text-to-video" } };
    if (p.image_role !== "reference") {
      return { provider: "evolink", body: { ...body, model: "magi-2-image-to-video", image_urls: refs.image.map(url) } };
    }
    return {
      provider: "evolink",
      body: {
        ...body,
        model: "magi-2-reference-to-video",
        ...(refs.image.length ? { image_urls: refs.image.map(url) } : {}),
        ...(refs.video.length ? { video_urls: refs.video.map(url) } : {}),
        ...(refs.audio.length ? { audio_urls: refs.audio.map(url) } : {}),
      },
    };
  },
  actualCost(result) {
    const usd = result?.usage?.cost?.usd;
    return typeof usd === "number" ? usd : undefined;
  },
};

// ---------- Seedance 2.0 via EvoLink (cheaper route for shots with human references) ----------
// Per second: standard 480p .093 / 720p .199 / 1080p .497 (with video input .057 / .121 / .302, input seconds billed too).
// Fast (≤720p) listed at .074 / .161; EvoLink runs time-limited discounts below that, so this is an upper estimate.
const EVOLINK20_PRICE = {
  standard: { novideo: { "480p": 0.093, "720p": 0.199, "1080p": 0.497 }, video: { "480p": 0.057, "720p": 0.121, "1080p": 0.302 } },
  fast: { novideo: { "480p": 0.074, "720p": 0.161, "1080p": NaN }, video: { "480p": 0.045, "720p": 0.098, "1080p": NaN } },
} as const;

const seedance20Evolink: ModelDef = {
  id: "seedance-2.0-evolink",
  label: "Seedance 2.0 · EvoLink (people OK · cheaper)",
  group: "Video — people OK",
  kind: "video",
  provider: "evolink",
  refs: { image: 9, video: 3, audio: 3 },
  params: [
    { key: "variant", label: "Variant", type: "select", options: ["standard", "fast"], default: "standard", help: "fast = cheaper, up to 720p" },
    ...seedanceParams.filter((p) => p.key !== "seed").map((p) => (p.key === "duration" ? { ...p, max: 15 } : p)),
    { key: "content_filter", label: "Content filter", type: "boolean", default: true, help: "off = fewer refusals, +10% price" },
  ],
  note: "Seedance 2.0 through EvoLink — accepts people in references at about half the 2.5 price. Needs EVOLINK_API_KEY.",
  validate(p, refs) {
    if (p.variant === "fast" && p.resolution === "1080p") throw new Error("Seedance 2.0 Fast goes up to 720p — pick 720p or variant standard");
    seedanceValidate(p, refs);
  },
  estimate(p, refs) {
    const hasVideo = refs.video.length > 0;
    const table = EVOLINK20_PRICE[p.variant as "standard" | "fast"][hasVideo ? "video" : "novideo"];
    const rate = table[p.resolution as "480p" | "720p" | "1080p"] * (p.content_filter ? 1 : 1.1);
    const inputSeconds = refs.video.reduce((sum, v) => sum + (v.duration ?? 15), 0);
    return {
      usd: rate * (p.duration + inputSeconds),
      approx: true,
      lines: [`${p.duration}s${hasVideo ? ` + ${inputSeconds}s input video` : ""} × $${rate.toFixed(3)}/s (${p.variant}, ${p.resolution}${p.content_filter ? "" : ", filter off"})`],
      warnings: [],
    };
  },
  build(prompt, p, refs) {
    // Same request shape as 2.5; only the model family differs.
    const call = seedanceEvolink.build(prompt, { ...p, draft: false }, refs) as { provider: "evolink"; body: Record<string, unknown> };
    const family = p.variant === "fast" ? "seedance-2.0-fast" : "seedance-2.0";
    return { provider: "evolink", body: { ...call.body, model: String(call.body.model).replace("seedance-2.5", family) } };
  },
  actualCost: (result) => (typeof result?.usage?.cost?.usd === "number" ? result.usage.cost.usd : undefined),
};

// ---------- Seedance 2.6 via EvoLink (Dec 2026; 720p / 1080p / 4K, up to 30 s, people OK) ----------
// evolink.ai/seedance-2-6 on 2026-12-23: per output second without video input; with video input the rate is
// lower but EvoLink bills output + max(input, output) seconds. Audio is free; content filter off adds 10%.
const EVOLINK26_PRICE = {
  novideo: { "720p": 0.293, "1080p": 0.721, "4k": 1.164 },
  video: { "720p": 0.176, "1080p": 0.434, "4k": 0.716 },
} as const;

const seedance26Evolink: ModelDef = {
  id: "seedance-2.6-evolink",
  label: "Seedance 2.6 · EvoLink (newest · people OK · up to 4K)",
  group: "Video — people OK",
  kind: "video",
  provider: "evolink",
  refs: { image: 30, video: 10, audio: 10 },
  params: [
    ...seedanceParams
      .filter((p) => p.key !== "seed")
      .map((p) => (p.key === "resolution" ? { ...p, options: ["720p", "1080p", "4k"], default: "1080p" } : p)),
    { key: "content_filter", label: "Content filter", type: "boolean", default: true, help: "off = fewer refusals, +10% price" },
  ],
  note: "ByteDance's newest Seedance (Dec 2026) through EvoLink: sharper action and prompt following, up to 30 s and 4K. Accepts people. Needs EVOLINK_API_KEY.",
  validate: seedanceValidate,
  estimate(p, refs) {
    const hasVideo = refs.video.length > 0;
    const rate = EVOLINK26_PRICE[hasVideo ? "video" : "novideo"][p.resolution as "720p" | "1080p" | "4k"] * (p.content_filter ? 1 : 1.1);
    const inputSeconds = refs.video.reduce((sum, v) => sum + (v.duration ?? 15), 0);
    const billed = hasVideo ? p.duration + Math.max(inputSeconds, p.duration) : p.duration;
    return {
      usd: rate * billed,
      approx: true,
      lines: [
        hasVideo
          ? `${p.duration}s out + max(${inputSeconds}s in, ${p.duration}s) = ${billed}s × $${rate.toFixed(3)}/s (${p.resolution}${p.content_filter ? "" : ", filter off"})`
          : `${p.duration}s × $${rate.toFixed(3)}/s (${p.resolution}${p.content_filter ? "" : ", filter off"})`,
      ],
      warnings: [],
    };
  },
  build(prompt, p, refs) {
    // Same request shape as 2.5 (no draft mode in 2.6); only the model family differs.
    const call = seedanceEvolink.build(prompt, { ...p, draft: false, draft_task_id: undefined }, refs) as { provider: "evolink"; body: Record<string, unknown> };
    return { provider: "evolink", body: { ...call.body, model: String(call.body.model).replace("seedance-2.5", "seedance-2.6") } };
  },
  actualCost: (result) => (typeof result?.usage?.cost?.usd === "number" ? result.usage.cost.usd : undefined),
};

// ---------- GPT Image 2.5 (fal; per-image price by size × quality) ----------

const GPT_QUALITIES = ["low", "medium", "high", "xhigh", "max"];
const GPT_PRICE_ROWS: Record<string, number[]> = {
  "1024x768": [0.00402, 0.00903, 0.03612, 0.0642, 0.14445],
  "1024x1024": [0.00588, 0.01317, 0.05268, 0.09366, 0.21072],
  "1024x1536": [0.00474, 0.01029, 0.04116, 0.07377, 0.16464],
  "1920x1080": [0.00441, 0.01029, 0.0396, 0.07041, 0.1584],
  "2560x1440": [0.00615, 0.01434, 0.05529, 0.09828, 0.2211],
  "3840x2160": [0.01113, 0.02595, 0.10008, 0.1779, 0.40026],
};
// Every option states the real output size in pixels. fal's named presets ("landscape_16_9" …) only produce
// ~0.66 MP (1088×608), which is easy to mistake for full HD, so explicit sizes are used for everything else.
const GPT_SIZES: Record<string, { value: unknown; row: string }> = {
  "9:16 · 1080×1920 (Full HD)": { value: { width: 1080, height: 1920 }, row: "1920x1080" },
  "16:9 · 1920×1080 (Full HD)": { value: { width: 1920, height: 1080 }, row: "1920x1080" },
  "1:1 · 1024×1024": { value: { width: 1024, height: 1024 }, row: "1024x1024" },
  "3:4 · 1152×1536": { value: { width: 1152, height: 1536 }, row: "1024x1536" },
  "4:3 · 1536×1152": { value: { width: 1536, height: 1152 }, row: "1024x1536" },
  "9:16 · 1440×2560 (2K)": { value: { width: 1440, height: 2560 }, row: "2560x1440" },
  "16:9 · 2560×1440 (2K)": { value: { width: 2560, height: 1440 }, row: "2560x1440" },
  "9:16 · 2160×3840 (4K)": { value: { width: 2160, height: 3840 }, row: "3840x2160" },
  "16:9 · 3840×2160 (4K)": { value: { width: 3840, height: 2160 }, row: "3840x2160" },
  "9:16 · 608×1088 (small, fast)": { value: "portrait_16_9", row: "1024x768" },
  "16:9 · 1088×608 (small, fast)": { value: "landscape_16_9", row: "1024x768" },
  "auto (match reference)": { value: "auto", row: "1024x1024" },
};
// Earlier option names. The unlabelled 9:16 / 16:9 presets map to Full HD — what they were taken to mean —
// rather than to the small size they actually produced.
const GPT_SIZE_ALIASES: Record<string, string> = {
  "9:16 vertical": "9:16 · 1080×1920 (Full HD)",
  "16:9 horizontal": "16:9 · 1920×1080 (Full HD)",
  portrait_16_9: "9:16 · 1080×1920 (Full HD)",
  landscape_16_9: "16:9 · 1920×1080 (Full HD)",
  "1:1 square": "1:1 · 1024×1024",
  square_hd: "1:1 · 1024×1024",
  "3:4 vertical": "3:4 · 1152×1536",
  portrait_4_3: "3:4 · 1152×1536",
  "4:3 horizontal": "4:3 · 1536×1152",
  landscape_4_3: "4:3 · 1536×1152",
  "9:16 vertical · 2K (1440×2560)": "9:16 · 1440×2560 (2K)",
  "portrait_2k (1440×2560)": "9:16 · 1440×2560 (2K)",
  "16:9 horizontal · 2K (2560×1440)": "16:9 · 2560×1440 (2K)",
  "landscape_2k (2560×1440)": "16:9 · 2560×1440 (2K)",
  "9:16 vertical · 4K (2160×3840)": "9:16 · 2160×3840 (4K)",
  "portrait_4k (2160×3840)": "9:16 · 2160×3840 (4K)",
  "16:9 horizontal · 4K (3840×2160)": "16:9 · 3840×2160 (4K)",
  "landscape_4k (3840×2160)": "16:9 · 3840×2160 (4K)",
  auto: "auto (match reference)",
};
const GPT_REF_INPUT_USD = 0.01; // ≈ $8/M input image tokens per reference image

function gptImage(variant: "sunburst" | "flare"): ModelDef {
  return {
    id: `gpt-image-2.5-${variant}`,
    label: `GPT Image 2.5 ${variant[0].toUpperCase()}${variant.slice(1)} · fal`,
    group: "Image",
    kind: "image",
    provider: "fal",
    refs: { image: 16 },
    params: [
      { key: "quality", label: "Detail level", type: "select", options: GPT_QUALITIES, default: "high", help: "how much detail the model renders — the pixel size is set by Size" },
      { key: "size", label: "Size", type: "select", options: Object.keys(GPT_SIZES), default: "9:16 · 1080×1920 (Full HD)", aliases: GPT_SIZE_ALIASES },
      { key: "num_images", label: "Images", type: "number", min: 1, max: 4, default: 1 },
      { key: "output_format", label: "Format", type: "select", options: ["png", "jpeg", "webp"], default: "png" },
    ],
    note: "With reference images → edit endpoint; without → text-to-image.",
    estimate(p, refs) {
      const row = GPT_SIZES[p.size].row;
      const each = GPT_PRICE_ROWS[row][GPT_QUALITIES.indexOf(p.quality)];
      const refUsd = refs.image.length * GPT_REF_INPUT_USD;
      const usd = each * p.num_images + refUsd;
      return {
        usd,
        approx: true,
        lines: [
          `${p.num_images} × $${each.toFixed(4)} (${p.quality}, ~${row})`,
          ...(refs.image.length ? [`+ ${refs.image.length} ref image(s) ≈ $${refUsd.toFixed(3)}`] : []),
        ],
        warnings: [],
      };
    },
    build(prompt, p, refs) {
      const input: Record<string, unknown> = {
        prompt,
        quality: p.quality,
        image_size: GPT_SIZES[p.size].value,
        num_images: p.num_images,
        output_format: p.output_format,
      };
      if (refs.image.length) {
        return { provider: "fal", endpoint: `openai/gpt-image-2.5/${variant}/edit`, input: { ...input, image_urls: refs.image.map(url) } };
      }
      if (input.image_size === "auto") input.image_size = { width: 1080, height: 1920 };
      return { provider: "fal", endpoint: `openai/gpt-image-2.5/${variant}/text-to-image`, input };
    },
  };
}

// ---------- Nano Banana 3, direct from Google (Gemini API) ----------
// gemini-nano-banana-3, released 2026-12-08. Paid tier only. Output images $30 / M tokens, which Google lists as
// $0.0336 (1K), $0.0504 (2K), $0.113 (4K); input $1.50 / M tokens; text and thinking $7.50 / M.
const NANO3_PRICE: Record<string, number> = { "1K": 0.0336, "2K": 0.0504, "4K": 0.113 };
const NANO3_REF_USD = 0.002; // ~1,100 input tokens per reference image, rounded up
const NANO3_MAX_REQUEST_BYTES = 18 * 1024 * 1024; // images go inline; Google caps a request at 20 MB

const nanoBanana3: ModelDef = {
  id: "nano-banana-3",
  label: "Nano Banana 3 · Google direct (new)",
  group: "Image",
  kind: "image",
  provider: "gemini",
  refs: { image: 14 },
  params: [
    { key: "resolution", label: "Resolution", type: "select", options: Object.keys(NANO3_PRICE), default: "2K", help: "long side ≈ 1024 / 2048 / 4096 px" },
    {
      key: "aspect_ratio",
      label: "Aspect",
      type: "select",
      options: ["auto", "9:16", "16:9", "1:1", "4:5", "3:4", "2:3", "3:2", "4:3", "5:4", "21:9"],
      default: "auto",
      help: "auto = follow the reference image (square without one)",
    },
  ],
  note: "Google's newest image model (Dec 2026), called directly on the Gemini API: more precise edits of one object, better consistency and text, same price as 2.1. One image per job — use Variations for more. Needs a Gemini API key (paid tier) under Keys.",
  validate(_p, refs) {
    const bytes = refs.image.reduce((s, a) => s + a.bytes, 0);
    if (bytes > NANO3_MAX_REQUEST_BYTES) throw new Error(`The reference images add up to ${(bytes / 1048576).toFixed(0)} MB — Google accepts about 18 MB per request. Remove some or use smaller files.`);
  },
  estimate(p, refs) {
    const each = NANO3_PRICE[p.resolution];
    const refsUsd = refs.image.length * NANO3_REF_USD;
    return {
      usd: each + refsUsd,
      approx: true,
      lines: [`1 × $${each.toFixed(4)} (${p.resolution})${refs.image.length ? ` + ${refs.image.length} reference(s) ≈ $${refsUsd.toFixed(3)}` : ""}`],
      warnings: [],
    };
  },
  build(prompt, p, refs) {
    const imageConfig: Record<string, unknown> = { imageSize: p.resolution };
    if (p.aspect_ratio !== "auto") imageConfig.aspectRatio = p.aspect_ratio;
    return {
      provider: "gemini",
      model: "gemini-nano-banana-3",
      prompt,
      images: refs.image.map((a) => ({ path: a.path, mime: a.mime, asset: a })),
      generationConfig: { responseModalities: ["IMAGE"], imageConfig },
    };
  },
  actualCost(result) {
    const u = result?.usageMetadata;
    if (!u) return undefined;
    const imageOut = (u.candidatesTokensDetails ?? []).filter((d: any) => d.modality === "IMAGE").reduce((s: number, d: any) => s + (d.tokenCount ?? 0), 0);
    const otherOut = Math.max(0, (u.candidatesTokenCount ?? 0) - imageOut) + (u.thoughtsTokenCount ?? 0);
    return ((u.promptTokenCount ?? 0) * 1.5 + imageOut * 30 + otherOut * 7.5) / 1e6;
  },
};

// ---------- Nano Banana 2 (fal) ----------

const NANO_PRICE: Record<string, number> = { "0.5K": 0.06, "1K": 0.08, "2K": 0.12, "4K": 0.16 };

const nanoBanana: ModelDef = {
  id: "nano-banana-2",
  label: "Nano Banana 2 · fal",
  group: "Image",
  kind: "image",
  provider: "fal",
  refs: { image: 14 },
  params: [
    { key: "resolution", label: "Resolution", type: "select", options: Object.keys(NANO_PRICE), default: "1K" },
    {
      key: "aspect_ratio",
      label: "Aspect",
      type: "select",
      options: ["auto", "9:16", "16:9", "1:1", "4:5", "3:4", "2:3", "3:2", "4:3", "5:4", "21:9"],
      default: "auto",
    },
    { key: "num_images", label: "Images", type: "number", min: 1, max: 4, default: 1 },
    { key: "seed", label: "Seed", type: "number", default: null },
  ],
  estimate(p) {
    const each = NANO_PRICE[p.resolution];
    return { usd: each * p.num_images, approx: false, lines: [`${p.num_images} × $${each.toFixed(2)} (${p.resolution})`], warnings: [] };
  },
  build(prompt, p, refs) {
    const input: Record<string, unknown> = {
      prompt,
      resolution: p.resolution,
      aspect_ratio: p.aspect_ratio,
      num_images: p.num_images,
      output_format: "png",
    };
    if (p.seed != null) input.seed = p.seed;
    if (refs.image.length) return { provider: "fal", endpoint: "fal-ai/nano-banana-2/edit", input: { ...input, image_urls: refs.image.map(url) } };
    return { provider: "fal", endpoint: "fal-ai/nano-banana-2", input };
  },
};

// ---------- Nano Banana 2.1 (fal; token-billed, quoted per image for a short prompt at medium thinking) ----------

const NANO21_PRICE: Record<string, number> = { "1K": 0.04, "2K": 0.059, "4K": 0.134 };

const nanoBanana21: ModelDef = {
  id: "nano-banana-2.1",
  label: "Nano Banana 2.1 · fal (new)",
  group: "Image",
  kind: "image",
  provider: "fal",
  refs: { image: 14 },
  params: [
    { key: "resolution", label: "Resolution", type: "select", options: Object.keys(NANO21_PRICE), default: "2K", help: "long side ≈ 1024 / 2048 / 4096 px" },
    {
      key: "aspect_ratio",
      label: "Aspect",
      type: "select",
      options: ["auto", "9:16", "16:9", "1:1", "4:5", "3:4", "2:3", "3:2", "4:3", "5:4", "21:9"],
      default: "auto",
    },
    { key: "thinking_level", label: "Thinking", type: "select", options: ["minimal", "medium", "high"], default: "medium", help: "more thinking = better prompt adherence, slightly higher cost" },
    { key: "num_images", label: "Images", type: "number", min: 1, max: 4, default: 1 },
    { key: "seed", label: "Seed", type: "number", default: null },
  ],
  note: "Google's newest image model: stronger subject consistency, text and editing than Nano Banana 2, at about half the price.",
  estimate(p, refs) {
    const each = NANO21_PRICE[p.resolution];
    return {
      usd: each * p.num_images,
      approx: true, // billed by tokens: long prompts, many references or high thinking add a little
      lines: [`${p.num_images} × ~$${each.toFixed(3)} (${p.resolution}, ${p.thinking_level} thinking)`],
      warnings: refs.image.length > 4 ? ["Many reference images add input tokens — the real cost can be a bit higher"] : [],
    };
  },
  build(prompt, p, refs) {
    const input: Record<string, unknown> = {
      prompt,
      resolution: p.resolution,
      aspect_ratio: p.aspect_ratio,
      thinking_level: p.thinking_level,
      num_images: p.num_images,
      output_format: "png",
    };
    if (p.seed != null) input.seed = p.seed;
    if (refs.image.length) return { provider: "fal", endpoint: "google/nano-banana-2.1/edit", input: { ...input, image_urls: refs.image.map(url) } };
    return { provider: "fal", endpoint: "google/nano-banana-2.1", input };
  },
};

// ---------- Kling v3 Pro (fal; per second) ----------

const klingV3: ModelDef = {
  id: "kling-v3-pro",
  label: "Kling v3 Pro · fal",
  group: "Video — people OK",
  kind: "video",
  provider: "fal",
  refs: { image: 2 },
  frames: "always",
  params: [
    { key: "duration", label: "Seconds", type: "number", min: 3, max: 15, default: 5 },
    { key: "aspect_ratio", label: "Aspect (text only)", type: "select", options: ["9:16", "16:9", "1:1"], default: "9:16" },
    { key: "generate_audio", label: "Audio", type: "boolean", default: true },
  ],
  note: "Add a start frame, and optionally an end frame — Kling animates from one to the other. No images = text to video.",
  estimate(p) {
    const rate = p.generate_audio ? 0.168 : 0.112;
    return { usd: rate * p.duration, approx: false, lines: [`${p.duration}s × $${rate}/s`], warnings: [] };
  },
  build(prompt, p, refs) {
    const input: Record<string, unknown> = { prompt, duration: String(p.duration), generate_audio: p.generate_audio };
    if (refs.image.length) {
      return {
        provider: "fal",
        endpoint: "fal-ai/kling-video/v3/pro/image-to-video",
        input: { ...input, start_image_url: url(refs.image[0]), ...(refs.image[1] ? { end_image_url: url(refs.image[1]) } : {}) },
      };
    }
    return { provider: "fal", endpoint: "fal-ai/kling-video/v3/pro/text-to-video", input: { ...input, aspect_ratio: p.aspect_ratio } };
  },
};

// ---------- Kling 4.5 Preview (fal; Dec 2026; 3–45 s, native audio, 1080p or 480p draft) ----------
// fal.ai/models/kling/v4.5-preview/image-to-video on 2026-12-22: $0.246/s at 1080p, $0.066/s at 480p (Draft Mode).
const KLING45_PRICE: Record<string, number> = { "480p": 0.066, "1080p": 0.246 };

const kling45: ModelDef = {
  id: "kling-4.5-preview",
  label: "Kling 4.5 Preview · fal (newest · up to 45 s)",
  group: "Video — people OK",
  kind: "video",
  provider: "fal",
  refs: { image: 2 },
  frames: "always",
  params: [
    { key: "duration", label: "Seconds", type: "number", min: 3, max: 45, default: 10 },
    { key: "resolution", label: "Resolution", type: "select", options: ["1080p", "480p"], default: "1080p", help: "480p = cheap draft" },
    { key: "aspect_ratio", label: "Aspect (text only)", type: "select", options: ["9:16", "16:9", "1:1", "4:3", "3:4", "21:9", "auto"], default: "9:16" },
  ],
  note: "Kling's newest model (Dec 2026): up to 45 s with native sound. Add a start frame and optionally an end frame (call them @image_1 / @image_2 in the prompt); no images = text to video.",
  estimate(p) {
    const rate = KLING45_PRICE[p.resolution] ?? KLING45_PRICE["1080p"];
    return { usd: rate * p.duration, approx: true, lines: [`${p.duration}s × $${rate}/s (${p.resolution}, sound included)`], warnings: [] };
  },
  build(prompt, p, refs) {
    const input: Record<string, unknown> = { prompt, duration: p.duration, resolution: p.resolution };
    if (refs.image.length) {
      return {
        provider: "fal",
        endpoint: "kling/v4.5-preview/image-to-video",
        input: { ...input, start_image_url: url(refs.image[0]), ...(refs.image[1] ? { end_image_url: url(refs.image[1]) } : {}) },
      };
    }
    return { provider: "fal", endpoint: "kling/v4.5-preview/text-to-video", input: { ...input, aspect_ratio: p.aspect_ratio } };
  },
};

// ---------- Meta Muse Video 2 (fal; 4–30 s, 720p, $0.08/s) ----------
const MUSE2_USD_PER_SECOND = 0.08;

const museVideo2: ModelDef = {
  id: "muse-video-2",
  label: "Meta Muse Video 2 · fal (cheap · up to 30 s)",
  group: "Video — people OK",
  kind: "video",
  provider: "fal",
  refs: { image: 1 },
  frames: "always",
  params: [
    { key: "duration", label: "Seconds", type: "number", min: 4, max: 30, default: 5 },
    { key: "aspect_ratio", label: "Aspect", type: "select", options: ["9:16", "16:9", "1:1", "4:3", "3:4", "21:9", "auto"], default: "9:16", help: "auto = follow the start image" },
  ],
  note: "Meta's Muse Video 2: 720p, up to 30 s, $0.08 per second. Add a start frame to animate it, or none for text to video.",
  estimate(p) {
    return { usd: MUSE2_USD_PER_SECOND * p.duration, approx: false, lines: [`${p.duration}s × $${MUSE2_USD_PER_SECOND}/s (720p)`], warnings: [] };
  },
  build(prompt, p, refs) {
    const input: Record<string, unknown> = { prompt, duration: p.duration, resolution: "720p" };
    if (p.aspect_ratio !== "auto") input.aspect_ratio = p.aspect_ratio;
    if (refs.image.length) return { provider: "fal", endpoint: "meta/muse-video-2/image-to-video", input: { ...input, image_url: url(refs.image[0]) } };
    return { provider: "fal", endpoint: "meta/muse-video-2/text-to-video", input };
  },
};

// ---------- MiniMax H3 (fal; per second by resolution) ----------

// Standard fal prices (the 50% launch promo ended 2026-09-30). Turbo is half of Max.
const MINIMAX_PRICE: Record<string, number> = { "480P": 0.05, "768P": 0.08, "1080P": 0.16 };

const minimax: ModelDef = {
  id: "minimax-h3",
  label: "MiniMax H3 · fal (cheapest)",
  group: "Video — people OK",
  kind: "video",
  provider: "fal",
  refs: { image: 9, video: 3, audio: 3 },
  params: [
    { key: "tier", label: "Tier", type: "select", options: ["max", "turbo"], default: "max", help: "turbo = half price, no reference mode" },
    { key: "resolution", label: "Resolution", type: "select", options: ["480P", "768P", "1080P"], default: "1080P" },
    { key: "duration", label: "Seconds", type: "number", min: 5, max: 15, default: 5 },
    { key: "aspect_ratio", label: "Aspect", type: "select", options: ["9:16", "16:9", "1:1", "4:3", "3:4", "21:9"], default: "9:16" },
    {
      key: "image_role",
      label: "Images as",
      type: "select",
      options: ["first_frame", "first_last", "reference"],
      default: "first_frame",
      help: "first_frame / first_last animate from frames; reference = up to 9 images + 3 videos + 3 audio",
    },
    { key: "prompt_expansion", label: "Prompt rewrite", type: "select", options: ["balanced", "quality", "disabled"], default: "balanced" },
    { key: "seed", label: "Seed", type: "number", default: null },
  ],
  note: "Generates audio natively. Frame modes use the image's aspect ratio.",
  validate(p, refs) {
    const hasMedia = refs.video.length + refs.audio.length > 0;
    const mode = minimaxMode(p, refs);
    if (mode === "reference" && p.tier === "turbo") throw new Error("Turbo has no reference mode — use tier max");
    if (mode !== "reference" && hasMedia) throw new Error("Video/audio references need image_role = reference");
    if (p.image_role === "first_last" && refs.image.length !== 2) throw new Error("first_last needs exactly 2 images");
    if (p.image_role === "first_frame" && refs.image.length > 1) throw new Error("first_frame takes 1 image — use reference for more");
  },
  estimate(p, refs) {
    const rate = MINIMAX_PRICE[p.resolution] / (p.tier === "turbo" ? 2 : 1);
    const usd = rate * p.duration;
    const reference = minimaxMode(p, refs) === "reference";
    return {
      usd,
      approx: reference,
      lines: [`${p.duration}s × $${rate.toFixed(3)}/s (${p.tier}, ${p.resolution})`],
      warnings: reference ? ["Reference mode adds a small charge for reference tokens beyond the free 4,096"] : [],
    };
  },
  build(prompt, p, refs) {
    const base = p.tier === "turbo" ? "minimax/h3-max-turbo" : "minimax/h3-max";
    const input: Record<string, unknown> = { prompt, resolution: p.resolution, duration: p.duration, prompt_expansion_mode: p.prompt_expansion };
    if (p.seed != null) input.seed = p.seed;
    const mode = minimaxMode(p, refs);
    if (mode === "reference") {
      return {
        provider: "fal",
        endpoint: `${base}/reference-to-video`,
        input: {
          ...input,
          aspect_ratio: p.aspect_ratio,
          ...(refs.image.length ? { reference_image_urls: refs.image.map(url) } : {}),
          ...(refs.video.length ? { reference_video_urls: refs.video.map(url) } : {}),
          ...(refs.audio.length ? { reference_audio_urls: refs.audio.map(url) } : {}),
        },
      };
    }
    if (mode === "frames") {
      return {
        provider: "fal",
        endpoint: `${base}/image-to-video`,
        input: { ...input, image_url: url(refs.image[0]), ...(refs.image[1] ? { end_image_url: url(refs.image[1]) } : {}) },
      };
    }
    return { provider: "fal", endpoint: `${base}/text-to-video`, input: { ...input, aspect_ratio: p.aspect_ratio } };
  },
};

function minimaxMode(p: Params, refs: Refs) {
  if (p.image_role === "reference" && refs.image.length + refs.video.length + refs.audio.length > 0) return "reference";
  if (refs.image.length) return "frames";
  return "text";
}

// ---------- Topaz video upscale (fal; per second by output resolution) ----------

const topaz: ModelDef = {
  id: "topaz-upscale",
  label: "Topaz Video Upscale · fal",
  group: "Tools",
  kind: "video",
  provider: "fal",
  refs: { video: 1 },
  params: [
    { key: "target", label: "Target", type: "select", options: ["1080p", "4k", "2x"], default: "1080p" },
    {
      key: "model",
      label: "Topaz model",
      type: "select",
      options: ["Proteus", "Starlight Fast 2", "Starlight Precise 2.5", "Artemis HQ", "Gaia 2", "Nyx"],
      default: "Proteus",
    },
    { key: "fps60", label: "60 fps", type: "boolean", default: false },
  ],
  noPrompt: true,
  note: "Prompt is ignored. Pick a video from the library (Upscale button) or upload one.",
  validate(_p, refs) {
    if (refs.video.length !== 1) throw new Error("Topaz needs exactly 1 video");
  },
  estimate(p, refs) {
    const v = refs.video[0];
    const warnings: string[] = [];
    if (!v) return { usd: 0, approx: true, lines: ["Add a video to price the upscale"], warnings };
    const seconds = v.duration ?? 15;
    if (v.duration == null) warnings.push("Unknown video length; assuming 15 s");
    const shortSide = Math.min(v.width ?? 720, v.height ?? 1280);
    const factor = topazFactor(p.target, shortSide);
    const out = shortSide * factor;
    let rate = out <= 720 ? 0.01 : out <= 1080 ? 0.02 : 0.08;
    if (p.fps60) rate *= 2;
    if (p.model === "Gaia 2") rate /= 2;
    return {
      usd: rate * seconds,
      approx: v.duration == null,
      lines: [`${seconds}s × $${rate.toFixed(3)}/s (${shortSide}p → ${Math.round(out)}p, ×${factor.toFixed(2)})`],
      warnings,
    };
  },
  build(_prompt, p, refs) {
    const v = refs.video[0];
    const shortSide = Math.min(v.width ?? 720, v.height ?? 1280);
    const input: Record<string, unknown> = {
      video_url: url(v),
      model: p.model,
      upscale_factor: Math.round(topazFactor(p.target, shortSide) * 100) / 100,
      H264_output: true,
    };
    if (p.fps60) input.target_fps = 60;
    return { provider: "fal", endpoint: "fal-ai/topaz/upscale/video", input };
  },
};

// ---------- Grok Imagine Video 1.5 (xAI) through fal ----------
// Prices from the fal model pages, 2026-12-02. xAI bills a request it refuses on content grounds.
const GROK_RATE: Record<string, number> = { "480p": 0.08, "720p": 0.14, "1080p": 0.25 };
const GROK_MODERATION_WARNING = "xAI still charges when it refuses a request on content grounds";

const grok: ModelDef = {
  id: "grok-imagine-1.5",
  label: "Grok Imagine 1.5 · fal (xAI)",
  group: "Video — Grok",
  kind: "video",
  provider: "fal",
  refs: { image: 7 },
  params: [
    { key: "resolution", label: "Resolution", type: "select", options: ["480p", "720p", "1080p"], default: "720p", help: "reference mode: 480p or 720p only" },
    { key: "ratio", label: "Aspect", type: "select", options: ["9:16", "16:9", "1:1", "4:3", "3:4", "3:2", "2:3", "21:9", "5:2"], default: "9:16", help: "frame modes follow the image" },
    { key: "duration", label: "Seconds", type: "number", min: 1, max: 15, default: 6 },
    { key: "generate_audio", label: "Audio", type: "boolean", default: true },
    {
      key: "image_role",
      label: "Images as",
      type: "select",
      options: ["reference", "first_frame", "first_last"],
      default: "reference",
      help: "reference = up to 7 images (@Image 1…); first_frame / first_last = animate from frames",
    },
  ],
  note: "xAI's Grok Imagine Video 1.5 with native sound and speech, up to 15 s. Note: xAI charges even when it refuses a request.",
  validate(p, refs) {
    if (p.image_role === "first_frame" && refs.image.length !== 1) throw new Error("first_frame needs exactly 1 image");
    if (p.image_role === "first_last" && refs.image.length !== 2) throw new Error("first_last needs exactly 2 images (first, last)");
    if (p.image_role === "reference" && refs.image.length && p.resolution === "1080p") throw new Error("Grok reference mode goes up to 720p — pick 480p or 720p");
  },
  estimate(p, refs) {
    const rate = GROK_RATE[p.resolution];
    const images = refs.image.length;
    return {
      usd: rate * p.duration + 0.01 * images,
      approx: false,
      lines: [`${p.duration}s × $${rate.toFixed(2)}/s (${p.resolution})${images ? ` + ${images} image(s) × $0.01` : ""}`],
      warnings: [GROK_MODERATION_WARNING],
    };
  },
  build(prompt, p, refs) {
    const input: Record<string, unknown> = { prompt, duration: p.duration, resolution: p.resolution, generate_audio: p.generate_audio };
    if (!refs.image.length) {
      return { provider: "fal", endpoint: "xai/grok-imagine-video/v1.5/text-to-video", input: { ...input, aspect_ratio: p.ratio } };
    }
    if (p.image_role !== "reference") {
      input.image_url = url(refs.image[0]);
      if (refs.image[1]) input.end_image_url = url(refs.image[1]);
      return { provider: "fal", endpoint: "xai/grok-imagine-video/v1.5/image-to-video", input };
    }
    // The studio labels references "@Image 1…"; Grok 1.5 expects <IMAGE_0>, <IMAGE_1>, …
    input.prompt = prompt.replace(/@Image\s*(\d+)/gi, (_m, n) => `<IMAGE_${Number(n) - 1}>`);
    return {
      provider: "fal",
      endpoint: "xai/grok-imagine-video/v1.5/reference-to-video",
      input: { ...input, aspect_ratio: p.ratio, reference_image_urls: refs.image.map(url) },
    };
  },
};

// Extend: continues a 2–15 s clip; the result is the original plus the new part. Priced at the 720p rate to be safe.
const grokExtend: ModelDef = {
  id: "grok-extend",
  label: "Grok Extend video · fal (xAI)",
  group: "Video — Grok",
  kind: "video",
  provider: "fal",
  refs: { video: 1 },
  params: [{ key: "duration", label: "Add seconds", type: "number", min: 2, max: 10, default: 6 }],
  note: "Add one video (2–15 s, MP4) and describe what happens next. Returns the original with the continuation attached. xAI charges even when it refuses a request.",
  validate(_p, refs) {
    if (refs.video.length !== 1) throw new Error("Grok Extend needs exactly 1 video");
    const d = refs.video[0].duration;
    if (d != null && (d < 2 || d > 15)) throw new Error(`Grok Extend takes a video of 2–15 s (this one is ${d.toFixed(1)} s)`);
  },
  estimate(p, refs) {
    const warnings = [GROK_MODERATION_WARNING];
    const input = refs.video[0]?.duration ?? 15;
    if (refs.video[0] && refs.video[0].duration == null) warnings.push("Unknown video length; assuming 15 s");
    return {
      usd: 0.07 * p.duration + 0.01 * input,
      approx: true,
      lines: [`${p.duration}s new × $0.07/s + ${input.toFixed(1)}s input × $0.01/s`],
      warnings,
    };
  },
  build(prompt, p, refs) {
    return { provider: "fal", endpoint: "xai/grok-imagine-video/extend-video", input: { prompt, duration: p.duration, video_url: url(refs.video[0]) } };
  },
};

// ---------- HappyWan (Alibaba), direct from Alibaba Cloud Model Studio ----------
// List prices checked 2026-12-08. Input video and output video are both billed per second at the rate of the
// output resolution. The Singapore ("International") workspace costs more than the Global ones (US, Frankfurt,
// Tokyo, Hong Kong). Failed tasks are not charged.
const HAPPYWAN_RATE = {
  global: { "480P": 0.041256, "720P": 0.082513, "1080P": 0.165025 },
  singapore: { "480P": 0.05, "720P": 0.1, "1080P": 0.2 },
} as const;
const happywanRate = (resolution: string) =>
  HAPPYWAN_RATE[/ap-southeast-1|dashscope-intl/.test(dashscopeBase()) ? "singapore" : "global"][resolution as "480P" | "720P" | "1080P"];

const happywan: ModelDef = {
  id: "happywan",
  label: "HappyWan · Alibaba direct (up to 45 s)",
  group: "Video — people OK",
  kind: "video",
  provider: "dashscope",
  refs: { image: 50, video: 10, audio: 10 },
  params: [
    { key: "resolution", label: "Resolution", type: "select", options: ["480P", "720P", "1080P"], default: "720P" },
    { key: "ratio", label: "Aspect", type: "select", options: ["9:16", "16:9", "1:1", "4:3", "3:4", "21:9", "adaptive"], default: "9:16", help: "frame, extend and edit modes always follow the input" },
    { key: "duration", label: "Seconds", type: "number", min: 2, max: 45, default: 5, help: "ignored in edit mode (keeps the video's length)" },
    { key: "generate_audio", label: "Audio", type: "boolean", default: true },
    {
      key: "image_role",
      label: "Mode",
      type: "select",
      options: ["reference", "first_frame", "first_last", "last_frame", "extend", "edit"],
      default: "reference",
      help: "reference = images/videos/audio as Image 1, Video 1, Audio 1…; frames = animate from images; extend / edit = 1 video",
    },
    { key: "seed", label: "Seed", type: "number", default: null, help: "empty = random" },
  ],
  note: "Alibaba's newest video model, straight from Alibaba Cloud (no middleman): up to 45 s with sound in one take. Needs an Alibaba Model Studio key and workspace URL under Keys.",
  validate(p, refs) {
    const mode = p.image_role;
    const media = refs.video.length + refs.audio.length;
    if (mode === "first_frame" && refs.image.length !== 1) throw new Error("first_frame needs exactly 1 image");
    if (mode === "last_frame" && refs.image.length !== 1) throw new Error("last_frame needs exactly 1 image");
    if (mode === "first_last" && refs.image.length !== 2) throw new Error("first_last needs exactly 2 images (first, last)");
    if (["first_frame", "last_frame", "first_last"].includes(mode) && media) throw new Error("Frame modes take images only — use reference mode for video or audio");
    if ((mode === "extend" || mode === "edit") && refs.video.length !== 1) throw new Error(`${mode} needs exactly 1 video`);
    const total = refs.video.reduce((s, v) => s + (v.duration ?? 0), 0);
    if (total > 45) throw new Error(`HappyWan accepts at most 45 s of reference video in total (you have ${total.toFixed(0)} s)`);
  },
  estimate(p, refs) {
    const rate = happywanRate(p.resolution);
    const warnings: string[] = [];
    let input = 0;
    for (const v of refs.video) {
      if (v.duration == null) warnings.push(`Unknown length for ${v.name}; assuming 15 s`);
      input += v.duration ?? 15;
    }
    const output = p.image_role === "edit" ? input : p.duration;
    return {
      usd: rate * (output + input),
      approx: true,
      lines: [`${output}s out${input ? ` + ${input.toFixed(1)}s video in` : ""} × $${rate.toFixed(3)}/s (${p.resolution})`],
      warnings,
    };
  },
  build(prompt, p, refs) {
    const mode = p.image_role;
    const parameters: Record<string, unknown> = { resolution: p.resolution, ratio: p.ratio, duration: p.duration, audio: p.generate_audio, watermark: false };
    if (p.seed != null) parameters.seed = p.seed;
    // The studio labels references "@Image 1"; HappyWan reads "Image 1", "Video 1", "Audio 1".
    const text = prompt.replace(/@(Image|Video|Audio)\s*(\d+)/gi, (_m, k, n) => `${k[0].toUpperCase()}${k.slice(1).toLowerCase()} ${n}`);
    const media: { type: string; url: string }[] = [];
    let task = "auto";
    if (mode === "first_frame" || mode === "first_last") {
      media.push({ type: "first_frame", url: url(refs.image[0]) });
      if (refs.image[1]) media.push({ type: "last_frame", url: url(refs.image[1]) });
      parameters.ratio = "adaptive";
    } else if (mode === "last_frame") {
      media.push({ type: "last_frame", url: url(refs.image[0]) });
      parameters.ratio = "adaptive";
    } else {
      for (const a of refs.image) media.push({ type: "reference_image", url: url(a) });
      for (const a of refs.video) media.push({ type: "reference_video", url: url(a) });
      for (const a of refs.audio) media.push({ type: "reference_audio", url: url(a) });
      if (mode === "extend" || mode === "edit") {
        task = mode;
        parameters.ratio = "adaptive";
        if (mode === "edit") parameters.duration = -1;
      } else if (media.length) {
        task = "reference";
      }
    }
    parameters.reference_task_type = task;
    const input: Record<string, unknown> = { prompt: text };
    if (media.length) input.media = media;
    return { provider: "dashscope", body: { model: "happywan", input, parameters } };
  },
  actualCost(result, p) {
    const u = result?.usage;
    if (!u) return undefined;
    const out = Number(u.output_video_duration ?? u.duration ?? 0);
    const inp = Number(u.input_video_duration ?? 0);
    return out ? happywanRate(p.resolution) * (out + inp) : undefined;
  },
};

// ---------- FLUX 3.1 Video (Black Forest Labs), direct from BFL ----------
// Released 2026-12-09. List $/s of output by mode and resolution; references raise the rate slightly and are not
// billed themselves. Launch discount: 50% until 2026-12-23, 25% until 2027-01-06 (applied automatically).
const FLUX31_RATE = {
  quality: { plain: { hd: 0.12, fhd: 0.22, qhd: 0.28, uhd: 0.41 }, refs: { hd: 0.13, fhd: 0.23, qhd: 0.3, uhd: 0.44 } },
  fast: { plain: { hd: 0.1, fhd: 0.2, qhd: 0.26, uhd: 0.39 }, refs: { hd: 0.11, fhd: 0.21, qhd: 0.28, uhd: 0.42 } },
} as const;
const FLUX_RES_LABEL: Record<string, string> = { hd: "720p", fhd: "1080p", qhd: "1440p", uhd: "4K" };
function flux31Discount(now = new Date()) {
  if (now < new Date("2026-12-23T00:00:00Z")) return { factor: 0.5, note: "launch price −50% until Dec 23" };
  if (now < new Date("2027-01-06T00:00:00Z")) return { factor: 0.75, note: "launch price −25% until Jan 6" };
  return { factor: 1, note: "" };
}

const flux31: ModelDef = {
  id: "flux-3.1-video",
  label: "FLUX 3.1 Video · BFL direct (new)",
  group: "Video — FLUX",
  kind: "video",
  provider: "bfl",
  refs: { image: 8, video: 8, audio: 8 },
  params: [
    { key: "mode", label: "Mode", type: "select", options: ["quality", "fast"], default: "quality", help: "fast = quicker and cheaper, good for drafts" },
    { key: "resolution", label: "Resolution", type: "select", options: ["hd", "fhd", "qhd", "uhd"], default: "fhd", help: "hd 720p · fhd 1080p · qhd 1440p · uhd 4K" },
    { key: "ratio", label: "Aspect", type: "select", options: ["9:16", "16:9", "1:1", "4:3", "3:4", "21:9", "2:1", "9:21", "auto"], default: "9:16" },
    { key: "duration", label: "Seconds", type: "number", min: 5, max: 20, default: 6 },
    {
      key: "image_role",
      label: "Images as",
      type: "select",
      options: ["reference", "first_frame"],
      default: "reference",
      help: "reference = up to 8 images, videos or audio (image 1, video 1…); first_frame = animate one image",
    },
  ],
  note: "Black Forest Labs' newest video model, straight from BFL: 5–20 s with sound, up to 8 references (images, clips, audio) or a start frame. Needs a BFL API key under Keys.",
  validate(p, refs) {
    const total = refs.image.length + refs.video.length + refs.audio.length;
    if (total > 8) throw new Error(`FLUX 3.1 takes up to 8 references in total (you have ${total})`);
    if (p.image_role === "first_frame" && (refs.image.length !== 1 || refs.video.length || refs.audio.length)) {
      throw new Error("first_frame takes exactly 1 image and no video or audio — use reference mode for more");
    }
  },
  estimate(p, refs) {
    const withRefs = p.image_role === "reference" && refs.image.length + refs.video.length + refs.audio.length > 0;
    const list = FLUX31_RATE[p.mode as "quality" | "fast"][withRefs ? "refs" : "plain"][p.resolution as "hd" | "fhd" | "qhd" | "uhd"];
    const d = flux31Discount();
    const rate = list * d.factor;
    return {
      usd: rate * p.duration,
      approx: false,
      lines: [`${p.duration}s × $${rate.toFixed(3)}/s (${p.mode}, ${FLUX_RES_LABEL[p.resolution]}${withRefs ? ", with references" : ""}${d.note ? `, ${d.note}` : ""})`],
      warnings: [],
    };
  },
  build(prompt, p, refs) {
    // The studio labels references "@Image 1"; FLUX 3.1 reads "image 1", "video 1", "audio 1".
    const text = prompt.replace(/@(Image|Video|Audio)\s*(\d+)/gi, (_m, k, n) => `${k.toLowerCase()} ${n}`);
    const body: Record<string, unknown> = { prompt: text, mode: p.mode, resolution: p.resolution, aspect_ratio: p.ratio, duration: p.duration };
    if (p.image_role === "first_frame" && refs.image[0]) {
      body.start_frame = url(refs.image[0]);
    } else {
      const references = [
        ...refs.image.map((a) => ({ type: "image", url: url(a) })),
        ...refs.video.map((a) => ({ type: "video", url: url(a) })),
        ...refs.audio.map((a) => ({ type: "audio", url: url(a) })),
      ];
      if (references.length) body.references = references;
    }
    return { provider: "bfl", endpoint: "flux-3.1-video", body };
  },
};

// ---------- Voice (text to speech) ----------
// The prompt box holds the exact text to speak, in any language. Prices from the fal model pages, 2026-12-02.

const ELEVEN_VOICES = ["Rachel", "Aria", "Roger", "Sarah", "Laura", "Charlie", "George", "Callum", "River", "Liam", "Charlotte", "Alice", "Matilda", "Will", "Jessica", "Eric", "Chris", "Brian", "Daniel", "Lily", "Bill"];

const elevenV3: ModelDef = {
  id: "elevenlabs-v3",
  label: "ElevenLabs v3 · voice from text",
  group: "Voice & lip sync",
  kind: "audio",
  provider: "fal",
  refs: {},
  params: [
    {
      key: "voice",
      label: "Voice",
      type: "select",
      options: ELEVEN_VOICES,
      default: "George",
    },
    { key: "language", label: "Language", type: "select", options: ["auto", "he", "en", "es", "fr", "de", "nl", "ar", "ru"], default: "auto", help: "auto = detected from the text" },
    { key: "stability", label: "Stability", type: "number", min: 0, max: 1, default: 0.5, help: "lower = more expressive, higher = more even" },
  ],
  note: "Type the exact words to speak (Hebrew is fine). Emotion tags like [laughs] or [whispers] work inside the text. Use the result as the audio for a lip sync.",
  estimate(_p, _refs, prompt = "") {
    return { usd: (prompt.length / 1000) * 0.1, approx: false, lines: [`${prompt.length} characters × $0.10 per 1,000`], warnings: [] };
  },
  build(prompt, p) {
    const input: Record<string, unknown> = { text: prompt, voice: p.voice, stability: p.stability };
    if (p.language !== "auto") input.language_code = p.language;
    return { provider: "fal", endpoint: "fal-ai/elevenlabs/tts/eleven-v3", input };
  },
};

// ---------- Voice to voice: same words, timing and emotion, spoken in another voice ----------
const elevenVoiceChanger: ModelDef = {
  id: "elevenlabs-voice-changer",
  label: "ElevenLabs · voice to voice",
  group: "Voice & lip sync",
  kind: "audio",
  provider: "fal",
  refs: { audio: 1 },
  noPrompt: true,
  params: [
    { key: "voice", label: "Voice", type: "select", options: ELEVEN_VOICES, default: "George" },
    { key: "stability", label: "Stability", type: "number", min: 0, max: 1, default: 0.5, help: "lower = more expressive, higher = more even" },
    { key: "similarity", label: "Similarity", type: "number", min: 0, max: 1, default: 0.75, help: "how closely to match the new voice" },
    { key: "remove_noise", label: "Remove background noise", type: "select", options: ["no", "yes"], default: "no", help: "cleans the recording before changing the voice" },
  ],
  note: "Add one audio clip of someone speaking (up to 5 minutes, Hebrew is fine). The same words, timing and emotion come back in the chosen voice. Prompt is ignored.",
  validate(_p, refs) {
    if (refs.audio.length !== 1) throw new Error("Voice to voice needs exactly 1 audio clip");
  },
  estimate(_p, refs) {
    const a = refs.audio[0];
    if (!a) return { usd: 0, approx: true, lines: ["Add an audio clip to price the voice change"], warnings: [] };
    const warnings: string[] = [];
    const seconds = a.duration ?? (warnings.push("Unknown clip length; assuming 60 s"), 60);
    if (seconds > 300) warnings.push("ElevenLabs accepts up to 5 minutes per clip");
    return { usd: (seconds / 60) * 0.3, approx: a.duration == null, lines: [`${seconds.toFixed(1)}s × $0.30 per minute`], warnings };
  },
  build(_prompt, p, refs) {
    return {
      provider: "fal",
      endpoint: "fal-ai/elevenlabs/voice-changer",
      input: {
        audio_url: url(refs.audio[0]),
        voice: p.voice,
        model_id: "eleven_multilingual_sts_v2",
        stability: p.stability,
        similarity_boost: p.similarity,
        remove_background_noise: p.remove_noise === "yes",
      },
    };
  },
};

const GEMINI_VOICES = ["Kore", "Achernar", "Achird", "Algenib", "Algieba", "Alnilam", "Aoede", "Autonoe", "Callirrhoe", "Charon", "Despina", "Enceladus", "Erinome", "Fenrir", "Gacrux", "Iapetus", "Laomedeia", "Leda", "Orus", "Pulcherrima", "Puck", "Rasalgethi", "Sadachbia", "Sadaltager", "Schedar", "Sulafat", "Umbriel", "Vindemiatrix", "Zephyr", "Zubenelgenubi"];
const GEMINI_LANGUAGES = ["auto", "Hebrew (Israel)", "English (US)", "English (UK)", "Spanish (Spain)", "French (France)", "German (Germany)", "Dutch (Netherlands)", "Arabic (World)", "Russian (Russia)"];

const geminiTts: ModelDef = {
  id: "gemini-tts",
  label: "Google Gemini TTS · voice from text",
  group: "Voice & lip sync",
  kind: "audio",
  provider: "fal",
  refs: {},
  params: [
    { key: "voice", label: "Voice", type: "select", options: GEMINI_VOICES, default: "Kore" },
    { key: "quality", label: "Quality", type: "select", options: ["flash", "pro"], default: "flash", help: "pro = best quality, double price" },
    { key: "language", label: "Language", type: "select", options: GEMINI_LANGUAGES, default: "auto", help: "auto = detected from the text" },
  ],
  note: "Type the exact words to speak (Hebrew is fine). Direct the delivery inside the text, e.g. \"Say warmly and slowly: …\" or [whispering], [excited].",
  estimate(p, _refs, prompt = "") {
    // Billed by tokens: $0.50 / M input, $10 / M output (×2 for pro). Speech is about 25 output tokens per second
    // and roughly 14 characters per second, so this is an upper-leaning estimate.
    const seconds = Math.max(1, prompt.length / 14);
    const usd = ((prompt.length / 3) * 0.5 + seconds * 25 * 10) / 1e6 * (p.quality === "pro" ? 2 : 1);
    return { usd, approx: true, lines: [`about ${Math.round(seconds)}s of speech (${p.quality})`], warnings: [] };
  },
  build(prompt, p) {
    const input: Record<string, unknown> = { prompt, voice: p.voice, model: p.quality === "pro" ? "gemini-2.5-pro-tts" : "gemini-2.5-flash-tts" };
    if (p.language !== "auto") input.language_code = p.language;
    return { provider: "fal", endpoint: "fal-ai/gemini-tts", input };
  },
};

// ---------- Lip sync: one video + one audio clip → the same video speaking that audio ----------

function lipsyncSeconds(refs: Refs, warnings: string[]) {
  const v = refs.video[0];
  const a = refs.audio[0];
  if (v?.duration == null && a?.duration == null) {
    warnings.push("Unknown clip length; assuming 15 s");
    return 15;
  }
  // The result is as long as the shorter clip in cut_off mode; price for the longer one to stay on the safe side.
  return Math.max(v?.duration ?? 0, a?.duration ?? 0);
}

function lipsync(id: string, label: string, endpoint: string, usdPerMinute: number, modes: boolean): ModelDef {
  return {
    id,
    label,
    group: "Voice & lip sync",
    kind: "video",
    provider: "fal",
    refs: { video: 1, audio: 1 },
    noPrompt: true,
    params: modes
      ? [{ key: "sync_mode", label: "If lengths differ", type: "select", options: ["cut_off", "loop", "bounce", "silence", "remap"], default: "cut_off", help: "cut_off = stop at the shorter clip; loop / bounce = repeat the video; remap = retime the video to the audio" }]
      : [],
    note: "Add one video of the person and one audio clip (upload, or a voice made here → Use as reference). Prompt is ignored.",
    validate(_p, refs) {
      if (refs.video.length !== 1 || refs.audio.length !== 1) throw new Error("Lip sync needs exactly 1 video and 1 audio clip");
    },
    estimate(_p, refs) {
      const warnings: string[] = [];
      if (!refs.video.length || !refs.audio.length) return { usd: 0, approx: true, lines: ["Add a video and an audio clip to price the lip sync"], warnings };
      const seconds = lipsyncSeconds(refs, warnings);
      return { usd: (seconds / 60) * usdPerMinute, approx: true, lines: [`${seconds.toFixed(1)}s × $${usdPerMinute.toFixed(2)} per minute`], warnings };
    },
    build(_prompt, p, refs) {
      const input: Record<string, unknown> = { video_url: url(refs.video[0]), audio_url: url(refs.audio[0]) };
      if (modes) input.sync_mode = p.sync_mode;
      return { provider: "fal", endpoint, input };
    },
  };
}

const sync3 = lipsync("sync-3", "sync-3 Lipsync · best quality", "fal-ai/sync-lipsync/v3", 8, true);
const veedLipsync = lipsync("veed-lipsync", "VEED Lipsync · cheap", "veed/lipsync", 0.4, false);
const sync2Pro = lipsync("sync-2-pro", "sync-2 Pro Lipsync · keeps teeth & face detail", "fal-ai/sync-lipsync/v2/pro", 5, true);

// ---------- Talking photo: one image + one audio clip → a video of that person speaking the audio ----------
// All fal, billed per second of output (= the audio length). Prices checked on fal.ai on 2026-12-30.

type TalkingOpts = {
  id: string;
  label: string;
  endpoint: string;
  /** USD per output second, by resolution (key "" when the model has no resolution choice). */
  rates: Record<string, number>;
  /** Longest audio the model accepts, by resolution. */
  maxSeconds?: Record<string, number>;
  prompt: "none" | "optional" | "required";
  extraParams?: ParamSpec[];
  extraInput?(p: Params, seconds: number): Record<string, unknown>;
};

function talkingPhoto(o: TalkingOpts): ModelDef {
  const resolutions = Object.keys(o.rates).filter((r) => r);
  const params: ParamSpec[] = resolutions.length > 1
    ? [{ key: "resolution", label: "Resolution", type: "select", options: resolutions, default: resolutions[0] }]
    : [];
  const rateOf = (p: Params) => o.rates[(p.resolution as string) ?? ""] ?? o.rates[resolutions[0] ?? ""];
  const audioSeconds = (refs: Refs, warnings: string[]) => {
    const d = refs.audio[0]?.duration;
    if (d == null) {
      warnings.push("Unknown audio length; assuming 15 s");
      return 15;
    }
    return d;
  };
  return {
    id: o.id,
    label: o.label,
    group: "Voice & lip sync",
    kind: "video",
    provider: "fal",
    refs: { image: 1, audio: 1 },
    noPrompt: o.prompt === "none" ? true : undefined,
    params: [...params, ...(o.extraParams ?? [])],
    note:
      "Talking photo: add one image of the person and one audio clip (upload, or a voice made here → Use as reference). The video is as long as the audio." +
      (o.prompt === "required" ? " Describe the scene / expression in the prompt." : o.prompt === "optional" ? " Prompt is optional (expression, gestures)." : ""),
    validate(p, refs) {
      if (refs.image.length !== 1 || refs.audio.length !== 1 || refs.video.length) throw new Error("Talking photo needs exactly 1 image and 1 audio clip");
      const max = o.maxSeconds?.[(p.resolution as string) ?? ""] ?? o.maxSeconds?.[""];
      const d = refs.audio[0].duration;
      if (max && d != null && d > max) throw new Error(`Audio is ${d.toFixed(1)} s; this model takes at most ${max} s${resolutions.length > 1 ? ` at ${p.resolution}` : ""}`);
    },
    estimate(p, refs) {
      const warnings: string[] = [];
      if (!refs.image.length || !refs.audio.length) return { usd: 0, approx: true, lines: ["Add an image and an audio clip to price the talking video"], warnings };
      const seconds = audioSeconds(refs, warnings);
      const rate = rateOf(p);
      return { usd: seconds * rate, approx: true, lines: [`${seconds.toFixed(1)}s × $${rate}/s${p.resolution ? ` (${p.resolution})` : ""}`], warnings };
    },
    build(prompt, p, refs) {
      const input: Record<string, unknown> = { image_url: url(refs.image[0]), audio_url: url(refs.audio[0]) };
      if (resolutions.length > 1) input.resolution = p.resolution;
      if (o.prompt === "required") input.prompt = prompt.trim() || "A person talking naturally to the camera";
      else if (o.prompt === "optional" && prompt.trim()) input.prompt = prompt.trim();
      Object.assign(input, o.extraInput?.(p, refs.audio[0]?.duration ?? 15) ?? {});
      return { provider: "fal", endpoint: o.endpoint, input };
    },
  };
}

const omnihuman15 = talkingPhoto({
  id: "omnihuman-1.5",
  label: "OmniHuman 1.5 · talking photo, best acting",
  endpoint: "fal-ai/bytedance/omnihuman/v1.5",
  rates: { "720p": 0.16, "1080p": 0.16 },
  maxSeconds: { "720p": 60, "1080p": 30 },
  prompt: "optional",
  extraParams: [{ key: "turbo_mode", label: "Turbo (faster, slightly lower quality)", type: "boolean", default: false }],
  extraInput: (p) => ({ turbo_mode: !!p.turbo_mode }),
});
const klingAvatarPro = talkingPhoto({
  id: "kling-avatar-v2-pro",
  label: "Kling Avatar 2 Pro · talking photo",
  endpoint: "fal-ai/kling-video/ai-avatar/v2/pro",
  rates: { "": 0.115 },
  prompt: "optional",
});
const klingAvatarStd = talkingPhoto({
  id: "kling-avatar-v2-standard",
  label: "Kling Avatar 2 Standard · talking photo, cheap",
  endpoint: "fal-ai/kling-video/ai-avatar/v2/standard",
  rates: { "": 0.0562 },
  prompt: "optional",
});
const veedFabric = talkingPhoto({
  id: "veed-fabric-1.0",
  label: "VEED Fabric 1.0 · talking photo, long clips",
  endpoint: "veed/fabric-1.0",
  rates: { "480p": 0.08, "720p": 0.15 },
  maxSeconds: { "480p": 300, "720p": 300 },
  prompt: "none",
});
const infinitalk = talkingPhoto({
  id: "infinitalk",
  label: "InfiniTalk · talking photo with body motion",
  endpoint: "fal-ai/infinitalk",
  rates: { "480p": 0.2, "720p": 0.2 },
  maxSeconds: { "480p": 28, "720p": 28 },
  prompt: "required",
  // 25 fps; the model takes 41–721 frames, so the frame count follows the audio.
  extraInput: (_p, seconds) => ({ num_frames: Math.min(721, Math.max(41, Math.ceil(seconds * 25) + 1)) }),
});

function topazFactor(target: string, shortSide: number) {
  if (target === "2x") return 2;
  return Math.max(1, (target === "4k" ? 2160 : 1080) / shortSide);
}

// Order = menu order. GPT Image is the owner's preferred image model.
// Menu order. The owner mostly shoots people, so Seedance through EvoLink (which accepts them) is the default,
// followed by the cheaper MiniMax and Kling; ModelArk's cheaper Seedance is kept for references without people.
export const MODELS: ModelDef[] = [
  seedance20Evolink, seedanceEvolink, seedance26Evolink, kling45, magi2, minimax, museVideo2, klingV3,
  seedance20, seedanceModelArk, seedanceFal,
  gptImage("sunburst"), gptImage("flare"), nanoBanana3, nanoBanana21, nanoBanana,
  happywan, flux31, grok, grokExtend,
  elevenV3, elevenVoiceChanger, geminiTts, sync3, sync2Pro, veedLipsync,
  omnihuman15, klingAvatarPro, klingAvatarStd, veedFabric, infinitalk,
  topaz,
];

export function getModel(id: string) {
  const m = MODELS.find((x) => x.id === id);
  if (!m) throw new Error(`Unknown model: ${id}`);
  return m;
}

/** Fills defaults, coerces types and enforces option/range limits. */
export function normalizeParams(model: ModelDef, raw: Params = {}): Params {
  const out: Params = {};
  for (const spec of model.params) {
    let v = raw[spec.key];
    if (v === undefined || v === "") v = spec.default;
    if (v === null) {
      out[spec.key] = null;
      continue;
    }
    if (spec.type === "number") {
      v = Number(v);
      if (!Number.isFinite(v)) throw new Error(`${spec.label} must be a number`);
      v = Math.round(v);
      if (spec.min != null && v < spec.min) throw new Error(`${spec.label} must be ≥ ${spec.min}`);
      if (spec.max != null && v > spec.max) throw new Error(`${spec.label} must be ≤ ${spec.max}`);
    } else if (spec.type === "boolean") {
      v = v === true || v === "true";
    } else if (spec.aliases?.[v]) {
      v = spec.aliases[v];
    }
    if (spec.type === "select" && spec.options && !spec.options.includes(v)) {
      throw new Error(`${spec.label}: "${v}" is not one of ${spec.options.join(", ")}`);
    }
    out[spec.key] = v;
  }
  return out;
}

export function checkRefs(model: ModelDef, refs: Refs) {
  for (const kind of ["image", "video", "audio"] as const) {
    const max = model.refs[kind] ?? 0;
    if (refs[kind].length > max) {
      throw new Error(max ? `${model.label} accepts up to ${max} ${kind} reference(s)` : `${model.label} does not take ${kind} references`);
    }
  }
}
