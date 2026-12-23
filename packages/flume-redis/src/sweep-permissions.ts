import { Clock, SweepPermissions } from "@joaofnds/flume";
import { isErrorCode } from "./reply-codes";

export function sweepPermissions(clock: Clock): SweepPermissions {
	return new SweepPermissions({
		clock,
		deniedPermission: (cause) => isErrorCode(cause, "NOPERM"),
	});
}
