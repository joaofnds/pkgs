import { InvalidFlumeConfigurationError } from "./invalid-flume-configuration-error";

export const MAX_EVENT_ID_PART_BYTES = 256;
const encoder = new TextEncoder();

export class EventId {
	readonly producer: string;
	readonly value: string;
	private readonly identity: string;

	constructor({ producer, value }: { producer: string; value: string }) {
		EventId.validatePart(producer, "producer");
		EventId.validatePart(value, "id");
		this.producer = producer;
		this.value = value;
		this.identity = JSON.stringify([producer, value]);
		Object.freeze(this);
	}

	key(): string {
		return this.identity;
	}

	static validatePart(value: string, field: string): void {
		if (
			typeof value !== "string" ||
			value.length === 0 ||
			value.length > MAX_EVENT_ID_PART_BYTES ||
			!value.isWellFormed() ||
			encoder.encode(value).byteLength > MAX_EVENT_ID_PART_BYTES
		) {
			throw new InvalidFlumeConfigurationError(
				field,
				`well-formed, nonempty text of at most ${MAX_EVENT_ID_PART_BYTES} UTF-8 bytes`,
			);
		}
	}
}
