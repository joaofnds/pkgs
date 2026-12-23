import { DeliveryMode } from "../domain/delivery-mode";
import { InvalidDeclarationError } from "../domain/invalid-declaration-error";
import { Subscription } from "../domain/subscription";
import { SubscriptionStart } from "../domain/subscription-start";
import { TopologyEntry } from "../domain/topology-entry";
import { TopologyLostError } from "../ports/topology-lost-error";
import {
	PositionResource,
	TopologyEntryAddress,
	TopologyStore,
} from "../ports/topology-store";
import { TopologyWriteRefusedError } from "../ports/topology-write-refused-error";
import {
	DeclaredEntry,
	EndedEntry,
	LOST,
	lostWith,
	NOT_DECLARED,
	PositionRefused,
	RETIRED,
} from "./declaration-settlement";
import { sourceOf } from "./entry-source";
import { requireRecordedTerms } from "./recorded-terms";
import { driftFrom } from "./topology-drift";
import { TopologyRecord } from "./topology-record";

/** A broadcast position belongs to one instance, so only an instance that starts reads its own. */
export const NO_POSITION_READ: PositionResource = Object.freeze({
	kind: "present",
	settings: [],
});

type SubscriptionSettlement = DeclaredEntry | EndedEntry | PositionRefused;

export interface SubscriptionDeclaring {
	readonly recreating: boolean;
	readonly startsInstance: boolean;
}

/** Declares or verifies one subscription: its position and its record entry. */
export class SubscriptionDeclarer {
	constructor(
		private readonly store: TopologyStore,
		private readonly record: TopologyRecord,
	) {}

	async declare(
		subscription: Subscription,
		declaredAt: number,
		{ recreating, startsInstance }: SubscriptionDeclaring,
	): Promise<SubscriptionSettlement> {
		const address = { kind: "subscription", subscription } as const;
		const own = TopologyEntry.forSubscription(subscription, declaredAt);
		const held = await this.record.read(address);
		if (
			held?.entry.state === "retired" &&
			!(recreating && (await this.record.reactivate(address, held, own)))
		)
			return RETIRED;

		const start = held === undefined ? subscription.from : "new";
		if (start === "retained") await this.requireRetainingTopic(subscription);

		const position = await this.declaredPosition(subscription, start, {
			mustExist: held !== undefined && !recreating,
			startsInstance,
		});
		if (position.kind === "ended" || position.kind === "position-refused")
			return position;

		const recorded = await this.record.write(address, own);

		return declared(position, { address, recorded, own });
	}

	async verify(
		subscription: Subscription,
		declaredAt: number,
	): Promise<SubscriptionSettlement> {
		const address = { kind: "subscription", subscription } as const;
		const recorded = (await this.record.read(address))?.entry;
		if (recorded === undefined) return NOT_DECLARED;

		if (recorded.state === "retired") return RETIRED;

		const position = await this.declaredPosition(subscription, "new", {
			mustExist: true,
			startsInstance: true,
		});
		if (position.kind === "ended" || position.kind === "position-refused")
			return position;

		const own = TopologyEntry.forSubscription(subscription, declaredAt);

		return declared(position, { address, recorded, own });
	}

	/** The position the subscription reads from, created where it may be missing: a competing one is lost once it was declared, while a broadcast one is new for each instance. */
	private async declaredPosition(
		subscription: Subscription,
		start: SubscriptionStart,
		{
			mustExist,
			startsInstance,
		}: { readonly mustExist: boolean; readonly startsInstance: boolean },
	): Promise<PositionResource | EndedEntry | PositionRefused> {
		const competing = subscription.delivery === DeliveryMode.Competing;
		if (!competing && !startsInstance) return NO_POSITION_READ;

		const inspected = await this.store.inspectPosition(subscription);
		if (inspected.kind === "present") return inspected;

		if (competing && mustExist) return lostWith(inspected.lost);

		return this.createdPosition(subscription, start);
	}

	private async createdPosition(
		subscription: Subscription,
		start: SubscriptionStart,
	): Promise<PositionResource | EndedEntry | PositionRefused> {
		try {
			await this.store.createPosition(subscription, start);
		} catch (cause) {
			if (cause instanceof TopologyLostError) return LOST;

			if (
				cause instanceof TopologyWriteRefusedError &&
				subscription.delivery === DeliveryMode.Broadcast
			)
				return { kind: "position-refused", cause };

			throw cause;
		}

		return this.store.inspectPosition(subscription);
	}

	private async requireRetainingTopic(
		subscription: Subscription,
	): Promise<void> {
		const topic = await this.record.topic(subscription.topic);
		if (!topic?.canStartFromRetained())
			throw new InvalidDeclarationError({
				field: "from",
				requirement:
					"new, or retained on a topic whose record entry holds the window strategy",
			});
	}
}

interface SubscriptionEntries {
	readonly address: TopologyEntryAddress;
	readonly recorded: TopologyEntry;
	readonly own: TopologyEntry;
}

function declared(
	position: PositionResource,
	{ address, recorded, own }: SubscriptionEntries,
): DeclaredEntry {
	return {
		kind: "declared",
		drift: driftFrom(
			position,
			recorded.differencesFrom(own),
			sourceOf(address),
		),
		terms: requireRecordedTerms(position, recorded),
	};
}
