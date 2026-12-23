import { DeliveredMessage, MAX_LEASE_MS } from "@joaofnds/flume";
import { fenceCases } from "../../src/cases/fence-cases";
import { Mutant } from "../mutant";
import { AcknowledgesRedeliveredParks } from "../mutants/acknowledges-redelivered-parks";
import { AnswersHeldWhenFenced } from "../mutants/answers-held-when-fenced";
import { DropsAcknowledgementOnceFenced } from "../mutants/drops-acknowledgement-once-fenced";
import { EnforcesItsOwnLease } from "../mutants/enforces-its-own-lease";
import { HandsBackWhenFenced } from "../mutants/hands-back-when-fenced";

export const fenceMutants: Record<keyof typeof fenceCases, Mutant> = {
	"fences the extensions and the hand-back of a holder paused past its lease": {
		decorator: () => (healthy) => new AnswersHeldWhenFenced(healthy),
		failsOn:
			"every extension the paused holder makes once it resumes, and its hand-back, finds the delivery fenced",
	},
	"leaves a delivery with the instance that claimed it when a holder paused past its lease hands it back":
		{
			decorator: () => {
				const newest = new Map<string, DeliveredMessage>();

				return (healthy) => new HandsBackWhenFenced(healthy, newest);
			},
			failsOn:
				"the delivery runs once on the paused holder and once on the instance that claimed it, and never again",
		},
	"hands a paused holder's delivery over once the lease a reconcile shortened ends":
		{
			decorator: () => (healthy) =>
				new EnforcesItsOwnLease(healthy, MAX_LEASE_MS),
			failsOn: "another instance claims the delivery once its lease ends",
		},
	"acknowledges what a holder paused past its lease finished": {
		decorator: () => (healthy) => new DropsAcknowledgementOnceFenced(healthy),
		failsOn: "the broker holds no delivery of charge pending",
	},
	"parks once a delivery that a holder paused past its lease and the instance that claimed it both park":
		{
			decorator: () => (healthy) => new AcknowledgesRedeliveredParks(healthy),
			failsOn:
				"the paused holder's park finds the delivery fenced, and the subscription holds the claiming instance's dead letter alone",
		},
};
