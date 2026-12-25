import { listedConsumers } from "../listed-consumers";
import { FakeConsumerList } from "./fake-consumer-list";

export async function namesListedBy(
	server: FakeConsumerList,
	stream: string,
): Promise<string[]> {
	const consumers = await listedConsumers(server, stream);
	return consumers.map(({ name }) => name);
}
