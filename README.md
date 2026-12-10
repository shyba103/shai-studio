# Shai Studio

Personal, local AI image/video studio. Direct provider APIs instead of Higgsfield: see the price before every run, hard monthly cap, job queue, and every result saved automatically to a local library.

## Set up your own copy (no installation)

Every copy is private to the computer it runs on: your own API keys, your own balance, your own library.
Nothing in this repository contains anyone's keys or files.

1. On GitHub press **Code → Download ZIP**, then unzip it anywhere (for example your Documents folder).
2. Start it:
   - **Mac:** double-click `Start Shai Studio.command`. The first time macOS blocks it because it was downloaded
     from the internet: right-click the file → **Open** → **Open**. On newer macOS versions, instead go to
     System Settings → Privacy & Security and press **Open Anyway**.
   - **Windows:** double-click `Start Shai Studio.bat`. If Windows shows "Windows protected your PC", press
     **More info → Run anyway**.
   The first start downloads Node.js (about 50 MB) into the folder by itself. A window stays open while the studio
   runs — close it to stop.
3. The browser opens at http://localhost:4477 with a **Keys** screen. Paste your own keys and press Save:
   - **fal.ai** — https://fal.ai/dashboard/keys (images, MiniMax, Kling, upscaling, reference hosting). Needed for most things.
   - **EvoLink** — https://evolink.ai (Seedance with people in references, MAGI-2). Optional.
   - **BytePlus ModelArk** — https://console.byteplus.com/ark (Seedance direct, cheapest). Optional.
4. Top bar → **Cap**: set a monthly spending limit. Nothing runs until one is set.

Each provider bills your own account; the price is shown before every run. Your files are saved in a `Studio`
folder in your home folder. To update, download the ZIP again and replace the folder — your `Studio` folder is untouched.

## Run

Requires Node 24+ (no npm install — zero dependencies).

```bash
npm start          # http://localhost:4477
npm run mock       # full UI + queue with fake outputs, no API calls, no cost
npm test
```

On first run the app creates `~/Studio/` with:

- `.env` — paste your keys here (`FAL_KEY`, `ARK_API_KEY`), then restart. Never commit or share it.
- `library/YYYY-MM/` — every output, plus a `.json` sidecar with prompt, params, references and cost.
  Nothing is copied to `~/Downloads` automatically — use the Download button on an output.
- `uploads/` — reference files (deduplicated by hash).

## Backup

Once a day the app copies `library/`, `uploads/` and a consistent snapshot of `studio.db` to
`<Google Drive>/My Drive/Shai Studio Backup` (found automatically when Google Drive for desktop is installed;
override with `STUDIO_BACKUP=/some/folder`). The copy is additive — nothing is deleted from the backup — and
`.env` is never copied. The top bar shows when the last backup ran; clicking it backs up now.
To restore: put the three items back into `~/Studio/` while the app is stopped.
- `studio.db` — jobs, spend, settings (SQLite).

## Providers

| Provider | Used for | Key |
|---|---|---|
| BytePlus ModelArk | Seedance 2.5 (direct, cheapest, native 1080p) | `ARK_API_KEY` |
| fal.ai | GPT Image 2.5, Nano Banana 2.1 / 2, MiniMax H3, Kling v3, Topaz upscale, Seedance fallback, and hosting reference files | `FAL_KEY` |

**FLUX 3.1 Video** (Black Forest Labs, called directly with `BFL_API_KEY`): 5–20 s with sound, quality or fast, 720p–4K, up to 8 image/video/audio references or a start frame. Priced per second of output.

**Nano Banana 3** (Google, called directly on the Gemini API with `GEMINI_API_KEY`; billing must be on): image generation and editing with up to 14 references, 1K/2K/4K, from $0.034 per image.

**HappyWan** (Alibaba, called directly on Alibaba Cloud Model Studio with `DASHSCOPE_API_KEY` + `DASHSCOPE_BASE_URL`): up to 45 s with sound; text, first/last frame, up to 50 images + 10 videos + 10 audio as references, extend and edit. Billed per second of output (plus input video). A Global-region workspace (US, Frankfurt, Tokyo, Hong Kong) is cheaper than Singapore.

**Grok Imagine 1.5** (xAI, through `FAL_KEY`): text, first/last frame or up to 7 reference images, 1–15 s with sound; *Grok Extend* continues a clip. xAI bills requests it refuses.

**Voice & lip sync** (all through `FAL_KEY`): *ElevenLabs v3* and *Google Gemini TTS* turn the text in the prompt box into
speech (Hebrew works); *sync-3* and *VEED Lipsync* take one video and one audio clip and return the video speaking it.
Typical flow: make the voice → open it → **Use as reference** → pick a lip sync model → add the video → Generate.

Seedance **Draft** mode (ModelArk and EvoLink): render a 480p preview, then *Final 1080p (same take)* from the job's detail view (ModelArk within 7 days, EvoLink within 24 hours; billed as 480p + 1080p).

Prices live in `server/models.ts` (`PRICES_VERIFIED`). ModelArk jobs also record the exact cost from returned token usage.

## Prompt assistant

*✨ Write English prompt* rewrites the brief in the prompt box (Hebrew is fine) as an English prompt tuned for the
selected model, looking at the reference images when there are any. It calls an LLM through fal
(`openrouter/router`, same `FAL_KEY`), costs about a cent, and is counted in the monthly spend as `prompt-assistant`.

## Claude (MCP)

`server/mcp.ts` is a zero-dependency MCP server (registered in `.mcp.json` for Claude Code and in Claude Desktop's config) that talks to the running app:
`list_models`, `upload_reference`, `estimate`, `generate`, `list_jobs`, `get_job`, `cancel_job`, `spend`.
`generate` needs `confirmed_total_usd`, so Claude has to show the price and get an OK first; the cap still applies.

## Other devices

Top bar → **Other devices** (only on the Mac itself) switches on remote access and shows your private links.
Home Wi-Fi works out of the box; away from home, install Tailscale on both devices and use the Tailscale link.
Every non-local request needs the access token (the link sets an HttpOnly cookie); "New link" revokes old ones.
Reading local file paths and viewing the links stay local-only.

## Money safety

- Monthly cap (top bar → Cap) is enforced server-side; nothing runs until a cap is set.
- `POST /api/jobs` requires `confirmedTotal` ≥ the server's own estimate, so a job is only created for a price the owner saw.
- Queued jobs can be cancelled; once submitted to a provider they are paid.
- A job interrupted mid-submit is marked failed rather than resubmitted, to avoid double charges.
- The server binds to `127.0.0.1` only (unless remote access is switched on, which then requires the access token), rejects non-localhost `Host` headers from local callers, and requires an `X-Studio: 1` header on `/api/*`, so other websites open in the browser cannot trigger requests.

## Layout

```
server/main.ts       HTTP API + static files
server/models.ts     model registry: params, pricing, request builders
server/providers.ts  fal / ModelArk / mock clients
server/jobs.ts       planning, cap check, queue worker
server/library.ts    downloads into ~/Studio/library, asset registry
server/budget.ts     spend + cap
server/assist.ts     prompt assistant (LLM via fal)
server/mcp.ts        MCP server for Claude
web/                 UI (vanilla JS)
```
