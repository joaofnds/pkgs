import { SweepPermissions } from "../mechanism/sweep-permissions";
import { DeniedError } from "./denied-error";

export function sweepPermissions(): SweepPermissions {
	return new SweepPermissions((cause) => cause instanceof DeniedError);
}
