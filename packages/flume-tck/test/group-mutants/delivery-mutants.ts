import { deliveryCases } from "../../src/cases/delivery-cases";
import { Mutant } from "../mutant";
import { ackSettlesNothing } from "../mutants/ack-settles-nothing";
import { countsFreshAsRedelivery } from "../mutants/counts-fresh-as-redelivery";
import { decodesBodiesAsText } from "../mutants/decodes-bodies-as-text";
import { DropsPublishes } from "../mutants/drops-publishes";
import { ForgetsWhileOffline } from "../mutants/forgets-while-offline";
import { IgnoresStop } from "../mutants/ignores-stop";
import { namesAnotherInstance } from "../mutants/names-another-instance";
import { PublishesTwice } from "../mutants/publishes-twice";
import { ReplaysHistoryToNewSubscription } from "../mutants/replays-history-to-new-subscription";
import { stampsAnHourLate } from "../mutants/stamps-an-hour-late";

export const deliveryMutants: Record<keyof typeof deliveryCases, Mutant> = {
	"delivers a freshly published event with delivery count 1": {
		decorator: () => countsFreshAsRedelivery,
		failsOn: "the fresh delivery counts as attempt 1",
	},
	"names no instance on a delivery any instance could have taken": {
		decorator: () => namesAnotherInstance,
		failsOn: "the competing delivery names no instance",
	},
	"stamps a delivered message with the server time it was stored": {
		decorator: () => stampsAnHourLate,
		failsOn:
			"the message's stored time falls between the server times read before and after its publish",
	},
	"delivers a body that is not UTF-8 byte for byte": {
		decorator: () => decodesBodiesAsText,
		failsOn: "the body arrives byte for byte",
	},
	"delivers nothing to a consumer once it is stopped": {
		decorator: () => (healthy) => new IgnoresStop(healthy),
		failsOn: "the stopped consumer receives nothing",
	},
	"starts a new subscription at messages published after it": {
		decorator: () => (healthy) => new ReplaysHistoryToNewSubscription(healthy),
		failsOn: "the subscription receives only the later message",
	},
	"keeps what is published while a subscription has no consumer": {
		decorator: () => {
			const running = new Map<string, number>();
			return (healthy) => new ForgetsWhileOffline(healthy, running);
		},
		failsOn: "the successor handles the event",
	},
	"carries an emitted event to a running subscription": {
		decorator: () => (healthy) => new DropsPublishes(healthy),
		failsOn: "the running subscription handles the event",
	},
	"runs each event once": {
		decorator: () => (healthy) => new PublishesTwice(healthy),
		failsOn: "each event is handled once",
	},
	"settles an event once its handler succeeds, so nothing delivers it again": {
		decorator: () => ackSettlesNothing,
		failsOn: "the broker holds no delivery of charge pending",
	},
};
