import { Consumer, ConsumerInfo } from "@nats-io/jetstream";
import { minimumFetchExpiresMs } from "./consume-options";

export interface PullRoute {
	readonly durable: Consumer;
	readonly count: number;
	readonly maxExpires?: number;
	readonly noWait?: boolean;
	readonly replay?: "replay";
}

interface Route {
	readonly durable: Consumer;
	ready: number;
	pending: boolean;
}

function available(info: ConsumerInfo): number {
	const headroom = (info.config.max_ack_pending ?? 0) - info.num_ack_pending;
	return Math.min(info.num_pending, Math.max(0, headroom));
}

/** Only a reserved native pull can advance either durable. INFO observes demand without delivery. */
export class NatsPullRoutes {
	private readonly live: Route;
	private readonly replay: Route;
	private preferReplay = true;
	private replayWasReady: boolean;
	private refreshAt = performance.now() + 250;
	constructor(
		live: Consumer,
		replay: Consumer,
		descriptors: { live: ConsumerInfo; replay: ConsumerInfo },
		private readonly inspect: (
			signal: AbortSignal,
		) => Promise<{ live: ConsumerInfo; replay: ConsumerInfo }>,
	) {
		this.live = {
			durable: live,
			ready: available(descriptors.live),
			pending: descriptors.live.num_ack_pending > 0,
		};
		this.replay = {
			durable: replay,
			ready: available(descriptors.replay),
			pending: descriptors.replay.num_ack_pending > 0,
		};
		this.replayWasReady = this.replay.ready > 0;
	}

	async next(count: number, signal: AbortSignal): Promise<PullRoute> {
		if (performance.now() >= this.refreshAt) {
			const result = await this.inspect(signal);
			this.live.pending = result.live.num_ack_pending > 0;
			this.replay.pending = result.replay.num_ack_pending > 0;
			this.live.ready = available(result.live);
			this.replay.ready = available(result.replay);
			this.replayWasReady = this.replay.ready > 0;
			this.refreshAt = performance.now() + 250;
		}
		const liveCandidate = this.live.ready > 0 || this.live.pending;
		const replayCandidate = this.replay.ready > 0 || this.replay.pending;
		const replay =
			(replayCandidate && (this.preferReplay || !liveCandidate)) ||
			(this.replayWasReady && !liveCandidate && !replayCandidate);
		const route = replay ? this.replay : this.live;
		const noWait = route.ready === 0 && route.pending;
		if (noWait) route.pending = false;
		this.preferReplay = !replay;
		const observed = route.ready > 0 || replay;
		const take = noWait
			? 1
			: route.ready > 0
				? Math.min(count, route.ready)
				: count;
		route.ready = Math.max(0, route.ready - take);
		return {
			durable: route.durable,
			noWait,
			count: take,
			// A competing consumer can take observed demand before this request arrives.
			maxExpires: observed || noWait ? minimumFetchExpiresMs : undefined,
			replay: replay ? "replay" : undefined,
		};
	}
}
