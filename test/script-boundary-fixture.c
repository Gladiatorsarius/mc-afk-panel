/* Trusted disposable-host fixture. This code is never invoked for a panel script. */
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <unistd.h>

static int read_group(char *group, size_t size) {
    FILE *file = fopen("/proc/self/cgroup", "re");
    if (!file) return -1;
    char line[512];
    int ok = fgets(line, sizeof(line), file) && strncmp(line, "0::/", 4) == 0;
    fclose(file);
    if (!ok) return -1;
    line[strcspn(line, "\n")] = 0;
    return snprintf(group, size, "/sys/fs/cgroup%s", line + 3) >= (int)size ? -1 : 0;
}

static unsigned long read_value(const char *group, const char *file, const char *key) {
    char path[640], line[128], name[80];
    unsigned long value;
    if (snprintf(path, sizeof(path), "%s/%s", group, file) >= (int)sizeof(path)) return (unsigned long)-1;
    FILE *input = fopen(path, "re");
    if (!input) return (unsigned long)-1;
    while (fgets(line, sizeof(line), input)) {
        if ((!key && sscanf(line, "%lu", &value) == 1) ||
            (key && sscanf(line, "%79s %lu", name, &value) == 2 && strcmp(key, name) == 0)) {
            fclose(input);
            return value;
        }
    }
    fclose(input);
    return (unsigned long)-1;
}

static int pressure(const char *kind) {
    char group[600];
    if (read_group(group, sizeof(group)) < 0 || !strstr(group, "/mc-panel-proof-")) return 2;
    if (strcmp(kind, "tasks") == 0) {
        unsigned long before = read_value(group, "pids.events", "max");
        if (before == (unsigned long)-1 || read_value(group, "pids.max", NULL) != 1) return 2;
        pid_t child = fork();
        if (child == 0) _exit(3);
        if (child > 0) { waitpid(child, NULL, 0); return 3; }
        int denied = errno;
        unsigned long after = read_value(group, "pids.events", "max");
        if (denied != EAGAIN || after == (unsigned long)-1 || after <= before) return 3;
        puts("kernel tasks ceiling refused one additional trusted task");
        return 0;
    }
    if (strcmp(kind, "memory") != 0) return 2;
    const size_t budget = 24U * 1024U * 1024U;
    unsigned long before = read_value(group, "memory.events", "oom_kill");
    if (read_value(group, "memory.max", NULL) != budget || read_value(group, "memory.swap.max", NULL) != 0 ||
        before == (unsigned long)-1) return 2;
    pid_t child = fork();
    if (child < 0) return 3;
    if (child == 0) {
        const size_t bytes = 32U * 1024U * 1024U;
        volatile unsigned char *buf = malloc(bytes);
        if (!buf) _exit(4);
        for (size_t i = 0; i < bytes; i += 4096) buf[i] = 1;
        _exit(5);
    }
    int status;
    if (waitpid(child, &status, 0) != child || !WIFSIGNALED(status) || WTERMSIG(status) != SIGKILL) return 3;
    unsigned long after = read_value(group, "memory.events", "oom_kill");
    if (after == (unsigned long)-1 || after <= before) return 3;
    puts("kernel memory ceiling counted the trusted allocator termination");
    return 0;
}

int main(int argc, char **argv) {
    if (argc != 2) return 2;
    if (strcmp(argv[1], "memory") == 0 || strcmp(argv[1], "tasks") == 0) return pressure(argv[1]);
    /* The chroot launcher supplies the existing Node-sized argument. This is
     * a separate native fixture, not a special mode accessible to script text. */
    if (strncmp(argv[1], "--max-old-space-size=", 21) != 0) return 2;
    if (access("/etc/passwd", F_OK) == 0 || errno != ENOENT) return 3;
    int fd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) return 3;
    struct sockaddr_in listener = { .sin_family = AF_INET, .sin_port = htons(42191), .sin_addr.s_addr = htonl(INADDR_LOOPBACK) };
    int connected = connect(fd, (struct sockaddr *)&listener, sizeof(listener));
    int denied = errno;
    close(fd);
    if (connected == 0 || (denied != ENETUNREACH && denied != ECONNREFUSED && denied != EHOSTUNREACH)) return 3;
    puts("chroot hid the existing host path; runner namespace could not reach the host loopback fixture");
    return 0;
}
