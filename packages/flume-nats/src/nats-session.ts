import { PublishAdmissionError } from "@joaofnds/flume";
import {
	JetStreamClient,
	JetStreamManager,
	jetstream,
	jetstreamManager,
} from "@nats-io/jetstream";
import { NatsConnection, NatsConnectionImpl } from "@nats-io/transport-node";
import { BrokerProbe } from "./broker-probe";
import { ConnectionLifecycle } from "./connection-lifecycle";
import { Inspector } from "./nats-declaration";
import { closeConnection } from "./nats-dial";
import { NatsRequests } from "./nats-requests";
import { ResolvedNatsOptions } from "./options";

export class NatsSession {
	private checking = false;
	private readonly waiting = new Set<() => void>();

	// Each of at most 256 bindings can inspect its registration and pending count.
	// Retain the active turn until its native operation finishes, even when its
	// caller stops. Waiting turns can be removed immediately.
	async reinspect<T>(signal: AbortSignal, check: () => Promise<T>): Promise<T> {
		signal.throwIfAborted();
		if (this.waiting.size >= 512) throw new PublishAdmissionError("capacity");
		return new Promise((resolve, reject) => {
			const cancel = () => {
				this.waiting.delete(start);
				reject(signal.reason);
			};
			const start = () => {
				this.checking = true;
				void (async () => {
					try {
						signal.throwIfAborted();
						resolve(await check());
					} catch (error) {
						reject(error);
					} finally {
						signal.removeEventListener("abort", cancel);
						this.checking = false;
						this.startNext();
					}
				})();
			};
			signal.addEventListener("abort", cancel, { once: true });
			this.waiting.add(start);
			this.startNext();
		});
	}

	private startNext() {
		if (this.checking) return;
		const first = this.waiting.values().next();
		if (first.done) return;
		this.waiting.delete(first.value);
		first.value();
	}

	inspector(assertCurrent: () => void): Inspector {
		return {
			streams: {
				info: (...args) => {
					assertCurrent();
					return this.jsm.streams.info(...args);
				},
			},
			consumers: {
				info: (...args) => {
					assertCurrent();
					return this.jsm.consumers.info(...args);
				},
			},
		};
	}

	private constructor(
		readonly nc: NatsConnectionImpl,
		readonly requests: NatsRequests,
		readonly control: NatsConnection,
		readonly lifecycle: ConnectionLifecycle,
		readonly js: JetStreamClient,
		readonly jsm: JetStreamManager,
		readonly close: () => Promise<void>,
	) {}

	static async open(
		nc: NatsConnectionImpl,
		options: ResolvedNatsOptions,
		probe: BrokerProbe,
		signal: AbortSignal,
	): Promise<NatsSession> {
		const requests = new NatsRequests(nc, options.settlement.maxCount);
		const controls = requests.boundedConnection(
			() => options.settlement.timeoutMs,
			(start) => requests.control(start),
		);
		let retiring: Promise<void> | undefined;
		const close = () => {
			signal.removeEventListener("abort", stop);
			retiring ??= retire(nc, requests);
			return retiring;
		};
		const stop = () => {
			void close().catch(() => {});
		};
		// The authenticated socket belongs to this session throughout the
		// initial INFO request, before the broker can publish a ready session.
		signal.addEventListener("abort", stop, { once: true });
		void nc.closed().then(() => signal.removeEventListener("abort", stop));
		try {
			signal.throwIfAborted();
			const jsm = await jetstreamManager(controls, {
				timeout: options.settlement.timeoutMs,
			});
			signal.throwIfAborted();
			return new NatsSession(
				nc,
				requests,
				controls,
				new ConnectionLifecycle(probe),
				jetstream(nc),
				jsm,
				close,
			);
		} catch (cause) {
			await close();
			throw cause;
		}
	}
}

async function retire(
	nc: NatsConnectionImpl,
	requests: NatsRequests,
): Promise<void> {
	requests.flush();
	try {
		await closeConnection(nc);
	} finally {
		await requests.drain();
	}
}
