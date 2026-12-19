# hermes-agent

Multi-tenant personal agent on Cloudflare Workers + Durable Objects + Containers.

See `Personal-Agent-Hermes-on-Cloudflare-POC-Devin.md` for the product spec.
Deployment via Workers Builds (`npx wrangler deploy`). Local dev: `npm run dev`
(requires `.dev.vars` with `MASTER_KEK`, Docker for the container).

E2E: `npx tsx scripts/e2e.ts` (env from `.env.e2e`, `BASE` overrides target).
