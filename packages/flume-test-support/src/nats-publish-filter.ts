import { ConnectionFilter } from "./fault-proxy";
import { FrameReader } from "./frame-reader";
import { maybeNatsFrameAt } from "./nats-frame";

const PUBLISHES: ReadonlySet<string> = new Set(["PUB", "HPUB"]);

export function dropNatsPublishes(
	subject: string,
	dropping: () => boolean = () => true,
): ConnectionFilter {
	const requests = new FrameReader(maybeNatsFrameAt);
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
