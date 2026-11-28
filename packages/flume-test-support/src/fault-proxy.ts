import net from "node:net";

interface Pair {
	readonly client: net.Socket;
	readonly upstream: net.Socket;
}

export class FaultProxy implements Disposable {
	private readonly server: net.Server;
	private readonly pairs = new Set<Pair>();
	private readonly buffered: Array<() => void> = [];
	private pattern?: string;
	private stalled = false;
	private refusing = false;

	private constructor(
		server: net.Server,
		private readonly scheme: string,
		private readonly upstreamHost: string,
		private readonly upstreamPort: number,
	) {
		this.server = server;
	}

	static async start(upstreamUrl: string): Promise<FaultProxy> {
		const upstream = new URL(upstreamUrl);
		if (upstream.port === "") {
			throw new Error(`fault proxy upstream has no port: ${upstreamUrl}`);
		}
		const server = net.createServer();
		const proxy = new FaultProxy(
			server,
			upstream.protocol,
			upstream.hostname,
			Number(upstream.port),
		);
		server.on("connection", (client) => proxy.connect(client));
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		return proxy;
	}

	get url(): string {
		const address = this.server.address();
		if (address === null || typeof address === "string") {
			throw new Error("fault proxy is not listening");
		}
		return `${this.scheme}//127.0.0.1:${address.port}`;
	}

	get activeConnections(): number {
		return this.pairs.size;
	}

	get isStalled(): boolean {
		return this.stalled;
	}

	// Arms the stall: the first client→server chunk carrying `pattern` stops
	// forwarding on every connection, including ones dialled after the stall.
	stallOn(pattern: string): void {
		this.pattern = pattern.toUpperCase();
		this.stalled = false;
	}

	resume(): void {
		this.pattern = undefined;
		this.stalled = false;
		const pending = this.buffered.splice(0);
		for (const flush of pending) flush();
	}

	sever(): void {
		for (const pair of [...this.pairs]) {
			pair.client.destroy();
			pair.upstream.destroy();
		}
		this.pairs.clear();
	}

	// Keeps listening but closes each new connection on arrival. Closing the
	// listener instead would free the port for anything else to bind.
	refuseNew(): void {
		this.refusing = true;
	}

	acceptNew(): void {
		this.refusing = false;
	}

	close(): void {
		this.pattern = undefined;
		this.stalled = false;
		this.buffered.length = 0;
		this.sever();
		this.server.close();
	}

	[Symbol.dispose](): void {
		this.close();
	}

	private connect(client: net.Socket): void {
		// Without these listeners a write onto a destroyed socket is an uncaught
		// exception that kills the vitest worker.
		client.on("error", () => {});
		if (this.refusing) {
			client.destroy();
			return;
		}

		const upstream = net.connect(this.upstreamPort, this.upstreamHost);
		upstream.on("error", () => {});
		const pair: Pair = { client, upstream };
		this.pairs.add(pair);

		const drop = (): void => {
			this.pairs.delete(pair);
			client.destroy();
			upstream.destroy();
		};
		client.on("close", drop);
		upstream.on("close", drop);

		client.on("data", (chunk) => this.forward(chunk, upstream, true));
		upstream.on("data", (chunk) => this.forward(chunk, client, false));
	}

	private forward(
		chunk: string | Buffer,
		destination: net.Socket,
		fromClient: boolean,
	): void {
		if (fromClient && !this.stalled && this.pattern !== undefined) {
			if (String(chunk).toUpperCase().includes(this.pattern)) {
				this.stalled = true;
			}
		}

		if (!this.stalled) {
			if (!destination.destroyed) destination.write(chunk);
			return;
		}

		this.buffered.push(() => {
			if (!destination.destroyed) destination.write(chunk);
		});
	}
}
