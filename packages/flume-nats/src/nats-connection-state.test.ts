import { describe, expect, it } from "bun:test";
import { PermissionViolationError, Status } from "@nats-io/transport-node";
import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { NatsConnectionState } from "./nats-connection-state";
import { RecordingBrokerProbe } from "./test-support/recording-broker-probe";
import { StatusFeed } from "./test-support/status-feed";

const disconnect: Status = { type: "disconnect", server: "127.0.0.1:4222" };
const reconnect: Status = { type: "reconnect", server: "127.0.0.1:4222" };

describe(NatsConnectionState, () => {
	it("reads connected once dialled", () => {
		const state = new NatsConnectionState(
			new StatusFeed(),
			new GuardedBrokerProbe(new RecordingBrokerProbe()),
		);

		expect(state.connected).toBe(true);
	});

	it("reads disconnected after the driver reports a disconnect", async () => {
		const feed = new StatusFeed();
		const state = new NatsConnectionState(
			feed,
			new GuardedBrokerProbe(new RecordingBrokerProbe()),
		);

		await feed.push(disconnect);

		expect(state.connected).toBe(false);
	});

	it("reads connected again after the driver reports a reconnect", async () => {
		const feed = new StatusFeed();
		const state = new NatsConnectionState(
			feed,
			new GuardedBrokerProbe(new RecordingBrokerProbe()),
		);
		await feed.push(disconnect);

		await feed.push(reconnect);

		expect(state.connected).toBe(true);
	});

	it("is reconnecting from a drop until the driver is back, and never once closed", async () => {
		const feed = new StatusFeed();
		const state = new NatsConnectionState(
			feed,
			new GuardedBrokerProbe(new RecordingBrokerProbe()),
		);
		const readings = [state.reconnecting];

		await feed.push(disconnect);
		readings.push(state.reconnecting);
		await feed.push(reconnect);
		readings.push(state.reconnecting);
		await feed.push(disconnect);
		await feed.push("end");
		readings.push(state.reconnecting);

		expect(readings).toEqual([false, true, false, false]);
	});

	it("reports a disconnect and the reconnect after it to the broker probe", async () => {
		const feed = new StatusFeed();
		const probe = new RecordingBrokerProbe();
		new NatsConnectionState(feed, new GuardedBrokerProbe(probe));

		await feed.push(disconnect);
		await feed.push(reconnect);

		expect(probe.connectionEvents).toEqual(["disconnected", "reconnected"]);
	});

	it("reports one outage once, though the driver reports a disconnect for each dial the server refused and a reconnect for each of those", async () => {
		const feed = new StatusFeed();
		const probe = new RecordingBrokerProbe();
		new NatsConnectionState(feed, new GuardedBrokerProbe(probe));

		await feed.push(disconnect);
		await feed.push(disconnect);
		await feed.push(reconnect);
		await feed.push(reconnect);

		expect(probe.connectionEvents).toEqual(["disconnected", "reconnected"]);
	});

	it("tells each change listener of a drop, a reconnect and the close, once each reads", async () => {
		const feed = new StatusFeed();
		const state = new NatsConnectionState(
			feed,
			new GuardedBrokerProbe(new RecordingBrokerProbe()),
		);
		const heard: string[] = [];
		state.onChange(() => heard.push(`first ${state.connected}`));
		state.onChange(() => heard.push(`second ${state.connected}`));

		await feed.push(disconnect);
		await feed.push(reconnect);
		await feed.push("end");

		expect(heard).toEqual([
			"first false",
			"second false",
			"first true",
			"second true",
			"first false",
			"second false",
		]);
	});

	it("stops telling a change listener that unsubscribed", async () => {
		const feed = new StatusFeed();
		const state = new NatsConnectionState(
			feed,
			new GuardedBrokerProbe(new RecordingBrokerProbe()),
		);
		let heard = 0;
		const unsubscribe = state.onChange(() => heard++);

		unsubscribe();
		await feed.push(disconnect);

		expect(heard).toBe(0);
	});

	it("tells each denial listener about a publish the server denied", async () => {
		const feed = new StatusFeed();
		const state = new NatsConnectionState(
			feed,
			new GuardedBrokerProbe(new RecordingBrokerProbe()),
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
			new GuardedBrokerProbe(new RecordingBrokerProbe()),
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
			new GuardedBrokerProbe(new RecordingBrokerProbe()),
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
			new GuardedBrokerProbe(new RecordingBrokerProbe()),
		);

		await feed.push("end");

		expect(state.connected).toBe(false);
	});

	it("reads disconnected once the driver's status stream throws", async () => {
		const feed = new StatusFeed();
		const state = new NatsConnectionState(
			feed,
			new GuardedBrokerProbe(new RecordingBrokerProbe()),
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
			{
				name: "TypeError",
				message: "status stream failed",
				stack: expect.any(String),
			},
		]);
	});
});
