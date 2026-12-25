import {
	FlumeInstance,
	LostResources,
	TopologyLostError,
} from "@joaofnds/flume";
import { ServerInfo } from "@nats-io/transport-node";
import { isApiError } from "./is-api-error";
import {
	isMissing,
	maybeMissing,
	untilAnswered,
	untilFound,
} from "./jetstream-answers";

const STREAM_EXISTS_WITH_OTHER_SETTINGS = 10058;
const CONSUMER_EXISTS_WITH_OTHER_SETTINGS = 10148;

interface AskedServer {
	readonly info?: Pick<ServerInfo, "cluster">;
}

export class AnsweredRequests {
	private readonly unaborted = new AbortController().signal;

	constructor(
		private readonly server: () => AskedServer,
		private readonly instance: Pick<FlumeInstance, "clock" | "random">,
	) {}

	send<T>(request: () => Promise<T>): Promise<T> {
		const { clock, random } = this.instance;

		return untilAnswered(request, { clock, random, signal: this.unaborted });
	}

	maybeMissing<T>(request: () => Promise<T>): Promise<T | undefined> {
		return maybeMissing(() => this.send(request));
	}

	untilFound<T>(request: () => Promise<T>): Promise<T> {
		if (this.server().info?.cluster === undefined) return request();

		const { clock, random } = this.instance;

		return untilFound(request, { clock, random, signal: this.unaborted });
	}

	async ensureExists<T>({
		create,
		read,
		lost,
	}: {
		readonly create: () => Promise<T>;
		readonly read: () => Promise<T>;
		readonly lost: LostResources;
	}): Promise<T> {
		try {
			return await this.createdOrRead({ create, read });
		} catch (cause) {
			if (isMissing(cause)) throw new TopologyLostError({ lost, cause });

			throw cause;
		}
	}

	private async createdOrRead<T>({
		create,
		read,
	}: {
		readonly create: () => Promise<T>;
		readonly read: () => Promise<T>;
	}): Promise<T> {
		try {
			return await this.untilFound(() => this.send(create));
		} catch (cause) {
			if (
				!isApiError(cause, STREAM_EXISTS_WITH_OTHER_SETTINGS) &&
				!isApiError(cause, CONSUMER_EXISTS_WITH_OTHER_SETTINGS)
			) {
				throw cause;
			}
		}

		return this.untilFound(() => this.send(read));
	}
}
