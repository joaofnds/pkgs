import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "bun:test";

import { SystemClock } from "@joaofnds/flume";

import { FaultProxy } from "../src/fault-proxy";
import { pollUntil } from "../src/poll-until";
import { EchoClient } from "./echo-client";
import { EchoClients } from "./echo-clients";
import { EchoServer } from "./echo-server";
import { ROUND_TRIP_BYTES, roundTrip } from "./round-trip";
import { withoutDrop } from "./without-drop";

const PING_BYTES = 4;
const clock = new SystemClock();

describe(FaultProxy, () => {
	let upstream: EchoServer;
	let proxy: FaultProxy;
	const clients = new EchoClients();
	const movedUpstreams: EchoServer[] = [];

	beforeAll(async () => {
		upstream = await EchoServer.start();
	});

	afterAll(async () => {
		await upstream.close();
	});

	beforeEach(async () => {
		proxy = await FaultProxy.start(upstream.url);
	});

	afterEach(async () => {
		clients.destroy();
		proxy.close();
		await Promise.all(movedUpstreams.splice(0).map((moved) => moved.close()));
	});

	it("forwards traffic both ways", async () => {
		const client = await clients.connect(proxy.url);

		expect(await client.echo("ping")).toBe("ping");
	});

	it("keeps the upstream's scheme in its url", () => {
		expect(new URL(proxy.url).protocol).toBe("echo:");
	});

	it("closes live connections at the end of its scope", async () => {
		const client = await clients.connect(proxy.url);
		await client.echo("ping");

		{
			using _scope = proxy;
		}

		expect(await client.closed).toBeUndefined();
	});

	describe("stallOn", () => {
		it.each([
			{
				name: "ASCII case",
				marker: "ping",
				prefix: Buffer.from("PI"),
				suffix: Buffer.from("nG"),
			},
			{
				name: "split UTF-8 code point",
				marker: "café",
				prefix: Buffer.from([0x43, 0x41, 0x46, 0xc3]),
				suffix: Buffer.from([0xa9]),
			},
		])(
			"holds a marker across reads ($name) until the upstream receives it on resume",
			async ({ marker, prefix, suffix }) => {
				const client = await clients.connect(proxy.url);
				const control = await clients.connect(upstream.url);

				const stalled = proxy.stallOn(marker);
				await client.echoBytes(prefix);
				const before = upstream.received();

				const reply = client.echoBytes(suffix);
				const observed = await Promise.race([
					stalled.then(() => "held"),
					reply.then(() => "escaped"),
				]);
				await roundTrip(control);
				const forwarded = upstream.received() - before;
				proxy.resume();
				const resumed = await reply;

				expect({ observed, forwarded, resumed }).toEqual({
					observed: "held",
					forwarded: ROUND_TRIP_BYTES,
					resumed: suffix,
				});
			},
		);

		it("keeps partial marker bytes separately for every connection", async () => {
			const first = await clients.connect(proxy.url);
			const second = await clients.connect(proxy.url);
			const stalled = proxy.stallOn("é");
			await first.echoBytes(Buffer.from([0xc3]));

			const reply = second.echoBytes(Buffer.from([0xa9]));
			const shared = await Promise.race([
				reply.then(() => false),
				stalled.then(() => true),
			]);
			proxy.resume();
			await reply;

			expect(shared).toBe(false);
		});

		describe("when traffic is already held", () => {
			it("holds what a connection sends before the marker too", async () => {
				const client = await clients.connect(proxy.url);
				const control = await clients.connect(upstream.url);
				const firstHeld = proxy.stallOn("first");
				client.send("first");
				await firstHeld;
				const before = upstream.received();

				const lastHeld = proxy.stallOn("last");
				client.send("next");
				client.send("last");
				await lastHeld;
				await roundTrip(control);

				expect(upstream.received() - before).toBe(ROUND_TRIP_BYTES);
			});
		});
	});

	describe("stall", () => {
		it("holds what every connection sends until resume, then forwards it, a connection opened while stalled included", async () => {
			const first = await clients.connect(proxy.url);
			const second = await clients.connect(proxy.url);
			const control = await clients.connect(upstream.url);
			const before = upstream.received();

			proxy.stall();
			const accepted = upstream.accepted();
			const later = await clients.connect(proxy.url);
			await pollUntil(
				"the proxy dials upstream for the connection opened while stalled",
				() => upstream.accepted() > accepted,
				1_000,
				clock,
			);
			const replies = Promise.all([
				first.echo("one"),
				second.echo("two"),
				later.echo("three"),
			]);
			await roundTrip(control);
			const forwarded = upstream.received() - before;
			proxy.resume();

			expect([forwarded, await replies]).toEqual([
				ROUND_TRIP_BYTES,
				["one", "two", "three"],
			]);
		});
	});

	describe("dropRepliesAfter", () => {
		it("drops the reply to a forwarded command", async () => {
			const publishing = await clients.connect(proxy.url);
			const dropped = proxy.dropRepliesAfter("write");

			const outcome = publishing.echo("WRITE").catch(() => "closed");
			await dropped;
			proxy.sever();

			expect(await outcome).toBe("closed");
		});

		it("keeps the replies to every other connection", async () => {
			const publishing = await clients.connect(proxy.url);
			const other = await clients.connect(proxy.url);
			const dropped = proxy.dropRepliesAfter("write");

			publishing.send("WRITE");
			await dropped;

			expect(await other.echo("ping")).toBe("ping");
		});
	});

	describe("holdRepliesAfter", () => {
		it("holds the reply to a forwarded command until resume", async () => {
			const reading = await clients.connect(proxy.url);
			const other = await clients.connect(proxy.url);
			const held = proxy.holdRepliesAfter("read");
			const replies: string[] = [];

			const answered = reading
				.echo("READ")
				.then((reply) => replies.push(reply));
			await held;
			await other.echo("ping");
			const whileHeld = Array.from(replies);
			proxy.resume();
			await answered;

			expect({ whileHeld, replies }).toEqual({
				whileHeld: [],
				replies: ["READ"],
			});
		});

		describe("when the connection is filtered", () => {
			it("holds what the filter leaves of the reply", async () => {
				proxy.filterConnections(() => ({
					request: (chunk) => chunk,
					reply: () => Buffer.from("seen"),
				}));
				const reading = await clients.connect(proxy.url);
				const held = proxy.holdRepliesAfter("read");

				const answered = reading.echo("READ");
				await held;
				proxy.resume();

				expect(await answered).toBe("seen");
			});
		});
	});

	describe("sever", () => {
		it("closes every live connection", async () => {
			const first = await clients.connect(proxy.url);
			const second = await clients.connect(proxy.url);
			await first.echo("ping");
			await second.echo("ping");

			proxy.sever();

			await Promise.all([first.closed, second.closed]);

			expect(proxy.activeConnections).toBe(0);
		});

		it("forwards a connection dialled afterwards", async () => {
			await clients.connect(proxy.url);
			proxy.sever();

			const client = await clients.connect(proxy.url);

			expect(await client.echo("ping")).toBe("ping");
		});
	});

	describe("retarget", () => {
		it("forwards a connection dialled afterwards to its new upstream", async () => {
			const moved = await EchoServer.start();
			movedUpstreams.push(moved);
			proxy.retarget(moved.url);

			const client = await clients.connect(proxy.url);
			await client.echo("ping");

			expect(moved.received()).toBe(PING_BYTES);
		});
	});

	describe("silence", () => {
		it("drops what a live connection sends and keeps it open", async () => {
			const silenced = await clients.connect(proxy.url);
			await silenced.echo("ping");
			const before = upstream.received();

			proxy.silence();
			silenced.send("lost");
			const fresh = await clients.connect(proxy.url);
			await fresh.echo("ping");

			expect({
				forwarded: upstream.received() - before,
				activeConnections: proxy.activeConnections,
			}).toEqual({ forwarded: PING_BYTES, activeConnections: 2 });
		});

		it("forwards a connection dialled afterwards", async () => {
			await clients.connect(proxy.url);
			proxy.silence();

			const client = await clients.connect(proxy.url);

			expect(await client.echo("ping")).toBe("ping");
		});
	});

	describe("stopReadingAfter", () => {
		it("leaves unread what the connection sends after the pattern", async () => {
			const stopped = await clients.connect(proxy.url);
			const other = await clients.connect(proxy.url);
			const stopping = proxy.stopReadingAfter("last");
			await stopped.echo("last");
			await stopping;
			const before = upstream.received();

			stopped.send("lost");
			await other.echo("ping");

			expect(upstream.received() - before).toBe(PING_BYTES);
		});
	});

	describe("endAfter", () => {
		it("keeps a connection that still has something to send, even when a reply comes late", async () => {
			const ending = await clients.connect(proxy.url);
			const other = await clients.connect(proxy.url);
			const ended = proxy.endAfter("last");

			ending.send("last".padEnd(8_000_000));
			await ended;
			await ending.ended;
			await other.echo("ping");

			expect(proxy.activeConnections).toBe(2);
		});
	});

	describe("refuseNew", () => {
		it("closes a new connection while the port stays bound", async () => {
			proxy.refuseNew();

			const client = await clients.connect(proxy.url);

			expect(await client.closed).toBeUndefined();
		});

		it("leaves a live connection forwarding", async () => {
			const client = await clients.connect(proxy.url);
			await client.echo("ping");

			proxy.refuseNew();

			expect(await client.echo("ping")).toBe("ping");
		});

		it("forwards new connections again after acceptNew", async () => {
			proxy.refuseNew();
			proxy.acceptNew();

			const client = await clients.connect(proxy.url);

			expect(await client.echo("ping")).toBe("ping");
		});

		describe("when refusing new clients", () => {
			it("reports each inbound dial", async () => {
				let dials = 0;
				using observed = await FaultProxy.start(upstream.url, () => {
					dials++;
				});
				observed.refuseNew();

				const first = await EchoClient.connect(observed.url);
				await first.closed;
				const second = await EchoClient.connect(observed.url);
				await second.closed;

				expect(dials).toBe(2);
			});
		});
	});

	describe("filterConnections", () => {
		it("forwards what its filter keeps of a request", async () => {
			proxy.filterConnections(() => ({
				request: withoutDrop,
				reply: (chunk) => chunk,
			}));
			const client = await clients.connect(proxy.url);

			expect(await client.echo("keep drop")).toBe("keep ");
		});

		it("forwards what its filter keeps of a reply", async () => {
			proxy.filterConnections(() => ({
				request: (chunk) => chunk,
				reply: withoutDrop,
			}));
			const client = await clients.connect(proxy.url);

			expect(await client.echo("keep drop")).toBe("keep ");
		});

		it("leaves a connection dialled before it unfiltered", async () => {
			const client = await clients.connect(proxy.url);
			await client.echo("ping");

			proxy.filterConnections(() => ({
				request: withoutDrop,
				reply: withoutDrop,
			}));

			expect(await client.echo("keep drop")).toBe("keep drop");
		});
	});

	describe("holdNew", () => {
		it("counts a held connection until the client closes it", async () => {
			proxy.holdNew();
			const client = await clients.connect(proxy.url);
			await pollUntil(
				"the dial is held",
				() => proxy.connectionsHeld === 1,
				1_000,
				clock,
			);

			client.destroy();

			await pollUntil(
				"the held dial is released",
				() => proxy.connectionsHeld === 0,
				1_000,
				clock,
			);

			expect(proxy.connectionsHeld).toBe(0);
		});

		it("forwards nothing a held connection sends", async () => {
			proxy.holdNew();
			const client = await clients.connect(proxy.url);
			const control = await clients.connect(upstream.url);
			await pollUntil(
				"the dial is held",
				() => proxy.connectionsHeld === 1,
				1_000,
				clock,
			);
			const before = upstream.received();

			client.sendLast("ping");
			await pollUntil(
				"the proxy reads the held connection to its end",
				() => proxy.connectionsHeld === 0,
				1_000,
				clock,
			);

			await roundTrip(control);

			expect([upstream.received() - before, proxy.activeConnections]).toEqual([
				ROUND_TRIP_BYTES,
				0,
			]);
		});

		it("forwards the next dial after acceptNew while the held one stays held", async () => {
			proxy.holdNew();
			await clients.connect(proxy.url);
			await pollUntil(
				"the dial is held",
				() => proxy.connectionsHeld === 1,
				1_000,
				clock,
			);

			proxy.acceptNew();
			const client = await clients.connect(proxy.url);

			expect([await client.echo("ping"), proxy.connectionsHeld]).toEqual([
				"ping",
				1,
			]);
		});
	});
});
