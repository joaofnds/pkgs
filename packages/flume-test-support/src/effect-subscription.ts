import { SubscribeOptions } from "@joaofnds/flume";
import { DeliveryLedger } from "./delivery-ledger";
import { EffectJournal } from "./effect-journal";
import { LedgerDestination } from "./ledger-destination";
import { LedgerInstance, LedgerSubscription } from "./ledger-instance";
import { parseLedgerPayload } from "./ledger-payload";

export interface EffectSubscription {
	readonly ledger: DeliveryLedger;
	readonly app: LedgerInstance;
	readonly subscription: LedgerSubscription;
	readonly journal: EffectJournal;
	readonly options?: SubscribeOptions;
	readonly beforeEffect?: (key: string) => Promise<void>;
}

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
				const { ledgerKey: key } = parseLedgerPayload(event.payload);

				await beforeEffect?.(key);
				journal.commit(key);

				for (const recordId of journal.records(key)) {
					ledger.observe({ destination, key, kind: "effect", recordId });
				}
			},
		},
	});

	return destination;
}
