import {
	ParkedEntry,
	ParkingPage,
	ParkingStore,
	SubscriptionAddress,
	TopologyReadRefusedError,
	unlistedPosition,
} from "@joaofnds/flume";
import { JetStreamManager, StoredMsg } from "@nats-io/jetstream";
import { RequestError } from "@nats-io/transport-node";
import { parkingStreamName, parkingSubject } from "./nats-names";
import { JetStreamSession } from "./nats-topology-store";
import { deniedPermission, streamIsMissing } from "./publish-failure";

const SEQUENCE = /^[1-9][0-9]*$/;

export class NatsParkingStore implements ParkingStore {
	constructor(private readonly session: () => JetStreamSession) {}

	async list(
		subscription: SubscriptionAddress,
		page: ParkingPage,
		signal: AbortSignal,
	): Promise<readonly ParkedEntry[]> {
		const { manager, state } = this.session();
		if (!state.connected) throw new TopologyReadRefusedError("disconnected");
		const stream = parkingStreamName(subscription.topic);
		const subject = parkingSubject(subscription);
		let next = page.after === undefined ? 1 : sequenceAfter(page.after);

		const entries: ParkedEntry[] = [];
		while (entries.length < page.limit) {
			signal.throwIfAborted();
			const stored = await nextStored(manager, stream, subject, next);
			if (stored === null) break;

			entries.push({
				kind: "frame",
				position: String(stored.seq),
				frame: stored.data,
			});
			next = stored.seq + 1;
		}
		return entries;
	}
}

function sequenceAfter(position: string): number {
	const sequence = Number(position);
	if (!SEQUENCE.test(position) || !Number.isSafeInteger(sequence + 1))
		throw unlistedPosition();

	return sequence + 1;
}

async function nextStored(
	manager: JetStreamManager,
	stream: string,
	subject: string,
	seq: number,
): Promise<StoredMsg | null> {
	try {
		return await manager.direct.getMessage(stream, {
			seq,
			next_by_subj: subject,
		});
	} catch (cause) {
		if (deniedPermission(cause))
			throw new TopologyReadRefusedError("permission", cause);
		if (
			cause instanceof RequestError &&
			cause.isNoResponders() &&
			(await streamIsMissing(manager.streams, stream))
		)
			return null;

		throw cause;
	}
}
