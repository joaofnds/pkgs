import {
	JetStreamClient,
	JetStreamManager,
	jetstream,
	jetstreamManager,
} from "@nats-io/jetstream";
import { NatsConnection, NatsConnectionImpl } from "@nats-io/transport-node";
import { BrokerProbe } from "./broker-probe";
import { ConnectionLifecycle } from "./connection-lifecycle";
import { closeConnection } from "./nats-dial";
import { NatsRequests } from "./nats-requests";
import { ResolvedNatsOptions } from "./options";

export class NatsSession {
	private checking = Promise.resolve();

	// A recovered socket can have more registered durables than control credits.
	// Each handle has at most one pending verification for this socket.
	reinspect<T>(check: () => Promise<T>): Promise<T> {
		const result = this.checking.then(check);
		this.checking = result.then(
			() => {},
			() => {},
		);
		return result;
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
