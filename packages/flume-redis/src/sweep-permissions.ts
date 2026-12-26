import { Clock } from "@joaofnds/flume";
import { SweepPermissions } from "@joaofnds/flume/adapter";

import { isErrorCode } from "./reply-codes";

export function sweepPermissions(clock: Clock): SweepPermissions {
	return new SweepPermissions({
		clock,
		deniedPermission: (cause) => isErrorCode(cause, "NOPERM"),
	});
}
