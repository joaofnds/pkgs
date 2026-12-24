import { ParkedMessage } from "@joaofnds/flume";

export function maybeParkedId(message: ParkedMessage): string | undefined {
	if (message.kind === "undecodable") return message.error.name;

	return message.eventId?.value;
}
