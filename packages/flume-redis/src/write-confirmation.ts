import { EmittedEvent, PublishUnknownError } from "@joaofnds/flume";

import { RedisConfirmation } from "./redis-broker-options";
import { RedisConnection, SOCKET_TIMEOUT_MS } from "./redis-connection";

export const CONFIRMATION_TIMEOUT_MS = SOCKET_TIMEOUT_MS / 2;

export interface Confirmation {
	confirmed(event: EmittedEvent): Promise<void>;
}

export class WriteConfirmation implements Confirmation {
	private asked?: Promise<boolean>;
	private next?: Promise<boolean>;

	constructor(private readonly ask: () => Promise<boolean>) {}

	async confirmed(event: EmittedEvent): Promise<void> {
		this.next ??= this.round();
		const stored = await this.next;
		if (!stored) throw new PublishUnknownError("deadline", event);
	}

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

	if (confirm === "disk") {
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
	}

	return new WriteConfirmation(async () => {
		const replicas = await connection.wait(
			confirm.replicas,
			CONFIRMATION_TIMEOUT_MS,
		);
		return replicas >= confirm.replicas;
	});
}
