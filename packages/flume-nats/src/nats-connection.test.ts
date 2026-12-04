import { describe, expect, it } from "bun:test";
import { FakeRandom } from "@joaofnds/flume/testing";
import { Server, ServerInfo } from "@nats-io/transport-node";
import { connectionOptions } from "./nats-connection";

const servers = ["nats://127.0.0.1:4222"];

function server(props: { reconnects: number; didConnect: boolean }): Server {
	return {
		hostname: "127.0.0.1",
		port: 4222,
		listen: "127.0.0.1:4222",
		src: "nats://127.0.0.1:4222",
		tlsName: "",
		reconnects: props.reconnects,
		lastConnect: 0,
		gossiped: false,
		didConnect: props.didConnect,
	};
}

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
		const options = connectionOptions({ servers }, new FakeRandom());

		expect(options.maxReconnectAttempts).toBe(-1);
	});

	it("keeps reconnecting after repeated authorization errors", () => {
		const options = connectionOptions({ servers }, new FakeRandom());

		expect(options.ignoreAuthErrorAbort).toBe(true);
	});

	it("pings every 10 seconds and gives the server two unanswered pings", () => {
		const options = connectionOptions({ servers }, new FakeRandom());

		expect(options).toMatchObject({ pingInterval: 10_000, maxPingOut: 2 });
	});

	it.each([
		{ reconnects: 0, delay: 125 },
		{ reconnects: 3, delay: 1_000 },
		{ reconnects: 40, delay: 5_000 },
	])(
		"waits $delay ms and nothing more before redialling a server after $reconnects failed attempts",
		({ reconnects, delay }) => {
			const options = connectionOptions({ servers }, new FakeRandom(0.5));
			const target = server({ reconnects, didConnect: true });

			expect([
				options.reconnectDelayHandler?.(),
				options.reconnectToServer?.([target], lastInfo),
			]).toEqual([0, { server: target, delay }]);
		},
	);

	it("waits before redialling after a failed redial that left the client no server information", () => {
		const options = connectionOptions({ servers }, new FakeRandom(0.5));
		const target = server({ reconnects: 1, didConnect: true });

		expect(options.reconnectToServer?.([target], null)).toEqual({
			server: target,
			delay: 250,
		});
	});

	it("dials the first connection without waiting", () => {
		const options = connectionOptions({ servers }, new FakeRandom(0.5));

		expect(
			options.reconnectToServer?.(
				[server({ reconnects: 0, didConnect: false })],
				null,
			),
		).toBeNull();
	});
});
