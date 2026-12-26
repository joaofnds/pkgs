import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "bun:test";

import {
	SystemClock,
	SystemRandom,
	Topic,
	TopologyLostError,
	TopologyReadRefusedError,
	TopologyWriteRefusedError,
} from "@joaofnds/flume";
import {
	cutOff,
	FaultProxy,
	frameMover,
	rejectionOf,
} from "@joaofnds/flume-test-support";
import {
	Broker,
	RedrivenEntries,
	UnlistedPositionError,
} from "@joaofnds/flume/adapter";
import { Declarer } from "@joaofnds/flume/adapter/testing";
import { FakeClock } from "@joaofnds/flume/testing";

import { NatsBroker } from "../src/nats-broker";
import { TOPOLOGY_STREAM } from "../src/nats-names";
import {
	IN_PROCESS_RETRY_DELAY_MS,
	PUBLISH_REQUEST_TIMEOUT_MS,
} from "../src/repeated-while-in-process";
import { brokerUrl } from "./broker-url";
import { asUser } from "./support/as-user";
import { declaration } from "./support/declaration";
import { deniedByServer } from "./support/denied-by-server";
import { inProcessAnswers } from "./support/in-process-answers";
import { JetStreamInspector } from "./support/jetstream-inspector";
import { labelPrintOf } from "./support/label-print-of";
import { labelPrintStreams } from "./support/label-print-streams";
import { movedUntilEmpty } from "./support/moved-until-empty";
import { movingOnly } from "./support/moving-only";
import { OpenedBrokers } from "./support/opened-brokers";
import { RecordStream } from "./support/record-stream";
import { storedAtServerMs } from "./support/stored-at-server-ms";
import { SubscriptionStreams } from "./support/subscription-streams";
import { uniqueTestTopic } from "./support/unique-test-topic";
import { uniqueTopic } from "./support/unique-topic";
import { untilWaitingPast } from "./support/until-waiting-past";

const random = new SystemRandom();
const unbounded = new AbortController().signal;
const systemClock = new SystemClock();

describe(NatsBroker, () => {
	const brokers = new OpenedBrokers({ clock: systemClock, random });
	let inspector: JetStreamInspector;

	beforeAll(async () => {
		inspector = await JetStreamInspector.connect();
	});

	afterAll(() => inspector.close());

	afterEach(() => brokers.close());

	describe("parking listing", () => {
		it("lists a page of the subscription's entries oldest first after a listed position, each at its sequence, skipping a sibling's", async () => {
			const { topic, token } = uniqueTestTopic();
			const broker = await brokers.connect();
			await new Declarer(broker.topology).declare(declaration(topic));
			const own = labelPrintStreams(inspector, token);
			const sibling = new SubscriptionStreams(inspector, {
				topic: token,
				subscription: "shipping.label_void",
			});
			const first = await own.park("first");
			await sibling.park("sibling");
			const second = await own.park("second");
			await sibling.park("sibling");
			const third = await own.park("third");
			await own.park("fourth");

			const page = await broker.parking.list(
				labelPrintOf(topic),
				{ limit: 2, after: first },
				unbounded,
			);

			expect(page).toEqual([
				{
					kind: "frame",
					position: second,
					frame: new TextEncoder().encode("second"),
				},
				{
					kind: "frame",
					position: third,
					frame: new TextEncoder().encode("third"),
				},
			]);
		});

		it("lists nothing for a topic with no parking stream", async () => {
			const broker = await brokers.connect();

			const page = await broker.parking.list(
				labelPrintOf(uniqueTopic()),
				{ limit: 10 },
				unbounded,
			);

			expect(page).toEqual([]);
		});

		it("lists the entries of a parking stream another writer created without direct reads", async () => {
			const { topic, token } = uniqueTestTopic();
			await inspector.manager.streams.add({
				name: `flume__${token}__park`,
				subjects: [`flume.p.${token}.>`],
				allow_direct: false,
			});
			const broker = await brokers.connect();
			const labelPrint = labelPrintStreams(inspector, token);
			const position = await labelPrint.park("parked");

			const page = await broker.parking.list(
				labelPrintOf(topic),
				{ limit: 10 },
				unbounded,
			);

			expect(page).toEqual([
				{
					kind: "frame",
					position,
					frame: new TextEncoder().encode("parked"),
				},
			]);
		});

		describe("when its user may not read the parking stream", () => {
			it("refuses as permission, keeping the server's error", async () => {
				const topic = uniqueTopic();
				const unrestricted = await brokers.connect();
				await new Declarer(unrestricted.topology).declare(declaration(topic));
				const broker = await brokers.connect({
					authenticator: asUser("noparking"),
				});

				const refusal = await rejectionOf(
					broker.parking.list(labelPrintOf(topic), { limit: 10 }, unbounded),
				);

				expect(refusal).toEqual(
					expect.objectContaining({
						constructor: TopologyReadRefusedError,
						reason: "permission",
						cause: deniedByServer(),
					}),
				);
			});
		});

		describe("when its signal has aborted", () => {
			it("rejects with its reason", async () => {
				const topic = uniqueTopic();
				const broker = await brokers.connect();
				await new Declarer(broker.topology).declare(declaration(topic));
				const reason = new Error("the operator cancelled the listing");

				const refusal = await rejectionOf(
					broker.parking.list(
						labelPrintOf(topic),
						{ limit: 10 },
						AbortSignal.abort(reason),
					),
				);

				expect(refusal).toBe(reason);
			});
		});

		describe("when it starts after no sequence", () => {
			it.each([
				["not a sequence", "next"],
				["zero", "0"],
				["a sequence with a leading zero", "01"],
				[
					"a sequence whose successor the client cannot read",
					"9007199254740991",
				],
			])("refuses an after that is %s", async (_, after) => {
				const broker = await brokers.connect();

				const refusal = await rejectionOf(
					broker.parking.list(
						labelPrintOf(uniqueTopic()),
						{ limit: 10, after },
						unbounded,
					),
				);

				expect(refusal).toEqual(new UnlistedPositionError(after));
			});
		});

		describe("when the server is unreachable", () => {
			it("refuses as disconnected", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const broker = await brokers.connect({ servers: [proxy.url] });
				await cutOff(proxy, () => broker.connected, systemClock);

				const refusal = await rejectionOf(
					broker.parking.list(
						labelPrintOf(uniqueTopic()),
						{ limit: 10 },
						unbounded,
					),
				);

				expect(refusal).toEqual(
					expect.objectContaining({
						constructor: TopologyReadRefusedError,
						reason: "disconnected",
					}),
				);
			});
		});
	});

	describe("parking redrive", () => {
		let topic: Topic;
		let token: string;
		let broker: Broker;
		let labelPrint: SubscriptionStreams;

		beforeEach(async () => {
			({ topic, token } = uniqueTestTopic());
			broker = await brokers.connect();
			await new Declarer(broker.topology).declare(declaration(topic));
			labelPrint = labelPrintStreams(inspector, token);
		});

		it("moves the page's chosen entries oldest first onto the subscription's redrive subject and deletes them from its parking", async () => {
			await labelPrint.parkEach("first", "second", "third");

			const outcome = await broker.parking.redrive(
				labelPrintOf(topic),
				{ limit: 2 },
				frameMover,
				unbounded,
			);

			expect({
				outcome,
				redriven: await labelPrint.redriven(),
				parked: await labelPrint.parked(),
			}).toEqual({
				outcome: { moved: 2, skipped: [] },
				redriven: ["first", "second"],
				parked: ["third"],
			});
		});

		it("leaves a sibling subscription's parked entries in place", async () => {
			await labelPrint.park("first");
			const labelVoid = new SubscriptionStreams(inspector, {
				topic: token,
				subscription: "shipping.label_void",
			});
			await labelVoid.park("sibling");

			await broker.parking.redrive(
				labelPrintOf(topic),
				{ limit: 10 },
				frameMover,
				unbounded,
			);

			expect(await labelVoid.parked()).toEqual(["sibling"]);
		});

		it("leaves an entry its rules skip parked and returns it", async () => {
			await labelPrint.parkEach("poison", "healthy");

			const outcome = await broker.parking.redrive(
				labelPrintOf(topic),
				{ limit: 10 },
				movingOnly("healthy"),
				unbounded,
			);

			expect({ outcome, parked: await labelPrint.parked() }).toEqual({
				outcome: {
					moved: 1,
					skipped: [
						expect.objectContaining({
							kind: "frame",
							frame: new TextEncoder().encode("poison"),
						}),
					],
				},
				parked: ["poison"],
			});
		});

		it("starts after the listed position it is given", async () => {
			await labelPrint.parkEach("first", "second", "third");
			const [first] = await broker.parking.list(
				labelPrintOf(topic),
				{ limit: 1 },
				unbounded,
			);

			await broker.parking.redrive(
				labelPrintOf(topic),
				{ limit: 1, after: first.position },
				frameMover,
				unbounded,
			);

			expect({
				redriven: await labelPrint.redriven(),
				parked: await labelPrint.parked(),
			}).toEqual({ redriven: ["second"], parked: ["first", "third"] });
		});

		it("checks its rules against the subscription's record entries as the server holds them", async () => {
			await labelPrint.park("first");
			const checked: RedrivenEntries[] = [];

			await broker.parking.redrive(
				labelPrintOf(topic),
				{ limit: 10 },
				{
					...frameMover,
					admit: (entries) => {
						checked.push(entries);
					},
				},
				unbounded,
			);

			const record = new RecordStream(inspector.manager);
			const topicEntry = await record.last(`flume_topology.topic.${token}`);
			const subscriptionEntry = await record.last(
				`flume_topology.sub.${token}.shipping.label_print`,
			);

			expect(checked).toEqual([
				{
					topic: { kind: "present", bytes: topicEntry.data },
					subscription: { kind: "present", bytes: subscriptionEntry.data },
				},
			]);
		});

		it("moves each entry once while other brokers redrive the same parking", async () => {
			const frames = Array.from({ length: 30 }, (_, i) => `frame ${i}`);
			await labelPrint.parkEach(...frames);
			const others = await Promise.all([
				brokers.connect(),
				brokers.connect(),
				brokers.connect(),
			]);

			const moved = await Promise.all(
				others.map((other) => movedUntilEmpty(other, labelPrintOf(topic))),
			);

			const redriven = await labelPrint.redriven();
			expect({
				moved: moved.reduce((sum, count) => sum + count, 0),
				redriven: redriven.toSorted(),
				parked: await labelPrint.parked(),
			}).toEqual({
				moved: frames.length,
				redriven: frames.toSorted(),
				parked: [],
			});
		});

		it("deletes an entry an interrupted redrive already sent without sending it again", async () => {
			await labelPrint.park("first");
			const park = `flume__${token}__park`;
			const [entry] = await broker.parking.list(
				labelPrintOf(topic),
				{ limit: 1 },
				unbounded,
			);
			const parkedAt = await storedAtServerMs(
				inspector.manager,
				park,
				Number(entry.position),
			);
			await labelPrint.redrive(
				"first",
				`redrive:${park}@${parkedAt}:${entry.position}`,
			);

			const outcome = await broker.parking.redrive(
				labelPrintOf(topic),
				{ limit: 10 },
				frameMover,
				unbounded,
			);

			expect({
				outcome,
				redriven: await labelPrint.redriven(),
				parked: await labelPrint.parked(),
			}).toEqual({
				outcome: { moved: 0, skipped: [] },
				redriven: ["first"],
				parked: [],
			});
		});

		it("moves an entry another redrive is still sending once the server has decided on it", async () => {
			const clock = new FakeClock();
			const redriver = await brokers.connect({ clock });
			await labelPrint.park("first");
			const config = await inspector.streamConfig(`flume__${token}__redrive`);
			await inspector.manager.streams.delete(config.name);
			const answers = await inProcessAnswers(
				`flume.r.${token}.shipping.label_print`,
			);
			const idle = clock.pendingTimers;

			const moving = redriver.parking.redrive(
				labelPrintOf(topic),
				{ limit: 10 },
				frameMover,
				unbounded,
			);
			await untilWaitingPast(idle, clock);
			await answers[Symbol.asyncDispose]();
			await inspector.manager.streams.add(config);
			clock.advance(2 * IN_PROCESS_RETRY_DELAY_MS);

			expect({
				outcome: await moving,
				redriven: await labelPrint.redriven(),
				parked: await labelPrint.parked(),
			}).toEqual({
				outcome: { moved: 1, skipped: [] },
				redriven: ["first"],
				parked: [],
			});
		});

		describe("when its rules refuse the entries", () => {
			it("moves nothing, rejecting with their refusal", async () => {
				await labelPrint.park("first");
				const refused = new Error("retired");

				const refusal = await rejectionOf(
					broker.parking.redrive(
						labelPrintOf(topic),
						{ limit: 10 },
						{
							...frameMover,
							admit: () => {
								throw refused;
							},
						},
						unbounded,
					),
				);

				expect({
					refusal,
					redriven: await labelPrint.redriven(),
					parked: await labelPrint.parked(),
				}).toEqual({ refusal: refused, redriven: [], parked: ["first"] });
			});
		});

		describe("when the redrive stream was deleted outside flume", () => {
			it("rejects as lost, leaving the page parked", async () => {
				await labelPrint.park("first");
				await inspector.manager.streams.delete(`flume__${token}__redrive`);

				const refusal = await rejectionOf(
					broker.parking.redrive(
						labelPrintOf(topic),
						{ limit: 10 },
						frameMover,
						unbounded,
					),
				);

				expect({ refusal, parked: await labelPrint.parked() }).toEqual({
					refusal: expect.objectContaining({
						constructor: TopologyLostError,
						lost: ["messages"],
					}),
					parked: ["first"],
				});
			});
		});

		describe("when its user may not read the parking stream", () => {
			it("refuses as permission once its rules admit it, keeping the server's error", async () => {
				const topic = new Topic("denied.parked");
				await new Declarer(broker.topology).declare(declaration(topic));
				const unpermitted = await brokers.connect({
					authenticator: asUser("noparked"),
				});
				let admitted = false;

				const refusal = await rejectionOf(
					unpermitted.parking.redrive(
						labelPrintOf(topic),
						{ limit: 10 },
						{
							...frameMover,
							admit: () => {
								admitted = true;
							},
						},
						unbounded,
					),
				);

				expect({ admitted, refusal }).toEqual({
					admitted: true,
					refusal: expect.objectContaining({
						constructor: TopologyReadRefusedError,
						reason: "permission",
						cause: deniedByServer(),
					}),
				});
			});
		});

		describe("when another redrive is still sending an entry after 10 s", () => {
			it("refuses the entry, leaving it parked", async () => {
				const clock = new FakeClock();
				const redriver = await brokers.connect({ clock });
				await labelPrint.park("first");
				await inspector.manager.streams.delete(`flume__${token}__redrive`);
				await using answers = await inProcessAnswers(
					`flume.r.${token}.shipping.label_print`,
				);
				const idle = clock.pendingTimers;
				const refusal = rejectionOf(
					redriver.parking.redrive(
						labelPrintOf(topic),
						{ limit: 10 },
						frameMover,
						unbounded,
					),
				);
				await untilWaitingPast(idle, clock);
				clock.advance(8_000);
				await untilWaitingPast(idle, clock);
				const asked = answers.requests;

				clock.advance(2_000);

				expect({
					asked,
					refusal: await refusal,
					parked: await labelPrint.parked(),
				}).toEqual({
					asked: 2,
					refusal: expect.objectContaining({
						constructor: TopologyWriteRefusedError,
						reason: "unavailable",
					}),
					parked: ["first"],
				});
			});
		});

		describe("when the server never answers an entry's repeated send", () => {
			it("refuses the entry, leaving it parked", async () => {
				const clock = new FakeClock();
				const redriver = await brokers.connect({ clock });
				await labelPrint.park("first");
				await inspector.manager.streams.delete(`flume__${token}__redrive`);
				await using answers = await inProcessAnswers(
					`flume.r.${token}.shipping.label_print`,
				);
				const idle = clock.pendingTimers;
				const refusal = rejectionOf(
					redriver.parking.redrive(
						labelPrintOf(topic),
						{ limit: 10 },
						frameMover,
						unbounded,
					),
				);
				await untilWaitingPast(idle, clock);

				answers.silence();
				clock.advance(
					PUBLISH_REQUEST_TIMEOUT_MS - 2 * IN_PROCESS_RETRY_DELAY_MS,
				);

				expect({
					refusal: await refusal,
					requests: answers.requests,
					parked: await labelPrint.parked(),
				}).toEqual({
					requests: 2,
					refusal: expect.objectContaining({
						constructor: TopologyWriteRefusedError,
						reason: "unavailable",
					}),
					parked: ["first"],
				});
			});
		});

		describe("when no server answers for the redrive stream", () => {
			it("refuses the entry, leaving it parked", async () => {
				await labelPrint.park("first");
				await inspector.manager.streams.delete(`flume__${token}__redrive`);
				await inspector.manager.streams.add({
					name: `flume__${token}__redrive`,
					subjects: [`unanswered.${token}`],
				});

				const refusal = await rejectionOf(
					broker.parking.redrive(
						labelPrintOf(topic),
						{ limit: 10 },
						frameMover,
						unbounded,
					),
				);

				expect({ refusal, parked: await labelPrint.parked() }).toEqual({
					refusal: expect.objectContaining({
						constructor: TopologyWriteRefusedError,
						reason: "unavailable",
					}),
					parked: ["first"],
				});
			});
		});

		describe("when its signal aborts between two entries", () => {
			it("rejects with its reason, moving no further entry", async () => {
				await labelPrint.parkEach("first", "second");
				const caller = new AbortController();
				const reason = new Error("the operator cancelled the redrive");

				const refusal = await rejectionOf(
					broker.parking.redrive(
						labelPrintOf(topic),
						{ limit: 10 },
						{
							...frameMover,
							choose: (entry) => {
								caller.abort(reason);
								return frameMover.choose(entry);
							},
						},
						caller.signal,
					),
				);

				expect({
					refusal,
					redriven: await labelPrint.redriven(),
					parked: await labelPrint.parked(),
				}).toEqual({
					refusal: reason,
					redriven: ["first"],
					parked: ["second"],
				});
			});
		});

		describe("when its signal aborts while the server owes it a record entry", () => {
			it("rejects with its reason", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const cutOffBroker = await brokers.connect({ servers: [proxy.url] });
				const caller = new AbortController();
				const reason = new Error("the operator cancelled the redrive");
				const reading = proxy.stallOn(TOPOLOGY_STREAM);
				const refusal = rejectionOf(
					cutOffBroker.parking.redrive(
						labelPrintOf(topic),
						{ limit: 10 },
						frameMover,
						caller.signal,
					),
				);
				await reading;

				caller.abort(reason);

				expect(await refusal).toBe(reason);
			});
		});

		describe("when it starts after no sequence", () => {
			it("refuses the after it is given", async () => {
				const refusal = await rejectionOf(
					broker.parking.redrive(
						labelPrintOf(topic),
						{ limit: 10, after: "next" },
						frameMover,
						unbounded,
					),
				);

				expect(refusal).toEqual(new UnlistedPositionError("next"));
			});
		});

		describe("when the server is unreachable", () => {
			it("refuses as disconnected", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const broker = await brokers.connect({ servers: [proxy.url] });
				await cutOff(proxy, () => broker.connected, systemClock);

				const refusal = await rejectionOf(
					broker.parking.redrive(
						labelPrintOf(uniqueTopic()),
						{ limit: 10 },
						frameMover,
						unbounded,
					),
				);

				expect(refusal).toEqual(
					expect.objectContaining({
						constructor: TopologyReadRefusedError,
						reason: "disconnected",
					}),
				);
			});
		});
	});
});
