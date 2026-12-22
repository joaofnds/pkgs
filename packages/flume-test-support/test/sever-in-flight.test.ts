import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { SystemClock } from "@joaofnds/flume";
import { FaultProxy } from "../src/fault-proxy";
import { severInFlight } from "../src/sever-in-flight";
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

		const later = await EchoClient.connect(proxy.url);

		expect(await later.echo("ping")).toBe("ping");
		later.destroy();
	});
});
