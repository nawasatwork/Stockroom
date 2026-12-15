import { describe, expect, it } from 'vitest';
import { errorMessage } from './api-error.ts';
import { checkImageFile } from './images.ts';
import { UploadFailedError } from './upload.ts';

describe('checkImageFile', () => {
  it.each([
    [{ type: 'image/png', size: 1000 }, null],
    [{ type: 'image/jpeg', size: 2 * 1024 * 1024 }, null],
    [{ type: 'image/webp', size: 1 }, null],
    [{ type: 'image/svg+xml', size: 1000 }, 'Choose a JPEG, PNG or WebP image.'],
    [{ type: 'image/gif', size: 1000 }, 'Choose a JPEG, PNG or WebP image.'],
    [{ type: '', size: 1000 }, 'Choose a JPEG, PNG or WebP image.'],
    [{ type: 'image/png', size: 0 }, 'This file is empty.'],
    [{ type: 'image/png', size: 2 * 1024 * 1024 + 1 }, 'Images can be 2 MB at most.'],
  ])('%o → %s', (file, expected) => {
    expect(checkImageFile(file)).toBe(expected);
  });
});

it('explains a failed upload to the user', () => {
  expect(errorMessage(new UploadFailedError('image'))).toBe(
    'The image could not be uploaded. Try again.',
  );
  expect(errorMessage(new Error('internal detail'))).toBe('Something went wrong. Try again.');
});
