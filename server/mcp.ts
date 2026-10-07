// MCP server (stdio, JSON-RPC 2.0, zero dependencies) so Claude can drive the studio from chat.
// It is a thin client of the running Studio app (npm start): pricing, cap and confirmation rules
// are all enforced by the app, not here.
import path from "node:path";
import readline from "node:readline";

const BASE = `http://127.0.0.1:${process.env.STUDIO_PORT || 4477}`;

async function api(route: string, body?: unknown) {
  let res: Response;
  try {
    res = await fetch(`${BASE}${route}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "X-Studio": "1", "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new Error(`Shai Studio is not running at ${BASE}. Start it with \`npm start\` in ~/Projects/studio.`);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

const jobRequest = {
  model: { type: "string", description: "Model id from list_models" },
  prompts: {
    type: "array",
    items: { type: "string" },
    description: "One job per prompt (a shot list). Refer to references as @Image 1, @Video 1, @Audio 1 (Seedance).",
  },
  params: { type: "object", description: "Model params (see list_models); omitted ones use defaults" },
  refs: { type: "array", items: { type: "string" }, description: "Asset ids from upload_reference, in @Image/@Video/@Audio order" },
  count: { type: "number", description: "Variations per prompt (default 1, max 20)" },
  vary_seed: { type: "boolean", description: "Random seed for each variation after the first" },
  draft_of: {
    type: "string",
    description: "Job id of a finished Seedance draft (params.draft = true): renders the same take in 1080p. Other fields are ignored.",
  },
};

// Owner preference: images requested from chat default to 2K (explicit params still win).
const CHAT_DEFAULTS: Record<string, Record<string, unknown>> = {
  "gpt-image-2.5-sunburst": { size: "9:16 · 1440×2560 (2K)" },
  "gpt-image-2.5-flare": { size: "9:16 · 1440×2560 (2K)" },
  "nano-banana-2": { resolution: "2K" },
  "nano-banana-2.1": { resolution: "2K" },
};
const withChatDefaults = (req: any) =>
  req?.draft_of ? req : { ...req, params: { ...(CHAT_DEFAULTS[req?.model] ?? {}), ...(req?.params ?? {}) } };

let libraryDir = "";
const withPaths = (job: any) => ({
  ...job,
  outputs: job.outputs.map((o: any) => ({ kind: o.kind, file: path.join(libraryDir, o.path) })),
});

const tools: Record<string, { description: string; inputSchema: any; run: (a: any) => Promise<unknown> }> = {
  list_models: {
    description: "List models with their params, reference limits and notes, plus provider key status and this month's budget.",
    inputSchema: { type: "object", properties: {} },
    run: async () => {
      const s = await api("/api/state");
      libraryDir = s.libraryDir;
      return { models: s.models, keys: s.keys, budget: s.budget, mock: s.mock, pricesVerified: s.pricesVerified };
    },
  },
  upload_reference: {
    description: "Register a local image/video/audio file (absolute path) as a reference. Returns an asset id for `refs`.",
    inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    run: (a) => api("/api/assets/from-path", { path: a.path }),
  },
  estimate: {
    description: "Price a request without running it. Free. Always call this and show the user the total before generate.",
    inputSchema: { type: "object", properties: jobRequest },
    run: (a) => api("/api/estimate", withChatDefaults(a)),
  },
  generate: {
    description:
      "SPENDS REAL MONEY. Only call after showing the user the estimate and getting their explicit OK in this conversation. " +
      "confirmed_total_usd must be the total the user approved; the app rejects it if the price differs or the monthly cap would be exceeded.",
    inputSchema: {
      type: "object",
      properties: { ...jobRequest, confirmed_total_usd: { type: "number" } },
      required: ["confirmed_total_usd"],
    },
    run: async ({ confirmed_total_usd, ...req }) => {
      const out = await api("/api/jobs", { ...withChatDefaults(req), confirmedTotal: confirmed_total_usd });
      return { jobs: out.jobs.map((j: any) => ({ id: j.id, status: j.status, prompt: j.prompt, cost_estimate: j.cost_estimate })), budget: out.budget };
    },
  },
  list_jobs: {
    description: "Recent jobs (newest first) with status, cost and local output file paths.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", description: "active | queued | running | done | failed | cancelled" },
        model: { type: "string" },
        q: { type: "string", description: "Search prompts" },
        limit: { type: "number" },
      },
    },
    run: async (a) => {
      if (!libraryDir) libraryDir = (await api("/api/state")).libraryDir;
      const qs = new URLSearchParams(Object.entries(a ?? {}).map(([k, v]) => [k, String(v)]));
      const data = await api(`/api/jobs?${qs}`);
      return {
        jobs: data.jobs.map((j: any) => {
          const { refs, ...rest } = withPaths(j);
          return { ...rest, refs: refs.map((r: any) => r.name) };
        }),
        budget: data.budget,
      };
    },
  },
  get_job: {
    description: "One job with full params, references, error and local output file paths.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    run: async (a) => {
      if (!libraryDir) libraryDir = (await api("/api/state")).libraryDir;
      return withPaths(await api(`/api/jobs/${encodeURIComponent(a.id)}`));
    },
  },
  cancel_job: {
    description: "Cancel a job that is still queued (not yet sent to the provider).",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    run: (a) => api(`/api/jobs/${encodeURIComponent(a.id)}/cancel`, {}),
  },
  spend: {
    description: "This month's spend vs cap, spend by model this month, and spend by month.",
    inputSchema: { type: "object", properties: {} },
    run: () => api("/api/spend"),
  },
};

function send(msg: unknown) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function handle(msg: any) {
  const { id, method, params } = msg;
  if (id === undefined) return; // notifications (e.g. notifications/initialized)
  const reply = (result: unknown) => send({ jsonrpc: "2.0", id, result });
  switch (method) {
    case "initialize":
      return reply({
        protocolVersion: params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "shai-studio", version: "0.2.0" },
        instructions:
          "Shai Studio — Shai's local image/video generation studio. Always run `estimate` and get explicit user approval of the price before `generate`. Outputs are saved under ~/Studio/library with a copy in ~/Downloads. Images default to 2K (portrait) unless the user asks otherwise.",
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: Object.entries(tools).map(([name, t]) => ({ name, description: t.description, inputSchema: t.inputSchema })) });
    case "tools/call": {
      const tool = tools[params?.name];
      if (!tool) return send({ jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown tool: ${params?.name}` } });
      try {
        const out = await tool.run(params.arguments ?? {});
        return reply({ content: [{ type: "text", text: JSON.stringify(out, null, 2) }] });
      } catch (err) {
        return reply({ content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }], isError: true });
      }
    }
    default:
      return send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
}

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
  }
  handle(msg);
});
