import { envelopeCases } from "../../src/cases/envelope-cases";
import { Mutant } from "../mutant";
import { ParksAsFenced } from "../mutants/parks-as-fenced";
import { RedrivesUnreadableEntries } from "../mutants/redrives-unreadable-entries";
import { RefusesEveryAck } from "../mutants/refuses-every-ack";
import { RefusesLargeFrames } from "../mutants/refuses-large-frames";

export const envelopeMutants: Record<keyof typeof envelopeCases, Mutant> = {
	"parks a delivery whose frame is of an envelope version it does not support as unsupported, without running its handler":
		{
			decorator: () => (healthy) => new ParksAsFenced(healthy),
			failsOn: "the delivery is parked",
		},
	"parks a delivery whose frame is cut short as an invalid envelope, without running its handler":
		{
			decorator: () => (healthy) => new ParksAsFenced(healthy),
			failsOn: "the delivery is parked",
		},
	"parks a delivery whose payload is not UTF-8 as an invalid envelope, without running its handler":
		{
			decorator: () => (healthy) => new ParksAsFenced(healthy),
			failsOn: "the delivery is parked",
		},
	"parks a delivery whose frame is over the frame limit as an invalid envelope, without running its handler":
		{
			decorator: () => (healthy) => new ParksAsFenced(healthy),
			failsOn: "the delivery is parked",
		},
	"drops a broadcast delivery whose frame is of an envelope version it does not support as unsupported, without running its handler":
		{
			decorator: () => (healthy) => new RefusesEveryAck(healthy),
			failsOn: "the delivery is dropped",
		},
	"drops a broadcast delivery whose frame is cut short as an invalid envelope, without running its handler":
		{
			decorator: () => (healthy) => new RefusesEveryAck(healthy),
			failsOn: "the delivery is dropped",
		},
	"reads past a parked frame cut short on redrive, leaving it parked and listed as skipped, and moves the message behind it":
		{
			decorator: () => (healthy) => new RedrivesUnreadableEntries(healthy),
			failsOn:
				"the redrive moves the whole event, lists the cut-short frame as skipped, and leaves it parked",
		},
	"stores an emit at the payload bound": {
		decorator: () => (healthy) => new RefusesLargeFrames(healthy),
		failsOn: "an emit at the payload bound is stored",
	},
};
