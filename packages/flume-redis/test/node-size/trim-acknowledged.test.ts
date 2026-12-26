import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import { SystemRandom } from "@joaofnds/flume";

import { RedisConnection } from "../../src/redis-connection";
import { trimAcknowledged } from "../../src/trim-acknowledged";
import { InspectedServer } from "../support/inspected-server";
import { OpenedConnections } from "../support/opened-connections";
import { ONE_NODE, storeInNodes } from "../support/store-in-nodes";

const random = new SystemRandom();
const unlimited = new AbortController().signal;

const ACKNOWLEDGED_ENTRIES = 10_050;

describe(trimAcknowledged, () => {
	const connections = new OpenedConnections();
	let server: InspectedServer;
	let control: RedisConnection;

	beforeAll(async () => {
		server = await InspectedServer.connect();
		control = await connections.open("node-size-trim-test");
	});

	afterAll(async () => {
		server.disconnect();
		await connections.close();
	});

	describe("when one node holds the stream", () => {
		it("removes what every group acknowledged", async () => {
			const stream = `flume-node-size-trim:${random.id()}`;
			await storeInNodes(server.client, ONE_NODE, {
				stream,
				count: ACKNOWLEDGED_ENTRIES + 50,
			});
			await server.client.xGroupCreate(
				stream,
				"billing:charge",
				`${ACKNOWLEDGED_ENTRIES}-0`,
			);

			await trimAcknowledged(control, stream, "nothing", unlimited);

			const [first] = await server.streams.ids(stream);

			expect(first).toBe(`${ACKNOWLEDGED_ENTRIES + 1}-0`);
		});
	});
});
