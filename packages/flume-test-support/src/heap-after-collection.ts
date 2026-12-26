import { memoryUsage } from "node:process";

import { gc } from "bun";

export function heapAfterCollection(): number {
	gc(true);
	return memoryUsage().heapUsed;
}
