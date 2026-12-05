import { ConnectionFilter } from "./fault-proxy";
import { FrameReader } from "./frame-reader";
import { NatsFrame, natsFrameAt } from "./nats-frame";

const ARGS_WITH_REPLY: ReadonlyMap<string, number> = new Map([
	["MSG", 4],
	["HMSG", 5],
]);

function replySubject(frame: NatsFrame): string | undefined {
	if (ARGS_WITH_REPLY.get(frame.operation) !== frame.args.length)
		return undefined;

	return frame.args[2];
}

/** Drops each MSG and HMSG frame the NATS server sends whose reply subject starts with `replyPrefix` while `dropping` answers true, passing every other frame whole, the way a delivery lost in transit never reaches its consumer. */
export function dropNatsDeliveries(
	replyPrefix: string,
	dropping: () => boolean = () => true,
): ConnectionFilter {
	const replies = new FrameReader(natsFrameAt);
	return {
		request: (chunk) => chunk,
		reply: (chunk) =>
			Buffer.concat(
				replies
					.read(chunk)
					.filter(
						({ frame }) =>
							!replySubject(frame)?.startsWith(replyPrefix) || !dropping(),
					)
					.map(({ bytes }) => bytes),
			),
	};
}
