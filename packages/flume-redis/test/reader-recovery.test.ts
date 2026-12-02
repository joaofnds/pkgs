import { describe, expect, test } from "bun:test";
import net from "node:net";
import { ReplacementError } from "@joaofnds/flume";
import { uniqueTopic, waitFor } from "@joaofnds/flume-tck";
import { FaultProxy } from "@joaofnds/flume-test-support";
import { ReadClient } from "../src/clients";
import { commandFailure } from "../src/errors";
import { RedisReaderRecovery } from "../src/redis-reader-recovery";
import { RedisSockets } from "../src/redis-sockets";
import { BrokerHarness, REDIS_URL } from "./support/harness";

const fast = { initialMs: 4, maximumMs: 4 };
const READY_WITHIN_MS = 5000;

describe("RedisReaderRecovery", () => {
	test.each([
		["inherited curve", {}, 500],
		["initial interval override", { initialMs: 3000 }, 1500],
	] as const)(
		"opens a reader against the intact provisioned group with the %s",
		async (_name, options, minimumDelay) => {
			await using fixture = await BrokerHarness.start();
			const stream = uniqueTopic();
			const group = uniqueTopic();
			await fixture.maint.xGroupCreate(stream, group, "0", { MKSTREAM: true });
			const recovery = new RedisReaderRecovery(
				{ url: REDIS_URL },
				options,
				READY_WITHIN_MS,
			);
			let installed: { reader: ReadClient; sockets: RedisSockets } | undefined;
			try {
				const began = performance.now();
				await recovery.recover(
					stream,
					group,
					new AbortController().signal,
					(reader, sockets) => {
						installed = { reader, sockets };
					},
				);

				expect(performance.now() - began).toBeGreaterThanOrEqual(minimumDelay);
				expect(await installed?.reader.ping()).toBe("PONG");
				expect(
					await fixture.maint.xPendingRange(stream, group, "-", "+", 1),
				).toEqual([]);
			} finally {
				installed?.reader.destroy();
				await installed?.sockets.close();
				await fixture.maint.del(stream);
			}
		},
	);

	test("refuses a missing group without recreating it", async () => {
		await using fixture = await BrokerHarness.start();
		const stream = uniqueTopic();
		const group = uniqueTopic();
		await fixture.maint.xAdd(stream, "*", { data: "retained" });
		const recovery = new RedisReaderRecovery(
			{ url: REDIS_URL },
			fast,
			READY_WITHIN_MS,
		);
		try {
			const error = await recovery
				.recover(stream, group, new AbortController().signal, () => {})
				.catch((error) => error);
			expect(commandFailure(error)).toBe("missing-topology");
			expect(await fixture.maint.xInfoGroups(stream)).toEqual([]);
			expect(await fixture.maint.xLen(stream)).toBe(1);
		} finally {
			await fixture.maint.del(stream);
		}
	});

	test("spends five actual dials per subscription and ten in total when simultaneous group checks lose their replies", async () => {
		let accepts = 0;
		const attempts = new Map<string, number>();
		const sockets = new Set<net.Socket>();
		const endpoint = new URL(REDIS_URL);
		const server = net.createServer((socket) => {
			accepts++;
			const redis = net.connect(Number(endpoint.port), endpoint.hostname);
			sockets.add(socket);
			sockets.add(redis);
			socket.on("close", () => {
				sockets.delete(socket);
				redis.destroy();
			});
			redis.on("close", () => {
				sockets.delete(redis);
				socket.destroy();
			});
			socket.on("error", () => redis.destroy());
			redis.on("error", () => socket.destroy());
			redis.pipe(socket);
			let request = "";
			socket.on("data", (chunk: Buffer) => {
				request = (request + chunk.toString()).slice(-1024);
				const group = /\r\n(orders|invoices)\r\n/.exec(request)?.[1];
				if (!group) {
					redis.write(chunk);
					return;
				}
				attempts.set(group, (attempts.get(group) ?? 0) + 1);
				socket.destroy();
			});
		});
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		try {
			const { port } = server.address() as net.AddressInfo;
			const recovery = new RedisReaderRecovery(
				{ url: `redis://127.0.0.1:${port}` },
				fast,
				READY_WITHIN_MS,
			);
			const installed: string[] = [];
			const run = (group: string) =>
				recovery
					.recover("stream", group, new AbortController().signal, () => {
						installed.push(group);
					})
					.catch((error) => error);
			const errors = await Promise.all([run("orders"), run("invoices")]);

			expect(errors.map((error) => (error as ReplacementError).reason)).toEqual(
				["exhausted", "exhausted"],
			);
			expect(accepts).toBe(10);
			expect(Object.fromEntries(attempts)).toEqual({ orders: 5, invoices: 5 });
			expect(installed).toEqual([]);
		} finally {
			for (const socket of sockets) socket.destroy();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});

	test("stops after five real TCP dials when every peer closes before the Redis handshake", async () => {
		let accepted = 0;
		let active = 0;
		let peak = 0;
		await using server = net.createServer((socket) => {
			accepted++;
			peak = Math.max(peak, ++active);
			socket.once("close", () => active--);
			socket.destroy();
		});
		await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
		const { port } = server.address() as net.AddressInfo;
		const recovery = new RedisReaderRecovery(
			{ url: `redis://127.0.0.1:${port}` },
			fast,
			READY_WITHIN_MS,
		);
		let installed = false;
		let retired = 0;
		await expect(
			recovery.recover(
				"stream",
				"orders",
				new AbortController().signal,
				() => {
					installed = true;
				},
				{ onAttemptFailed: () => retired++ },
			),
		).rejects.toMatchObject({ reason: "exhausted" });
		expect(accepted).toBe(5);
		expect(retired).toBe(5);
		expect(peak).toBe(1);
		expect(installed).toBe(false);
		await waitFor(() => active === 0);
	});

	test("cancels a stalled real bind and drops the candidate socket before a sibling resumes", async () => {
		await using fixture = await BrokerHarness.start();
		using proxy = await FaultProxy.start(REDIS_URL);
		const stream = uniqueTopic();
		const group = uniqueTopic();
		await fixture.maint.xGroupCreate(stream, group, "0", { MKSTREAM: true });
		const sibling = uniqueTopic();
		await fixture.maint.xGroupCreate(stream, sibling, "0");
		const stop = new AbortController();
		const recovery = new RedisReaderRecovery(
			{ url: proxy.url },
			{ ...fast, concurrency: 1 },
			READY_WITHIN_MS,
		);
		const installed: string[] = [];
		let bound: { reader: ReadClient; sockets: RedisSockets } | undefined;
		try {
			proxy.stallOn("XPENDING");
			const attempt = recovery
				.recover(stream, group, stop.signal, () => {
					installed.push("stopped");
				})
				.catch((error) => error);
			await waitFor(() => proxy.isStalled);
			const next = recovery.recover(
				stream,
				sibling,
				new AbortController().signal,
				(reader, sockets) => {
					bound = { reader, sockets };
					installed.push(sibling);
				},
			);
			expect(proxy.activeConnections).toBe(1);
			stop.abort();
			expect(((await attempt) as ReplacementError).reason).toBe("stopped");
			proxy.resume();
			await next;

			expect(await bound?.reader.ping()).toBe("PONG");
			expect(installed).toEqual([sibling]);
			await waitFor(() => proxy.activeConnections === 1);
		} finally {
			stop.abort();
			bound?.reader.destroy();
			await bound?.sockets.close();
			await fixture.maint.del(stream);
		}
	});

	test("retires a timed-out TLS handshake and starts the next real dial", async () => {
		const attempts: number[] = [];
		const sockets = new Set<net.Socket>();
		const stop = new AbortController();
		const server = net.createServer((socket) => {
			attempts.push(performance.now());
			sockets.add(socket);
			socket.on("error", () => {});
			socket.on("close", () => sockets.delete(socket));
			socket.resume();
			if (attempts.length === 2) stop.abort();
		});
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		try {
			const { port } = server.address() as net.AddressInfo;
			const recovery = new RedisReaderRecovery(
				{ socket: { host: "127.0.0.1", port, tls: true } },
				{ ...fast, attemptTimeoutMs: 250, episodeTimeoutMs: 2000 },
				READY_WITHIN_MS,
			);
			const installed: string[] = [];
			const error = await recovery
				.recover("stream", "group", stop.signal, () => {
					installed.push("late");
				})
				.catch((error) => error);

			expect((error as ReplacementError).reason).toBe("stopped");
			expect(attempts.length).toBe(2);
			expect(installed).toEqual([]);
			await waitFor(() => sockets.size === 0);
		} finally {
			stop.abort();
			for (const socket of sockets) socket.destroy();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});

	test("keeps a timed-out DNS lookup charged until its resolver calls back", async () => {
		const lookups: Array<() => void> = [];
		const lookup: net.LookupFunction = (_host, _options, done) => {
			lookups.push(() => done(new Error("revoked"), "", 4));
		};
		const recovery = new RedisReaderRecovery(
			{ socket: { host: "held.invalid", port: 1, lookup } },
			{
				...fast,
				concurrency: 1,
				attemptTimeoutMs: 250,
				episodeTimeoutMs: 1000,
			},
			READY_WITHIN_MS,
		);
		const installed: string[] = [];
		const stop = new AbortController();
		try {
			const error = await recovery
				.recover("stream", "group", stop.signal, () => {
					installed.push("late");
				})
				.catch((error) => error);
			expect((error as ReplacementError).reason).toBe("episode-timeout");
			expect(lookups.length).toBe(1);
			const sibling = recovery
				.recover("stream", "sibling", stop.signal, () => {
					installed.push("sibling");
				})
				.catch((error) => error);
			lookups[0]();
			await waitFor(() => lookups.length === 2);
			stop.abort();

			expect(((await sibling) as ReplacementError).reason).toBe("stopped");
			expect(installed).toEqual([]);
		} finally {
			stop.abort();
			lookups.at(-1)?.();
		}
	});
});
