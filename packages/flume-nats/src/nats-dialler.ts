import { CloseIncompleteError, Random, untilAborted } from "@joaofnds/flume";
import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { NatsSession } from "./jetstream-session";
import {
	ConnectionSettings,
	connectionOptions,
	requireMaxPayload,
} from "./nats-connection";
import { NatsConnectionState } from "./nats-connection-state";

/** Dials one session at a time. The driver gives no way to end a dial, so one abandoned while it is in flight closes on arrival. */
export class NatsDialler {
	private readonly abandoned = new Set<Promise<void>>();

	constructor(
		private readonly dialServer: typeof connect,
		private readonly settings: ConnectionSettings,
		private readonly random: Random,
		private readonly probe: GuardedBrokerProbe,
	) {}

	async dial(signal: AbortSignal): Promise<NatsSession> {
		const dialled = this.open();
		try {
			return await untilAborted(dialled, signal);
		} catch (cause) {
			if (signal.aborted) this.closeOnArrival(dialled);

			throw cause;
		}
	}

	/** Rejects with `CloseIncompleteError` once the signal aborts with an abandoned dial still in flight. */
	async untilAbandonedClosed(signal: AbortSignal): Promise<void> {
		if (this.abandoned.size === 0) return;

		try {
			await untilAborted(Promise.all(this.abandoned), signal);
		} catch (cause) {
			throw new CloseIncompleteError({
				outstanding: this.settings.servers,
				cause,
			});
		}
	}

	private async open(): Promise<NatsSession> {
		const connection = await this.dialServer(
			connectionOptions(this.settings, this.random),
		);
		const state = new NatsConnectionState(connection.status(), this.probe);

		try {
			requireMaxPayload(connection.info);

			return {
				connection,
				state,
				manager: await jetstreamManager(connection),
				client: jetstream(connection),
			};
		} catch (cause) {
			await connection.close();

			throw cause;
		}
	}

	private closeOnArrival(dialled: Promise<NatsSession>): void {
		const closing = dialled
			.then(
				({ connection }) =>
					connection
						.close()
						.catch((cause) => this.probe.abandonedConnectionFailed(cause)),
				(cause) => this.probe.dialFailed(cause),
			)
			.finally(() => this.abandoned.delete(closing));

		this.abandoned.add(closing);
	}
}
