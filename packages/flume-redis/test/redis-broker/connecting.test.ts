import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { SystemClock } from "@joaofnds/flume";
import { FaultProxy, pollUntil } from "@joaofnds/flume-test-support";
import { SimpleError } from "redis";
import { RedisBroker } from "../../src/redis-broker";
import { rejectionOf } from "../../src/test-support/rejection-of";
import { brokerUrl } from "../broker-url";
import { cutOff } from "../support/cut-off";
import { errorReply } from "../support/error-reply";
import { InspectedServer } from "../support/inspected-server";
import { OpenedBrokers } from "../support/opened-brokers";

const systemClock = new SystemClock();

describe(RedisBroker, () => {
	let server: InspectedServer;
	const brokers = new OpenedBrokers();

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

		it("reads disconnected while the server is unreachable and connected once it returns", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const broker = await brokers.connect({ url: proxy.url });
			await cutOff(proxy, broker);

			proxy.acceptNew();

			await pollUntil(
				"the broker reads connected",
				() => broker.connected,
				15_000,
				systemClock,
			);
		});
	});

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

	describe.each(["multi", "exec"])(
		"when the server denies its credentials the %s command",
		(denied) => {
			it("refuses to connect", async () => {
				await using user = await server.userWithout(denied);
				const broker = brokers.build({ url: user.url });

				const refusal = await rejectionOf(
					broker.connect(new AbortController().signal),
				);

				expect(refusal).toEqual(
					expect.objectContaining({
						constructor: SimpleError,
						message: expect.stringContaining(
							`no permissions to run the '${denied}' command`,
						),
					}),
				);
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
