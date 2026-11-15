import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Clock } from "@joaofnds/flume";
import { FakeClock } from "@joaofnds/flume/testing";
import { ConsumerNotification } from "@nats-io/jetstream";
import {
	BrokerProbe,
	ConsumerDegradation,
	ConsumerStall,
	DegradationReason,
	StallReason,
} from "./broker-probe";
import { IDLE_HEARTBEAT_MS } from "./consume-options";
import { ConsumerHealth, REPORT_INTERVAL_MS } from "./consumer-health";
import { FakeConnectionEvents } from "./test-support/fake-connection-events";
import { FakeTicker } from "./test-support/fake-ticker";
import { Feed } from "./test-support/feed";
import { RecordingBrokerProbe } from "./test-support/recording-broker-probe";
import { ThrowingBrokerProbe } from "./test-support/throwing-broker-probe";

const SUBJECT = "flume.orders";
const DURABLE = "orders__workers";

const DELETED: ConsumerNotification = {
	type: "consumer_deleted",
	code: 409,
	description: "consumer deleted",
};

const NO_RESPONDERS: ConsumerNotification = {
	type: "no_responders",
	code: 503,
};

interface StallCase {
	notification: ConsumerNotification;
	reason: StallReason;
	// the library's own consecutive-failure count. Only heartbeats_missed and
	// consumer_not_found carry one; the reachable stream_not_found emits
	// { type, name } alone.
	consecutive?: number;
}

const STALLING: StallCase[] = [
	{ notification: DELETED, reason: "consumer_deleted" },
	{
		notification: {
			type: "consumer_not_found",
			name: DURABLE,
			stream: "flume",
			count: 1,
		},
		reason: "consumer_not_found",
		consecutive: 1,
	},
	{
		notification: { type: "stream_not_found", name: "flume" },
		reason: "stream_not_found",
	},
	{
		notification: { type: "heartbeats_missed", count: 2 },
		reason: "heartbeats_missed",
		consecutive: 2,
	},
];

interface DegradationCase {
	notification: ConsumerNotification;
	reason: DegradationReason;
}

const DEGRADING: DegradationCase[] = [
	{ notification: NO_RESPONDERS, reason: "no_responders" },
	{
		notification: {
			type: "exceeded_limits",
			code: 409,
			description: "max waiting",
		},
		reason: "exceeded_limits",
	},
];

const NEXT: ConsumerNotification = {
	type: "next",
	options: {
		batch: 10,
		no_wait: false,
		expires: 30_000,
		max_bytes: 0,
		idle_heartbeat: 15_000,
	},
};

const ROUTINE: ConsumerNotification[] = [
	{ type: "debug", code: 100, description: "ignored status" },
	{ type: "discard", messagesLeft: 3, bytesLeft: 512 },
	NEXT,
	{ type: "heartbeat", lastConsumerSequence: 7, lastStreamSequence: 9 },
	{ type: "flow_control" },
	{ type: "consumer_pinned", id: "pin-1" },
	{ type: "consumer_unpinned" },
	{ type: "reset", name: DURABLE },
	{ type: "ordered_consumer_recreated", name: DURABLE },
];

function stall(
	reason: StallReason,
	occurrences: number,
	consecutive?: number,
): ConsumerStall {
	return {
		subject: SUBJECT,
		durable: DURABLE,
		reason,
		occurrences,
		consecutive,
	};
}

function degradation(
	reason: DegradationReason,
	occurrences: number,
): ConsumerDegradation {
	return { subject: SUBJECT, durable: DURABLE, reason, occurrences };
}

function watch(
	probe: BrokerProbe,
	source: AsyncIterable<ConsumerNotification>,
	clock?: Clock,
): Promise<void> {
	return new ConsumerHealth(
		probe,
		IDLE_HEARTBEAT_MS,
		clock,
		new FakeTicker(),
	).watch(source, new FakeConnectionEvents(), SUBJECT, DURABLE, () => false);
}

// lets the health watch's loop take what was pushed to its feed
function settled(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

async function* sourceOf(
	...notifications: ConsumerNotification[]
): AsyncIterable<ConsumerNotification> {
	for (const notification of notifications) yield notification;
}

async function* failing(
	source: AsyncIterable<ConsumerNotification>,
	error: unknown,
): AsyncIterable<ConsumerNotification> {
	yield* source;
	throw error;
}

type Step = ConsumerNotification | { advance: number };

// The clock has to move from inside the generator: watch() is awaited as a
// whole, so an advance() written after it cannot land between two arrivals.
async function* scripted(
	clock: FakeClock,
	...steps: Step[]
): AsyncIterable<ConsumerNotification> {
	for (const step of steps) {
		if ("advance" in step) clock.advance(step.advance);
		else yield step;
	}
}

describe(ConsumerHealth, () => {
	let probe: RecordingBrokerProbe;

	beforeEach(() => {
		probe = new RecordingBrokerProbe();
	}, 30_000);

	it.each(STALLING)(
		"reports $reason as a consumer stall",
		async ({ notification, reason, consecutive }) => {
			await watch(probe, sourceOf(notification));

			expect(probe.consumerStalledCalls).toEqual([
				stall(reason, 1, consecutive),
			]);
			expect(probe.consumerDegradedCalls).toEqual([]);
		},
	);

	it.each(DEGRADING)(
		"reports $reason as a consumer degradation",
		async ({ notification, reason }) => {
			await watch(probe, sourceOf(notification));

			expect(probe.consumerDegradedCalls).toEqual([degradation(reason, 1)]);
			expect(probe.consumerStalledCalls).toEqual([]);
		},
	);

	it.each(ROUTINE)("reports nothing for $type", async (notification) => {
		await watch(probe, sourceOf(notification));

		expect(probe.consumerStalledCalls).toEqual([]);
		expect(probe.consumerDegradedCalls).toEqual([]);
	});

	it("emits once per reason per report interval, counting the suppressed arrivals", async () => {
		const clock = new FakeClock();

		await watch(
			probe,
			scripted(
				clock,
				DELETED,
				DELETED,
				DELETED,
				{ advance: REPORT_INTERVAL_MS },
				DELETED,
			),
			clock,
		);

		expect(probe.consumerStalledCalls).toEqual([
			stall("consumer_deleted", 1),
			stall("consumer_deleted", 3),
		]);
	});

	it("flushes the suppressed residue when the source ends", async () => {
		const clock = new FakeClock();

		await watch(probe, scripted(clock, DELETED, DELETED), clock);

		expect(probe.consumerStalledCalls).toEqual([
			stall("consumer_deleted", 1),
			stall("consumer_deleted", 1),
		]);
	});

	it("bounds each reason on its own schedule", async () => {
		const clock = new FakeClock();

		await watch(probe, scripted(clock, DELETED, NO_RESPONDERS), clock);

		expect(probe.consumerStalledCalls).toEqual([stall("consumer_deleted", 1)]);
		expect(probe.consumerDegradedCalls).toEqual([
			degradation("no_responders", 1),
		]);
	});

	it("ignores a notification type the table does not know", async () => {
		const unknown = {
			type: "not_a_real_type",
		} as unknown as ConsumerNotification;

		await watch(probe, sourceOf(unknown, DELETED));

		expect(probe.consumerStalledCalls).toEqual([stall("consumer_deleted", 1)]);
	});

	it("flushes the residue and reports status_watch_failed when the loop throws", async () => {
		const clock = new FakeClock();

		await watch(
			probe,
			failing(scripted(clock, DELETED, DELETED), new Error("status boom")),
			clock,
		);

		expect(probe.consumerStalledCalls).toEqual([
			stall("consumer_deleted", 1),
			stall("consumer_deleted", 1),
		]);
		expect(probe.consumerDegradedCalls).toEqual([
			degradation("status_watch_failed", 1),
		]);
	});

	it("reports no status_watch_failed when the source ends cleanly", async () => {
		await watch(probe, sourceOf(DELETED));

		expect(probe.consumerDegradedCalls).toEqual([]);
	});

	it("resolves even when every probe call throws", async () => {
		await expect(
			watch(new ThrowingBrokerProbe(), sourceOf(DELETED, NO_RESPONDERS)),
		).resolves.toBeUndefined();
	});

	it.each([500, 15_000, 30_000])(
		"schedules outage checks at the configured %i ms heartbeat interval",
		async (idleHeartbeat) => {
			const ticker = new FakeTicker();
			const notifications = new Feed<ConsumerNotification>();
			const connection = new FakeConnectionEvents();
			const watching = new ConsumerHealth(
				probe,
				idleHeartbeat,
				new FakeClock(),
				ticker,
			).watch(notifications, connection, SUBJECT, DURABLE, () => false);

			connection.disconnect();
			notifications.stop();
			await watching;

			expect(ticker.intervals).toEqual([idleHeartbeat]);
		},
	);

	describe("when the connection is lost", () => {
		let ticker: FakeTicker;
		let notifications: Feed<ConsumerNotification>;
		let connection: FakeConnectionEvents;
		let ended: boolean;
		let watching: Promise<void>;

		beforeEach(() => {
			ticker = new FakeTicker();
			notifications = new Feed();
			connection = new FakeConnectionEvents();
			ended = false;
			watching = new ConsumerHealth(probe, 500, new FakeClock(), ticker).watch(
				notifications,
				connection,
				SUBJECT,
				DURABLE,
				() => ended,
			);
		}, 30_000);

		afterEach(async () => {
			notifications.stop();
			await watching;
		}, 30_000);

		async function resume(): Promise<void> {
			connection.reconnect();
			notifications.push(NEXT);
			await settled();
		}

		it("runs one set of ticks when a disconnect repeats", async () => {
			connection.disconnect();

			connection.disconnect();

			expect(ticker.running).toBe(1);
		});

		it("reports nothing on the first tick", async () => {
			connection.disconnect();

			ticker.tick();

			expect(probe.consumerStalledCalls).toEqual([]);
		});

		it("reports the consumer stalled on the second tick", async () => {
			connection.disconnect();

			ticker.tick(2);

			expect(probe.consumerStalledCalls).toEqual([stall("connection_lost", 1)]);
		});

		it("reports again on every later tick", async () => {
			connection.disconnect();

			ticker.tick(4);

			expect(probe.consumerStalledCalls).toEqual([
				stall("connection_lost", 1),
				stall("connection_lost", 1),
				stall("connection_lost", 1),
			]);
		});

		it("keeps reporting after a reconnect until the consumer pulls", async () => {
			connection.disconnect();
			connection.reconnect();

			ticker.tick(2);

			expect(probe.consumerStalledCalls).toEqual([stall("connection_lost", 1)]);
		});

		it("keeps reporting through a pull made during the outage", async () => {
			connection.disconnect();
			notifications.push(NEXT);
			await settled();

			ticker.tick(2);

			expect(probe.consumerStalledCalls).toEqual([stall("connection_lost", 1)]);
		});

		it("stops reporting at the first pull after a reconnect", async () => {
			connection.disconnect();
			ticker.tick(2);

			await resume();
			ticker.tick(2);

			expect(probe.consumerStalledCalls).toEqual([stall("connection_lost", 1)]);
			expect(ticker.running).toBe(0);
		});

		it("reports nothing when the consumer pulls again before the second tick", async () => {
			connection.disconnect();
			ticker.tick();

			await resume();
			ticker.tick(3);

			expect(probe.consumerStalledCalls).toEqual([]);
		});

		it("keeps reporting when the connection drops again before the consumer pulls", async () => {
			connection.disconnect();
			connection.reconnect();
			connection.disconnect();

			notifications.push(NEXT);
			await settled();
			ticker.tick(2);

			expect(probe.consumerStalledCalls).toEqual([stall("connection_lost", 1)]);
		});

		it("counts a later outage from its own start", async () => {
			connection.disconnect();
			ticker.tick();
			await resume();

			connection.disconnect();
			ticker.tick();

			expect(probe.consumerStalledCalls).toEqual([]);
		});

		it("keeps reporting a later outage through a pull made during it", async () => {
			connection.disconnect();
			await resume();
			connection.disconnect();

			notifications.push(NEXT);
			await settled();
			ticker.tick(2);

			expect(probe.consumerStalledCalls).toEqual([stall("connection_lost", 1)]);
		});

		it("hands over to the consumer's own failure once it reports one after a reconnect", async () => {
			connection.disconnect();
			connection.reconnect();

			notifications.push({
				type: "consumer_not_found",
				name: DURABLE,
				stream: "flume",
				count: 1,
			});
			await settled();
			ticker.tick(2);

			expect(probe.consumerStalledCalls).toEqual([
				stall("consumer_not_found", 1, 1),
			]);
			expect(ticker.running).toBe(0);
		});

		// stop() reaches the status listeners only through the message iterator,
		// which a drain with every slot held by a hung handler never reads
		it("stops reporting once the consumer has ended while its status stays open", async () => {
			connection.disconnect();
			ticker.tick();

			ended = true;
			ticker.tick();

			expect(probe.consumerStalledCalls).toEqual([]);
			expect(ticker.running).toBe(0);
		});

		it("stops its ticks and unsubscribes when the consumer ends", async () => {
			connection.disconnect();

			notifications.stop();
			await watching;

			expect(ticker.running).toBe(0);
			expect(connection.subscribers).toBe(0);
		});
	});
});
