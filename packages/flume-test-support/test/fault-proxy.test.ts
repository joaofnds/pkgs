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
import { setTimeout as sleep } from "node:timers/promises";
import { FaultProxy } from "../src/fault-proxy";

class EchoServer {
	private constructor(private readonly server: net.Server) {}

	static async start(): Promise<EchoServer> {
		const server = net.createServer((socket) => {
			socket.on("error", () => {});
			socket.pipe(socket);
		});
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		return new EchoServer(server);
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
		const reply = new Promise<string>((resolve) =>
			this.socket.once("data", (chunk) => resolve(String(chunk))),
		);
		const closed = this.closed.then(() => {
			throw new Error("connection closed before the echo");
		});
		this.socket.write(text);
		return Promise.race([reply, closed]);
	}

	destroy(): void {
		this.socket.destroy();
	}
}

describe(FaultProxy, () => {
	let upstream: EchoServer;
	let proxy: FaultProxy;
	const clients: Client[] = [];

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

	afterEach(() => {
		for (const client of clients.splice(0)) client.destroy();
		proxy.close();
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

		await expect(client.closed).resolves.toBeUndefined();
	});

	describe("stallOn", () => {
		it("holds client traffic carrying the pattern until resume, whatever its case", async () => {
			const client = await connect();
			proxy.stallOn("ping");

			const reply = client.echo("PING");
			const heldReply = await Promise.race([
				reply,
				sleep(50).then(() => "held"),
			]);
			proxy.resume();

			expect(heldReply).toBe("held");
			expect(await reply).toBe("PING");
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

	describe("refuseNew", () => {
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
});
