/**
 * What a page shows while its code downloads: a quiet ink skeleton, no amber (nothing here is
 * "now") and no spinner. Rendered as the direct child of .main, so it scrolls and lays out like
 * a page, and hidden for its first 250 ms there, so a page that loads quickly never flashes it.
 */
export default function PageLoading({ page }: { page: string }) {
  return (
    <div className="pad narrow page-loading" role="status" aria-live="polite" aria-busy="true">
      <p className="hint">Loading {page}…</p>
      <div className="page-loading-bar" aria-hidden="true" />
      <div className="page-loading-bar short" aria-hidden="true" />
      <div className="page-loading-bar" aria-hidden="true" />
    </div>
  );
}
