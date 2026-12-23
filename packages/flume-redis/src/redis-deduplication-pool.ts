import { WatchingConnection } from "./watching-connection";

export interface PooledLink {
	readonly isOpen: boolean;
	readonly connection: Pick<WatchingConnection, "unwatch">;
}

/** Redis keeps a `WATCH` per connection, and any `EXEC` or `UNWATCH` on it clears every key it watches, so no two emits share a link at once. */
export class RedisDeduplicationPool<Link extends PooledLink> {
	private readonly idle: Link[];
	private readonly waiting: ((link: Link) => void)[] = [];

	constructor(links: readonly Link[]) {
		this.idle = [...links];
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

		const lent = Promise.withResolvers<Link>();

		this.waiting.push(lent.resolve);

		return lent.promise;
	}

	private give(link: Link): void {
		const next = this.waiting.shift();
		if (next === undefined) this.idle.push(link);
		else next(link);
	}
}
