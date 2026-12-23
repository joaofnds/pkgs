import { PublishRefusedError, PublishUnknownError } from "@joaofnds/flume";

export function emitOutcome(emit: Promise<void>): Promise<unknown> {
	return emit.then(
		() => "stored",
		(error: unknown) => {
			if (error instanceof PublishRefusedError) return error.reason;

			if (error instanceof PublishUnknownError)
				return `unknown ${error.reason}`;

			return error;
		},
	);
}
