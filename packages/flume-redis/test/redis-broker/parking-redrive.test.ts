import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";

import {
	InvalidDeadLetterError,
	ParkingLostError,
	SystemClock,
	SystemRandom,
	TopologyLostError,
	TopologyReadRefusedError,
	TopologyWriteRefusedError,
} from "@joaofnds/flume";
import {
	cutOff,
	FaultProxy,
	frameMover,
	pollUntil,
	rejectionOf,
} from "@joaofnds/flume-test-support";
import {
	ParkedExpiry,
	RedrivenEntries,
	UnlistedPositionError,
} from "@joaofnds/flume/adapter";
import { createFlumeInstance } from "@joaofnds/flume/adapter/testing";
import { FakeRandom } from "@joaofnds/flume/testing";

import { RedisBroker } from "../../src/redis-broker";
import { connectionName } from "../../src/redis-connection-names";
import {
	ENVELOPE_FIELD,
	parkingStreamKey,
	redriveStreamKey,
	topicEntryKey,
	unparkMarkKey,
} from "../../src/redis-keys";
import { TransactionContendedError } from "../../src/transaction-contended-error";
import { UnexpectedRedisTypeError } from "../../src/unexpected-redis-type-error";
import { brokerUrl } from "../broker-url";
import { chargeOf } from "../support/charge-of";
import { errorReply } from "../support/error-reply";
import { HeldCommands } from "../support/held-commands";
import { InspectedServer } from "../support/inspected-server";
import { OpenedBrokers } from "../support/opened-brokers";
import { redriveUntilEmpty } from "../support/redrive-until-empty";
import { redriving } from "../support/redriving";
import { uniqueTopic } from "../support/unique-topic";

const systemClock = new SystemClock();
const random = new SystemRandom();

describe(RedisBroker, () => {
	let server: InspectedServer;
	const brokers = new OpenedBrokers({ clock: systemClock, random });

	beforeAll(async () => {
		server = await InspectedServer.connect();
	});

	afterEach(() => brokers.close());

	afterAll(() => server.disconnect());

	describe("parking redrive", () => {
		it("moves the page's chosen entries oldest first into the subscription's redrive stream and deletes them from its parking", async () => {
			const charge = await server.parking.redrivable("1-0", "2-0", "3-0");
			const broker = await brokers.connect();

			const outcome = await redriving(broker, charge, { limit: 2 });

			expect({
				outcome,
				redriven: await server.parking.redriven(charge),
				parked: await server.parking.parkedIds(charge),
			}).toEqual({
				outcome: { moved: 2, skipped: [] },
				redriven: [{ envelope: "frame 1-0" }, { envelope: "frame 2-0" }],
				parked: ["3-0"],
			});
		});

		it("leaves an entry its rules skip parked and returns it", async () => {
			const charge = await server.parking.redrivable();
			await server.client.xAdd(parkingStreamKey(charge), "1-0", {
				note: "foreign",
			});
			await server.parking.park(charge, "2-0");
			const broker = await brokers.connect();

			const outcome = await redriving(broker, charge, { limit: 10 });

			expect({
				outcome,
				parked: await server.parking.parkedIds(charge),
			}).toEqual({
				outcome: {
					moved: 1,
					skipped: [
						{
							kind: "unreadable",
							position: "1-0",
							error: new InvalidDeadLetterError("fields"),
						},
					],
				},
				parked: ["1-0"],
			});
		});

		it("starts after the listed position it is given", async () => {
			const charge = await server.parking.redrivable("1-0", "2-0", "3-0");
			const broker = await brokers.connect();

			await redriving(broker, charge, { limit: 1, after: "1-0" });

			expect({
				redriven: await server.parking.redriven(charge),
				parked: await server.parking.parkedIds(charge),
			}).toEqual({
				redriven: [{ envelope: "frame 2-0" }],
				parked: ["1-0", "3-0"],
			});
		});

		it("checks its rules against the subscription's record entries as the server holds them", async () => {
			const charge = await server.parking.redrivable("1-0");
			await server.client.set(topicEntryKey(charge.topic), "topic entry");
			const broker = await brokers.connect();
			const checked: RedrivenEntries[] = [];

			await redriving(
				broker,
				charge,
				{ limit: 10 },
				{
					...frameMover,
					admit: (entries) => {
						checked.push(entries);
					},
				},
			);

			expect(checked).toEqual([
				{
					topic: { kind: "present", bytes: Buffer.from("topic entry") },
					subscription: { kind: "absent" },
				},
			]);
		});

		it("moves each entry once while brokers on other connections redrive the same parking", async () => {
			const ids = Array.from({ length: 30 }, (_, i) => `${i + 1}-0`);
			const charge = await server.parking.redrivable(...ids);
			const redrivers = await Promise.all(
				[1, 2, 3].map(() => brokers.connect()),
			);

			await Promise.all(
				redrivers.map((broker) => redriveUntilEmpty(broker, charge)),
			);

			expect(await server.parking.redriven(charge)).toEqual(
				expect.arrayContaining(ids.map((id) => ({ envelope: `frame ${id}` }))),
			);
			expect(await server.client.xLen(redriveStreamKey(charge))).toBe(
				ids.length,
			);
		});

		it("moves the page in one attempt while its subscription reads the redrive stream", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const charge = chargeOf(uniqueTopic());
			const redrive = redriveStreamKey(charge);
			await server.client.xAdd(redrive, "*", {
				[ENVELOPE_FIELD]: "redriven before",
			});
			await server.client.xGroupCreate(redrive, "billing:charge", "0");
			await server.parking.park(charge, "1-0");
			const broker = await brokers.connect({ url: proxy.url });
			const committing = proxy.stallOn("EXEC");
			const outcome = redriving(broker, charge, { limit: 1 });
			await committing;
			await server.client.xReadGroup(
				"billing:charge",
				"competing",
				{ key: redrive, id: ">" },
				{ COUNT: 1 },
			);

			proxy.resume();
			const retried = proxy.stallOn("EXEC").then(() => "retried");

			expect(await Promise.race([outcome, retried])).toEqual({
				moved: 1,
				skipped: [],
			});
		});

		it("moves the page in one attempt while its subscription parks deliveries", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const charge = await server.parking.redrivable("1-0");
			const broker = await brokers.connect({ url: proxy.url });
			const committing = proxy.stallOn("EXEC");
			const outcome = redriving(broker, charge, { limit: 1 });
			await committing;
			await server.parking.park(charge, "2-0");

			proxy.resume();
			const retried = proxy.stallOn("EXEC").then(() => "retried");

			expect(await Promise.race([outcome, retried])).toEqual({
				moved: 1,
				skipped: [],
			});
		});

		it("moves no message the retention sweep expired while its transaction waited", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const charge = await server.parking.redrivable("1-0");
			const broker = await brokers.connect({ url: proxy.url });
			const committing = proxy.stallOn("EXEC");
			const outcome = redriving(broker, charge, { limit: 1 });
			await committing;
			const expired: ParkedExpiry[] = [];
			const sweeping = await brokers.connect();
			await sweeping.retention.sweep({
				topic: charge.topic,
				strategy: "window",
				cutoffServerMs: 0,
				periodMs: 60_000,
				signal: new AbortController().signal,
				counted: () => {},
				parkings: [{ subscription: charge, cutoffServerMs: 2 }],
				expired: (expiry) => expired.push(expiry),
			});

			proxy.resume();

			expect({
				outcome: await outcome,
				redriven: await server.parking.redriven(charge),
				expired,
			}).toEqual({
				outcome: { moved: 0, skipped: [] },
				redriven: [],
				expired: [expect.objectContaining({ count: 1 })],
			});
		});

		describe("when the redrive stream is gone", () => {
			it("rejects as lost, leaving the page parked", async () => {
				const { broker, sub } = await brokers.declare();
				await server.client.del(redriveStreamKey(sub));
				await server.parking.park(sub, "1-0");

				const refusal = await rejectionOf(
					redriving(broker, sub, { limit: 10 }),
				);

				expect({
					refusal,
					parked: await server.parking.parkedIds(sub),
					redriven: await server.parking.redriven(sub),
				}).toEqual({
					refusal: expect.objectContaining({
						constructor: TopologyLostError,
						cause: expect.objectContaining({
							constructor: UnexpectedRedisTypeError,
							key: redriveStreamKey(sub),
							type: "none",
						}),
					}),
					parked: ["1-0"],
					redriven: [],
				});
			});
		});

		describe("when its rules refuse the entries", () => {
			it("moves nothing, rejecting with their refusal", async () => {
				const charge = await server.parking.redrivable("1-0", "2-0");
				const broker = await brokers.connect();
				const refused = new Error("retired");

				const refusal = await rejectionOf(
					redriving(
						broker,
						charge,
						{ limit: 10 },
						{
							...frameMover,
							admit: () => {
								throw refused;
							},
						},
					),
				);

				expect({
					refusal,
					redriven: await server.parking.redriven(charge),
					parked: await server.parking.parkedIds(charge),
				}).toEqual({ refusal: refused, redriven: [], parked: ["1-0", "2-0"] });
			});
		});

		describe("when the redrive key holds another type", () => {
			it("rejects as lost, leaving the page parked", async () => {
				const charge = chargeOf(uniqueTopic());
				await server.parking.park(charge, "1-0");
				await server.client.set(redriveStreamKey(charge), "not a stream");
				const broker = await brokers.connect();

				const refusal = await rejectionOf(
					redriving(broker, charge, { limit: 10 }),
				);

				expect({
					refusal,
					parked: await server.parking.parkedIds(charge),
				}).toEqual({
					refusal: expect.objectContaining({
						constructor: TopologyLostError,
						cause: new UnexpectedRedisTypeError({
							key: redriveStreamKey(charge),
							type: "string",
						}),
					}),
					parked: ["1-0"],
				});
			});
		});

		describe("when the parking key holds another type", () => {
			it("rejects as lost, keeping the server's error", async () => {
				const charge = chargeOf(uniqueTopic());
				await server.client.set(parkingStreamKey(charge), "not a stream");
				const broker = await brokers.connect();

				const refusal = await rejectionOf(
					redriving(broker, charge, { limit: 10 }),
				);

				expect(refusal).toEqual(
					expect.objectContaining({
						constructor: ParkingLostError,
						cause: errorReply("WRONGTYPE"),
					}),
				);
			});
		});

		describe("when its user may not read the parking stream", () => {
			it("refuses as permission, keeping the server's error", async () => {
				await using user = await server.userWithout("xrange");
				const broker = await brokers.connect({ url: user.url });

				const refusal = await rejectionOf(
					redriving(broker, chargeOf(uniqueTopic()), {
						limit: 10,
					}),
				);

				expect(refusal).toEqual(
					expect.objectContaining({
						constructor: TopologyReadRefusedError,
						reason: "permission",
						cause: errorReply("NOPERM"),
					}),
				);
			});
		});

		describe("when its connection breaks before the server answers the move", () => {
			it("refuses as unavailable", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const charge = await server.parking.redrivable("1-0");
				const broker = await brokers.connect({ url: proxy.url });
				const committing = proxy.stallOn("EXEC");
				const refusal = rejectionOf(redriving(broker, charge, { limit: 1 }));
				await committing;

				proxy.sever();

				expect(await refusal).toEqual(
					expect.objectContaining({
						constructor: TopologyWriteRefusedError,
						reason: "unavailable",
					}),
				);
			});
		});

		describe("when other redrives abort 11 attempts", () => {
			it("refuses as unavailable, leaving the page parked", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const charge = await server.parking.redrivable("1-0");
				const broker = await brokers.connect({
					instance: createFlumeInstance({
						clock: systemClock,
						random: new FakeRandom(0),
					}),
					url: proxy.url,
				});

				const { outcome, held: attempts } = await new HeldCommands(
					proxy,
					"EXEC",
				).whileEveryHeld(
					() => server.client.set(unparkMarkKey(charge), ""),
					() => redriving(broker, charge, { limit: 1 }),
				);

				expect({
					outcome,
					attempts,
					parked: await server.parking.parkedIds(charge),
				}).toEqual({
					outcome: {
						status: "rejected",
						reason: expect.objectContaining({
							constructor: TopologyReadRefusedError,
							reason: "unavailable",
							cause: expect.any(TransactionContendedError),
						}),
					},
					attempts: 11,
					parked: ["1-0"],
				});
			});
		});

		describe("when it starts after no stream id", () => {
			it("refuses the after it is given", async () => {
				const broker = await brokers.connect();

				const refusal = await rejectionOf(
					redriving(broker, chargeOf(uniqueTopic()), {
						limit: 10,
						after: "next",
					}),
				);

				expect(refusal).toEqual(new UnlistedPositionError("next"));
			});
		});

		describe("when the server is unreachable", () => {
			it("refuses as disconnected", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const broker = await brokers.connect({ url: proxy.url });
				await cutOff(proxy, () => broker.connected, systemClock);

				const refusal = await rejectionOf(
					redriving(broker, chargeOf(uniqueTopic()), {
						limit: 10,
					}),
				);

				expect(refusal).toEqual(
					expect.objectContaining({
						constructor: TopologyReadRefusedError,
						reason: "disconnected",
					}),
				);
			});
		});

		describe("when its signal aborts before the server answers", () => {
			it("rejects with the signal's reason", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const broker = await brokers.connect({ url: proxy.url });
				const deadline = new AbortController();
				const reason = new Error("the caller gave up");
				const reading = proxy.stallOn("XRANGE");
				const rejection = rejectionOf(
					broker.parking.redrive(
						chargeOf(uniqueTopic()),
						{ limit: 10 },
						frameMover,
						deadline.signal,
					),
				);
				await reading;

				deadline.abort(reason);

				expect(await rejection).toBe(reason);
			});
		});

		describe("when its transaction connection is down", () => {
			it("refuses as disconnected", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const instance = createFlumeInstance({ clock: systemClock, random });
				const broker = await brokers.connect({ instance, url: proxy.url });
				proxy.refuseNew();
				await server.connections.kill(
					await server.connections.idNamed(
						connectionName(instance, "transaction"),
					),
				);
				await pollUntil(
					"the broker reads disconnected",
					() => !broker.connected,
					5_000,
					systemClock,
				);

				const refusal = await rejectionOf(
					redriving(broker, chargeOf(uniqueTopic()), {
						limit: 10,
					}),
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
