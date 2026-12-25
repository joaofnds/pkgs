import { AppendOnlyFileRequiredError } from "./append-only-file-required-error";
import { GuardedBrokerProbe } from "./guarded-broker-probe";
import { InfoReply } from "./info-reply";
import { RedisConfirmation } from "./redis-broker-options";

export interface ControlConnection {
	info(section: string): Promise<string>;
	sendCommand(args: string[]): Promise<unknown>;
}

export async function checkConfirmation(
	control: ControlConnection,
	confirm: RedisConfirmation,
	probe: GuardedBrokerProbe,
): Promise<void> {
	if (confirm === "primary") return;

	if (confirm === "disk") {
		const persistence = await control.info("persistence");
		if (new InfoReply(persistence).maybeField("aof_enabled") !== "1") {
			throw new AppendOnlyFileRequiredError();
		}

		await requirePermitted(control, ["WAITAOF", "0", "0", "1"]);

		return;
	}

	const replication = await control.info("replication");
	const connected = new InfoReply(replication)
		.valuesNamed(/^slave\d+$/)
		.filter((replica) => /\bstate=online\b/.test(replica)).length;
	if (connected < confirm.replicas) {
		probe.confirmUnreachable({ replicas: confirm.replicas, connected });
	}

	await requirePermitted(control, ["WAIT", "0", "1"]);
}

async function requirePermitted(
	control: ControlConnection,
	waitForNothing: string[],
): Promise<void> {
	await control.sendCommand(waitForNothing);
}
