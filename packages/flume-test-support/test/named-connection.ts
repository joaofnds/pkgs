import { HalfOpenRedisConnections } from "../src/half-open-redis-connections";
import { redisRequest } from "./redis-request";

export function namedConnection(
	connections: HalfOpenRedisConnections,
	name: string,
) {
	const connection = connections.filter();

	connection.request(redisRequest("CLIENT", "SETNAME", name));

	return connection;
}
