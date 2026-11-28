import { AsyncLocalStorage } from "node:async_hooks";
import { type LookupAddress, lookup } from "node:dns";
import { once } from "node:events";
import { createConnection, type LookupFunction, Socket } from "node:net";
import { InvalidFlumeConfigurationError } from "@joaofnds/flume";
import {
	hasWsProtocol,
	NatsConnectionImpl,
	setTransportFactory,
	TimeoutError,
} from "@nats-io/transport-node";
import {
	NodeTransport,
	nodeResolveHost,
} from "@nats-io/transport-node/lib/node_transport";

import type { NatsDriver } from "../src/nats-dial";

function untilStopped<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
	return new Promise((resolve, reject) => {
		const stop = () => reject(signal.reason);
		signal.addEventListener("abort", stop, { once: true });
		if (signal.aborted) stop();
		work
			.then(resolve, reject)
			.finally(() => signal.removeEventListener("abort", stop));
	});
}

class DialOwner {
	readonly stop = new AbortController();
	private pendingLookup?: Promise<void>;
	readonly transports = new Set<OwnedTransport>();

	constructor(private readonly timeoutMs: number) {}
	lookup<T>(start: () => Promise<T>): Promise<T> {
		this.stop.signal.throwIfAborted();
		if (this.pendingLookup) throw new TimeoutError();
		const task = start();
		this.pendingLookup = task
			.then(
				() => {},
				() => {},
			)
			.then(() => {
				this.pendingLookup = undefined;
			});
		const limit = new AbortController();
		const timer = setTimeout(
			() => limit.abort(new TimeoutError()),
			this.timeoutMs,
		);
		return untilStopped(
			task,
			AbortSignal.any([this.stop.signal, limit.signal]),
		).finally(() => clearTimeout(timer));
	}

	abort(reason: unknown): void {
		this.stop.abort(reason);
		for (const transport of this.transports) transport.disconnectSocket();
	}

	async retired(): Promise<void> {
		await Promise.all([...this.transports].map((t) => t.retire()));
		await this.pendingLookup;
	}
}

const current = new AsyncLocalStorage<DialOwner>();
const connected = new WeakMap<NatsConnectionImpl, DialOwner>();

class OwnedTransport extends NodeTransport {
	private readonly raw = new Set<Socket>();
	private readonly ending = new AbortController();
	constructor(private readonly owner: DialOwner) {
		super();
		owner.transports.add(this);
		// The SDK reports a remote disconnect through closed(), independently
		// of a direct close() or a failed dial's discard().
		void this.closed().then(() => this.retire());
	}

	private readonly lookup: LookupFunction = (hostname, options, callback) => {
		const resolve = () =>
			new Promise<{ address: string | LookupAddress[]; family: number }>(
				(resolve, reject) => {
					lookup(hostname, options, (error, address, family) => {
						if (error) reject(error);
						else resolve({ address, family });
					});
				},
			);
		// Returning from Node's lookup hook on timeout ends only this dial.
		// The OS request remains charged to the owner until it calls back.
		Promise.resolve()
			.then(() => this.owner.lookup(resolve))
			.then(
				({ address, family }) => callback(null, address, family),
				(error) => callback(error, "", 0),
			);
	};

	override async dial({
		hostname,
		port,
	}: {
		hostname: string;
		port: number;
	}): Promise<Socket> {
		this.owner.stop.signal.throwIfAborted();
		const socket = createConnection({
			host: hostname,
			port,
			lookup: this.lookup,
		});
		this.raw.add(socket);
		socket.setNoDelay(true);
		await once(socket, "connect", { signal: this.ending.signal });
		return socket;
	}

	override async tlsFirst(address: { hostname: string; port: number }) {
		this.socket = await this.dial(address);
		return super.tlsFirst(address);
	}

	disconnectSocket(): void {
		this.ending.abort();
		for (const socket of this.raw) socket.destroy();
	}

	async retire(): Promise<void> {
		this.disconnectSocket();
		await Promise.all(
			[...this.raw].map((socket) =>
				socket.closed
					? undefined
					: new Promise<void>((resolve) =>
							socket.once("close", () => resolve()),
						),
			),
		);
		this.raw.clear();
		this.owner.transports.delete(this);
	}

	override async close(error?: Error): Promise<void> {
		try {
			await super.close(error);
		} finally {
			await this.retire();
		}
	}

	override discard(): void {
		this.disconnectSocket();
		super.discard();
		void this.retire();
	}
}

// This factory belongs to the package-local copy of the protocol. Stock
// TCP and WebSocket clients retain their own factory and DNS configuration.
setTransportFactory({
	factory: () => new OwnedTransport(requiredOwner()),
	dnsResolveFn: (host) => {
		const owner = requiredOwner();
		owner.stop.signal.throwIfAborted();
		return owner.lookup(() => nodeResolveHost(host));
	},
});
function requiredOwner(): DialOwner {
	const owner = current.getStore();
	if (!owner) throw new Error("NATS dial has no connection owner");
	return owner;
}

// A single typed CommonJS export is also the artifact loaded by the adapter.
const driver: NatsDriver = {
	startDial(options, signal, budgetMs) {
		const owner = new DialOwner(options.timeout ?? 20000);
		const timer = setTimeout(() => owner.abort(new TimeoutError()), budgetMs);
		const stop = () => owner.abort(signal.reason);
		signal.addEventListener("abort", stop, { once: true });
		if (signal.aborted) stop();
		const work = current.run(owner, async () => {
			owner.stop.signal.throwIfAborted();
			if (hasWsProtocol(options))
				throw new InvalidFlumeConfigurationError(
					"nats.servers",
					"TCP or TLS endpoints for the Node transport",
				);
			const client = await NatsConnectionImpl.connect({
				...options,
				timeout: Math.min(options.timeout ?? 20000, budgetMs),
			}).catch((error: unknown) => {
				// Node's URL parser keeps complete userinfo in the enumerable
				// input field. A configuration error must never retain that URL.
				if (
					error instanceof TypeError &&
					"code" in error &&
					error.code === "ERR_INVALID_URL"
				)
					throw new InvalidFlumeConfigurationError(
						"nats.servers",
						"valid server addresses",
					);
				throw error;
			});
			if (!(client instanceof NatsConnectionImpl))
				throw new Error("unexpected NATS client");
			client.options.timeout = options.timeout ?? 20000;
			connected.set(client, owner);
			return client;
		});
		const result = untilStopped(work, owner.stop.signal).finally(() => {
			clearTimeout(timer);
			signal.removeEventListener("abort", stop);
		});
		// Only a delivered result transfers ownership. Cancellation can
		// win while the SDK is still returning an authenticated client.
		const retired = result.then(
			() => {},
			async (cause) => {
				owner.abort(cause);
				const late = await work.catch(() => undefined);
				try {
					await late?.close();
				} finally {
					await owner.retired();
				}
			},
		);
		return { result, retired };
	},
	socketOf(connection) {
		const native = connection.protocol.transport;
		return native instanceof OwnedTransport ? native.socket : undefined;
	},
	async closeConnection(connection) {
		const owner = connected.get(connection);
		owner?.abort(new Error("NATS connection closed"));
		try {
			await connection.close();
		} finally {
			await owner?.retired();
		}
	},
};
export = driver;
