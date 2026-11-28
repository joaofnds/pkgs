import type { DeliveryAdmission } from "@joaofnds/flume";
import { ConsumerSaturation } from "./consumer-saturation";

export interface BrokerSaturation {
	readonly admission: ReturnType<DeliveryAdmission["snapshot"]>;
	readonly throughputPerSecond: number;
	readonly consumers: readonly ConsumerSaturation[];
	readonly healthChecksSkipped: number;
}
