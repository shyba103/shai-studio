# Studio

Personal AI image/video generation studio (owner: Shai) — direct API access to models (Seedance, Kling, Veo, MiniMax, GPT Image, Nano Banana, Flux…) instead of Higgsfield. Separate from Milamo.

Reply to the owner in Hebrew.

## Dev notes

- Node 24, zero dependencies, TypeScript run directly via Node type stripping (no enums / parameter properties; import with `.ts`).
- `npm run mock` exercises the whole pipeline without any API call. Never run real (paid) generations without the owner's explicit OK.
- Keys live in `~/Studio/.env`; never read or print them. Data lives in `~/Studio/` (library, uploads, studio.db).
- Adding a model = one entry in `server/models.ts` (params, `estimate`, `build`). Re-verify prices when touching them and bump `PRICES_VERIFIED`.
