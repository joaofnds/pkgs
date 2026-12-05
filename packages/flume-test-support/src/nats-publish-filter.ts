import { ConnectionFilter } from "./fault-proxy";
import { Framed, FrameReader } from "./frame-reader";
import { MalformedFrameError } from "./malformed-frame-error";

const LINE_END = "\r\n";

interface Frame extends Framed {
	readonly subject?: string;
}

function frameAt(bytes: Buffer): Frame | undefined {
	const lineEnd = bytes.indexOf(LINE_END);
	if (lineEnd < 0) return undefined;

	const line = bytes.subarray(0, lineEnd).toString();
	const [operation = "", ...args] = line.split(/[ \t]+/);
	const head = lineEnd + LINE_END.length;
	const operationName = operation.toUpperCase();
	if (operationName !== "PUB" && operationName !== "HPUB")
		return { length: head };

	const size = args.at(-1) ?? "";
	if (!/^\d+$/.test(size)) throw new MalformedFrameError(line);

	const length = head + Number(size) + LINE_END.length;
	return bytes.length < length ? undefined : { length, subject: args[0] };
}

/** Drops each PUB and HPUB frame a NATS client sends to `subject` while `dropping` answers true, passing every other frame whole. */
export function dropNatsPublishes(
	subject: string,
	dropping: () => boolean = () => true,
): ConnectionFilter {
	const requests = new FrameReader(frameAt);
	return {
		request: (chunk) =>
			Buffer.concat(
				requests
					.read(chunk)
					.filter(({ frame }) => frame.subject !== subject || !dropping())
					.map(({ bytes }) => bytes),
			),
		reply: (chunk) => chunk,
	};
}
