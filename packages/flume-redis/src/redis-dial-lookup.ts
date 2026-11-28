import { lookup } from "node:dns";
import { LookupFunction } from "node:net";

export class RedisDialLookup {
	private pending?: Promise<void>;
	private stopped = false;

	constructor(private readonly resolve: LookupFunction = lookup) {}

	readonly lookup: LookupFunction = (hostname, options, callback) => {
		// A native connect timeout does not cancel the OS or user-supplied resolver.
		// Let node-redis apply its reconnect strategy without queuing another lookup.
		if (this.stopped || this.pending) {
			const error = Object.assign(
				new Error("Redis dial cannot start another lookup"),
				{ code: "EAI_AGAIN" },
			);
			queueMicrotask(() => callback(error, "", 4));
			return;
		}

		const done = Promise.withResolvers<void>();
		this.pending = done.promise;
		const finish = () => {
			if (this.pending === done.promise) this.pending = undefined;
			done.resolve();
		};
		try {
			this.resolve(hostname, options, (...args) => {
				try {
					callback(...args);
				} finally {
					finish();
				}
			});
		} catch (error) {
			finish();
			throw error;
		}
	};

	async close(): Promise<void> {
		this.stopped = true;
		await this.pending;
	}
}
