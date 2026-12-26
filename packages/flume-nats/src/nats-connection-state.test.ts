import { beforeEach, describe, expect, it } from "bun:test";

import { observedFailure } from "@joaofnds/flume-test-support";
import {
	AuthorizationError,
	PermissionViolationError,
	ProtocolError,
	Status,
	UserAuthenticationExpiredError,
} from "@nats-io/transport-node";

import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { NatsConnectionState } from "./nats-connection-state";
import { FakeStatusFeed } from "./test-support/fake-status-feed";
import { RecordingBrokerProbe } from "./test-support/recording-broker-probe";

const disconnect: Status = { type: "disconnect", server: "127.0.0.1:4222" };
const reconnect: Status = { type: "reconnect", server: "127.0.0.1:4222" };
const refusedLogin = new AuthorizationError("Authorization Violation");
const refusal: Status = { type: "error", error: refusedLogin };

describe(NatsConnectionState, () => {
	let feed: FakeStatusFeed;
	let probe: RecordingBrokerProbe;
	let state: NatsConnectionState;

	beforeEach(() => {
		feed = new FakeStatusFeed();
		probe = new RecordingBrokerProbe();
		state = new NatsConnectionState(feed, new GuardedBrokerProbe(probe));
	});

	it("reads connected once dialled", () => {
		expect(state.connected).toBe(true);
	});

	it("reads disconnected after the driver reports a disconnect", async () => {
		await feed.push(disconnect);

		expect(state.connected).toBe(false);
	});

	it("reads connected again after the driver reports a reconnect", async () => {
		await feed.push(disconnect);

		await feed.push(reconnect);

		expect(state.connected).toBe(true);
	});

	it("is reconnecting from a drop until the driver is back, and never once closed", async () => {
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
		await feed.push(disconnect);
		await feed.push(reconnect);

		expect(probe.connectionEvents).toEqual(["disconnected", "reconnected"]);
	});

	it("reports one outage once, though the driver reports a disconnect for each dial the server refused and a reconnect for each of those", async () => {
		await feed.push(disconnect);
		await feed.push(disconnect);

		await feed.push(reconnect);
		await feed.push(reconnect);

		expect(probe.connectionEvents).toEqual(["disconnected", "reconnected"]);
	});

	it("names the server it lost when that server gave no reason", async () => {
		await feed.push(disconnect);

		expect(probe.disconnections).toEqual([
			observedFailure({
				name: "ConnectionError",
				message: "lost the connection to 127.0.0.1:4222",
			}),
		]);
	});

	it("reports the reason a server gave before it closed the connection", async () => {
		await feed.push({
			type: "error",
			error: new UserAuthenticationExpiredError("User Authentication Expired"),
		});
		await feed.push(disconnect);

		expect(probe.disconnections).toEqual([
			observedFailure({
				name: "UserAuthenticationExpiredError",
				message: "User Authentication Expired",
			}),
		]);
	});

	it("reports the reason a server gave for one outage in that outage alone", async () => {
		await feed.push(refusal);
		await feed.push(disconnect);
		await feed.push(reconnect);

		await feed.push(disconnect);

		expect(probe.disconnections.map(({ name }) => name)).toEqual([
			"AuthorizationError",
			"ConnectionError",
		]);
	});

	it("gives no later outage an error the connection outlived by a ping", async () => {
		await feed.push({
			type: "error",
			error: new ProtocolError("maximum subscriptions exceeded"),
		});
		await feed.push({ type: "ping", pendingPings: 1 });

		await feed.push(disconnect);

		expect(probe.disconnections.map(({ name }) => name)).toEqual([
			"ConnectionError",
		]);
	});

	it("reports each new reason a server refuses a redial once in an outage", async () => {
		await feed.push(disconnect);
		await feed.push(refusal);
		await feed.push(refusal);
		await feed.push({
			type: "error",
			error: new UserAuthenticationExpiredError("User Authentication Expired"),
		});
		await feed.push(reconnect);

		await feed.push(disconnect);
		await feed.push(refusal);

		expect(probe.dialFailures.map(({ message }) => message)).toEqual([
			"Authorization Violation",
			"User Authentication Expired",
			"Authorization Violation",
		]);
	});

	it("reads why the last redial was refused until the driver is back", async () => {
		await feed.push(disconnect);
		const readings = [state.dialFailure];

		await feed.push(refusal);
		readings.push(state.dialFailure);
		await feed.push(reconnect);
		readings.push(state.dialFailure);

		expect(readings).toEqual([undefined, refusedLogin, undefined]);
	});

	it("still reads why the last redial was refused after the driver pings while it is down", async () => {
		await feed.push(disconnect);
		await feed.push(refusal);

		await feed.push({ type: "ping", pendingPings: 1 });

		expect(state.dialFailure).toBe(refusedLogin);
	});

	it("tells each change listener of a drop, a reconnect and the close, once each reads", async () => {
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
		let heard = 0;
		const unsubscribe = state.onChange(() => heard++);

		unsubscribe();
		await feed.push(disconnect);

		expect(heard).toBe(0);
	});

	it("tells each denial listener about a publish the server denied", async () => {
		const first: PermissionViolationError[] = [];
		const second: PermissionViolationError[] = [];
		state.onPublishDenied((denial) => first.push(denial));
		state.onPublishDenied((denial) => second.push(denial));
		const denial = new PermissionViolationError(
			'Permissions Violation for Publish to "orders"',
			"publish",
			"orders",
		);

		await feed.push({ type: "error", error: denial });

		expect({ first, second }).toEqual({ first: [denial], second: [denial] });
	});

	it("keeps a subscription the server denied from the denial listeners", async () => {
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
		await feed.push("end");

		expect(state.connected).toBe(false);
	});

	it("reads disconnected once the driver's status stream throws", async () => {
		await feed.push(new Error("status stream failed"));

		expect(state.connected).toBe(false);
	});

	it("reports a status stream that throws to the broker probe", async () => {
		await feed.push(new TypeError("status stream failed"));

		expect(probe.statusWatchFailures).toEqual([
			observedFailure({ name: "TypeError", message: "status stream failed" }),
		]);
	});
});
