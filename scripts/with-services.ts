import { parseOptions } from "./test-services/options.ts";
import { ServiceRun } from "./test-services/service-run.ts";

const run = new ServiceRun(parseOptions(Bun.argv.slice(2)));

process.on("SIGINT", () => run.interrupt("SIGINT"));
process.on("SIGTERM", () => run.interrupt("SIGTERM"));

process.exitCode = await run.run();
