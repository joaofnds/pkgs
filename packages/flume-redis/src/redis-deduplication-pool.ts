import { Clock } from "@joaofnds/flume";
import { DeduplicationWaitExceededError } from "./deduplication-wait-exceeded-error";
import { WatchingConnection } from "./watching-connection";

export interface PooledLink {
	readonly isOpen: boolean;
	readonly connection: Pick<WatchingConnection, "unwatch">;
}

export interface RedisDeduplicationPoolOptions<Link> {
	readonly links: readonly Link[];
	readonly clock: Clock;
	readonly waitLimitMs: number;
}

/** Redis keeps a `WATCH` per connection, and any `EXEC` or `UNWATCH` on it clears every key it watches, so no two emits share a link at once. */
export class RedisDeduplicationPool<Link extends PooledLink> {
	private readonly idle: Link[];
	private readonly waiting = new Set<(link: Link) => void>();
	private readonly clock: Clock;
	private readonly waitLimitMs: number;

	constructor(options: RedisDeduplicationPoolOptions<Link>) {
		this.idle = [...options.links];
		this.clock = options.clock;
		this.waitLimitMs = options.waitLimitMs;
	}

	async run<T>(section: (link: Link) => Promise<T>): Promise<T> {
		const link = await this.take();

		try {
			return await section(link);
		} catch (cause) {
			if (link.isOpen)
				await link.connection.unwatch().catch(() => {
					throw cause;
				});

			throw cause;
		} finally {
			this.give(link);
		}
	}

	private take(): Promise<Link> {
		const open = this.idle.findLastIndex(({ isOpen }) => isOpen);
		const index = open === -1 ? this.idle.length - 1 : open;
		if (index !== -1) return Promise.resolve(this.idle.splice(index, 1)[0]);

		return this.nextGiven();
	}

	private nextGiven(): Promise<Link> {
		const given = Promise.withResolvers<Link>();
		const cancelLimit = this.clock.after(this.waitLimitMs, () => {
			this.waiting.delete(lend);
			given.reject(new DeduplicationWaitExceededError(this.waitLimitMs));
		});
		const lend = (link: Link) => {
			this.waiting.delete(lend);
			cancelLimit();
			given.resolve(link);
		};

		this.waiting.add(lend);

		return given.promise;
	}

	private give(link: Link): void {
		const [next] = this.waiting;
		if (next === undefined) this.idle.push(link);
		else next(link);
	}
}
