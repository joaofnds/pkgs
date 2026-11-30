#define _GNU_SOURCE
#include <dlfcn.h>
#include <stdlib.h>
#include <time.h>

static void hold(void) {
	static long ns = -1;
	if (ns < 0) {
		const char *v = getenv("FSYNC_DELAY_US");
		ns = v ? atol(v) * 1000L : 0;
	}
	if (ns <= 0) return;
	/* The Docker VM rounds sleeps to about 3 ms, so wait on the clock instead. */
	struct timespec now, until;
	clock_gettime(CLOCK_MONOTONIC, &until);
	until.tv_nsec += ns;
	until.tv_sec += until.tv_nsec / 1000000000L;
	until.tv_nsec %= 1000000000L;
	do clock_gettime(CLOCK_MONOTONIC, &now);
	while (now.tv_sec < until.tv_sec || (now.tv_sec == until.tv_sec && now.tv_nsec < until.tv_nsec));
}

int fsync(int fd) {
	static int (*real)(int);
	if (!real) real = (int (*)(int))dlsym(RTLD_NEXT, "fsync");
	int r = real(fd);
	hold();
	return r;
}

int fdatasync(int fd) {
	static int (*real)(int);
	if (!real) real = (int (*)(int))dlsym(RTLD_NEXT, "fdatasync");
	int r = real(fd);
	hold();
	return r;
}
