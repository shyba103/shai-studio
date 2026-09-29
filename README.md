# Studio

Personal, local AI image/video studio. Direct provider APIs instead of Higgsfield: see the price before every run, hard monthly cap, job queue, and every result saved automatically to a local library.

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
- `uploads/` — reference files (deduplicated by hash).
- `studio.db` — jobs, spend, settings (SQLite).

## Providers

| Provider | Used for | Key |
|---|---|---|
| BytePlus ModelArk | Seedance 2.5 (direct, cheapest, native 1080p) | `ARK_API_KEY` |
| fal.ai | GPT Image 2.5, Nano Banana 2, Kling v3, Topaz upscale, Seedance fallback, and hosting reference files | `FAL_KEY` |

Prices live in `server/models.ts` (`PRICES_VERIFIED`). ModelArk jobs also record the exact cost from returned token usage.

## Money safety

- Monthly cap (top bar → Cap) is enforced server-side; nothing runs until a cap is set.
- `POST /api/jobs` requires `confirmedTotal` ≥ the server's own estimate, so a job is only created for a price the owner saw.
- Queued jobs can be cancelled; once submitted to a provider they are paid.
- A job interrupted mid-submit is marked failed rather than resubmitted, to avoid double charges.
- The server binds to `127.0.0.1` only.

## Layout

```
server/main.ts       HTTP API + static files
server/models.ts     model registry: params, pricing, request builders
server/providers.ts  fal / ModelArk / mock clients
server/jobs.ts       planning, cap check, queue worker
server/library.ts    downloads into ~/Studio/library, asset registry
server/budget.ts     spend + cap
web/                 UI (vanilla JS)
```
