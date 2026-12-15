// Cache keys used by more than one page. Kept out of the pages, which load on demand:
// importing a key from a page would load the whole page with it.
export const ordersQueryKey = (orgId: string) => ['org', orgId, 'orders'] as const;
export const productsQueryKey = (orgId: string) => ['org', orgId, 'products'] as const;
