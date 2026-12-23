import { Flume, Retention } from "../index";
import { Deployment } from "./deployment";

export async function auditOwner(
	deployment: Deployment,
	retention: Retention,
	held: readonly string[] = [],
): Promise<Flume> {
	const owner = await deployment.started(
		(instance) => instance.topic("audit", { retention }),
		{ namespace: "audit" },
	);

	for (const payload of held) await owner.emit("audit", payload);

	return owner;
}
