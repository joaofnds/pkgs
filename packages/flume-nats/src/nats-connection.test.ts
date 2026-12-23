import { describe, expect, it } from "bun:test";
import { FakeRandom } from "@joaofnds/flume/testing";
import {
	Authenticator,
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
import { connectionOptions, isPermanentDialError } from "./nats-connection";
import { dialledServer } from "./test-support/dialled-server";

const servers = ["nats://127.0.0.1:4222"];
const authenticators: readonly Authenticator[] = [];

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
	it("keeps reconnecting without a limit", () => {
		const options = connectionOptions(
			{ servers, authenticators },
			new FakeRandom(),
		);

		expect(options.maxReconnectAttempts).toBe(-1);
	});

	it("keeps reconnecting after repeated authorization errors", () => {
		const options = connectionOptions(
			{ servers, authenticators },
			new FakeRandom(),
		);

		expect(options.ignoreAuthErrorAbort).toBe(true);
	});

	it("records no stack trace of each request it sends", () => {
		const options = connectionOptions(
			{ servers, authenticators },
			new FakeRandom(),
		);

		expect(options.noAsyncTraces).toBe(true);
	});

	it("requires TLS of tls: servers", () => {
		const options = connectionOptions(
			{ servers: ["tls://127.0.0.1:4222"], authenticators },
			new FakeRandom(),
		);

		expect(options.tls).toEqual({});
	});

	it("leaves TLS to the offer of nats: servers", () => {
		const options = connectionOptions(
			{ servers, authenticators },
			new FakeRandom(),
		);

		expect(options.tls).toBeUndefined();
	});

	it("pings every 10 seconds and gives the server two unanswered pings", () => {
		const options = connectionOptions(
			{ servers, authenticators },
			new FakeRandom(),
		);

		expect(options).toMatchObject({ pingInterval: 10_000, maxPingOut: 2 });
	});

	it("gives a server 5 seconds to answer a dial", () => {
		const options = connectionOptions(
			{ servers, authenticators },
			new FakeRandom(),
		);

		expect(options.timeout).toBe(5_000);
	});

	it.each([
		{ reconnects: 0, delay: 125 },
		{ reconnects: 3, delay: 1_000 },
		{ reconnects: 40, delay: 5_000 },
	])(
		"waits $delay ms and nothing more before redialling a server after $reconnects failed attempts",
		({ reconnects, delay }) => {
			const options = connectionOptions(
				{ servers, authenticators },
				new FakeRandom(0.5),
			);
			const target = dialledServer({ reconnects, didConnect: true });

			expect([
				options.reconnectDelayHandler?.(),
				options.reconnectToServer?.([target], lastInfo),
			]).toEqual([0, { server: target, delay }]);
		},
	);

	it("waits before redialling after a failed redial that left the client no server information", () => {
		const options = connectionOptions(
			{ servers, authenticators },
			new FakeRandom(0.5),
		);
		const target = dialledServer({ reconnects: 1, didConnect: true });

		expect(options.reconnectToServer?.([target], null)).toEqual({
			server: target,
			delay: 250,
		});
	});

	it("dials the first connection without waiting", () => {
		const options = connectionOptions(
			{ servers, authenticators },
			new FakeRandom(0.5),
		);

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
		expect(isPermanentDialError(cause)).toBe(true);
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
		expect(isPermanentDialError(cause)).toBe(false);
	});
});
