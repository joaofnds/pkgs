import {
	ManagedReplacement,
	ManagedReplacementOptions,
	observeSafely,
	ReplacementError,
} from "@joaofnds/flume";
import { RedisClientOptions } from "redis";
import { createReadClient, ReadClient, whileOpening } from "./clients";
import { commandFailure, connectionFailure } from "./errors";
import { RedisSockets } from "./redis-sockets";
import { Timer } from "./timer";

interface ReaderCandidate {
	install(take: (reader: ReadClient, sockets: RedisSockets) => void): void;
	retire(): Promise<void>;
}

export class RedisReaderRecovery {
	private readonly admission: ManagedReplacement;

	constructor(
		private readonly redis: RedisClientOptions,
		private readonly timer: Timer,
		options?: ManagedReplacementOptions,
	) {
		this.admission = new ManagedReplacement(
			{
				optionPath: "redis.managedReplacement",
				startsPerMinute: 10,
				concurrency: 2,
				owners: 16,
			},
			options,
		);
	}

	recover(
		stream: string,
		group: string,
		signal: AbortSignal,
		install: (reader: ReadClient, sockets: RedisSockets) => void,
		lifecycle: {
			cause?: unknown;
			onAttemptFailed?: (error: unknown) => void;
			openSockets?: () => RedisSockets;
			predecessor?: Promise<void>;
		} = {},
	): Promise<void> {
		return this.admission.recover<ReaderCandidate>(
			JSON.stringify([stream, group]),
			signal,
			{
				predecessor: lifecycle.predecessor,
				start: (attempt) =>
					this.open(
						stream,
						group,
						attempt,
						lifecycle.openSockets?.() ?? new RedisSockets(this.timer),
					).catch((error) => {
						if (!signal.aborted)
							observeSafely(() => lifecycle.onAttemptFailed?.(error));
						throw error;
					}),
				install: (candidate) => candidate.install(install),
				discard: (candidate) => candidate.retire(),
				retryable: (error) =>
					!commandFailure(error) && connectionFailure(error) !== "refused",
			},
			lifecycle.cause,
		);
	}

	private async open(
		stream: string,
		group: string,
		signal: AbortSignal,
		sockets: RedisSockets,
	): Promise<ReaderCandidate> {
		let reader: ReadClient;
		try {
			reader = createReadClient(sockets.options(this.redis));
		} catch (error) {
			await sockets.close();
			throw error;
		}
		sockets.watch(reader);

		let socketFailure: unknown;
		const terminated = (cause: unknown) => {
			socketFailure = cause;
		};
		reader.on("terminated", terminated);
		const endDial = (cause: unknown) => {
			socketFailure ??= cause;
			sockets.revoke();
		};
		reader.on("error", endDial);
		let retirement: Promise<void> | undefined;
		const retire = () => {
			sockets.revoke();
			retirement ??= sockets.close().catch((cause) => {
				throw new ReplacementError("retirement-failed", { cause });
			});
			return retirement;
		};
		const cancel = () => {
			// node-redis waits on connect/secureConnect or error. A bare socket close can leave its dial pending.
			sockets.current()?.socket.destroy(signal.reason);
			void retire().catch(() => {});
		};
		signal.addEventListener("abort", cancel, { once: true });
		try {
			await sockets.run(() =>
				whileOpening(
					reader,
					signal,
					async () => {
						await reader.xPendingRange(stream, group, "-", "+", 1);
					},
					() => sockets.revoke(),
				),
			);
			return {
				retire,
				install(take) {
					if (!reader.isReady)
						throw (
							socketFailure ??
							new Error("Redis replacement reader closed before installation")
						);

					reader.off("error", endDial);
					reader.off("terminated", terminated);
					take(reader, sockets);
				},
			};
		} catch (error) {
			await retire();
			signal.throwIfAborted();
			throw socketFailure ?? error;
		} finally {
			signal.removeEventListener("abort", cancel);
		}
	}
}
