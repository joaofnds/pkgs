import { describe, expect, it } from "bun:test";
import { PermissionViolationError, Status } from "@nats-io/transport-node";
import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { NatsConnectionState } from "./nats-connection-state";
import { NoopBrokerProbe } from "./noop-broker-probe";
import { RecordingBrokerProbe } from "./test-support/recording-broker-probe";
import { StatusFeed } from "./test-support/status-feed";

const disconnect: Status = { type: "disconnect", server: "127.0.0.1:4222" };
const reconnect: Status = { type: "reconnect", server: "127.0.0.1:4222" };

describe(NatsConnectionState, () => {
	it("reads connected once dialled", () => {
		const state = new NatsConnectionState(
			new StatusFeed(),
			new GuardedBrokerProbe(new NoopBrokerProbe()),
		);

		expect(state.connected).toBe(true);
	});

	it("reads disconnected after the driver reports a disconnect", async () => {
		const feed = new StatusFeed();
		const state = new NatsConnectionState(
			feed,
			new GuardedBrokerProbe(new NoopBrokerProbe()),
		);

		await feed.push(disconnect);

		expect(state.connected).toBe(false);
	});

	it("reads connected again after the driver reports a reconnect", async () => {
		const feed = new StatusFeed();
		const state = new NatsConnectionState(
			feed,
			new GuardedBrokerProbe(new NoopBrokerProbe()),
		);
		await feed.push(disconnect);

		await feed.push(reconnect);

		expect(state.connected).toBe(true);
	});

	it("counts each drop of the connection, the end of its status stream included", async () => {
		const feed = new StatusFeed();
		const state = new NatsConnectionState(
			feed,
			new GuardedBrokerProbe(new NoopBrokerProbe()),
		);
		await feed.push(disconnect);
		await feed.push(reconnect);

		await feed.push("end");

		expect(state.drops).toBe(2);
	});

	it("reports a disconnect and the reconnect after it to the broker probe", async () => {
		const feed = new StatusFeed();
		const probe = new RecordingBrokerProbe();
		new NatsConnectionState(feed, new GuardedBrokerProbe(probe));

		await feed.push(disconnect);
		await feed.push(reconnect);

		expect(probe.connectionEvents).toEqual(["disconnected", "reconnected"]);
	});

	it("tells each disconnect listener when the driver reports a disconnect", async () => {
		const feed = new StatusFeed();
		const state = new NatsConnectionState(
			feed,
			new GuardedBrokerProbe(new NoopBrokerProbe()),
		);
		const heard: string[] = [];
		state.onDisconnect(() => heard.push("first"));
		state.onDisconnect(() => heard.push("second"));

		await feed.push(disconnect);

		expect(heard).toEqual(["first", "second"]);
	});

	it("tells each reconnect listener when the driver reports a reconnect", async () => {
		const feed = new StatusFeed();
		const state = new NatsConnectionState(
			feed,
			new GuardedBrokerProbe(new NoopBrokerProbe()),
		);
		const heard: string[] = [];
		state.onReconnect(() => heard.push("first"));
		state.onReconnect(() => heard.push("second"));
		await feed.push(disconnect);

		await feed.push(reconnect);

		expect(heard).toEqual(["first", "second"]);
	});

	it("stops telling a reconnect listener that unsubscribed", async () => {
		const feed = new StatusFeed();
		const state = new NatsConnectionState(
			feed,
			new GuardedBrokerProbe(new NoopBrokerProbe()),
		);
		let heard = 0;
		const unsubscribe = state.onReconnect(() => heard++);

		unsubscribe();
		await feed.push(reconnect);

		expect(heard).toBe(0);
	});

	it("stops telling a listener that unsubscribed", async () => {
		const feed = new StatusFeed();
		const state = new NatsConnectionState(
			feed,
			new GuardedBrokerProbe(new NoopBrokerProbe()),
		);
		let heard = 0;
		const unsubscribe = state.onDisconnect(() => heard++);

		unsubscribe();
		await feed.push(disconnect);

		expect(heard).toBe(0);
	});

	it("tells each denial listener about a publish the server denied", async () => {
		const feed = new StatusFeed();
		const state = new NatsConnectionState(
			feed,
			new GuardedBrokerProbe(new NoopBrokerProbe()),
		);
		const denied: PermissionViolationError[] = [];
		state.onPublishDenied((denial) => denied.push(denial));
		const denial = new PermissionViolationError(
			'Permissions Violation for Publish to "orders"',
			"publish",
			"orders",
		);

		await feed.push({ type: "error", error: denial });

		expect(denied).toEqual([denial]);
	});

	it("keeps a subscription the server denied from the denial listeners", async () => {
		const feed = new StatusFeed();
		const state = new NatsConnectionState(
			feed,
			new GuardedBrokerProbe(new NoopBrokerProbe()),
		);
		let heard = 0;
		state.onPublishDenied(() => heard++);

		await feed.push({
			type: "error",
			error: new PermissionViolationError(
				'Permissions Violation for Subscription to "orders"',
				"subscription",
				"orders",
			),
		});

		expect(heard).toBe(0);
	});

	it("stops telling a denial listener that unsubscribed", async () => {
		const feed = new StatusFeed();
		const state = new NatsConnectionState(
			feed,
			new GuardedBrokerProbe(new NoopBrokerProbe()),
		);
		let heard = 0;
		const unsubscribe = state.onPublishDenied(() => heard++);

		unsubscribe();
		await feed.push({
			type: "error",
			error: new PermissionViolationError("denied", "publish", "orders"),
		});

		expect(heard).toBe(0);
	});

	it("reads disconnected once the driver's status stream ends", async () => {
		const feed = new StatusFeed();
		const state = new NatsConnectionState(
			feed,
			new GuardedBrokerProbe(new NoopBrokerProbe()),
		);

		await feed.push("end");

		expect(state.connected).toBe(false);
	});

	it("reads disconnected once the driver's status stream throws", async () => {
		const feed = new StatusFeed();
		const state = new NatsConnectionState(
			feed,
			new GuardedBrokerProbe(new NoopBrokerProbe()),
		);

		await feed.push(new Error("status stream failed"));

		expect(state.connected).toBe(false);
	});

	it("reports a status stream that throws to the broker probe", async () => {
		const feed = new StatusFeed();
		const probe = new RecordingBrokerProbe();
		new NatsConnectionState(feed, new GuardedBrokerProbe(probe));

		await feed.push(new TypeError("status stream failed"));

		expect(probe.statusWatchFailures).toEqual([
			{ name: "TypeError", message: "status stream failed" },
		]);
	});
});
