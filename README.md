
# Welcome to WordToImage

## Project Overview
WordToImage is an AI-powered text-to-image generation platform that transforms text prompts into stunning graphics.

## Getting Started
... (existing README content)

## Deployment (Cloudflare Workers, static assets)

The site is a Vite SPA served as an assets-only Cloudflare Worker (`wrangler.jsonc`).
Supabase (auth, database, edge functions) is unchanged and is deployed separately.

**Package manager:** npm. `package-lock.json` is the only lockfile; `.npmrc` sets
`legacy-peer-deps=true` (drizzle-orm's optional React Native peers conflict with React 19).
Do not commit `bun.lock`: Lovable's copy pins packages to a private registry that
Cloudflare's builder cannot reach.

### Git-connected build (Workers Builds)
- Build command: `npm run build`
- Deploy command: `npx wrangler deploy`
- Build variables: `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY`, `VITE_SUPABASE_PROJECT_ID`
  (publishable values only; never put the service-role key here)

### Manual
```bash
npm ci
npm run deploy
```

### One-time setup
1. Attach `wordtoimage.com` and `www.wordtoimage.com` as custom domains on the Worker.
2. Add a Redirect Rule: `www.wordtoimage.com/*` → `https://wordtoimage.com/${1}` (301).
3. Supabase → Auth → URL Configuration: keep `https://wordtoimage.com` as Site URL and
   add any `*.workers.dev` preview URL you test on to Redirect URLs.
4. Stripe webhook endpoint stays on Supabase (`/functions/v1/stripe-webhook`); no change.

`public/_headers` sets security headers and long-lived caching for hashed `/assets/*`.
