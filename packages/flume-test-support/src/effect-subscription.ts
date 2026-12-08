import { SubscribeOptions } from "@joaofnds/flume";
import {
	DeliveryLedger,
	LedgerInstance,
	LedgerSubscription,
} from "./delivery-ledger";
import { EffectJournal } from "./effect-journal";
import { LedgerDestination } from "./ledger-destination";
import { ledgerKeyOf } from "./ledger-key";

export interface EffectSubscription {
	readonly ledger: DeliveryLedger;
	readonly app: LedgerInstance;
	readonly subscription: LedgerSubscription;
	readonly journal: EffectJournal;
	readonly options?: SubscribeOptions;
	/** Runs before the effect is written, so a scenario can hold the event or refuse it by throwing. */
	readonly beforeEffect?: (key: string) => Promise<void>;
}

/** Subscribes a handler that writes each event's effect to the journal and tells the ledger every record the journal holds for it. */
export function subscribeEffects({
	ledger,
	app,
	subscription,
	journal,
	options,
	beforeEffect,
}: EffectSubscription): LedgerDestination {
	const destination: LedgerDestination = app.subscribe(subscription, {
		...options,
		handler: {
			handle: async (event) => {
				const key = ledgerKeyOf(event.payload);
				await beforeEffect?.(key);
				journal.commit(key);
				for (const recordId of journal.records(key))
					ledger.observe({ destination, key, kind: "effect", recordId });
			},
		},
	});
	return destination;
}
