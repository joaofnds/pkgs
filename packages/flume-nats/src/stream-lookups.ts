import {
	JetStreamManager,
	MsgRequest,
	NextMsgRequest,
	StartTimeMsgRequest,
	StoredMsg,
} from "@nats-io/jetstream";

export function maybeLastOnSubject(
	manager: JetStreamManager,
	{ stream, subject }: { readonly stream: string; readonly subject: string },
): Promise<StoredMsg | undefined> {
	return maybeFromLeader(manager, stream, { last_by_subj: subject });
}

export function maybeFirstOnSubject(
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
	return maybeFromLeader(manager, stream, { seq: from, next_by_subj: subject });
}

export function maybeFirstStoredSince(
	manager: JetStreamManager,
	stream: string,
	timeMs: number,
): Promise<StoredMsg | undefined> {
	return maybeFromLeader(manager, stream, {
		start_time: new Date(Math.floor(timeMs)),
	});
}

async function maybeFromLeader(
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
