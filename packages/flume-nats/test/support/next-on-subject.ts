import { MsgRequest, NextMsgRequest } from "@nats-io/jetstream";

/** The stream get answers `next_by_subj`, though @nats-io/jetstream types its query as `seq` or `last_by_subj`. */
export function nextOnSubject(subject: string, seq: number): MsgRequest {
	const query: NextMsgRequest = { seq, next_by_subj: subject };
	return query as unknown as MsgRequest;
}
