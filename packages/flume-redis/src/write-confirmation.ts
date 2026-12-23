import { EventId, PublishUnknownError } from "@joaofnds/flume";
import { RedisConfirmation } from "./redis-broker-options";
import { RedisConnection } from "./redis-connection";

/** Below the 10 s socket timeout of the connection that waits. */
export const CONFIRMATION_TIMEOUT_MS = 5_000;

export interface Confirmation {
	/** Resolves once every write this connection had answered before the call is confirmed. */
	confirmed(eventId: EventId): Promise<void>;
}

/**
 * Waits until a connection's writes have the confirmation emits ask for.
 * `WAIT` and `WAITAOF` confirm every write their connection sent before
 * them, so the emits whose writes were answered while one is outstanding share
 * the next. The connection sends one at a time, since each holds up everything
 * sent after it, the check of its liveness included.
 */
export class WriteConfirmation implements Confirmation {
	private asked?: Promise<boolean>;
	private next?: Promise<boolean>;

	constructor(private readonly ask: () => Promise<boolean>) {}

	async confirmed(eventId: EventId): Promise<void> {
		this.next ??= this.round();
		if (!(await this.next)) throw new PublishUnknownError("deadline", eventId);
	}

	/** Fails with the question before it, since a connection that broke cannot confirm what it had written. */
	private async round(): Promise<boolean> {
		try {
			await this.asked;
		} finally {
			this.next = undefined;
		}

		this.asked = this.ask().finally(() => {
			this.asked = undefined;
		});

		return this.asked;
	}
}

const PRIMARY_REPLY: Confirmation = { confirmed: () => Promise.resolve() };

export function confirmationOf(
	connection: RedisConnection,
	confirm: RedisConfirmation,
): Confirmation {
	if (confirm === "primary") return PRIMARY_REPLY;

	if (confirm === "disk")
		return new WriteConfirmation(async () => {
			const reply = await connection.sendCommand([
				"WAITAOF",
				"1",
				"0",
				String(CONFIRMATION_TIMEOUT_MS),
			]);

			return (
				Array.isArray(reply) && typeof reply[0] === "number" && reply[0] >= 1
			);
		});

	return new WriteConfirmation(
		async () =>
			(await connection.wait(confirm.replicas, CONFIRMATION_TIMEOUT_MS)) >=
			confirm.replicas,
	);
}
