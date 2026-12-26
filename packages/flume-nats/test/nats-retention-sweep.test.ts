import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "bun:test";

import { SystemClock, Topic } from "@joaofnds/flume";
import { atMost, rejectionOf } from "@joaofnds/flume-test-support";
import { SweepRefusedError, SweptGap } from "@joaofnds/flume/adapter";
import { PurgeOpts } from "@nats-io/jetstream";

import { ConsumerListIncompleteError } from "../src/consumer-list-incomplete-error";
import { parkingStreamName, topicStreamName } from "../src/nats-names";
import { NatsRetentionSweep } from "../src/nats-retention-sweep";
import { SpyRequests } from "../src/test-support/spy-requests";
import { StubJsonReply } from "../src/test-support/stub-json-reply";
import { ApiRequests } from "./support/api-requests";
import { createRecordStream } from "./support/create-record-stream";
import { disconnectedAfter } from "./support/disconnected-after";
import { dyingAtItsPurge } from "./support/dying-at-its-purge";
import { JetStreamInspector } from "./support/jetstream-inspector";
import { maybeTotalsOf } from "./support/maybe-totals-of";
import { NOTHING } from "./support/nothing-lost";
import { RecordedGaps } from "./support/recorded-gaps";
import { recordingPurges } from "./support/recording-purges";
import { retentionSweepOver } from "./support/retention-sweep-over";
import { subjectsRecorded } from "./support/subjects-recorded";
import { SweptSubscription } from "./support/swept-subscription";
import { STORED, SweptTopic } from "./support/swept-topic";
import {
	LIVE_INTENT_MS,
	PERIOD_MS,
	RECENT_FINISH_MS,
	SHORT_PERIOD_MS,
	topicSweep,
} from "./support/topic-sweep";
import { withStreamCalls } from "./support/with-stream-calls";

const systemClock = new SystemClock();

describe(NatsRetentionSweep, () => {
	let inspector: JetStreamInspector;
	let retention: NatsRetentionSweep;
	let topic: Topic;
	let orders: SweptTopic;
	let gaps: RecordedGaps;
	let charge: SweptSubscription;
	let audit: SweptSubscription;

	beforeAll(async () => {
		inspector = await JetStreamInspector.connect();
		retention = retentionSweepOver(inspector, systemClock);
		await createRecordStream(inspector);
	});

	afterAll(() => inspector.close());

	beforeEach(() => {
		orders = new SweptTopic(inspector);
		topic = orders.topic;
		gaps = new RecordedGaps(inspector, topic);
		charge = new SweptSubscription(inspector, orders, "charge");
		audit = new SweptSubscription(inspector, orders, "audit");
	});

	it("removes what the topic stored before the cutoff", async () => {
		const cutoffServerMs = await orders.store();

		await retention.sweep(topicSweep(topic, cutoffServerMs));

		expect(await orders.remaining()).toEqual([4, 5]);
	});

	it("purges a backlog in steps of at most 10,000 messages until the cutoff", async () => {
		const cutoffServerMs = await orders.storeBacklog(25_000);
		const purges: (PurgeOpts | undefined)[] = [];

		await recordingPurges(inspector, purges).sweep(
			topicSweep(topic, cutoffServerMs),
		);

		expect({ remaining: await orders.remaining(), purges }).toEqual({
			remaining: [],
			purges: [{ seq: 10_001 }, { seq: 20_001 }, { seq: 25_001 }],
		});
	});

	it("counts every subscription of a topic with more consumers than the server lists at once", async () => {
		const cutoffServerMs = await orders.store();
		const names = Array.from({ length: 300 }, (_, index) => `charge-${index}`);
		await Promise.all(
			names.map((name) =>
				new SweptSubscription(inspector, orders, name).consume({
					read: 0,
					acknowledged: [],
				}),
			),
		);

		await retention.sweep(topicSweep(topic, cutoffServerMs));

		const counted = await retention.gaps(topic);

		expect(counted.map(({ subscription }) => subscription.name).sort()).toEqual(
			names.sort(),
		);
	});

	it("counts what a subscription had yet to receive as never delivered", async () => {
		const cutoffServerMs = await orders.store();
		await charge.consume({ read: 0, acknowledged: [] });

		await retention.sweep(topicSweep(topic, cutoffServerMs));

		expect(await maybeTotalsOf(retention, charge.address)).toEqual({
			...NOTHING,
			neverDelivered: atMost(3),
		});
	});

	it("counts what a subscription held as removed while pending", async () => {
		const cutoffServerMs = await orders.store();
		await charge.consume({ read: 5, acknowledged: [1] });

		await retention.sweep(topicSweep(topic, cutoffServerMs));

		expect(await maybeTotalsOf(retention, charge.address)).toEqual({
			...NOTHING,
			removedWhilePending: atMost(2),
		});
	});

	it("counts nothing for a consumer flume did not create", async () => {
		const cutoffServerMs = await orders.store();
		await orders.addConsumer("inspector");

		await retention.sweep(topicSweep(topic, cutoffServerMs));

		expect(await retention.gaps(topic)).toEqual([]);
	});

	it("counts nothing for a subscription that acknowledged what was removed", async () => {
		const cutoffServerMs = await orders.store();
		await charge.consume({ read: 5, acknowledged: [1, 2, 3, 4, 5] });

		await retention.sweep(topicSweep(topic, cutoffServerMs));

		expect(await maybeTotalsOf(retention, charge.address)).toBeUndefined();
	});

	it("counts each subscription by its own position", async () => {
		const cutoffServerMs = await orders.store();
		await charge.consume({ read: 2, acknowledged: [1, 2] });
		await audit.consume({ read: 0, acknowledged: [] });

		await retention.sweep(topicSweep(topic, cutoffServerMs));

		expect({
			charge: await maybeTotalsOf(retention, charge.address),
			audit: await maybeTotalsOf(retention, audit.address),
		}).toEqual({
			charge: { ...NOTHING, neverDelivered: atMost(1) },
			audit: { ...NOTHING, neverDelivered: atMost(3) },
		});
	});

	it("adds what each broadcast instance had yet to receive to its subscription's totals, with no entry of the instance's own", async () => {
		const cutoffServerMs = await orders.store();
		await charge.addInstances("00000000000000aa", "00000000000000bb");

		await retention.sweep(topicSweep(topic, cutoffServerMs));

		const recorded = await gaps.read<{ readonly totals: object }>();
		expect({
			recorded: Object.keys(recorded.totals),
			charge: await maybeTotalsOf(retention, charge.address),
		}).toEqual({
			recorded: [charge.consumer],
			charge: { ...NOTHING, neverDelivered: atMost(6) },
		});
	});

	it("adds each sweep's counts to the totals", async () => {
		const cutoffServerMs = await orders.store();
		await charge.consume({ read: 4, acknowledged: [1] });
		await audit.consume({ read: 0, acknowledged: [] });
		await retention.sweep(topicSweep(topic, cutoffServerMs));

		await gaps.untilOlderThan(RECENT_FINISH_MS);
		await retention.sweep(
			topicSweep(topic, await orders.storedAt(STORED), {
				periodMs: SHORT_PERIOD_MS,
			}),
		);

		expect({
			charge: await maybeTotalsOf(retention, charge.address),
			audit: await maybeTotalsOf(retention, audit.address),
		}).toEqual({
			charge: { ...NOTHING, removedWhilePending: atMost(3) },
			audit: { ...NOTHING, neverDelivered: atMost(4) },
		});
	});

	it("reports each count it adds to a subscription's totals once their write lands", async () => {
		const cutoffServerMs = await orders.store();
		await charge.consume({ read: 1, acknowledged: [] });
		const counted: SweptGap[] = [];

		await retention.sweep(
			topicSweep(topic, cutoffServerMs, {
				counted: (gap) => counted.push(gap),
			}),
		);

		expect(counted).toEqual([
			{ subscription: charge.address, cause: "never-delivered", ...atMost(2) },
			{
				subscription: charge.address,
				cause: "removed-while-pending",
				...atMost(1),
			},
		]);
	});

	it("sweeps a topic with no stream without failing", async () => {
		await retention.sweep(topicSweep(topic, systemClock.now().getTime()));

		expect(await retention.gaps(topic)).toEqual([]);
	});

	describe("when its signal aborts between two steps of a purge", () => {
		it("sends no further step, and a later sweep finishes the purge and counts it", async () => {
			const cutoffServerMs = await orders.storeBacklog(25_000);
			await charge.consume({ read: 0, acknowledged: [] });
			const period = new AbortController();
			const purges: (PurgeOpts | undefined)[] = [];
			const cutShort = retentionSweepOver(
				inspector.replacing({
					manager: withStreamCalls(inspector.manager, {
						purge: (stream, options) => {
							purges.push(options);
							period.abort();

							return inspector.manager.streams.purge(stream, options);
						},
					}),
				}),
				systemClock,
			);
			await cutShort.sweep(
				topicSweep(topic, cutoffServerMs, { signal: period.signal }),
			);
			const countedByThen = await maybeTotalsOf(retention, charge.address);
			await gaps.untilOlderThan(LIVE_INTENT_MS);

			await retention.sweep(
				topicSweep(topic, cutoffServerMs, { periodMs: SHORT_PERIOD_MS }),
			);

			expect({
				purges,
				countedByThen,
				counted: await maybeTotalsOf(retention, charge.address),
				remaining: await orders.remaining(),
			}).toEqual({
				purges: [{ seq: 10_001 }],
				countedByThen: undefined,
				counted: { ...NOTHING, neverDelivered: atMost(25_000) },
				remaining: [],
			});
		});
	});

	describe("when the server lists only part of the topic's consumers", () => {
		it("fails, removing and counting nothing", async () => {
			const cutoffServerMs = await orders.store();
			await charge.consume({ read: 0, acknowledged: [] });
			const partial = retentionSweepOver(
				inspector.replacing({
					connection: new SpyRequests(
						async () =>
							new StubJsonReply({ total: 1, missing: ["billing__charge"] }),
					),
				}),
				systemClock,
			);

			const failure = await rejectionOf(
				partial.sweep(topicSweep(topic, cutoffServerMs)),
			);

			expect({
				failure,
				remaining: await orders.remaining(),
				gaps: await retention.gaps(topic),
			}).toEqual({
				failure: expect.objectContaining({
					constructor: SweepRefusedError,
					reason: "unavailable",
					cause: expect.any(ConsumerListIncompleteError),
				}),
				remaining: [1, 2, 3, 4, 5],
				gaps: [],
			});
		});
	});

	describe("when a server limit set outside flume removed messages the subscription had yet to receive", () => {
		it("counts a gap of unknown size for the subscription along with what the sweep removed", async () => {
			const cutoffServerMs = await orders.store();
			await charge.consume({ read: 1, acknowledged: [1] });
			await orders.limitTo(3);

			await retention.sweep(topicSweep(topic, cutoffServerMs));

			expect(await maybeTotalsOf(retention, charge.address)).toEqual({
				...NOTHING,
				neverDelivered: atMost(1),
				unknown: 1,
			});
		});

		it("reports the gap of unknown size it counts", async () => {
			const cutoffServerMs = await orders.store();
			await charge.consume({ read: 1, acknowledged: [1] });
			await orders.limitTo(3);
			const counted: SweptGap[] = [];

			await retention.sweep(
				topicSweep(topic, cutoffServerMs, {
					counted: (gap) => counted.push(gap),
				}),
			);

			expect(counted).toContainEqual({
				subscription: charge.address,
				cause: "unknown",
				count: 1,
				bound: "unknown",
			});
		});

		it("counts a gap of unknown size for a subscription a MaxAge left behind, though nothing lies before the cutoff", async () => {
			await orders.store();
			await charge.consume({ read: 0, acknowledged: [] });
			await orders.ageOut();
			const cutoffServerMs = await orders.storeNext();

			await retention.sweep(topicSweep(topic, cutoffServerMs));

			expect(await maybeTotalsOf(retention, charge.address)).toEqual({
				...NOTHING,
				unknown: 1,
			});
		});

		it("purges nothing for a consumer flume did not create", async () => {
			await orders.store();
			await orders.addConsumer("inspector");
			await orders.ageOut();
			const cutoffServerMs = await orders.storeNext();
			const purges: (PurgeOpts | undefined)[] = [];

			await recordingPurges(inspector, purges).sweep(
				topicSweep(topic, cutoffServerMs),
			);

			expect(purges).toEqual([]);
		});

		it("counts the gap of unknown size once over the sweeps after it", async () => {
			await orders.store();
			await charge.consume({ read: 0, acknowledged: [] });
			await orders.ageOut();
			const cutoffServerMs = await orders.storeNext();

			await retention.sweep(topicSweep(topic, cutoffServerMs, { periodMs: 0 }));
			await retention.sweep(topicSweep(topic, cutoffServerMs, { periodMs: 0 }));

			expect(await maybeTotalsOf(retention, charge.address)).toEqual({
				...NOTHING,
				unknown: 1,
			});
		});

		it("counts no gap of unknown size for a subscription that had received every removed message", async () => {
			const cutoffServerMs = await orders.store();
			await charge.consume({ read: 2, acknowledged: [1, 2] });
			await orders.limitTo(3);

			await retention.sweep(topicSweep(topic, cutoffServerMs));

			expect(await maybeTotalsOf(retention, charge.address)).toEqual({
				...NOTHING,
				neverDelivered: atMost(1),
			});
		});
	});

	describe("when a sweep of the topic found nothing to remove less than 80% of a period ago", () => {
		it("lists none of the topic's consumers, which that sweep did for every instance", async () => {
			await orders.store();
			await retention.sweep(topicSweep(topic, 0));
			const requests: string[] = [];
			const recording = retentionSweepOver(
				inspector.replacing({
					connection: subjectsRecorded(inspector.connection, requests),
				}),
				systemClock,
			);

			await recording.sweep(topicSweep(topic, 0));

			expect(requests).toEqual([]);
		});
	});

	describe("when a sweep of the topic finished less than 80% of a period ago", () => {
		it("removes nothing", async () => {
			const cutoffServerMs = await orders.store();
			await retention.sweep(topicSweep(topic, await orders.storedAt(2)));

			await retention.sweep(
				topicSweep(topic, cutoffServerMs, { periodMs: PERIOD_MS }),
			);

			expect(await orders.remaining()).toEqual([2, 3, 4, 5]);
		});
	});

	describe("when 80% of a period has passed since a sweep of the topic finished", () => {
		it("removes what the topic stored before the cutoff", async () => {
			const cutoffServerMs = await orders.store();
			await retention.sweep(topicSweep(topic, await orders.storedAt(2)));

			await gaps.untilOlderThan(RECENT_FINISH_MS);
			await retention.sweep(
				topicSweep(topic, cutoffServerMs, { periodMs: SHORT_PERIOD_MS }),
			);

			expect(await orders.remaining()).toEqual([4, 5]);
		});
	});

	describe("when its purge fails for another reason", () => {
		it("rejects with the failure as it is", async () => {
			const cutoffServerMs = await orders.store();
			const stop = new Error("the sweep stopped");
			const stopped = dyingAtItsPurge(inspector, stop);

			const failure = await rejectionOf(
				stopped.sweep(topicSweep(topic, cutoffServerMs)),
			);

			expect(failure).toBe(stop);
		});
	});

	describe("when its period has passed before it starts", () => {
		it("removes nothing", async () => {
			const cutoffServerMs = await orders.store();
			const ended = new AbortController();
			ended.abort();

			await retention.sweep(
				topicSweep(topic, cutoffServerMs, { signal: ended.signal }),
			);

			expect(await orders.remaining()).toEqual([1, 2, 3, 4, 5]);
		});
	});

	describe("when its streams allow direct reads", () => {
		it("finds each cutoff through the stream get the stream leader answers, so a lagging replica never answers it", async () => {
			const keptFromMs = await orders.store();
			const sequences = await charge.park();
			const cutoffServerMs = await charge.parkedAt(sequences[3]);
			await orders.allowDirectReads();
			await charge.allowDirectReads();
			await using requests = await ApiRequests.on("$JS.API.>");

			await retention.sweep(
				topicSweep(topic, keptFromMs, {
					parkings: [{ subscription: charge.address, cutoffServerMs }],
				}),
			);

			const heard = await requests.heard();
			const subjects = heard.map(({ subject }) => subject);

			expect({
				direct: subjects.filter((subject) =>
					subject.startsWith("$JS.API.DIRECT.GET."),
				),
				topicLeader: subjects.includes(
					`$JS.API.STREAM.MSG.GET.${topicStreamName(topic)}`,
				),
				parkingLeader: subjects.includes(
					`$JS.API.STREAM.MSG.GET.${parkingStreamName(topic)}`,
				),
			}).toEqual({ direct: [], topicLeader: true, parkingLeader: true });
		});
	});

	describe("when the write of its counts fails", () => {
		it("reports nothing", async () => {
			const cutoffServerMs = await orders.store();
			await charge.consume({ read: 0, acknowledged: [] });
			const counted: SweptGap[] = [];
			const disconnected = new Error("the connection is lost");

			const failure = await rejectionOf(
				disconnectedAfter(1, { inspector, failure: disconnected }).sweep(
					topicSweep(topic, cutoffServerMs, {
						counted: (gap) => counted.push(gap),
					}),
				),
			);

			expect({ failure, remaining: await orders.remaining(), counted }).toEqual(
				{
					failure: disconnected,
					remaining: [4, 5],
					counted: [],
				},
			);
		});
	});

	describe("when a subscription acknowledged out of order", () => {
		it("counts only what it held", async () => {
			const cutoffServerMs = await orders.store();
			await charge.consume({ read: 3, acknowledged: [2] });

			await retention.sweep(topicSweep(topic, cutoffServerMs));

			expect(await maybeTotalsOf(retention, charge.address)).toEqual({
				...NOTHING,
				removedWhilePending: atMost(2),
			});
		});
	});
});
