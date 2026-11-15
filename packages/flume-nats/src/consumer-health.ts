import { Clock, SystemClock } from "@joaofnds/flume";
import { ConsumerNotification } from "@nats-io/jetstream";
import { BrokerProbe, DegradationReason, StallReason } from "./broker-probe";
import { ConnectionEvents, ConnectionListener } from "./connection-lifecycle";
import { IDLE_HEARTBEAT_MS } from "./consume-options";
import { CancelTicks, SystemTicker, Ticker } from "./ticker";

// A status notification is paced by the server, not by flume, so emission is
// bounded rather than passed straight through. One second is fifteen times
// faster than the fastest real signal (idle_heartbeat defaults to 15s), so the
// bound never delays a genuine report.
export const REPORT_INTERVAL_MS = 1000;

type ReportedVerdict =
	| { readonly kind: "stalled"; readonly reason: StallReason }
	| { readonly kind: "degraded"; readonly reason: DegradationReason };

type HealthVerdict = ReportedVerdict | { readonly kind: "ignored" };

const IGNORED: HealthVerdict = { kind: "ignored" };

const VERDICTS: Record<ConsumerNotification["type"], HealthVerdict> = {
	consumer_deleted: { kind: "stalled", reason: "consumer_deleted" },
	consumer_not_found: { kind: "stalled", reason: "consumer_not_found" },
	stream_not_found: { kind: "stalled", reason: "stream_not_found" },
	heartbeats_missed: { kind: "stalled", reason: "heartbeats_missed" },
	no_responders: { kind: "degraded", reason: "no_responders" },
	exceeded_limits: { kind: "degraded", reason: "exceeded_limits" },
	debug: IGNORED,
	discard: IGNORED,
	next: IGNORED,
	heartbeat: IGNORED,
	flow_control: IGNORED,
	consumer_pinned: IGNORED,
	consumer_unpinned: IGNORED,
	reset: IGNORED,
	ordered_consumer_recreated: IGNORED,
};

interface ReasonState {
	readonly verdict: ReportedVerdict;
	lastEmittedAt: number;
	suppressed: number;
	consecutive?: number;
}

// Only these two notifications carry the library's own consecutive-failure
// count; the reachable stream_not_found emits { type, name } alone.
function consecutiveOf(notification: ConsumerNotification): number | undefined {
	return notification.type === "heartbeats_missed" ||
		notification.type === "consumer_not_found"
		? notification.count
		: undefined;
}

// The library turns its heartbeat monitor off while disconnected, so an outage
// is counted here instead, on the monitor's own schedule: two missed intervals
// before the first report, then one report per interval.
const OUTAGE_TICKS_BEFORE_STALL = 2;

class Outage implements ConnectionListener {
	private cancel?: CancelTicks;
	private ticks = 0;
	private hasReconnected = false;

	constructor(
		private readonly ticker: Ticker,
		private readonly hasEnded: () => boolean,
		private readonly report: () => void,
	) {}

	disconnected(): void {
		this.hasReconnected = false;
		if (this.cancel) return;

		this.ticks = 0;
		this.cancel = this.ticker.every(IDLE_HEARTBEAT_MS, () => this.tick());
	}

	reconnected(): void {
		this.hasReconnected = true;
	}

	// a reconnect alone is not recovery: the consumer can sit re-checking its
	// durable with nothing delivered, so the outage ends only when the consumer
	// pulls again or reports a failure of its own, which then speaks for it
	heardFrom(): void {
		if (this.hasReconnected) this.end();
	}

	end(): void {
		this.cancel?.();
		this.cancel = undefined;
	}

	private tick(): void {
		if (this.hasEnded()) {
			this.end();
			return;
		}

		this.ticks += 1;
		if (this.ticks >= OUTAGE_TICKS_BEFORE_STALL) this.report();
	}
}

export class ConsumerHealth {
	constructor(
		private readonly probe: BrokerProbe,
		private readonly clock: Clock = new SystemClock(),
		private readonly ticker: Ticker = new SystemTicker(),
	) {}

	async watch(
		source: AsyncIterable<ConsumerNotification>,
		connection: ConnectionEvents,
		subject: string,
		durable: string,
		hasEnded: () => boolean,
	): Promise<void> {
		const states = new Map<string, ReasonState>();
		const outage = new Outage(this.ticker, hasEnded, () =>
			this.probe.consumerStalled({
				subject,
				durable,
				reason: "connection_lost",
				occurrences: 1,
			}),
		);
		const unsubscribe = connection.subscribe(outage);

		try {
			// the body never awaits: the status listener is an unbounded queue,
			// and only a synchronous body keeps it shallow
			for await (const notification of source) {
				// a type the library sends but does not declare must not throw in
				// here: that would end health reporting for the process lifetime
				const verdict = VERDICTS[notification.type] ?? IGNORED;
				if (notification.type === "next" || verdict.kind === "stalled") {
					outage.heardFrom();
				}
				if (verdict.kind === "ignored") continue;

				const state = this.stateFor(states, verdict);
				state.suppressed += 1;
				state.consecutive = consecutiveOf(notification);
				if (this.due(state)) this.emit(state, subject, durable);
			}

			this.flush(states, subject, durable);
		} catch {
			this.reportWatchFailure(states, subject, durable);
		} finally {
			unsubscribe();
			outage.end();
		}
	}

	// health reporting for this consumer is over once the loop throws, which is
	// this card's own silent-death mode one level up, so it is reported rather
	// than swallowed. Never rethrown: watch() is un-awaited.
	private reportWatchFailure(
		states: Map<string, ReasonState>,
		subject: string,
		durable: string,
	): void {
		try {
			this.flush(states, subject, durable);
			this.probe.consumerDegraded({
				subject,
				durable,
				reason: "status_watch_failed",
				occurrences: 1,
			});
		} catch {
			// a probe implementation that throws must not become an unhandled
			// rejection either
		}
	}

	private flush(
		states: Map<string, ReasonState>,
		subject: string,
		durable: string,
	): void {
		for (const state of states.values()) {
			if (state.suppressed > 0) this.emit(state, subject, durable);
		}
	}

	private stateFor(
		states: Map<string, ReasonState>,
		verdict: ReportedVerdict,
	): ReasonState {
		const existing = states.get(verdict.reason);
		if (existing) return existing;

		const state: ReasonState = {
			verdict,
			lastEmittedAt: Number.NEGATIVE_INFINITY,
			suppressed: 0,
		};
		states.set(verdict.reason, state);
		return state;
	}

	private due(state: ReasonState): boolean {
		return (
			this.clock.now().getTime() - state.lastEmittedAt >= REPORT_INTERVAL_MS
		);
	}

	private emit(state: ReasonState, subject: string, durable: string): void {
		const occurrences = state.suppressed;
		state.suppressed = 0;
		state.lastEmittedAt = this.clock.now().getTime();

		if (state.verdict.kind === "stalled") {
			this.probe.consumerStalled({
				subject,
				durable,
				reason: state.verdict.reason,
				occurrences,
				consecutive: state.consecutive,
			});
		} else {
			this.probe.consumerDegraded({
				subject,
				durable,
				reason: state.verdict.reason,
				occurrences,
			});
		}
	}
}
