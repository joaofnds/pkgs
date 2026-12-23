import { FlumeInstance } from "@joaofnds/flume";
import { isApiError } from "./is-api-error";
import { unlessMissing, untilAnswered } from "./jetstream-answers";

const STREAM_EXISTS_WITH_OTHER_SETTINGS = 10058;
const CONSUMER_EXISTS_WITH_OTHER_SETTINGS = 10148;

export class AnsweredRequests {
	private readonly unaborted = new AbortController().signal;

	constructor(
		private readonly instance: Pick<FlumeInstance, "clock" | "random">,
	) {}

	send<T>(request: () => Promise<T>): Promise<T> {
		const { clock, random } = this.instance;

		return untilAnswered(request, { clock, random, signal: this.unaborted });
	}

	unlessMissing<T>(request: () => Promise<T>): Promise<T | undefined> {
		return unlessMissing(() => this.send(request));
	}

	async ensureExists(create: () => Promise<unknown>): Promise<void> {
		try {
			await this.send(create);
		} catch (cause) {
			if (
				!isApiError(cause, STREAM_EXISTS_WITH_OTHER_SETTINGS) &&
				!isApiError(cause, CONSUMER_EXISTS_WITH_OTHER_SETTINGS)
			)
				throw cause;
		}
	}
}
