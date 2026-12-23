import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "..");

export const home = process.env.STUDIO_HOME || path.join(os.homedir(), "Studio");
export const paths = {
  repoRoot,
  home,
  env: path.join(home, ".env"),
  db: path.join(home, "studio.db"),
  library: path.join(home, "library"),
  uploads: path.join(home, "uploads"),
  web: path.join(repoRoot, "web"),
};

for (const dir of [paths.home, paths.library, paths.uploads]) fs.mkdirSync(dir, { recursive: true });

// Seed ~/Studio/.env so each user has a private place for their own keys (filled from the Keys screen).
// The download package ships no .env file at all; the template is only used when present (developer checkout).
if (!fs.existsSync(paths.env)) {
  const template = path.join(repoRoot, ".env.example");
  if (fs.existsSync(template)) fs.copyFileSync(template, paths.env);
  else fs.writeFileSync(paths.env, "# Your own API keys. Fill them in from the Keys button in Shai Studio. Never share this file.\n");
  fs.chmodSync(paths.env, 0o600);
}

// Minimal KEY=VALUE parser. Values are never logged or sent to the browser.
function parseEnvFile(file: string) {
  const out: Record<string, string> = {};
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m || m[2] === "") continue;
    out[m[1]] = m[2].replace(/^(['"])(.*)\1$/, "$2");
  }
  return out;
}
for (const [k, v] of Object.entries(parseEnvFile(paths.env))) if (process.env[k] === undefined) process.env[k] = v;

export const config = {
  port: Number(process.env.STUDIO_PORT || 4477),
  concurrency: Number(process.env.STUDIO_CONCURRENCY || 3),
  mock: process.env.STUDIO_MOCK === "1",
  arkBaseUrl: (process.env.ARK_BASE_URL || "https://ark.ap-southeast.bytepluses.com/api/v3").replace(/\/+$/, ""),
  arkSeedanceModel: process.env.ARK_SEEDANCE_MODEL || "dreamina-seedance-2-5-260628",
};

// Keys are re-read when ~/Studio/.env changes, so pasting a key takes effect without a restart.
let envCache = { mtimeMs: 0, values: {} as Record<string, string> };
export type SecretName = "FAL_KEY" | "ARK_API_KEY" | "EVOLINK_API_KEY" | "FAL_ADMIN_KEY" | "DASHSCOPE_API_KEY" | "DASHSCOPE_BASE_URL" | "GEMINI_API_KEY" | "BFL_API_KEY";
export function secret(name: SecretName): string | undefined {
  try {
    const { mtimeMs } = fs.statSync(paths.env);
    if (mtimeMs !== envCache.mtimeMs) envCache = { mtimeMs, values: parseEnvFile(paths.env) };
  } catch {
    // Missing .env — fall back to the process environment.
  }
  return envCache.values[name] || process.env[name] || undefined;
}

const SECRET_NAMES: SecretName[] = ["FAL_KEY", "ARK_API_KEY", "EVOLINK_API_KEY", "FAL_ADMIN_KEY", "DASHSCOPE_API_KEY", "DASHSCOPE_BASE_URL", "GEMINI_API_KEY", "BFL_API_KEY"];

/** Saves keys typed into the app's Keys screen to ~/Studio/.env. An empty string removes a key. Values are never returned. */
export function saveSecrets(values: Record<string, unknown>) {
  let text = fs.existsSync(paths.env) ? fs.readFileSync(paths.env, "utf8") : "";
  for (const name of SECRET_NAMES) {
    const raw = values[name];
    if (typeof raw !== "string") continue;
    let value = raw.trim();
    // Workspace URL: keep only scheme + host (people paste it with /api/v1/... or a trailing slash).
    if (name === "DASHSCOPE_BASE_URL" && value) {
      const m = value.match(/^https:\/\/[a-z0-9.-]+\.aliyuncs\.com/i);
      if (!m) throw new Error("The Alibaba workspace URL should look like https://ws-xxxx.us-east-1.maas.aliyuncs.com");
      value = m[0].toLowerCase();
    }
    if (/[\r\n\s"'#]/.test(value) || value.length > 400) throw new Error(`${name} does not look like a key — paste it without spaces or quotes`);
    // Catch a key pasted into the wrong provider's field (it happened: the Alibaba key ended up as FAL_KEY).
    if (value) {
      const shape: Partial<Record<SecretName, [RegExp, string]>> = {
        FAL_KEY: [/^[\w-]+:[\w-]+$/, "a fal key looks like xxxx-xxxx:yyyy (two parts with a colon)"],
        DASHSCOPE_API_KEY: [/^sk-/, "an Alibaba key starts with sk-"],
        GEMINI_API_KEY: [/^AIza/, "a Google Gemini key starts with AIza"],
      };
      const rule = shape[name];
      if (rule && !rule[0].test(value)) throw new Error(`That doesn't look like the right key for ${name}: ${rule[1]}. Check you pasted it into the right field.`);
      for (const other of SECRET_NAMES) {
        if (other !== name && other !== "DASHSCOPE_BASE_URL" && (values[other] === raw || (values[other] === undefined && secret(other) === value))) {
          throw new Error(`The key for ${name} is the same as the one saved for ${other} — each provider needs its own key.`);
        }
      }
    }
    const line = `${name}=${value}`;
    const existing = new RegExp(`^\\s*${name}\\s*=.*$`, "m");
    text = existing.test(text) ? text.replace(existing, () => line) : `${text.replace(/\n*$/, "\n")}${line}\n`;
    if (value) process.env[name] = value;
    else delete process.env[name];
  }
  fs.writeFileSync(paths.env, text, { mode: 0o600 });
  envCache = { mtimeMs: 0, values: {} };
}

/** Alibaba Model Studio host for the owner's workspace (region decides the price list). */
export function dashscopeBase(): string {
  return (secret("DASHSCOPE_BASE_URL") || "https://dashscope-intl.aliyuncs.com").replace(/\/+$/, "");
}
