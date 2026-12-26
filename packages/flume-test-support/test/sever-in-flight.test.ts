import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { SystemClock } from "@joaofnds/flume";
import { FakeClock } from "@joaofnds/flume/testing";

import { ConditionUnmetError } from "../src/condition-unmet-error";
import { elapsed } from "../src/elapsed";
import { FaultProxy } from "../src/fault-proxy";
import { rejectionOf } from "../src/rejection-of";
import { CAUGHT_WITHIN_MS } from "../src/requests-in-flight";
import { severInFlight } from "../src/sever-in-flight";
import { anError } from "./an-error";
import { EchoClient } from "./echo-client";
import { EchoServer } from "./echo-server";

const clock = new SystemClock();

describe(severInFlight, () => {
	let upstream: EchoServer;
	let proxy: FaultProxy;
	let client: EchoClient;

	beforeEach(async () => {
		upstream = await EchoServer.start();
		proxy = await FaultProxy.start(upstream.url);
		client = await EchoClient.connect(proxy.url);
		await client.echo("ping");
	});

	afterEach(async () => {
		client.destroy();
		proxy.close();
		await upstream.close();
	});

	it("holds the live connections' traffic until requests wait on an answer, then closes them", async () => {
		const requests = { emits: 0, acknowledgements: 0 };

		const severed = severInFlight({ proxy, requests, clock });
		const held = [proxy.isStalled, proxy.activeConnections];
		requests.emits = 3;
		requests.acknowledgements = 3;
		await severed;
		await client.closed;

		expect(held).toEqual([true, 1]);
	});

	it("forwards a connection dialled afterwards", async () => {
		await severInFlight({
			proxy,
			requests: { emits: 3, acknowledgements: 3 },
			clock,
		});

		using later = await EchoClient.connect(proxy.url);

		expect(await later.echo("ping")).toBe("ping");
	});

	describe("when too few requests wait on an answer in time", () => {
		let failure: unknown;

		beforeEach(async () => {
			const waiting = new FakeClock();
			const severed = rejectionOf(
				severInFlight({
					proxy,
					requests: { emits: 0, acknowledgements: 3 },
					clock: waiting,
				}),
			);
			await elapsed(0, clock);

			waiting.advance(CAUGHT_WITHIN_MS);
			failure = await severed;
		});

		it("rejects naming the wait it gave up", () => {
			expect(failure).toEqual(
				anError(ConditionUnmetError, {
					condition: "emits and acknowledgements wait on the broker's answer",
				}),
			);
		});

		it("holds the traffic no longer", async () => {
			expect(await client.echo("ping")).toBe("ping");
		});
	});
});
