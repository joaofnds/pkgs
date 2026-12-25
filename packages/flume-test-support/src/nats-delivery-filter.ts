import { ConnectionFilter } from "./fault-proxy";
import { FrameReader } from "./frame-reader";
import { maybeNatsFrameAt, NatsFrame } from "./nats-frame";

const ARGS_WITH_REPLY: ReadonlyMap<string, number> = new Map([
	["MSG", 4],
	["HMSG", 5],
]);

function maybeReplySubject(frame: NatsFrame): string | undefined {
	if (ARGS_WITH_REPLY.get(frame.operation) !== frame.args.length) {
		return undefined;
	}

	return frame.args[2];
}

export function dropNatsDeliveries(
	replyPrefix: string,
	dropping: () => boolean = () => true,
): ConnectionFilter {
	const replies = new FrameReader(maybeNatsFrameAt);
	return {
		request: (chunk) => chunk,
		reply: (chunk) =>
			Buffer.concat(
				replies
					.read(chunk)
					.filter(
						({ frame }) =>
							!maybeReplySubject(frame)?.startsWith(replyPrefix) || !dropping(),
					)
					.map(({ bytes }) => bytes),
			),
	};
}
