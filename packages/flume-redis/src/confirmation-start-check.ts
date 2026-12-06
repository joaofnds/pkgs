import { AppendOnlyFileRequiredError } from "./append-only-file-required-error";
import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { infoField } from "./info-field";
import { RedisConfirmation } from "./redis-broker-options";

/** What the check reads of the control connection. */
export interface ServerInfo {
	info(section: string): Promise<string>;
}

/**
 * Refuses `"disk"` on a server without an append-only file, where no
 * `WAITAOF` ever confirms, and warns when fewer replicas follow the primary
 * than `{ replicas }` asks for, where every emit waits out its timeout. A
 * replica still on its first sync is listed as connected, yet `WAIT` does not
 * count it until it is online.
 */
export async function checkConfirmation(
	control: ServerInfo,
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
	const connected = replication
		.split(/\r?\n/)
		.filter((line) => /^slave\d+:.*\bstate=online\b/.test(line)).length;
	if (connected < confirm.replicas)
		probe.confirmUnreachable({ replicas: confirm.replicas, connected });
}
