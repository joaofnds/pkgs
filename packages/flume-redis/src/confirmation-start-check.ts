import { AppendOnlyFileRequiredError } from "./append-only-file-required-error";
import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { infoField } from "./info-field";
import { RedisConfirmation } from "./redis-broker-options";
import { RedisConnection } from "./redis-connection";

/**
 * Refuses `"disk"` on a server without an append-only file, where no
 * `WAITAOF` ever confirms, and warns when fewer replicas are connected
 * than `{ replicas }` asks for, where every emit waits out its timeout.
 */
export async function checkConfirmation(
	control: RedisConnection,
	confirm: RedisConfirmation,
	probe: GuardedBrokerProbe,
): Promise<void> {
	if (confirm === "primary") return;

	if (confirm === "disk") {
		const persistence = await control.info("persistence");
		if (infoField(persistence, "aof_enabled") !== "1")
			throw new AppendOnlyFileRequiredError();
		return;
	}

	const replication = await control.info("replication");
	const connected = Number(infoField(replication, "connected_slaves") ?? 0);
	if (connected < confirm.replicas)
		probe.confirmUnreachable({ replicas: confirm.replicas, connected });
}
