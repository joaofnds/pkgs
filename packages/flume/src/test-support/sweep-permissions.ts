import { SweepPermissions } from "../mechanism/sweep-permissions";
import { Clock } from "../ports/clock";
import { DeniedError } from "./denied-error";

export function sweepPermissions(clock: Clock): SweepPermissions {
	return new SweepPermissions({
		clock,
		deniedPermission: (cause) => cause instanceof DeniedError,
	});
}
