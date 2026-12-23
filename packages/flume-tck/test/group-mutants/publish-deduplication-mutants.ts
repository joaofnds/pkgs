import { SystemClock } from "@joaofnds/flume";
import { publishDeduplicationCases } from "../../src/cases/publish-deduplication-cases";
import { Mutant } from "../mutant";
import { DropsRepeatedIds } from "../mutants/drops-repeated-ids";
import { ForgetsIdsAfterASecond } from "../mutants/forgets-ids-after-a-second";
import { PublishesUnderFreshIds } from "../mutants/publishes-under-fresh-ids";

export const publishDeduplicationMutants: Record<
	keyof typeof publishDeduplicationCases,
	Mutant
> = {
	"stores an event emitted twice inside its topic's window once with deduplication on":
		{
			decorator: () => (healthy) => new PublishesUnderFreshIds(healthy),
			failsOn:
				"an event emitted twice with one id inside the window is stored once with deduplication on",
		},
	"stores an event emitted twice inside its topic's window twice with deduplication off":
		{
			decorator: () => {
				const seen = new Set<string>();
				return (healthy) =>
					new DropsRepeatedIds(healthy, seen, ({ producer, value }) =>
						[producer, value].join(":"),
					);
			},
			failsOn:
				"an event emitted twice with one id inside the window is stored twice with deduplication off",
		},
	"stores an event emitted again after its topic's window again with deduplication on":
		{
			decorator: () => {
				const seen = new Set<string>();
				return (healthy) =>
					new DropsRepeatedIds(healthy, seen, ({ producer, value }) =>
						[producer, value].join(":"),
					);
			},
			failsOn: "an emit of the same id after the window is stored",
		},
	"stores an event emitted again inside its topic's window once after a shorter window has ended":
		{
			decorator: () => (healthy) => healthy,
			server: () => new ForgetsIdsAfterASecond({ clock: new SystemClock() }),
			failsOn:
				"an event emitted again once a shorter window on another topic has ended is still stored once",
		},
	"stores one event id emitted by two namespaces twice with deduplication on": {
		decorator: () => {
			const seen = new Set<string>();
			return (healthy) =>
				new DropsRepeatedIds(healthy, seen, ({ value }) => value);
		},
		failsOn:
			"one event id emitted by two namespaces is stored for each with deduplication on",
	},
};
