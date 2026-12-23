import { TopologyReadRefusedError } from "./topology-read-refused-error";
import { TopologyWriteRefusedError } from "./topology-write-refused-error";

export type PermissionRefusal =
	TopologyReadRefusedError | TopologyWriteRefusedError;

export function refusedPermission(cause: unknown): cause is PermissionRefusal {
	return (
		(cause instanceof TopologyReadRefusedError ||
			cause instanceof TopologyWriteRefusedError) &&
		cause.reason === "permission"
	);
}
