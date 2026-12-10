import { useEffect, useState } from "react";

/**
 * What a page shows while its code downloads: a quiet ink skeleton, no amber (nothing here is
 * "now") and no spinner. Rendered as the direct child of .main, so it scrolls and lays out like
 * a page, and hidden for its first 250 ms there, so a page that loads quickly never flashes it.
 * Its words are announced once, as it appears: the live region is on the page first and gets
 * them then, since one that arrives with its text in it often isn't announced (and a busy one
 * never is). A page that loads within those 250 ms says nothing, as it shows nothing.
 */
export default function PageLoading({ page }: { page: string }) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const t = window.setTimeout(() => setShown(true), 250);
    return () => window.clearTimeout(t);
  }, []);
  return (
    <div className="pad narrow page-loading">
      <p className="hint" role="status">{shown ? `Loading ${page}…` : "\u00a0"}</p>
      <div className="page-loading-bar" aria-hidden="true" />
      <div className="page-loading-bar short" aria-hidden="true" />
      <div className="page-loading-bar" aria-hidden="true" />
    </div>
  );
}
