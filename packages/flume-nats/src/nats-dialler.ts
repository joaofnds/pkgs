import { CloseIncompleteError } from "@joaofnds/flume";
import { FlumeInstance, untilAborted } from "@joaofnds/flume/adapter";
import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
import { DialFailedError } from "./dial-failed-error";
import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { NatsSession } from "./jetstream-session";
import {
	ConnectionSettings,
	connectionOptions,
	isPermanentDialError,
	requireSupportedServer,
} from "./nats-connection";
import { NatsConnectionState } from "./nats-connection-state";
import { RequestsPerTurn } from "./requests-per-turn";

export class NatsDialler {
	private readonly closing = new Set<Promise<void>>();

	constructor(
		private readonly dialServer: typeof connect,
		private readonly settings: ConnectionSettings,
		private readonly instance: FlumeInstance,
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

	close(session: NatsSession): void {
		this.trackClosing(session.connection.close());
	}

	async untilClosed(signal: AbortSignal): Promise<void> {
		if (this.closing.size === 0) return;

		try {
			await untilAborted(Promise.all(this.closing), signal);
		} catch (cause) {
			if (!signal.aborted) throw cause;

			throw new CloseIncompleteError({
				outstanding: this.settings.servers,
				cause,
			});
		}
	}

	private async open(): Promise<NatsSession> {
		try {
			return await this.startSession();
		} catch (cause) {
			if (isPermanentDialError(cause)) throw cause;

			throw new DialFailedError(this.settings.servers, cause);
		}
	}

	private async startSession(): Promise<NatsSession> {
		const connection = await this.dialServer(
			connectionOptions(this.settings, this.instance),
		);
		try {
			requireSupportedServer(connection.info);

			const manager = await jetstreamManager(connection);

			return {
				connection,
				state: new NatsConnectionState(connection.status(), this.probe),
				settlements: new RequestsPerTurn(connection, this.instance.clock),
				manager,
				client: jetstream(connection),
			};
		} catch (cause) {
			await connection.close();
			throw cause;
		}
	}

	private closeOnArrival(dialled: Promise<NatsSession>): void {
		this.trackClosing(
			dialled.then(
				({ connection }) =>
					connection
						.close()
						.catch((cause) => this.probe.abandonedConnectionFailed(cause)),
				(cause) => this.probe.dialFailed(cause),
			),
		);
	}

	private trackClosing(closed: Promise<void>): void {
		const closing = closed.finally(() => this.closing.delete(closing));
		this.closing.add(closing);
	}
}
