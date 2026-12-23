import { Topic } from "@joaofnds/flume";

export function writesToAllButParkings(topic: Topic): string[] {
	return [
		"resetkeys",
		"%R~*",
		`~flume:{${topic.name}}:[^p]*`,
		`~flume:{${topic.name}}:parkmark:*`,
	];
}
