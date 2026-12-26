import { describe, expect, it } from "bun:test";

import { HalfOpenRedisConnections } from "../src/half-open-redis-connections";
import { UnnamedConnectionError } from "../src/unnamed-connection-error";
import { namedConnection } from "./named-connection";
import { redisRequest } from "./redis-request";

const REPLY = Buffer.from("+OK\r\n");

describe(HalfOpenRedisConnections, () => {
	it("forwards every command and reply of a connection none silenced", () => {
		const connection = new HalfOpenRedisConnections().filter();
		const requests = Buffer.concat([
			redisRequest("CLIENT", "SETNAME", "flume:a:control"),
			redisRequest("PING"),
		]);

		expect([connection.request(requests), connection.reply(REPLY)]).toEqual([
			requests,
			REPLY,
		]);
	});

	it("passes nothing either way on the connection it silences", () => {
		const connections = new HalfOpenRedisConnections();
		const connection = namedConnection(connections, "flume:a:control");

		const silenced = connections.silence((name) => name.endsWith(":control"));

		expect({
			silenced,
			requestBytes: connection.request(redisRequest("PING")).length,
			replyBytes: connection.reply(REPLY).length,
		}).toEqual({
			silenced: "flume:a:control",
			requestBytes: 0,
			replyBytes: 0,
		});
	});

	it("forwards both ways on the connections it did not silence", () => {
		const connections = new HalfOpenRedisConnections();
		namedConnection(connections, "flume:a:control");
		const publishing = namedConnection(connections, "flume:a:publish");

		connections.silence((name) => name.endsWith(":control"));

		expect([
			publishing.request(redisRequest("PING")),
			publishing.reply(REPLY),
		]).toEqual([redisRequest("PING"), REPLY]);
	});

	it("forwards both ways on a connection dialled again under the silenced name", () => {
		const connections = new HalfOpenRedisConnections();
		namedConnection(connections, "flume:a:control");
		connections.silence((name) => name.endsWith(":control"));

		const redialled = namedConnection(connections, "flume:a:control");

		expect([
			redialled.request(redisRequest("PING")),
			redialled.reply(REPLY),
		]).toEqual([redisRequest("PING"), REPLY]);
	});

	describe("when no connection's name matches", () => {
		it("refuses to silence any", () => {
			const connections = new HalfOpenRedisConnections();
			namedConnection(connections, "flume:a:publish");

			expect(() =>
				connections.silence((name) => name.endsWith(":control")),
			).toThrow(UnnamedConnectionError);
		});
	});
});
