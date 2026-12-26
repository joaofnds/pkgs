import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";

import {
	SystemClock,
	SystemRandom,
	TopologyReadRefusedError,
} from "@joaofnds/flume";
import {
	cutOff,
	FaultProxy,
	pollUntil,
	reconnected,
	rejectionOf,
} from "@joaofnds/flume-test-support";
import { consumerTerms } from "@joaofnds/flume/adapter/testing";

import { RedisBroker } from "../../src/redis-broker";
import { brokerUrl } from "../broker-url";
import { asUser } from "../support/as-user";
import { errorReply } from "../support/error-reply";
import { InspectedServer } from "../support/inspected-server";
import { OpenedBrokers } from "../support/opened-brokers";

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

	describe("connected", () => {
		it("reads disconnected before it connects", () => {
			const broker = brokers.build();

			expect(broker.connected).toBe(false);
		});

		it("reads connected once connected", async () => {
			const broker = await brokers.connect();

			expect(broker.connected).toBe(true);
		});

		it("reads disconnected once closed", async () => {
			const broker = await brokers.connect();

			await broker.close(new AbortController().signal);

			expect(broker.connected).toBe(false);
		});

		it("reads connected again once an unreachable server returns", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const broker = await brokers.connect({ url: proxy.url });
			await cutOff(proxy, () => broker.connected, systemClock);

			await reconnected(proxy, () => broker.connected, systemClock);

			expect(broker.connected).toBe(true);
		});
	});

	describe("when the server refuses every dial", () => {
		it("reads why the last one failed until the server accepts", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			proxy.refuseNew();
			const broker = brokers.build({ url: proxy.url });
			const connecting = broker.connect(new AbortController().signal);
			await pollUntil(
				"a dial fails",
				() => broker.dialFailure !== undefined,
				5_000,
				systemClock,
			);
			const whileRefused = broker.dialFailure;

			proxy.acceptNew();
			await connecting;

			expect([whileRefused, broker.dialFailure]).toEqual([
				expect.any(Error),
				undefined,
			]);
		});
	});

	describe("when the server refuses every dial of a reading connection", () => {
		it("still reads why the last one failed once the preparation is given up", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const { broker, sub } = await brokers.declare({ url: proxy.url });
			const givingUp = new AbortController();
			proxy.refuseNew();
			const preparing = rejectionOf(
				broker.prepare(
					sub,
					consumerTerms(sub),
					async () => {},
					givingUp.signal,
				),
			);
			await pollUntil(
				"a dial fails",
				() => broker.dialFailure !== undefined,
				5_000,
				systemClock,
			);

			givingUp.abort(new Error("the start timed out"));
			await preparing;

			expect(broker.dialFailure).toEqual(expect.any(Error));
		});
	});

	describe("when the server denies a reading connection the info command", () => {
		it("rejects the preparation as one that lacks a permission", async () => {
			await using user = await server.unrestrictedUser();
			const { broker, sub } = await brokers.declare({ url: user.url });
			await user.grant(["-info"]);

			const refusal = await rejectionOf(
				broker.prepare(
					sub,
					consumerTerms(sub),
					async () => {},
					new AbortController().signal,
				),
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

	describe.each([
		{ reply: "NOPERM", rules: ["-info"] },
		{ reply: "WRONGPASS", rules: ["resetpass", ">rotated"] },
	])(
		"when the server refuses a reading connection with $reply",
		({ rules }) => {
			it("forgets why an earlier dial of it failed", async () => {
				await using user = await server.unrestrictedUser();
				using proxy = await FaultProxy.start(brokerUrl());
				const { broker, sub } = await brokers.declare({
					url: asUser({ name: user.name, server: proxy.url }),
				});
				await user.grant(rules);
				proxy.refuseNew();
				const preparing = rejectionOf(
					broker.prepare(
						sub,
						consumerTerms(sub),
						async () => {},
						new AbortController().signal,
					),
				);
				await pollUntil(
					"a dial fails",
					() => broker.dialFailure !== undefined,
					5_000,
					systemClock,
				);

				proxy.acceptNew();
				await preparing;

				expect(broker.dialFailure).toBeUndefined();
			});
		},
	);

	describe("when the server's release cannot be read", () => {
		it("refuses to connect", async () => {
			await using user = await server.userWithout("info");
			const broker = brokers.build({ url: user.url });

			const refusal = await rejectionOf(
				broker.connect(new AbortController().signal),
			);

			expect(refusal).toEqual(errorReply("NOPERM"));
		});
	});

	describe.each([
		{ denied: "multi", reply: "NOPERM" },
		{ denied: "exec", reply: "EXECABORT" },
	])(
		"when the server denies its credentials the $denied command",
		({ denied, reply }) => {
			it("refuses to connect", async () => {
				await using user = await server.userWithout(denied);
				const broker = brokers.build({ url: user.url });

				const refusal = await rejectionOf(
					broker.connect(new AbortController().signal),
				);

				expect(refusal).toEqual(errorReply(reply));
			});
		},
	);

	describe("when the server refuses its credentials", () => {
		it("refuses to connect at once, with the server's reply", async () => {
			const url = new URL(brokerUrl());
			url.username = "flume";
			url.password = "wrong";
			const broker = brokers.build({ url: url.toString() });

			const refusal = await rejectionOf(
				broker.connect(new AbortController().signal),
			);

			expect(refusal).toEqual(errorReply("WRONGPASS"));
		});

		it("refuses at once a subscription whose reading connection it refuses", async () => {
			await using user = await server.unrestrictedUser();
			const { broker, sub } = await brokers.declare({ url: user.url });
			await server.client.aclSetUser(user.name, ["resetpass", ">rotated"]);

			const refusal = await rejectionOf(
				brokers.consume(broker, sub, async () => {}),
			);

			expect(refusal).toEqual(errorReply("WRONGPASS"));
		});
	});
});
