import { expect } from "bun:test";

import {
	PermissionViolationError,
	RequestError,
} from "@nats-io/transport-node";

export function deniedByServer(): RequestError {
	return expect.objectContaining({
		constructor: RequestError,
		cause: expect.any(PermissionViolationError),
	});
}
