// A product's images (ADR 0018): everyone sees them; owners and admins upload, reorder and
// remove. The first image is the main one (shown in lists and, later, the shop).
import { MAX_IMAGES_PER_PRODUCT, productSchema, type Product } from '@stockroom/shared';
import { useMutation } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { ErrorNotice, Notice } from '../../components/ui.tsx';
import { api } from '../../lib/api.ts';
import { checkImageFile, uploadProductImage } from '../../lib/images.ts';

export function ProductImages({
  product,
  orgId,
  editor,
  onChanged,
}: {
  product: Product;
  orgId: string;
  editor: boolean;
  onChanged: (product: Product) => Promise<void>;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const path = `/api/orgs/${orgId}/products/${product.id}/images`;

  const upload = useMutation({
    mutationFn: (file: File) => uploadProductImage(orgId, product.id, file),
    onSuccess: onChanged,
    onSettled: () => {
      // Choosing the same file again should upload it again.
      if (input.current) input.current.value = '';
    },
  });
  const remove = useMutation({
    mutationFn: (imageId: string) => api('DELETE', `${path}/${imageId}`, { schema: productSchema }),
    onSuccess: onChanged,
  });
  const reorder = useMutation({
    mutationFn: (imageIds: string[]) =>
      api('PUT', `${path}/order`, { body: { imageIds }, schema: productSchema }),
    onSuccess: onChanged,
  });

  const ids = product.images.map((image) => image.id);
  function move(index: number, by: -1 | 1) {
    const next = [...ids];
    const [moved] = next.splice(index, 1);
    if (moved === undefined) return;
    next.splice(index + by, 0, moved);
    reorder.mutate(next);
  }

  const busy = upload.isPending || remove.isPending || reorder.isPending;
  const full = product.images.length >= MAX_IMAGES_PER_PRODUCT;
  if (!editor && product.images.length === 0) return null;

  return (
    <section className="space-y-3" aria-label="Images">
      <h3 className="font-semibold">Images</h3>
      {fileError !== null && <Notice tone="error">{fileError}</Notice>}
      <ErrorNotice error={upload.error ?? remove.error ?? reorder.error} />

      {product.images.length > 0 && (
        <ul className="flex flex-wrap gap-3">
          {product.images.map((image, index) => {
            const label = `Image ${String(index + 1)}`;
            return (
              <li key={image.id} className="w-36 space-y-1">
                <div className="relative h-36 w-36 overflow-hidden rounded-control border border-slate-200 bg-slate-100">
                  {image.url === null ? (
                    <span className="flex h-full items-center justify-center text-xs text-slate-600">
                      Not available
                    </span>
                  ) : (
                    <img
                      src={image.url}
                      alt={`${product.name}, ${label.toLowerCase()}`}
                      className="h-full w-full object-cover"
                      loading="lazy"
                    />
                  )}
                  {index === 0 && (
                    <span className="absolute top-1 left-1 rounded bg-white/90 px-1.5 text-xs font-medium text-slate-700">
                      Main
                    </span>
                  )}
                </div>
                {editor && (
                  <div className="flex justify-between gap-1 text-xs">
                    <span className="flex gap-1">
                      <SmallButton
                        label={`Move ${label.toLowerCase()} earlier`}
                        disabled={busy || index === 0}
                        onClick={() => {
                          move(index, -1);
                        }}
                      >
                        ←
                      </SmallButton>
                      <SmallButton
                        label={`Move ${label.toLowerCase()} later`}
                        disabled={busy || index === product.images.length - 1}
                        onClick={() => {
                          move(index, 1);
                        }}
                      >
                        →
                      </SmallButton>
                    </span>
                    <SmallButton
                      label={`Remove ${label.toLowerCase()}`}
                      danger
                      disabled={busy}
                      onClick={() => {
                        if (window.confirm(`Remove ${label.toLowerCase()}?`))
                          remove.mutate(image.id);
                      }}
                    >
                      Remove
                    </SmallButton>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {editor && (
        <div>
          <label
            htmlFor="image-file"
            className={`inline-block rounded-control border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-800 ${
              busy || full ? 'cursor-not-allowed opacity-50' : 'cursor-pointer hover:bg-slate-50'
            }`}
          >
            {upload.isPending ? 'Uploading…' : 'Add image'}
          </label>
          <input
            ref={input}
            id="image-file"
            type="file"
            accept="image/jpeg,image/png,image/webp"
            className="sr-only"
            disabled={busy || full}
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file === undefined) return;
              const problem = checkImageFile(file);
              setFileError(problem);
              if (problem === null) upload.mutate(file);
              else event.target.value = '';
            }}
          />
          <p className="mt-1 text-xs text-slate-600">
            {full
              ? `This product has the most images it can have (${String(MAX_IMAGES_PER_PRODUCT)}).`
              : `JPEG, PNG or WebP, up to 2 MB. Up to ${String(MAX_IMAGES_PER_PRODUCT)} images; the first is the main one.`}
          </p>
        </div>
      )}
    </section>
  );
}

function SmallButton({
  label,
  danger = false,
  disabled,
  onClick,
  children,
}: {
  label: string;
  danger?: boolean;
  disabled: boolean;
  onClick: () => void;
  children: string;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className={`rounded px-1.5 py-0.5 font-medium ring-1 ring-inset disabled:opacity-40 ${
        danger
          ? 'text-rose-700 ring-rose-200 hover:bg-rose-50'
          : 'text-slate-700 ring-slate-300 hover:bg-slate-50'
      }`}
    >
      {children}
    </button>
  );
}

/** For the products list: the main image, small, or an empty square. */
export function Thumbnail({ product }: { product: Product }) {
  const url = product.images[0]?.url ?? null;
  return (
    <span className="block h-10 w-10 shrink-0 overflow-hidden rounded border border-slate-200 bg-slate-100">
      {url !== null && (
        <img src={url} alt="" className="h-full w-full object-cover" loading="lazy" />
      )}
    </span>
  );
}
