export interface Random {
	/** At least 0 and below 1. */
	fraction(): number;
	/**
	 * The id of an emitted event, in 1 to 128 printable ASCII characters
	 * without a space. No two calls on any instance may return the same one,
	 * since a topic with a deduplication window drops an event whose id it has
	 * seen, and the emit still resolves.
	 */
	id(): string;
	/** Flume makes the id of an instance from these, so no two instances may draw the same. */
	bytes(count: number): Uint8Array;
}
