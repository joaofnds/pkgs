import { EventEmitter, once } from "node:events";
import { LoggerService } from "@nestjs/common";

export class FakeLogger implements LoggerService {
	readonly errors: string[] = [];
	private readonly events = new EventEmitter();

	log() {}

	warn() {}

	error(message: string) {
		this.errors.push(message);
		this.events.emit("error-logged");
	}

	async untilError() {
		await once(this.events, "error-logged");
	}
}
