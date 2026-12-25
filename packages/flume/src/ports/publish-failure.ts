import { PublishRefusedError } from "./publish-refused-error";
import { PublishRejectedError } from "./publish-rejected-error";
import { PublishUnknownError } from "./publish-unknown-error";

export type PublishFailure =
	PublishRefusedError | PublishRejectedError | PublishUnknownError;

/** False for a mistake in the call, such as a name that is not allowed. */
export function isPublishFailure(error: unknown): error is PublishFailure {
	return (
		error instanceof PublishRefusedError ||
		error instanceof PublishRejectedError ||
		error instanceof PublishUnknownError
	);
}
