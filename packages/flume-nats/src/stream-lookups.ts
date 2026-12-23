import {
	JetStreamManager,
	MsgRequest,
	NextMsgRequest,
	StartTimeMsgRequest,
	StoredMsg,
} from "@nats-io/jetstream";

/** The last message on `subject`. */
export function lastOnSubject(
	manager: JetStreamManager,
	{ stream, subject }: { readonly stream: string; readonly subject: string },
): Promise<StoredMsg | undefined> {
	return lookup(manager, stream, { last_by_subj: subject });
}

/** The first message on `subject` at or after the sequence `from`. */
export function firstOnSubject(
	manager: JetStreamManager,
	{
		stream,
		subject,
		from,
	}: {
		readonly stream: string;
		readonly subject: string;
		readonly from: number;
	},
): Promise<StoredMsg | undefined> {
	return lookup(manager, stream, { seq: from, next_by_subj: subject });
}

/** The first message stored at or after `timeMs`. */
export function firstStoredSince(
	manager: JetStreamManager,
	stream: string,
	timeMs: number,
): Promise<StoredMsg | undefined> {
	return lookup(manager, stream, { start_time: new Date(Math.floor(timeMs)) });
}

/** Asks the stream's leader, which has every message the stream acknowledged. */
async function lookup(
	manager: JetStreamManager,
	stream: string,
	query: MsgRequest | NextMsgRequest | StartTimeMsgRequest,
): Promise<StoredMsg | undefined> {
	// The stream get takes `next_by_subj` and `start_time`, though
	// @nats-io/jetstream types its query as `seq` or `last_by_subj`.
	const message = await manager.streams.getMessage(
		stream,
		query as unknown as MsgRequest,
	);

	return message ?? undefined;
}
