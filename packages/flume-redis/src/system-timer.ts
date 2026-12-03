import { Timer } from "./timer";

export const systemTimer: Timer = {
	after(ms, wake) {
		const timer = setTimeout(wake, ms);
		return () => clearTimeout(timer);
	},
	afterUnref(ms, wake) {
		const timer = setTimeout(wake, ms).unref();
		return () => clearTimeout(timer);
	},
	every(ms, tick) {
		const timer = setInterval(tick, ms);
		return () => clearInterval(timer);
	},
};
