import { PublishRefusedError, PublishRejectedError } from "@joaofnds/flume";

export function publishOutcomeOf(
	error: unknown,
): "refused" | "rejected" | "unknown" {
	if (error instanceof PublishRefusedError) return "refused";

	if (error instanceof PublishRejectedError) return "rejected";

	return "unknown";
}
