// Vercel Function: every request to /api/** on the API's Vercel project lands here
// ("[...path]" is a catch-all). An Express app is a plain (req, res) handler, which is
// exactly what Vercel calls. The app's own router then matches the full /api/... path.
import { app } from '../src/serverless.ts';

export default app;
