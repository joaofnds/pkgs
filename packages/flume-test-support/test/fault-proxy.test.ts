import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "bun:test";
import net from "node:net";
import { SystemClock } from "@joaofnds/flume";
import { FaultProxy } from "../src/fault-proxy";
import { pollUntil } from "../src/poll-until";

const clock = new SystemClock();

class EchoServer {
	private constructor(
		private readonly server: net.Server,
		readonly received: () => number,
		readonly accepted: () => number,
	) {}

	static async start(): Promise<EchoServer> {
		let bytes = 0;
		let connections = 0;
		const server = net.createServer((socket) => {
			connections += 1;
			socket.on("data", (chunk) => {
				bytes += chunk.length;
			});
			socket.on("error", () => {});
			socket.pipe(socket);
		});
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		return new EchoServer(
			server,
			() => bytes,
			() => connections,
		);
	}

	get url(): string {
		const address = this.server.address();
		if (address === null || typeof address === "string") {
			throw new Error("echo server is not listening");
		}
		return `echo://127.0.0.1:${address.port}`;
	}

	async close(): Promise<void> {
		await new Promise<void>((resolve) => this.server.close(() => resolve()));
	}
}

class Client {
	readonly closed: Promise<void>;
	private didConnect = false;

	private constructor(private readonly socket: net.Socket) {
		socket.on("error", () => {});
		socket.on("connect", () => {
			this.didConnect = true;
		});
		this.closed = new Promise((resolve) => socket.on("close", () => resolve()));
	}

	static async connect(url: string): Promise<Client> {
		const { hostname, port } = new URL(url);
		const client = new Client(net.connect(Number(port), hostname));
		await Promise.race([
			new Promise((resolve) => client.socket.once("connect", resolve)),
			client.closed,
		]);
		return client;
	}

	get connected(): boolean {
		return this.didConnect;
	}

	async echo(text: string): Promise<string> {
		return (await this.echoBytes(Buffer.from(text))).toString();
	}

	async echoBytes(bytes: Buffer): Promise<Buffer> {
		const reply = new Promise<Buffer>((resolve) =>
			this.socket.once("data", resolve),
		);
		const closed = this.closed.then(() => {
			throw new Error("connection closed before the echo");
		});
		this.socket.write(bytes);
		return Promise.race([reply, closed]);
	}

	send(text: string): void {
		this.socket.write(text);
	}

	sendLast(text: string): void {
		this.socket.end(text);
	}

	destroy(): void {
		this.socket.destroy();
	}
}

describe(FaultProxy, () => {
	let upstream: EchoServer;
	let proxy: FaultProxy;
	const clients: Client[] = [];
	const movedUpstreams: EchoServer[] = [];

	async function connect(): Promise<Client> {
		const client = await Client.connect(proxy.url);
		clients.push(client);
		return client;
	}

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
		for (const client of clients.splice(0)) client.destroy();
		proxy.close();
		await Promise.all(movedUpstreams.splice(0).map((moved) => moved.close()));
	});

	it("forwards traffic both ways", async () => {
		const client = await connect();

		expect(await client.echo("ping")).toBe("ping");
	});

	it("keeps the upstream's scheme in its url", () => {
		expect(new URL(proxy.url).protocol).toBe("echo:");
	});

	it("closes live connections when its scope ends", async () => {
		const client = await connect();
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
				const client = await connect();
				const control = await Client.connect(upstream.url);
				clients.push(control);
				const stalled = proxy.stallOn(marker);
				expect(await client.echoBytes(prefix)).toEqual(prefix);
				const before = upstream.received();
				const reply = client.echoBytes(suffix);

				const observed = await Promise.race([
					stalled.then(() => "held"),
					reply.then(() => "escaped"),
				]);
				// An independent client talks directly to the same upstream. Its
				// round trip gives any mistakenly forwarded bytes time to arrive.
				const barrier = await control.echo("barrier");
				const forwarded = upstream.received() - before;
				proxy.resume();
				const resumed = await reply;

				expect([observed, barrier, forwarded, resumed]).toEqual([
					"held",
					"barrier",
					Buffer.byteLength("barrier"),
					suffix,
				]);
			},
		);
	});

	describe("stall", () => {
		it("holds what every connection sends until resume, then forwards it, a connection opened while stalled included", async () => {
			const first = await connect();
			const second = await connect();
			const control = await Client.connect(upstream.url);
			clients.push(control);
			const before = upstream.received();

			proxy.stall();
			const accepted = upstream.accepted();
			const later = await connect();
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
			// An independent client talks directly to the same upstream. Its
			// round trip gives any mistakenly forwarded bytes time to arrive.
			await control.echo("barrier");
			const forwarded = upstream.received() - before;
			proxy.resume();

			expect([forwarded, await replies]).toEqual([
				Buffer.byteLength("barrier"),
				["one", "two", "three"],
			]);
		});
	});

	it("keeps partial marker bytes separately for every connection", async () => {
		const first = await connect();
		const second = await connect();
		const stalled = proxy.stallOn("é");
		const lead = Buffer.from([0xc3]);
		const tail = Buffer.from([0xa9]);
		expect(await first.echoBytes(lead)).toEqual(lead);
		const reply = second.echoBytes(tail);

		const shared = await Promise.race([
			reply.then(() => false),
			stalled.then(() => true),
		]);
		proxy.resume();
		await reply;

		expect(shared).toBe(false);
	});

	describe("dropRepliesAfter", () => {
		it("drops the reply to a forwarded command while an independent connection keeps working", async () => {
			const publishing = await connect();
			const control = await connect();
			const dropped = proxy.dropRepliesAfter("write");
			const outcome = publishing.echo("WRITE").catch(() => "closed");

			await dropped;
			expect(await control.echo("ping")).toBe("ping");
			proxy.sever();
			expect(await outcome).toBe("closed");
		});
	});

	describe("sever", () => {
		it("closes every live connection", async () => {
			const first = await connect();
			const second = await connect();
			await first.echo("ping");
			await second.echo("ping");

			proxy.sever();

			await Promise.all([first.closed, second.closed]);
		});

		it("forwards a connection dialled afterwards", async () => {
			await connect();
			proxy.sever();

			const client = await connect();

			expect(await client.echo("ping")).toBe("ping");
		});
	});

	describe("retarget", () => {
		it("forwards a connection dialled afterwards to its new upstream", async () => {
			const moved = await EchoServer.start();
			movedUpstreams.push(moved);
			proxy.retarget(moved.url);

			const client = await connect();
			await client.echo("ping");

			expect(moved.received()).toBe(4);
		});
	});

	describe("silence", () => {
		it("drops what a live connection sends and keeps it open", async () => {
			const silenced = await connect();
			await silenced.echo("ping");
			const before = upstream.received();

			proxy.silence();
			silenced.send("lost");
			const fresh = await connect();
			await fresh.echo("ping");

			expect([upstream.received() - before, proxy.activeConnections]).toEqual([
				4, 2,
			]);
		});

		it("forwards a connection dialled afterwards", async () => {
			await connect();
			proxy.silence();

			const client = await connect();

			expect(await client.echo("ping")).toBe("ping");
		});
	});

	describe("refuseNew", () => {
		it("reports each inbound dial even when refusing new clients", async () => {
			let dials = 0;
			using observed = await FaultProxy.start(upstream.url, () => {
				dials++;
			});
			observed.refuseNew();

			const first = await Client.connect(observed.url);
			await first.closed;
			const second = await Client.connect(observed.url);
			await second.closed;

			expect(dials).toBe(2);
		});

		it("closes a new connection while the port stays bound", async () => {
			proxy.refuseNew();

			const client = await connect();
			await client.closed;

			expect(client.connected).toBe(true);
		});

		it("leaves a live connection forwarding", async () => {
			const client = await connect();
			await client.echo("ping");

			proxy.refuseNew();

			expect(await client.echo("ping")).toBe("ping");
		});

		it("forwards new connections again after acceptNew", async () => {
			proxy.refuseNew();
			proxy.acceptNew();

			const client = await connect();

			expect(await client.echo("ping")).toBe("ping");
		});
	});

	describe("filterConnections", () => {
		const withoutDrop = (chunk: Buffer) =>
			Buffer.from(chunk.toString().replaceAll("drop", ""));

		it("forwards what its filter keeps of a request", async () => {
			proxy.filterConnections(() => ({
				request: withoutDrop,
				reply: (chunk) => chunk,
			}));
			const client = await connect();

			expect(await client.echo("keep drop")).toBe("keep ");
		});

		it("forwards what its filter keeps of a reply", async () => {
			proxy.filterConnections(() => ({
				request: (chunk) => chunk,
				reply: withoutDrop,
			}));
			const client = await connect();

			expect(await client.echo("keep drop")).toBe("keep ");
		});

		it("leaves a connection dialled before it unfiltered", async () => {
			const client = await connect();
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
			const client = await connect();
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
		});

		it("forwards nothing a held connection sends", async () => {
			proxy.holdNew();
			const client = await connect();
			const control = await Client.connect(upstream.url);
			clients.push(control);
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

			expect([
				await control.echo("barrier"),
				upstream.received() - before,
				proxy.activeConnections,
			]).toEqual(["barrier", Buffer.byteLength("barrier"), 0]);
		});

		it("forwards the next dial after acceptNew while the held one stays held", async () => {
			proxy.holdNew();
			await connect();
			await pollUntil(
				"the dial is held",
				() => proxy.connectionsHeld === 1,
				1_000,
				clock,
			);

			proxy.acceptNew();
			const client = await connect();

			expect([await client.echo("ping"), proxy.connectionsHeld]).toEqual([
				"ping",
				1,
			]);
		});
	});
});
