#include "satori_semantic.h"
#include <stdio.h>
#include <fcntl.h>
#include <unistd.h>
#include <string.h>
#include <sys/stat.h>
#include "foundation/sha256.h"
#include <stdlib.h>

/* One bounded project per process. Both Linux targets and the WASM ABI are LE. */
typedef struct { uint32_t len; char *data; } Field;
static uint32_t remaining = SATORI_MAX_TOTAL_INPUT_BYTES + 16 * 1024 * 1024;

static uint32_t word(void) {
    uint32_t n;
    if (fread(&n, sizeof n, 1, stdin) != 1) exit(2);
    return n;
}

static Field field(void) {
    uint32_t n = word();
    if (n > remaining) exit(2);
    remaining -= n;
    char *data = malloc(n + 1);
    if (!data || fread(data, 1, n, stdin) != n) exit(2);
    data[n] = 0;
    return (Field){n, data};
}

static int failure(int rc, const char *detail) {
    fprintf(stderr, "semantic error %d: %s\n", rc, detail ? detail : "unknown");
    return 3;
}

// Open each component beneath the pinned root. A changed, non-regular or
// undecodable source must use the caller's original validated observation.
static Field disk_source(int root, Field path, Field digest) {
    if (strlen(path.data) != path.len || digest.len != 64) exit(5);
    int fd = dup(root);
    char *part = path.data;
    while (fd >= 0) {
        char *slash = strchr(part, '/');
        if (slash) *slash = 0;
        if (!*part || !strcmp(part, ".") || !strcmp(part, "..")) exit(5);
        int next = openat(fd, part, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK | (slash ? O_DIRECTORY : 0));
        close(fd);
        fd = next;
        if (!slash) break;
        *slash = '/';
        part = slash + 1;
    }
    struct stat st;
    if (fd < 0 || fstat(fd, &st) || !S_ISREG(st.st_mode) || st.st_size < 0 || st.st_size > remaining) exit(5);
    uint32_t length = (uint32_t)st.st_size;
    remaining -= length;
    char *data = malloc(length + 1);
    if (!data) exit(5);
    for (uint32_t pos = 0; pos < length;) {
        ssize_t n = read(fd, data + pos, length - pos);
        if (n <= 0) exit(5);
        pos += (uint32_t)n;
    }
    if (read(fd, data + length, 1) != 0) exit(5);
    close(fd);
    data[length] = 0;
    char actual[65];
    cbm_sha256_hex(data, length, actual);
    if (memcmp(actual, digest.data, 64)) exit(5);
    free(digest.data);
    return (Field){length, data};
}

int main(void) {
    Field language = field();
    int root = -1;
    if (language.len == 0) {
        free(language.data);
        Field directory = field();
        root = open(directory.data, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
        if (root < 0) return 5;
        free(directory.data);
        language = field();
    }
    SatoriSemanticHandle h;
    int status = satori_semantic_create(language.data, language.len, &h);
    if (status) return failure(status, satori_semantic_global_last_error_message());
    free(language.data);
    for (int aux = 1; aux >= 0; aux--) {
        uint32_t count = word();
        if (count > (aux ? SATORI_MAX_AUXILIARIES : SATORI_MAX_SOURCES)) return 2;
        for (uint32_t i = 0; i < count; i++) {
            Field role = aux ? field() : (Field){0};
            Field path = field();
            Field source = field();
            if (!aux && root >= 0) source = disk_source(root, path, source);
            int rc = aux
                ? satori_semantic_add_auxiliary(h, role.data, role.len, path.data, path.len, source.data, source.len)
                : satori_semantic_add_source(h, path.data, path.len, source.data, source.len);
            free(role.data);
            free(path.data);
            free(source.data);
            if (rc) return failure(rc, satori_semantic_last_error(h));
        }
    }
    if (getchar() != EOF || ferror(stdin)) return 2;
    status = satori_semantic_prepare(h);
    if (!status) status = satori_semantic_resolve(h);
    if (status) return failure(status, satori_semantic_last_error(h));
    uint32_t counts[] = {satori_semantic_abi_version(), satori_semantic_result_count(h),
                         satori_semantic_diagnostic_count(h), 0};
    const char *strings = satori_semantic_string_table(h, &counts[3]);
    if (fwrite(counts, sizeof counts, 1, stdout) != 1 ||
        (counts[1] && fwrite(satori_semantic_results(h), sizeof(SatoriSemanticResultV1), counts[1], stdout) != counts[1]) ||
        (counts[2] && fwrite(satori_semantic_diagnostics(h), sizeof(SatoriSemanticDiagnosticV1), counts[2], stdout) != counts[2]) ||
        (counts[3] && fwrite(strings, 1, counts[3], stdout) != counts[3]) || fflush(stdout)) return 4;
    satori_semantic_destroy(h);
    return 0;
}
