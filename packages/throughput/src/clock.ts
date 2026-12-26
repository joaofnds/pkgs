export interface Clock {
	/** Milliseconds since any fixed moment. They never go back. */
	now(): number;
}
