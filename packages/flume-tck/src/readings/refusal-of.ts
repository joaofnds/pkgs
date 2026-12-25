import {
	DeclarationIncompleteError,
	InvalidDeclarationError,
	ParkingRejectedError,
	PublishRefusedError,
	PublishRejectedError,
	RetireRejectedError,
	TopologyMismatchError,
	TopologyReadRefusedError,
} from "@joaofnds/flume";

export function refusalOf(error: unknown): unknown {
	if (
		error instanceof PublishRefusedError ||
		error instanceof PublishRejectedError ||
		error instanceof ParkingRejectedError ||
		error instanceof RetireRejectedError ||
		error instanceof TopologyReadRefusedError
	) {
		return `${error.name}: ${error.reason}`;
	}

	if (
		error instanceof InvalidDeclarationError ||
		error instanceof TopologyMismatchError
	) {
		return `${error.name}: ${error.field}`;
	}

	if (error instanceof DeclarationIncompleteError) return error.targets;

	return error;
}
