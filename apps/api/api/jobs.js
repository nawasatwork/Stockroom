// Vercel Function: called by Vercel Queues with a job's id (ADR 0022). The trigger in
// vercel.json makes it private: it has no public URL. See index.js for why it imports dist/.
export { jobsConsumer as default } from '../dist/serverless.js';
