import net from "node:net";
import { StringDecoder } from "node:string_decoder";

/** Returns, for each chunk one connection carries, the bytes to forward. */
export interface ConnectionFilter {
	request(chunk: Buffer): Buffer;
	reply(chunk: Buffer): Buffer;
}

interface Pair {
	readonly client: net.Socket;
	readonly upstream: net.Socket;
}

class RequestMarker {
	private readonly streams = new WeakMap<
		Pair,
		{ decoder: StringDecoder; suffix: Buffer }
	>();
	private readonly needle: Buffer;

	constructor(text: string) {
		if (!text.length) throw new Error("request marker must be nonempty");
		this.needle = Buffer.from(text.toUpperCase());
	}

	matches(pair: Pair, chunk: Buffer | string): boolean {
		let stream = this.streams.get(pair);
		if (!stream) {
			stream = { decoder: new StringDecoder("utf8"), suffix: Buffer.alloc(0) };
			this.streams.set(pair, stream);
		}
		// A read can end inside a UTF-8 code point. Fold only complete code
		// points, then search their bytes with this socket's prior overlap.
		const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
		const normalized = Buffer.from(stream.decoder.write(bytes).toUpperCase());
		const request = Buffer.concat([stream.suffix, normalized]);
		const offset = Math.max(0, request.length - this.needle.length + 1);
		stream.suffix = Buffer.from(request.subarray(offset));
		return request.includes(this.needle);
	}
}

export class FaultProxy implements Disposable {
	private readonly server: net.Server;
	private readonly pairs = new Set<Pair>();
	private readonly silenced = new WeakSet<Pair>();
	private readonly buffered: Array<() => void> = [];
	private stallTrigger?: { marker: RequestMarker; held(): void };
	private replyFault?: {
		readonly marker: RequestMarker;
		readonly dropped: () => void;
		connection?: Pair;
	};
	private stalled = false;
	private refusing = false;
	private holding = false;
	private readonly held = new Set<net.Socket>();
	private lingering = false;
	private readonly lingered = new Set<net.Socket>();
	private connectionFilter?: () => ConnectionFilter;

	private readonly scheme: string;
	private upstreamHost: string;
	private upstreamPort: number;

	private constructor(props: {
		server: net.Server;
		scheme: string;
		upstreamHost: string;
		upstreamPort: number;
	}) {
		this.server = props.server;
		this.scheme = props.scheme;
		this.upstreamHost = props.upstreamHost;
		this.upstreamPort = props.upstreamPort;
	}

	static async start(
		upstreamUrl: string,
		onDial?: () => void,
	): Promise<FaultProxy> {
		const upstream = upstreamOf(upstreamUrl);
		const server = net.createServer();
		const proxy = new FaultProxy({
			server,
			scheme: upstream.scheme,
			upstreamHost: upstream.host,
			upstreamPort: upstream.port,
		});
		server.on("connection", (client) => {
			onDial?.();
			proxy.connect(client);
		});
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

	stallOn(pattern: string): Promise<void> {
		const held = Promise.withResolvers<void>();
		this.stallTrigger = {
			marker: new RequestMarker(pattern),
			held: held.resolve,
		};
		this.stalled = false;
		return held.promise;
	}

	// Holds traffic both ways on every current and later connection until
	// resume(), the way the connections of a paused process look to the server.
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
		const pending = this.buffered.splice(0);
		for (const flush of pending) flush();
	}

	sever(): void {
		this.replyFault = undefined;
		for (const pair of [...this.pairs]) {
			pair.client.destroy();
			pair.upstream.destroy();
		}
		this.pairs.clear();
	}

	// Dials each connection accepted afterwards to `upstreamUrl`, the way a
	// server that came back on another port is reached again. Live
	// connections keep their upstream.
	retarget(upstreamUrl: string): void {
		const upstream = upstreamOf(upstreamUrl);
		this.upstreamHost = upstream.host;
		this.upstreamPort = upstream.port;
	}

	// Keeps every live connection open but passes nothing either way, the way
	// a connection whose network path died looks to both ends. Connections
	// dialled afterwards forward as usual.
	silence(): void {
		for (const pair of this.pairs) this.silenced.add(pair);
	}

	// Keeps listening but closes each new connection on arrival. Closing the
	// listener instead would free the port for anything else to bind.
	refuseNew(): void {
		this.refusing = true;
	}

	// Accepts each new connection, discards what it sends and never answers,
	// the way a peer that stopped responding looks to the client. A held
	// connection ends when the client gives up on it or at close().
	holdNew(): void {
		this.holding = true;
	}

	get connectionsHeld(): number {
		return this.held.size;
	}

	// Passes what each connection dialled afterwards carries through a filter
	// of its own, which sees that connection's bytes from the first one on.
	filterConnections(create: () => ConnectionFilter): void {
		this.connectionFilter = create;
	}

	// Keeps each connection's upstream open after its client closes, until
	// close(), the way a server that has not yet seen a client leave still
	// serves what that client was waiting on.
	lingerUpstreams(): void {
		this.lingering = true;
	}

	acceptNew(): void {
		this.refusing = false;
		this.holding = false;
	}

	close(): void {
		this.stallTrigger = undefined;
		this.stalled = false;
		this.buffered.length = 0;
		this.sever();
		for (const client of this.held) client.destroy();
		this.held.clear();
		for (const upstream of this.lingered) upstream.destroy();
		this.lingered.clear();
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
		if (this.holding) {
			this.held.add(client);
			client.on("close", () => this.held.delete(client));
			client.resume();
			return;
		}

		const filter = this.connectionFilter?.();
		const upstream = net.connect(this.upstreamPort, this.upstreamHost);
		upstream.on("error", () => {});
		const pair: Pair = { client, upstream };
		this.pairs.add(pair);

		const drop = (): void => {
			this.pairs.delete(pair);
			client.destroy();
			upstream.destroy();
		};
		client.on("close", () => {
			if (!this.lingering) {
				drop();
				return;
			}

			this.pairs.delete(pair);
			this.lingered.add(upstream);
		});
		upstream.on("close", () => {
			this.lingered.delete(upstream);
			drop();
		});

		client.on("data", (chunk) => {
			if (this.silenced.has(pair)) return;
			const fault = this.replyFault;
			if (fault && !fault.connection && fault.marker.matches(pair, chunk))
				fault.connection = pair;
			if (!this.stalled && this.stallTrigger?.marker.matches(pair, chunk)) {
				this.stalled = true;
				this.stallTrigger.held();
			}
			const request = filter ? filter.request(Buffer.from(chunk)) : chunk;
			if (request.length > 0) this.forward(request, upstream);
		});
		upstream.on("data", (chunk) => {
			if (this.silenced.has(pair)) return;
			if (this.replyFault?.connection === pair) {
				this.replyFault.dropped();
				return;
			}

			const reply = filter ? filter.reply(Buffer.from(chunk)) : chunk;
			if (reply.length > 0) this.forward(reply, client);
		});
	}

	private forward(chunk: string | Buffer, destination: net.Socket): void {
		if (!this.stalled) {
			if (!destination.destroyed) destination.write(chunk);
			return;
		}

		this.buffered.push(() => {
			if (!destination.destroyed) destination.write(chunk);
		});
	}
}

function upstreamOf(upstreamUrl: string): {
	scheme: string;
	host: string;
	port: number;
} {
	const upstream = new URL(upstreamUrl);
	if (upstream.port === "") {
		throw new Error(`fault proxy upstream has no port: ${upstreamUrl}`);
	}
	return {
		scheme: upstream.protocol,
		host: upstream.hostname,
		port: Number(upstream.port),
	};
}
