import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";

import {
	InvalidDeadLetterError,
	ParkingLostError,
	SystemClock,
	SystemRandom,
	TopologyReadRefusedError,
} from "@joaofnds/flume";
import { cutOff, FaultProxy, rejectionOf } from "@joaofnds/flume-test-support";
import { UnlistedPositionError } from "@joaofnds/flume/adapter";

import { RedisBroker } from "../../src/redis-broker";
import { DEAD_LETTER_FIELD, parkingStreamKey } from "../../src/redis-keys";
import { brokerUrl } from "../broker-url";
import { chargeOf } from "../support/charge-of";
import { errorReply } from "../support/error-reply";
import { InspectedServer } from "../support/inspected-server";
import { OpenedBrokers } from "../support/opened-brokers";
import { parkingListed } from "../support/parking-listed";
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

	describe("parking listing", () => {
		it("lists a page of the subscription's entries oldest first after a listed position, each at its stream id", async () => {
			const charge = chargeOf(uniqueTopic());
			await server.parking.park(charge, "1-0", "2-0", "3-0", "4-0");
			const broker = await brokers.connect();

			const page = await parkingListed(broker, charge, {
				limit: 2,
				after: "1-0",
			});

			expect(page).toEqual([
				{ kind: "frame", position: "2-0", frame: Buffer.from("frame 2-0") },
				{ kind: "frame", position: "3-0", frame: Buffer.from("frame 3-0") },
			]);
		});

		it("lists an entry with a field other than its dead letter as unreadable", async () => {
			const charge = chargeOf(uniqueTopic());
			await server.client.xAdd(parkingStreamKey(charge), "1-0", {
				[DEAD_LETTER_FIELD]: "frame",
				note: "written outside flume",
			});
			await server.client.xAdd(parkingStreamKey(charge), "2-0", {
				note: "foreign",
			});
			const broker = await brokers.connect();

			const page = await parkingListed(broker, charge, { limit: 10 });

			expect(page).toEqual([
				{
					kind: "unreadable",
					position: "1-0",
					error: new InvalidDeadLetterError("fields"),
				},
				{
					kind: "unreadable",
					position: "2-0",
					error: new InvalidDeadLetterError("fields"),
				},
			]);
		});

		it("lists nothing for a subscription with no parking stream", async () => {
			const broker = await brokers.connect();

			const page = await parkingListed(broker, chargeOf(uniqueTopic()), {
				limit: 10,
			});

			expect(page).toEqual([]);
		});

		it("lists nothing after the largest stream id", async () => {
			const charge = chargeOf(uniqueTopic());
			await server.client.xAdd(parkingStreamKey(charge), "1-0", {
				[DEAD_LETTER_FIELD]: "frame",
			});
			const broker = await brokers.connect();

			const page = await parkingListed(broker, charge, {
				limit: 10,
				after: "18446744073709551615-18446744073709551615",
			});

			expect(page).toEqual([]);
		});

		describe("when the parking key holds another type", () => {
			it("rejects as lost, keeping the server's error", async () => {
				const charge = chargeOf(uniqueTopic());
				await server.client.set(parkingStreamKey(charge), "not a stream");
				const broker = await brokers.connect();

				const refusal = await rejectionOf(
					parkingListed(broker, charge, { limit: 10 }),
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
					parkingListed(broker, chargeOf(uniqueTopic()), {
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

		describe("when it starts after no stream id", () => {
			it("refuses the after it is given", async () => {
				const broker = await brokers.connect();

				const refusal = await rejectionOf(
					parkingListed(broker, chargeOf(uniqueTopic()), {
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
					parkingListed(broker, chargeOf(uniqueTopic()), {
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
				const reason = new Error("the listing ran out of time");
				const reading = proxy.stallOn("XRANGE");
				const rejection = rejectionOf(
					broker.parking.list(
						chargeOf(uniqueTopic()),
						{ limit: 1 },
						deadline.signal,
					),
				);
				await reading;

				deadline.abort(reason);

				expect(await rejection).toBe(reason);
			});
		});
	});
});
