/** What one chunk of a sweep's trim removes, approximately. */
export const CHUNK_ENTRIES = 10_000;
/** One more than a chunk removes approximately, so a full list of pending entries shows a removal above any approximate chunk's. */
export const PENDING_LISTED = CHUNK_ENTRIES + 1;
