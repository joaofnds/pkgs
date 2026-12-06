import { EventId, PublishUnknownError } from "@joaofnds/flume";
import { RedisConfirmation } from "./redis-broker-options";
import { RedisConnection } from "./redis-connection";

/** Below the 10 s socket timeout of the connection that waits. */
export const CONFIRMATION_TIMEOUT_MS = 5_000;

/**
 * Waits until a connection's writes have the confirmation emits ask for.
 * `WAIT` and `WAITAOF` confirm every write their connection sent before
 * them, so the emits whose writes were answered in one turn share one.
 */
export class WriteConfirmation {
	private next?: Promise<boolean>;

	constructor(private readonly ask: () => Promise<boolean>) {}

	/** Resolves once every write this connection had answered before the call is confirmed. */
	async confirmed(eventId: EventId): Promise<void> {
		this.next ??= this.round();
		if (!(await this.next)) throw new PublishUnknownError("deadline", eventId);
	}

	private async round(): Promise<boolean> {
		await Promise.resolve();
		this.next = undefined;
		return this.ask();
	}
}

export function confirmationOf(
	connection: RedisConnection,
	confirm: RedisConfirmation,
): WriteConfirmation {
	if (confirm === "primary") return new WriteConfirmation(async () => true);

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
