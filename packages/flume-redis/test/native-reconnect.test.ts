import { describe, expect, test } from "bun:test";
import net from "node:net";
import { waitFor } from "@joaofnds/flume-tck";
import { createReadClient } from "../src/clients";
import { resolveOptions } from "../src/options";
import { testCommandLane } from "./support/command-lane";
import {
	BrokerHarness,
	disconnectedOptions,
	REDIS_URL,
} from "./support/harness";

describe("Redis native reconnect", () => {
	test.each(["inherited", "callback"] as const)(
		"makes one eager dial after a ready socket dies and waits before its next dial under the %s policy",
		async (policy) => {
			const dials: number[] = [];
			const decisions: number[] = [];
			const sockets = new Set<net.Socket>();
			let first: net.Socket | undefined;
			const server = net.createServer((socket) => {
				dials.push(performance.now());
				sockets.add(socket);
				socket.on("close", () => sockets.delete(socket));
				socket.on("error", () => {});
				if (dials.length === 1) {
					first = socket;
					const endpoint = new URL(REDIS_URL);
					const redis = net.connect(Number(endpoint.port), endpoint.hostname);
					sockets.add(redis);
					redis.on("error", () => socket.destroy());
					redis.on("close", () => {
						sockets.delete(redis);
						socket.destroy();
					});
					socket.on("close", () => redis.destroy());
					socket.pipe(redis).pipe(socket);
				} else {
					socket.once("data", () => socket.destroy());
				}
			});
			await new Promise<void>((resolve) =>
				server.listen(0, "127.0.0.1", resolve),
			);
			const { port } = server.address() as net.AddressInfo;
			const reconnectStrategy =
				policy === "inherited"
					? undefined
					: (retries: number) => {
							decisions.push(retries);
							if (retries === 0) return 4000;
							return retries === 1 ? 250 : false;
						};
			const options = resolveOptions({
				...disconnectedOptions(),
				redis: {
					url: `redis://127.0.0.1:${port}`,
					socket: { reconnectStrategy },
				},
			});
			const client = createReadClient(options.redis);
			const ended = new Promise<void>((resolve) =>
				client.once("terminated", () => resolve()),
			);
			try {
				await client.connect();
				expect(await client.ping()).toBe("PONG");
				const disconnected = performance.now();
				first?.destroy();
				await waitFor(() => dials.length >= 3);

				expect(dials[1] - disconnected).toBeLessThan(2000);
				expect(dials[2] - dials[1]).toBeGreaterThanOrEqual(
					policy === "inherited" ? 99 : 249,
				);
				if (policy === "callback") {
					await ended;
					expect(decisions).toEqual([0, 1, 2]);
					expect(dials.length).toBe(3);
				}
			} finally {
				client.destroy();
				for (const socket of sockets) socket.destroy();
				await new Promise<void>((resolve) => server.close(() => resolve()));
			}
		},
	);
});

test("keeps one resolver request per ready Redis handle through repeated native dial timeouts", async () => {
	await using fixture = await BrokerHarness.start();
	const name = crypto.randomUUID();
	let hold = false;
	const pending: Array<() => void> = [];
	const decisions: Error[] = [];
	const lane = testCommandLane(
		resolveOptions({
			...disconnectedOptions(),
			redis: {
				name,
				socket: {
					host: "db.local",
					port: Number(new URL(REDIS_URL).port),
					connectTimeout: 40,
					lookup(_host, options, done) {
						if (hold) {
							pending.push(() => done(new Error("revoked"), "", 4));
							return;
						}
						if (options.all) done(null, [{ address: "127.0.0.1", family: 4 }]);
						else done(null, "127.0.0.1", 4);
					},
					reconnectStrategy(_retries, cause) {
						decisions.push(cause);
						return 25;
					},
				},
			},
		}).redis,
		1,
		1000,
	);
	try {
		await lane.open(new AbortController().signal);
		expect(await lane.run((writer) => writer.ping())).toBe("PONG");
		hold = true;
		expect(await fixture.killNamedClients(name)).toBe(1);
		await waitFor(() => decisions.length >= 4, { timeout: 2600 });
		expect(pending).toHaveLength(1);
		expect(decisions).toContainEqual(
			expect.objectContaining({ code: "EAI_AGAIN" }),
		);
		hold = false;
		pending.shift()?.();
		await waitFor(() => lane.client.isReady);
		await lane.registration.verify();
		expect(await lane.run((writer) => writer.ping())).toBe("PONG");
	} finally {
		hold = false;
		for (const release of pending) release();
		await lane.close();
	}
});
