# PanelReel

Turn comic books (PDF, CBZ/ZIP archives, image sets, or nested folders) into narrated, camera-animated motion comic videos with Gemini Vision panel sequencing, multi-engine voice acting, procedural Foley SFX, and hardware-accelerated MP4 export.

## Quick Start

1. **Install dependencies**
   ```bash
   npm install
   ```
2. **Configure environment**
   Copy `.env.example` to `.env` and set `GEMINI_API_KEY`.
3. **Run development server**
   ```bash
   npm run dev
   ```
   Opens the app and API proxy on `http://localhost:3000`.
4. **Type-check & build**
   ```bash
   npm run lint
   npm run build
   ```

## Documentation
- **[`AGENTS.md`](./AGENTS.md)** — Architecture overview, complete file map, critical invariants, pipeline flow, and safe change recipes (recommended starting point for AI agents and new contributors).
- **[`docs/API.md`](./docs/API.md)** — Complete HTTP API specification for all `/api/*` endpoints in `server.ts`.

## Key Scripts
| Script | Command | Purpose |
| --- | --- | --- |
| `dev` | `tsx server.ts` | Start Express + Vite dev server on port 3000 |
| `start` | `node server.ts` | Run production server serving `dist/` |
| `build` | `vite build` | Build production client bundle |
| `lint` | `tsc --noEmit` | Run strict TypeScript type-checking |
| `clean` | `rm -rf dist server.js` | Remove build artifacts |

## License

Source-available for viewing and evaluation only. All rights reserved — see [LICENSE](./LICENSE). No use, copying, modification, or redistribution without written permission.
