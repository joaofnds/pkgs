export interface WatchingConnection {
	readonly isReady: boolean;
	unwatch(): Promise<unknown>;
}
