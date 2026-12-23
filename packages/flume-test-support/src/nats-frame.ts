import { Framed } from "./frame-reader";
import { MalformedFrameError } from "./malformed-frame-error";

const LINE_END = "\r\n";
const PAYLOAD_OPERATIONS: ReadonlySet<string> = new Set([
	"PUB",
	"HPUB",
	"MSG",
	"HMSG",
]);

export interface NatsFrame extends Framed {
	readonly operation: string;
	readonly args: readonly string[];
}

/** Reads one NATS protocol frame: its control line, and for a frame that carries a payload, the payload its last argument sizes. */
export function natsFrameAt(bytes: Buffer): NatsFrame | undefined {
	const lineEnd = bytes.indexOf(LINE_END);
	if (lineEnd < 0) return undefined;

	const line = bytes.subarray(0, lineEnd).toString();
	const [operation = "", ...args] = line.split(/[ \t]+/);
	const operationName = operation.toUpperCase();
	const head = lineEnd + LINE_END.length;

	if (!PAYLOAD_OPERATIONS.has(operationName))
		return { length: head, operation: operationName, args };

	const size = args.at(-1) ?? "";
	if (!/^\d+$/.test(size)) throw new MalformedFrameError(line);

	const length = head + Number(size) + LINE_END.length;

	return bytes.length < length
		? undefined
		: { length, operation: operationName, args };
}
