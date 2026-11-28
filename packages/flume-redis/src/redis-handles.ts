import { ConsumerBindingError } from "@joaofnds/flume";
import { RedisHandle } from "./redis-handle";

const MAX_PHYSICAL_HANDLES = 16;

export class RedisHandles {
	private used = 0;

	reserve(): RedisHandle {
		if (this.used === MAX_PHYSICAL_HANDLES)
			throw new ConsumerBindingError(
				"refused",
				new Error("Redis broker reached its sixteen-handle limit"),
			);

		this.used++;
		return new RedisHandle(() => {
			this.used--;
		});
	}
}
