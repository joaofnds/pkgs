export interface UserPermissions {
	readonly deployer: readonly string[];
	readonly emitter: readonly string[];
	readonly handler: readonly string[];
	readonly broadcaster: readonly string[];
	readonly sweeper: readonly string[];
}
