import { LoggingProbe } from "@joaofnds/flume";

export class GenerationDeliveryProbe extends LoggingProbe {
	readonly settlementFailures: string[] = [];
	readonly deliveries: {
		seq: string;
		deliveryCount: number;
		outcome: "failed" | "processed";
	}[] = [];

	override ackFailed(...args: Parameters<LoggingProbe["ackFailed"]>) {
		this.settlementFailures.push(args[1].id);
		return super.ackFailed(...args);
	}
	override failed(...args: Parameters<LoggingProbe["failed"]>) {
		const { id, deliveryCount } = args[1];
		this.deliveries.push({ seq: id, deliveryCount, outcome: "failed" });
		return super.failed(...args);
	}
	override processed(...args: Parameters<LoggingProbe["processed"]>) {
		const { id, deliveryCount } = args[1];
		this.deliveries.push({ seq: id, deliveryCount, outcome: "processed" });
		return super.processed(...args);
	}
}
