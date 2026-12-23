import {
	DeclarationIncompleteError,
	InvalidDeclarationError,
	ParkingRejectedError,
	PublishRefusedError,
	PublishRejectedError,
	RetireRejectedError,
	TopologyMismatchError,
} from "@joaofnds/flume";

export function refusalOf(error: unknown): unknown {
	if (
		error instanceof PublishRefusedError ||
		error instanceof PublishRejectedError ||
		error instanceof ParkingRejectedError ||
		error instanceof RetireRejectedError
	)
		return error.reason;

	if (error instanceof InvalidDeclarationError) return error.field;

	if (error instanceof TopologyMismatchError)
		return { refused: error.name, field: error.field };

	if (error instanceof DeclarationIncompleteError) return error.targets;

	return error;
}
