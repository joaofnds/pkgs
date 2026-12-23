import { FlumeInstance } from "@joaofnds/flume";
import { isApiError, unlessMissing, untilAnswered } from "./jetstream-answers";

const STREAM_EXISTS_WITH_OTHER_SETTINGS = 10058;
const CONSUMER_EXISTS_WITH_OTHER_SETTINGS = 10148;

/** Requests about streams and consumers, each sent again while the cluster has no answer to it. */
export class AnsweredRequests {
	constructor(
		private readonly instance: Pick<FlumeInstance, "clock" | "random">,
	) {}

	send<T>(request: () => Promise<T>): Promise<T> {
		return untilAnswered(request, this.instance);
	}

	/** Resolves with nothing when the stream or consumer the request names does not exist. */
	unlessMissing<T>(request: () => Promise<T>): Promise<T | undefined> {
		return unlessMissing(() => this.send(request));
	}

	/** Leaves a stream or consumer that exists with other settings as it is. */
	async ensure(create: () => Promise<unknown>): Promise<void> {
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
