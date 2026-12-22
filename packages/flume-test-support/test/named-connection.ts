import { HalfOpenRedisConnections } from "../src/half-open-redis-connections";
import { redisRequest } from "./redis-request";

/** A connection that gave itself `name`, as every connection of the Redis broker does. */
export function namedConnection(
	connections: HalfOpenRedisConnections,
	name: string,
) {
	const connection = connections.filter();
	connection.request(redisRequest("CLIENT", "SETNAME", name));
	return connection;
}
