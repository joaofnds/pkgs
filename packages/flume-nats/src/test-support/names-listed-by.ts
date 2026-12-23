import { listedConsumers } from "../listed-consumers";
import { FakeConsumerList } from "./fake-consumer-list";

export async function namesListedBy(
	server: FakeConsumerList,
	stream: string,
): Promise<string[]> {
	return (await listedConsumers(server, stream)).map(({ name }) => name);
}
