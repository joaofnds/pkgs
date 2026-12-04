import { describe, expect, it } from "bun:test";
import { Status } from "@nats-io/transport-node";
import { NatsConnectionState } from "./nats-connection-state";
import { StatusFeed } from "./test-support/status-feed";

const disconnect: Status = { type: "disconnect", server: "127.0.0.1:4222" };
const reconnect: Status = { type: "reconnect", server: "127.0.0.1:4222" };

describe(NatsConnectionState, () => {
	it("reads connected once dialled", () => {
		const state = new NatsConnectionState(new StatusFeed());

		expect(state.connected).toBe(true);
	});

	it("reads disconnected after the driver reports a disconnect", async () => {
		const feed = new StatusFeed();
		const state = new NatsConnectionState(feed);

		await feed.push(disconnect);

		expect(state.connected).toBe(false);
	});

	it("reads connected again after the driver reports a reconnect", async () => {
		const feed = new StatusFeed();
		const state = new NatsConnectionState(feed);
		await feed.push(disconnect);

		await feed.push(reconnect);

		expect(state.connected).toBe(true);
	});

	it("reads disconnected once the driver's status stream ends", async () => {
		const feed = new StatusFeed();
		const state = new NatsConnectionState(feed);

		await feed.push("end");

		expect(state.connected).toBe(false);
	});

	it("reads disconnected once the driver's status stream throws", async () => {
		const feed = new StatusFeed();
		const state = new NatsConnectionState(feed);

		await feed.push(new Error("status stream failed"));

		expect(state.connected).toBe(false);
	});
});
