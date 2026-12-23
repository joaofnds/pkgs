import { RedisClient } from "./redis-client";
import { serverConfig } from "./server-config";

export type NodeSize = Readonly<
	Record<"stream-node-max-entries" | "stream-node-max-bytes", string>
>;

/** Both settings at 0 let one node hold every entry of a stream. */
export const ONE_NODE: NodeSize = {
	"stream-node-max-entries": "0",
	"stream-node-max-bytes": "0",
};

export const DEFAULT_NODES: NodeSize = {
	"stream-node-max-entries": "100",
	"stream-node-max-bytes": "4096",
};

export async function storeInNodes(
	client: RedisClient,
	nodeSize: NodeSize,
	{ stream, count }: { readonly stream: string; readonly count: number },
): Promise<void> {
	await using _ = await serverConfig(client, { ...nodeSize });
	const adds = client.multi();

	for (let ms = 1; ms <= count; ms += 1)
		adds.xAdd(stream, `${ms}-0`, { envelope: `${ms}` });

	await adds.exec();
}
