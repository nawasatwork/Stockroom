// Vercel Function: every /api/* request lands here (ADR 0008).
// It imports the bundled build output (vite.config.ts), not the .ts source:
// Vercel does not rewrite relative .ts imports, so the source cannot load here.
// Plain JS on purpose: dist/ only exists after `pnpm build`, so a .ts file
// importing it would fail typecheck on a clean checkout.
export { app as default } from '../dist/serverless.js';
