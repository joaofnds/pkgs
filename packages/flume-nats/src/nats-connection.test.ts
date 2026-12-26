import { describe, expect, it } from "bun:test";

import { FakeRandom } from "@joaofnds/flume/testing";
import {
	AuthorizationError,
	ConnectionError,
	NoRespondersError,
	PermissionViolationError,
	ProtocolError,
	RequestError,
	ServerInfo,
	TimeoutError,
	UserAuthenticationExpiredError,
} from "@nats-io/transport-node";

import { DialFailedError } from "./dial-failed-error";
import { MaxPayloadTooSmallError } from "./max-payload-too-small-error";
import { connectionOptions, isPermanentDialError } from "./nats-connection";
import { dialledServer } from "./test-support/dialled-server";
import { UnsupportedNatsServerError } from "./unsupported-nats-server-error";

const lastInfo: ServerInfo = {
	client_id: 1,
	go: "go1.25",
	host: "0.0.0.0",
	max_payload: 1_048_576,
	port: 4222,
	proto: 1,
	server_id: "server",
	server_name: "server",
	version: "2.15.3",
};

describe(connectionOptions, () => {
	const instance = { id: "00000000000000aa", random: new FakeRandom(0.5) };
	const options = connectionOptions(
		{ servers: ["nats://127.0.0.1:4222"], authenticators: [] },
		instance,
	);

	it("keeps reconnecting without a limit", () => {
		expect(options.maxReconnectAttempts).toBe(-1);
	});

	it("keeps reconnecting after repeated authorization errors", () => {
		expect(options.ignoreAuthErrorAbort).toBe(true);
	});

	it("records no stack trace of each request it sends", () => {
		expect(options.noAsyncTraces).toBe(true);
	});

	it("requires TLS of tls: servers", () => {
		const overTls = connectionOptions(
			{ servers: ["tls://127.0.0.1:4222"], authenticators: [] },
			instance,
		);

		expect(overTls.tls).toEqual({});
	});

	it("leaves TLS to the offer of nats: servers", () => {
		expect(options.tls).toBeUndefined();
	});

	it("pings every 10 seconds and gives the server two unanswered pings", () => {
		expect(options).toMatchObject({ pingInterval: 10_000, maxPingOut: 2 });
	});

	it("gives a server 5 seconds to answer a dial", () => {
		expect(options.timeout).toBe(5_000);
	});

	it.each([
		{ reconnects: 0, delay: 125 },
		{ reconnects: 3, delay: 1_000 },
		{ reconnects: 40, delay: 5_000 },
	])(
		"waits $delay ms and nothing more before redialling a server after $reconnects failed attempts",
		({ reconnects, delay }) => {
			const target = dialledServer({ reconnects, didConnect: true });

			expect({
				beforeAny: options.reconnectDelayHandler?.(),
				beforeTarget: options.reconnectToServer?.([target], lastInfo),
			}).toEqual({ beforeAny: 0, beforeTarget: { server: target, delay } });
		},
	);

	it("waits before redialling after a failed redial that left the client no server information", () => {
		const target = dialledServer({ reconnects: 1, didConnect: true });

		expect(options.reconnectToServer?.([target], null)).toEqual({
			server: target,
			delay: 250,
		});
	});

	it("dials the first connection without waiting", () => {
		expect(
			options.reconnectToServer?.(
				[dialledServer({ reconnects: 0, didConnect: false })],
				null,
			),
		).toBeNull();
	});
});

describe(isPermanentDialError, () => {
	const denial = new PermissionViolationError(
		'Permissions Violation for Publish to "$JS.API.INFO"',
		"publish",
		"$JS.API.INFO",
	);

	it.each([
		{ failure: "refused credentials", cause: new AuthorizationError("denied") },
		{
			failure: "expired credentials",
			cause: new UserAuthenticationExpiredError("expired"),
		},
		{
			failure: "a JetStream check the server denied",
			cause: new RequestError(denial.message, { cause: denial }),
		},
	])("is permanent for $failure", ({ cause }) => {
		const failure = new DialFailedError(["nats://nats-1:4222"], cause);

		expect(isPermanentDialError(failure)).toBe(true);
	});

	it.each([
		{
			server: "older than flume needs",
			failure: new UnsupportedNatsServerError({
				version: "2.10.0",
				problem: "older",
			}),
		},
		{
			server: "with too small a max_payload",
			failure: new MaxPayloadTooSmallError(1024),
		},
	])("is permanent for a server $server", ({ failure }) => {
		expect(isPermanentDialError(failure)).toBe(true);
	});

	it.each([
		{
			failure: "a refused connection",
			cause: new ConnectionError("connection refused"),
		},
		{
			failure: "an unresolved host",
			cause: Object.assign(new Error("getaddrinfo ENOTFOUND"), {
				code: "ENOTFOUND",
			}),
		},
		{ failure: "an unanswered handshake", cause: new TimeoutError() },
		{
			failure: "a login the server stopped waiting for",
			cause: new AuthorizationError("Authentication Timeout"),
		},
		{
			failure: "a server at its connection limit",
			cause: new ProtocolError("maximum connections exceeded"),
		},
		{
			failure: "a JetStream check nothing answered",
			cause: new NoRespondersError("$JS.API.INFO"),
		},
		{
			failure: "a request failing for another reason",
			cause: new RequestError("failed", { cause: new TimeoutError() }),
		},
	])("is not permanent for $failure", ({ cause }) => {
		const failure = new DialFailedError(["nats://nats-1:4222"], cause);

		expect(isPermanentDialError(failure)).toBe(false);
	});
});
