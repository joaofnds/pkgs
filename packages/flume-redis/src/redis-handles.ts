import { ConsumerBindingError } from "@joaofnds/flume";
import { RedisHandle } from "./redis-handle";
import { Timer } from "./timer";

const MAX_PHYSICAL_HANDLES = 16;

export class RedisHandles {
	private used = 0;

	constructor(private readonly timer: Timer) {}

	reserve(): RedisHandle {
		if (this.used === MAX_PHYSICAL_HANDLES)
			throw new ConsumerBindingError(
				"refused",
				new Error("Redis broker reached its sixteen-handle limit"),
			);

		this.used++;
		return new RedisHandle(this.timer, () => {
			this.used--;
		});
	}
}
