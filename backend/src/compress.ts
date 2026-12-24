import compression from "compression";

/**
 * Text goes out compressed: a first visit on hotel wifi fetches 100 kB of app instead of 335.
 * compression() itself leaves alone what gains nothing (photos, answers under 1 kB) and the live job
 * stream, whose Cache-Control says no-transform: without that word its events would wait in a buffer.
 *
 * A request for PART of a file goes out plain. A browser that lost the signal half-way asks for the
 * rest, still offering gzip; compressed, the rest would be glued onto the plain half it already has,
 * and that broken file kept for a year (the hashed files are "immutable").
 */
export const compress = compression({
  filter: (req, res) => !req.headers.range && compression.filter(req, res),
});
