import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { paths } from "./config.ts";
import { db, getSetting, setSetting } from "./db.ts";

// Daily copy of the library, the reference uploads and a consistent snapshot of the database to a folder that
// syncs to the cloud. Additive only: nothing is ever deleted from the backup. Keys (.env) are never copied.

const DAY = 24 * 60 * 60 * 1000;
const FOLDER = "Shai Studio Backup";

/** STUDIO_BACKUP, or "My Drive" of Google Drive for desktop when it is installed. */
export function backupDir(): string | null {
  if (process.env.STUDIO_BACKUP) return process.env.STUDIO_BACKUP;
  const cloud = path.join(os.homedir(), "Library", "CloudStorage");
  try {
    for (const account of fs.readdirSync(cloud).filter((n) => n.startsWith("GoogleDrive-")).sort()) {
      const root = path.join(cloud, account);
      const dirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith("."));
      const mine = dirs.find((d) => d.name === "My Drive" || d.name === "האחסון שלי") ?? dirs.find((d) => !/shared|שיתופי|משותפ/i.test(d.name));
      if (mine) return path.join(root, mine.name, FOLDER);
    }
  } catch {
    // No cloud storage folder on this machine.
  }
  return null;
}

async function copyTree(from: string, to: string): Promise<number> {
  let copied = 0;
  await fs.promises.mkdir(to, { recursive: true });
  for (const entry of await fs.promises.readdir(from, { withFileTypes: true })) {
    if (entry.name.startsWith(".tmp-") || entry.name.endsWith(".part") || entry.name === ".DS_Store") continue;
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);
    if (entry.isDirectory()) {
      copied += await copyTree(src, dst);
    } else if (entry.isFile()) {
      const have = await fs.promises.stat(dst).catch(() => null);
      if (have && have.size === (await fs.promises.stat(src)).size) continue; // outputs and uploads never change once written
      await fs.promises.copyFile(src, dst);
      copied++;
    }
  }
  return copied;
}

let running = false;
export async function runBackup(): Promise<{ dir: string; copied: number }> {
  const dir = backupDir();
  if (!dir) throw new Error("No backup folder: install Google Drive for desktop or set STUDIO_BACKUP");
  if (running) throw new Error("A backup is already running");
  running = true;
  try {
    await fs.promises.mkdir(dir, { recursive: true });
    let copied = await copyTree(paths.library, path.join(dir, "library"));
    copied += await copyTree(paths.uploads, path.join(dir, "uploads"));
    // VACUUM INTO writes a complete, consistent database file even while the app is using the live one.
    const tmp = path.join(os.tmpdir(), `studio-backup-${process.pid}.db`);
    fs.rmSync(tmp, { force: true });
    db.exec(`VACUUM INTO '${tmp.replaceAll("'", "''")}'`);
    await fs.promises.copyFile(tmp, path.join(dir, "studio.db"));
    fs.rmSync(tmp, { force: true });
    setSetting("backup_last_at", new Date().toISOString());
    setSetting("backup_last_error", "");
    console.log(`Backup: ${copied} new file(s) → ${dir}`);
    return { dir, copied };
  } catch (err) {
    setSetting("backup_last_error", err instanceof Error ? err.message : String(err));
    console.warn(`Backup failed: ${err instanceof Error ? err.message : err}`);
    throw err;
  } finally {
    running = false;
  }
}

export function backupState() {
  return { dir: backupDir(), lastAt: getSetting("backup_last_at") || null, error: getSetting("backup_last_error") || null, running };
}

/** Backs up shortly after start when the last backup is over a day old, then checks hourly. */
export function startBackups() {
  const due = () => {
    if (!backupDir()) return;
    const last = Date.parse(getSetting("backup_last_at") ?? "") || 0;
    if (Date.now() - last >= DAY) runBackup().catch(() => {});
  };
  setTimeout(due, 60_000).unref();
  setInterval(due, 60 * 60 * 1000).unref();
}
