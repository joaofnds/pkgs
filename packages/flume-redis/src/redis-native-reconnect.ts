interface NativeClient {
	readonly isReady: boolean;
	destroy(): void;
	prependListener(
		event: "ready" | "reconnecting" | "error" | "terminated",
		listener: () => void,
	): unknown;
}

// In redis 6.3.1 the initial connect promise owns its retries. Once ready, the
// SDK starts a separate reconnect loop and does not expose that loop's promise.
export class RedisNativeReconnect {
	private wasReady = false;
	private stopping = false;
	private mayBeSleeping = false;
	private cycle?: PromiseWithResolvers<void>;

	constructor(
		private readonly client: NativeClient,
		markDial: () => void,
	) {
		client.prependListener("ready", () => {
			this.wasReady = true;
			this.finish();
		});
		client.prependListener("terminated", () => this.finish());
		client.prependListener("reconnecting", () => {
			markDial();
			if (!this.wasReady) return;
			if (this.cycle && this.stopping) {
				// The sleep has returned. Destroy before the SDK tests isOpen for its next dial.
				this.finish();
				return;
			}
			this.cycle ??= Promise.withResolvers<void>();
			this.mayBeSleeping = false;
		});
		client.prependListener("error", () => {
			if (!this.cycle || client.isReady) return;
			if (this.stopping && !this.mayBeSleeping) this.finish();
			else this.mayBeSleeping = true;
		});
	}

	stop(): Promise<void> {
		this.stopping = true;
		if (this.cycle) return this.cycle.promise;
		this.client.destroy();
		return Promise.resolve();
	}

	private finish(): void {
		const cycle = this.cycle;
		this.cycle = undefined;
		if (this.stopping) this.client.destroy();
		cycle?.resolve();
	}
}
