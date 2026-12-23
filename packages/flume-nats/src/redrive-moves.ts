import {
	Bytes,
	FlumeInstance,
	SubscriptionAddress,
	TopologyLostError,
	TopologyWriteRefusedError,
} from "@joaofnds/flume";
import { deleteParked } from "./delete-parked";
import { wentUnanswered } from "./jetstream-answers";
import { JetStreamSession } from "./jetstream-session";
import {
	redriveMessageId,
	redriveStreamName,
	redriveSubject,
	StoredPosition,
} from "./nats-names";
import {
	duplicateInProcess,
	foundNoStream,
	streamIsMissing,
} from "./publish-failure";
import { repeatedWhileInProcess } from "./repeated-while-in-process";

export interface RedriveMove {
	readonly subscription: SubscriptionAddress;
	readonly envelope: Bytes;
	/** Where the parked message is stored. */
	readonly source: StoredPosition;
}

/** Moves parked messages to the stream their subscription receives again. */
export class RedriveMoves {
	constructor(
		private readonly session: () => JetStreamSession,
		private readonly instance: Pick<FlumeInstance, "clock" | "random">,
	) {}

	/** Resolves whether this move stored the envelope, rather than finding it stored by an earlier one. */
	async run(move: RedriveMove): Promise<boolean> {
		const { streams } = this.session().manager;
		const { stream, sequence } = move.source;

		try {
			const stored = await this.store(move);

			await deleteParked(streams, stream, sequence);

			return stored;
		} catch (cause) {
			if (wentUnanswered(cause) || duplicateInProcess(cause))
				throw new TopologyWriteRefusedError("unavailable", cause);

			throw cause;
		}
	}

	private async store({
		subscription,
		envelope,
		source,
	}: RedriveMove): Promise<boolean> {
		const { client, manager } = this.session();
		const stream = redriveStreamName(subscription.topic);

		try {
			const ack = await repeatedWhileInProcess(
				(timeout) =>
					client.publish(redriveSubject(subscription), envelope, {
						msgID: redriveMessageId(source),
						expect: { streamName: stream },
						timeout,
					}),
				this.instance,
			);

			return !ack.duplicate;
		} catch (cause) {
			if (
				foundNoStream(cause) &&
				(await streamIsMissing(manager.streams, stream))
			)
				throw new TopologyLostError(cause);

			throw cause;
		}
	}
}
