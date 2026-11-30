#define _GNU_SOURCE
#include <dlfcn.h>
#include <stdlib.h>
#include <time.h>
#include <unistd.h>

static long delay_ns;
static int (*real_fsync)(int);
static int (*real_fdatasync)(int);

static void refuse(void) {
	static const char message[] = "fsync-delay: FSYNC_DELAY_US must be a decimal number of microseconds up to 1000000\n";
	write(2, message, sizeof message - 1);
	_exit(78);
}

/* The harness records the delay with JavaScript's Number, which reads 0x3e8 and 1e3 as 1000
   where atol reads 0 and 1, so any form but plain decimal must stop the process. */
__attribute__((constructor)) static void init(void) {
	const char *v = getenv("FSYNC_DELAY_US");
	if (!v || !*v) refuse();
	long us = 0;
	for (const char *c = v; *c; c++) {
		if (*c < '0' || *c > '9') refuse();
		us = us * 10 + (*c - '0');
		if (us > 1000000) refuse();
	}
	delay_ns = us * 1000L;
	real_fsync = (int (*)(int))dlsym(RTLD_NEXT, "fsync");
	real_fdatasync = (int (*)(int))dlsym(RTLD_NEXT, "fdatasync");
}

static void hold(void) {
	if (delay_ns <= 0) return;
	/* The Docker VM rounds sleeps to about 3 ms, so wait on the clock instead. */
	struct timespec now, until;
	clock_gettime(CLOCK_MONOTONIC, &until);
	until.tv_nsec += delay_ns;
	until.tv_sec += until.tv_nsec / 1000000000L;
	until.tv_nsec %= 1000000000L;
	do clock_gettime(CLOCK_MONOTONIC, &now);
	while (now.tv_sec < until.tv_sec || (now.tv_sec == until.tv_sec && now.tv_nsec < until.tv_nsec));
}

int fsync(int fd) {
	int r = real_fsync(fd);
	hold();
	return r;
}

int fdatasync(int fd) {
	int r = real_fdatasync(fd);
	hold();
	return r;
}
