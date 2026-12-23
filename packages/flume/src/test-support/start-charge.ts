import { Flume, type SubscriptionHealth } from "../index";
import { registerCharge } from "./register-charge";

export async function startCharge(
	flume: Flume,
	maxAttempts: number,
): Promise<SubscriptionHealth> {
	const charge = registerCharge(flume, { retry: { maxAttempts } });

	await flume.start();

	return charge;
}
