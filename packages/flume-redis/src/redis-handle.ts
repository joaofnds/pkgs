import { RedisSockets } from "./redis-sockets";
import { Timer } from "./timer";

// A reader keeps its place across recovery, including pauses between attempts.
// Finishing a subscription can precede retirement of a timed-out dial or lookup.
export class RedisHandle {
	private current?: RedisSockets;
	private ending = false;
	private readonly retired = Promise.withResolvers<void>();

	constructor(
		private readonly timer: Timer,
		private readonly release: () => void,
	) {}

	sockets(): RedisSockets {
		if (this.ending || this.current)
			throw new Error("Redis handle is closed or still owns a client");

		const sockets = new RedisSockets(this.timer, () => {
			if (this.current !== sockets) return;

			this.current = undefined;
			if (this.ending) this.finish();
		});
		this.current = sockets;
		return sockets;
	}

	stop(): Promise<void> {
		if (!this.ending) {
			this.ending = true;
			if (!this.current) this.finish();
		}
		return this.retired.promise;
	}

	private finish(): void {
		this.release();
		this.retired.resolve();
	}
}
