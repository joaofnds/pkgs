import { AppendOnlyFileRequiredError } from "./append-only-file-required-error";
import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { InfoReply } from "./info-reply";
import { RedisConfirmation } from "./redis-broker-options";

/** What the check uses of the control connection. */
export interface ControlConnection {
	info(section: string): Promise<string>;
	sendCommand(args: string[]): Promise<unknown>;
}

/**
 * Refuses `"disk"` on a server without an append-only file, where no
 * `WAITAOF` ever confirms, and warns when fewer replicas follow the primary
 * than `{ replicas }` asks for, where every emit waits out its timeout. A
 * replica still on its first sync is listed as connected, yet `WAIT` does not
 * count it until it is online. Each mode also runs its confirmation command
 * once with nothing to wait for, so a server that denies it to these
 * credentials refuses the start rather than every confirmed emit after its
 * write is stored.
 */
export async function checkConfirmation(
	control: ControlConnection,
	confirm: RedisConfirmation,
	probe: GuardedBrokerProbe,
): Promise<void> {
	if (confirm === "primary") return;

	if (confirm === "disk") {
		const persistence = await control.info("persistence");
		if (new InfoReply(persistence).field("aof_enabled") !== "1")
			throw new AppendOnlyFileRequiredError();

		await control.sendCommand(["WAITAOF", "0", "0", "1"]);

		return;
	}

	const replication = await control.info("replication");
	const connected = replication
		.split(/\r?\n/)
		.filter((line) => /^slave\d+:.*\bstate=online\b/.test(line)).length;
	if (connected < confirm.replicas)
		probe.confirmUnreachable({ replicas: confirm.replicas, connected });

	await control.sendCommand(["WAIT", "0", "1"]);
}
