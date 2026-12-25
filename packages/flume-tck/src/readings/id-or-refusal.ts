import { ParkedMessage } from "@joaofnds/flume";

export type IdOrRefusal =
	{ readonly id: string | undefined } | { readonly refusedBy: string };

export function idOrRefusal(message: ParkedMessage): IdOrRefusal {
	if (message.kind === "undecodable") return { refusedBy: message.error.name };

	return { id: message.eventId };
}
