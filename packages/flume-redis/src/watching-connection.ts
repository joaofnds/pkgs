/** A connection that keeps a `WATCH` until a section on it ends one, as the transaction queue and the deduplication pool read it. */
export interface WatchingConnection {
	readonly isReady: boolean;
	unwatch(): Promise<unknown>;
}
