import { ENVELOPE_FIELD } from "./redis-keys";

export class InvalidRedisEntryError extends Error {
	constructor(readonly fields: readonly string[]) {
		super(`the fields of a stream entry are not one ${ENVELOPE_FIELD} field`);
		this.name = "InvalidRedisEntryError";
	}
}
