import { Link, isRouteErrorResponse, useRouteError } from 'react-router';

/** Fallback when a page throws while rendering. Shows no internals, just a way back. */
export function RouteError() {
  const error = useRouteError();
  const status = isRouteErrorResponse(error) ? error.status : undefined;

  return (
    <div className="mx-auto max-w-md px-6 py-24 text-center">
      <h1 className="text-2xl font-semibold">Something went wrong</h1>
      <p className="mt-2 text-slate-600">
        {status ? `Error ${status}. ` : ''}Try again, or go back to the start.
      </p>
      <Link to="/" className="mt-6 inline-block text-sm font-medium text-indigo-600">
        Back to Stockroom
      </Link>
    </div>
  );
}
