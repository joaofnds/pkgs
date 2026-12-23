import {
	type Consumer,
	ConsumerLifetime,
	type PreparedConsumer,
	Subscription,
} from "../index";
import { preparedHandle } from "./prepared-handle";

export class FailingUnsubscribes implements Consumer {
	readonly released: string[] = [];

	constructor(private readonly fault: Error) {}

	async prepare(sub: Subscription): Promise<PreparedConsumer> {
		return {
			...preparedHandle({
				stop: async () => {
					this.released.push(sub.name);
				},
			}),
			lifetime: {
				...new ConsumerLifetime("running").observation,
				observeTerminal: () => () => {
					throw this.fault;
				},
			},
		};
	}
}
