import { useState, type ReactNode } from 'react';
import { Button, Notice } from './ui.tsx';

/** A secret right after it was made: it can't be shown again. `children` says what it is for. */
export function SecretNotice({
  title,
  secret,
  children,
}: {
  title: string;
  secret: string;
  children: ReactNode;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <Notice tone="success">
      <p className="font-medium">{title}</p>
      <div className="mt-2 flex flex-wrap items-center gap-3">
        <code className="rounded border border-emerald-200 bg-white px-2 py-1 text-xs break-all">
          {secret}
        </code>
        <Button
          tone="secondary"
          onClick={() => {
            void navigator.clipboard.writeText(secret).then(() => {
              setCopied(true);
            });
          }}
        >
          {copied ? 'Copied' : 'Copy'}
        </Button>
      </div>
      <div className="mt-2">{children}</div>
    </Notice>
  );
}
