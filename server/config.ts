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
  // Every finished output is also placed here (hard link, so no extra disk space).
  downloads: process.env.STUDIO_DOWNLOADS || path.join(os.homedir(), "Downloads"),
  web: path.join(repoRoot, "web"),
};

for (const dir of [paths.home, paths.library, paths.uploads]) fs.mkdirSync(dir, { recursive: true });

// Seed ~/Studio/.env from the template so the owner has a place to paste keys.
if (!fs.existsSync(paths.env)) {
  fs.copyFileSync(path.join(repoRoot, ".env.example"), paths.env);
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
export type SecretName = "FAL_KEY" | "ARK_API_KEY" | "EVOLINK_API_KEY" | "FAL_ADMIN_KEY";
export function secret(name: SecretName): string | undefined {
  try {
    const { mtimeMs } = fs.statSync(paths.env);
    if (mtimeMs !== envCache.mtimeMs) envCache = { mtimeMs, values: parseEnvFile(paths.env) };
  } catch {
    // Missing .env — fall back to the process environment.
  }
  return envCache.values[name] || process.env[name] || undefined;
}
