import { EventEmitter, once } from "node:events";

import { LoggerService } from "@nestjs/common";

export class FakeLogger implements LoggerService {
	readonly errors: { message: string; cause: unknown }[] = [];
	private readonly events = new EventEmitter();

	log() {}

	warn() {}

	error(message: string, cause: unknown) {
		this.errors.push({ message, cause });
		this.events.emit("error-logged");
	}

	async untilError(message: string) {
		while (!this.errors.some((error) => error.message === message)) {
			await once(this.events, "error-logged");
		}
	}
}
