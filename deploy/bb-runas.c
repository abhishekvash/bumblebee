/*
 * bb-runas: run a command as the low-privilege tool user (bbtool). Installed setuid root, owner root, group = the
 * server's group, mode 4750: only the server user can execute it, and it also refuses any other caller uid.
 *
 *   bb-runas <command> [args...]
 *
 * The command runs with uid/gid set to the tool user and no supplementary groups, in a new session (its own process
 * group), with umask 007 and the parent-death signal set to SIGKILL. This process stays as a small supervisor so the
 * server can still stop the tool: it gives up root at once (real uid = server, effective/saved uid = tool user), which
 * lets the server signal it and lets it signal the tool's process group. SIGTERM, SIGINT, SIGHUP and SIGQUIT are
 * relayed to the whole group, and the supervisor gets SIGTERM if the server dies. The exit status is passed through;
 * a tool killed by a signal kills this process with the same signal, so the caller sees the same outcome.
 *
 * The environment is passed through as given (the server already scrubs it; glibc's secure mode drops LD_* and
 * similar for this setuid process). Exit codes of its own: 125 usage, 126 refused or privilege change failed (stderr
 * starts with "bb-runas:"), 127 exec failed (stderr "bb-runas: exec ...").
 */
#define _GNU_SOURCE
#include <errno.h>
#include <grp.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

#ifndef CALLER_UID
#define CALLER_UID 10001
#endif
#ifndef TOOL_UID
#define TOOL_UID 10002
#endif
#ifndef TOOL_GID
#define TOOL_GID 10002
#endif

static volatile sig_atomic_t child = 0;
static const int RELAYED[] = {SIGTERM, SIGINT, SIGHUP, SIGQUIT};
#define NRELAYED (sizeof RELAYED / sizeof RELAYED[0])

static void relay(int sig) {
	if (child <= 0) return;
	/* the group exists once the child has called setsid(); before that, signal the child itself */
	if (kill(-(pid_t)child, sig) != 0) kill((pid_t)child, sig);
}

static void die(const char *what) {
	fprintf(stderr, "bb-runas: %s: %s\n", what, strerror(errno));
	_exit(126);
}

static void drop_to(uid_t real) {
	const gid_t g = TOOL_GID;
	if (setgroups(1, &g) != 0) die("setgroups");
	if (setresgid(g, g, g) != 0) die("setresgid");
	if (setresuid(real, TOOL_UID, TOOL_UID) != 0) die("setresuid");
	/* no way back to root */
	if (setresuid(0, 0, 0) == 0 || geteuid() != TOOL_UID) {
		fprintf(stderr, "bb-runas: privilege drop did not stick\n");
		_exit(126);
	}
}

int main(int argc, char **argv) {
	if (argc < 2) {
		fprintf(stderr, "usage: bb-runas <command> [args...]\n");
		return 125;
	}
	const uid_t caller = getuid();
	if (caller != CALLER_UID) {
		fprintf(stderr, "bb-runas: caller uid %u is not allowed\n", (unsigned)caller);
		return 126;
	}
	if (geteuid() != 0) {
		fprintf(stderr, "bb-runas: not setuid root (mounted nosuid, or no-new-privileges set?)\n");
		return 126;
	}

	sigset_t block, old;
	sigemptyset(&block);
	for (size_t i = 0; i < NRELAYED; i++) sigaddset(&block, RELAYED[i]);
	sigprocmask(SIG_BLOCK, &block, &old);

	const pid_t supervisor = getpid();
	const pid_t pid = fork();
	if (pid < 0) die("fork");
	if (pid == 0) {
		if (setsid() < 0) die("setsid");
		drop_to(TOOL_UID);
		/* set after the credential change (which clears it); survives exec of an ordinary binary */
		if (prctl(PR_SET_PDEATHSIG, SIGKILL) != 0) die("prctl");
		if (getppid() != supervisor) _exit(126);
		umask(007);
		sigprocmask(SIG_SETMASK, &old, NULL);
		execvp(argv[1], argv + 1);
		fprintf(stderr, "bb-runas: exec %s: %s\n", argv[1], strerror(errno));
		_exit(127);
	}

	child = pid;
	const pid_t server = getppid();
	drop_to(caller);
	if (prctl(PR_SET_PDEATHSIG, SIGTERM) != 0) die("prctl");
	struct sigaction sa;
	memset(&sa, 0, sizeof sa);
	sa.sa_handler = relay;
	sigemptyset(&sa.sa_mask);
	for (size_t i = 0; i < NRELAYED; i++) sigaction(RELAYED[i], &sa, NULL);
	sigprocmask(SIG_SETMASK, &old, NULL);
	/* the server died before PDEATHSIG was armed */
	if (getppid() != server) relay(SIGTERM);

	int status = 0;
	for (;;) {
		const pid_t w = waitpid(pid, &status, 0);
		if (w == pid) break;
		if (w < 0 && errno != EINTR) die("waitpid");
	}
	if (WIFEXITED(status)) return WEXITSTATUS(status);
	if (WIFSIGNALED(status)) {
		const int sig = WTERMSIG(status);
		signal(sig, SIG_DFL);
		sigset_t one;
		sigemptyset(&one);
		sigaddset(&one, sig);
		sigprocmask(SIG_UNBLOCK, &one, NULL);
		kill(getpid(), sig);
	}
	return 126;
}
