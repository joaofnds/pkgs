import { Deliver } from "@joaofnds/flume-test-support";

import { broadcastCases } from "../../src/cases/broadcast-cases";
import { Mutant } from "../mutant";
import { AdmitsEveryRedrive } from "../mutants/admits-every-redrive";
import { AllToFirstConsumer } from "../mutants/all-to-first-consumer";
import { KeepsStoppedBroadcastGroups } from "../mutants/keeps-stopped-broadcast-groups";
import { namesAnotherInstance } from "../mutants/names-another-instance";
import { MutatedServer } from "../mutated-server";

export const broadcastMutants: Record<keyof typeof broadcastCases, Mutant> = {
	"delivers each broadcast message to every instance running when it was published":
		{
			decorator: () => {
				const first = new Map<string, Deliver>();
				return (healthy) => new AllToFirstConsumer(healthy, first);
			},
			failsOn: "every instance handles the second message",
		},
	"names the instance a broadcast delivery went to": {
		decorator: () => namesAnotherInstance,
		failsOn: "each instance's delivery names that instance",
	},
	"deletes an instance's broadcast position when it stops, so the position holds back no later message":
		{
			decorator: () => (healthy) => healthy,
			server: () => new MutatedServer(new KeepsStoppedBroadcastGroups()),
			failsOn: "the topic holds 0 messages",
		},
	"refuses to list or redrive the parked messages of a broadcast subscription":
		{
			decorator: () => (healthy) => new AdmitsEveryRedrive(healthy),
			failsOn: "listing and redriving are each refused as broadcast",
		},
};
