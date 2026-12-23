import { SystemClock } from "@joaofnds/flume";
import { Deliver } from "../../src/broker-decorator";
import { broadcastCases } from "../../src/cases/broadcast-cases";
import { Mutant } from "../mutant";
import { AdmitsEveryRedrive } from "../mutants/admits-every-redrive";
import { AllToFirstConsumer } from "../mutants/all-to-first-consumer";
import { KeepsStoppedBroadcastGroups } from "../mutants/keeps-stopped-broadcast-groups";

export const broadcastMutants: Record<keyof typeof broadcastCases, Mutant> = {
	"delivers each broadcast message to every instance running when it was published":
		{
			decorator: () => {
				const first = new Map<string, Deliver>();
				return (healthy) => new AllToFirstConsumer(healthy, first);
			},
			failsOn: "every instance handles the second message",
		},
	"deletes an instance's broadcast position when it stops, so the position holds back no later message":
		{
			decorator: () => (healthy) => healthy,
			server: () =>
				new KeepsStoppedBroadcastGroups({ clock: new SystemClock() }),
			failsOn: "the topic holds 0 messages",
		},
	"refuses to list or redrive the parked messages of a broadcast subscription, of a retired one and of one never declared, each with its cause":
		{
			decorator: () => (healthy) => new AdmitsEveryRedrive(healthy),
			failsOn:
				"listing and redriving each refuse with the cause that the subscription is broadcast, retired or not declared",
		},
};
