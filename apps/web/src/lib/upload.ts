// Sending a file straight to storage with a presigned URL (ADR 0018): it never passes
// through the API.
import { UserFacingError } from './api-error.ts';

/** Thrown when storage refuses the PUT or can't be reached. */
export class UploadFailedError extends UserFacingError {
  constructor(what: string) {
    super(`The ${what} could not be uploaded. Try again.`);
    this.name = 'UploadFailedError';
  }
}

/** `what` is for the error message: "image", "file". */
export async function putFile(
  granted: { url: string; contentType: string },
  file: File,
  what: string,
): Promise<void> {
  // Cross-origin, with no cookies: the signature in the URL is the permission. The
  // browser sets Content-Length from the file; both it and the type were signed in.
  let stored: Response;
  try {
    stored = await fetch(granted.url, {
      method: 'PUT',
      headers: { 'Content-Type': granted.contentType },
      body: file,
      credentials: 'omit',
    });
  } catch {
    throw new UploadFailedError(what);
  }
  if (!stored.ok) throw new UploadFailedError(what);
}
