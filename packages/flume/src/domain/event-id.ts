import { InvalidEventIdError } from "./invalid-event-id-error";
import { validateName } from "./name";

export const MAX_EVENT_ID_LENGTH = 128;
const PRINTABLE_ASCII = /^[\x21-\x7E]+$/;

export class EventId {
	readonly producer: string;
	readonly value: string;
	private readonly identity: string;

	constructor({ producer, value }: { producer: string; value: string }) {
		validateName(producer, "namespace");
		EventId.validateId(value);
		this.producer = producer;
		this.value = value;
		this.identity = JSON.stringify([producer, value]);
		Object.freeze(this);
	}

	key(): string {
		return this.identity;
	}

	private static validateId(value: unknown): void {
		if (
			typeof value !== "string" ||
			value.length > MAX_EVENT_ID_LENGTH ||
			!PRINTABLE_ASCII.test(value)
		)
			throw new InvalidEventIdError(value, MAX_EVENT_ID_LENGTH);
	}
}
