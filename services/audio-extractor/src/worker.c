#define _GNU_SOURCE
#include "ipc.h"
#include <errno.h>
#include <libavutil/cpu.h>
#include <libavutil/log.h>
#include <seccomp.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <unistd.h>

static int sandbox(void) {
    // No opening paths, spawning threads/processes, creating sockets or accessing other processes.
    static const char *allow[] = {"read",           "write",          "readv",
                                  "writev",         "pread64",        "pwrite64",
                                  "lseek",          "close",          "fstat",
                                  "newfstatat",     "ftruncate",      "fsync",
                                  "recvmsg",        "sendto",         "brk",
                                  "mmap",           "munmap",         "mremap",
                                  "madvise",        "mprotect",       "futex",
                                  "clock_gettime",  "gettimeofday",   "getrandom",
                                  "getpid",         "gettid",         "sched_getaffinity",
                                  "rt_sigaction",   "rt_sigprocmask", "rt_sigreturn",
                                  "sigaltstack",    "exit",           "exit_group",
                                  "restart_syscall"};
    scmp_filter_ctx ctx = seccomp_init(SCMP_ACT_ERRNO(EPERM));
    if (!ctx)
        return -1;
    for (size_t i = 0; i < sizeof(allow) / sizeof(*allow); i++) {
        int nr = seccomp_syscall_resolve_name(allow[i]);
        if (nr >= 0 && seccomp_rule_add(ctx, SCMP_ACT_ALLOW, nr, 0))
            return -1;
    }
    int r = seccomp_load(ctx);
    seccomp_release(ctx);
    return r;
}
int main(int argc, char **argv) {
    if (argc != 4 || prctl(PR_SET_PDEATHSIG, SIGKILL) || getppid() != atoi(argv[1]))
        return 1;
    struct rlimit mem = {768ULL << 20, 768ULL << 20};
    rlim_t bytes = strtoull(argv[2], NULL, 10);
    struct rlimit file = {bytes, bytes}, core = {0, 0};
    if (setrlimit(RLIMIT_AS, &mem) || setrlimit(RLIMIT_FSIZE, &file) || setrlimit(RLIMIT_CORE, &core))
        return 1;
    signal(SIGXFSZ, SIG_IGN);
    av_log_set_level(AV_LOG_QUIET);
    av_cpu_force_count(1);
    if (sandbox() || write(0, "R", 1) != 1)
        return 1;
    for (int n = 0; n < atoi(argv[3]); n++) {
        Job j;
        struct iovec iov = {&j, sizeof(j)};
        union {
            struct cmsghdr hdr;
            char buf[CMSG_SPACE(sizeof(int) * 2)];
        } ctrl;
        struct msghdr msg = {
            .msg_iov = &iov, .msg_iovlen = 1, .msg_control = ctrl.buf, .msg_controllen = sizeof(ctrl)};
        ssize_t count = recvmsg(0, &msg, 0);
        if (count == 0)
            return 0;
        struct cmsghdr *c = CMSG_FIRSTHDR(&msg);
        if (count != sizeof(j) || j.version != PROTOCOL || msg.msg_flags & (MSG_TRUNC | MSG_CTRUNC) ||
            !c || c->cmsg_level != SOL_SOCKET || c->cmsg_type != SCM_RIGHTS ||
            c->cmsg_len != CMSG_LEN(2 * sizeof(int)))
            return 1;
        int fd[2];
        memcpy(fd, CMSG_DATA(c), sizeof(fd));
        Outcome result = {.version = PROTOCOL, .attempt = j.attempt};
        memcpy(result.id, j.id, IDLEN);
        extract(fd[0], fd[1], &j.opt, &result.media);
        close(fd[0]);
        if (close(fd[1]))
            strcpy(result.media.error, "STORAGE_ERROR");
        if (write(0, &result, sizeof(result)) != sizeof(result))
            return 1;
    }
    return 0;
}
