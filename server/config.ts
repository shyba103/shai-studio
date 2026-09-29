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

// Seed ~/Studio/.env from the template so the owner has a place to paste keys.
if (!fs.existsSync(paths.env)) {
  fs.copyFileSync(path.join(repoRoot, ".env.example"), paths.env);
  fs.chmodSync(paths.env, 0o600);
}

// Minimal KEY=VALUE parser. Values are loaded into process.env and never logged or sent to the browser.
function loadEnvFile(file: string) {
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m || m[2] === "") continue;
    const value = m[2].replace(/^(['"])(.*)\1$/, "$2");
    if (process.env[m[1]] === undefined) process.env[m[1]] = value;
  }
}
loadEnvFile(paths.env);

export const config = {
  port: Number(process.env.STUDIO_PORT || 4477),
  concurrency: Number(process.env.STUDIO_CONCURRENCY || 3),
  mock: process.env.STUDIO_MOCK === "1",
  arkBaseUrl: (process.env.ARK_BASE_URL || "https://ark.ap-southeast.bytepluses.com/api/v3").replace(/\/+$/, ""),
  arkSeedanceModel: process.env.ARK_SEEDANCE_MODEL || "dreamina-seedance-2-5-260628",
};

export function secret(name: "FAL_KEY" | "ARK_API_KEY"): string | undefined {
  return process.env[name] || undefined;
}
