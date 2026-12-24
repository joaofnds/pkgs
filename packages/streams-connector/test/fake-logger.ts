import { EventEmitter, once } from "node:events";
import { LoggerService } from "@nestjs/common";

export class FakeLogger implements LoggerService {
	readonly errors: string[] = [];
	readonly causes: unknown[] = [];
	private readonly events = new EventEmitter();

	log() {}

	warn() {}

	error(message: string, cause: unknown) {
		this.errors.push(message);
		this.causes.push(cause);
		this.events.emit("error-logged");
	}

	get failuresToMove() {
		return this.errors.filter((error) => error.startsWith("failed to move"));
	}

	async untilError() {
		await once(this.events, "error-logged");
	}

	async untilLogged(message: string, times: number) {
		while (this.countOf(message) < times) await this.untilError();
	}

	private countOf(message: string) {
		return this.errors.filter((error) => error === message).length;
	}
}
