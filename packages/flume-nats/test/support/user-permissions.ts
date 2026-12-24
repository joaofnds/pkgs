export interface UserPermissions {
	readonly publish: readonly string[];
	readonly subscribe: readonly string[];
}

export interface PermissionsByUser {
	readonly deployer: UserPermissions;
	readonly emitter: UserPermissions;
	readonly handler: UserPermissions;
	readonly broadcaster: UserPermissions;
	readonly sweeper: UserPermissions;
}
