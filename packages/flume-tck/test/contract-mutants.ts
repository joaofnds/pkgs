import { Broker } from "@joaofnds/flume";
import { FakeBroker } from "@joaofnds/flume/testing";
import { ContractCaseName } from "../src";
import { AckSettlesNothing } from "./mutants/ack-settles-nothing";
import { AllToFirstConsumer } from "./mutants/all-to-first-consumer";
import { CountsFreshAsRedelivery } from "./mutants/counts-fresh-as-redelivery";
import { DecodesBodiesAsText } from "./mutants/decodes-bodies-as-text";
import { FirstSubscriptionOnly } from "./mutants/first-subscription-only";
import { ForgetsWhileOffline } from "./mutants/forgets-while-offline";
import { IgnoresStop } from "./mutants/ignores-stop";
import { NackAcknowledges } from "./mutants/nack-acknowledges";
import { NackReachesSibling } from "./mutants/nack-reaches-sibling";
import { PublishesTwice } from "./mutants/publishes-twice";
import { RejectionAcknowledges } from "./mutants/rejection-acknowledges";
import { ReplaysHistoryToNewSubscription } from "./mutants/replays-history-to-new-subscription";
import { StopAcknowledgesUnsettled } from "./mutants/stop-acknowledges-unsettled";

export const ASSERTION = "an assertion";

export interface Mutant {
	readonly broker: (healthy: FakeBroker) => Broker;
	readonly failsOn: string;
}

export const mutants: Record<ContractCaseName, Mutant> = {
	"delivers a freshly published event with delivery count 1": {
		broker: (healthy) => new CountsFreshAsRedelivery(healthy),
		failsOn: ASSERTION,
	},
	"delivers a body that is not UTF-8 byte for byte": {
		broker: (healthy) => new DecodesBodiesAsText(healthy),
		failsOn: ASSERTION,
	},
	"delivers nothing to a consumer once it is stopped": {
		broker: (healthy) => new IgnoresStop(healthy),
		failsOn: "the survivor handles both events",
	},
	"starts a new subscription at messages published after it": {
		broker: (healthy) => new ReplaysHistoryToNewSubscription(healthy),
		failsOn: ASSERTION,
	},
	"keeps what is published while a subscription has no consumer": {
		broker: (healthy) => new ForgetsWhileOffline(healthy),
		failsOn: "the successor handles the event",
	},
	"handles a published event exactly once": {
		broker: (healthy) => new PublishesTwice(healthy),
		failsOn: ASSERTION,
	},
	"settles each delivery across successive consumer lifetimes on one broker": {
		broker: (healthy) => new AckSettlesNothing(healthy),
		failsOn: ASSERTION,
	},
	"redelivers a nacked event with its delivery count raised to 2": {
		broker: (healthy) => new NackAcknowledges(healthy),
		failsOn: "the event is redelivered",
	},
	"redelivers what a stopped consumer left unsettled to a surviving consumer": {
		broker: (healthy) => new StopAcknowledgesUnsettled(healthy),
		failsOn: "the survivor receives the message",
	},
	"redelivers a message whose delivery callback rejected": {
		broker: (healthy) => new RejectionAcknowledges(healthy),
		failsOn: "the message is redelivered",
	},
	"keeps a failing handler from affecting an independent subscription": {
		broker: (healthy) => new NackReachesSibling(healthy),
		failsOn: ASSERTION,
	},
	"splits the work of one subscription across its competing consumers": {
		broker: (healthy) => new AllToFirstConsumer(healthy),
		failsOn: "each consumer holds one event",
	},
	"delivers every event to each independent subscription": {
		broker: (healthy) => new FirstSubscriptionOnly(healthy),
		failsOn: "each subscription handles both events",
	},
};
