import { envelopeCases } from "../../src/cases/envelope-cases";
import { cutShort } from "../../src/frames/cut-short";
import { ofALaterVersion } from "../../src/frames/of-a-later-version";
import { Mutant } from "../mutant";
import { deliversFrame } from "../mutants/delivers-frame";
import { RedrivesUnreadableEntries } from "../mutants/redrives-unreadable-entries";
import { RefusesLargeFrames } from "../mutants/refuses-large-frames";

export const envelopeMutants: Record<keyof typeof envelopeCases, Mutant> = {
	"parks a delivery whose frame is of an envelope version it does not support as unsupported, without running its handler":
		{
			decorator: () => deliversFrame(cutShort),
			failsOn:
				"the delivery parks once with its cause and the bytes it arrived with, and its handler never runs",
		},
	"parks a delivery whose frame is cut short as an invalid envelope, without running its handler":
		{
			decorator: () => deliversFrame(ofALaterVersion),
			failsOn:
				"the delivery parks once with its cause and the bytes it arrived with, and its handler never runs",
		},
	"parks a delivery whose payload is not UTF-8 as an invalid envelope, without running its handler":
		{
			decorator: () => deliversFrame(ofALaterVersion),
			failsOn:
				"the delivery parks once with its cause and the bytes it arrived with, and its handler never runs",
		},
	"parks a delivery whose frame is over the frame limit as an invalid envelope, without running its handler":
		{
			decorator: () => deliversFrame(ofALaterVersion),
			failsOn:
				"the delivery parks once with its cause and the bytes it arrived with, and its handler never runs",
		},
	"drops a broadcast delivery whose frame is of an envelope version it does not support as unsupported, without running its handler":
		{
			decorator: () => deliversFrame(cutShort),
			failsOn:
				"the broadcast delivery drops once with its cause and counts in the subscription's status, and its handler never runs",
		},
	"drops a broadcast delivery whose frame is cut short as an invalid envelope, without running its handler":
		{
			decorator: () => deliversFrame(ofALaterVersion),
			failsOn:
				"the broadcast delivery drops once with its cause and counts in the subscription's status, and its handler never runs",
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
