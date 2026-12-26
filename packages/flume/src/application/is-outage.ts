import { PublishFailure } from "../ports/publish-failure";

const IS_OUTAGE: Readonly<Record<PublishFailure["reason"], boolean>> = {
	disconnected: true,
	"record-unavailable": true,
	"window-full": true,
	unavailable: true,
	deadline: true,
	unclassified: true,
	full: false,
	memory: false,
	"eviction-policy": false,
	"frame-too-large": false,
	"not-declared": false,
	lost: false,
	retired: false,
	permission: false,
	"unsupported-record-version": false,
	"invalid-record": false,
};

export function isOutage(failure: PublishFailure): boolean {
	return IS_OUTAGE[failure.reason];
}
