// Every type of job and what runs it. The type makes a missing handler a compile error.
import { createEmailHandler, type EmailHandlerDependencies } from '../mail/email-jobs.ts';
import type { JobHandlers } from './runner.ts';

export type JobHandlerDependencies = EmailHandlerDependencies;

export function createJobHandlers(dependencies: JobHandlerDependencies): JobHandlers {
  return { 'email.send': createEmailHandler(dependencies) };
}
