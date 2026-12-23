import { listedConsumers } from "../listed-consumers";
import { PagedConsumerList } from "./paged-consumer-list";

export async function namesListedBy(
	server: PagedConsumerList,
	stream: string,
): Promise<string[]> {
	return (await listedConsumers(server, stream)).map(({ name }) => name);
}
