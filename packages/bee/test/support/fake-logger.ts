import { LoggerService } from "@nestjs/common";

export class FakeLogger implements LoggerService {
	readonly errors: { message: string; cause: unknown }[] = [];

	log() {}

	warn() {}

	error(message: string, cause: unknown) {
		this.errors.push({ message, cause });
	}
}
