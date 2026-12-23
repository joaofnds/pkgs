import net from "node:net";
import { ConnectionPair } from "./connection-pair";
import { RequestMarker } from "./request-marker";

/** Returns, for each chunk one connection carries, the bytes to forward. */
export interface ConnectionFilter {
	request(chunk: Buffer): Buffer;
	reply(chunk: Buffer): Buffer;
}

interface Upstream {
	readonly scheme: string;
	readonly host: string;
	readonly port: number;
}

type Arrival = "forward" | "refuse" | "hold";

export class FaultProxy implements Disposable {
	private readonly pairs = new Set<ConnectionPair>();
	private readonly held = new Set<net.Socket>();
	private readonly lingered = new Set<net.Socket>();
	private readonly buffered: (() => void)[] = [];
	private stallTrigger?: { readonly marker: RequestMarker; held(): void };
	private replyFault?: {
		readonly marker: RequestMarker;
		readonly dropped: () => void;
		connection?: ConnectionPair;
	};
	private stalled = false;
	private arrival: Arrival = "forward";
	private lingering = false;
	private filterFor?: () => ConnectionFilter;

	private constructor(
		private readonly server: net.Server,
		private upstream: Upstream,
	) {}

	static async start(
		upstreamUrl: string,
		onDial?: () => void,
	): Promise<FaultProxy> {
		const server = net.createServer();
		const proxy = new FaultProxy(server, upstreamOf(upstreamUrl));

		server.on("connection", (client) => {
			onDial?.();
			proxy.accept(client);
		});
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);

		return proxy;
	}

	get url(): string {
		const address = this.server.address();
		if (address === null || typeof address === "string")
			throw new Error("fault proxy is not listening");

		return `${this.upstream.scheme}//127.0.0.1:${address.port}`;
	}

	get activeConnections(): number {
		return this.pairs.size;
	}

	get connectionsHeld(): number {
		return this.held.size;
	}

	get isStalled(): boolean {
		return this.stalled;
	}

	stallOn(pattern: string): Promise<void> {
		const held = Promise.withResolvers<void>();

		this.stallTrigger = {
			marker: new RequestMarker(pattern),
			held: held.resolve,
		};
		this.stalled = false;

		return held.promise;
	}

	/** Holds traffic both ways on every current and later connection until `resume()`, the way the connections of a paused process look to the server. */
	stall(): void {
		this.stalled = true;
	}

	dropRepliesAfter(pattern: string): Promise<void> {
		const dropped = Promise.withResolvers<void>();

		this.replyFault = {
			marker: new RequestMarker(pattern),
			dropped: dropped.resolve,
		};

		return dropped.promise;
	}

	resume(): void {
		this.replyFault = undefined;
		this.stallTrigger = undefined;
		this.stalled = false;
		for (const flush of this.buffered.splice(0)) flush();
	}

	sever(): void {
		this.replyFault = undefined;
		for (const pair of this.pairs) pair.destroy();
		this.pairs.clear();
	}

	retarget(upstreamUrl: string): void {
		this.upstream = upstreamOf(upstreamUrl);
	}

	/** Keeps every live connection open but passes nothing either way, the way a dead network path looks to both ends. Later connections forward as usual. */
	silence(): void {
		for (const pair of this.pairs) pair.silenced = true;
	}

	/** Closes each new connection on arrival and keeps listening, since closing the listener would free the port for anything else to bind. */
	refuseNew(): void {
		this.arrival = "refuse";
	}

	/** Accepts each new connection and never answers it, the way a peer that stopped responding looks to the client. */
	holdNew(): void {
		this.arrival = "hold";
	}

	acceptNew(): void {
		this.arrival = "forward";
	}

	filterConnections(create: () => ConnectionFilter): void {
		this.filterFor = create;
	}

	/** Keeps each connection's upstream open after its client closes, until `close()`, the way a server that has not yet seen a client leave still serves what that client was waiting on. */
	lingerUpstreams(): void {
		this.lingering = true;
	}

	close(): void {
		this.stallTrigger = undefined;
		this.stalled = false;
		this.buffered.length = 0;
		this.sever();
		for (const socket of [...this.held, ...this.lingered]) socket.destroy();
		this.held.clear();
		this.lingered.clear();
		this.server.close();
	}

	[Symbol.dispose](): void {
		this.close();
	}

	private accept(client: net.Socket): void {
		outliveErrors(client);

		if (this.arrival === "refuse") client.destroy();
		else if (this.arrival === "hold") this.hold(client);
		else this.forward(client);
	}

	private hold(client: net.Socket): void {
		this.held.add(client);
		client.on("close", () => this.held.delete(client));
		client.resume();
	}

	private forward(client: net.Socket): void {
		const upstream = net.connect(this.upstream.port, this.upstream.host);

		outliveErrors(upstream);
		const pair = new ConnectionPair({ client, upstream });

		this.pairs.add(pair);
		this.dropOnClose(pair);
		this.carry(pair, this.filterFor?.());
	}

	private dropOnClose(pair: ConnectionPair): void {
		pair.client.on("close", () => {
			this.pairs.delete(pair);
			if (this.lingering) this.lingered.add(pair.upstream);
			else pair.destroy();
		});
		pair.upstream.on("close", () => {
			this.pairs.delete(pair);
			this.lingered.delete(pair.upstream);
			pair.destroy();
		});
	}

	private carry(pair: ConnectionPair, filter?: ConnectionFilter): void {
		pair.client.on("data", (chunk: Buffer) => {
			if (pair.silenced) return;

			this.armOn(pair, chunk);
			this.send(filter?.request(Buffer.from(chunk)) ?? chunk, pair.upstream);
		});
		pair.upstream.on("data", (chunk: Buffer) => {
			if (pair.silenced) return;

			if (this.replyFault?.connection === pair) {
				this.replyFault.dropped();
				return;
			}

			this.send(filter?.reply(Buffer.from(chunk)) ?? chunk, pair.client);
		});
	}

	private armOn(pair: ConnectionPair, chunk: Buffer): void {
		const fault = this.replyFault;
		if (fault && !fault.connection && fault.marker.matches(pair, chunk))
			fault.connection = pair;

		if (!this.stalled && this.stallTrigger?.marker.matches(pair, chunk)) {
			this.stalled = true;
			this.stallTrigger.held();
		}
	}

	private send(chunk: Buffer, destination: net.Socket): void {
		if (chunk.length === 0) return;

		const write = () => {
			if (!destination.destroyed) destination.write(chunk);
		};

		if (this.stalled) this.buffered.push(write);
		else write();
	}
}

/** A write onto a destroyed socket is an uncaught exception that ends the test process, unless something listens for it. */
function outliveErrors(socket: net.Socket): void {
	socket.on("error", () => {});
}

function upstreamOf(upstreamUrl: string): Upstream {
	const upstream = new URL(upstreamUrl);
	if (upstream.port === "")
		throw new Error(`fault proxy upstream has no port: ${upstreamUrl}`);

	return {
		scheme: upstream.protocol,
		host: upstream.hostname,
		port: Number(upstream.port),
	};
}
