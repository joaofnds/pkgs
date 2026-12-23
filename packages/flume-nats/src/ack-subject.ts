const PREFIX = "$JS.ACK.";

/** What JetStream writes in the reply subject of a message it delivers. */
export interface AckSubject {
	readonly stream: string;
	readonly consumer: string;
	readonly deliveryCount: number;
	readonly streamSequence: number;
	readonly timestampNanos: bigint;
}

/** Returns `undefined` for a subject JetStream did not write. */
export function parseAckSubject(subject: string): AckSubject | undefined {
	const fields = fieldsOf(subject);
	if (fields === undefined) return undefined;

	const [
		stream,
		consumer,
		deliveryCount,
		streamSequence,
		_consumerSequence,
		timestampNanos,
	] = fields;

	return {
		stream,
		consumer,
		deliveryCount: Number(deliveryCount),
		streamSequence: Number(streamSequence),
		timestampNanos: BigInt(timestampNanos),
	};
}

/** The tokens after the prefix, or after the domain and account hash some servers write behind it. */
function fieldsOf(subject: string): readonly string[] | undefined {
	if (!subject.startsWith(PREFIX)) return undefined;

	const tokens = subject.split(".");
	if (tokens.length === 9) return tokens.slice(2);

	if (tokens.length >= 11) return tokens.slice(4);

	return undefined;
}
