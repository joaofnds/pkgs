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
				const parsed = parseLedgerPayload(event.payload);

				await beforeEffect?.(parsed.ledgerKey);
				journal.commit(parsed.ledgerKey);

				for (const recordId of journal.records(parsed.ledgerKey)) {
					ledger.observe({
						destination,
						key: parsed.ledgerKey,
						kind: "effect",
						recordId,
					});
				}
			},
		},
	});

	return destination;
}
