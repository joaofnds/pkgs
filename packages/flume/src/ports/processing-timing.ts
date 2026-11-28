export interface ProcessingTiming {
	/** Omitted when the measurement clock could not supply a reading. */
	readonly handlerDurationMs?: number;
	readonly endToEndLatencyMs?: number;
}
