import { InvalidEventIdError } from "./invalid-event-id-error";
import { validateName } from "./name";

export const MAX_EVENT_ID_LENGTH = 128;
const PRINTABLE_ASCII = /^[\x21-\x7E]+$/;

export class EventId {
	readonly producer: string;
	readonly value: string;

	constructor({
		producer,
		value,
	}: {
		readonly producer: string;
		readonly value: string;
	}) {
		validateName(producer, "namespace");
		EventId.validateId(value);

		this.producer = producer;
		this.value = value;
		Object.freeze(this);
	}

	key(): string {
		return JSON.stringify([this.producer, this.value]);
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
