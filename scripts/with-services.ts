import { randomUUID } from "node:crypto";

import { parseOptions } from "./test-services/options.ts";
import { ServiceRun } from "./test-services/service-run.ts";

const run = new ServiceRun(parseOptions(Bun.argv.slice(2)), {
	id: randomUUID(),
	sleep: Bun.sleep,
});

process.on("SIGINT", () => run.interrupt("SIGINT"));
process.on("SIGTERM", () => run.interrupt("SIGTERM"));

process.exitCode = await run.run();
