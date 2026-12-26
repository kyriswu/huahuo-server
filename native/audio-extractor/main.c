#define _GNU_SOURCE
#include "media.h"

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <seccomp.h>
#include <signal.h>
#include <stddef.h>
#include <sys/file.h>
#include <sys/mman.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

#include <libavutil/cpu.h>
#include <libavutil/error.h>
#include <libavutil/log.h>

static int close_inherited(void) {
#ifdef SYS_close_range
    if (syscall(SYS_close_range, 3U, UINT_MAX, 0U) == 0)
        return 0;
    if (errno != ENOSYS && errno != EPERM)
        return -1;
#endif
    struct rlimit files;
    if (getrlimit(RLIMIT_NOFILE, &files) || files.rlim_max > INT_MAX)
        return -1;
    for (int fd = 3; fd < (int)files.rlim_max; ++fd)
        close(fd);
    return 0;
}

static int allow_syscall(scmp_filter_ctx filter, const char *name) {
    int nr = seccomp_syscall_resolve_name(name);
    return nr < 0 ? 0 : seccomp_rule_add(filter, SCMP_ACT_ALLOW, nr, 0);
}

static int allow_fd(scmp_filter_ctx filter, const char *name, int fd) {
    int nr = seccomp_syscall_resolve_name(name);
    return nr < 0 ? 0 : seccomp_rule_add(filter, SCMP_ACT_ALLOW, nr, 1, SCMP_A0(SCMP_CMP_EQ, fd));
}

static int sandbox(int input, int output, int diagnostic) {
    /* libav only gets pre-opened files. No path opens, network or child processes. */
    static const char *const common[] = {
        "brk", "munmap", "mremap", "madvise", "mprotect", "futex",
        "clock_gettime", "gettimeofday", "getrandom", "getpid", "gettid", "sched_getaffinity",
        "rt_sigaction", "rt_sigprocmask", "rt_sigreturn", "sigaltstack", "close",
        "exit", "exit_group", "restart_syscall",
    };
    scmp_filter_ctx filter = seccomp_init(SCMP_ACT_ERRNO(EPERM));
    if (!filter)
        return -1;
    int rc = 0;
    for (size_t i = 0; !rc && i < sizeof(common) / sizeof(*common); ++i)
        rc = allow_syscall(filter, common[i]);
    if (!rc)
        rc = seccomp_rule_add(filter, SCMP_ACT_ALLOW, SCMP_SYS(mmap), 1,
                              SCMP_A3(SCMP_CMP_MASKED_EQ, MAP_ANONYMOUS, MAP_ANONYMOUS));
    if (!rc)
        rc = allow_fd(filter, "pread64", input);
    if (!rc)
        rc = allow_fd(filter, "pwrite64", output);
    if (!rc)
        rc = allow_fd(filter, "ftruncate", output);
    if (!rc)
        rc = allow_fd(filter, "fsync", output);
    if (!rc && diagnostic >= 0)
        rc = allow_fd(filter, "write", diagnostic);
    if (!rc)
        rc = seccomp_load(filter);
    seccomp_release(filter);
    return rc;
}

/* Fixed diagnostics only. Library messages may contain input metadata. */
static void report(int fd, const char *message, size_t size) {
    if (fd >= 0) {
        ssize_t ignored = write(fd, message, size);
        (void)ignored;
    }
}

#define ERROR(message) report(diagnostic, message "\n", sizeof(message))

int main(int argc, char **argv) {
    const int diagnostic = fcntl(STDERR_FILENO, F_GETFD) < 0 ? -1 : STDERR_FILENO;
    if (argc != 3) {
        ERROR("usage: audio-extract INPUT EMPTY_OUTPUT");
        return 2;
    }

    if (close_inherited()) {
        ERROR("audio-extract: could not close inherited descriptors");
        return 1;
    }
    close(STDIN_FILENO);
    close(STDOUT_FILENO);
    int input = open(argv[1], O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK);
    struct stat src;
    if (input < 0 || fstat(input, &src) || !S_ISREG(src.st_mode)) {
        ERROR("audio-extract: expected a regular input file");
        return 2;
    }
    if (src.st_size < 8 || src.st_size > MAX_INPUT_BYTES) {
        ERROR("audio-extract: input is outside media size limits");
        return 3;
    }

    int output = open(argv[2], O_WRONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK);
    struct stat dst;
    if (output < 0 || flock(output, LOCK_EX | LOCK_NB) || fstat(output, &dst) ||
        !S_ISREG(dst.st_mode) || dst.st_size != 0 || dst.st_nlink != 1 ||
        (src.st_dev == dst.st_dev && src.st_ino == dst.st_ino)) {
        ERROR("audio-extract: expected a separate empty regular output file");
        return 2;
    }

    struct rlimit memory = {192ULL << 20, 192ULL << 20};
    struct rlimit file = {MAX_OUTPUT_BYTES, MAX_OUTPUT_BYTES};
    struct rlimit core = {0, 0};
    sigset_t timeout_signal;
    if (setrlimit(RLIMIT_AS, &memory) || setrlimit(RLIMIT_FSIZE, &file) ||
        setrlimit(RLIMIT_CORE, &core) || signal(SIGXFSZ, SIG_IGN) == SIG_ERR ||
        signal(SIGALRM, SIG_DFL) == SIG_ERR || sigemptyset(&timeout_signal) ||
        sigaddset(&timeout_signal, SIGALRM) || sigprocmask(SIG_UNBLOCK, &timeout_signal, NULL)) {
        ERROR("audio-extract: could not apply process limits");
        return 1;
    }
    av_log_set_level(AV_LOG_QUIET);
    av_cpu_force_count(1);
    alarm(300);
    if (sandbox(input, output, diagnostic)) {
        ERROR("audio-extract: seccomp could not be applied");
        return 1;
    }

    int rc = extract_aac_wav(input, src.st_size, output);
    if (rc < 0 || fsync(output)) {
        if (ftruncate(output, 0)) {
            ERROR("audio-extract: failed to clear the output");
            return 1;
        }
        if (rc == AVERROR_INVALIDDATA || rc == AVERROR_EOF || rc == AVERROR_PATCHWELCOME ||
            rc == AVERROR(EINVAL) || rc == AVERROR(EFBIG)) {
            ERROR("audio-extract: unable to extract AAC from MP4/MOV within media limits");
            return 3;
        }
        ERROR("audio-extract: extraction process failed");
        return 1;
    }

    if (close(output)) {
        ERROR("audio-extract: could not close the output");
        return 1;
    }
    return 0;
}
