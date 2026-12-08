import { describe, expect, it } from "bun:test";
import { HalfOpenRedisConnections } from "../src/half-open-redis-connections";
import { UnnamedConnectionError } from "../src/unnamed-connection-error";

function command(...args: string[]): Buffer {
	const bulks = args.map((arg) => `$${Buffer.byteLength(arg)}\r\n${arg}\r\n`);
	return Buffer.from(`*${args.length}\r\n${bulks.join("")}`);
}

const REPLY = Buffer.from("+OK\r\n");

function named(connections: HalfOpenRedisConnections, name: string) {
	const connection = connections.filter();
	connection.request(command("CLIENT", "SETNAME", name));
	return connection;
}

describe(HalfOpenRedisConnections, () => {
	it("forwards every command and reply of a connection none silenced", () => {
		const connection = new HalfOpenRedisConnections().filter();
		const requests = Buffer.concat([
			command("CLIENT", "SETNAME", "flume:a:control"),
			command("PING"),
		]);

		expect([connection.request(requests), connection.reply(REPLY)]).toEqual([
			requests,
			REPLY,
		]);
	});

	it("passes nothing either way on the connection it silences", () => {
		const connections = new HalfOpenRedisConnections();
		const connection = named(connections, "flume:a:control");

		const silenced = connections.silence((name) => name.endsWith(":control"));

		expect([
			silenced,
			connection.request(command("PING")).length,
			connection.reply(REPLY).length,
		]).toEqual(["flume:a:control", 0, 0]);
	});

	it("forwards both ways on the connections it did not silence", () => {
		const connections = new HalfOpenRedisConnections();
		named(connections, "flume:a:control");
		const publishing = named(connections, "flume:a:publish");

		connections.silence((name) => name.endsWith(":control"));

		expect([
			publishing.request(command("PING")),
			publishing.reply(REPLY),
		]).toEqual([command("PING"), REPLY]);
	});

	it("forwards both ways on a connection dialled again under the silenced name", () => {
		const connections = new HalfOpenRedisConnections();
		named(connections, "flume:a:control");
		connections.silence((name) => name.endsWith(":control"));

		const redialled = named(connections, "flume:a:control");

		expect([
			redialled.request(command("PING")),
			redialled.reply(REPLY),
		]).toEqual([command("PING"), REPLY]);
	});

	describe("when no connection's name matches", () => {
		it("refuses to silence any", () => {
			const connections = new HalfOpenRedisConnections();
			named(connections, "flume:a:publish");

			expect(() =>
				connections.silence((name) => name.endsWith(":control")),
			).toThrow(UnnamedConnectionError);
		});
	});
});
