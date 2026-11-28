import { AckBatch } from "./ack-batch";

export class RedisReadRoute {
	acks = new AckBatch();
	reclaimCursor = "0";
	pendingCursor?: string;
	constructor(
		readonly stream: string,
		readonly kind: "live" | "replay",
	) {}
}

/** A member owns one reader and one admission budget across both physical streams. */
export class RedisReadRoutes {
	readonly live: RedisReadRoute;
	readonly replay: RedisReadRoute;
	private inspectAt = 0;
	private replayReady = false;
	private replayPending = false;
	private liveEmpty = false;
	private lastFresh?: RedisReadRoute;
	private lastClaim?: RedisReadRoute;
	private lastOwn?: RedisReadRoute;

	constructor(
		live: string,
		replay: string,
		private readonly now = () => performance.now(),
	) {
		this.live = new RedisReadRoute(live, "live");
		this.replay = new RedisReadRoute(replay, "replay");
	}
	get inspectDue() {
		return this.now() >= this.inspectAt;
	}
	inspect(lag: number | null, pending: number) {
		this.replayReady = lag === null || lag > 0;
		this.replayPending = pending > 0;
		this.liveEmpty = false;
		this.inspectAt = this.now() + 250;
	}
	fresh() {
		this.lastFresh =
			this.replayReady && (this.liveEmpty || this.lastFresh !== this.replay)
				? this.replay
				: this.live;
		return this.lastFresh;
	}
	blockMs(limit: number) {
		if (this.replayReady) return 0;
		return Math.min(limit, Math.max(1, Math.ceil(this.inspectAt - this.now())));
	}
	read(route: RedisReadRoute, count: number) {
		if (route === this.live) this.liveEmpty = count === 0;
		else {
			this.replayReady = count > 0;
			if (count > 0) this.replayPending = true;
		}
	}
	claim() {
		this.lastClaim =
			this.replayPending && this.lastClaim !== this.replay
				? this.replay
				: this.live;
		return this.lastClaim;
	}
	replaced() {
		this.live.pendingCursor = "0-0";
		this.replay.pendingCursor = "0-0";
		this.inspectAt = 0;
	}
	own() {
		for (const route of this.lastOwn === this.live
			? [this.replay, this.live]
			: [this.live, this.replay]) {
			if (route.pendingCursor !== undefined) {
				this.lastOwn = route;
				return { route, cursor: route.pendingCursor };
			}
		}
	}
}
