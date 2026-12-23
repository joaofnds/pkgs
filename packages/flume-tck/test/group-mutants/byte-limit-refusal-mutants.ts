import { SystemClock } from "@joaofnds/flume";
import { FakeServer } from "@joaofnds/flume/testing";
import { byteLimitRefusalCases } from "../../src/cases/byte-limit-refusal-cases";
import { Mutant } from "../mutant";

export const byteLimitRefusalMutants: Record<
	keyof typeof byteLimitRefusalCases,
	Mutant
> = {
	"refuses a topic declared with maxBytes": {
		decorator: () => (healthy) => healthy,
		server: () =>
			new FakeServer({ clock: new SystemClock(), capsTopicBytes: true }),
		failsOn: "the start is refused naming retention.maxBytes",
	},
};
