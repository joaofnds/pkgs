import { FlumeOptions } from "../application/flume-options";
import { Flume } from "../index";
import { Deployment } from "./deployment";
import { ordersWith } from "./orders-with";

export function chargingAndRefunding(
	deployment: Deployment,
	options: Partial<FlumeOptions> = {},
): Flume {
	const instance = deployment.unmanaged(options);

	ordersWith(["charge", "refund"])(instance);

	return instance;
}
