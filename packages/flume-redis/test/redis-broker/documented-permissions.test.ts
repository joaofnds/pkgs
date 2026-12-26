import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";

import { SystemClock, SystemRandom } from "@joaofnds/flume";

import { RedisBroker } from "../../src/redis-broker";
import { RecordingBrokerProbe } from "../../src/test-support/recording-broker-probe";
import { documentedPermissions } from "../support/documented-permissions";
import { InspectedServer } from "../support/inspected-server";
import { OpenedBrokers } from "../support/opened-brokers";
import { serverUser } from "../support/server-user";

describe(RedisBroker, () => {
	let server: InspectedServer;
	const brokers = new OpenedBrokers({
		clock: new SystemClock(),
		random: new SystemRandom(),
	});

	beforeAll(async () => {
		server = await InspectedServer.connect();
	});

	afterEach(() => brokers.close());

	afterAll(() => server.disconnect());

	describe("when its user has only the permissions the README lists", () => {
		it("connects to a database other than the first", async () => {
			await using user = await serverUser(
				server.client,
				documentedPermissions(),
			);
			const url = new URL(user.url);
			url.pathname = "/2";
			const broker = brokers.build({ url: url.toString() });

			await broker.connect(new AbortController().signal);

			expect(broker.connected).toBe(true);
		});

		it("connects with emits that wait for a replica", async () => {
			await using user = await serverUser(
				server.client,
				documentedPermissions(),
			);
			const broker = brokers.build({
				url: user.url,
				confirm: { replicas: 1 },
				probe: new RecordingBrokerProbe(),
			});

			await broker.connect(new AbortController().signal);

			expect(broker.connected).toBe(true);
		});
	});
});
