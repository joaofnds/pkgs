import { ENVELOPE_FIELD } from "./redis-keys";

export class InvalidRedisEntryError extends Error {
	constructor(readonly fields: readonly string[]) {
		super(
			`a topic stream entry holds the fields [${fields.join(", ")}], not one ${ENVELOPE_FIELD} field`,
		);
		this.name = "InvalidRedisEntryError";
	}
}
