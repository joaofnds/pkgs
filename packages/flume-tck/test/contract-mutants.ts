import { MAX_LEASE_MS, SystemClock } from "@joaofnds/flume";
import { FakeServer, MIN_LEASE_MS } from "@joaofnds/flume/testing";
import { Deliver } from "../src/broker-decorator";
import { ContractCaseName } from "../src/contract-cases";
import { CONTROL_REMOVED } from "../src/setups/prompt-reader";
import { StoreWithServerTimeAhead } from "../src/store-with-server-time-ahead";
import { Mutant } from "./mutant";
import { AckSettlesNothing } from "./mutants/ack-settles-nothing";
import { AcknowledgesRedeliveredParks } from "./mutants/acknowledges-redelivered-parks";
import { AcknowledgesRefusedParks } from "./mutants/acknowledges-refused-parks";
import { AdmitsEveryRedrive } from "./mutants/admits-every-redrive";
import { AllToFirstConsumer } from "./mutants/all-to-first-consumer";
import { AnswersHeldWhenFenced } from "./mutants/answers-held-when-fenced";
import { CapsTheFleet } from "./mutants/caps-the-fleet";
import { ConnectsOnce } from "./mutants/connects-once";
import {
	CountsAnotherSweepsRemovals,
	LastCount,
} from "./mutants/counts-another-sweeps-removals";
import { CountsEveryDeliveryAsFirst } from "./mutants/counts-every-delivery-as-first";
import { CountsEveryRemovalAsNeverDelivered } from "./mutants/counts-every-removal-as-never-delivered";
import { CountsFreshAsRedelivery } from "./mutants/counts-fresh-as-redelivery";
import { CountsOnlyDeliveriesItReceives } from "./mutants/counts-only-deliveries-it-receives";
import { CreatesPositionsAtNew } from "./mutants/creates-positions-at-new";
import { CreatesPositionsAtRetained } from "./mutants/creates-positions-at-retained";
import { CreatesPositionsOnDeletedTopics } from "./mutants/creates-positions-on-deleted-topics";
import { CreatesTopicsOnce } from "./mutants/creates-topics-once";
import { CreatesTopicsWithStrategy } from "./mutants/creates-topics-with-strategy";
import { CreatesTopicsWithoutLimits } from "./mutants/creates-topics-without-limits";
import { DecodesBodiesAsText } from "./mutants/decodes-bodies-as-text";
import { DeletesNoPositions } from "./mutants/deletes-no-positions";
import { DeletesNoTopics } from "./mutants/deletes-no-topics";
import { DropsAcknowledgementOnceFenced } from "./mutants/drops-acknowledgement-once-fenced";
import { DropsAcksOfRedeliveries } from "./mutants/drops-acks-of-redeliveries";
import { DropsAcksOnceStopping } from "./mutants/drops-acks-once-stopping";
import { DropsPublishes } from "./mutants/drops-publishes";
import { DropsRepeatedIds } from "./mutants/drops-repeated-ids";
import { EnforcesItsOwnLease } from "./mutants/enforces-its-own-lease";
import { ExtendsNothing } from "./mutants/extends-nothing";
import { FirstSubscriptionOnly } from "./mutants/first-subscription-only";
import { FleetSeats } from "./mutants/fleet-seats";
import { ForgetsIdsAfterASecond } from "./mutants/forgets-ids-after-a-second";
import { ForgetsWhileOffline } from "./mutants/forgets-while-offline";
import { HandsNothingBack } from "./mutants/hands-nothing-back";
import { IgnoresLostPositions } from "./mutants/ignores-lost-positions";
import { IgnoresStop } from "./mutants/ignores-stop";
import { KeepsFirstEntryReads } from "./mutants/keeps-first-entry-reads";
import { KeepsStoppedBroadcastGroups } from "./mutants/keeps-stopped-broadcast-groups";
import { ListsFromTheStart } from "./mutants/lists-from-the-start";
import { ListsNoSubscriptions } from "./mutants/lists-no-subscriptions";
import { ListsOnlyDeadLetters } from "./mutants/lists-only-dead-letters";
import { ListsUnderTheJoinedName } from "./mutants/lists-under-the-joined-name";
import { NackAcknowledges } from "./mutants/nack-acknowledges";
import { NackReachesSibling } from "./mutants/nack-reaches-sibling";
import { OwnsSubscriptionEntriesAsTopic } from "./mutants/owns-subscription-entries-as-topic";
import { ParksAsFenced } from "./mutants/parks-as-fenced";
import { ParksWithoutDeduplication } from "./mutants/parks-without-deduplication";
import { PublishesToDeletedTopics } from "./mutants/publishes-to-deleted-topics";
import { PublishesTwice } from "./mutants/publishes-twice";
import { PublishesUnderFreshIds } from "./mutants/publishes-under-fresh-ids";
import { ReadsEveryEntryAsAbsent } from "./mutants/reads-every-entry-as-absent";
import { ReadsEveryRouteAsTopic } from "./mutants/reads-every-route-as-topic";
import { ReadsEveryTopicEntryAsPresent } from "./mutants/reads-every-topic-entry-as-present";
import { ReconcilesNoTopics } from "./mutants/reconciles-no-topics";
import { RecordsNoLosses } from "./mutants/records-no-losses";
import { RecreatesExistingTopics } from "./mutants/recreates-existing-topics";
import { RedrivesToTheTopic } from "./mutants/redrives-to-the-topic";
import { RedrivesUnreadableEntries } from "./mutants/redrives-unreadable-entries";
import { RefusesAcksOnceStopping } from "./mutants/refuses-acks-once-stopping";
import { RefusesEveryAck } from "./mutants/refuses-every-ack";
import { RefusesExistingPositions } from "./mutants/refuses-existing-positions";
import { RefusesLargeFrames } from "./mutants/refuses-large-frames";
import { RefusesLengthsOfDeletedTopics } from "./mutants/refuses-lengths-of-deleted-topics";
import { RejectionAcknowledges } from "./mutants/rejection-acknowledges";
import { ReplacesEntriesBlindly } from "./mutants/replaces-entries-blindly";
import { ReplacesUnreadableEntries } from "./mutants/replaces-unreadable-entries";
import { ReplaysHistoryToNewSubscription } from "./mutants/replays-history-to-new-subscription";
import { ReportsDeletedTopicsAsPresent } from "./mutants/reports-deleted-topics-as-present";
import { ReportsLossAsFailure } from "./mutants/reports-loss-as-failure";
import { ReportsLostParkingAsLostPosition } from "./mutants/reports-lost-parking-as-lost-position";
import { ReportsNoSettings } from "./mutants/reports-no-settings";
import { ReportsParkingLossAsTopologyLoss } from "./mutants/reports-parking-loss-as-topology-loss";
import { ReportsReplacementsWithoutWriting } from "./mutants/reports-replacements-without-writing";
import { ReportsTheDeclaredLease } from "./mutants/reports-the-declared-lease";
import { RetriesAtOnce } from "./mutants/retries-at-once";
import { RunsPastItsSlots } from "./mutants/runs-past-its-slots";
import { SeesOnlyItsOwnEntries } from "./mutants/sees-only-its-own-entries";
import { SizesEntriesAtFirstWrite } from "./mutants/sizes-entries-at-first-write";
import { SpendsAttemptsBehindParks } from "./mutants/spends-attempts-behind-parks";
import { StampsAnHourLate } from "./mutants/stamps-an-hour-late";
import { StoresAnotherLease } from "./mutants/stores-another-lease";
import { StoresWhileDisconnected } from "./mutants/stores-while-disconnected";
import { SwapsLagAndParked } from "./mutants/swaps-lag-and-parked";
import { WritesEntriesOnlyForCreatedResources } from "./mutants/writes-entries-only-for-created-resources";
import { WritesNoEntries } from "./mutants/writes-no-entries";
import { retentionMutant } from "./retention-mutant";
import { topologyMutant } from "./topology-mutant";

const MINUTE_MS = 60_000;

export const mutants: Record<ContractCaseName, Mutant> = {
	"shows in status() what each subscription has yet to receive as its lag and what its parking holds":
		{
			decorator: () => retentionMutant((sweep) => new SwapsLagAndParked(sweep)),
			failsOn:
				"status() shows a subscription that parked every event with no lag and every event parked, and a subscription with no running instance with every event as its lag and none parked",
		},
	"counts each message the sweep removed before a subscription confirmed it, by whether the subscription had received it":
		{
			decorator: () =>
				retentionMutant(
					(sweep) => new CountsEveryRemovalAsNeverDelivered(sweep),
				),
			failsOn:
				"a subscription's gaps count each removed message it had yet to receive as never delivered and each it held as removed while pending, each count under the broker's bound, the probes' gap events add up to the same counts, and the held delivery still settles",
		},
	"counts what the sweep removed before each broadcast instance confirmed it into the subscription's totals":
		{
			decorator: () =>
				retentionMutant(
					(sweep) => new CountsEveryRemovalAsNeverDelivered(sweep),
				),
			failsOn:
				"the subscription's one set of totals counts what each broadcast instance had yet to receive and what each held, and the probes' gap events add up to the same counts",
		},
	"leaves the gap totals of a topic two instances sweep at once equal to what the sweeps removed":
		{
			decorator: () => {
				const last = new Map<string, LastCount>();
				const recounted = new Map<string, number>();

				return retentionMutant(
					(sweep, healthy) =>
						new CountsAnotherSweepsRemovals(sweep, healthy, last, recounted),
				);
			},
			failsOn:
				"two instances sweeping a topic at once leave each instance's totals and the gap events of both probes counting each removed message once",
		},
	"writes each entry of a first declaration with its owner and the server time":
		{
			decorator: () => topologyMutant((store) => new WritesNoEntries(store)),
			failsOn:
				"each entry names its owner and a first-declared time read during the start",
		},
	"writes the entries of a topic and position that have none": {
		decorator: () =>
			topologyMutant(
				(store) => new WritesEntriesOnlyForCreatedResources(store),
			),
		failsOn: "the start writes an entry for each resource it adopts",
	},
	"reports each broker setting a topic created elsewhere holds as drift": {
		decorator: () => topologyMutant((store) => new ReportsNoSettings(store)),
		failsOn: "the start reports each differing broker setting as drift",
	},
	"reports what the record holds differently from a later declaration as drift without overwriting it":
		{
			decorator: () =>
				topologyMutant((store) => new SeesOnlyItsOwnEntries(store)),
			failsOn:
				"the later start reports each setting the record holds differently, and the earlier instance, which matches the record, reports none",
		},
	"holds a subscription on an undeclared topic in starting until the owner declares it":
		{
			decorator: () =>
				topologyMutant((store) => new ReadsEveryTopicEntryAsPresent(store)),
			failsOn:
				"the start resolves with the subscription waiting in starting, and once admitted it handles the owner's event",
		},
	"rejects an emit to an undeclared topic as not declared until the owner declares it":
		{
			decorator: () =>
				topologyMutant((store) => new ReadsEveryEntryAsAbsent(store)),
			failsOn:
				"an emit is rejected as not declared before the owner declares the topic and stored after",
		},
	"starts a retained subscription on a window topic at the oldest message the topic holds":
		{
			decorator: () =>
				topologyMutant((store) => new CreatesPositionsAtNew(store)),
			failsOn:
				"the retained subscription handles what the topic held before its first declaration",
		},
	"refuses a retained start on an untilAcknowledged topic without creating its position":
		{
			decorator: () =>
				topologyMutant((store) => new ReadsEveryEntryAsAbsent(store)),
			failsOn:
				"the start is refused naming from, and the subscription has no position",
		},
	"starts a verifying instance over what a deploy step declared, leaving the entries as written":
		{
			decorator: () =>
				topologyMutant((store) => new ReadsEveryEntryAsAbsent(store)),
			failsOn:
				"the verifying start runs the subscription and leaves both entries as the deploy step wrote them",
		},
	"ends the subscriptions of a missing topic as not declared when verifying, creating nothing for them, and starts the rest":
		{
			decorator: () =>
				topologyMutant((store) => new ReadsEveryTopicEntryAsPresent(store)),
			failsOn:
				"the missing topic's subscription ends as not declared with no topic, position or entry created, and the declared topic's subscription runs",
		},
	"declares a topic and subscription two instances first declare at once as one entry and one set of resources":
		{
			decorator: () => {
				const created = new Set<string>();
				return topologyMutant(
					(store) => new RefusesExistingPositions(store, created),
				);
			},
			failsOn:
				"both starts resolve, the topic and subscription each have an entry, and the instances handle each event once between them",
		},
	"records a declaration stating the defaults and one omitting them as the same entries, each subscription's owned by its namespace":
		{
			decorator: () =>
				topologyMutant((store) => new OwnsSubscriptionEntriesAsTopic(store)),
			failsOn:
				"the declaration omitting the defaults reports no drift and leaves the entries as the stated one wrote them, and the billing subscription's entry is owned by billing",
		},
	"loses no pending or unread event when a racing first declaration creates the topic and its positions again":
		{
			decorator: () =>
				topologyMutant((store) => new RecreatesExistingTopics(store)),
			failsOn: "both subscriptions handle both events",
		},
	"writes an owned topic's reconciled settings to its entry, keeping its owner and first declaration time":
		{
			decorator: () =>
				topologyMutant((store) => new ReportsReplacementsWithoutWriting(store)),
			failsOn:
				"the reconciled entry holds the declared settings with the owner, first-declared time and state it had",
		},
	"refuses a reconciled strategy change with a topology mismatch, leaving the entry as it was":
		{
			decorator: () =>
				topologyMutant((store) => new ReadsEveryEntryAsAbsent(store)),
			failsOn:
				"the reconcile is refused naming the strategy, and the entry keeps the strategy it recorded",
		},
	"leaves a topic another namespace owns as it is on reconcile and reports its drift":
		{
			decorator: () =>
				topologyMutant((store) => new ReadsEveryEntryAsAbsent(store)),
			failsOn:
				"the entry keeps its owner's settings, and the reconcile reports each setting it holds differently as drift",
		},
	"writes a subscription's reconciled maximum attempts to its entry, keeping its first declaration time":
		{
			decorator: () =>
				topologyMutant((store) => new ReportsReplacementsWithoutWriting(store)),
			failsOn:
				"the reconciled subscription entry holds the declared maximum attempts with the first-declared time and state it had",
		},
	"brings a running instance's drift in line with a reconcile within one re-read period":
		{
			decorator: () =>
				topologyMutant((store) => new KeepsFirstEntryReads(store)),
			failsOn:
				"the running instance reports no drift once it re-reads the reconciled entry",
		},
	"ends a retired topic and its retired subscription on reconcile, leaving their tombstones and creating no stream":
		{
			decorator: () => topologyMutant((store) => new DeletesNoTopics(store)),
			failsOn:
				"the reconcile names the topic and the subscription retired, leaves both tombstones as they were, and creates no stream",
		},
	"names a topic whose stream was deleted outside flume as lost on reconcile, with its subscription, and reconciles the other topics":
		{
			decorator: () =>
				topologyMutant((store) => new ReportsDeletedTopicsAsPresent(store)),
			failsOn:
				"the reconcile names the topic and the subscription lost, leaves both their entries as they were, and brings the other topic in line",
		},
	"refuses a reconciled delivery change with a topology mismatch, leaving the entry as it was":
		{
			decorator: () =>
				topologyMutant((store) => new ReadsEveryEntryAsAbsent(store)),
			failsOn:
				"the reconcile is refused naming the delivery, and the subscription entry keeps the delivery it recorded",
		},
	"recreates a lost position empty and keeps a present one with what it holds":
		{
			decorator: () =>
				topologyMutant((store) => new CreatesPositionsAtRetained(store)),
			failsOn:
				"the recreated subscription handles only the event emitted after it, and the kept one also handles the event it held",
		},
	"lets one of several writers holding the same read replace an entry": {
		decorator: () =>
			topologyMutant((store) => new ReplacesEntriesBlindly(store)),
		failsOn: "exactly one of the writers that read the same entry replaces it",
	},
	"carries an emitted event to a competing handler": {
		decorator: () => (healthy) => new DropsPublishes(healthy),
		failsOn: "the running subscription handles the event",
	},
	"carries an event emitted while its subscription is stopped to the next start":
		{
			decorator: () => {
				const running = new Map<string, number>();
				return (healthy) => new ForgetsWhileOffline(healthy, running);
			},
			failsOn: "the next start handles the event emitted while stopped",
		},
	"delivers a freshly published event with delivery count 1": {
		decorator: () => (healthy) => new CountsFreshAsRedelivery(healthy),
		failsOn: "the fresh delivery counts as attempt 1",
	},
	"stamps a delivered message with the server time it was stored": {
		decorator: () => (healthy) => new StampsAnHourLate(healthy),
		failsOn:
			"the message's stored time falls between the server times read before and after its publish",
	},
	"delivers a body that is not UTF-8 byte for byte": {
		decorator: () => (healthy) => new DecodesBodiesAsText(healthy),
		failsOn: "the body arrives byte for byte",
	},
	"delivers nothing to a consumer once it is stopped": {
		decorator: () => (healthy) => new IgnoresStop(healthy),
		failsOn: "the survivor receives both events",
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
	"handles a published event exactly once": {
		decorator: () => (healthy) => new PublishesTwice(healthy),
		failsOn: "each event is handled once",
	},
	"settles each delivery across successive consumer lifetimes on one broker": {
		decorator: () => (healthy) => new AckSettlesNothing(healthy),
		failsOn: "the last consumer receives nothing an earlier one settled",
	},
	"keeps a delivery from redelivery while its handler runs past the lease": {
		decorator: () => (healthy) => new ExtendsNothing(healthy),
		failsOn: "the event runs once, as attempt 1, through four leases",
	},
	"holds a delivery for the lease its record holds, whatever lease the holder declares":
		{
			decorator: () => (healthy) =>
				new EnforcesItsOwnLease(
					topologyMutant((store) => new ReportsTheDeclaredLease(store))(
						healthy,
					),
					MIN_LEASE_MS,
				),
			failsOn:
				"the event runs once, as attempt 1, through four of the recorded leases",
		},
	"stores a 30 s lease in the entry of a subscription declared with none": {
		decorator: () => topologyMutant((store) => new StoresAnotherLease(store)),
		failsOn:
			"the subscription's entry holds the default settings, a lease of 30 s among them",
	},
	"runs a deploy step's declare and retire and then starts on one instance": {
		decorator: () => (healthy) => new ConnectsOnce(healthy),
		failsOn:
			"the declare, the retire and the start each resolve on one instance",
	},
	"runs no more handlers at once on an instance than its slots, four by default":
		{
			decorator: () => (healthy) => new RunsPastItsSlots(healthy),
			failsOn:
				"each instance runs as many events as its slots, and reads none it cannot run",
		},
	"runs the slots of every instance at once, with no ceiling across the fleet":
		{
			decorator: () => {
				const seats = new FleetSeats(64);
				return (healthy) => new CapsTheFleet(healthy, seats);
			},
			failsOn: "every instance runs as many events as its slots",
		},
	"fences a holder paused past its lease, which then hands nothing back": {
		decorator: () => (healthy) => new AnswersHeldWhenFenced(healthy),
		failsOn:
			"every extension the paused holder makes once it resumes finds the delivery fenced",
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
	"aborts a handler at its deadline and hands its delivery back": {
		decorator: () => (healthy) => new HandsNothingBack(healthy),
		failsOn: "the handed-back delivery runs again",
	},
	"runs a delivery whose handler always fails on each of its attempts, then parks it as exhausted":
		{
			decorator: () => (healthy) => new ParksAsFenced(healthy),
			failsOn: "the delivery is parked",
		},
	"parks a delivery whose handler throws PermanentFailure on its first delivery":
		{
			decorator: () => (healthy) => new ParksAsFenced(healthy),
			failsOn: "the delivery is parked",
		},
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
	"parks a delivery its codec refuses with PermanentFailure on its first delivery without running its handler":
		{
			decorator: () => (healthy) => new ParksAsFenced(healthy),
			failsOn: "the delivery is parked",
		},
	"parks a failing delivery as retention-deadline when its message is too close to its topic's age for a retry":
		{
			decorator: () => (healthy) => new StampsAnHourLate(healthy),
			failsOn:
				"the handler runs once, then the delivery parks as retention-deadline",
		},
	"acknowledges a delivery whose handler succeeds when its message is close to its topic's age":
		{
			decorator: () => (healthy) => new RefusesEveryAck(healthy),
			failsOn: "the delivery settles or is retried",
		},
	"retries a failing delivery its topic's age leaves time for, measured on the server's clock while the instance's clock runs ahead":
		{
			decorator: () =>
				topologyMutant(
					(store) => new StoreWithServerTimeAhead(store, MINUTE_MS),
				),
			failsOn:
				"the failed delivery is retried and its retry acknowledged, not parked",
		},
	"lists a subscription's parked messages oldest first, a page at a time, each with its cause and delivery count, and none of a sibling subscription's":
		{
			decorator: () => (healthy) => new ListsFromTheStart(healthy),
			failsOn:
				"each page lists the subscription's own parked messages oldest first, and the next page starts after the last position listed",
		},
	"retries a failing redriven delivery whatever its topic's age, since its redrive route has none":
		{
			decorator: () => (healthy) => new ReadsEveryRouteAsTopic(healthy),
			failsOn:
				"the redriven delivery is retried and its retry acknowledged, not parked again",
		},
	"keeps the parked messages of two subscriptions apart when one's namespace and name join into the other's":
		{
			decorator: () => (healthy) => new ListsUnderTheJoinedName(healthy),
			failsOn: "each subscription lists only the message it parked itself",
		},
	"lists a parked record whose bytes do not decode, in its place among the subscription's parked messages, with the error that refused them":
		{
			decorator: () => (healthy) => new ListsOnlyDeadLetters(healthy),
			failsOn:
				"the listing holds the undecodable record between the two parked messages, with the error that refused it",
		},
	"redrives a subscription's parked messages back to it alone as first attempts, each once however many instances redrive at once":
		{
			decorator: () => (healthy) => new RedrivesToTheTopic(healthy),
			failsOn:
				"each parked charge runs once more as its first attempt, no refund runs again, and the parking is left empty",
		},
	"parks once a delivery that a holder paused past its lease and the instance that claimed it both park":
		{
			decorator: () => (healthy) => new AcknowledgesRedeliveredParks(healthy),
			failsOn:
				"the paused holder's park finds the delivery fenced, and the subscription holds the claiming instance's dead letter alone",
		},
	"parks a delivery once when the instance that parked it dies before acknowledging it, and another instance parks it again":
		{
			decorator: () => (healthy) => healthy,
			server: () => new ParksWithoutDeduplication({ clock: new SystemClock() }),
			failsOn: "the subscription holds one parked message for the delivery",
		},
	"ends a subscription as lost when its park finds the parking deleted outside flume, and parks the delivery it left pending once a recreate makes the parking again":
		{
			decorator: () => (healthy) => new AcknowledgesRefusedParks(healthy),
			failsOn: "the recreated subscription parks the delivery",
		},
	"counts an unknown number of expired parked messages for a subscription whose park finds its parking deleted, and no gap":
		{
			decorator: () => (healthy) =>
				new ReportsParkingLossAsTopologyLoss(healthy),
			failsOn: "the park that found the parking deleted is counted",
		},
	"ends as lost and counts an unknown number of expired parked messages, and no gap, for a subscription whose parking was deleted while no instance ran":
		{
			decorator: () =>
				topologyMutant((store) => new ReportsLostParkingAsLostPosition(store)),
			failsOn: "the lost parking is counted",
		},
	"reports a refused park and leaves its delivery pending, then parks it on a later delivery once parking writes succeed":
		{
			decorator: () => (healthy) => new AcknowledgesRefusedParks(healthy),
			failsOn: "the delivery is parked",
		},
	"keeps a delivery past its attempts pending while its parks are refused, refusing its park on every delivery, and parks it as delivery-limit once parking writes succeed":
		{
			decorator: () => (healthy) => new AcknowledgesRefusedParks(healthy),
			failsOn: "the park is refused on three deliveries",
		},
	"runs a failing delivery for the maximum attempts its record holds rather than the ones its instance declares, and reports the difference as drift":
		{
			decorator: () =>
				topologyMutant((store) => new SeesOnlyItsOwnEntries(store)),
			failsOn:
				"the handler runs once per attempt the record allows, the delivery parks as exhausted on the last, and the instance reports the maximum attempts it declares differently",
		},
	"runs each delivery within its maximum attempts while a park holds the subscription's only slot, and parks none it did not run":
		{
			decorator: () => (healthy) => new SpendsAttemptsBehindParks(healthy),
			failsOn:
				"the retry that fell due behind the held park runs at its next attempt once the slot frees, and each event parks only after its handler ran",
		},
	"parks a delivery whose handler crashes its instance on every run as delivery-limit once its count passes the maximum attempts, without running it again":
		{
			decorator: () => (healthy) => new CountsEveryDeliveryAsFirst(healthy),
			failsOn: "the delivery is parked",
		},
	"parks a delivery lost in transit on its last attempt as delivery-limit, without running it":
		{
			decorator: () => (healthy) => new CountsOnlyDeliveriesItReceives(healthy),
			failsOn:
				"the lost attempt counts, so the delivery read again past its only attempt parks as delivery-limit with its count and never runs",
		},
	"parks a delivery lost in transit as exhausted when its handler fails at its last count, after fewer runs than its maximum attempts":
		{
			decorator: () => (healthy) => new CountsOnlyDeliveriesItReceives(healthy),
			failsOn: "the delivery is parked",
		},
	"starts each retry of a failing delivery inside the retry curve's bound": {
		decorator: () => (healthy) => new RetriesAtOnce(healthy),
		failsOn:
			"each retry starts no earlier than its jittered delay allows and no later than its delay plus the adapter's lateness",
	},
	"redelivers a nacked event with its delivery count raised to 2": {
		decorator: () => (healthy) => new NackAcknowledges(healthy),
		failsOn: "the event is redelivered",
	},
	"acknowledges a handler that finishes while its instance stops, so no instance runs its event again":
		{
			decorator: () => (healthy) => new DropsAcksOnceStopping(healthy),
			failsOn: "the broker holds no delivery of charge pending",
		},
	"hands a competing delivery whose handler still runs at the stop cutoff to a surviving instance as its next attempt":
		{
			decorator: () => (healthy) => new NackAcknowledges(healthy),
			failsOn: "the survivor receives the event",
		},
	"settles nothing for a handler that finishes after its instance stopped, reports it, and delivers its event again":
		{
			decorator: () => (healthy) => new NackAcknowledges(healthy),
			failsOn: "the survivor receives the event",
		},
	"drops a broadcast delivery whose handler still runs at the stop cutoff, and reports it dropped as stopped":
		{
			decorator: () => (healthy) => new RefusesAcksOnceStopping(healthy),
			failsOn: "the stop drops the running broadcast delivery as stopped",
		},
	"redelivers a message whose delivery callback rejected": {
		decorator: () => (healthy) => new RejectionAcknowledges(healthy),
		failsOn: "the message is redelivered",
	},
	"keeps a failing handler from affecting an independent subscription": {
		decorator: () => (healthy) => new NackReachesSibling(healthy),
		failsOn: "the independent subscription handles each event once",
	},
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
	"runs a failing broadcast delivery again in place on each of its attempts, then drops it as exhausted and counts it":
		{
			decorator: () => (healthy) => new RefusesEveryAck(healthy),
			failsOn: "the delivery is dropped",
		},
	"drops a broadcast delivery whose handler throws PermanentFailure, without running it again, and counts it":
		{
			decorator: () => (healthy) => new RefusesEveryAck(healthy),
			failsOn: "the delivery is dropped",
		},
	"drops a failing broadcast delivery as retention-deadline when its message is too close to its topic's age for a retry, and counts it":
		{
			decorator: () => (healthy) => new RefusesEveryAck(healthy),
			failsOn: "the delivery is dropped",
		},
	"sets aside a broadcast message its instance receives again while its handler still runs after a pause past the lease, and the running handler's acknowledgement settles it":
		{
			decorator: () => (healthy) => new DropsAcksOfRedeliveries(healthy),
			failsOn: "the topic holds 0 messages",
		},
	"creates a broadcast position deleted while its instance runs again at new messages, and reports a gap of unknown size":
		{
			decorator: () => (healthy) => new IgnoresLostPositions(healthy),
			failsOn: "the instance reports a gap for its deleted position",
		},
	"ends a broadcast subscription retired while its instance runs as retired once its position is deleted, with no gap":
		{
			decorator: () => (healthy) => new ReportsLossAsFailure(healthy),
			failsOn:
				"the subscription ends as retired, and reports no gap for its deleted position",
		},
	"creates again at new messages the broadcast position another instance removed while its instance was paused past the threshold, and reports a gap of unknown size":
		{
			decorator: () => (healthy) => new IgnoresLostPositions(healthy),
			failsOn: "the resumed instance reports a gap for its removed position",
		},
	"ends a broadcast subscription retired while its instance was paused as retired once it resumes, with no gap":
		{
			decorator: () => (healthy) => new ReportsLossAsFailure(healthy),
			failsOn:
				"the subscription ends as retired, and reports no gap for its removed position",
		},
	"splits the work of one subscription across its competing consumers": {
		decorator: () => {
			const first = new Map<string, Deliver>();
			return (healthy) => new AllToFirstConsumer(healthy, first);
		},
		failsOn: "each consumer holds one event",
	},
	"delivers every event to each independent subscription": {
		decorator: () => (healthy) => new FirstSubscriptionOnly(healthy),
		failsOn: "each subscription handles both events",
	},
	"refuses an emit before start and after stop as disconnected": {
		decorator: () => (healthy) => new StoresWhileDisconnected(healthy),
		failsOn: "an emit outside a run is refused as disconnected",
	},
	"shows a subscription that ends on its own as terminal with its cause in status(), reports it as subscriptionEnded, and keeps its sibling handling events":
		{
			decorator: () => (healthy) => new ReportsLossAsFailure(healthy),
			failsOn:
				"status() shows the ended subscription terminal with its cause and its sibling running, the probe reports the end once, and the sibling handles the next event",
		},
	"ends every running subscription of a topic as lost when its stream is deleted":
		{
			decorator: () => (healthy) => new ReportsLossAsFailure(healthy),
			failsOn:
				"each subscription of the deleted topic ends as lost with a TopologyLostError",
		},
	"reports a gap of unknown size for a running subscription whose position is deleted, and none for its sibling":
		{
			decorator: () => retentionMutant((sweep) => new RecordsNoLosses(sweep)),
			failsOn: "the subscription whose position was deleted reports its gap",
		},
	"reports a gap of unknown size for every running subscription of a topic whose stream is deleted":
		{
			decorator: () => retentionMutant((sweep) => new RecordsNoLosses(sweep)),
			failsOn: "both subscriptions of the deleted topic report their gaps",
		},
	"rejects an emit to a topic whose stream was deleted as lost": {
		decorator: () => (healthy) => new PublishesToDeletedTopics(healthy),
		failsOn: "the emit is rejected with reason lost",
	},
	"reads the length of a topic whose stream was deleted as zero": {
		decorator: () =>
			topologyMutant(
				(store, healthy) => new RefusesLengthsOfDeletedTopics(store, healthy),
			),
		failsOn:
			"the topic holds one message before its stream is deleted and none after",
	},
	"ends a subscription whose position was deleted as lost on the next start": {
		decorator: () =>
			topologyMutant((store) => new ReadsEveryEntryAsAbsent(store)),
		failsOn:
			"the next start ends the subscription as lost with a TopologyLostError",
	},
	"rejects a declare naming a subscription whose position was deleted as lost, and leaves it deleted":
		{
			decorator: () =>
				topologyMutant((store) => new ReadsEveryEntryAsAbsent(store)),
			failsOn:
				"the declare rejects naming the subscription as lost and creates no position for it",
		},
	"recreates a topic whose stream was deleted, and a subscription recreated beside it handles new events":
		{
			decorator: () => {
				const created = new Set<string>();
				return topologyMutant((store) => new CreatesTopicsOnce(store, created));
			},
			failsOn: "the recreate of the topic and its subscription resolves",
		},
	"ends a subscription new to a topic whose stream was deleted as lost": {
		decorator: () =>
			topologyMutant(
				(store, healthy) =>
					new CreatesPositionsOnDeletedTopics(store, healthy.server),
			),
		failsOn:
			"the start ends the new subscription as lost with a TopologyLostError",
	},
	"retires a subscription by writing its entry as a tombstone and deleting its position":
		{
			decorator: () => topologyMutant((store) => new DeletesNoPositions(store)),
			failsOn:
				"the entry keeps its settings, owner and first-declared time as a tombstone, and the position is gone",
		},
	"deletes the position of a subscription a crashed retire left tombstoned on a rerun":
		{
			decorator: () => topologyMutant((store) => new DeletesNoPositions(store)),
			failsOn:
				"the rerun deletes the position the crashed retire left, and the entry stays a tombstone",
		},
	"ends a retired subscription as retired on an instance that starts after the retire":
		{
			decorator: () =>
				topologyMutant((store) => new ReportsReplacementsWithoutWriting(store)),
			failsOn:
				"the instance that still registers the subscription ends it as retired at start",
		},
	"ends a subscription running on another instance as retired when it is retired":
		{
			decorator: () =>
				topologyMutant((store) => new ReportsReplacementsWithoutWriting(store)),
			failsOn: "the running subscription ends as retired",
		},
	"reports no gap for a subscription retired while it runs, as it does for a sibling whose position is then deleted":
		{
			decorator: () =>
				topologyMutant((store) => new ReportsReplacementsWithoutWriting(store)),
			failsOn:
				"the retired subscription ends as retired with no gap, and only the lost sibling reports one",
		},
	"ends a subscription retired while its only slot is busy, between its reads, as retired":
		{
			decorator: () => (healthy) => new IgnoresLostPositions(healthy),
			failsOn: "the retired subscription ends",
		},
	"retires a topic whose subscriptions are all retired by writing its entry as a tombstone and deleting its stream":
		{
			decorator: () => topologyMutant((store) => new DeletesNoTopics(store)),
			failsOn: "the topic entry is a tombstone and its stream is gone",
		},
	"deletes the stream of a topic a crashed retire left tombstoned on a rerun": {
		decorator: () => topologyMutant((store) => new DeletesNoTopics(store)),
		failsOn:
			"the rerun deletes the stream the crashed retire left, and the entry stays a tombstone",
	},
	"refuses to retire a topic with an active subscription, leaving the topic as it was":
		{
			decorator: () =>
				topologyMutant((store) => new ListsNoSubscriptions(store)),
			failsOn:
				"the retire is refused naming active subscriptions, and the topic keeps its entry and stream",
		},
	"refuses a topic retire from a namespace that does not own the topic": {
		decorator: () =>
			topologyMutant((store) => new ReadsEveryEntryAsAbsent(store)),
		failsOn:
			"the retire is refused naming the owner, and the topic keeps its entry and stream",
	},
	"deletes within one sweep period a position a start created after the retire deleted it":
		{
			decorator: () => topologyMutant((store) => new DeletesNoPositions(store)),
			failsOn: "a sweep deletes the position created after the retire",
		},
	"ends a subscription recreated between a sweep's read of its retired entry and its delete as lost, and a second recreate restores it":
		{
			decorator: () => (healthy) => new IgnoresLostPositions(healthy),
			failsOn:
				"the recreated subscription ends once the sweep deletes its position",
		},
	"deletes within one sweep period every key of a retired topic a racing declaration created again":
		{
			decorator: () => topologyMutant((store) => new DeletesNoTopics(store)),
			failsOn:
				"a sweep deletes the stream and position created after the retire",
		},
	"rejects an emit to a retired topic as retired and stores nothing": {
		decorator: () =>
			topologyMutant((store) => new ReportsReplacementsWithoutWriting(store)),
		failsOn:
			"the emit is rejected with reason retired and the topic has no stream",
	},
	"ends only the subscription whose stored entry lacks a field as an invalid record":
		{
			decorator: () =>
				topologyMutant((store) => new ReplacesUnreadableEntries(store)),
			failsOn:
				"the subscription whose entry was written by another writer ends, and its sibling runs",
		},
	"ends only the subscription whose stored entry holds a field of the wrong type as an invalid record":
		{
			decorator: () =>
				topologyMutant((store) => new ReplacesUnreadableEntries(store)),
			failsOn:
				"the subscription whose entry was written by another writer ends, and its sibling runs",
		},
	"ends only the subscription whose stored entry holds a setting outside its bound as an invalid record":
		{
			decorator: () =>
				topologyMutant((store) => new ReplacesUnreadableEntries(store)),
			failsOn:
				"the subscription whose entry was written by another writer ends, and its sibling runs",
		},
	"ends only the subscription whose stored entry is of a version it does not support as unsupported":
		{
			decorator: () =>
				topologyMutant((store) => new ReplacesUnreadableEntries(store)),
			failsOn:
				"the subscription whose entry was written by another writer ends, and its sibling runs",
		},
	"ends the subscriptions of a topic whose stored entry is invalid and starts those of another topic":
		{
			decorator: () =>
				topologyMutant((store) => new ReplacesUnreadableEntries(store)),
			failsOn:
				"the subscription on the topic with the invalid entry ends as an invalid record, and the other topic's runs",
		},
	"sweeps nothing of a topic whose stored entry turns invalid while it runs, and sweeps every other topic":
		{
			decorator: () =>
				topologyMutant((store) => new KeepsFirstEntryReads(store)),
			failsOn:
				"the topic whose entry turned invalid keeps every message past its age, while the other topic is swept",
		},
	"rejects an emit to a topic whose stored entry holds a setting outside its bound as an invalid record":
		{
			decorator: () =>
				topologyMutant((store) => new ReplacesUnreadableEntries(store)),
			failsOn: "the emit is rejected with the cause the topic's entry gives",
		},
	"rejects an emit to a topic whose stored entry is of a version it does not support as unsupported":
		{
			decorator: () =>
				topologyMutant((store) => new ReplacesUnreadableEntries(store)),
			failsOn: "the emit is rejected with the cause the topic's entry gives",
		},
	"refuses to list or redrive the parked messages of a subscription whose stored entry holds a setting outside its bound as an invalid record":
		{
			decorator: () => (healthy) => new AdmitsEveryRedrive(healthy),
			failsOn:
				"listing and redriving each refuse with the cause the subscription's entry gives, and its parked message stays parked",
		},
	"refuses to list or redrive the parked messages of a subscription whose stored entry is of a version it does not support as unsupported":
		{
			decorator: () => (healthy) => new AdmitsEveryRedrive(healthy),
			failsOn:
				"listing and redriving each refuse with the cause the subscription's entry gives, and its parked message stays parked",
		},
	"leaves each stored entry it cannot act on as it was stored": {
		decorator: () =>
			topologyMutant((store) => new ReplacesUnreadableEntries(store)),
		failsOn: "the start leaves both entries as the other writer stored them",
	},
	"reads a stored entry holding fields it does not know as the entry it extends":
		{
			decorator: () => {
				const slots = new Map<string, number>();
				return topologyMutant(
					(store) => new SizesEntriesAtFirstWrite(store, slots),
				);
			},
			failsOn: "the subscription runs and the start reports no drift",
		},
	"stores an emit at the payload bound and rejects one a byte over it as too large, storing nothing of it":
		{
			decorator: () => (healthy) => new RefusesLargeFrames(healthy),
			failsOn: "an emit at the payload bound is stored",
		},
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
	"refuses an emit as full once a topic holds maxEntries messages": {
		decorator: () =>
			topologyMutant((store) => new CreatesTopicsWithoutLimits(store)),
		failsOn:
			"an emit to a topic holding maxEntries messages is refused as full",
	},
	"refuses an emit as full when it would take a topic past maxBytes": {
		decorator: () =>
			topologyMutant((store) => new CreatesTopicsWithoutLimits(store)),
		failsOn:
			"an emit that would take the topic past maxBytes is refused as full, or the topic is refused naming retention.maxBytes by a broker that cannot cap bytes",
	},
	"admits an emit below the maxEntries a reconcile raised": {
		decorator: () => topologyMutant((store) => new ReconcilesNoTopics(store)),
		failsOn:
			"an emit to a topic below the maxEntries a reconcile raised is stored",
	},
	"admits an emit within the maxBytes a reconcile raised": {
		decorator: () => topologyMutant((store) => new ReconcilesNoTopics(store)),
		failsOn:
			"an emit within the maxBytes a reconcile raised is stored, or the topic is refused naming retention.maxBytes by a broker that cannot cap bytes",
	},
	"removes a message from an untilAcknowledged topic once every subscription acknowledged it":
		{
			decorator: () =>
				topologyMutant(
					(store) => new CreatesTopicsWithStrategy(store, "window"),
				),
			failsOn: CONTROL_REMOVED,
		},
	"keeps an acknowledged message on a window topic": {
		decorator: () =>
			topologyMutant(
				(store) => new CreatesTopicsWithStrategy(store, "untilAcknowledged"),
			),
		failsOn: "a window topic keeps a message every subscription acknowledged",
	},
	"keeps nothing on an untilAcknowledged topic no subscription reads": {
		decorator: () =>
			topologyMutant((store) => new CreatesTopicsWithStrategy(store, "window")),
		failsOn: "the topic holds 0 messages",
	},
	"keeps every message inside its age on a window topic no subscription reads":
		{
			decorator: () =>
				topologyMutant(
					(store) => new CreatesTopicsWithStrategy(store, "untilAcknowledged"),
				),
			failsOn:
				"a window topic keeps every message inside its age while no subscription reads it",
		},
	"keeps every message inside its age by the server's clock while the instance's clock runs ten minutes ahead":
		{
			decorator: () =>
				topologyMutant(
					(store) => new StoreWithServerTimeAhead(store, MINUTE_MS),
				),
			failsOn:
				"a window topic keeps every message the server's clock holds inside its age, whatever the instance's clock reads",
		},
};

type ByteLimitCaseName =
	| "refuses an emit as full when it would take a topic past maxBytes"
	| "admits an emit within the maxBytes a reconcile raised";

export const refusalMutants: Record<ByteLimitCaseName, Mutant> = {
	"refuses an emit as full when it would take a topic past maxBytes": {
		decorator: () => (healthy) => healthy,
		server: cappingServer,
		failsOn:
			"an emit that would take the topic past maxBytes is refused as full, or the topic is refused naming retention.maxBytes by a broker that cannot cap bytes",
	},
	"admits an emit within the maxBytes a reconcile raised": {
		decorator: () => (healthy) => healthy,
		server: cappingServer,
		failsOn:
			"an emit within the maxBytes a reconcile raised is stored, or the topic is refused naming retention.maxBytes by a broker that cannot cap bytes",
	},
};

function cappingServer(): FakeServer {
	return new FakeServer({ clock: new SystemClock(), capsTopicBytes: true });
}
