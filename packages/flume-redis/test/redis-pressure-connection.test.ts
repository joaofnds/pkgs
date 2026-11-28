import { describe, expect, it } from "bun:test";
import { ConsumerBindingError } from "@joaofnds/flume";
import { FaultProxy } from "@joaofnds/flume-test-support";
import { createWriteClient } from "../src/clients";
import { RedisCommandRefused } from "../src/redis-command-refused";
import { RedisPressureConnection } from "../src/redis-pressure-connection";
import { REDIS_URL } from "./support/harness";

function commandMarker(...args: string[]): string {
	return [
		`*${args.length}`,
		...args.flatMap((arg) => [`$${Buffer.byteLength(arg)}`, arg]),
		"",
	].join("\r\n");
}

async function serverRunId() {
	const client = createWriteClient({
		url: REDIS_URL,
		socket: { reconnectStrategy: false },
	});
	await client.connect();
	try {
		const info = await client.info("server");
		const id = /^run_id:([a-f0-9]{40})\r?$/m.exec(info)?.[1];
		if (!id) throw new Error("Redis test server did not report its run ID");

		return id;
	} finally {
		client.destroy();
	}
}

describe("RedisPressureConnection", () => {
	it("uses one verified socket for concurrent commands", async () => {
		let dials = 0;
		using proxy = await FaultProxy.start(REDIS_URL, () => dials++);
		await using session = new RedisPressureConnection(await serverRunId(), {
			url: proxy.url,
		});

		const replies = await Promise.all([
			session.sendCommand(["ECHO", "one"]),
			session.sendCommand(["ECHO", "two"]),
		]);

		expect(replies).toEqual(["one", "two"]);
		expect(dials).toBe(1);
	});

	it("holds at most sixteen requests during registration and admits another after they finish", async () => {
		using proxy = await FaultProxy.start(REDIS_URL);
		await using session = new RedisPressureConnection(await serverRunId(), {
			url: proxy.url,
		});
		const held = proxy.stallOn(commandMarker("INFO", "server"));
		const admitted = Promise.all(
			Array.from({ length: 16 }, () => session.sendCommand(["PING"])),
		);
		await held;
		const seventeenth = session
			.sendCommand(["PING"])
			.catch((cause: unknown) => cause);
		const nextTurn = new Promise<string>((resolve) =>
			setImmediate(() => resolve("still queued")),
		);
		const overflow = await Promise.race([seventeenth, nextTurn]);
		proxy.resume();

		expect(await admitted).toEqual(Array(16).fill("PONG"));
		expect(overflow).toBeInstanceOf(RedisCommandRefused);
		expect(await session.sendCommand(["PING"])).toBe("PONG");
	});

	it("refuses every command when the endpoint reports a different run ID", async () => {
		const actual = await serverRunId();
		const elsewhere = (actual[0] === "0" ? "1" : "0") + actual.slice(1);
		const key = `pressure-test:${crypto.randomUUID()}`;
		await using session = new RedisPressureConnection(elsewhere, {
			url: REDIS_URL,
		});
		await using observer = new RedisPressureConnection(actual, {
			url: REDIS_URL,
		});

		await expect(
			session.sendCommand(["SET", key, "unexpected", "PX", "2000"]),
		).rejects.toBeInstanceOf(ConsumerBindingError);
		await expect(session.sendCommand(["PING"])).rejects.toBeInstanceOf(
			ConsumerBindingError,
		);

		expect(await observer.sendCommand(["GET", key])).toBeNull();
	});

	it("rejects a buffered command and subsequent commands after the verified socket is lost", async () => {
		let dials = 0;
		using proxy = await FaultProxy.start(REDIS_URL, () => dials++);
		await using session = new RedisPressureConnection(await serverRunId(), {
			url: proxy.url,
		});
		expect(await session.sendCommand(["PING"])).toBe("PONG");
		const held = proxy.stallOn(commandMarker("ECHO", "held"));
		const buffered = session.sendCommand(["ECHO", "held"]);
		void buffered.catch(() => {});
		await held;

		proxy.sever();
		await expect(buffered).rejects.toThrow();
		proxy.resume();

		await expect(session.sendCommand(["ECHO", "late"])).rejects.toBeInstanceOf(
			RedisCommandRefused,
		);
		expect(dials).toBe(1);
	});

	it.each([
		[
			"INFO server",
			commandMarker("INFO", "server"),
			"Redis pressure registration deadline elapsed",
		],
		[
			"ECHO test",
			commandMarker("ECHO", "test"),
			"Redis command deadline elapsed",
		],
	])(
		"retires the socket when %s has no reply before the deadline",
		async (_label, marker, expected) => {
			let dials = 0;
			using proxy = await FaultProxy.start(REDIS_URL, () => dials++);
			await using session = new RedisPressureConnection(await serverRunId(), {
				url: proxy.url,
				timeoutMs: 500,
			});
			const dropped = proxy.dropRepliesAfter(marker);

			const result = session.sendCommand(["ECHO", "test"]);
			void result.catch(() => {});
			await dropped;
			await expect(result).rejects.toThrow(expected);
			proxy.resume();

			await expect(session.sendCommand(["PING"])).rejects.toThrow();
			expect(dials).toBe(1);
		},
	);

	it.each([
		'{"disableOfflineQueue":false}',
		'{"socket":{"reconnectStrategy":10}}',
	])(
		"refuses options that would allow reconnection or replay (%s)",
		(options) => {
			expect(
				() => new RedisPressureConnection("a".repeat(40), JSON.parse(options)),
			).toThrow(ConsumerBindingError);
		},
	);
});
