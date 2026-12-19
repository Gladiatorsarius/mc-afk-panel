/* Trusted launcher for the Linux runner, built statically and bound into its chroot. */
#define _GNU_SOURCE
#include <errno.h>
#include <stddef.h>
#include <signal.h>
#include <stdlib.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <linux/audit.h>
#include <linux/capability.h>
#include <linux/filter.h>
#include <linux/sched.h>
#include <linux/seccomp.h>

#ifndef __NR_clone3
#error "Linux headers with clone3 are required to block that syscall"
#endif

#if __BYTE_ORDER__ != __ORDER_LITTLE_ENDIAN__
#error "the script guard only supports little-endian Linux"
#endif
#if defined(__x86_64__) && !defined(__ILP32__)
#define SCRIPT_ARCH AUDIT_ARCH_X86_64
#elif defined(__aarch64__) && !defined(__ILP32__)
#define SCRIPT_ARCH AUDIT_ARCH_AARCH64
#else
#error "the script guard supports Linux x86-64 and arm64"
#endif

#define ERRNO_RET(number) (SECCOMP_RET_ERRNO | (number))
#define DENY_SYSCALL(call, error) \
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, (call), 0, 1), \
    BPF_STMT(BPF_RET | BPF_K, ERRNO_RET(error))

static int install_filter(void) {
    struct sock_filter instructions[] = {
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SCRIPT_ARCH, 1, 0),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
#if defined(__x86_64__)
        /* Do not inherit the x32 alternate syscall ABI on x86-64. */
        BPF_JUMP(BPF_JMP | BPF_JSET | BPF_K, 0x40000000U, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, ERRNO_RET(ENOSYS)),
#endif
        /* Its flags are behind a pointer. ENOSYS lets libc use clone for threads. */
        DENY_SYSCALL(__NR_clone3, ENOSYS),
#ifdef __NR_fork
        DENY_SYSCALL(__NR_fork, EPERM),
#endif
#ifdef __NR_vfork
        DENY_SYSCALL(__NR_vfork, EPERM),
#endif
        DENY_SYSCALL(__NR_setns, EPERM),
        DENY_SYSCALL(__NR_unshare, EPERM),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_clone, 0, 3),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])),
        BPF_JUMP(BPF_JMP | BPF_JSET | BPF_K, CLONE_THREAD, 1, 0),
        BPF_STMT(BPF_RET | BPF_K, ERRNO_RET(EPERM)),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
    };
    struct sock_fprog filter = {
        .len = sizeof(instructions) / sizeof(instructions[0]),
        .filter = instructions,
    };
    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) < 0) return -1;
    return prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &filter);
}

static int drop_caps(void) {
    struct __user_cap_header_struct header = { .version = _LINUX_CAPABILITY_VERSION_3, .pid = 0 };
    struct __user_cap_data_struct caps[2] = {{0}, {0}};
    for (int capability = 0; capability < 64; ++capability) {
        if (prctl(PR_CAPBSET_DROP, capability, 0, 0, 0) < 0 && errno != EINVAL) return -1;
    }
    if (prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_CLEAR_ALL, 0, 0, 0) < 0) return -1;
    return syscall(SYS_capset, &header, &caps);
}

static int verify_subprocess_denied(void) {
    /* This check is trusted native code. It never executes an untrusted payload. */
    pid_t pid = fork();
    if (pid == 0) _exit(1);
    if (pid > 0) {
        waitpid(pid, NULL, 0);
        errno = EACCES;
        return -1;
    }
    if (errno == EPERM) return 0;
    return -1;
}

int main(int argc, char **argv) {
    if (argc > 3 && strcmp(argv[1], "--bind-parent") == 0) {
        /* Host-side trusted launcher: cover the original agent PID's lifetime,
         * including an abrupt exit before the manager processes dependencies. */
        char *end;
        long parent = strtol(argv[2], &end, 10);
        if (*end || parent <= 1 ||
            prctl(PR_SET_PDEATHSIG, SIGKILL, 0, 0, 0) < 0 || getppid() != parent) {
            fputs("script guard parent was not bound\n", stderr);
            return 70;
        }
        execv("/usr/bin/systemd-run", &argv[3]);
        perror("script guard scope launch");
        return 70;
    }
    if (argc != 2) return 64;
    int self_test = strcmp(argv[1], "--check") == 0;
    if (!self_test && drop_caps() < 0) {
        perror("script guard capability setup");
        return 70;
    }
    if (install_filter() < 0 || verify_subprocess_denied() < 0) {
        perror("script guard kernel subprocess policy");
        return 70;
    }
    if (self_test) {
        puts("kernel denied subprocess creation");
        return 0;
    }
    execl("/node", "/node", "--permission", argv[1], "/app/runner.js", (char *)NULL);
    perror("script guard node launch");
    return 70;
}
