# CaterPro (server)
Catering service management API: packages, bookings, pay-after-completion, role access, analytics, AI assistant.

**Live URL:** https://caterpro-server-one.vercel.app
**Packages:** express, mongodb, jose, stripe, zod, cors

## Run
`npm install`, copy `.env.example` to `.env`, then `npm run dev`.

## Needed in the Next.js client
BetterAuth with the MongoDB adapter (same database) and the `jwt()` plugin, plus user fields
`role` (default `customer`, `input: false`) and `active`. Send `authClient.token()` as `Authorization: Bearer <token>`.
After Stripe redirects back, call `POST /api/bookings/:id/verify`.

First admin: set `role: "admin"` on your user in MongoDB.
