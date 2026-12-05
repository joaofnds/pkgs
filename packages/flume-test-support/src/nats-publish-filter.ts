import { ConnectionFilter } from "./fault-proxy";
import { FrameReader } from "./frame-reader";
import { natsFrameAt } from "./nats-frame";

const PUBLISHES: ReadonlySet<string> = new Set(["PUB", "HPUB"]);

/** Drops each PUB and HPUB frame a NATS client sends to `subject` while `dropping` answers true, passing every other frame whole. */
export function dropNatsPublishes(
	subject: string,
	dropping: () => boolean = () => true,
): ConnectionFilter {
	const requests = new FrameReader(natsFrameAt);
	return {
		request: (chunk) =>
			Buffer.concat(
				requests
					.read(chunk)
					.filter(
						({ frame }) =>
							!PUBLISHES.has(frame.operation) ||
							frame.args[0] !== subject ||
							!dropping(),
					)
					.map(({ bytes }) => bytes),
			),
		reply: (chunk) => chunk,
	};
}
