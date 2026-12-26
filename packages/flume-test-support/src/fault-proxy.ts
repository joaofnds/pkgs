import net from "node:net";

import { ConnectionPair } from "./connection-pair";
import { RequestMarker } from "./request-marker";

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
		readonly intercept: (write: () => void) => void;
		connection?: ConnectionPair;
	};
	private readStop?: {
		readonly marker: RequestMarker;
		stop(client: net.Socket): void;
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
		if (address === null || typeof address === "string") {
			throw new Error("fault proxy is not listening");
		}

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

		return held.promise;
	}

	stall(): void {
		this.stalled = true;
	}

	dropRepliesAfter(pattern: string): Promise<void> {
		return this.interceptRepliesAfter(pattern, () => {});
	}

	holdRepliesAfter(pattern: string): Promise<void> {
		return this.interceptRepliesAfter(pattern, (write) =>
			this.buffered.push(write),
		);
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

	silence(): void {
		for (const pair of this.pairs) pair.silence();
	}

	stopReadingAfter(pattern: string): Promise<void> {
		return this.stopAfter(pattern, (client) => client.pause());
	}

	endAfter(pattern: string): Promise<void> {
		return this.stopAfter(pattern, (client) => {
			client.pause();
			client.end();
		});
	}

	refuseNew(): void {
		this.arrival = "refuse";
	}

	holdNew(): void {
		this.arrival = "hold";
	}

	acceptNew(): void {
		this.arrival = "forward";
	}

	filterConnections(create: () => ConnectionFilter): void {
		this.filterFor = create;
	}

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

	private interceptRepliesAfter(
		pattern: string,
		intercept: (write: () => void) => void,
	): Promise<void> {
		const intercepted = Promise.withResolvers<void>();

		this.replyFault = {
			marker: new RequestMarker(pattern),
			intercept: (write) => {
				intercept(write);
				intercepted.resolve();
			},
		};

		return intercepted.promise;
	}

	private stopAfter(
		pattern: string,
		stop: (client: net.Socket) => void,
	): Promise<void> {
		const stopped = Promise.withResolvers<void>();

		this.readStop = {
			marker: new RequestMarker(pattern),
			stop: (client) => {
				stop(client);
				stopped.resolve();
			},
		};

		return stopped.promise;
	}

	// eslint-disable-next-line @typescript-eslint/no-unused-private-class-members -- The rule misses the call in start().
	private accept(client: net.Socket): void {
		outliveErrors(client);
		if (this.arrival === "refuse") {
			client.destroy();
		} else if (this.arrival === "hold") {
			this.hold(client);
		} else {
			this.forward(client);
		}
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
			if (this.lingering) {
				this.lingered.add(pair.upstream);
			} else {
				pair.destroy();
			}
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

			const reply = filter?.reply(Buffer.from(chunk)) ?? chunk;

			if (this.replyFault?.connection === pair) {
				this.replyFault.intercept(writeTo(pair.client, reply));
			} else {
				this.send(reply, pair.client);
			}
		});
	}

	private armOn(pair: ConnectionPair, chunk: Buffer): void {
		const fault = this.replyFault;
		if (fault && !fault.connection && fault.marker.completedBy(pair, chunk)) {
			fault.connection = pair;
		}

		if (this.stallTrigger?.marker.completedBy(pair, chunk)) {
			this.stalled = true;
			this.stallTrigger.held();
		}

		if (this.readStop?.marker.completedBy(pair, chunk)) {
			this.readStop.stop(pair.client);
			this.readStop = undefined;
		}
	}

	private send(chunk: Buffer, destination: net.Socket): void {
		if (chunk.length === 0) return;

		const write = writeTo(destination, chunk);

		if (this.stalled) {
			this.buffered.push(write);
		} else {
			write();
		}
	}
}

function writeTo(destination: net.Socket, chunk: Buffer): () => void {
	return () => {
		if (destination.writable) destination.write(chunk);
	};
}

function outliveErrors(socket: net.Socket): void {
	socket.on("error", () => {});
}

function upstreamOf(upstreamUrl: string): Upstream {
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
