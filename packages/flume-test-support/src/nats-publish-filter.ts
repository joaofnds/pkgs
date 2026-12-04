import { ConnectionFilter } from "./fault-proxy";
import { Framed, FrameReader } from "./frame-reader";

const LINE_END = "\r\n";

interface Frame extends Framed {
	readonly subject?: string;
}

function frameAt(bytes: Buffer): Frame | undefined {
	const lineEnd = bytes.indexOf(LINE_END);
	if (lineEnd < 0) return undefined;

	const [operation = "", ...args] = bytes
		.subarray(0, lineEnd)
		.toString()
		.split(/[ \t]+/);
	const head = lineEnd + LINE_END.length;
	const operationName = operation.toUpperCase();
	if (operationName !== "PUB" && operationName !== "HPUB")
		return { length: head };

	const length = head + Number(args.at(-1)) + LINE_END.length;
	return bytes.length < length ? undefined : { length, subject: args[0] };
}

/** Drops every PUB and HPUB frame a NATS client sends to `subject`, passing every other frame whole. */
export function dropNatsPublishes(subject: string): ConnectionFilter {
	const requests = new FrameReader(frameAt);
	return {
		request: (chunk) =>
			Buffer.concat(
				requests
					.read(chunk)
					.filter(({ frame }) => frame.subject !== subject)
					.map(({ bytes }) => bytes),
			),
		reply: (chunk) => chunk,
	};
}
