import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".svg": "image/svg+xml",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".m4v": "video/mp4",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
};

export function mimeFor(file: string, fallback = "application/octet-stream") {
  return MIME_BY_EXT[path.extname(file).toLowerCase()] || fallback;
}

export function extFor(mime: string) {
  return Object.entries(MIME_BY_EXT).find(([, m]) => m === mime)?.[0] || "";
}

export function kindOf(mime: string): "image" | "video" | "audio" | null {
  const k = mime.split("/")[0];
  return k === "image" || k === "video" || k === "audio" ? k : null;
}

/** iPhone photos: HEIC/HEIF by MIME, extension or the file's own "ftyp" brand (browsers on Windows often send no type). */
export function isHeic(file: string, name: string, mime: string): boolean {
  if (/^image\/hei[cf]/i.test(mime) || /\.hei[cf]$/i.test(name)) return true;
  try {
    const fd = fs.openSync(file, "r");
    const head = Buffer.alloc(12);
    fs.readSync(fd, head, 0, 12, 0);
    fs.closeSync(fd);
    return head.toString("latin1", 4, 8) === "ftyp" && /^(heic|heix|heim|heis|hevc|hevx|mif1|msf1)$/.test(head.toString("latin1", 8, 12));
  } catch {
    return false;
  }
}

/**
 * Converts a HEIC/HEIF photo to a JPEG next to it (no model accepts HEIC, and most browsers cannot show it).
 * Mac: the built-in `sips`. Windows: the built-in image codecs through PowerShell (needs Microsoft's free
 * "HEIF Image Extensions", present on most Windows 10/11 PCs). Long sides over 4096 px are scaled down.
 */
export function heicToJpeg(file: string): string {
  const out = `${file}.jpg`;
  try {
    if (process.platform === "darwin") {
      execFileSync("sips", ["-s", "format", "jpeg", "-s", "formatOptions", "90", "-Z", "4096", file, "--out", out], { stdio: "ignore" });
    } else if (process.platform === "win32") {
      const ps = [
        "$ErrorActionPreference='Stop'",
        "Add-Type -AssemblyName PresentationCore",
        "$in=[IO.File]::OpenRead($env:HEIC_IN)",
        "try {",
        "$f=[Windows.Media.Imaging.BitmapDecoder]::Create($in,[Windows.Media.Imaging.BitmapCreateOptions]::None,[Windows.Media.Imaging.BitmapCacheOption]::OnLoad).Frames[0]",
        "$k=[Math]::Min(1.0,4096.0/[Math]::Max($f.PixelWidth,$f.PixelHeight))",
        "if ($k -lt 1) { $f=New-Object Windows.Media.Imaging.TransformedBitmap($f,(New-Object Windows.Media.ScaleTransform($k,$k))) }",
        "$e=New-Object Windows.Media.Imaging.JpegBitmapEncoder; $e.QualityLevel=90",
        "$e.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($f))",
        "$o=[IO.File]::Create($env:HEIC_OUT); $e.Save($o); $o.Close()",
        "} finally { $in.Close() }",
      ].join("\n");
      execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], { stdio: "ignore", env: { ...process.env, HEIC_IN: file, HEIC_OUT: out }, timeout: 60_000 });
    } else {
      throw new Error("unsupported platform");
    }
    if (!fs.existsSync(out) || fs.statSync(out).size === 0) throw new Error("no output");
    return out;
  } catch {
    fs.rmSync(out, { force: true });
    throw new Error(
      process.platform === "win32"
        ? "Could not open this iPhone photo (HEIC). Install the free \"HEIF Image Extensions\" from the Microsoft Store, or save the photo as JPG, then try again."
        : "Could not convert this iPhone photo (HEIC) to JPG. Save it as JPG and try again.",
    );
  }
}

export type Probe = { width?: number; height?: number; duration?: number };

/** Best-effort metadata without ffmpeg: ISO-BMFF (mp4/mov/m4a) boxes, PNG/JPEG headers. */
export function probe(file: string, mime: string): Probe {
  try {
    if (mime === "video/mp4" || mime === "video/quicktime" || mime === "audio/mp4") return probeIsoBmff(file);
    if (mime === "image/png") return probePng(file);
    if (mime === "image/jpeg") return probeJpeg(file);
  } catch {
    // Unknown/corrupt container — metadata is optional.
  }
  return {};
}

function readAt(fd: number, pos: number, len: number) {
  const buf = Buffer.alloc(len);
  const n = fs.readSync(fd, buf, 0, len, pos);
  return buf.subarray(0, n);
}

function probeIsoBmff(file: string): Probe {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const moov = findBox(fd, 0, size, "moov");
    if (!moov) return {};
    const out: Probe = {};
    const mvhd = findBox(fd, moov.start, moov.end, "mvhd");
    if (mvhd) {
      const b = readAt(fd, mvhd.start, 32);
      const v = b[0];
      const timescale = v === 1 ? b.readUInt32BE(20) : b.readUInt32BE(12);
      const duration = v === 1 ? Number(b.readBigUInt64BE(24)) : b.readUInt32BE(16);
      if (timescale) out.duration = Math.round((duration / timescale) * 100) / 100;
    }
    // Width/height live at the end of tkhd as 16.16 fixed point; take the first track that has them.
    let pos = moov.start;
    while (pos < moov.end) {
      const trak = findBox(fd, pos, moov.end, "trak");
      if (!trak) break;
      const tkhd = findBox(fd, trak.start, trak.end, "tkhd");
      if (tkhd) {
        const b = readAt(fd, tkhd.end - 8, 8);
        const w = b.readUInt32BE(0) / 65536;
        const h = b.readUInt32BE(4) / 65536;
        if (w && h) {
          out.width = Math.round(w);
          out.height = Math.round(h);
          break;
        }
      }
      pos = trak.end;
    }
    return out;
  } finally {
    fs.closeSync(fd);
  }
}

/** Finds a box of `type` among siblings in [start, end); returns its payload range. */
function findBox(fd: number, start: number, end: number, type: string) {
  let pos = start;
  while (pos + 8 <= end) {
    const h = readAt(fd, pos, 16);
    if (h.length < 8) return null;
    let size = h.readUInt32BE(0);
    const t = h.toString("latin1", 4, 8);
    let header = 8;
    if (size === 1) {
      size = Number(h.readBigUInt64BE(8));
      header = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < header) return null;
    if (t === type) return { start: pos + header, end: pos + size };
    pos += size;
  }
  return null;
}

function probePng(file: string): Probe {
  const b = fs.readFileSync(file).subarray(0, 24);
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

function probeJpeg(file: string): Probe {
  const b = fs.readFileSync(file);
  let i = 2;
  while (i < b.length) {
    if (b[i] !== 0xff) return {};
    const marker = b[i + 1];
    const len = b.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
    }
    i += 2 + len;
  }
  return {};
}
