import {
	Bytes,
	FlumeInstance,
	SubscriptionAddress,
	TopologyLostError,
} from "@joaofnds/flume";
import { deleteParked } from "./delete-parked";
import { JetStreamSession } from "./jetstream-session";
import {
	redriveMessageId,
	redriveStreamName,
	redriveSubject,
	StoredPosition,
} from "./nats-names";
import { foundNoStream, streamIsMissing } from "./publish-failure";
import { repeatedWhileInProcess } from "./repeated-while-in-process";
import { topologyWrite } from "./topology-refusal";

export interface RedriveMove {
	readonly subscription: SubscriptionAddress;
	readonly envelope: Bytes;
	readonly source: StoredPosition;
}

export class RedriveMoves {
	constructor(
		private readonly session: () => JetStreamSession,
		private readonly instance: Pick<FlumeInstance, "clock" | "random">,
	) {}

	run(move: RedriveMove): Promise<boolean> {
		const { streams } = this.session().manager;
		const { stream, sequence } = move.source;

		return topologyWrite(async () => {
			const stored = await this.store(move);

			await deleteParked(streams, stream, sequence);

			return stored;
		});
	}

	private async store({
		subscription,
		envelope,
		source,
	}: RedriveMove): Promise<boolean> {
		const { client, manager, state } = this.session();
		const { clock, random } = this.instance;
		const stream = redriveStreamName(subscription.topic);

		try {
			const ack = await repeatedWhileInProcess(
				(timeout) =>
					client.publish(redriveSubject(subscription), envelope, {
						msgID: redriveMessageId(source),
						expect: { streamName: stream },
						timeout,
					}),
				{ clock, random, connection: state, signals: [] },
			);

			return !ack.duplicate;
		} catch (cause) {
			if (
				foundNoStream(cause) &&
				(await streamIsMissing(manager.streams, stream))
			)
				throw new TopologyLostError({ lost: ["messages"], cause });

			throw cause;
		}
	}
}
