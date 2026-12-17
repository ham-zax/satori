#include "satori_semantic.h"
#include "common/arena.h"
#include "common/scope.h"
#include "common/type_rep.h"
#include "common/type_registry.h"
#include "common/lsp_node_iter.h"
#include "languages/go/go_lsp.h"
#include "languages/java/java_lsp.h"
#include "languages/kotlin/kotlin_lsp.h"
#include "languages/php/php_lsp.h"
#include "hash_table.h"
#include "languages/csharp/cs_lsp.h"
#include "languages/cpp/c_lsp.h"
#include "languages/rust/rust_lsp.h"

/* Satisfies upstream java_lsp.c telemetry hook without linking CBM's pipeline. */
void cbm_pxc_count_perfile_defs(uint64_t defs) {
    (void)defs;
}
#include "languages/rust/rust_cargo.h"
#include "minimal-compat/cbm_compat.h"
#include "tree_sitter/api.h"
#include "helpers.h"
#include <stdlib.h>
#include <string.h>
#include <stdio.h>

extern const TSLanguage *tree_sitter_go(void);
extern const TSLanguage *tree_sitter_java(void);
extern const TSLanguage *tree_sitter_c_sharp(void);
extern const TSLanguage *tree_sitter_cpp(void);
extern const TSLanguage *tree_sitter_rust(void);
extern const TSLanguage *tree_sitter_kotlin(void);
extern const TSLanguage *tree_sitter_php_only(void);

/* Satori deliberately routes .c through the C++ analyzer. Upstream c_lsp.c
 * still references its dormant C-mode parser branch, so satisfy that link
 * symbol with the same grammar Satori already treats as authoritative. */
const TSLanguage *tree_sitter_c(void) {
    return tree_sitter_cpp();
}

#define SATORI_ENGINE_VERSION_STR "cbm-9a4da7a3+satori-multilang-semantic-v3"

typedef struct {
    char *path;
    uint32_t path_len;
    char *source;
    uint32_t source_len;
} SatoriSourceFile;

typedef struct {
    char *role;
    uint32_t role_len;
    char *path;
    uint32_t path_len;
    char *source;
    uint32_t source_len;
} SatoriAuxiliaryFile;

typedef struct {
    char *data;
    uint32_t len;
    uint32_t cap;
    /* Open-addressing index over interned strings: entry offset + 1, 0 = empty.
     * A linear scan of `data` per intern was quadratic in project size. */
    uint32_t *index;
    uint32_t index_cap;
    uint32_t index_count;
} SatoriStringTable;

typedef struct {
    bool active;
    uint32_t handle_id;
    char language[32];

    CBMArena arena;

    SatoriSourceFile *sources;
    uint32_t source_count;
    uint32_t source_cap;
    uint64_t total_source_bytes;

    SatoriAuxiliaryFile *auxiliaries;
    uint32_t aux_count;
    uint32_t aux_cap;
    uint64_t total_aux_bytes;

    SatoriSemanticResultV1 *results;
    uint32_t result_count;
    uint32_t result_cap;

    SatoriSemanticDiagnosticV1 *diagnostics;
    uint32_t diagnostic_count;
    uint32_t diagnostic_cap;

    SatoriStringTable str_table;
    char last_error[512];
} SatoriSession;

static SatoriSession s_sessions[SATORI_MAX_HANDLES];
static uint32_t s_next_handle_id = 1;
static char s_global_last_error[512] = "";

/* Port of CBM fa258d34 (#2078): parse every file as if its last line were
 * terminated. A grammar that ends a construct at the line terminator (a C#
 * preprocessor directive) leaves it unterminated at EOF, and the resulting
 * error drops the whole file from semantic eligibility. The parser reads one
 * virtual "\n" past EOF; one tree edit then deletes it again, so every node
 * is clamped back to the real bytes and points. The caller's buffer is never
 * copied or written. Empty files and files ending in "\n" parse unchanged. */
typedef struct {
    const char *string;
    uint32_t length;
    bool virtual_newline;
} SatoriStringInput;

#define SATORI_TREE_CACHE_SLOTS 65536
#define SATORI_TREE_CACHE_PROBE_LIMIT 64
#define SATORI_TREE_CACHE_BYTES (32ULL * 1024ULL * 1024ULL)

typedef struct {
    char *bytes;
    uint32_t path_len;
    uint32_t source_len;
    TSTree *tree;
} SatoriTreeCacheEntry;

static SatoriTreeCacheEntry s_tree_cache[SATORI_TREE_CACHE_SLOTS];
static uint64_t s_tree_cache_bytes;
static const TSLanguage *s_tree_cache_language;

static void satori_clear_tree_cache(void) {
    for (uint32_t i = 0; i < SATORI_TREE_CACHE_SLOTS; i++) {
        SatoriTreeCacheEntry *entry = &s_tree_cache[i];
        free(entry->bytes);
        if (entry->tree) ts_tree_delete(entry->tree);
        memset(entry, 0, sizeof(*entry));
    }
    s_tree_cache_bytes = 0;
}

static uint32_t satori_tree_cache_slot(const TSLanguage *language, const SatoriSourceFile *sf) {
    uint64_t hash = 14695981039346656037ULL ^ (uintptr_t)language;
    for (uint32_t i = 0; i < sf->path_len; i++) {
        hash = (hash ^ (unsigned char)sf->path[i]) * 1099511628211ULL;
    }
    return (uint32_t)(hash % SATORI_TREE_CACHE_SLOTS);
}

/* Finds the entry for this path, or the first empty slot on the probe chain.
 * Returns NULL when the probe limit is reached. The caller then parses without
 * caching, which costs time but never returns a wrong tree. */
static SatoriTreeCacheEntry *satori_tree_cache_lookup(const TSLanguage *language,
                                                      const SatoriSourceFile *sf,
                                                      uint32_t *empty_slot) {
    uint32_t slot = satori_tree_cache_slot(language, sf);
    *empty_slot = UINT32_MAX;
    for (uint32_t probe = 0; probe < SATORI_TREE_CACHE_PROBE_LIMIT; probe++) {
        uint32_t index = (slot + probe) % SATORI_TREE_CACHE_SLOTS;
        SatoriTreeCacheEntry *entry = &s_tree_cache[index];
        if (!entry->tree) {
            *empty_slot = index;
            return NULL;
        }
        if (entry->path_len == sf->path_len
            && memcmp(entry->bytes, sf->path, sf->path_len) == 0) {
            return entry;
        }
    }
    return NULL;
}

static const char *satori_string_read(void *payload, uint32_t byte, TSPoint point,
                                      uint32_t *bytes_read) {
    (void)point;
    SatoriStringInput *self = (SatoriStringInput *)payload;
    if (byte >= self->length) {
        if (self->virtual_newline && byte == self->length) {
            *bytes_read = 1;
            return "\n";
        }
        *bytes_read = 0;
        return "";
    }
    *bytes_read = self->length - byte;
    return self->string + byte;
}

static TSPoint satori_source_end_point(const char *source, uint32_t len) {
    TSPoint end = {0, 0};
    const char *p = source;
    const char *stop = source + len;
    const char *nl;
    while (p < stop && (nl = memchr(p, '\n', (size_t)(stop - p))) != NULL) {
        end.row++;
        p = nl + 1;
    }
    end.column = (uint32_t)(stop - p);
    return end;
}

const char *cbm_c_mask_crlf_splices(CBMArena *a, const char *source, int source_len) {
    if (!a || !source) {
        return source;
    }
    char *out = NULL;
    for (int i = 0; i + 2 < source_len; i++) {
        if (source[i] != '\\' || source[i + 1] != '\r' || source[i + 2] != '\n') {
            continue;
        }
        if (!out) {
            out = (char *)cbm_arena_alloc(a, (size_t)source_len + 1);
            if (!out) {
                return source;
            }
            memcpy(out, source, (size_t)source_len);
            out[source_len] = '\0';
        }
        out[i] = ' ';
        out[i + 1] = '\\';
        i += 2;
    }
    return out ? out : source;
}

#ifdef SATORI_NATIVE
#include <pthread.h>
#include <stdatomic.h>
static pthread_mutex_t tree_lock = PTHREAD_MUTEX_INITIALIZER;
#define LOCK_TREES() pthread_mutex_lock(&tree_lock)
#define UNLOCK_TREES() pthread_mutex_unlock(&tree_lock)
#else
#define LOCK_TREES() ((void)0)
#define UNLOCK_TREES() ((void)0)
#endif

static TSTree *satori_parse_source(TSParser *parser, const SatoriSourceFile *sf) {
    const TSLanguage *language = ts_parser_language(parser);
    LOCK_TREES();
    if (language != s_tree_cache_language) {
        satori_clear_tree_cache();
        s_tree_cache_language = language;
    }
    uint32_t empty_slot;
    SatoriTreeCacheEntry *entry = satori_tree_cache_lookup(language, sf, &empty_slot);
    if (entry && entry->source_len == sf->source_len
        && memcmp(entry->bytes + entry->path_len, sf->source, sf->source_len) == 0) {
        TSTree *copy = ts_tree_copy(entry->tree);
        UNLOCK_TREES();
        return copy;
    }
    UNLOCK_TREES();

    CBMArena mask_arena;
    cbm_arena_init(&mask_arena);
    const char *source = sf->source;
    uint32_t source_len = sf->source_len;
    if (language == tree_sitter_cpp()) {
        source = cbm_c_mask_crlf_splices(&mask_arena, source, (int)source_len);
    } else if (language == tree_sitter_php_only()) {
        source = cbm_php_mask_inline_html(&mask_arena, source, (int)source_len);
    }
    SatoriStringInput input = {source, source_len, source_len > 0 && source[source_len - 1] != '\n'};
    TSInput ts_input = {&input, satori_string_read, TSInputEncodingUTF8};
    TSTree *tree = ts_parser_parse(parser, NULL, ts_input);
    if (tree && input.virtual_newline) {
        TSPoint end = satori_source_end_point(source, source_len);
        TSInputEdit drop_virtual_newline = {
            .start_byte = source_len,
            .old_end_byte = source_len + 1,
            .new_end_byte = source_len,
            .start_point = end,
            .old_end_point = {end.row + 1, 0},
            .new_end_point = end,
        };
        ts_tree_edit(tree, &drop_virtual_newline);
    }
    cbm_arena_destroy(&mask_arena);
    uint64_t bytes = (uint64_t)sf->path_len + sf->source_len;
    LOCK_TREES();
#ifdef SATORI_NATIVE
    /* Another parser may have filled this slot while we were parsing. */
    entry = satori_tree_cache_lookup(language, sf, &empty_slot);
#endif
    if (!entry && empty_slot != UINT32_MAX) entry = &s_tree_cache[empty_slot];
    uint64_t old_bytes = entry && entry->tree
        ? (uint64_t)entry->path_len + entry->source_len
        : 0;
    if (entry && tree && bytes <= SATORI_TREE_CACHE_BYTES
        && s_tree_cache_bytes - old_bytes <= SATORI_TREE_CACHE_BYTES - bytes) {
        char *copy = (char *)malloc((size_t)bytes);
        if (copy) {
            memcpy(copy, sf->path, sf->path_len);
            memcpy(copy + sf->path_len, sf->source, sf->source_len);
            TSTree *tree_copy = ts_tree_copy(tree);
            free(entry->bytes);
            if (entry->tree) ts_tree_delete(entry->tree);
            entry->bytes = copy;
            entry->path_len = sf->path_len;
            entry->source_len = sf->source_len;
            entry->tree = tree_copy;
            s_tree_cache_bytes = s_tree_cache_bytes - old_bytes + bytes;
        }
    }
    UNLOCK_TREES();
    return tree;
}

/* Keeps a pass-1 tree for pass 2 while the retained source stays within
 * SATORI_MAX_RETAINED_TREE_SOURCE_BYTES; otherwise frees it now. */
static void satori_retain_or_free_tree(TSTree **tree, uint32_t source_len,
                                       uint64_t *retained_bytes) {
    if (source_len > SATORI_MAX_RETAINED_TREE_SOURCE_BYTES - *retained_bytes) {
        ts_tree_delete(*tree);
        *tree = NULL;
    } else {
        *retained_bytes += source_len;
    }
}

/* Parses a source again when pass 1 freed its tree. Parsing is deterministic,
 * so the second parse equals the pass-1 tree. */
static TSTree *satori_retained_or_parsed_tree(TSParser *parser, TSTree **tree,
                                              const SatoriSourceFile *sf) {
    if (!*tree) *tree = satori_parse_source(parser, sf);
    return *tree;
}

static void set_global_error(const char *msg) {
    if (!msg) {
        s_global_last_error[0] = '\0';
        return;
    }
    strncpy(s_global_last_error, msg, sizeof(s_global_last_error) - 1);
    s_global_last_error[sizeof(s_global_last_error) - 1] = '\0';
}

static void set_session_error(SatoriSession *s, const char *msg) {
    if (!s) return;
    if (!msg) {
        s->last_error[0] = '\0';
        return;
    }
    strncpy(s->last_error, msg, sizeof(s->last_error) - 1);
    s->last_error[sizeof(s->last_error) - 1] = '\0';
}

static SatoriSession *find_session(SatoriSemanticHandle handle) {
    if (handle == 0) return NULL;
    for (int i = 0; i < SATORI_MAX_HANDLES; i++) {
        if (s_sessions[i].active && s_sessions[i].handle_id == handle) {
            return &s_sessions[i];
        }
    }
    return NULL;
}

static uint32_t str_table_hash(const char *str, uint32_t len) {
    uint32_t h = 2166136261u;
    for (uint32_t i = 0; i < len; i++) {
        h ^= (unsigned char)str[i];
        h *= 16777619u;
    }
    return h;
}

static void str_table_reset(SatoriStringTable *st) {
    free(st->data);
    free(st->index);
    memset(st, 0, sizeof(*st));
}

/* Doubles the index; entries are the NUL-terminated strings already in data. */
static bool str_table_grow_index(SatoriStringTable *st) {
    uint32_t new_cap = st->index_cap == 0 ? 1024 : st->index_cap * 2;
    uint32_t *new_index = (uint32_t *)calloc(new_cap, sizeof(uint32_t));
    if (!new_index) return false;
    for (uint32_t i = 0; i < st->index_cap; i++) {
        uint32_t entry = st->index[i];
        if (!entry) continue;
        const char *str = st->data + entry - 1;
        uint32_t slot = str_table_hash(str, (uint32_t)strlen(str)) & (new_cap - 1);
        while (new_index[slot]) slot = (slot + 1) & (new_cap - 1);
        new_index[slot] = entry;
    }
    free(st->index);
    st->index = new_index;
    st->index_cap = new_cap;
    return true;
}

static bool str_table_intern_checked(SatoriStringTable *st, const char *str, uint32_t len, uint32_t *out_offset, uint32_t *out_len) {
    if (!out_offset || !out_len) return false;
    if (!str || len == 0) {
        *out_offset = 0;
        *out_len = 0;
        return true;
    }

    if ((st->index_count + 1) * 10 > st->index_cap * 7 && !str_table_grow_index(st)) {
        *out_offset = 0;
        *out_len = 0;
        return false;
    }
    uint32_t slot = str_table_hash(str, len) & (st->index_cap - 1);
    while (st->index[slot]) {
        uint32_t offset = st->index[slot] - 1;
        if (offset + len < st->len && st->data[offset + len] == '\0' && memcmp(st->data + offset, str, len) == 0) {
            *out_offset = offset;
            *out_len = len;
            return true;
        }
        slot = (slot + 1) & (st->index_cap - 1);
    }

    /* Append to string table */
    uint32_t needed = st->len + len + 1;
    if (needed > SATORI_MAX_STR_TABLE_BYTES) {
        *out_offset = 0;
        *out_len = 0;
        return false;
    }
    if (needed > st->cap) {
        uint32_t new_cap = st->cap == 0 ? 1024 : st->cap * 2;
        while (new_cap < needed) new_cap *= 2;
        char *new_data = (char *)realloc(st->data, new_cap);
        if (!new_data) {
            *out_offset = 0;
            *out_len = 0;
            return false;
        }
        st->data = new_data;
        st->cap = new_cap;
    }

    uint32_t offset = st->len;
    memcpy(st->data + offset, str, len);
    st->data[offset + len] = '\0';
    st->len += len + 1;
    st->index[slot] = offset + 1;
    st->index_count++;
    *out_offset = offset;
    *out_len = len;
    return true;
}

uint32_t satori_semantic_abi_version(void) {
    return SATORI_SEMANTIC_ABI_VERSION;
}

const char *satori_semantic_engine_version(void) {
    return SATORI_ENGINE_VERSION_STR;
}

const char *satori_semantic_global_last_error_message(void) {
    return s_global_last_error;
}

const char *satori_semantic_last_error_message(SatoriSemanticHandle handle) {
    SatoriSession *s = find_session(handle);
    if (!s) return s_global_last_error;
    return s->last_error;
}

const char *satori_semantic_last_error(SatoriSemanticHandle handle) {
    return satori_semantic_last_error_message(handle);
}

int satori_semantic_create(const char *language, uint32_t language_len, SatoriSemanticHandle *out_handle) {
    if (!out_handle) {
        set_global_error("Null out_handle pointer");
        return SATORI_SEMANTIC_ERR_INVALID_ARGUMENT;
    }
    *out_handle = 0;

    bool supported_language = language
        && ((language_len == 2 && memcmp(language, "go", 2) == 0)
            || (language_len == 4 && memcmp(language, "java", 4) == 0)
            || (language_len == 3 && memcmp(language, "cpp", 3) == 0)
            || (language_len == 4 && memcmp(language, "rust", 4) == 0)
            || (language_len == 6 && memcmp(language, "csharp", 6) == 0)
            || (language_len == 6 && memcmp(language, "kotlin", 6) == 0)
            || (language_len == 3 && memcmp(language, "php", 3) == 0));
    if (!supported_language) {
        set_global_error("Unsupported semantic language");
        return SATORI_SEMANTIC_ERR_INVALID_ARGUMENT;
    }

    /* Find empty session slot */
    SatoriSession *s = NULL;
    for (int i = 0; i < SATORI_MAX_HANDLES; i++) {
        if (!s_sessions[i].active) {
            s = &s_sessions[i];
            break;
        }
    }

    if (!s) {
        set_global_error("Max session handles exceeded (64)");
        return SATORI_SEMANTIC_ERR_RESOURCE_LIMIT_EXCEEDED;
    }

    memset(s, 0, sizeof(SatoriSession));
    s->active = true;
    s->handle_id = s_next_handle_id++;
    memcpy(s->language, language, language_len);
    s->language[language_len] = '\0';

    cbm_arena_init(&s->arena);

    *out_handle = s->handle_id;
    return SATORI_SEMANTIC_OK;
}

int satori_semantic_add_source(SatoriSemanticHandle handle, const char *path, uint32_t path_len, const char *source, uint32_t source_len) {
    SatoriSession *s = find_session(handle);
    if (!s) {
        set_global_error("Handle not found in add_source");
        return SATORI_SEMANTIC_ERR_HANDLE_NOT_FOUND;
    }

    if (!path || path_len == 0 || !source) {
        set_session_error(s, "Invalid source arguments");
        return SATORI_SEMANTIC_ERR_INVALID_ARGUMENT;
    }

    if (s->source_count >= SATORI_MAX_SOURCES) {
        set_session_error(s, "Max source files exceeded (20000)");
        return SATORI_SEMANTIC_ERR_RESOURCE_LIMIT_EXCEEDED;
    }

    if ((uint64_t)source_len > SATORI_MAX_TOTAL_SOURCE_BYTES ||
        s->total_source_bytes > SATORI_MAX_TOTAL_SOURCE_BYTES - (uint64_t)source_len) {
        set_session_error(s, "Total source bytes limit exceeded (100MB)");
        return SATORI_SEMANTIC_ERR_RESOURCE_LIMIT_EXCEEDED;
    }

    uint64_t current_input_bytes = s->total_source_bytes + s->total_aux_bytes;
    if ((uint64_t)source_len > SATORI_MAX_TOTAL_INPUT_BYTES ||
        current_input_bytes > SATORI_MAX_TOTAL_INPUT_BYTES - (uint64_t)source_len) {
        set_session_error(s, "Total input bytes limit exceeded (110MB)");
        return SATORI_SEMANTIC_ERR_RESOURCE_LIMIT_EXCEEDED;
    }

    if (s->source_count >= s->source_cap) {
        uint32_t new_cap = s->source_cap == 0 ? 16 : s->source_cap * 2;
        SatoriSourceFile *new_sources = (SatoriSourceFile *)realloc(s->sources, new_cap * sizeof(SatoriSourceFile));
        if (!new_sources) {
            set_session_error(s, "Out of memory allocating source files array");
            return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        }
        s->sources = new_sources;
        s->source_cap = new_cap;
    }

    char *path_copy = (char *)malloc(path_len + 1);
    char *src_copy = (char *)malloc(source_len + 1);
    if (!path_copy || !src_copy) {
        free(path_copy);
        free(src_copy);
        set_session_error(s, "Out of memory duplicating source file content");
        return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
    }

    memcpy(path_copy, path, path_len);
    path_copy[path_len] = '\0';
    memcpy(src_copy, source, source_len);
    src_copy[source_len] = '\0';

    s->sources[s->source_count].path = path_copy;
    s->sources[s->source_count].path_len = path_len;
    s->sources[s->source_count].source = src_copy;
    s->sources[s->source_count].source_len = source_len;
    s->source_count++;
    s->total_source_bytes += source_len;

    return SATORI_SEMANTIC_OK;
}

int satori_semantic_add_auxiliary(SatoriSemanticHandle handle, const char *role, uint32_t role_len, const char *path, uint32_t path_len, const char *source, uint32_t source_len) {
    SatoriSession *s = find_session(handle);
    if (!s) {
        set_global_error("Handle not found in add_auxiliary");
        return SATORI_SEMANTIC_ERR_HANDLE_NOT_FOUND;
    }

    if (!role || role_len == 0 || !path || path_len == 0 || !source) {
        set_session_error(s, "Invalid auxiliary arguments");
        return SATORI_SEMANTIC_ERR_INVALID_ARGUMENT;
    }

    if (s->aux_count >= SATORI_MAX_AUXILIARIES) {
        set_session_error(s, "Max auxiliary files exceeded (1000)");
        return SATORI_SEMANTIC_ERR_RESOURCE_LIMIT_EXCEEDED;
    }

    if ((uint64_t)source_len > SATORI_MAX_AGGREGATE_AUXILIARY_BYTES ||
        s->total_aux_bytes > SATORI_MAX_AGGREGATE_AUXILIARY_BYTES - (uint64_t)source_len) {
        set_session_error(s, "Total auxiliary bytes limit exceeded (10MB)");
        return SATORI_SEMANTIC_ERR_RESOURCE_LIMIT_EXCEEDED;
    }

    uint64_t current_input_bytes = s->total_source_bytes + s->total_aux_bytes;
    if ((uint64_t)source_len > SATORI_MAX_TOTAL_INPUT_BYTES ||
        current_input_bytes > SATORI_MAX_TOTAL_INPUT_BYTES - (uint64_t)source_len) {
        set_session_error(s, "Total input bytes limit exceeded (110MB)");
        return SATORI_SEMANTIC_ERR_RESOURCE_LIMIT_EXCEEDED;
    }

    if (s->aux_count >= s->aux_cap) {
        uint32_t new_cap = s->aux_cap == 0 ? 8 : s->aux_cap * 2;
        SatoriAuxiliaryFile *new_aux = (SatoriAuxiliaryFile *)realloc(s->auxiliaries, new_cap * sizeof(SatoriAuxiliaryFile));
        if (!new_aux) {
            set_session_error(s, "Out of memory allocating auxiliary files array");
            return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        }
        s->auxiliaries = new_aux;
        s->aux_cap = new_cap;
    }

    char *role_copy = (char *)malloc(role_len + 1);
    char *path_copy = (char *)malloc(path_len + 1);
    char *src_copy = (char *)malloc(source_len + 1);
    if (!role_copy || !path_copy || !src_copy) {
        free(role_copy);
        free(path_copy);
        free(src_copy);
        set_session_error(s, "Out of memory duplicating auxiliary file content");
        return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
    }

    memcpy(role_copy, role, role_len);
    role_copy[role_len] = '\0';
    memcpy(path_copy, path, path_len);
    path_copy[path_len] = '\0';
    memcpy(src_copy, source, source_len);
    src_copy[source_len] = '\0';

    s->auxiliaries[s->aux_count].role = role_copy;
    s->auxiliaries[s->aux_count].role_len = role_len;
    s->auxiliaries[s->aux_count].path = path_copy;
    s->auxiliaries[s->aux_count].path_len = path_len;
    s->auxiliaries[s->aux_count].source = src_copy;
    s->auxiliaries[s->aux_count].source_len = source_len;
    s->aux_count++;
    s->total_aux_bytes += source_len;

    return SATORI_SEMANTIC_OK;
}

static uint8_t map_strategy(const char *strat) {
    if (!strat) return SATORI_STRATEGY_UNKNOWN;
    if (strstr(strat, "direct")) return SATORI_STRATEGY_DIRECT_CALL;
    if (strstr(strat, "type_dispatch")) return SATORI_STRATEGY_TYPE_DISPATCH;
    if (strstr(strat, "embed")) return SATORI_STRATEGY_EMBED_DISPATCH;
    if (strstr(strat, "interface")) return SATORI_STRATEGY_INTERFACE_DISPATCH;
    return SATORI_STRATEGY_UNKNOWN;
}

static uint8_t map_strategy_for_language(const char *language, const char *strategy) {
    if (!language || !strategy) return SATORI_STRATEGY_UNKNOWN;
    if (strcmp(language, "go") == 0) return map_strategy(strategy);
    if (strcmp(language, "java") == 0) {
        if (strcmp(strategy, "lsp_static_call") == 0 ||
            strcmp(strategy, "lsp_static_import") == 0) {
            return SATORI_STRATEGY_DIRECT_CALL;
        }
        if (strstr(strategy, "interface")) return SATORI_STRATEGY_INTERFACE_DISPATCH;
        if (strstr(strategy, "dispatch") || strstr(strategy, "this") ||
            strstr(strategy, "super") || strstr(strategy, "outer")) {
            return SATORI_STRATEGY_TYPE_DISPATCH;
        }
    }
    if (strcmp(language, "csharp") == 0) {
        if (strcmp(strategy, "cs_static_typed") == 0 ||
            strcmp(strategy, "cs_using_static") == 0 ||
            strcmp(strategy, "cs_namespace_func") == 0) {
            return SATORI_STRATEGY_DIRECT_CALL;
        }
        if (strstr(strategy, "method") || strstr(strategy, "inherited") ||
            strstr(strategy, "self")) {
            return SATORI_STRATEGY_TYPE_DISPATCH;
        }
    }
    if (strcmp(language, "cpp") == 0) {
        if (strcmp(strategy, "lsp_direct") == 0 ||
            strcmp(strategy, "lsp_scoped") == 0 ||
            strcmp(strategy, "lsp_template") == 0) {
            return SATORI_STRATEGY_DIRECT_CALL;
        }
        if (strcmp(strategy, "lsp_implicit_this") == 0 ||
            strcmp(strategy, "lsp_type_dispatch") == 0 ||
            strcmp(strategy, "lsp_base_dispatch") == 0 ||
            strcmp(strategy, "lsp_virtual_dispatch") == 0 ||
            strcmp(strategy, "lsp_smart_ptr_dispatch") == 0) {
            return SATORI_STRATEGY_TYPE_DISPATCH;
        }
    }
    if (strcmp(language, "kotlin") == 0) {
        /* Registry-proven bare calls (package, import, or default package)
         * and members of an `object`/companion singleton. Constructors,
         * extensions, and every receiver-typed call stay out of direct proof. */
        if (strcmp(strategy, "lsp_kt_top_level") == 0 ||
            strcmp(strategy, "lsp_kt_static") == 0) {
            return SATORI_STRATEGY_DIRECT_CALL;
        }
        if (strcmp(strategy, "lsp_kt_method") == 0 || strcmp(strategy, "lsp_kt_this") == 0 ||
            strcmp(strategy, "lsp_kt_super") == 0 || strcmp(strategy, "lsp_kt_extension") == 0 ||
            strcmp(strategy, "lsp_kt_lambda_it") == 0 || strcmp(strategy, "lsp_kt_safe") == 0) {
            return SATORI_STRATEGY_TYPE_DISPATCH;
        }
    }
    if (strcmp(language, "php") == 0) {
        /* `use function`, current-namespace, and exact global functions, and
         * `Class::method()` with an explicitly named class. `self::`,
         * `static::` (late static binding), and `parent::` are dispatch, and
         * the any-namespace short-name fallback is never proof. */
        if (strcmp(strategy, "php_function_namespaced") == 0 ||
            strcmp(strategy, "php_function_global") == 0 ||
            strcmp(strategy, "php_static_resolved") == 0) {
            return SATORI_STRATEGY_DIRECT_CALL;
        }
        if (strcmp(strategy, "php_self_static") == 0 || strcmp(strategy, "php_method_typed") == 0 ||
            strcmp(strategy, "php_method_inherited") == 0) {
            return SATORI_STRATEGY_TYPE_DISPATCH;
        }
    }
    if (strcmp(language, "rust") == 0) {
        if (strcmp(strategy, "lsp_direct") == 0 ||
            /* Unique crate-scoped short-name match: the bare-identifier
             * form of a use-imported free function. The native resolver
             * already proved uniqueness before emitting this strategy. */
            strcmp(strategy, "lsp_short_name_unique") == 0) {
            return SATORI_STRATEGY_DIRECT_CALL;
        }
        if (strstr(strategy, "method") || strstr(strategy, "trait") ||
            strstr(strategy, "deref") || strstr(strategy, "ufcs") ||
            strstr(strategy, "constructor")) {
            return SATORI_STRATEGY_TYPE_DISPATCH;
        }
    }
    return SATORI_STRATEGY_UNKNOWN;
}

typedef struct {
    const char *qualified_name;
    const char *file_path;
    uint32_t file_path_len;
    uint32_t start_byte;
    uint32_t end_byte;
    const char *package_qn;
    const char *import_path;
    const char *authority_root;
    uint8_t target_kind;
    bool owner_is_interface;
} SatoriDefLoc;

typedef struct {
    SatoriDefLoc *items;
    uint32_t count;
    uint32_t cap;
    bool sorted; /* by qualified_name */
} SatoriDefLocArray;

typedef enum {
    SATORI_DEF_LOOKUP_NONE = 0,
    SATORI_DEF_LOOKUP_UNIQUE,
    SATORI_DEF_LOOKUP_AMBIGUOUS,
} SatoriDefLookupState;

static int def_locs_add(SatoriDefLocArray *arr, const char *qn, const char *path,
                        uint32_t path_len, uint32_t start, uint32_t end,
                        const char *package_qn, const char *import_path, uint8_t target_kind) {
    if (!arr || !qn || !path || !package_qn) return SATORI_SEMANTIC_ERR_INVALID_ARGUMENT;
    if (arr->count >= SATORI_MAX_DEFINITIONS) {
        return SATORI_SEMANTIC_ERR_RESOURCE_LIMIT_EXCEEDED;
    }
    if (arr->count >= arr->cap) {
        uint32_t new_cap = arr->cap == 0 ? 32 : arr->cap * 2;
        if (new_cap > SATORI_MAX_DEFINITIONS) new_cap = SATORI_MAX_DEFINITIONS;
        SatoriDefLoc *new_items = (SatoriDefLoc *)realloc(arr->items, new_cap * sizeof(SatoriDefLoc));
        if (!new_items) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        arr->items = new_items;
        arr->cap = new_cap;
    }
    arr->items[arr->count].qualified_name = qn;
    arr->items[arr->count].file_path = path;
    arr->items[arr->count].file_path_len = path_len;
    arr->items[arr->count].start_byte = start;
    arr->items[arr->count].end_byte = end;
    arr->items[arr->count].package_qn = package_qn;
    arr->items[arr->count].import_path = import_path;
    arr->items[arr->count].authority_root = NULL;
    arr->items[arr->count].target_kind = target_kind;
    arr->items[arr->count].owner_is_interface = false;
    arr->count++;
    arr->sorted = false;
    return SATORI_SEMANTIC_OK;
}

static int def_locs_add_with_authority(SatoriDefLocArray *arr, const char *qn, const char *path,
                                       uint32_t path_len, uint32_t start, uint32_t end,
                                       const char *package_qn, const char *import_path,
                                       uint8_t target_kind, const char *authority_root) {
    int status = def_locs_add(arr, qn, path, path_len, start, end,
                              package_qn, import_path, target_kind);
    if (status == SATORI_SEMANTIC_OK && arr->count > 0) {
        arr->items[arr->count - 1].authority_root = authority_root;
    }
    return status;
}

static int nullable_strcmp(const char *a, const char *b) {
    if (a == b) return 0;
    if (!a) return -1;
    if (!b) return 1;
    return strcmp(a, b);
}

static int def_loc_compare(const void *left, const void *right) {
    const SatoriDefLoc *a = (const SatoriDefLoc *)left;
    const SatoriDefLoc *b = (const SatoriDefLoc *)right;
    int order = nullable_strcmp(a->qualified_name, b->qualified_name);
    if (order == 0) order = nullable_strcmp(a->authority_root, b->authority_root);
    if (order == 0) order = nullable_strcmp(a->file_path, b->file_path);
    if (order == 0 && a->start_byte != b->start_byte) order = a->start_byte < b->start_byte ? -1 : 1;
    return order;
}

static void def_locs_sort(SatoriDefLocArray *arr) {
    if (arr->sorted) return;
    if (arr->count > 1) qsort(arr->items, arr->count, sizeof(SatoriDefLoc), def_loc_compare);
    arr->sorted = true;
}

/* Finds the one definition named `qn`. With an authority root, only
 * definitions in that root count, so the same name in another project of the
 * batch neither resolves nor makes a local target ambiguous. Sorted once by
 * name on first lookup (and again after any add), then binary-searched:
 * O(log n) per call instead of a scan over every definition. */
static SatoriDefLookupState def_locs_find_unique(SatoriDefLocArray *arr, const char *qn,
                                                  const char *authority_root,
                                                  const SatoriDefLoc **out) {
    if (out) *out = NULL;
    if (!arr || !qn || arr->count == 0) return SATORI_DEF_LOOKUP_NONE;
    def_locs_sort(arr);
    uint32_t lo = 0, hi = arr->count;
    while (lo < hi) {
        uint32_t mid = lo + (hi - lo) / 2;
        if (nullable_strcmp(arr->items[mid].qualified_name, qn) < 0) lo = mid + 1;
        else hi = mid;
    }
    const SatoriDefLoc *match = NULL;
    for (uint32_t i = lo; i < arr->count && nullable_strcmp(arr->items[i].qualified_name, qn) == 0; i++) {
        if (authority_root && nullable_strcmp(arr->items[i].authority_root, authority_root) != 0) continue;
        if (match) return SATORI_DEF_LOOKUP_AMBIGUOUS;
        match = &arr->items[i];
    }
    if (!match) return SATORI_DEF_LOOKUP_NONE;
    if (out) *out = match;
    return SATORI_DEF_LOOKUP_UNIQUE;
}

typedef struct {
    const char *root;
    const char *module_path;
} SatoriGoModule;

typedef struct {
    SatoriGoModule *items;
    uint32_t count;
} SatoriGoModuleTable;

typedef struct {
    const char *module_root;
    const char *module_path;
    const char *source_dir;
    const char *import_path;
    const char *package_qn;
    const char *declared_package_name;
    bool ambiguous;
} SatoriGoPackage;

typedef struct {
    SatoriGoPackage *items;
    uint32_t count;
} SatoriGoPackageTable;

typedef struct {
    const char *normalized_path;
    const char *source_dir;
    const char *declared_package_name;
    const char *package_qn;
    const char *import_path;
    const SatoriGoModule *module;
    uint32_t package_index;
    bool test_source;
    bool definitions_eligible;
    bool calls_eligible;
} SatoriGoSourceMeta;

typedef enum {
    SATORI_GO_PACKAGE_LOOKUP_NONE = 0,
    SATORI_GO_PACKAGE_LOOKUP_UNIQUE,
    SATORI_GO_PACKAGE_LOOKUP_AMBIGUOUS,
} SatoriGoPackageLookupState;

static const char *go_normalize_relative_path(CBMArena *arena, const char *path) {
    if (!arena || !path) return NULL;
    size_t len = strlen(path);
    char *out = (char *)cbm_arena_alloc(arena, len + 1);
    if (!out) return NULL;

    size_t i = 0;
    while (path[i] == '.' && path[i + 1] == '/') i += 2;
    size_t w = 0;
    bool previous_slash = false;
    for (; i < len; i++) {
        char c = path[i];
        if (c == '/') {
            if (previous_slash) continue;
            previous_slash = true;
        } else {
            previous_slash = false;
        }
        out[w++] = c;
    }
    while (w > 0 && out[w - 1] == '/') w--;
    if (w == 1 && out[0] == '.') w = 0;
    out[w] = '\0';
    return out;
}

static const char *go_dirname(CBMArena *arena, const char *normalized_path) {
    if (!arena || !normalized_path) return NULL;
    const char *slash = strrchr(normalized_path, '/');
    if (!slash) return "";
    return cbm_arena_strndup(arena, normalized_path, (size_t)(slash - normalized_path));
}

static int go_parse_module_path(CBMArena *arena, const char *source, const char **out_path) {
    if (out_path) *out_path = NULL;
    if (!arena || !source || !out_path) return SATORI_SEMANTIC_ERR_INVALID_ARGUMENT;

    const char *found = NULL;
    const char *p = source;
    while (*p) {
        const char *line_end = strchr(p, '\n');
        if (!line_end) line_end = p + strlen(p);
        const char *q = p;
        while (q < line_end && (*q == ' ' || *q == '\t' || *q == '\r')) q++;
        if (line_end - q >= 6 && strncmp(q, "module", 6) == 0 &&
            q + 6 < line_end && (q[6] == ' ' || q[6] == '\t')) {
            if (found) return SATORI_SEMANTIC_ERR_RESOLVE_FAILED;
            q += 6;
            while (q < line_end && (*q == ' ' || *q == '\t')) q++;
            if (q >= line_end) return SATORI_SEMANTIC_ERR_RESOLVE_FAILED;

            char quote = 0;
            if (*q == '"' || *q == '`') quote = *q++;
            const char *start = q;
            if (quote) {
                while (q < line_end && *q != quote) q++;
                if (q >= line_end || q == start) return SATORI_SEMANTIC_ERR_RESOLVE_FAILED;
            } else {
                while (q < line_end && *q != ' ' && *q != '\t' && *q != '\r') q++;
                if (q == start) return SATORI_SEMANTIC_ERR_RESOLVE_FAILED;
            }
            size_t path_len = (size_t)(q - start);
            if (path_len == 1 && start[0] == '(') return SATORI_SEMANTIC_ERR_RESOLVE_FAILED;
            found = cbm_arena_strndup(arena, start, path_len);
            if (!found) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        }
        p = *line_end ? line_end + 1 : line_end;
    }

    if (!found) return SATORI_SEMANTIC_ERR_RESOLVE_FAILED;
    *out_path = found;
    return SATORI_SEMANTIC_OK;
}

static int go_build_module_table(CBMArena *arena, const SatoriAuxiliaryFile *auxiliaries,
                                 uint32_t aux_count, SatoriGoModuleTable *out) {
    memset(out, 0, sizeof(*out));
    if (!auxiliaries || aux_count == 0) return SATORI_SEMANTIC_OK;

    out->items = (SatoriGoModule *)calloc(aux_count, sizeof(SatoriGoModule));
    if (!out->items) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;

    for (uint32_t i = 0; i < aux_count; i++) {
        const SatoriAuxiliaryFile *aux = &auxiliaries[i];
        if (!aux->path || !aux->source) continue;
        const char *normalized = go_normalize_relative_path(arena, aux->path);
        if (!normalized) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        const char *base = strrchr(normalized, '/');
        const char *fname = base ? base + 1 : normalized;
        if (strcmp(fname, "go.mod") != 0) continue;

        const char *module_path = NULL;
        int parse_status = go_parse_module_path(arena, aux->source, &module_path);
        if (parse_status != SATORI_SEMANTIC_OK) return parse_status;
        const char *root = go_dirname(arena, normalized);
        if (!root) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;

        bool duplicate = false;
        for (uint32_t j = 0; j < out->count; j++) {
            if (strcmp(out->items[j].root, root) != 0) continue;
            if (strcmp(out->items[j].module_path, module_path) != 0) {
                return SATORI_SEMANTIC_ERR_RESOLVE_FAILED;
            }
            duplicate = true;
            break;
        }
        if (duplicate) continue;
        out->items[out->count].root = root;
        out->items[out->count].module_path = module_path;
        out->count++;
    }
    return SATORI_SEMANTIC_OK;
}

static bool go_path_is_under_root(const char *path, const char *root) {
    if (!path || !root) return false;
    if (!root[0]) return true;
    size_t root_len = strlen(root);
    return strncmp(path, root, root_len) == 0 && path[root_len] == '/';
}

static const SatoriGoModule *go_find_nearest_module(const SatoriGoModuleTable *modules,
                                                     const char *normalized_source_path) {
    if (!modules || !normalized_source_path) return NULL;
    const SatoriGoModule *best = NULL;
    size_t best_len = 0;
    for (uint32_t i = 0; i < modules->count; i++) {
        const SatoriGoModule *candidate = &modules->items[i];
        if (!go_path_is_under_root(normalized_source_path, candidate->root)) continue;
        size_t root_len = strlen(candidate->root);
        if (!best || root_len > best_len) {
            best = candidate;
            best_len = root_len;
        }
    }
    return best;
}

static const char *find_nearest_manifest_root(CBMArena *arena,
                                               const SatoriAuxiliaryFile *auxiliaries,
                                               uint32_t aux_count,
                                               const char *normalized_source_path) {
    if (!arena || !normalized_source_path) return NULL;
    const char *best = NULL;
    size_t best_len = 0;
    for (uint32_t i = 0; i < aux_count; i++) {
        const SatoriAuxiliaryFile *aux = &auxiliaries[i];
        if (!aux->path || !aux->role || strcmp(aux->role, "manifest") != 0) continue;
        const char *normalized_manifest = go_normalize_relative_path(arena, aux->path);
        if (!normalized_manifest) return NULL;
        const char *root = go_dirname(arena, normalized_manifest);
        if (!root) return NULL;
        if (!go_path_is_under_root(normalized_source_path, root)) continue;
        size_t root_len = strlen(root);
        if (!best || root_len > best_len) {
            best = root;
            best_len = root_len;
        }
    }
    return best;
}

static const char *go_compute_import_path(CBMArena *arena, const SatoriGoModule *module,
                                          const char *source_dir) {
    if (!arena || !module || !source_dir) return NULL;
    const char *relative_dir = source_dir;
    if (module->root[0]) {
        size_t root_len = strlen(module->root);
        if (strcmp(source_dir, module->root) == 0) {
            relative_dir = "";
        } else if (strncmp(source_dir, module->root, root_len) == 0 && source_dir[root_len] == '/') {
            relative_dir = source_dir + root_len + 1;
        } else {
            return NULL;
        }
    }
    if (!relative_dir[0]) return module->module_path;
    return cbm_arena_sprintf(arena, "%s/%s", module->module_path, relative_dir);
}

static const char *go_compute_local_package_qn(CBMArena *arena, const char *source_dir) {
    if (!arena || !source_dir) return NULL;
    if (!source_dir[0]) return "@local/.";
    return cbm_arena_sprintf(arena, "@local/%s", source_dir);
}

static bool go_string_in_table(const char *value, const char *const *table) {
    if (!value) return false;
    for (const char *const *item = table; *item; item++) {
        if (strcmp(value, *item) == 0) return true;
    }
    return false;
}

static bool go_filename_has_build_constraint(const char *path) {
    static const char *const goos[] = {
        "aix", "android", "darwin", "dragonfly", "freebsd", "illumos", "ios",
        "js", "linux", "netbsd", "openbsd", "plan9", "solaris", "wasip1", "windows", NULL
    };
    static const char *const goarch[] = {
        "386", "amd64", "arm", "arm64", "loong64", "mips", "mips64", "mips64le",
        "mipsle", "ppc64", "ppc64le", "riscv64", "s390x", "wasm", NULL
    };
    if (!path) return false;
    const char *base = strrchr(path, '/');
    base = base ? base + 1 : path;
    size_t len = strlen(base);
    if (len <= 3 || strcmp(base + len - 3, ".go") != 0) return false;

    size_t stem_len = len - 3;
    if (stem_len > 5 && strncmp(base + stem_len - 5, "_test", 5) == 0) {
        stem_len -= 5;
    }
    const char *last_us = NULL;
    for (size_t i = 0; i < stem_len; i++) {
        if (base[i] == '_') last_us = base + i;
    }
    if (!last_us || last_us + 1 >= base + stem_len) return false;
    size_t token_len = (size_t)((base + stem_len) - (last_us + 1));
    char token[32];
    if (token_len == 0 || token_len >= sizeof(token)) return false;
    memcpy(token, last_us + 1, token_len);
    token[token_len] = '\0';
    return go_string_in_table(token, goos) || go_string_in_table(token, goarch);
}

static bool go_has_explicit_build_constraint(const char *source) {
    if (!source) return false;
    const char *p = source;
    while (*p) {
        const char *line_end = strchr(p, '\n');
        if (!line_end) line_end = p + strlen(p);
        const char *q = p;
        while (q < line_end && (*q == ' ' || *q == '\t' || *q == '\r')) q++;
        size_t remaining = (size_t)(line_end - q);
        if (remaining >= 10 && strncmp(q, "//go:build", 10) == 0 &&
            (remaining == 10 || q[10] == ' ' || q[10] == '\t')) {
            return true;
        }
        if (remaining >= 9 && strncmp(q, "// +build", 9) == 0 &&
            (remaining == 9 || q[9] == ' ' || q[9] == '\t')) {
            return true;
        }
        if (remaining >= 7 && strncmp(q, "package", 7) == 0 &&
            (remaining == 7 || q[7] == ' ' || q[7] == '\t')) {
            return false;
        }
        p = *line_end ? line_end + 1 : line_end;
    }
    return false;
}

static bool go_import_spec_is_c(TSNode spec, const char *source) {
    if (ts_node_is_null(spec) || !source || strcmp(ts_node_type(spec), "import_spec") != 0) return false;
    TSNode path_node = ts_node_child_by_field_name(spec, "path", 4);
    if (ts_node_is_null(path_node)) return false;
    uint32_t start = ts_node_start_byte(path_node);
    uint32_t end = ts_node_end_byte(path_node);
    if (end <= start + 1) return false;
    char first = source[start];
    char last = source[end - 1];
    return (first == '"' || first == '`') && last == first && end - start == 3 && source[start + 1] == 'C';
}

static bool go_ast_imports_c(TSNode root, const char *source) {
    if (ts_node_is_null(root) || !source) return false;
    uint32_t count = ts_node_named_child_count(root);
    for (uint32_t i = 0; i < count; i++) {
        TSNode child = ts_node_named_child(root, i);
        if (ts_node_is_null(child) || strcmp(ts_node_type(child), "import_declaration") != 0) continue;
        uint32_t ic = ts_node_named_child_count(child);
        for (uint32_t j = 0; j < ic; j++) {
            TSNode spec = ts_node_named_child(child, j);
            if (ts_node_is_null(spec)) continue;
            if (go_import_spec_is_c(spec, source)) return true;
            if (strcmp(ts_node_type(spec), "import_spec_list") == 0) {
                uint32_t sc = ts_node_named_child_count(spec);
                for (uint32_t k = 0; k < sc; k++) {
                    if (go_import_spec_is_c(ts_node_named_child(spec, k), source)) return true;
                }
            }
        }
    }
    return false;
}

static bool go_nullable_string_equal(const char *a, const char *b) {
    if (!a || !b) return a == b;
    return strcmp(a, b) == 0;
}

static int go_build_package_table(const SatoriGoSourceMeta *meta, uint32_t source_count,
                                  SatoriGoPackageTable *packages, SatoriGoSourceMeta *mutable_meta) {
    memset(packages, 0, sizeof(*packages));
    if (source_count == 0) return SATORI_SEMANTIC_OK;
    packages->items = (SatoriGoPackage *)calloc(source_count, sizeof(SatoriGoPackage));
    if (!packages->items) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;

    for (uint32_t i = 0; i < source_count; i++) {
        mutable_meta[i].package_index = UINT32_MAX;
        if (!meta[i].definitions_eligible) continue;
        uint32_t found = UINT32_MAX;
        for (uint32_t j = 0; j < packages->count; j++) {
            SatoriGoPackage *pkg = &packages->items[j];
            if (strcmp(pkg->source_dir, meta[i].source_dir) != 0 ||
                !go_nullable_string_equal(pkg->module_root, meta[i].module ? meta[i].module->root : NULL) ||
                !go_nullable_string_equal(pkg->module_path, meta[i].module ? meta[i].module->module_path : NULL) ||
                !go_nullable_string_equal(pkg->import_path, meta[i].import_path) ||
                strcmp(pkg->declared_package_name, meta[i].declared_package_name) != 0) {
                continue;
            }
            found = j;
            break;
        }
        if (found == UINT32_MAX) {
            found = packages->count++;
            SatoriGoPackage *pkg = &packages->items[found];
            pkg->module_root = meta[i].module ? meta[i].module->root : NULL;
            pkg->module_path = meta[i].module ? meta[i].module->module_path : NULL;
            pkg->source_dir = meta[i].source_dir;
            pkg->import_path = meta[i].import_path;
            pkg->package_qn = meta[i].package_qn;
            pkg->declared_package_name = meta[i].declared_package_name;
        }
        mutable_meta[i].package_index = found;
    }

    for (uint32_t i = 0; i < packages->count; i++) {
        for (uint32_t j = i + 1; j < packages->count; j++) {
            SatoriGoPackage *a = &packages->items[i];
            SatoriGoPackage *b = &packages->items[j];
            bool same_source_identity = strcmp(a->source_dir, b->source_dir) == 0 &&
                go_nullable_string_equal(a->module_root, b->module_root) &&
                go_nullable_string_equal(a->import_path, b->import_path);
            bool same_import_path = a->import_path && b->import_path && strcmp(a->import_path, b->import_path) == 0;
            if (same_source_identity || same_import_path) {
                a->ambiguous = true;
                b->ambiguous = true;
            }
        }
    }

    for (uint32_t i = 0; i < source_count; i++) {
        uint32_t package_index = mutable_meta[i].package_index;
        if (package_index != UINT32_MAX && packages->items[package_index].ambiguous) {
            mutable_meta[i].definitions_eligible = false;
            mutable_meta[i].calls_eligible = false;
        }
    }
    return SATORI_SEMANTIC_OK;
}

static SatoriGoPackageLookupState go_find_package_by_import_path(const SatoriGoPackageTable *packages,
                                                                  const char *import_path,
                                                                  const SatoriGoPackage **out) {
    if (out) *out = NULL;
    if (!packages || !import_path) return SATORI_GO_PACKAGE_LOOKUP_NONE;
    const SatoriGoPackage *match = NULL;
    for (uint32_t i = 0; i < packages->count; i++) {
        const SatoriGoPackage *pkg = &packages->items[i];
        if (!pkg->import_path || strcmp(pkg->import_path, import_path) != 0) continue;
        if (pkg->ambiguous || match) return SATORI_GO_PACKAGE_LOOKUP_AMBIGUOUS;
        match = pkg;
    }
    if (!match) return SATORI_GO_PACKAGE_LOOKUP_NONE;
    if (out) *out = match;
    return SATORI_GO_PACKAGE_LOOKUP_UNIQUE;
}

static SatoriGoPackageLookupState go_find_same_source_package(const SatoriGoPackageTable *packages,
                                                               const SatoriGoSourceMeta *meta,
                                                               const SatoriGoPackage **out) {
    if (out) *out = NULL;
    if (!packages || !meta) return SATORI_GO_PACKAGE_LOOKUP_NONE;
    const SatoriGoPackage *match = NULL;
    for (uint32_t i = 0; i < packages->count; i++) {
        const SatoriGoPackage *pkg = &packages->items[i];
        if (strcmp(pkg->source_dir, meta->source_dir) != 0 ||
            !go_nullable_string_equal(pkg->module_root, meta->module ? meta->module->root : NULL) ||
            !go_nullable_string_equal(pkg->module_path, meta->module ? meta->module->module_path : NULL) ||
            !go_nullable_string_equal(pkg->import_path, meta->import_path) ||
            strcmp(pkg->declared_package_name, meta->declared_package_name) != 0) {
            continue;
        }
        if (pkg->ambiguous || match) return SATORI_GO_PACKAGE_LOOKUP_AMBIGUOUS;
        match = pkg;
    }
    if (!match) return SATORI_GO_PACKAGE_LOOKUP_NONE;
    if (out) *out = match;
    return SATORI_GO_PACKAGE_LOOKUP_UNIQUE;
}

static const char *go_compute_test_package_qn(CBMArena *arena, const SatoriGoSourceMeta *meta) {
    if (!arena || !meta || !meta->normalized_path || !meta->declared_package_name) return NULL;
    return cbm_arena_sprintf(arena, "@test/%s#%s", meta->normalized_path, meta->declared_package_name);
}

static int extract_package_name(CBMArena *arena, TSNode root, const char *source, const char **out_name) {
    if (!arena || !source || !out_name) return SATORI_SEMANTIC_ERR_INVALID_ARGUMENT;
    *out_name = "main";
    if (ts_node_is_null(root)) return SATORI_SEMANTIC_OK;
    uint32_t count = ts_node_named_child_count(root);
    for (uint32_t i = 0; i < count; i++) {
        TSNode child = ts_node_named_child(root, i);
        if (ts_node_is_null(child) || strcmp(ts_node_type(child), "package_clause") != 0) continue;
        uint32_t pc_count = ts_node_named_child_count(child);
        for (uint32_t j = 0; j < pc_count; j++) {
            TSNode id_node = ts_node_named_child(child, j);
            if (ts_node_is_null(id_node)) continue;
            uint32_t start = ts_node_start_byte(id_node);
            uint32_t end = ts_node_end_byte(id_node);
            if (end <= start) continue;
            const char *name = cbm_arena_strndup(arena, source + start, end - start);
            if (!name) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
            if (name[0]) {
                *out_name = name;
                return SATORI_SEMANTIC_OK;
            }
        }
    }
    return SATORI_SEMANTIC_OK;
}

static int extract_ast_import_spec(GoLSPContext *ctx, TSNode spec, const char *source,
                                   const SatoriGoPackageTable *packages) {
    if (ts_node_is_null(spec) || strcmp(ts_node_type(spec), "import_spec") != 0) return SATORI_SEMANTIC_OK;
    TSNode path_node = ts_node_child_by_field_name(spec, "path", 4);
    TSNode name_node = ts_node_child_by_field_name(spec, "name", 4);
    if (ts_node_is_null(path_node)) return SATORI_SEMANTIC_OK;

    uint32_t start = ts_node_start_byte(path_node);
    uint32_t end = ts_node_end_byte(path_node);
    if (end <= start + 1) return SATORI_SEMANTIC_OK;
    char quote = source[start];
    if ((quote != '"' && quote != '`') || source[end - 1] != quote) return SATORI_SEMANTIC_OK;
    const char *import_path = cbm_arena_strndup(ctx->arena, source + start + 1, end - start - 2);
    if (!import_path) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;

    const SatoriGoPackage *target_package = NULL;
    SatoriGoPackageLookupState lookup = go_find_package_by_import_path(packages, import_path, &target_package);
    if (lookup == SATORI_GO_PACKAGE_LOOKUP_AMBIGUOUS) return SATORI_SEMANTIC_OK;

    const char *local_name = NULL;
    if (!ts_node_is_null(name_node)) {
        uint32_t name_start = ts_node_start_byte(name_node);
        uint32_t name_end = ts_node_end_byte(name_node);
        if (name_end > name_start) {
            local_name = cbm_arena_strndup(ctx->arena, source + name_start, name_end - name_start);
            if (!local_name) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        }
    }
    if (!local_name || !local_name[0]) {
        if (lookup == SATORI_GO_PACKAGE_LOOKUP_UNIQUE) {
            local_name = target_package->declared_package_name;
        } else {
            const char *last_slash = strrchr(import_path, '/');
            local_name = last_slash ? last_slash + 1 : import_path;
        }
    }

    const char *package_qn = lookup == SATORI_GO_PACKAGE_LOOKUP_UNIQUE
        ? target_package->package_qn
        : import_path;
    if (!go_lsp_add_import(ctx, local_name, package_qn)) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
    return SATORI_SEMANTIC_OK;
}

static int extract_ast_imports(GoLSPContext *ctx, TSNode root, const char *source,
                               const SatoriGoPackageTable *packages) {
    if (ts_node_is_null(root) || !source) return SATORI_SEMANTIC_OK;
    uint32_t count = ts_node_named_child_count(root);
    for (uint32_t i = 0; i < count; i++) {
        TSNode child = ts_node_named_child(root, i);
        if (ts_node_is_null(child) || strcmp(ts_node_type(child), "import_declaration") != 0) continue;
        uint32_t ic = ts_node_named_child_count(child);
        for (uint32_t j = 0; j < ic; j++) {
            TSNode spec = ts_node_named_child(child, j);
            if (ts_node_is_null(spec)) continue;
            const char *stype = ts_node_type(spec);
            if (strcmp(stype, "import_spec_list") == 0) {
                uint32_t sc = ts_node_named_child_count(spec);
                for (uint32_t k = 0; k < sc; k++) {
                    int status = extract_ast_import_spec(ctx, ts_node_named_child(spec, k), source, packages);
                    if (status != SATORI_SEMANTIC_OK) return status;
                }
            } else if (strcmp(stype, "import_spec") == 0) {
                int status = extract_ast_import_spec(ctx, spec, source, packages);
                if (status != SATORI_SEMANTIC_OK) return status;
            }
        }
    }
    return SATORI_SEMANTIC_OK;
}

static CBMRegisteredType *go_find_mutable_type(CBMTypeRegistry *reg, const char *qn) {
    if (!reg || !qn) return NULL;
    if (reg->type_qn_buckets && reg->type_qn_bucket_count > 0) {
        return cbm_registry_type_for_update(reg, qn);
    }
    for (int i = reg->type_count - 1; i >= 0; i--) {
        if (reg->types[i].qualified_name && strcmp(reg->types[i].qualified_name, qn) == 0) {
            return &reg->types[i];
        }
    }
    return NULL;
}

static int go_populate_file_types_and_values(CBMArena *arena, CBMTypeRegistry *reg,
                                             const SatoriGoPackageTable *packages,
                                             const char *package_qn, const char *source,
                                             uint32_t source_len, TSNode root) {
    if (ts_node_is_null(root) || !source || !package_qn) return SATORI_SEMANTIC_OK;
    GoLSPContext tmp_ctx;
    go_lsp_init(&tmp_ctx, arena, source, (int)source_len, reg, package_qn, NULL);
    int status = extract_ast_imports(&tmp_ctx, root, source, packages);
    if (status != SATORI_SEMANTIC_OK) return status;

    uint32_t kn = 0;
    TSNode *kids = cbm_lsp_collect_children(arena, root, &kn);
    if (kn > 0 && !kids) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;

    for (uint32_t i = 0; i < kn; i++) {
        TSNode top = kids[i];
        if (ts_node_is_null(top) || !ts_node_is_named(top)) continue;
        const char *tk = ts_node_type(top);

        if (strcmp(tk, "type_declaration") == 0) {
            uint32_t td_nc = ts_node_child_count(top);
            for (uint32_t j = 0; j < td_nc; j++) {
                TSNode spec = ts_node_child(top, j);
                if (ts_node_is_null(spec) || !ts_node_is_named(spec)) continue;
                const char *sk = ts_node_type(spec);
                if (strcmp(sk, "type_alias") == 0) {
                    TSNode aname = ts_node_child_by_field_name(spec, "name", 4);
                    TSNode atype = ts_node_child_by_field_name(spec, "type", 4);
                    if (ts_node_is_null(aname) || ts_node_is_null(atype)) continue;
                    char *alias_name = cbm_node_text(arena, aname, source);
                    if (!alias_name) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
                    const char *alias_qn = cbm_arena_sprintf(arena, "%s.%s", package_qn, alias_name);
                    if (!alias_qn) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
                    CBMRegisteredType *rt = go_find_mutable_type(reg, alias_qn);
                    if (rt && !rt->alias_of) {
                        const CBMType *parsed = go_parse_type_node(&tmp_ctx, atype);
                        if (parsed && parsed->kind == CBM_TYPE_NAMED && parsed->data.named.qualified_name) {
                            rt->alias_of = parsed->data.named.qualified_name;
                        }
                    }
                    continue;
                }
                if (strcmp(sk, "type_spec") != 0) continue;
                TSNode tname = ts_node_child_by_field_name(spec, "name", 4);
                TSNode tnode = ts_node_child_by_field_name(spec, "type", 4);
                if (ts_node_is_null(tname) || ts_node_is_null(tnode)) continue;
                if (strcmp(ts_node_type(tnode), "struct_type") != 0) continue;
                char *type_name = cbm_node_text(arena, tname, source);
                if (!type_name) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
                const char *type_qn = cbm_arena_sprintf(arena, "%s.%s", package_qn, type_name);
                if (!type_qn) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
                CBMRegisteredType *rt = go_find_mutable_type(reg, type_qn);
                if (!rt) continue;

                TSNode field_list = ts_node_child_by_field_name(tnode, "body", 4);
                if (ts_node_is_null(field_list) && ts_node_named_child_count(tnode) > 0) {
                    field_list = ts_node_named_child(tnode, 0);
                }
                if (ts_node_is_null(field_list)) continue;
                uint32_t fl_nc = ts_node_named_child_count(field_list);
                if (fl_nc == 0) continue;
                size_t max_embeds = 0;
                size_t max_fields = 0;
                for (uint32_t f = 0; f < fl_nc; f++) {
                    TSNode fdecl = ts_node_named_child(field_list, f);
                    if (ts_node_is_null(fdecl) || strcmp(ts_node_type(fdecl), "field_declaration") != 0) continue;
                    TSNode ftype_node = ts_node_child_by_field_name(fdecl, "type", 4);
                    if (ts_node_is_null(ftype_node)) continue;
                    TSNode fname_node = ts_node_child_by_field_name(fdecl, "name", 4);
                    if (ts_node_is_null(fname_node)) {
                        max_embeds++;
                        max_fields++;
                    } else {
                        uint32_t dnc = ts_node_child_count(fdecl);
                        for (uint32_t fc = 0; fc < dnc; fc++) {
                            const char *fn = ts_node_field_name_for_child(fdecl, fc);
                            if (fn && strcmp(fn, "name") == 0) {
                                max_fields++;
                            }
                        }
                    }
                }
                if (max_embeds == 0 && max_fields == 0) continue;
                const char **embeds = max_embeds > 0
                    ? (const char **)cbm_arena_alloc(arena, (max_embeds + 1) * sizeof(const char *))
                    : NULL;
                const char **fnames = max_fields > 0
                    ? (const char **)cbm_arena_alloc(arena, (max_fields + 1) * sizeof(const char *))
                    : NULL;
                const CBMType **ftypes = max_fields > 0
                    ? (const CBMType **)cbm_arena_alloc(arena, (max_fields + 1) * sizeof(const CBMType *))
                    : NULL;
                if ((max_embeds > 0 && !embeds) || (max_fields > 0 && (!fnames || !ftypes))) {
                    return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
                }
                size_t ecount = 0, fcount = 0;

                for (uint32_t f = 0; f < fl_nc; f++) {
                    TSNode fdecl = ts_node_named_child(field_list, f);
                    if (ts_node_is_null(fdecl) || strcmp(ts_node_type(fdecl), "field_declaration") != 0) continue;
                    TSNode ftype_node = ts_node_child_by_field_name(fdecl, "type", 4);
                    if (ts_node_is_null(ftype_node)) continue;
                    const CBMType *ft = go_parse_type_node(&tmp_ctx, ftype_node);
                    TSNode fname_node = ts_node_child_by_field_name(fdecl, "name", 4);
                    if (ts_node_is_null(fname_node)) {
                        const CBMType *base = ft;
                        while (base && base->kind == CBM_TYPE_POINTER) base = base->data.pointer.elem;
                        if (base && base->kind == CBM_TYPE_NAMED && base->data.named.qualified_name) {
                            const char *eq = base->data.named.qualified_name;
                            if (ecount < max_embeds) {
                                embeds[ecount++] = eq;
                            }
                            if (fcount < max_fields) {
                                const char *dot = strrchr(eq, '.');
                                fnames[fcount] = dot ? dot + 1 : eq;
                                ftypes[fcount] = ft;
                                fcount++;
                            }
                        }
                    } else {
                        uint32_t dnc = ts_node_child_count(fdecl);
                        for (uint32_t fc = 0; fc < dnc; fc++) {
                            const char *fn = ts_node_field_name_for_child(fdecl, fc);
                            if (fn && strcmp(fn, "name") == 0) {
                                char *field_id = cbm_node_text(arena, ts_node_child(fdecl, fc), source);
                                if (!field_id) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
                                if (field_id[0] && fcount < max_fields) {
                                    fnames[fcount] = field_id;
                                    ftypes[fcount] = ft;
                                    fcount++;
                                }
                            }
                        }
                    }
                }
                if (ecount > 0) {
                    embeds[ecount] = NULL;
                    rt->embedded_types = embeds;
                }
                if (fcount > 0) {
                    fnames[fcount] = NULL;
                    ftypes[fcount] = NULL;
                    rt->field_names = fnames;
                    rt->field_types = ftypes;
                }
            }
            continue;
        }

        if (strcmp(tk, "var_declaration") == 0 || strcmp(tk, "const_declaration") == 0) {
            uint32_t vc = ts_node_named_child_count(top);
            for (uint32_t j = 0; j < vc; j++) {
                TSNode spec = ts_node_named_child(top, j);
                if (ts_node_is_null(spec)) continue;
                const char *sk = ts_node_type(spec);
                if (strcmp(sk, "var_spec") != 0 && strcmp(sk, "const_spec") != 0) continue;
                TSNode vname = ts_node_child_by_field_name(spec, "name", 4);
                if (ts_node_is_null(vname)) continue;
                char *var_name = cbm_node_text(arena, vname, source);
                if (!var_name) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
                if (!var_name[0]) continue;
                TSNode vtype_node = ts_node_child_by_field_name(spec, "type", 4);
                TSNode vval_node = ts_node_child_by_field_name(spec, "value", 5);
                const CBMType *val_type = cbm_type_unknown();
                if (!ts_node_is_null(vtype_node)) {
                    val_type = go_parse_type_node(&tmp_ctx, vtype_node);
                } else if (!ts_node_is_null(vval_node)) {
                    TSNode expr = vval_node;
                    if (strcmp(ts_node_type(expr), "expression_list") == 0 &&
                        ts_node_named_child_count(expr) == 1) {
                        expr = ts_node_named_child(expr, 0);
                    }
                    val_type = go_eval_expr_type(&tmp_ctx, expr);
                }
                const CBMType **rets = (const CBMType **)cbm_arena_alloc(arena, 2 * sizeof(const CBMType *));
                if (!rets) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
                rets[0] = val_type ? val_type : cbm_type_unknown();
                rets[1] = NULL;
                CBMRegisteredFunc rf;
                memset(&rf, 0, sizeof(rf));
                rf.qualified_name = cbm_arena_sprintf(arena, "%s.%s", package_qn, var_name);
                if (!rf.qualified_name) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
                rf.short_name = var_name;
                rf.flags = CBM_FUNC_FLAG_VALUE;
                rf.signature = cbm_type_func(arena, NULL, NULL, rets);
                cbm_registry_add_func(reg, rf);
            }
        }
    }
    return SATORI_SEMANTIC_OK;
}

static int extract_ast_definitions(CBMArena *arena, CBMTypeRegistry *reg, SatoriDefLocArray *def_locs,
                                   TSNode root, const char *source, const char *pkg_name,
                                   const char *import_path, const char *file_path, uint32_t file_path_len) {
    if (ts_node_is_null(root) || !source || !pkg_name) return SATORI_SEMANTIC_OK;
    uint32_t kn = 0;
    TSNode *kids = cbm_lsp_collect_children(arena, root, &kn);
    if (kn > 0 && !kids) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
    for (uint32_t i = 0; i < kn; i++) {
        TSNode child = kids[i];
        if (ts_node_is_null(child) || !ts_node_is_named(child)) continue;
        const char *kind = ts_node_type(child);

        if (strcmp(kind, "function_declaration") == 0) {
            TSNode name_node = ts_node_child_by_field_name(child, "name", 4);
            if (ts_node_is_null(name_node)) continue;
            char *fn_name = cbm_node_text(arena, name_node, source);
            if (!fn_name) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
            if (!fn_name[0]) continue;

            CBMRegisteredFunc rf;
            memset(&rf, 0, sizeof(rf));
            rf.qualified_name = cbm_arena_sprintf(arena, "%s.%s", pkg_name, fn_name);
            if (!rf.qualified_name) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
            rf.short_name = fn_name;
            cbm_registry_add_func(reg, rf);
            int add_status = def_locs_add(def_locs, rf.qualified_name, file_path, file_path_len,
                                          ts_node_start_byte(child), ts_node_end_byte(child),
                                          pkg_name, import_path, SATORI_TARGET_FUNCTION);
            if (add_status != SATORI_SEMANTIC_OK) return add_status;
        } else if (strcmp(kind, "method_declaration") == 0) {
            TSNode name_node = ts_node_child_by_field_name(child, "name", 4);
            TSNode recv_node = ts_node_child_by_field_name(child, "receiver", 8);
            if (ts_node_is_null(name_node) || ts_node_is_null(recv_node)) continue;

            char *method_name = cbm_node_text(arena, name_node, source);
            if (!method_name) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
            if (!method_name[0]) continue;

            char *recv_name = NULL;
            uint32_t rnc = ts_node_child_count(recv_node);
            for (uint32_t r = 0; r < rnc && !recv_name; r++) {
                TSNode rp = ts_node_child(recv_node, r);
                if (ts_node_is_null(rp) || !ts_node_is_named(rp)) continue;
                if (strcmp(ts_node_type(rp), "parameter_declaration") != 0) continue;
                TSNode rtype = ts_node_child_by_field_name(rp, "type", 4);
                if (ts_node_is_null(rtype)) continue;
                const char *rtk = ts_node_type(rtype);
                if (strcmp(rtk, "pointer_type") == 0 && ts_node_named_child_count(rtype) > 0) {
                    rtype = ts_node_named_child(rtype, 0);
                }
                char *tn = cbm_node_text(arena, rtype, source);
                if (!tn) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
                if (tn[0]) recv_name = tn;
            }
            if (recv_name) {
                CBMRegisteredFunc rf;
                memset(&rf, 0, sizeof(rf));
                rf.receiver_type = cbm_arena_sprintf(arena, "%s.%s", pkg_name, recv_name);
                rf.qualified_name = cbm_arena_sprintf(arena, "%s.%s.%s", pkg_name, recv_name, method_name);
                if (!rf.receiver_type || !rf.qualified_name) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
                rf.short_name = method_name;
                cbm_registry_add_func(reg, rf);
                int add_status = def_locs_add(def_locs, rf.qualified_name, file_path, file_path_len,
                                              ts_node_start_byte(child), ts_node_end_byte(child),
                                              pkg_name, import_path, SATORI_TARGET_METHOD);
                if (add_status != SATORI_SEMANTIC_OK) return add_status;
            }
        } else if (strcmp(kind, "type_declaration") == 0) {
            uint32_t td_nc = ts_node_child_count(child);
            for (uint32_t t = 0; t < td_nc; t++) {
                TSNode spec = ts_node_child(child, t);
                if (ts_node_is_null(spec) || !ts_node_is_named(spec)) continue;
                const char *spec_kind = ts_node_type(spec);
                if (strcmp(spec_kind, "type_spec") != 0 && strcmp(spec_kind, "type_alias") != 0) continue;
                TSNode tname = ts_node_child_by_field_name(spec, "name", 4);
                if (ts_node_is_null(tname)) continue;
                char *type_name = cbm_node_text(arena, tname, source);
                if (!type_name) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
                if (!type_name[0]) continue;

                CBMRegisteredType rt;
                memset(&rt, 0, sizeof(rt));
                rt.qualified_name = cbm_arena_sprintf(arena, "%s.%s", pkg_name, type_name);
                if (!rt.qualified_name) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
                rt.short_name = type_name;
                if (strcmp(spec_kind, "type_alias") == 0) {
                    TSNode ttype = ts_node_child_by_field_name(spec, "type", 4);
                    if (!ts_node_is_null(ttype) && strcmp(ts_node_type(ttype), "type_identifier") == 0) {
                        char *target_name = cbm_node_text(arena, ttype, source);
                        if (!target_name) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
                        if (target_name[0]) {
                            rt.alias_of = cbm_arena_sprintf(arena, "%s.%s", pkg_name, target_name);
                            if (!rt.alias_of) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
                        }
                    }
                }
                cbm_registry_add_type(reg, rt);
                int add_status = def_locs_add(def_locs, rt.qualified_name, file_path, file_path_len,
                                              ts_node_start_byte(child), ts_node_end_byte(child),
                                              pkg_name, import_path, SATORI_TARGET_NONE);
                if (add_status != SATORI_SEMANTIC_OK) return add_status;
            }
        }
    }
    return SATORI_SEMANTIC_OK;
}

typedef struct {
    CBMLSPDef *items;
    uint32_t count;
    uint32_t cap;
} SatoriLspDefArray;

typedef struct {
    uint32_t start;
    uint32_t end;
} SatoriExcludedRange;

typedef struct {
    SatoriExcludedRange *excluded;
    uint32_t excluded_count;
    uint32_t excluded_cap;
} SatoriExcludedRanges;

/* Metadata uses the existing definition bound for every growable collection. */
static int satori_reserve_item(void **items, uint32_t count, uint32_t *cap, size_t item_size) {
    if (count >= SATORI_MAX_DEFINITIONS) return SATORI_SEMANTIC_ERR_RESOURCE_LIMIT_EXCEEDED;
    if (count < *cap) return SATORI_SEMANTIC_OK;
    uint32_t new_cap = *cap ? *cap * 2 : 16;
    if (new_cap > SATORI_MAX_DEFINITIONS) new_cap = SATORI_MAX_DEFINITIONS;
    void *next = realloc(*items, (size_t)new_cap * item_size);
    if (!next) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
    *items = next;
    *cap = new_cap;
    return SATORI_SEMANTIC_OK;
}

static bool satori_range_excluded(const SatoriExcludedRanges *meta, uint32_t start, uint32_t end) {
    for (uint32_t i = 0; i < meta->excluded_count; i++) {
        if (start < meta->excluded[i].end && end > meta->excluded[i].start) return true;
    }
    return false;
}

static bool satori_node_within_exclusion(const SatoriExcludedRanges *meta, TSNode node) {
    uint32_t start = ts_node_start_byte(node), end = ts_node_end_byte(node);
    for (uint32_t i = 0; i < meta->excluded_count; i++) {
        if (start >= meta->excluded[i].start && end <= meta->excluded[i].end) return true;
    }
    return false;
}

static bool cpp_is_conditional_directive_kind(const char *kind);

/* Only C++ supplies a guard and excludes conditional preprocessing regions. */
static int satori_collect_excluded_ranges(SatoriExcludedRanges *meta, TSNode node, const TSNode *cpp_guard) {
    bool missing = ts_node_is_missing(node);
    if (ts_node_is_error(node) || missing ||
        (cpp_guard && cpp_is_conditional_directive_kind(ts_node_type(node)) &&
         !ts_node_eq(node, *cpp_guard))) {
        TSNode excluded = missing ? ts_node_parent(node) : node;
        if (!ts_node_is_null(excluded)) {
            int status = satori_reserve_item((void **)&meta->excluded, meta->excluded_count,
                                           &meta->excluded_cap, sizeof(*meta->excluded));
            if (status != SATORI_SEMANTIC_OK) return status;
            meta->excluded[meta->excluded_count++] = (SatoriExcludedRange){
                ts_node_start_byte(excluded), ts_node_end_byte(excluded)
            };
        }
    }
    /* Missing punctuation can be unnamed, so visit every child. */
    uint32_t count = ts_node_child_count(node);
    for (uint32_t i = 0; i < count; i++) {
        int status = satori_collect_excluded_ranges(meta, ts_node_child(node, i), cpp_guard);
        if (status != SATORI_SEMANTIC_OK) return status;
    }
    return SATORI_SEMANTIC_OK;
}

typedef struct {
    const char *normalized_path;
    const char *source_dir;
    const char *package_name;
    const char *module_qn;
    const char *authority_root;
    SatoriExcludedRanges exclusions;
    bool calls_eligible;
} SatoriJavaSourceMeta;

static int lsp_defs_push(SatoriLspDefArray *defs, CBMLSPDef def) {
    if (!defs) return SATORI_SEMANTIC_ERR_INVALID_ARGUMENT;
    if (defs->count >= SATORI_MAX_DEFINITIONS) {
        return SATORI_SEMANTIC_ERR_RESOURCE_LIMIT_EXCEEDED;
    }
    if (defs->count >= defs->cap) {
        uint32_t new_cap = defs->cap == 0 ? 64 : defs->cap * 2;
        if (new_cap > SATORI_MAX_DEFINITIONS) new_cap = SATORI_MAX_DEFINITIONS;
        CBMLSPDef *items = (CBMLSPDef *)realloc(defs->items, (size_t)new_cap * sizeof(CBMLSPDef));
        if (!items) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        defs->items = items;
        defs->cap = new_cap;
    }
    defs->items[defs->count++] = def;
    return SATORI_SEMANTIC_OK;
}

static int java_extract_package_name(CBMArena *arena, TSNode root, const char *source,
                                     const char **out_package) {
    if (out_package) *out_package = NULL;
    if (!arena || ts_node_is_null(root) || !source || !out_package) {
        return SATORI_SEMANTIC_ERR_INVALID_ARGUMENT;
    }
    uint32_t count = ts_node_named_child_count(root);
    for (uint32_t i = 0; i < count; i++) {
        TSNode child = ts_node_named_child(root, i);
        if (ts_node_is_null(child) || strcmp(ts_node_type(child), "package_declaration") != 0) continue;
        char *text = cbm_node_text(arena, child, source);
        if (!text) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        const char *p = text;
        if (strncmp(p, "package", 7) == 0) p += 7;
        while (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n') p++;
        const char *end = p;
        while (*end && *end != ';' && *end != ' ' && *end != '\t' && *end != '\r' && *end != '\n') end++;
        if (end > p) {
            *out_package = cbm_arena_strndup(arena, p, (size_t)(end - p));
            if (!*out_package) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        }
        return SATORI_SEMANTIC_OK;
    }
    *out_package = "";
    return SATORI_SEMANTIC_OK;
}

static bool java_is_type_declaration(const char *kind) {
    return kind && (
        strcmp(kind, "class_declaration") == 0 ||
        strcmp(kind, "interface_declaration") == 0 ||
        strcmp(kind, "enum_declaration") == 0 ||
        strcmp(kind, "record_declaration") == 0 ||
        strcmp(kind, "annotation_type_declaration") == 0
    );
}

static const char *java_type_label(const char *kind) {
    if (!kind) return "Type";
    if (strcmp(kind, "interface_declaration") == 0 || strcmp(kind, "annotation_type_declaration") == 0) {
        return "Interface";
    }
    if (strcmp(kind, "enum_declaration") == 0) return "Enum";
    return "Class";
}

static const char **unknown_signature_params(CBMArena *arena, int count) {
    if (!arena || count <= 0) return NULL;
    const char **params = (const char **)cbm_arena_alloc(arena, (size_t)count * sizeof(const char *));
    if (!params) return NULL;
    for (int i = 0; i < count; i++) params[i] = "?";
    return params;
}

static int java_extract_type_definitions(CBMArena *arena, SatoriLspDefArray *defs,
                                         SatoriDefLocArray *def_locs, TSNode type_node,
                                         const char *source, const char *owner_qn,
                                         const char *module_qn, const char *package_name,
                                         const char *authority_root,
                                         const char *file_path, uint32_t file_path_len,
                                         const SatoriExcludedRanges *exclusions) {
    if (!arena || !defs || !def_locs || ts_node_is_null(type_node) || !source || !module_qn || !file_path) {
        return SATORI_SEMANTIC_ERR_INVALID_ARGUMENT;
    }
    if (satori_node_within_exclusion(exclusions, type_node)) return SATORI_SEMANTIC_OK;
    const char *kind = ts_node_type(type_node);
    if (!java_is_type_declaration(kind)) return SATORI_SEMANTIC_OK;

    TSNode name_node = ts_node_child_by_field_name(type_node, "name", 4);
    if (ts_node_is_null(name_node)) return SATORI_SEMANTIC_OK;
    char *type_name = cbm_node_text(arena, name_node, source);
    if (!type_name) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
    if (!type_name[0]) return SATORI_SEMANTIC_OK;

    const char *type_qn = owner_qn && owner_qn[0]
        ? cbm_arena_sprintf(arena, "%s.%s", owner_qn, type_name)
        : (module_qn[0] ? cbm_arena_sprintf(arena, "%s.%s", module_qn, type_name)
                        : cbm_arena_strdup(arena, type_name));
    if (!type_qn) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;

    CBMLSPDef type_def;
    memset(&type_def, 0, sizeof(type_def));
    type_def.qualified_name = type_qn;
    type_def.short_name = type_name;
    type_def.label = java_type_label(kind);
    type_def.def_module_qn = module_qn;
    type_def.is_interface = strcmp(type_def.label, "Interface") == 0;
    type_def.lang = CBM_LANG_JAVA;
    type_def.namespace_name = package_name;
    TSNode body = ts_node_child_by_field_name(type_node, "body", 4);
    /* A clean type header still owns clean members in a partial body. */
    bool header_excluded = satori_range_excluded(exclusions, ts_node_start_byte(type_node),
        ts_node_is_null(body) ? ts_node_end_byte(type_node) : ts_node_start_byte(body));
    int status = SATORI_SEMANTIC_OK;
    if (!header_excluded) {
        status = lsp_defs_push(defs, type_def);
        if (status != SATORI_SEMANTIC_OK) return status;
        status = def_locs_add_with_authority(def_locs, type_qn, file_path, file_path_len,
                                             ts_node_start_byte(type_node), ts_node_end_byte(type_node),
                                             module_qn, package_name && package_name[0] ? package_name : NULL,
                                             SATORI_TARGET_NONE, authority_root);
        if (status != SATORI_SEMANTIC_OK) return status;
    }

    if (ts_node_is_null(body)) return SATORI_SEMANTIC_OK;
    uint32_t body_count = ts_node_named_child_count(body);
    for (uint32_t i = 0; i < body_count; i++) {
        TSNode member = ts_node_named_child(body, i);
        if (ts_node_is_null(member)) continue;
        const char *member_kind = ts_node_type(member);
        if (java_is_type_declaration(member_kind)) {
            status = java_extract_type_definitions(arena, defs, def_locs, member, source, type_qn,
                                                   module_qn, package_name, authority_root,
                                                   file_path, file_path_len, exclusions);
            if (status != SATORI_SEMANTIC_OK) return status;
            continue;
        }
        bool is_method = strcmp(member_kind, "method_declaration") == 0;
        bool is_constructor = strcmp(member_kind, "constructor_declaration") == 0;
        if (!is_method && !is_constructor) continue;
        if (satori_range_excluded(exclusions, ts_node_start_byte(member), ts_node_end_byte(member))) continue;

        TSNode member_name_node = ts_node_child_by_field_name(member, "name", 4);
        if (ts_node_is_null(member_name_node)) continue;
        char *member_name = cbm_node_text(arena, member_name_node, source);
        if (!member_name) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        if (!member_name[0]) continue;
        const char *member_qn = cbm_arena_sprintf(arena, "%s.%s", type_qn, member_name);
        if (!member_qn) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;

        TSNode params = ts_node_child_by_field_name(member, "parameters", 10);
        int param_count = ts_node_is_null(params) ? 0 : (int)ts_node_named_child_count(params);
        const char **signature_params = unknown_signature_params(arena, param_count);
        if (param_count > 0 && !signature_params) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;

        CBMLSPDef method_def;
        memset(&method_def, 0, sizeof(method_def));
        method_def.qualified_name = member_qn;
        method_def.short_name = member_name;
        method_def.label = is_constructor ? "Constructor" : "Method";
        method_def.receiver_type = type_qn;
        method_def.def_module_qn = module_qn;
        method_def.signature_param_types = signature_params;
        method_def.signature_param_count = param_count;
        method_def.lang = CBM_LANG_JAVA;
        method_def.namespace_name = package_name;
        status = lsp_defs_push(defs, method_def);
        if (status != SATORI_SEMANTIC_OK) return status;
        status = def_locs_add_with_authority(def_locs, member_qn, file_path, file_path_len,
                                             ts_node_start_byte(member), ts_node_end_byte(member),
                                             module_qn, package_name && package_name[0] ? package_name : NULL,
                                             SATORI_TARGET_METHOD, authority_root);
        if (status != SATORI_SEMANTIC_OK) return status;
        if (def_locs->count > 0) {
            def_locs->items[def_locs->count - 1].owner_is_interface = type_def.is_interface;
        }
    }
    return SATORI_SEMANTIC_OK;
}

/* At most one source-coverage diagnostic per file, owned by the session. */
static int append_source_diagnostic(SatoriSession *s, const SatoriSourceFile *source,
                                    uint8_t code, const char *message) {
    if (!s || !source || !message) return SATORI_SEMANTIC_ERR_INVALID_ARGUMENT;
    if (s->diagnostic_count >= SATORI_MAX_SOURCES) {
        set_session_error(s, "Resource limit exceeded: max diagnostics exceeded");
        return SATORI_SEMANTIC_ERR_RESOURCE_LIMIT_EXCEEDED;
    }
    if (s->diagnostic_count >= s->diagnostic_cap) {
        uint32_t new_cap = s->diagnostic_cap == 0 ? 16 : s->diagnostic_cap * 2;
        if (new_cap > SATORI_MAX_SOURCES) new_cap = SATORI_MAX_SOURCES;
        SatoriSemanticDiagnosticV1 *items = (SatoriSemanticDiagnosticV1 *)realloc(
            s->diagnostics, (size_t)new_cap * sizeof(SatoriSemanticDiagnosticV1));
        if (!items) {
            set_session_error(s, "Out of memory allocating diagnostics");
            return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        }
        s->diagnostics = items;
        s->diagnostic_cap = new_cap;
    }
    SatoriSemanticDiagnosticV1 *dst = &s->diagnostics[s->diagnostic_count];
    memset(dst, 0, sizeof(*dst));
    uint32_t message_len = (uint32_t)strlen(message);
    if (!str_table_intern_checked(&s->str_table, message, message_len,
                                  &dst->message_offset, &dst->message_length) ||
        !str_table_intern_checked(&s->str_table, source->path, source->path_len,
                                  &dst->file_offset, &dst->file_length)) {
        set_session_error(s, "String table resource limit exceeded");
        return SATORI_SEMANTIC_ERR_RESOURCE_LIMIT_EXCEEDED;
    }
    dst->span_start_byte = 0;
    dst->span_end_byte = source->source_len;
    dst->severity = 2;
    dst->code = code;
    s->diagnostic_count++;
    return SATORI_SEMANTIC_OK;
}

static int append_unmodeled_source_diagnostic(SatoriSession *s, const SatoriSourceFile *source,
                                              const char *message) {
    return append_source_diagnostic(s, source, SATORI_SEMANTIC_DIAG_UNMODELED_SOURCE, message);
}

typedef struct {
    SatoriExcludedRanges exclusions;
    uint32_t *includes;
    uint32_t include_count;
    uint32_t include_cap;
    const char **declarations;
    uint32_t declaration_count;
    uint32_t declaration_cap;
    const char *normalized_path;
} SatoriCppSourceMeta;

typedef struct {
    const SatoriCppSourceMeta *files;
    const uint32_t *closure;
    uint32_t closure_count;
} SatoriCppVisibility;

static bool cpp_target_visible(const SatoriSession *s, const SatoriCppVisibility *visibility,
                                const SatoriDefLoc *target, const char *qualified_name) {
    for (uint32_t i = 0; i < visibility->closure_count; i++) {
        uint32_t file = visibility->closure[i];
        if (strcmp(s->sources[file].path, target->file_path) == 0) return true;
        const SatoriCppSourceMeta *meta = &visibility->files[file];
        for (uint32_t j = 0; j < meta->declaration_count; j++) {
            if (strcmp(meta->declarations[j], qualified_name) == 0) return true;
        }
    }
    return false;
}

static int append_semantic_results_with_visibility(SatoriSession *s, const SatoriSourceFile *source,
                                   const char *source_scope_qn,
                                   const char *source_authority_root,
                                   const CBMResolvedCallArray *resolved_calls,
                                   SatoriDefLocArray *def_locs,
                                   const SatoriExcludedRanges *exclusions,
                                   const SatoriCppVisibility *cpp_visibility) {
    if (!s || !source || !resolved_calls || !def_locs) return SATORI_SEMANTIC_ERR_INVALID_ARGUMENT;
    if (resolved_calls->count < 0 ||
        (uint64_t)resolved_calls->count > SATORI_MAX_CALL_SITES) {
        set_session_error(s, "Resource limit exceeded: max call sites exceeded");
        return SATORI_SEMANTIC_ERR_RESOURCE_LIMIT_EXCEEDED;
    }

    uint32_t src_path_len = 0;
    uint32_t src_path_off = 0;
    if (!str_table_intern_checked(&s->str_table, source->path, source->path_len,
                                  &src_path_off, &src_path_len)) {
        set_session_error(s, "String table resource limit exceeded");
        return SATORI_SEMANTIC_ERR_RESOURCE_LIMIT_EXCEEDED;
    }

    for (int r = 0; r < resolved_calls->count; r++) {
        const CBMResolvedCall *rc = &resolved_calls->items[r];
        if (exclusions && satori_range_excluded(exclusions,
                                                 rc->site_start_byte, rc->site_end_byte)) continue;
        if (rc->confidence <= 0.0f || !rc->callee_qn ||
            (rc->strategy && strcmp(rc->strategy, "lsp_unresolved") == 0)) {
            continue;
        }
        if (s->result_count >= SATORI_MAX_RESULTS) {
            set_session_error(s, "Resource limit exceeded: max results exceeded");
            return SATORI_SEMANTIC_ERR_RESOURCE_LIMIT_EXCEEDED;
        }
        if (s->result_count >= s->result_cap) {
            uint32_t new_cap = s->result_cap == 0 ? 64 : s->result_cap * 2;
            if (new_cap > SATORI_MAX_RESULTS) new_cap = SATORI_MAX_RESULTS;
            SatoriSemanticResultV1 *items = (SatoriSemanticResultV1 *)realloc(
                s->results, (size_t)new_cap * sizeof(SatoriSemanticResultV1));
            if (!items) {
                set_session_error(s, "Out of memory allocating results");
                return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
            }
            s->results = items;
            s->result_cap = new_cap;
        }

        SatoriSemanticResultV1 *dst = &s->results[s->result_count++];
        memset(dst, 0, sizeof(*dst));
        dst->source_file_offset = src_path_off;
        dst->source_file_length = src_path_len;
        dst->call_start_byte = rc->site_start_byte;
        dst->call_end_byte = rc->site_end_byte;
        dst->strategy = map_strategy_for_language(s->language, rc->strategy);
        dst->confidence = rc->confidence;

        const SatoriDefLoc *target = NULL;
        SatoriDefLookupState lookup = def_locs_find_unique(def_locs, rc->callee_qn, source_authority_root, &target);
        if (lookup == SATORI_DEF_LOOKUP_UNIQUE && target) {
            /* A cross-file registry hit needs a file or declaration witness
             * in the caller's resolved include closure. */
            if (strcmp(s->language, "cpp") == 0 && strcmp(target->file_path, source->path) != 0 &&
                (!cpp_visibility || !cpp_target_visible(s, cpp_visibility, target, rc->callee_qn))) {
                dst->decision = (uint8_t)SATORI_DECISION_UNRESOLVED;
                continue;
            }
            const char *target_name = strrchr(rc->callee_qn, '.');
            target_name = target_name ? target_name + 1 : rc->callee_qn;
            uint32_t target_name_len = (uint32_t)strlen(target_name);
            if (!str_table_intern_checked(&s->str_table, target_name, target_name_len,
                                          &dst->target_name_offset, &dst->target_name_length) ||
                !str_table_intern_checked(&s->str_table, target->file_path, target->file_path_len,
                                          &dst->target_file_offset, &dst->target_file_length)) {
                set_session_error(s, "String table resource limit exceeded");
                return SATORI_SEMANTIC_ERR_RESOURCE_LIMIT_EXCEEDED;
            }
            if (target->import_path && target->import_path[0] && source_scope_qn &&
                strcmp(target->package_qn, source_scope_qn) != 0) {
                uint32_t import_len = (uint32_t)strlen(target->import_path);
                if (!str_table_intern_checked(&s->str_table, target->import_path, import_len,
                                              &dst->import_path_offset, &dst->import_path_length)) {
                    set_session_error(s, "String table resource limit exceeded");
                    return SATORI_SEMANTIC_ERR_RESOURCE_LIMIT_EXCEEDED;
                }
            }
            dst->target_start_byte = target->start_byte;
            dst->target_end_byte = target->end_byte;
            dst->target_kind = target->target_kind;
            if (strcmp(s->language, "java") == 0 &&
                dst->strategy == (uint8_t)SATORI_STRATEGY_TYPE_DISPATCH &&
                target->owner_is_interface) {
                dst->strategy = (uint8_t)SATORI_STRATEGY_INTERFACE_DISPATCH;
            }
            if (dst->strategy == (uint8_t)SATORI_STRATEGY_TYPE_DISPATCH ||
                dst->strategy == (uint8_t)SATORI_STRATEGY_EMBED_DISPATCH ||
                dst->strategy == (uint8_t)SATORI_STRATEGY_INTERFACE_DISPATCH) {
                /* CBMResolvedCall carries the target method's declaring owner in
                 * callee_qn, not the call-site receiver's declared type. Store it
                 * with SATORI_BINDING_NONE so the host uses it only as
                 * targetProvenance.ownerName and omits unproven receiverBinding. */
                const char *receiver_start = rc->callee_qn;
                if (target->package_qn && target->package_qn[0]) {
                    size_t pkg_len = strlen(target->package_qn);
                    if (strncmp(rc->callee_qn, target->package_qn, pkg_len) == 0 &&
                        rc->callee_qn[pkg_len] == '.') {
                        receiver_start = rc->callee_qn + pkg_len + 1;
                    }
                }
                const char *last_dot = strrchr(receiver_start, '.');
                if (last_dot && last_dot > receiver_start) {
                    uint32_t rlen = (uint32_t)(last_dot - receiver_start);
                    char recv_buf[256];
                    if (rlen < sizeof(recv_buf)) {
                        memcpy(recv_buf, receiver_start, rlen);
                        recv_buf[rlen] = '\0';
                        if (!str_table_intern_checked(&s->str_table, recv_buf, rlen,
                                                      &dst->receiver_type_offset,
                                                      &dst->receiver_type_length)) {
                            set_session_error(s, "String table resource limit exceeded");
                            return SATORI_SEMANTIC_ERR_RESOURCE_LIMIT_EXCEEDED;
                        }
                        dst->receiver_binding_kind = (uint8_t)SATORI_BINDING_NONE;
                    }
                }
            }
            dst->decision = (uint8_t)SATORI_DECISION_RESOLVED;
        } else if (lookup == SATORI_DEF_LOOKUP_AMBIGUOUS) {
            dst->decision = (uint8_t)SATORI_DECISION_AMBIGUOUS;
        } else {
            dst->decision = (uint8_t)SATORI_DECISION_UNRESOLVED;
        }
    }
    return SATORI_SEMANTIC_OK;
}

static int append_semantic_results(SatoriSession *s, const SatoriSourceFile *source,
                                   const char *source_scope_qn, const char *source_authority_root,
                                   const CBMResolvedCallArray *resolved_calls,
                                   SatoriDefLocArray *def_locs) {
    return append_semantic_results_with_visibility(s, source, source_scope_qn,
        source_authority_root, resolved_calls, def_locs, NULL, NULL);
}

/* The caller owns result serialization and limits. Workers only walk distinct
 * trees against finalized registries. Bound the lifetime of scratch arenas. */
#ifdef SATORI_NATIVE
#define WALK_BATCH 32
#else
#define WALK_BATCH 1
#endif
typedef struct {
    CBMArena arena;
    CBMResolvedCallArray calls;
    int status;
    const char *error_detail;
} FileWalk;

typedef struct WalkBatch {
    FileWalk files[WALK_BATCH];
    uint32_t begin, end;
    SatoriSession *session;
    TSTree **trees;
    TSParser *parser;
    const TSLanguage *language;
    void *meta;
    CBMTypeRegistry *registry;
    SatoriDefLocArray *locations;
    SatoriLspDefArray *defs;
    CBMPHPCrossRegistry *php;
    SatoriGoPackageTable *packages;
    void (*walk)(struct WalkBatch *, uint32_t, FileWalk *, TSParser *);
#ifdef SATORI_NATIVE
    atomic_uint next;
#endif
} WalkBatch;

static void release_walks(WalkBatch *batch) {
    for (uint32_t i = batch->begin; i < batch->end; i++)
        cbm_arena_destroy(&batch->files[i - batch->begin].arena);
}

#ifdef SATORI_NATIVE
static void *run_walks(void *arg) {
    WalkBatch *batch = arg;
    TSParser *parser = ts_parser_new();
    if (parser && ts_parser_set_language(parser, batch->language)) {
        for (;;) {
            uint32_t i = atomic_fetch_add(&batch->next, 1);
            if (i >= batch->end) break;
            batch->walk(batch, i, &batch->files[i - batch->begin], parser);
        }
    }
    if (parser) ts_parser_delete(parser);
    return NULL;
}
#endif

static FileWalk *walk_file(WalkBatch *batch, uint32_t index) {
    if (index >= batch->end) {
        release_walks(batch);
        batch->begin = index;
        batch->end = index + WALK_BATCH;
        if (batch->end > batch->session->source_count) batch->end = batch->session->source_count;
        memset(batch->files, 0, sizeof(batch->files));
        for (uint32_t i = index; i < batch->end; i++)
            cbm_arena_init(&batch->files[i - index].arena);
#ifdef SATORI_NATIVE
        atomic_store(&batch->next, index);
        pthread_t workers[3];
        int started = 0;
        while (started < 3 && batch->end - index >= 4 &&
               !pthread_create(&workers[started], NULL, run_walks, batch)) started++;
        for (;;) {
            uint32_t i = atomic_fetch_add(&batch->next, 1);
            if (i >= batch->end) break;
            batch->walk(batch, i, &batch->files[i - index], batch->parser);
        }
        for (int i = 0; i < started; i++) pthread_join(workers[i], NULL);
#else
        batch->walk(batch, index, batch->files, batch->parser);
#endif
    }
    FileWalk *file = &batch->files[index - batch->begin];
    if (file->status) {
        // Report only when consuming results, after any worker threads joined.
        const char *message = file->error_detail;
        if (!message) {
            switch (file->status) {
                case SATORI_SEMANTIC_ERR_PARSE_FAILED:
                    message = "Tree-sitter parser failed to parse source file";
                    break;
                case SATORI_SEMANTIC_ERR_OUT_OF_MEMORY:
                    message = "Out of memory resolving source file";
                    break;
                default:
                    message = "Semantic resolution failed for source file";
            }
        }
        set_session_error(batch->session, message);
    }
    return file;
}

static void walk_java(WalkBatch *batch, uint32_t i, FileWalk *file, TSParser *parser) {
    SatoriSession *s = batch->session;
    TSTree **trees = batch->trees;
    SatoriJavaSourceMeta *meta = batch->meta;
    if (!meta[i].calls_eligible) return;
    CBMTypeRegistry *registry = batch->registry;
    if (!satori_retained_or_parsed_tree(parser, &trees[i], &s->sources[i])) {
        file->status = SATORI_SEMANTIC_ERR_PARSE_FAILED;
        return;
    }
    TSNode root = ts_tree_root_node(trees[i]);
    /* Collect single-type imports verified uniquely in this authority root
     * so 0fe8b0cf's CBM_JAVA_IMPORT_IDENTITY contract resolves cross-package
     * project types while keeping unverified, wildcard, and conflicting
     * explicit single-type imports closed (JLS 7.5.1). */
    typedef struct {
        const char *local_name;
        const char *imp_path;
        bool conflicted;
    } SatoriJavaRawImport;
    SatoriJavaRawImport *raw_imports = NULL;
    int raw_import_count = 0;
    int raw_import_cap = 0;
    uint32_t child_count = ts_node_named_child_count(root);
    for (uint32_t c = 0; c < child_count; c++) {
        TSNode imp = ts_node_named_child(root, c);
        if (strcmp(ts_node_type(imp), "import_declaration") != 0) continue;
        bool is_static = false;
        bool is_wildcard = false;
        const char *imp_path = NULL;
        uint32_t icn = ts_node_child_count(imp);
        for (uint32_t j = 0; j < icn; j++) {
            TSNode ic = ts_node_child(imp, j);
            if (!ts_node_is_named(ic)) {
                char *tok = cbm_node_text(&file->arena, ic, s->sources[i].source);
                if (tok && strcmp(tok, "static") == 0) is_static = true;
                if (tok && strcmp(tok, "*") == 0) is_wildcard = true;
            } else {
                const char *ik = ts_node_type(ic);
                if (strcmp(ik, "asterisk") == 0) is_wildcard = true;
                else if (strcmp(ik, "scoped_identifier") == 0 || strcmp(ik, "identifier") == 0) {
                    imp_path = cbm_node_text(&file->arena, ic, s->sources[i].source);
                }
            }
        }
        if (is_static || is_wildcard || !imp_path || !imp_path[0]) continue;
        const char *dot = strrchr(imp_path, '.');
        const char *local_name = dot ? dot + 1 : imp_path;
        bool found = false;
        for (int r = 0; r < raw_import_count; r++) {
            if (strcmp(raw_imports[r].local_name, local_name) == 0) {
                if (strcmp(raw_imports[r].imp_path, imp_path) != 0) {
                    raw_imports[r].conflicted = true;
                }
                found = true;
                break;
            }
        }
        if (found) continue;
        if (raw_import_count >= raw_import_cap) {
            int new_cap = raw_import_cap == 0 ? 16 : raw_import_cap * 2;
            SatoriJavaRawImport *nr = (SatoriJavaRawImport *)cbm_arena_alloc(
                &file->arena, (size_t)new_cap * sizeof(SatoriJavaRawImport));
            if (!nr) break;
            if (raw_import_count > 0) {
                memcpy(nr, raw_imports, (size_t)raw_import_count * sizeof(SatoriJavaRawImport));
            }
            raw_imports = nr;
            raw_import_cap = new_cap;
        }
        raw_imports[raw_import_count].local_name = local_name;
        raw_imports[raw_import_count].imp_path = imp_path;
        raw_imports[raw_import_count].conflicted = false;
        raw_import_count++;
    }
    const char **import_names = NULL;
    const char **import_qns = NULL;
    int import_count = 0;
    if (raw_import_count > 0) {
        import_names = (const char **)cbm_arena_alloc(
            &file->arena, (size_t)raw_import_count * sizeof(const char *));
        import_qns = (const char **)cbm_arena_alloc(
            &file->arena, (size_t)raw_import_count * sizeof(const char *));
        for (int r = 0; import_names && import_qns && r < raw_import_count; r++) {
            if (raw_imports[r].conflicted) continue;
            const char *imp_path = raw_imports[r].imp_path;
            const SatoriDefLoc *imp_target = NULL;
            if (def_locs_find_unique(batch->locations, imp_path, meta[i].authority_root, &imp_target) !=
                    SATORI_DEF_LOOKUP_UNIQUE ||
                !imp_target || imp_target->target_kind != SATORI_TARGET_NONE ||
                !cbm_registry_lookup_type(registry, imp_path)) {
                continue;
            }
            import_names[import_count] = raw_imports[r].local_name;
            import_qns[import_count] = imp_path;
            import_count++;
        }
    }

    CBMFileResult empty_result;
    memset(&empty_result, 0, sizeof(empty_result));
    cbm_run_java_lsp_cross_with_registry(&file->arena, &empty_result,
                                         s->sources[i].source, (int)s->sources[i].source_len,
                                         meta[i].module_qn, registry,
                                         import_names, import_qns, import_count,
                                         trees[i], NULL, &file->calls);
    ts_tree_delete(trees[i]);
    trees[i] = NULL;
}

static int resolve_java_project(SatoriSession *s) {
    int status = SATORI_SEMANTIC_OK;
    TSParser *parser = NULL;
    WalkBatch batch = {0};
    TSTree **trees = NULL;
    SatoriJavaSourceMeta *meta = NULL;
    uint64_t retained_bytes = 0;
    SatoriLspDefArray defs;
    SatoriDefLocArray def_locs;
    memset(&defs, 0, sizeof(defs));
    memset(&def_locs, 0, sizeof(def_locs));

    parser = ts_parser_new();
    if (!parser) {
        set_session_error(s, "Failed to create Java Tree-sitter parser");
        status = SATORI_SEMANTIC_ERR_PARSE_FAILED;
        goto cleanup;
    }
    if (!ts_parser_set_language(parser, tree_sitter_java())) {
        set_session_error(s, "Failed to configure Java Tree-sitter parser");
        status = SATORI_SEMANTIC_ERR_PARSE_FAILED;
        goto cleanup;
    }

    trees = (TSTree **)calloc(s->source_count, sizeof(TSTree *));
    meta = (SatoriJavaSourceMeta *)calloc(s->source_count, sizeof(SatoriJavaSourceMeta));
    if (!trees || !meta) {
        set_session_error(s, "Out of memory allocating Java semantic project state");
        status = SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        goto cleanup;
    }

    for (uint32_t i = 0; i < s->source_count; i++) {
        const SatoriSourceFile *sf = &s->sources[i];
        trees[i] = satori_parse_source(parser, sf);
        if (!trees[i]) {
            set_session_error(s, "Java Tree-sitter parser failed to parse source file");
            status = SATORI_SEMANTIC_ERR_PARSE_FAILED;
            goto cleanup;
        }
        TSNode root = ts_tree_root_node(trees[i]);
        meta[i].normalized_path = go_normalize_relative_path(&s->arena, sf->path);
        meta[i].source_dir = meta[i].normalized_path
            ? go_dirname(&s->arena, meta[i].normalized_path)
            : NULL;
        if (!meta[i].normalized_path || !meta[i].source_dir) {
            set_session_error(s, "Out of memory deriving Java source identity");
            status = SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
            goto cleanup;
        }
        status = java_extract_package_name(&s->arena, root, sf->source, &meta[i].package_name);
        if (status != SATORI_SEMANTIC_OK) {
            set_session_error(s, "Failed to extract Java package identity");
            goto cleanup;
        }
        meta[i].module_qn = meta[i].package_name && meta[i].package_name[0]
            ? meta[i].package_name
            : (meta[i].source_dir[0]
                ? cbm_arena_sprintf(&s->arena, "@local/%s", meta[i].source_dir)
                : "@local/.");
        meta[i].authority_root = find_nearest_manifest_root(&s->arena, s->auxiliaries,
                                                            s->aux_count, meta[i].normalized_path);
        if (!meta[i].authority_root) meta[i].authority_root = meta[i].source_dir;
        if (!meta[i].module_qn) {
            set_session_error(s, "Out of memory deriving Java module identity");
            status = SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
            goto cleanup;
        }
        status = satori_collect_excluded_ranges(&meta[i].exclusions, root, NULL);
        if (status != SATORI_SEMANTIC_OK) goto cleanup;
        if (meta[i].exclusions.excluded_count > 0) {
            status = append_source_diagnostic(s, sf, SATORI_SEMANTIC_DIAG_PARTIAL_SOURCE,
                                              "excluded parse-error regions");
            if (status != SATORI_SEMANTIC_OK) goto cleanup;
        }
        meta[i].calls_eligible = !satori_node_within_exclusion(&meta[i].exclusions, root);
        if (!meta[i].calls_eligible) {
            ts_tree_delete(trees[i]);
            trees[i] = NULL;
            continue;
        }

        uint32_t count = ts_node_named_child_count(root);
        for (uint32_t j = 0; j < count; j++) {
            TSNode child = ts_node_named_child(root, j);
            if (!java_is_type_declaration(ts_node_type(child))) continue;
            status = java_extract_type_definitions(&s->arena, &defs, &def_locs, child, sf->source,
                                                   NULL, meta[i].module_qn, meta[i].package_name,
                                                   meta[i].authority_root, sf->path, sf->path_len,
                                                   &meta[i].exclusions);
            if (status != SATORI_SEMANTIC_OK) {
                set_session_error(s, status == SATORI_SEMANTIC_ERR_RESOURCE_LIMIT_EXCEEDED
                    ? "Resource limit exceeded while extracting Java definitions"
                    : "Out of memory extracting Java definitions");
                goto cleanup;
            }
        }
        satori_retain_or_free_tree(&trees[i], sf->source_len, &retained_bytes);
    }

    {
        /* Deduplicate identical type QNs across distinct authority roots so
         * sibling projects do not trigger false ambiguity while keeping
         * same-root duplicate types ambiguous for cbm_java_mark_ambiguous_types. */
        CBMLSPDef *reg_defs = defs.items;
        int reg_def_count = (int)defs.count;
        CBMLSPDef *filtered_defs = NULL;
        bool multi_root = false;
        const char *first_root = NULL;
        for (uint32_t i = 0; i < s->source_count; i++) {
            if (!meta[i].calls_eligible) continue;
            if (!first_root) first_root = meta[i].authority_root;
            else if (nullable_strcmp(first_root, meta[i].authority_root) != 0) {
                multi_root = true;
                break;
            }
        }
        if (multi_root && defs.count > 0) {
            filtered_defs = (CBMLSPDef *)malloc(defs.count * sizeof(CBMLSPDef));
            if (!filtered_defs) {
                set_session_error(s, "Out of memory filtering Java definitions");
                status = SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
                goto cleanup;
            }
            CBMHashTable *seen_type_qn = cbm_ht_create((uint32_t)(defs.count / 2 + 16));
            int kept = 0;
            for (uint32_t d = 0; d < defs.count; d++) {
                const CBMLSPDef *item = &defs.items[d];
                bool is_type = item->label &&
                    (strcmp(item->label, "Class") == 0 || strcmp(item->label, "Interface") == 0 ||
                     strcmp(item->label, "Enum") == 0 || strcmp(item->label, "Type") == 0);
                if (is_type && item->qualified_name && seen_type_qn) {
                    const SatoriDefLoc *probe = NULL;
                    /* Only deduplicate if the type is unique within its own root;
                     * if any root has duplicates, preserve both entries. */
                    if (cbm_ht_has(seen_type_qn, item->qualified_name)) {
                        const char *item_root = d < def_locs.count ? def_locs.items[d].authority_root : NULL;
                        SatoriDefLookupState st = def_locs_find_unique(&def_locs, item->qualified_name,
                                                                       item_root, &probe);
                        if (st == SATORI_DEF_LOOKUP_UNIQUE) {
                            continue;
                        }
                    } else {
                        cbm_ht_set(seen_type_qn, item->qualified_name, (void *)1);
                    }
                }
                filtered_defs[kept++] = *item;
            }
            cbm_ht_free(seen_type_qn);
            reg_defs = filtered_defs;
            reg_def_count = kept;
        }

        CBMTypeRegistry *registry = cbm_java_build_cross_registry(&s->arena, reg_defs, reg_def_count);
        free(filtered_defs);
        if (!registry) {
            set_session_error(s, "Out of memory building Java semantic registry");
            status = SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
            goto cleanup;
        }

        /* Explicit imports look up this shared array during the parallel walk.
         * Finish sorting here so that no worker can mutate it on first use. */
        def_locs_sort(&def_locs);

        uint64_t total_call_sites = 0;
        batch.session = s;
        batch.trees = trees;
        batch.parser = parser;
        batch.language = ts_parser_language(parser);
        batch.locations = &def_locs;
        batch.meta = meta;
        batch.walk = walk_java;
        batch.registry = registry;
        for (uint32_t i = 0; i < s->source_count; i++) {
            FileWalk *file = walk_file(&batch, i);
            if ((status = file->status) != SATORI_SEMANTIC_OK) goto cleanup;
            if (!meta[i].calls_eligible) continue;
            CBMResolvedCallArray resolved = file->calls;
            if (resolved.count < 0 ||
                (uint64_t)resolved.count > SATORI_MAX_CALL_SITES - total_call_sites) {
                set_session_error(s, "Resource limit exceeded: max Java call sites exceeded");
                status = SATORI_SEMANTIC_ERR_RESOURCE_LIMIT_EXCEEDED;
                goto cleanup;
            }
            total_call_sites += (uint64_t)resolved.count;
            status = append_semantic_results_with_visibility(s, &s->sources[i], meta[i].module_qn,
                                             meta[i].authority_root, &resolved, &def_locs,
                                             &meta[i].exclusions, NULL);
            if (status != SATORI_SEMANTIC_OK) goto cleanup;
        }
    }

cleanup:
    release_walks(&batch);
    if (trees) {
        for (uint32_t i = 0; i < s->source_count; i++) {
            if (trees[i]) ts_tree_delete(trees[i]);
        }
    }
    free(trees);
    if (meta) {
        for (uint32_t i = 0; i < s->source_count; i++) free(meta[i].exclusions.excluded);
    }
    free(meta);
    free(defs.items);
    free(def_locs.items);
    if (parser) ts_parser_delete(parser);
    return status;
}

/* ── Kotlin and PHP ──────────────────────────────────────────────────
 *
 * Both follow the Java shape: parse every file, register the project's
 * definitions under package/namespace-qualified names, run CBM's resolver on
 * each file, and keep only callees that name exactly one registered
 * definition. Unlike Java, each file gets a fresh registry in a scratch arena:
 * the Kotlin walker adds the current file's own types to the registry it is
 * given, so a shared registry would make results depend on file order. */

typedef struct {
    const char *normalized_path;
    const char *source_dir;
    const char *scope_qn; /* Kotlin package or dotted PHP namespace; "" when absent */
    const char *authority_root;
    bool eligible;
} SatoriScopedSourceMeta;

static int scoped_meta_init(SatoriSession *s, const SatoriSourceFile *sf, SatoriScopedSourceMeta *meta) {
    meta->normalized_path = go_normalize_relative_path(&s->arena, sf->path);
    meta->source_dir = meta->normalized_path ? go_dirname(&s->arena, meta->normalized_path) : NULL;
    if (!meta->normalized_path || !meta->source_dir) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
    meta->authority_root = find_nearest_manifest_root(&s->arena, s->auxiliaries, s->aux_count,
                                                      meta->normalized_path);
    if (!meta->authority_root) meta->authority_root = meta->source_dir;
    return SATORI_SEMANTIC_OK;
}

/* Copies node text keeping only identifier characters and dots, so
 * `com . example` and `App\Util` both normalize (backslash becomes a dot). */
static const char *scoped_name_text(CBMArena *arena, TSNode node, const char *source) {
    char *text = cbm_node_text(arena, node, source);
    if (!text) return NULL;
    char *out = text;
    for (const char *p = text; *p; p++) {
        if (*p == '\\') {
            *out++ = '.';
        } else if (*p == '.' || *p == '_' || (unsigned char)*p >= 0x80 ||
                   (*p >= 'a' && *p <= 'z') || (*p >= 'A' && *p <= 'Z') || (*p >= '0' && *p <= '9')) {
            *out++ = *p;
        }
    }
    *out = '\0';
    return text;
}

static TSNode first_named_child_of_kind(TSNode node, const char *kind) {
    uint32_t count = ts_node_named_child_count(node);
    for (uint32_t i = 0; i < count; i++) {
        TSNode child = ts_node_named_child(node, i);
        if (strcmp(ts_node_type(child), kind) == 0) return child;
    }
    TSNode null_node;
    memset(&null_node, 0, sizeof(null_node));
    return null_node;
}

static bool node_has_token(TSNode node, const char *token) {
    uint32_t count = ts_node_child_count(node);
    for (uint32_t i = 0; i < count; i++) {
        TSNode child = ts_node_child(node, i);
        if (!ts_node_is_named(child) && strcmp(ts_node_type(child), token) == 0) return true;
    }
    return false;
}

static const char *scoped_join(CBMArena *arena, const char *prefix, const char *name) {
    return prefix && prefix[0] ? cbm_arena_sprintf(arena, "%s.%s", prefix, name) : cbm_arena_strdup(arena, name);
}

typedef struct {
    CBMArena *arena;
    SatoriLspDefArray *defs;
    SatoriDefLocArray *def_locs;
    const char *source;
    const SatoriSourceFile *file;
    const SatoriScopedSourceMeta *meta;
    CBMLanguage lang;
} SatoriScopedDefSink;

static int scoped_push_type(SatoriScopedDefSink *sink, TSNode node, const char *qn, const char *name,
                            const char *label) {
    CBMLSPDef def;
    memset(&def, 0, sizeof(def));
    def.qualified_name = qn;
    def.short_name = name;
    def.label = label;
    def.def_module_qn = sink->meta->scope_qn;
    def.is_interface = strcmp(label, "Interface") == 0;
    def.lang = sink->lang;
    def.namespace_name = sink->meta->scope_qn;
    int status = lsp_defs_push(sink->defs, def);
    if (status != SATORI_SEMANTIC_OK) return status;
    return def_locs_add_with_authority(sink->def_locs, qn, sink->file->path, sink->file->path_len,
                                       ts_node_start_byte(node), ts_node_end_byte(node),
                                       sink->meta->scope_qn,
                                       sink->meta->scope_qn[0] ? sink->meta->scope_qn : NULL,
                                       SATORI_TARGET_NONE, sink->meta->authority_root);
}

static int scoped_push_callable(SatoriScopedDefSink *sink, TSNode node, const char *qn, const char *name,
                                const char *owner_qn, int param_count) {
    const char **params = unknown_signature_params(sink->arena, param_count);
    if (param_count > 0 && !params) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
    CBMLSPDef def;
    memset(&def, 0, sizeof(def));
    def.qualified_name = qn;
    def.short_name = name;
    def.label = owner_qn ? "Method" : "Function";
    def.receiver_type = owner_qn;
    def.def_module_qn = sink->meta->scope_qn;
    def.signature_param_types = params;
    def.signature_param_count = param_count;
    def.lang = sink->lang;
    def.namespace_name = sink->meta->scope_qn;
    int status = lsp_defs_push(sink->defs, def);
    if (status != SATORI_SEMANTIC_OK) return status;
    return def_locs_add_with_authority(sink->def_locs, qn, sink->file->path, sink->file->path_len,
                                       ts_node_start_byte(node), ts_node_end_byte(node),
                                       sink->meta->scope_qn,
                                       sink->meta->scope_qn[0] ? sink->meta->scope_qn : NULL,
                                       owner_qn ? SATORI_TARGET_METHOD : SATORI_TARGET_FUNCTION,
                                       sink->meta->authority_root);
}

/* Registers classes, objects, companions, and member/top-level functions under
 * the names kotlin_lsp builds for them: <package>.<Outer>.<Inner>,
 * <Class>.Companion, <owner>.<fun>. Extension functions are skipped, so calls
 * to them stay unresolved. */
static int kotlin_collect_definitions(SatoriScopedDefSink *sink, TSNode container, const char *owner_qn) {
    uint32_t count = ts_node_named_child_count(container);
    for (uint32_t i = 0; i < count; i++) {
        TSNode child = ts_node_named_child(container, i);
        const char *kind = ts_node_type(child);
        bool is_class = strcmp(kind, "class_declaration") == 0;
        bool is_object = strcmp(kind, "object_declaration") == 0;
        bool is_companion = strcmp(kind, "companion_object") == 0;
        int status = SATORI_SEMANTIC_OK;
        if (is_class || is_object || is_companion) {
            if (is_companion && !owner_qn) continue;
            TSNode name_node = first_named_child_of_kind(child, "type_identifier");
            const char *name = ts_node_is_null(name_node)
                ? (is_companion ? "Companion" : NULL)
                : scoped_name_text(sink->arena, name_node, sink->source);
            if (!name || !name[0]) continue;
            const char *qn = scoped_join(sink->arena, owner_qn ? owner_qn : sink->meta->scope_qn, name);
            if (!qn) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
            TSNode body = first_named_child_of_kind(child, "class_body");
            if (ts_node_is_null(body)) body = first_named_child_of_kind(child, "enum_class_body");
            const char *label = "Class";
            if (is_class && node_has_token(child, "interface")) label = "Interface";
            else if (is_class && !ts_node_is_null(body) && strcmp(ts_node_type(body), "enum_class_body") == 0) label = "Enum";
            status = scoped_push_type(sink, child, qn, name, label);
            if (status == SATORI_SEMANTIC_OK && !ts_node_is_null(body)) {
                status = kotlin_collect_definitions(sink, body, qn);
            }
        } else if (strcmp(kind, "function_declaration") == 0) {
            if (!ts_node_is_null(ts_node_child_by_field_name(child, "receiver", 8))) continue;
            TSNode name_node = first_named_child_of_kind(child, "simple_identifier");
            if (ts_node_is_null(name_node)) continue;
            const char *name = scoped_name_text(sink->arena, name_node, sink->source);
            if (!name || !name[0]) continue;
            const char *qn = scoped_join(sink->arena, owner_qn ? owner_qn : sink->meta->scope_qn, name);
            if (!qn) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
            TSNode params = first_named_child_of_kind(child, "function_value_parameters");
            int param_count = ts_node_is_null(params) ? 0 : (int)ts_node_named_child_count(params);
            status = scoped_push_callable(sink, child, qn, name, owner_qn, param_count);
        }
        if (status != SATORI_SEMANTIC_OK) return status;
    }
    return SATORI_SEMANTIC_OK;
}

static const char *kotlin_package_name(CBMArena *arena, TSNode root, const char *source) {
    TSNode header = first_named_child_of_kind(root, "package_header");
    if (ts_node_is_null(header)) return "";
    TSNode identifier = first_named_child_of_kind(header, "identifier");
    return ts_node_is_null(identifier) ? "" : scoped_name_text(arena, identifier, source);
}

/* A file is eligible when it has exactly one top-level namespace in the
 * statement form (`namespace App\Util;`). Block namespaces and several
 * namespaces per file would give one file more than one scope. */
static bool php_namespace_name(CBMArena *arena, TSNode root, const char *source, const char **out) {
    *out = "";
    int namespace_count = 0;
    uint32_t count = ts_node_named_child_count(root);
    for (uint32_t i = 0; i < count; i++) {
        TSNode child = ts_node_named_child(root, i);
        if (strcmp(ts_node_type(child), "namespace_definition") != 0) continue;
        if (++namespace_count > 1) return false;
        if (!ts_node_is_null(ts_node_child_by_field_name(child, "body", 4))) return false;
        TSNode name = ts_node_child_by_field_name(child, "name", 4);
        if (ts_node_is_null(name)) return false;
        *out = scoped_name_text(arena, name, source);
        if (!*out) return false;
    }
    return true;
}

static bool php_is_type_declaration(const char *kind, const char **label) {
    if (strcmp(kind, "class_declaration") == 0) *label = "Class";
    else if (strcmp(kind, "interface_declaration") == 0) *label = "Interface";
    else if (strcmp(kind, "trait_declaration") == 0) *label = "Trait";
    else if (strcmp(kind, "enum_declaration") == 0) *label = "Enum";
    else return false;
    return true;
}

static int php_collect_definitions(SatoriScopedDefSink *sink, TSNode root) {
    uint32_t count = ts_node_named_child_count(root);
    for (uint32_t i = 0; i < count; i++) {
        TSNode child = ts_node_named_child(root, i);
        const char *kind = ts_node_type(child);
        const char *label = NULL;
        int status = SATORI_SEMANTIC_OK;
        TSNode name_node = ts_node_child_by_field_name(child, "name", 4);
        if (ts_node_is_null(name_node)) continue;
        const char *name = scoped_name_text(sink->arena, name_node, sink->source);
        if (!name || !name[0]) continue;
        const char *qn = scoped_join(sink->arena, sink->meta->scope_qn, name);
        if (!qn) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        if (strcmp(kind, "function_definition") == 0) {
            TSNode params = ts_node_child_by_field_name(child, "parameters", 10);
            int param_count = ts_node_is_null(params) ? 0 : (int)ts_node_named_child_count(params);
            status = scoped_push_callable(sink, child, qn, name, NULL, param_count);
        } else if (php_is_type_declaration(kind, &label)) {
            status = scoped_push_type(sink, child, qn, name, label);
            TSNode body = ts_node_child_by_field_name(child, "body", 4);
            uint32_t member_count = ts_node_is_null(body) ? 0 : ts_node_named_child_count(body);
            for (uint32_t m = 0; status == SATORI_SEMANTIC_OK && m < member_count; m++) {
                TSNode member = ts_node_named_child(body, m);
                if (strcmp(ts_node_type(member), "method_declaration") != 0) continue;
                TSNode member_name = ts_node_child_by_field_name(member, "name", 4);
                if (ts_node_is_null(member_name)) continue;
                const char *method = scoped_name_text(sink->arena, member_name, sink->source);
                if (!method || !method[0]) continue;
                const char *method_qn = scoped_join(sink->arena, qn, method);
                if (!method_qn) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
                TSNode params = ts_node_child_by_field_name(member, "parameters", 10);
                int param_count = ts_node_is_null(params) ? 0 : (int)ts_node_named_child_count(params);
                status = scoped_push_callable(sink, member, method_qn, method, qn, param_count);
            }
        }
        if (status != SATORI_SEMANTIC_OK) return status;
    }
    return SATORI_SEMANTIC_OK;
}

static int resolved_call_compare(const void *left, const void *right) {
    const CBMResolvedCall *a = (const CBMResolvedCall *)left;
    const CBMResolvedCall *b = (const CBMResolvedCall *)right;
    if (a->site_start_byte != b->site_start_byte) return a->site_start_byte < b->site_start_byte ? -1 : 1;
    if (a->site_end_byte != b->site_end_byte) return a->site_end_byte < b->site_end_byte ? -1 : 1;
    int callee = strcmp(a->callee_qn ? a->callee_qn : "", b->callee_qn ? b->callee_qn : "");
    if (callee != 0) return callee;
    return strcmp(a->strategy ? a->strategy : "", b->strategy ? b->strategy : "");
}

/* The Kotlin walker evaluates some call expressions twice and emits the same
 * resolution each time; keep one record per site, callee, and strategy. */
static void dedupe_resolved_calls(CBMResolvedCallArray *calls) {
    if (!calls || calls->count < 2) return;
    qsort(calls->items, (size_t)calls->count, sizeof(CBMResolvedCall), resolved_call_compare);
    int kept = 1;
    for (int i = 1; i < calls->count; i++) {
        if (resolved_call_compare(&calls->items[kept - 1], &calls->items[i]) != 0) {
            calls->items[kept++] = calls->items[i];
        }
    }
    calls->count = kept;
}

typedef enum { SATORI_SCOPED_KOTLIN, SATORI_SCOPED_PHP } SatoriScopedLanguage;

static void walk_scoped(WalkBatch *batch, uint32_t i, FileWalk *file, TSParser *parser) {
    SatoriSession *s = batch->session;
    TSTree **trees = batch->trees;
    SatoriScopedSourceMeta *meta = batch->meta;
    if (!meta[i].eligible) return;
    CBMPHPCrossRegistry *shared_php = batch->php;
    const bool kotlin = !shared_php;
    CBMTypeRegistry registry;
    cbm_registry_init(&registry, &file->arena);
    if (!satori_retained_or_parsed_tree(parser, &trees[i], &s->sources[i])) {
        file->status = SATORI_SEMANTIC_ERR_PARSE_FAILED;
        return;
    }
    TSNode root = ts_tree_root_node(trees[i]);
    if (kotlin) {
        cbm_kotlin_stdlib_register(&registry, &file->arena);
        struct CBMHashTable *field_map = NULL;
        cbm_kotlin_register_lsp_defs(&file->arena, &registry, batch->defs->items, (int)batch->defs->count, &field_map);
        cbm_registry_finalize(&registry);
        /* Own-file overlay (CBM 67ff40d5): the project registry holds this
         * file's classes from definitions without property types. The walk
         * re-registers them from the AST with typed fields, so they must
         * shadow the definition-built entries of the same QN. */
        CBMTypeRegistry overlay;
        cbm_registry_init(&overlay, &file->arena);
        overlay.fallback = &registry;
        overlay.tail_arena = &file->arena;
        KotlinLSPContext ctx;
        kotlin_lsp_init(&ctx, &file->arena, s->sources[i].source, (int)s->sources[i].source_len,
                        &overlay, meta[i].scope_qn, meta[i].scope_qn, "", NULL, &file->calls);
        ctx.overlay_index_arena = &file->arena;
        kotlin_lsp_process_file(&ctx, root);
        cbm_ht_free(field_map);
    } else {
        registry.fallback = &shared_php->reg;
        cbm_run_php_lsp_cross_with_registry(&file->arena, s->sources[i].source,
                                            (int)s->sources[i].source_len, meta[i].scope_qn,
                                            &registry, shared_php, NULL, 0, NULL, NULL, 0,
                                            trees[i], &file->calls, NULL);
    }
    ts_tree_delete(trees[i]);
    trees[i] = NULL;
}

static int resolve_scoped_project(SatoriSession *s, SatoriScopedLanguage language) {
    const bool kotlin = language == SATORI_SCOPED_KOTLIN;
    int status = SATORI_SEMANTIC_OK;
    TSParser *parser = NULL;
    WalkBatch batch = {0};
    TSTree **trees = NULL;
    SatoriScopedSourceMeta *meta = NULL;
    uint64_t retained_bytes = 0;
    SatoriLspDefArray defs;
    SatoriDefLocArray def_locs;
    memset(&defs, 0, sizeof(defs));
    memset(&def_locs, 0, sizeof(def_locs));

    parser = ts_parser_new();
    if (!parser || !ts_parser_set_language(parser, kotlin ? tree_sitter_kotlin() : tree_sitter_php_only())) {
        set_session_error(s, kotlin ? "Failed to configure Kotlin Tree-sitter parser"
                                    : "Failed to configure PHP Tree-sitter parser");
        status = SATORI_SEMANTIC_ERR_PARSE_FAILED;
        goto cleanup;
    }
    trees = (TSTree **)calloc(s->source_count, sizeof(TSTree *));
    meta = (SatoriScopedSourceMeta *)calloc(s->source_count, sizeof(SatoriScopedSourceMeta));
    if (!trees || !meta) {
        set_session_error(s, "Out of memory allocating semantic project state");
        status = SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        goto cleanup;
    }

    for (uint32_t i = 0; i < s->source_count; i++) {
        const SatoriSourceFile *sf = &s->sources[i];
        trees[i] = satori_parse_source(parser, sf);
        if (!trees[i]) {
            set_session_error(s, "Tree-sitter parser failed to parse source file");
            status = SATORI_SEMANTIC_ERR_PARSE_FAILED;
            goto cleanup;
        }
        status = scoped_meta_init(s, sf, &meta[i]);
        if (status != SATORI_SEMANTIC_OK) {
            set_session_error(s, "Out of memory deriving source identity");
            goto cleanup;
        }
        const char *file_source = kotlin
            ? sf->source
            : cbm_php_mask_inline_html(&s->arena, sf->source, (int)sf->source_len);
        TSNode root = ts_tree_root_node(trees[i]);
        meta[i].eligible = !ts_node_has_error(root);
        if (kotlin) {
            meta[i].scope_qn = kotlin_package_name(&s->arena, root, file_source);
        } else if (!php_namespace_name(&s->arena, root, file_source, &meta[i].scope_qn)) {
            meta[i].eligible = false;
        }
        if (!meta[i].scope_qn) {
            set_session_error(s, "Out of memory deriving source scope");
            status = SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
            goto cleanup;
        }
        if (!meta[i].eligible) {
            ts_tree_delete(trees[i]);
            trees[i] = NULL;
            continue;
        }
        SatoriScopedDefSink sink = {
            .arena = &s->arena, .defs = &defs, .def_locs = &def_locs, .source = file_source,
            .file = sf, .meta = &meta[i], .lang = kotlin ? CBM_LANG_KOTLIN : CBM_LANG_PHP,
        };
        status = kotlin ? kotlin_collect_definitions(&sink, root, NULL) : php_collect_definitions(&sink, root);
        if (status != SATORI_SEMANTIC_OK) {
            set_session_error(s, status == SATORI_SEMANTIC_ERR_RESOURCE_LIMIT_EXCEEDED
                ? "Resource limit exceeded while extracting definitions"
                : "Out of memory extracting definitions");
            goto cleanup;
        }
        satori_retain_or_free_tree(&trees[i], sf->source_len, &retained_bytes);
    }

    {
    CBMPHPCrossRegistry *shared_php = NULL;
    if (!kotlin) {
        shared_php = cbm_php_build_cross_registry(&s->arena, defs.items, (int)defs.count);
        if (!shared_php) {
            set_session_error(s, "Out of memory building PHP semantic registry");
            status = SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
            goto cleanup;
        }
    }
    uint64_t total_call_sites = 0;
    batch.session = s;
    batch.trees = trees;
    batch.parser = parser;
    batch.language = ts_parser_language(parser);
    batch.locations = &def_locs;
    batch.meta = meta;
    batch.walk = walk_scoped;
    batch.defs = &defs;
    batch.php = shared_php;
    for (uint32_t i = 0; i < s->source_count; i++) {
        FileWalk *file = walk_file(&batch, i);
        if ((status = file->status) != SATORI_SEMANTIC_OK) goto cleanup;
        if (!meta[i].eligible) continue;
        CBMResolvedCallArray resolved = file->calls;
        if (resolved.count < 0 || (uint64_t)resolved.count > SATORI_MAX_CALL_SITES - total_call_sites) {
            set_session_error(s, "Resource limit exceeded: max call sites exceeded");
            status = SATORI_SEMANTIC_ERR_RESOURCE_LIMIT_EXCEEDED;
            goto cleanup;
        }
        dedupe_resolved_calls(&resolved);
        total_call_sites += (uint64_t)resolved.count;
        /* Copies every string it keeps into the session string table, so the
         * per-file arena can go right after. */
        status = append_semantic_results(s, &s->sources[i], meta[i].scope_qn, meta[i].authority_root,
                                         &resolved, &def_locs);
        if (status != SATORI_SEMANTIC_OK) goto cleanup;
    }
    }

cleanup:
    release_walks(&batch);
    if (trees) {
        for (uint32_t i = 0; i < s->source_count; i++) {
            if (trees[i]) ts_tree_delete(trees[i]);
        }
    }
    free(trees);
    free(meta);
    free(defs.items);
    free(def_locs.items);
    if (parser) ts_parser_delete(parser);
    return status;
}

typedef struct {
    const char *normalized_path;
    const char *source_dir;
    const char *module_qn;
    const char *authority_root;
    SatoriExcludedRanges exclusions;
    bool eligible;
} SatoriCSharpSourceMeta;

static bool csharp_is_type_declaration(const char *kind) {
    return kind && (
        strcmp(kind, "class_declaration") == 0 ||
        strcmp(kind, "struct_declaration") == 0 ||
        strcmp(kind, "interface_declaration") == 0 ||
        strcmp(kind, "record_declaration") == 0 ||
        strcmp(kind, "enum_declaration") == 0
    );
}

static const char *csharp_type_label(const char *kind) {
    if (!kind) return "Type";
    if (strcmp(kind, "interface_declaration") == 0) return "Interface";
    if (strcmp(kind, "struct_declaration") == 0) return "Struct";
    if (strcmp(kind, "record_declaration") == 0) return "Record";
    if (strcmp(kind, "enum_declaration") == 0) return "Enum";
    return "Class";
}

static const char *join_dotted_scope(CBMArena *arena, const char *prefix, const char *name) {
    if (!name || !name[0]) return prefix ? prefix : "";
    if (!prefix || !prefix[0]) return cbm_arena_strdup(arena, name);
    return cbm_arena_sprintf(arena, "%s.%s", prefix, name);
}

static const char *cpp_normalize_scope_text(CBMArena *arena, const char *text);

static const char *csharp_extract_base_types(CBMArena *arena, TSNode type_decl, const char *source,
                                             const char *scope_prefix) {
    uint32_t nc = ts_node_named_child_count(type_decl);
    TSNode base_list = {0};
    for (uint32_t i = 0; i < nc; i++) {
        TSNode c = ts_node_named_child(type_decl, i);
        if (strcmp(ts_node_type(c), "base_list") == 0) {
            base_list = c;
            break;
        }
    }
    if (ts_node_is_null(base_list)) return NULL;
    uint32_t bnc = ts_node_named_child_count(base_list);
    if (bnc == 0) return NULL;
    size_t total_len = 0;
    const char *items[32];
    int count = 0;
    for (uint32_t i = 0; i < bnc && count < 32; i++) {
        TSNode entry = ts_node_named_child(base_list, i);
        if (strcmp(ts_node_type(entry), "simple_base_type") == 0 && ts_node_named_child_count(entry) > 0) {
            entry = ts_node_named_child(entry, 0);
        }
        if (strcmp(ts_node_type(entry), "generic_name") == 0 && ts_node_named_child_count(entry) > 0) {
            entry = ts_node_named_child(entry, 0);
        }
        char *raw = cbm_node_text(arena, entry, source);
        if (!raw || !raw[0]) continue;
        char *angle = strchr(raw, '<');
        if (angle) *angle = '\0';
        const char *norm = cpp_normalize_scope_text(arena, raw);
        if (!norm || !norm[0]) continue;
        const char *qn = (!strchr(norm, '.') && scope_prefix && scope_prefix[0])
            ? join_dotted_scope(arena, scope_prefix, norm)
            : norm;
        if (!qn) continue;
        items[count++] = qn;
        total_len += strlen(qn) + 1;
    }
    if (count == 0) return NULL;
    char *joined = (char *)cbm_arena_alloc(arena, total_len + 1);
    if (!joined) return NULL;
    size_t pos = 0;
    for (int i = 0; i < count; i++) {
        size_t len = strlen(items[i]);
        if (i > 0) joined[pos++] = '|';
        memcpy(joined + pos, items[i], len);
        pos += len;
    }
    joined[pos] = '\0';
    return joined;
}

static int csharp_collect_definitions(CBMArena *arena, SatoriLspDefArray *defs,
                                      SatoriDefLocArray *def_locs, TSNode node,
                                      const char *source, const char *namespace_qn,
                                      const char *owner_qn, const char *module_qn,
                                      const char *authority_root,
                                      const char *file_path, uint32_t file_path_len,
                                      const SatoriExcludedRanges *exclusions) {
    if (!arena || !defs || !def_locs || ts_node_is_null(node) || !source || !module_qn || !file_path) {
        return SATORI_SEMANTIC_ERR_INVALID_ARGUMENT;
    }
    if (satori_node_within_exclusion(exclusions, node)) return SATORI_SEMANTIC_OK;
    bool excluded = satori_range_excluded(exclusions, ts_node_start_byte(node), ts_node_end_byte(node));
    const char *kind = ts_node_type(node);
    if (strcmp(kind, "namespace_declaration") == 0) {
        TSNode name_node = ts_node_child_by_field_name(node, "name", 4);
        char *name = ts_node_is_null(name_node) ? NULL : cbm_node_text(arena, name_node, source);
        if (!ts_node_is_null(name_node) && !name) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        const char *next_namespace = name && name[0]
            ? join_dotted_scope(arena, namespace_qn, name)
            : namespace_qn;
        if (name && name[0] && !next_namespace) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        uint32_t count = ts_node_named_child_count(node);
        for (uint32_t i = 0; i < count; i++) {
            TSNode child = ts_node_named_child(node, i);
            if (!ts_node_is_null(name_node) && ts_node_eq(child, name_node)) continue;
            int status = csharp_collect_definitions(arena, defs, def_locs, child, source,
                                                    next_namespace, owner_qn, module_qn,
                                                    authority_root, file_path, file_path_len, exclusions);
            if (status != SATORI_SEMANTIC_OK) return status;
        }
        return SATORI_SEMANTIC_OK;
    }

    if (csharp_is_type_declaration(kind)) {
        TSNode name_node = ts_node_child_by_field_name(node, "name", 4);
        if (ts_node_is_null(name_node)) return SATORI_SEMANTIC_OK;
        char *name = cbm_node_text(arena, name_node, source);
        if (!name) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        if (!name[0]) return SATORI_SEMANTIC_OK;
        const char *scope = owner_qn && owner_qn[0]
            ? owner_qn
            : (namespace_qn && namespace_qn[0] ? namespace_qn : module_qn);
        const char *type_qn = join_dotted_scope(arena, scope, name);
        if (!type_qn) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;

        CBMLSPDef def;
        memset(&def, 0, sizeof(def));
        def.qualified_name = type_qn;
        def.short_name = name;
        def.label = csharp_type_label(kind);
        def.def_module_qn = module_qn;
        def.namespace_name = namespace_qn;
        const char *base_scope = owner_qn && owner_qn[0]
            ? owner_qn
            : (namespace_qn && namespace_qn[0] ? namespace_qn : module_qn);
        def.embedded_types = csharp_extract_base_types(arena, node, source, base_scope);
        def.is_interface = strcmp(def.label, "Interface") == 0;
        def.lang = CBM_LANG_CSHARP;
        TSNode body = ts_node_child_by_field_name(node, "body", 4);
        /* A clean type header still owns clean members in a partial body. */
        bool header_excluded = satori_range_excluded(exclusions, ts_node_start_byte(node),
            ts_node_is_null(body) ? ts_node_end_byte(node) : ts_node_start_byte(body));
        int status = SATORI_SEMANTIC_OK;
        if (!header_excluded) {
            status = lsp_defs_push(defs, def);
            if (status != SATORI_SEMANTIC_OK) return status;
            status = def_locs_add_with_authority(def_locs, type_qn, file_path, file_path_len,
                                                 ts_node_start_byte(node), ts_node_end_byte(node),
                                                 namespace_qn && namespace_qn[0] ? namespace_qn : module_qn,
                                                 NULL, SATORI_TARGET_NONE, authority_root);
            if (status != SATORI_SEMANTIC_OK) return status;
        }

        if (!ts_node_is_null(body)) {
            uint32_t count = ts_node_named_child_count(body);
            for (uint32_t i = 0; i < count; i++) {
                status = csharp_collect_definitions(arena, defs, def_locs,
                                                    ts_node_named_child(body, i), source,
                                                    namespace_qn, type_qn, module_qn,
                                                    authority_root, file_path, file_path_len, exclusions);
                if (status != SATORI_SEMANTIC_OK) return status;
            }
        }
        return SATORI_SEMANTIC_OK;
    }

    if (strcmp(kind, "method_declaration") == 0 && owner_qn && owner_qn[0]) {
        if (excluded) return SATORI_SEMANTIC_OK;
        TSNode name_node = ts_node_child_by_field_name(node, "name", 4);
        if (ts_node_is_null(name_node)) return SATORI_SEMANTIC_OK;
        char *name = cbm_node_text(arena, name_node, source);
        if (!name) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        if (!name[0]) return SATORI_SEMANTIC_OK;
        const char *method_qn = join_dotted_scope(arena, owner_qn, name);
        if (!method_qn) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        TSNode params = ts_node_child_by_field_name(node, "parameters", 10);
        int param_count = ts_node_is_null(params) ? 0 : (int)ts_node_named_child_count(params);
        const char **signature_params = unknown_signature_params(arena, param_count);
        if (param_count > 0 && !signature_params) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;

        CBMLSPDef def;
        memset(&def, 0, sizeof(def));
        def.qualified_name = method_qn;
        def.short_name = name;
        def.label = "Method";
        def.receiver_type = owner_qn;
        def.def_module_qn = module_qn;
        def.namespace_name = namespace_qn;
        def.signature_param_types = signature_params;
        def.signature_param_count = param_count;
        def.lang = CBM_LANG_CSHARP;
        int status = lsp_defs_push(defs, def);
        if (status != SATORI_SEMANTIC_OK) return status;
        return def_locs_add_with_authority(def_locs, method_qn, file_path, file_path_len,
                                           ts_node_start_byte(node), ts_node_end_byte(node),
                                           namespace_qn && namespace_qn[0] ? namespace_qn : module_qn,
                                           NULL, SATORI_TARGET_METHOD, authority_root);
    }

    if (strcmp(kind, "method_declaration") == 0 ||
        strcmp(kind, "local_function_statement") == 0 ||
        strcmp(kind, "constructor_declaration") == 0) {
        return SATORI_SEMANTIC_OK;
    }

    const char *active_namespace = namespace_qn;
    uint32_t count = ts_node_named_child_count(node);
    for (uint32_t i = 0; i < count; i++) {
        TSNode child = ts_node_named_child(node, i);
        if (strcmp(ts_node_type(child), "file_scoped_namespace_declaration") == 0) {
            TSNode name_node = ts_node_child_by_field_name(child, "name", 4);
            char *name = ts_node_is_null(name_node) ? NULL : cbm_node_text(arena, name_node, source);
            if (!ts_node_is_null(name_node) && !name) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
            if (name && name[0]) {
                active_namespace = join_dotted_scope(arena, active_namespace, name);
                if (!active_namespace) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
            }
            uint32_t fs_count = ts_node_named_child_count(child);
            for (uint32_t j = 0; j < fs_count; j++) {
                TSNode fs_child = ts_node_named_child(child, j);
                if (!ts_node_is_null(name_node) && ts_node_eq(fs_child, name_node)) continue;
                int status = csharp_collect_definitions(arena, defs, def_locs, fs_child, source,
                                                        active_namespace, owner_qn, module_qn,
                                                        authority_root, file_path, file_path_len, exclusions);
                if (status != SATORI_SEMANTIC_OK) return status;
            }
            continue;
        }
        int status = csharp_collect_definitions(arena, defs, def_locs,
                                                child, source,
                                                active_namespace, owner_qn, module_qn,
                                                authority_root, file_path, file_path_len, exclusions);
        if (status != SATORI_SEMANTIC_OK) return status;
    }
    return SATORI_SEMANTIC_OK;
}

static void walk_csharp(WalkBatch *batch, uint32_t i, FileWalk *file, TSParser *parser) {
    SatoriSession *s = batch->session;
    TSTree **trees = batch->trees;
    SatoriCSharpSourceMeta *meta = batch->meta;
    if (!meta[i].eligible) return;
    CBMTypeRegistry *registry = batch->registry;
    if (!satori_retained_or_parsed_tree(parser, &trees[i], &s->sources[i])) {
        file->status = SATORI_SEMANTIC_ERR_PARSE_FAILED;
        return;
    }
    cbm_run_cs_lsp_cross_with_registry(&file->arena, s->sources[i].source,
                                       (int)s->sources[i].source_len,
                                       meta[i].module_qn, registry,
                                       NULL, 0, trees[i], &file->calls);
    ts_tree_delete(trees[i]);
    trees[i] = NULL;
}

static int resolve_csharp_project(SatoriSession *s) {
    int status = SATORI_SEMANTIC_OK;
    TSParser *parser = NULL;
    WalkBatch batch = {0};
    TSTree **trees = NULL;
    SatoriCSharpSourceMeta *meta = NULL;
    uint64_t retained_bytes = 0;
    SatoriLspDefArray defs;
    SatoriDefLocArray def_locs;
    memset(&defs, 0, sizeof(defs));
    memset(&def_locs, 0, sizeof(def_locs));

    parser = ts_parser_new();
    if (!parser || !ts_parser_set_language(parser, tree_sitter_c_sharp())) {
        set_session_error(s, "Failed to configure C# Tree-sitter parser");
        status = SATORI_SEMANTIC_ERR_PARSE_FAILED;
        goto cleanup;
    }
    trees = (TSTree **)calloc(s->source_count, sizeof(TSTree *));
    meta = (SatoriCSharpSourceMeta *)calloc(s->source_count, sizeof(SatoriCSharpSourceMeta));
    if (!trees || !meta) {
        set_session_error(s, "Out of memory allocating C# semantic project state");
        status = SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        goto cleanup;
    }

    for (uint32_t i = 0; i < s->source_count; i++) {
        const SatoriSourceFile *sf = &s->sources[i];
        trees[i] = satori_parse_source(parser, sf);
        if (!trees[i]) {
            set_session_error(s, "C# Tree-sitter parser failed to parse source file");
            status = SATORI_SEMANTIC_ERR_PARSE_FAILED;
            goto cleanup;
        }
        meta[i].normalized_path = go_normalize_relative_path(&s->arena, sf->path);
        meta[i].source_dir = meta[i].normalized_path ? go_dirname(&s->arena, meta[i].normalized_path) : NULL;
        if (!meta[i].normalized_path || !meta[i].source_dir) {
            set_session_error(s, "Out of memory deriving C# source identity");
            status = SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
            goto cleanup;
        }
        {
            size_t plen = strlen(meta[i].normalized_path);
            char *mod_buf = (char *)cbm_arena_alloc(&s->arena, plen + 8);
            if (!mod_buf) {
                set_session_error(s, "Out of memory deriving C# module identity");
                status = SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
                goto cleanup;
            }
            memcpy(mod_buf, "@local/", 7);
            for (size_t k = 0; k < plen; k++) {
                char ch = meta[i].normalized_path[k];
                mod_buf[7 + k] = (ch == '.') ? '_' : ch;
            }
            mod_buf[7 + plen] = '\0';
            meta[i].module_qn = mod_buf;
        }
        meta[i].authority_root = find_nearest_manifest_root(&s->arena, s->auxiliaries,
                                                            s->aux_count, meta[i].normalized_path);
        if (!meta[i].authority_root) meta[i].authority_root = meta[i].source_dir;
        if (!meta[i].module_qn) {
            set_session_error(s, "Out of memory deriving C# module identity");
            status = SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
            goto cleanup;
        }
        TSNode root = ts_tree_root_node(trees[i]);
        status = satori_collect_excluded_ranges(&meta[i].exclusions, root, NULL);
        if (status != SATORI_SEMANTIC_OK) goto cleanup;
        if (meta[i].exclusions.excluded_count > 0) {
            status = append_source_diagnostic(s, sf, SATORI_SEMANTIC_DIAG_PARTIAL_SOURCE,
                                              "excluded parse-error regions");
            if (status != SATORI_SEMANTIC_OK) goto cleanup;
        }
        meta[i].eligible = !satori_node_within_exclusion(&meta[i].exclusions, root);
        if (!meta[i].eligible) {
            ts_tree_delete(trees[i]);
            trees[i] = NULL;
            continue;
        }
        status = csharp_collect_definitions(&s->arena, &defs, &def_locs, root, sf->source,
                                            "", NULL, meta[i].module_qn, meta[i].authority_root,
                                            sf->path, sf->path_len, &meta[i].exclusions);
        if (status != SATORI_SEMANTIC_OK) {
            set_session_error(s, status == SATORI_SEMANTIC_ERR_RESOURCE_LIMIT_EXCEEDED
                ? "Resource limit exceeded while extracting C# definitions"
                : "Out of memory extracting C# definitions");
            goto cleanup;
        }
        satori_retain_or_free_tree(&trees[i], sf->source_len, &retained_bytes);
    }

    {
        CBMTypeRegistry *registry = cbm_cs_build_cross_registry(&s->arena, defs.items, (int)defs.count);
        if (!registry) {
            set_session_error(s, "Out of memory building C# semantic registry");
            status = SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
            goto cleanup;
        }
        uint64_t total_call_sites = 0;
        batch.session = s;
        batch.trees = trees;
        batch.parser = parser;
        batch.language = ts_parser_language(parser);
        batch.locations = &def_locs;
        batch.meta = meta;
        batch.walk = walk_csharp;
        batch.registry = registry;
        for (uint32_t i = 0; i < s->source_count; i++) {
            FileWalk *file = walk_file(&batch, i);
            if ((status = file->status) != SATORI_SEMANTIC_OK) goto cleanup;
            if (!meta[i].eligible) continue;
            CBMResolvedCallArray resolved = file->calls;
            if (resolved.count < 0 ||
                (uint64_t)resolved.count > SATORI_MAX_CALL_SITES - total_call_sites) {
                set_session_error(s, "Resource limit exceeded: max C# call sites exceeded");
                status = SATORI_SEMANTIC_ERR_RESOURCE_LIMIT_EXCEEDED;
                goto cleanup;
            }
            total_call_sites += (uint64_t)resolved.count;
            status = append_semantic_results_with_visibility(s, &s->sources[i], meta[i].module_qn,
                                             meta[i].authority_root, &resolved, &def_locs,
                                             &meta[i].exclusions, NULL);
            if (status != SATORI_SEMANTIC_OK) goto cleanup;
        }
    }

cleanup:
    release_walks(&batch);
    if (trees) {
        for (uint32_t i = 0; i < s->source_count; i++) {
            if (trees[i]) ts_tree_delete(trees[i]);
        }
    }
    free(trees);
    if (meta) {
        for (uint32_t i = 0; i < s->source_count; i++) free(meta[i].exclusions.excluded);
    }
    free(meta);
    free(defs.items);
    free(def_locs.items);
    if (parser) ts_parser_delete(parser);
    return status;
}

static bool cpp_is_class_declaration(const char *kind) {
    return kind && (
        strcmp(kind, "class_specifier") == 0 ||
        strcmp(kind, "struct_specifier") == 0 ||
        strcmp(kind, "union_specifier") == 0
    );
}

static const char *cpp_join_scope(CBMArena *arena, const char *prefix, const char *name) {
    if (!name || !name[0]) return prefix ? prefix : "";
    if (!prefix || !prefix[0]) return cbm_arena_strdup(arena, name);
    return cbm_arena_sprintf(arena, "%s.%s", prefix, name);
}

static const char *cpp_normalize_scope_text(CBMArena *arena, const char *text) {
    if (!arena || !text) return NULL;
    size_t len = strlen(text);
    char *out = (char *)cbm_arena_alloc(arena, len + 1);
    if (!out) return NULL;
    size_t w = 0;
    for (size_t i = 0; i < len; i++) {
        if (text[i] == ':' && i + 1 < len && text[i + 1] == ':') {
            out[w++] = '.';
            i++;
        } else if (text[i] != ' ' && text[i] != '\t' && text[i] != '\r' && text[i] != '\n') {
            out[w++] = text[i];
        }
    }
    out[w] = '\0';
    return out;
}

static TSNode cpp_find_callable_terminal(TSNode node, TSNode *macro_arg) {
    if (ts_node_is_null(node)) return node;
    const char *kind = ts_node_type(node);
    if (strcmp(kind, "identifier") == 0 || strcmp(kind, "field_identifier") == 0 ||
        strcmp(kind, "qualified_identifier") == 0 || strcmp(kind, "operator_name") == 0 ||
        strcmp(kind, "destructor_name") == 0) {
        return node;
    }
    TSNode declarator = ts_node_child_by_field_name(node, "declarator", 10);
    /* CBM 2ef6ba71: directly nested function declarators spell a macro wrapper.
     * Pointer-returning functions have a parenthesized declarator between them.
     * Only one bare-name argument identifies a function without guessing. */
    if (strcmp(kind, "function_declarator") == 0 && !ts_node_is_null(declarator) &&
        strcmp(ts_node_type(declarator), "function_declarator") == 0) {
        TSNode name = ts_node_child_by_field_name(declarator, "declarator", 10);
        TSNode args = ts_node_child_by_field_name(declarator, "parameters", 10);
        if (!ts_node_is_null(name) &&
            (strcmp(ts_node_type(name), "identifier") == 0 ||
             strcmp(ts_node_type(name), "qualified_identifier") == 0) &&
            !ts_node_is_null(args) && ts_node_named_child_count(args) == 1) {
            TSNode arg = ts_node_named_child(args, 0);
            TSNode type = ts_node_child_by_field_name(arg, "type", 4);
            if (strcmp(ts_node_type(arg), "parameter_declaration") == 0 &&
                ts_node_named_child_count(arg) == 1 && !ts_node_is_null(type) &&
                (strcmp(ts_node_type(type), "type_identifier") == 0 ||
                 strcmp(ts_node_type(type), "identifier") == 0)) {
                *macro_arg = type;
                return name;
            }
        }
    }
    if (!ts_node_is_null(declarator)) {
        TSNode found = cpp_find_callable_terminal(declarator, macro_arg);
        if (!ts_node_is_null(found)) return found;
    }
    uint32_t count = ts_node_named_child_count(node);
    for (uint32_t i = 0; i < count; i++) {
        TSNode found = cpp_find_callable_terminal(ts_node_named_child(node, i), macro_arg);
        if (!ts_node_is_null(found)) return found;
    }
    TSNode null_node = {0};
    return null_node;
}

static int cpp_function_param_count(TSNode node) {
    if (ts_node_is_null(node)) return 0;
    TSNode params = ts_node_child_by_field_name(node, "parameters", 10);
    if (!ts_node_is_null(params)) return (int)ts_node_named_child_count(params);
    TSNode declarator = ts_node_child_by_field_name(node, "declarator", 10);
    if (!ts_node_is_null(declarator)) return cpp_function_param_count(declarator);
    uint32_t count = ts_node_named_child_count(node);
    for (uint32_t i = 0; i < count; i++) {
        TSNode child = ts_node_named_child(node, i);
        if (strcmp(ts_node_type(child), "function_declarator") == 0) {
            return cpp_function_param_count(child);
        }
    }
    return 0;
}

static int cpp_add_declaration(SatoriCppSourceMeta *meta, const char *qualified_name) {
    int status = satori_reserve_item((void **)&meta->declarations, meta->declaration_count,
                                   &meta->declaration_cap, sizeof(*meta->declarations));
    if (status != SATORI_SEMANTIC_OK) return status;
    meta->declarations[meta->declaration_count++] = qualified_name;
    return SATORI_SEMANTIC_OK;
}

static int cpp_callable_identity(CBMArena *arena, TSNode declarator, const char *source,
                                  const char *namespace_qn, const char *owner_qn,
                                  const char **qualified_name, const char **receiver_type,
                                  const char **leaf) {
    *qualified_name = NULL;
    *receiver_type = NULL;
    TSNode macro_arg = {0};
    TSNode terminal = cpp_find_callable_terminal(declarator, &macro_arg);
    if (ts_node_is_null(terminal)) return SATORI_SEMANTIC_OK;
    char *raw_name = cbm_node_text(arena, terminal, source);
    if (!raw_name) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
    const char *normalized = cpp_normalize_scope_text(arena, raw_name);
    if (!normalized) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
    if (!ts_node_is_null(macro_arg)) {
        const char *name = cbm_node_text(arena, macro_arg, source);
        if (!name) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        const char *last_dot = strrchr(normalized, '.');
        normalized = last_dot
            ? cbm_arena_sprintf(arena, "%.*s.%s", (int)(last_dot - normalized), normalized, name)
            : name;
        if (!normalized) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
    }
    *leaf = strrchr(normalized, '.');
    *leaf = *leaf ? *leaf + 1 : normalized;
    if (!(*leaf)[0]) return SATORI_SEMANTIC_OK;
    if (strcmp(ts_node_type(terminal), "qualified_identifier") == 0 && strchr(normalized, '.')) {
        *qualified_name = normalized;
        const char *last_dot = strrchr(normalized, '.');
        *receiver_type = cbm_arena_strndup(arena, normalized, (size_t)(last_dot - normalized));
        if (!*receiver_type) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
    } else if (owner_qn && owner_qn[0]) {
        *receiver_type = owner_qn;
        *qualified_name = cpp_join_scope(arena, owner_qn, *leaf);
    } else {
        *qualified_name = cpp_join_scope(arena, namespace_qn, *leaf);
    }
    return *qualified_name ? SATORI_SEMANTIC_OK : SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
}

static bool cpp_declarator_is_callable(TSNode node) {
    while (!ts_node_is_null(node)) {
        if (strcmp(ts_node_type(node), "function_declarator") == 0) return true;
        node = ts_node_child_by_field_name(node, "declarator", 10);
    }
    return false;
}

static int cpp_collect_definitions(CBMArena *arena, SatoriLspDefArray *defs,
                                   SatoriDefLocArray *def_locs, TSNode node,
                                   const char *source, const char *namespace_qn,
                                   const char *owner_qn, const char *file_path,
                                   uint32_t file_path_len, SatoriCppSourceMeta *meta, bool collect_defs) {
    if (!arena || !defs || !def_locs || ts_node_is_null(node) || !source || !file_path) {
        return SATORI_SEMANTIC_ERR_INVALID_ARGUMENT;
    }
    if (satori_node_within_exclusion(&meta->exclusions, node)) return SATORI_SEMANTIC_OK;
    bool excluded = satori_range_excluded(&meta->exclusions, ts_node_start_byte(node), ts_node_end_byte(node));
    const char *kind = ts_node_type(node);
    if (strcmp(kind, "namespace_definition") == 0) {
        TSNode name_node = ts_node_child_by_field_name(node, "name", 4);
        char *name_text = ts_node_is_null(name_node) ? NULL : cbm_node_text(arena, name_node, source);
        if (!ts_node_is_null(name_node) && !name_text) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        const char *normalized = name_text ? cpp_normalize_scope_text(arena, name_text) : NULL;
        if (name_text && !normalized) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        const char *next_namespace = normalized && normalized[0]
            ? cpp_join_scope(arena, namespace_qn, normalized)
            : namespace_qn;
        if (normalized && normalized[0] && !next_namespace) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        TSNode body = ts_node_child_by_field_name(node, "body", 4);
        if (!ts_node_is_null(body)) {
            uint32_t count = ts_node_named_child_count(body);
            for (uint32_t i = 0; i < count; i++) {
                int status = cpp_collect_definitions(arena, defs, def_locs,
                                                     ts_node_named_child(body, i), source,
                                                     next_namespace, owner_qn,
                                                     file_path, file_path_len, meta, collect_defs);
                if (status != SATORI_SEMANTIC_OK) return status;
            }
        }
        return SATORI_SEMANTIC_OK;
    }

    if (cpp_is_class_declaration(kind)) {
        TSNode name_node = ts_node_child_by_field_name(node, "name", 4);
        if (ts_node_is_null(name_node)) return SATORI_SEMANTIC_OK;
        char *name = cbm_node_text(arena, name_node, source);
        if (!name) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        if (!name[0]) return SATORI_SEMANTIC_OK;
        const char *scope = owner_qn && owner_qn[0] ? owner_qn : namespace_qn;
        const char *type_qn = cpp_join_scope(arena, scope, name);
        if (!type_qn) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        CBMLSPDef def;
        memset(&def, 0, sizeof(def));
        def.qualified_name = type_qn;
        def.short_name = name;
        def.label = "Class";
        def.def_module_qn = namespace_qn;
        def.lang = CBM_LANG_CPP;
        int status = SATORI_SEMANTIC_OK;
        if (!excluded && collect_defs) {
            status = lsp_defs_push(defs, def);
            if (status != SATORI_SEMANTIC_OK) return status;
            status = def_locs_add(def_locs, type_qn, file_path, file_path_len,
                                  ts_node_start_byte(node), ts_node_end_byte(node),
                                  namespace_qn ? namespace_qn : "", NULL, SATORI_TARGET_NONE);
            if (status != SATORI_SEMANTIC_OK) return status;
        }
        TSNode body = ts_node_child_by_field_name(node, "body", 4);
        if (!ts_node_is_null(body)) {
            uint32_t count = ts_node_named_child_count(body);
            for (uint32_t i = 0; i < count; i++) {
                status = cpp_collect_definitions(arena, defs, def_locs,
                                                 ts_node_named_child(body, i), source,
                                                 namespace_qn, type_qn,
                                                 file_path, file_path_len, meta, collect_defs);
                if (status != SATORI_SEMANTIC_OK) return status;
            }
        }
        return SATORI_SEMANTIC_OK;
    }

    if ((strcmp(kind, "declaration") == 0 || strcmp(kind, "field_declaration") == 0) && !excluded) {
        uint32_t count = ts_node_child_count(node);
        for (uint32_t i = 0; i < count; i++) {
            const char *field = ts_node_field_name_for_child(node, i);
            if (!field || strcmp(field, "declarator") != 0) continue;
            TSNode declarator = ts_node_child(node, i);
            if (!cpp_declarator_is_callable(declarator)) continue;
            const char *qualified_name, *receiver_type, *leaf;
            int status = cpp_callable_identity(arena, declarator, source, namespace_qn, owner_qn,
                                                &qualified_name, &receiver_type, &leaf);
            if (status != SATORI_SEMANTIC_OK) return status;
            if (qualified_name) {
                status = cpp_add_declaration(meta, qualified_name);
                if (status != SATORI_SEMANTIC_OK) return status;
            }
        }
    }

    if (strcmp(kind, "function_definition") == 0) {
        if (!excluded) {
            TSNode declarator = ts_node_child_by_field_name(node, "declarator", 10);
            const char *qualified_name, *receiver_type, *leaf;
            int status = cpp_callable_identity(arena, declarator, source, namespace_qn, owner_qn,
                                                &qualified_name, &receiver_type, &leaf);
            if (status != SATORI_SEMANTIC_OK || !qualified_name) return status;
            if (!receiver_type) {
                char *test_name = cbm_cpp_test_macro_name(arena, true, leaf, node, source);
                if (test_name) {
                    leaf = test_name;
                    qualified_name = cpp_join_scope(arena, namespace_qn, test_name);
                    if (!qualified_name) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
                }
            }
            status = cpp_add_declaration(meta, qualified_name);
            if (status != SATORI_SEMANTIC_OK) return status;

            if (collect_defs) {
                int param_count = cpp_function_param_count(declarator);
                const char **signature_params = unknown_signature_params(arena, param_count);
                if (param_count > 0 && !signature_params) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
                CBMLSPDef def;
                memset(&def, 0, sizeof(def));
                def.qualified_name = qualified_name;
                def.short_name = leaf;
                def.label = receiver_type ? "Method" : "Function";
                def.receiver_type = receiver_type;
                def.def_module_qn = namespace_qn;
                def.signature_param_types = signature_params;
                def.signature_param_count = param_count;
                def.lang = CBM_LANG_CPP;
                status = lsp_defs_push(defs, def);
                if (status != SATORI_SEMANTIC_OK) return status;
                status = def_locs_add(def_locs, qualified_name, file_path, file_path_len,
                                    ts_node_start_byte(node), ts_node_end_byte(node),
                                    namespace_qn ? namespace_qn : "", NULL,
                                    receiver_type ? SATORI_TARGET_METHOD : SATORI_TARGET_FUNCTION);
                if (status != SATORI_SEMANTIC_OK) return status;
            }
        }
        /* Local prototypes also witness declared names. Preserve the existing
         * definition boundary: never register local definitions in the registry. */
        TSNode body = ts_node_child_by_field_name(node, "body", 4);
        if (ts_node_is_null(body)) return SATORI_SEMANTIC_OK;
        return cpp_collect_definitions(arena, defs, def_locs, body, source,
                                         namespace_qn, owner_qn, file_path, file_path_len, meta, false);
    }

    uint32_t count = ts_node_named_child_count(node);
    for (uint32_t i = 0; i < count; i++) {
        int status = cpp_collect_definitions(arena, defs, def_locs,
                                             ts_node_named_child(node, i), source,
                                             namespace_qn, owner_qn, file_path, file_path_len, meta, collect_defs);
        if (status != SATORI_SEMANTIC_OK) return status;
    }
    return SATORI_SEMANTIC_OK;
}

/* Exact source-text comparison for one tree-sitter node (no allocation). */
static bool satori_node_text_equals(TSNode node, const char *source, const char *text) {
    if (ts_node_is_null(node) || !source || !text) return false;
    uint32_t start = ts_node_start_byte(node);
    uint32_t end = ts_node_end_byte(node);
    size_t len = strlen(text);
    return end - start == len && memcmp(source + start, text, len) == 0;
}

static bool cpp_is_comment_kind(const char *kind) {
    return kind && strcmp(kind, "comment") == 0;
}

static bool cpp_is_conditional_directive_kind(const char *kind) {
    /* The tree-sitter-cpp grammar reuses these type names for the contextual
     * variants (preproc_if_in_block, preproc_ifdef_in_enumerator_list, ...). */
    return kind && (
        strcmp(kind, "preproc_if") == 0 ||
        strcmp(kind, "preproc_ifdef") == 0 ||
        strcmp(kind, "preproc_else") == 0 ||
        strcmp(kind, "preproc_elif") == 0 ||
        strcmp(kind, "preproc_elifdef") == 0
    );
}

/* Canonical include guard: ignoring comments and whitespace, the root's only
 * top-level construct is `#ifndef NAME` immediately followed by `#define NAME`
 * (same NAME, no value), closed by the final `#endif`, with no `#else`/`#elif`
 * branch. Nested conditional blocks remain excluded separately. */
static bool cpp_is_canonical_include_guard(TSNode root, const char *source) {
    if (ts_node_is_null(root) || !source) return false;
    TSNode guard;
    memset(&guard, 0, sizeof(guard));
    bool found = false;
    uint32_t root_count = ts_node_named_child_count(root);
    for (uint32_t i = 0; i < root_count; i++) {
        TSNode child = ts_node_named_child(root, i);
        if (cpp_is_comment_kind(ts_node_type(child))) continue;
        if (found) return false;
        if (strcmp(ts_node_type(child), "preproc_ifdef") != 0) return false;
        guard = child;
        found = true;
    }
    if (!found) return false;
    /* preproc_ifdef covers both `#ifdef` and `#ifndef`; only the latter guards. */
    if (ts_node_child_count(guard) == 0) return false;
    if (!satori_node_text_equals(ts_node_child(guard, 0), source, "#ifndef")) return false;
    TSNode name_node = ts_node_child_by_field_name(guard, "name", 4);
    if (ts_node_is_null(name_node)) return false;
    uint32_t name_start = ts_node_start_byte(name_node);
    uint32_t name_len = ts_node_end_byte(name_node) - name_start;
    if (name_len == 0) return false;
    bool saw_define = false;
    uint32_t guard_count = ts_node_named_child_count(guard);
    for (uint32_t i = 0; i < guard_count; i++) {
        TSNode child = ts_node_named_child(guard, i);
        if (ts_node_eq(child, name_node)) continue;
        const char *kind = ts_node_type(child);
        if (cpp_is_comment_kind(kind)) continue;
        if (!saw_define) {
            if (strcmp(kind, "preproc_def") != 0) return false;
            TSNode def_name = ts_node_child_by_field_name(child, "name", 4);
            if (ts_node_is_null(def_name)) return false;
            uint32_t def_start = ts_node_start_byte(def_name);
            uint32_t def_len = ts_node_end_byte(def_name) - def_start;
            if (def_len != name_len ||
                memcmp(source + def_start, source + name_start, name_len) != 0) {
                return false;
            }
            if (!ts_node_is_null(ts_node_child_by_field_name(child, "value", 5))) return false;
            saw_define = true;
            continue;
        }
        if (strcmp(kind, "preproc_else") == 0 || strcmp(kind, "preproc_elif") == 0 ||
            strcmp(kind, "preproc_elifdef") == 0) return false;
    }
    if (!saw_define) return false;
    uint32_t all_count = ts_node_child_count(guard);
    for (uint32_t i = all_count; i > 0; i--) {
        TSNode child = ts_node_child(guard, i - 1);
        if (ts_node_is_named(child) && cpp_is_comment_kind(ts_node_type(child))) continue;
        return satori_node_text_equals(child, source, "#endif");
    }
    return false;
}

/* NULL output means an absolute path or a path that escapes the session root.
 * Allocation failure remains distinct from an unresolved include. */
static int cpp_normalize_relative_path(CBMArena *arena, const char *path, const char **out) {
    *out = NULL;
    if (path[0] == '/') return SATORI_SEMANTIC_OK;
    size_t len = strlen(path);
    char *normalized = cbm_arena_alloc(arena, len + 1);
    if (!normalized) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
    size_t w = 0;
    for (size_t i = 0; i < len;) {
        if (path[i] == '/') { i++; continue; }
        size_t start = i;
        while (i < len && path[i] != '/') i++;
        size_t size = i - start;
        if (size == 1 && path[start] == '.') continue;
        if (size == 2 && path[start] == '.' && path[start + 1] == '.') {
            if (w == 0) return SATORI_SEMANTIC_OK;
            while (w > 0 && normalized[w - 1] != '/') w--;
            if (w > 0) w--;
            continue;
        }
        if (w > 0) normalized[w++] = '/';
        memcpy(normalized + w, path + start, size);
        w += size;
    }
    normalized[w] = '\0';
    *out = normalized;
    return SATORI_SEMANTIC_OK;
}

static int cpp_resolve_include(SatoriSession *s, SatoriCppSourceMeta *files, uint32_t caller,
                                const char *path, bool quoted, uint32_t *out) {
    *out = UINT32_MAX;
    if (!path[0] || path[0] == '/') return SATORI_SEMANTIC_OK;
    if (quoted && files[caller].normalized_path) {
        const char *dir = go_dirname(&s->arena, files[caller].normalized_path);
        if (!dir) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        const char *joined = dir[0] ? cbm_arena_sprintf(&s->arena, "%s/%s", dir, path) : path;
        if (!joined) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        const char *local;
        int status = cpp_normalize_relative_path(&s->arena, joined, &local);
        if (status != SATORI_SEMANTIC_OK) return status;
        if (local) {
            for (uint32_t i = 0; i < s->source_count; i++) {
                if (files[i].normalized_path && strcmp(files[i].normalized_path, local) == 0) {
                    *out = i;
                    return SATORI_SEMANTIC_OK;
                }
            }
        }
    }
    const char *suffix;
    int status = cpp_normalize_relative_path(&s->arena, path, &suffix);
    if (status != SATORI_SEMANTIC_OK) return status;
    if (!suffix || !suffix[0]) return SATORI_SEMANTIC_OK;
    size_t suffix_len = strlen(suffix);
    for (uint32_t i = 0; i < s->source_count; i++) {
        const char *candidate = files[i].normalized_path;
        if (!candidate) continue;
        size_t len = strlen(candidate);
        if (len < suffix_len || strcmp(candidate + len - suffix_len, suffix) != 0 ||
            (len > suffix_len && candidate[len - suffix_len - 1] != '/')) continue;
        if (*out != UINT32_MAX) {
            *out = UINT32_MAX;
            return SATORI_SEMANTIC_OK;
        }
        *out = i;
    }
    return SATORI_SEMANTIC_OK;
}

static int cpp_collect_includes(SatoriSession *s, SatoriCppSourceMeta *files,
                                 uint32_t caller, TSNode node) {
    SatoriCppSourceMeta *meta = &files[caller];
    if (satori_node_within_exclusion(&meta->exclusions, node)) return SATORI_SEMANTIC_OK;
    if (strcmp(ts_node_type(node), "preproc_include") == 0 &&
        !satori_range_excluded(&meta->exclusions, ts_node_start_byte(node), ts_node_end_byte(node))) {
        TSNode path_node = ts_node_child_by_field_name(node, "path", 4);
        const char *kind = ts_node_is_null(path_node) ? "" : ts_node_type(path_node);
        bool quoted = strcmp(kind, "string_literal") == 0;
        if (!quoted && strcmp(kind, "system_lib_string") != 0) return SATORI_SEMANTIC_OK;
        uint32_t start = ts_node_start_byte(path_node), end = ts_node_end_byte(path_node);
        if (end - start <= 2) return SATORI_SEMANTIC_OK;
        const char *path = cbm_arena_strndup(&s->arena, s->sources[caller].source + start + 1,
                                            end - start - 2);
        if (!path) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        uint32_t included;
        int status = cpp_resolve_include(s, files, caller, path, quoted, &included);
        if (status != SATORI_SEMANTIC_OK || included == UINT32_MAX) return status;
        status = satori_reserve_item((void **)&meta->includes, meta->include_count,
                                   &meta->include_cap, sizeof(*meta->includes));
        if (status != SATORI_SEMANTIC_OK) return status;
        meta->includes[meta->include_count++] = included;
        return SATORI_SEMANTIC_OK;
    }
    uint32_t count = ts_node_named_child_count(node);
    for (uint32_t i = 0; i < count; i++) {
        int status = cpp_collect_includes(s, files, caller, ts_node_named_child(node, i));
        if (status != SATORI_SEMANTIC_OK) return status;
    }
    return SATORI_SEMANTIC_OK;
}

static uint32_t cpp_include_closure(const SatoriCppSourceMeta *files, uint32_t caller,
                                    uint32_t source_count, bool *visited, uint32_t *closure) {
    memset(visited, 0, source_count * sizeof(*visited));
    uint32_t count = 0;
    /* The queue contains each source at most once, including cycles to caller. */
    const SatoriCppSourceMeta *current = &files[caller];
    for (uint32_t next = 0;;) {
        for (uint32_t i = 0; i < current->include_count; i++) {
            uint32_t included = current->includes[i];
            if (visited[included]) continue;
            visited[included] = true;
            closure[count++] = included;
        }
        if (next == count) break;
        current = &files[closure[next++]];
    }
    return count;
}

static void walk_cpp(WalkBatch *batch, uint32_t i, FileWalk *file, TSParser *parser) {
    SatoriSession *s = batch->session;
    TSTree **trees = batch->trees;
    SatoriCppSourceMeta *meta = batch->meta;
    CBMTypeRegistry *registry = batch->registry;
    if (!satori_retained_or_parsed_tree(parser, &trees[i], &s->sources[i])) {
        file->status = SATORI_SEMANTIC_ERR_PARSE_FAILED;
        return;
    }
    cbm_run_c_lsp_cross_with_registry(&file->arena, s->sources[i].source,
                                      (int)s->sources[i].source_len,
                                      "", true, registry, NULL, NULL, 0,
                                      trees[i], &file->calls);
    ts_tree_delete(trees[i]);
    trees[i] = NULL;
}

static int resolve_cpp_project(SatoriSession *s) {
    int status = SATORI_SEMANTIC_OK;
    TSParser *parser = NULL;
    WalkBatch batch = {0};
    TSTree **trees = NULL;
    SatoriCppSourceMeta *meta = NULL;
    bool *visited = NULL;
    uint32_t *closure = NULL;
    uint64_t retained_bytes = 0;
    SatoriLspDefArray defs;
    SatoriDefLocArray def_locs;
    memset(&defs, 0, sizeof(defs));
    memset(&def_locs, 0, sizeof(def_locs));

    parser = ts_parser_new();
    if (!parser || !ts_parser_set_language(parser, tree_sitter_cpp())) {
        set_session_error(s, "Failed to configure C++ Tree-sitter parser");
        status = SATORI_SEMANTIC_ERR_PARSE_FAILED;
        goto cleanup;
    }
    trees = (TSTree **)calloc(s->source_count, sizeof(TSTree *));
    meta = (SatoriCppSourceMeta *)calloc(s->source_count, sizeof(SatoriCppSourceMeta));
    visited = (bool *)calloc(s->source_count, sizeof(*visited));
    closure = (uint32_t *)calloc(s->source_count, sizeof(*closure));
    if (!trees || !meta || !visited || !closure) {
        set_session_error(s, "Out of memory allocating C++ semantic project state");
        status = SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        goto cleanup;
    }

    /* Include resolution reads every normalized path, so derive them first;
     * then a tree past the retention budget can go after its includes. */
    for (uint32_t i = 0; i < s->source_count; i++) {
        status = cpp_normalize_relative_path(&s->arena, s->sources[i].path,
                                             &meta[i].normalized_path);
        if (status != SATORI_SEMANTIC_OK) goto cleanup;
    }

    for (uint32_t i = 0; i < s->source_count; i++) {
        const SatoriSourceFile *sf = &s->sources[i];
        trees[i] = satori_parse_source(parser, sf);
        if (!trees[i]) {
            set_session_error(s, "C++ Tree-sitter parser failed to parse source file");
            status = SATORI_SEMANTIC_ERR_PARSE_FAILED;
            goto cleanup;
        }
        const char *masked_source = cbm_c_mask_crlf_splices(&s->arena, sf->source, (int)sf->source_len);
        TSNode root = ts_tree_root_node(trees[i]);
        TSNode guard = {0};
        if (cpp_is_canonical_include_guard(root, masked_source)) {
            uint32_t count = ts_node_named_child_count(root);
            for (uint32_t j = 0; j < count; j++) {
                TSNode child = ts_node_named_child(root, j);
                if (!cpp_is_comment_kind(ts_node_type(child))) { guard = child; break; }
            }
        }
        status = satori_collect_excluded_ranges(&meta[i].exclusions, root, &guard);
        if (status != SATORI_SEMANTIC_OK) goto cleanup;
        if (meta[i].exclusions.excluded_count > 0) {
            status = append_source_diagnostic(s, sf, SATORI_SEMANTIC_DIAG_PARTIAL_SOURCE,
                "excluded parse-error or conditional preprocessing regions");
            if (status != SATORI_SEMANTIC_OK) goto cleanup;
        }
        status = cpp_collect_definitions(&s->arena, &defs, &def_locs, root, masked_source,
                                         "", NULL, sf->path, sf->path_len, &meta[i], true);
        if (status != SATORI_SEMANTIC_OK) {
            set_session_error(s, status == SATORI_SEMANTIC_ERR_RESOURCE_LIMIT_EXCEEDED
                ? "Resource limit exceeded while extracting C++ definitions"
                : "Out of memory extracting C++ definitions");
            goto cleanup;
        }
        status = cpp_collect_includes(s, meta, i, root);
        if (status != SATORI_SEMANTIC_OK) goto cleanup;
        satori_retain_or_free_tree(&trees[i], sf->source_len, &retained_bytes);
    }

    {
        CBMTypeRegistry *registry = cbm_c_build_cross_registry(&s->arena, defs.items, (int)defs.count);
        if (!registry) {
            set_session_error(s, "Out of memory building C++ semantic registry");
            status = SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
            goto cleanup;
        }
        uint64_t total_call_sites = 0;
        batch.session = s;
        batch.trees = trees;
        batch.parser = parser;
        batch.language = ts_parser_language(parser);
        batch.locations = &def_locs;
        batch.meta = meta;
        batch.walk = walk_cpp;
        batch.registry = registry;
        for (uint32_t i = 0; i < s->source_count; i++) {
            FileWalk *file = walk_file(&batch, i);
            if ((status = file->status) != SATORI_SEMANTIC_OK) goto cleanup;
            CBMResolvedCallArray resolved = file->calls;
            if (resolved.count < 0 ||
                (uint64_t)resolved.count > SATORI_MAX_CALL_SITES - total_call_sites) {
                set_session_error(s, "Resource limit exceeded: max C++ call sites exceeded");
                status = SATORI_SEMANTIC_ERR_RESOURCE_LIMIT_EXCEEDED;
                goto cleanup;
            }
            total_call_sites += (uint64_t)resolved.count;
            SatoriCppVisibility visibility = {
                meta, closure,
                cpp_include_closure(meta, i, s->source_count, visited, closure)
            };
            status = append_semantic_results_with_visibility(s, &s->sources[i], "", NULL,
                                                                  &resolved, &def_locs, &meta[i].exclusions, &visibility);
            if (status != SATORI_SEMANTIC_OK) goto cleanup;
        }
    }

cleanup:
    release_walks(&batch);
    if (trees) {
        for (uint32_t i = 0; i < s->source_count; i++) {
            if (trees[i]) ts_tree_delete(trees[i]);
        }
    }
    free(trees);
    if (meta) {
        for (uint32_t i = 0; i < s->source_count; i++) {
            free(meta[i].exclusions.excluded);
            free(meta[i].includes);
            free(meta[i].declarations);
        }
    }
    free(meta);
    free(visited);
    free(closure);
    free(defs.items);
    free(def_locs.items);
    if (parser) ts_parser_delete(parser);
    return status;
}

typedef struct {
    const char *root;
    const char *crate_name;
    CBMCargoManifest manifest;
} SatoriRustCrate;

typedef struct {
    SatoriRustCrate *items;
    uint32_t count;
} SatoriRustCrateTable;

typedef struct {
    const SatoriRustCrate *crate;
    const char *module_qn;
    bool eligible;
} SatoriRustSourceMeta;

static const char *rust_normalize_crate_name(CBMArena *arena, const char *name) {
    if (!arena || !name || !name[0]) return NULL;
    size_t len = strlen(name);
    char *out = (char *)cbm_arena_alloc(arena, len + 1);
    if (!out) return NULL;
    for (size_t i = 0; i < len; i++) out[i] = name[i] == '-' ? '_' : name[i];
    out[len] = '\0';
    return out;
}

static int rust_build_crate_table(CBMArena *arena, const SatoriAuxiliaryFile *auxiliaries,
                                  uint32_t aux_count, SatoriRustCrateTable *out) {
    if (!arena || !out) return SATORI_SEMANTIC_ERR_INVALID_ARGUMENT;
    memset(out, 0, sizeof(*out));
    if (!auxiliaries || aux_count == 0) return SATORI_SEMANTIC_OK;
    out->items = (SatoriRustCrate *)calloc(aux_count, sizeof(SatoriRustCrate));
    if (!out->items) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
    for (uint32_t i = 0; i < aux_count; i++) {
        const SatoriAuxiliaryFile *aux = &auxiliaries[i];
        if (!aux->path || !aux->source || !aux->role || strcmp(aux->role, "manifest") != 0) continue;
        const char *base = strrchr(aux->path, '/');
        base = base ? base + 1 : aux->path;
        if (strcmp(base, "Cargo.toml") != 0) continue;
        const char *normalized_path = go_normalize_relative_path(arena, aux->path);
        if (!normalized_path) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        const char *root = go_dirname(arena, normalized_path);
        if (!root) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        CBMCargoManifest manifest;
        memset(&manifest, 0, sizeof(manifest));
        cbm_cargo_parse(arena, aux->source, (int)aux->source_len, &manifest);
        if (!manifest.package_name || !manifest.package_name[0]) continue;
        const char *crate_name = rust_normalize_crate_name(arena, manifest.package_name);
        if (!crate_name) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        for (uint32_t j = 0; j < out->count; j++) {
            if (strcmp(out->items[j].root, root) != 0) continue;
            if (strcmp(out->items[j].crate_name, crate_name) != 0) {
                return SATORI_SEMANTIC_ERR_RESOLVE_FAILED;
            }
            crate_name = NULL;
            break;
        }
        if (!crate_name) continue;
        out->items[out->count].root = root;
        out->items[out->count].crate_name = crate_name;
        out->items[out->count].manifest = manifest;
        out->count++;
    }
    return SATORI_SEMANTIC_OK;
}

static const SatoriRustCrate *rust_find_nearest_crate(const SatoriRustCrateTable *crates,
                                                       const char *source_path) {
    if (!crates || !source_path) return NULL;
    const SatoriRustCrate *best = NULL;
    size_t best_len = 0;
    for (uint32_t i = 0; i < crates->count; i++) {
        const SatoriRustCrate *candidate = &crates->items[i];
        if (!go_path_is_under_root(source_path, candidate->root)) continue;
        size_t root_len = strlen(candidate->root);
        if (!best || root_len > best_len) {
            best = candidate;
            best_len = root_len;
        }
    }
    return best;
}

static const char *rust_source_module_qn(CBMArena *arena, const SatoriRustCrate *crate,
                                         const char *normalized_path) {
    if (!arena || !crate || !normalized_path) return NULL;
    const char *relative = normalized_path;
    if (crate->root[0]) {
        size_t root_len = strlen(crate->root);
        if (strncmp(normalized_path, crate->root, root_len) != 0 || normalized_path[root_len] != '/') {
            return NULL;
        }
        relative = normalized_path + root_len + 1;
    }
    const char *crate_root = cbm_arena_sprintf(arena, "@rust.%s", crate->crate_name);
    if (!crate_root) return NULL;

    const char *prefix = NULL;
    if (strncmp(relative, "src/", 4) == 0) {
        relative += 4;
        prefix = crate_root;
    } else if (strncmp(relative, "tests/", 6) == 0) {
        relative += 6;
        prefix = cbm_arena_sprintf(arena, "%s.tests", crate_root);
        if (!prefix) return NULL;
    } else {
        return NULL;
    }

    size_t len = strlen(relative);
    if (len < 3 || strcmp(relative + len - 3, ".rs") != 0) return NULL;
    char *module = cbm_arena_strndup(arena, relative, len - 3);
    if (!module) return NULL;
    if (prefix == crate_root && (strcmp(module, "lib") == 0 || strcmp(module, "main") == 0)) {
        return crate_root;
    }
    size_t module_len = strlen(module);
    if (module_len >= 4 && strcmp(module + module_len - 4, "/mod") == 0) {
        module[module_len - 4] = '\0';
    }
    for (char *p = module; *p; p++) if (*p == '/') *p = '.';
    return module[0] ? cbm_arena_sprintf(arena, "%s.%s", prefix, module) : prefix;
}

static const char *rust_normalize_path(CBMArena *arena, const char *text) {
    if (!arena || !text) return NULL;
    size_t len = strlen(text);
    char *out = (char *)cbm_arena_alloc(arena, len + 1);
    if (!out) return NULL;
    size_t w = 0;
    for (size_t i = 0; i < len; i++) {
        if (text[i] == ':' && i + 1 < len && text[i + 1] == ':') {
            out[w++] = '.';
            i++;
        } else if (text[i] != ' ' && text[i] != '\t' && text[i] != '\r' && text[i] != '\n' && text[i] != '&') {
            out[w++] = text[i];
        }
    }
    out[w] = '\0';
    return out;
}

static bool rust_is_type_item(const char *kind) {
    return kind && (
        strcmp(kind, "struct_item") == 0 || strcmp(kind, "enum_item") == 0 ||
        strcmp(kind, "trait_item") == 0 || strcmp(kind, "union_item") == 0 ||
        strcmp(kind, "type_item") == 0
    );
}

static const char *rust_type_label(const char *kind) {
    if (!kind) return "Type";
    if (strcmp(kind, "struct_item") == 0 || strcmp(kind, "union_item") == 0) return "Struct";
    if (strcmp(kind, "enum_item") == 0) return "Enum";
    if (strcmp(kind, "trait_item") == 0) return "Trait";
    return "Type";
}

static int rust_collect_definitions(CBMArena *arena, SatoriLspDefArray *defs,
                                    SatoriDefLocArray *def_locs, TSNode node,
                                    const char *source, const char *module_qn,
                                    const char *owner_qn, const char *trait_qn,
                                    const char *file_path, uint32_t file_path_len) {
    if (!arena || !defs || !def_locs || ts_node_is_null(node) || !source || !module_qn || !file_path) {
        return SATORI_SEMANTIC_ERR_INVALID_ARGUMENT;
    }
    const char *kind = ts_node_type(node);
    if (strcmp(kind, "mod_item") == 0) {
        TSNode name_node = ts_node_child_by_field_name(node, "name", 4);
        TSNode body = ts_node_child_by_field_name(node, "body", 4);
        if (ts_node_is_null(name_node) || ts_node_is_null(body)) return SATORI_SEMANTIC_OK;
        char *name = cbm_node_text(arena, name_node, source);
        if (!name) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        const char *next_module = cpp_join_scope(arena, module_qn, name);
        if (!next_module) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        uint32_t count = ts_node_named_child_count(body);
        for (uint32_t i = 0; i < count; i++) {
            int status = rust_collect_definitions(arena, defs, def_locs,
                                                  ts_node_named_child(body, i), source,
                                                  next_module, NULL, NULL,
                                                  file_path, file_path_len);
            if (status != SATORI_SEMANTIC_OK) return status;
        }
        return SATORI_SEMANTIC_OK;
    }

    if (strcmp(kind, "impl_item") == 0) {
        TSNode type_node = ts_node_child_by_field_name(node, "type", 4);
        TSNode impl_trait_node = ts_node_child_by_field_name(node, "trait", 5);
        TSNode body = ts_node_child_by_field_name(node, "body", 4);
        if (ts_node_is_null(type_node) || ts_node_is_null(body)) return SATORI_SEMANTIC_OK;
        char *raw_type = cbm_node_text(arena, type_node, source);
        if (!raw_type) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        const char *normalized_type = rust_normalize_path(arena, raw_type);
        if (!normalized_type) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        const char *receiver = strchr(normalized_type, '.')
            ? normalized_type
            : cpp_join_scope(arena, module_qn, normalized_type);
        if (!receiver) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        const char *impl_trait = NULL;
        if (!ts_node_is_null(impl_trait_node)) {
            char *raw_trait = cbm_node_text(arena, impl_trait_node, source);
            if (!raw_trait) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
            const char *normalized_trait = rust_normalize_path(arena, raw_trait);
            if (!normalized_trait) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
            impl_trait = strchr(normalized_trait, '.')
                ? normalized_trait
                : cpp_join_scope(arena, module_qn, normalized_trait);
            if (!impl_trait) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        }
        uint32_t count = ts_node_named_child_count(body);
        for (uint32_t i = 0; i < count; i++) {
            int status = rust_collect_definitions(arena, defs, def_locs,
                                                  ts_node_named_child(body, i), source,
                                                  module_qn, receiver, impl_trait,
                                                  file_path, file_path_len);
            if (status != SATORI_SEMANTIC_OK) return status;
        }
        return SATORI_SEMANTIC_OK;
    }

    if (rust_is_type_item(kind)) {
        TSNode name_node = ts_node_child_by_field_name(node, "name", 4);
        if (ts_node_is_null(name_node)) return SATORI_SEMANTIC_OK;
        char *name = cbm_node_text(arena, name_node, source);
        if (!name) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        const char *type_qn = cpp_join_scope(arena, module_qn, name);
        if (!type_qn) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        CBMLSPDef def;
        memset(&def, 0, sizeof(def));
        def.qualified_name = type_qn;
        def.short_name = name;
        def.label = rust_type_label(kind);
        def.def_module_qn = module_qn;
        def.is_interface = strcmp(def.label, "Trait") == 0;
        def.lang = CBM_LANG_RUST;
        int status = lsp_defs_push(defs, def);
        if (status != SATORI_SEMANTIC_OK) return status;
        status = def_locs_add(def_locs, type_qn, file_path, file_path_len,
                              ts_node_start_byte(node), ts_node_end_byte(node),
                              module_qn, NULL, SATORI_TARGET_NONE);
        if (status != SATORI_SEMANTIC_OK) return status;
        if (strcmp(kind, "trait_item") == 0) {
            TSNode body = ts_node_child_by_field_name(node, "body", 4);
            if (!ts_node_is_null(body)) {
                uint32_t count = ts_node_named_child_count(body);
                for (uint32_t i = 0; i < count; i++) {
                    status = rust_collect_definitions(arena, defs, def_locs,
                                                      ts_node_named_child(body, i), source,
                                                      module_qn, type_qn, type_qn,
                                                      file_path, file_path_len);
                    if (status != SATORI_SEMANTIC_OK) return status;
                }
            }
        }
        return SATORI_SEMANTIC_OK;
    }

    if (strcmp(kind, "function_item") == 0 || strcmp(kind, "function_signature_item") == 0) {
        TSNode name_node = ts_node_child_by_field_name(node, "name", 4);
        if (ts_node_is_null(name_node)) return SATORI_SEMANTIC_OK;
        char *name = cbm_node_text(arena, name_node, source);
        if (!name) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        const char *scope = owner_qn && owner_qn[0] ? owner_qn : module_qn;
        const char *function_qn = cpp_join_scope(arena, scope, name);
        if (!function_qn) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        TSNode params = ts_node_child_by_field_name(node, "parameters", 10);
        int param_count = ts_node_is_null(params) ? 0 : (int)ts_node_named_child_count(params);
        const char **signature_params = unknown_signature_params(arena, param_count);
        if (param_count > 0 && !signature_params) return SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        CBMLSPDef def;
        memset(&def, 0, sizeof(def));
        def.qualified_name = function_qn;
        def.short_name = name;
        def.label = owner_qn && owner_qn[0] ? "Method" : "Function";
        def.receiver_type = owner_qn;
        def.def_module_qn = module_qn;
        def.signature_param_types = signature_params;
        def.signature_param_count = param_count;
        def.trait_qn = trait_qn;
        def.is_abstract = strcmp(kind, "function_signature_item") == 0;
        def.lang = CBM_LANG_RUST;
        int status = lsp_defs_push(defs, def);
        if (status != SATORI_SEMANTIC_OK) return status;
        return def_locs_add(def_locs, function_qn, file_path, file_path_len,
                            ts_node_start_byte(node), ts_node_end_byte(node),
                            module_qn, NULL,
                            owner_qn && owner_qn[0] ? SATORI_TARGET_METHOD : SATORI_TARGET_FUNCTION);
    }

    uint32_t count = ts_node_named_child_count(node);
    for (uint32_t i = 0; i < count; i++) {
        int status = rust_collect_definitions(arena, defs, def_locs,
                                              ts_node_named_child(node, i), source,
                                              module_qn, owner_qn, trait_qn,
                                              file_path, file_path_len);
        if (status != SATORI_SEMANTIC_OK) return status;
    }
    return SATORI_SEMANTIC_OK;
}

static void walk_rust(WalkBatch *batch, uint32_t i, FileWalk *file, TSParser *parser) {
    SatoriSession *s = batch->session;
    TSTree **trees = batch->trees;
    SatoriRustSourceMeta *meta = batch->meta;
    if (!meta[i].eligible) return;
    CBMTypeRegistry *registry = batch->registry;
    if (!satori_retained_or_parsed_tree(parser, &trees[i], &s->sources[i])) {
        file->status = SATORI_SEMANTIC_ERR_PARSE_FAILED;
        return;
    }
    cbm_run_rust_lsp_cross_with_registry(&file->arena, s->sources[i].source,
                                         (int)s->sources[i].source_len,
                                         meta[i].module_qn, registry,
                                         NULL, NULL, 0, trees[i],
                                         meta[i].crate ? &meta[i].crate->manifest : NULL,
                                         &file->calls, NULL);
    ts_tree_delete(trees[i]);
    trees[i] = NULL;
}

static int resolve_rust_project(SatoriSession *s) {
    int status = SATORI_SEMANTIC_OK;
    TSParser *parser = NULL;
    WalkBatch batch = {0};
    TSTree **trees = NULL;
    SatoriRustSourceMeta *meta = NULL;
    uint64_t retained_bytes = 0;
    SatoriRustCrateTable crates;
    SatoriLspDefArray defs;
    SatoriDefLocArray def_locs;
    memset(&crates, 0, sizeof(crates));
    memset(&defs, 0, sizeof(defs));
    memset(&def_locs, 0, sizeof(def_locs));

    status = rust_build_crate_table(&s->arena, s->auxiliaries, s->aux_count, &crates);
    if (status != SATORI_SEMANTIC_OK) {
        set_session_error(s, status == SATORI_SEMANTIC_ERR_OUT_OF_MEMORY
            ? "Out of memory building Rust Cargo ownership table"
            : "Conflicting Rust Cargo package ownership");
        goto cleanup;
    }
    parser = ts_parser_new();
    if (!parser || !ts_parser_set_language(parser, tree_sitter_rust())) {
        set_session_error(s, "Failed to configure Rust Tree-sitter parser");
        status = SATORI_SEMANTIC_ERR_PARSE_FAILED;
        goto cleanup;
    }
    trees = (TSTree **)calloc(s->source_count, sizeof(TSTree *));
    meta = (SatoriRustSourceMeta *)calloc(s->source_count, sizeof(SatoriRustSourceMeta));
    if (!trees || !meta) {
        set_session_error(s, "Out of memory allocating Rust semantic project state");
        status = SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        goto cleanup;
    }

    for (uint32_t i = 0; i < s->source_count; i++) {
        const SatoriSourceFile *sf = &s->sources[i];
        trees[i] = satori_parse_source(parser, sf);
        if (!trees[i]) {
            set_session_error(s, "Rust Tree-sitter parser failed to parse source file");
            status = SATORI_SEMANTIC_ERR_PARSE_FAILED;
            goto cleanup;
        }
        const char *normalized_path = go_normalize_relative_path(&s->arena, sf->path);
        if (!normalized_path) {
            set_session_error(s, "Out of memory deriving Rust source identity");
            status = SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
            goto cleanup;
        }
        meta[i].crate = rust_find_nearest_crate(&crates, normalized_path);
        meta[i].module_qn = meta[i].crate
            ? rust_source_module_qn(&s->arena, meta[i].crate, normalized_path)
            : NULL;
        TSNode root = ts_tree_root_node(trees[i]);
        bool has_crate = meta[i].crate && meta[i].module_qn;
        bool has_error = ts_node_has_error(root);
        /* Non-test cfg-gated code is real code in some build configuration,
         * so it is modeled as written; alternate variants share one qualified
         * name. Exact cfg(test) sites are suppressed in rust_lsp.c. */
        meta[i].eligible = has_crate && !has_error;
        if (!meta[i].eligible) {
            ts_tree_delete(trees[i]);
            trees[i] = NULL;
            const char *reason = !has_crate ? "no owning crate" : "parse error";
            status = append_unmodeled_source_diagnostic(s, sf, reason);
            if (status != SATORI_SEMANTIC_OK) goto cleanup;
            continue;
        }
        status = rust_collect_definitions(&s->arena, &defs, &def_locs, root, sf->source,
                                          meta[i].module_qn, NULL, NULL,
                                          sf->path, sf->path_len);
        if (status != SATORI_SEMANTIC_OK) {
            set_session_error(s, status == SATORI_SEMANTIC_ERR_RESOURCE_LIMIT_EXCEEDED
                ? "Resource limit exceeded while extracting Rust definitions"
                : "Out of memory extracting Rust definitions");
            goto cleanup;
        }
        satori_retain_or_free_tree(&trees[i], sf->source_len, &retained_bytes);
    }

    {
        CBMTypeRegistry *registry = cbm_rust_build_cross_registry(&s->arena, defs.items, (int)defs.count);
        if (!registry) {
            set_session_error(s, "Out of memory building Rust semantic registry");
            status = SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
            goto cleanup;
        }
        uint64_t total_call_sites = 0;
        batch.session = s;
        batch.trees = trees;
        batch.parser = parser;
        batch.language = ts_parser_language(parser);
        batch.locations = &def_locs;
        batch.meta = meta;
        batch.walk = walk_rust;
        batch.registry = registry;
        for (uint32_t i = 0; i < s->source_count; i++) {
            FileWalk *file = walk_file(&batch, i);
            if ((status = file->status) != SATORI_SEMANTIC_OK) goto cleanup;
            if (!meta[i].eligible) continue;
            CBMResolvedCallArray resolved = file->calls;
            if (resolved.count < 0 ||
                (uint64_t)resolved.count > SATORI_MAX_CALL_SITES - total_call_sites) {
                set_session_error(s, "Resource limit exceeded: max Rust call sites exceeded");
                status = SATORI_SEMANTIC_ERR_RESOURCE_LIMIT_EXCEEDED;
                goto cleanup;
            }
            total_call_sites += (uint64_t)resolved.count;
            status = append_semantic_results(s, &s->sources[i], meta[i].module_qn,
                                             NULL, &resolved, &def_locs);
            if (status != SATORI_SEMANTIC_OK) goto cleanup;
        }
    }

cleanup:
    release_walks(&batch);
    if (trees) {
        for (uint32_t i = 0; i < s->source_count; i++) {
            if (trees[i]) ts_tree_delete(trees[i]);
        }
    }
    free(trees);
    free(meta);
    free(crates.items);
    free(defs.items);
    free(def_locs.items);
    if (parser) ts_parser_delete(parser);
    return status;
}

#ifdef SATORI_NATIVE
typedef struct {
    SatoriSession *session;
    const TSLanguage *language;
    atomic_uint next;
    uint32_t count;
} SatoriParseBatch;

static void *prepare_batch(void *arg) {
    SatoriParseBatch *batch = arg;
    TSParser *parser = ts_parser_new();
    if (parser && ts_parser_set_language(parser, batch->language)) {
        for (;;) {
            uint32_t i = atomic_fetch_add(&batch->next, 1);
            if (i >= batch->count) break;
            TSTree *tree = satori_parse_source(parser, &batch->session->sources[i]);
            if (tree) ts_tree_delete(tree);
        }
    }
    if (parser) ts_parser_delete(parser);
    return NULL;
}
#endif

int satori_semantic_prepare(SatoriSemanticHandle handle) {
    SatoriSession *s = find_session(handle);
    if (!s) {
        set_global_error("Handle not found in prepare");
        return SATORI_SEMANTIC_ERR_HANDLE_NOT_FOUND;
    }

    const TSLanguage *language = NULL;
    if (strcmp(s->language, "go") == 0) language = tree_sitter_go();
    else if (strcmp(s->language, "java") == 0) language = tree_sitter_java();
    else if (strcmp(s->language, "csharp") == 0) language = tree_sitter_c_sharp();
    else if (strcmp(s->language, "cpp") == 0) language = tree_sitter_cpp();
    else if (strcmp(s->language, "rust") == 0) language = tree_sitter_rust();
    else if (strcmp(s->language, "kotlin") == 0) language = tree_sitter_kotlin();
    else if (strcmp(s->language, "php") == 0) language = tree_sitter_php_only();

#ifdef SATORI_NATIVE
    /* Only warm a corpus that fits. Resolution checks every cache miss itself. */
    if (s->source_count >= 4) {
        SatoriParseBatch batch = {s, language, 0, 0};
        uint64_t bytes = 0;
        while (batch.count < s->source_count) {
            bytes += s->sources[batch.count].source_len;
            if (bytes > SATORI_TREE_CACHE_BYTES) break;
            batch.count++;
        }
        pthread_t workers[3];
        int started = 0;
        while (started < 3 && !pthread_create(&workers[started], NULL, prepare_batch, &batch)) started++;
        prepare_batch(&batch);
        for (int i = 0; i < started; i++) pthread_join(workers[i], NULL);
    }
    return SATORI_SEMANTIC_OK;
#endif
    TSParser *parser = ts_parser_new();
    if (!parser || !language || !ts_parser_set_language(parser, language)) {
        set_session_error(s, "Failed to configure Tree-sitter parser for preparation");
        if (parser) ts_parser_delete(parser);
        return SATORI_SEMANTIC_ERR_PARSE_FAILED;
    }
    for (uint32_t i = 0; i < s->source_count; i++) {
        TSTree *tree = satori_parse_source(parser, &s->sources[i]);
        if (!tree) {
            set_session_error(s, "Tree-sitter parser failed to parse source file during preparation");
            ts_parser_delete(parser);
            return SATORI_SEMANTIC_ERR_PARSE_FAILED;
        }
        ts_tree_delete(tree);
    }
    ts_parser_delete(parser);
    return SATORI_SEMANTIC_OK;
}

static void walk_go(WalkBatch *batch, uint32_t i, FileWalk *file, TSParser *parser) {
    SatoriSession *s = batch->session;
    TSTree **trees = batch->trees;
    SatoriGoSourceMeta *meta = batch->meta;
    if (!meta[i].calls_eligible) return;
    SatoriSourceFile *sf = &s->sources[i];
    if (!satori_retained_or_parsed_tree(parser, &trees[i], &s->sources[i])) {
        file->status = SATORI_SEMANTIC_ERR_PARSE_FAILED;
        return;
    }
    TSNode root = ts_tree_root_node(trees[i]);
    CBMResolvedCallArray resolved_calls;
    memset(&file->calls, 0, sizeof(resolved_calls));

    GoLSPContext ctx;
    go_lsp_init(&ctx, &file->arena, sf->source, sf->source_len, batch->registry,
                meta[i].package_qn, &file->calls);
    file->status = extract_ast_imports(&ctx, root, sf->source, batch->packages);
    if (file->status) {
        if (file->status == SATORI_SEMANTIC_ERR_OUT_OF_MEMORY)
            file->error_detail = "Out of memory extracting Go imports";
        return;
    }
    go_lsp_process_file(&ctx, root);

    ts_tree_delete(trees[i]);
    trees[i] = NULL;
}

int satori_semantic_resolve(SatoriSemanticHandle handle) {
    SatoriSession *s = find_session(handle);
    if (!s) {
        set_global_error("Handle not found in resolve");
        return SATORI_SEMANTIC_ERR_HANDLE_NOT_FOUND;
    }

    /* Reset previous results, diagnostics, and string table */
    free(s->results);
    s->results = NULL;
    s->result_count = 0;
    s->result_cap = 0;

    free(s->diagnostics);
    s->diagnostics = NULL;
    s->diagnostic_count = 0;
    s->diagnostic_cap = 0;

    str_table_reset(&s->str_table);

    cbm_arena_destroy(&s->arena);
    cbm_arena_init(&s->arena);

    if (s->source_count == 0) {
        return SATORI_SEMANTIC_OK;
    }
    if (strcmp(s->language, "java") == 0) {
        return resolve_java_project(s);
    }
    if (strcmp(s->language, "csharp") == 0) {
        return resolve_csharp_project(s);
    }
    if (strcmp(s->language, "cpp") == 0) {
        return resolve_cpp_project(s);
    }
    if (strcmp(s->language, "rust") == 0) {
        return resolve_rust_project(s);
    }
    if (strcmp(s->language, "kotlin") == 0) {
        return resolve_scoped_project(s, SATORI_SCOPED_KOTLIN);
    }
    if (strcmp(s->language, "php") == 0) {
        return resolve_scoped_project(s, SATORI_SCOPED_PHP);
    }

    int status = SATORI_SEMANTIC_OK;
    WalkBatch batch = {0};
    TSTree **trees = NULL;
    TSParser *parser = NULL;
    SatoriGoSourceMeta *source_meta = NULL;
    uint64_t retained_bytes = 0;
    SatoriGoModuleTable modules;
    SatoriGoPackageTable packages;
    SatoriDefLocArray def_locs;
    memset(&modules, 0, sizeof(modules));
    memset(&packages, 0, sizeof(packages));
    memset(&def_locs, 0, sizeof(def_locs));
    uint64_t total_call_sites = 0;

    CBMTypeRegistry reg;
    cbm_registry_init(&reg, &s->arena);
    cbm_go_stdlib_register(&reg, &s->arena);

    parser = ts_parser_new();
    if (!parser) {
        set_session_error(s, "Failed to create Tree-sitter parser");
        status = SATORI_SEMANTIC_ERR_PARSE_FAILED;
        goto cleanup;
    }
    ts_parser_set_language(parser, tree_sitter_go());

    trees = (TSTree **)calloc(s->source_count, sizeof(TSTree *));
    source_meta = (SatoriGoSourceMeta *)calloc(s->source_count, sizeof(SatoriGoSourceMeta));
    if (!trees || !source_meta) {
        set_session_error(s, "Out of memory allocating Go semantic project state");
        status = SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
        goto cleanup;
    }

    status = go_build_module_table(&s->arena, s->auxiliaries, s->aux_count, &modules);
    if (status != SATORI_SEMANTIC_OK) {
        if (status == SATORI_SEMANTIC_ERR_OUT_OF_MEMORY) {
            set_session_error(s, "Out of memory building Go module table");
        } else {
            set_session_error(s, "Malformed or conflicting Go module metadata");
        }
        goto cleanup;
    }

    // Phase 1: Parse sources and establish deterministic module/package/build identity.
    for (uint32_t i = 0; i < s->source_count; i++) {
        SatoriSourceFile *sf = &s->sources[i];
        trees[i] = satori_parse_source(parser, sf);
        if (!trees[i]) {
            set_session_error(s, "Tree-sitter parser failed to parse source file");
            status = SATORI_SEMANTIC_ERR_PARSE_FAILED;
            goto cleanup;
        }

        SatoriGoSourceMeta *meta = &source_meta[i];
        meta->normalized_path = go_normalize_relative_path(&s->arena, sf->path);
        if (!meta->normalized_path) {
            set_session_error(s, "Out of memory normalizing Go source path");
            status = SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
            goto cleanup;
        }
        meta->source_dir = go_dirname(&s->arena, meta->normalized_path);
        if (!meta->source_dir) {
            set_session_error(s, "Out of memory deriving Go source directory");
            status = SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
            goto cleanup;
        }
        meta->module = go_find_nearest_module(&modules, meta->normalized_path);

        TSNode root = ts_tree_root_node(trees[i]);
        status = extract_package_name(&s->arena, root, sf->source, &meta->declared_package_name);
        if (status != SATORI_SEMANTIC_OK) {
            set_session_error(s, "Out of memory extracting Go package name");
            goto cleanup;
        }

        if (meta->module) {
            meta->import_path = go_compute_import_path(&s->arena, meta->module, meta->source_dir);
            meta->package_qn = meta->import_path;
        } else {
            meta->import_path = NULL;
            meta->package_qn = go_compute_local_package_qn(&s->arena, meta->source_dir);
        }
        if (!meta->package_qn) {
            set_session_error(s, "Out of memory computing Go package identity");
            status = SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
            goto cleanup;
        }

        size_t normalized_len = strlen(meta->normalized_path);
        bool is_test_file = normalized_len >= 8 &&
            strcmp(meta->normalized_path + normalized_len - 8, "_test.go") == 0;
        bool build_context_eligible =
            !go_filename_has_build_constraint(meta->normalized_path) &&
            !go_has_explicit_build_constraint(sf->source) &&
            !go_ast_imports_c(root, sf->source);
        meta->test_source = is_test_file;
        meta->definitions_eligible = build_context_eligible && !is_test_file;
        meta->calls_eligible = build_context_eligible;
        if (!meta->calls_eligible) {
            ts_tree_delete(trees[i]);
            trees[i] = NULL;
            continue;
        }

        // Production definitions use only this file's phase-1 identity (the
        // test-package pass below changes test files only), so they register
        // here and a tree past the retention budget can go before phase 3.
        if (meta->definitions_eligible) {
            status = extract_ast_definitions(&s->arena, &reg, &def_locs, root, sf->source,
                                             meta->package_qn, meta->import_path,
                                             sf->path, sf->path_len);
            if (status != SATORI_SEMANTIC_OK) {
                if (status == SATORI_SEMANTIC_ERR_RESOURCE_LIMIT_EXCEEDED) {
                    set_session_error(s, "Resource limit exceeded: max definitions exceeded");
                } else {
                    set_session_error(s, "Out of memory recording AST definitions");
                }
                goto cleanup;
            }
        }
        satori_retain_or_free_tree(&trees[i], sf->source_len, &retained_bytes);
    }

    status = go_build_package_table(source_meta, s->source_count, &packages, source_meta);
    if (status != SATORI_SEMANTIC_OK) {
        set_session_error(s, "Out of memory building Go package table");
        goto cleanup;
    }

    // Test files may call production definitions but never register authoritative targets.
    // Same-package tests share the proven production package identity; external test packages
    // get an isolated local identity and can reach production only through explicit imports.
    for (uint32_t i = 0; i < s->source_count; i++) {
        SatoriGoSourceMeta *meta = &source_meta[i];
        if (!meta->test_source || !meta->calls_eligible) continue;
        const SatoriGoPackage *production_package = NULL;
        SatoriGoPackageLookupState lookup = go_find_same_source_package(&packages, meta, &production_package);
        if (lookup == SATORI_GO_PACKAGE_LOOKUP_AMBIGUOUS) {
            meta->calls_eligible = false;
            continue;
        }
        if (lookup == SATORI_GO_PACKAGE_LOOKUP_UNIQUE) {
            meta->package_qn = production_package->package_qn;
        } else {
            meta->package_qn = go_compute_test_package_qn(&s->arena, meta);
            if (!meta->package_qn) {
                set_session_error(s, "Out of memory computing Go test package identity");
                status = SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
                goto cleanup;
            }
        }
    }

    /* Index Go type QNs before populating struct fields, embeds, and aliases so
     * go_find_mutable_type and go_parse_type_node stay O(1) instead of Θ(N²). */
    CBMArena go_type_idx_arena;
    cbm_arena_init_lazy(&go_type_idx_arena, 4096);
    cbm_registry_index_types_into(&reg, &go_type_idx_arena);

    for (uint32_t i = 0; i < s->source_count; i++) {
        if (!source_meta[i].definitions_eligible) continue;
        SatoriSourceFile *sf = &s->sources[i];
        bool had_tree = trees[i] != NULL;
        if (!satori_retained_or_parsed_tree(parser, &trees[i], sf)) {
            cbm_arena_destroy(&go_type_idx_arena);
            set_session_error(s, "Tree-sitter parser failed to parse source file");
            status = SATORI_SEMANTIC_ERR_PARSE_FAILED;
            goto cleanup;
        }
        status = go_populate_file_types_and_values(&s->arena, &reg, &packages,
                                                   source_meta[i].package_qn, sf->source,
                                                   sf->source_len, ts_tree_root_node(trees[i]));
        if (!had_tree && trees[i]) {
            ts_tree_delete(trees[i]);
            trees[i] = NULL;
        }
        if (status != SATORI_SEMANTIC_OK) {
            cbm_arena_destroy(&go_type_idx_arena);
            set_session_error(s, "Out of memory populating Go struct embeds and values");
            goto cleanup;
        }
    }

    reg.type_qn_buckets = NULL;
    reg.type_qn_entries = NULL;
    reg.type_qn_bucket_count = 0;
    reg.type_qn_entry_count = 0;
    reg.type_short_buckets = NULL;
    reg.type_short_entries = NULL;
    reg.type_short_bucket_count = 0;
    reg.type_short_entry_count = 0;
    cbm_arena_destroy(&go_type_idx_arena);

    cbm_registry_finalize(&reg);

    // Phase 3: Resolve calls only from authoritative files against the authoritative registry.
    batch.session = s;
    batch.trees = trees;
    batch.parser = parser;
    batch.language = ts_parser_language(parser);
    batch.locations = &def_locs;
    batch.meta = source_meta;
    batch.walk = walk_go;
    batch.packages = &packages;
    batch.registry = &reg;
    for (uint32_t i = 0; i < s->source_count; i++) {
        FileWalk *file = walk_file(&batch, i);
        if ((status = file->status) != SATORI_SEMANTIC_OK) goto cleanup;
        if (!source_meta[i].calls_eligible) continue;
        SatoriSourceFile *sf = &s->sources[i];
        CBMResolvedCallArray resolved_calls = file->calls;
        if (resolved_calls.count < 0 ||
            (uint64_t)resolved_calls.count > SATORI_MAX_CALL_SITES - total_call_sites) {
            set_session_error(s, "Resource limit exceeded: max call sites exceeded");
            status = SATORI_SEMANTIC_ERR_RESOURCE_LIMIT_EXCEEDED;
            goto cleanup;
        }
        total_call_sites += (uint64_t)resolved_calls.count;

        if (resolved_calls.count > 0) {
            if ((uint32_t)resolved_calls.count > SATORI_MAX_RESULTS - s->result_count) {
                set_session_error(s, "Resource limit exceeded: max results exceeded");
                status = SATORI_SEMANTIC_ERR_RESOURCE_LIMIT_EXCEEDED;
                goto cleanup;
            }
            uint32_t needed = s->result_count + (uint32_t)resolved_calls.count;

            if (needed > s->result_cap) {
                uint32_t new_cap = s->result_cap == 0 ? 64 : s->result_cap * 2;
                if (new_cap > SATORI_MAX_RESULTS) new_cap = SATORI_MAX_RESULTS;
                while (new_cap < needed && new_cap < SATORI_MAX_RESULTS) {
                    uint32_t doubled = new_cap * 2;
                    new_cap = doubled > SATORI_MAX_RESULTS ? SATORI_MAX_RESULTS : doubled;
                }
                SatoriSemanticResultV1 *new_res = (SatoriSemanticResultV1 *)realloc(
                    s->results, new_cap * sizeof(SatoriSemanticResultV1));
                if (!new_res) {
                    set_session_error(s, "Out of memory allocating results");
                    status = SATORI_SEMANTIC_ERR_OUT_OF_MEMORY;
                    goto cleanup;
                }
                s->results = new_res;
                s->result_cap = new_cap;
            }

            uint32_t src_path_len = 0;
            uint32_t src_path_off = 0;
            if (!str_table_intern_checked(&s->str_table, sf->path, sf->path_len, &src_path_off, &src_path_len)) {
                set_session_error(s, "String table resource limit exceeded");
                status = SATORI_SEMANTIC_ERR_RESOURCE_LIMIT_EXCEEDED;
                goto cleanup;
            }

            for (int r = 0; r < resolved_calls.count; r++) {
                CBMResolvedCall *rc = &resolved_calls.items[r];
                if (rc->confidence == 0.0f || (rc->strategy && strcmp(rc->strategy, "lsp_unresolved") == 0)) {
                    continue;
                }

                SatoriSemanticResultV1 *dst = &s->results[s->result_count++];
                memset(dst, 0, sizeof(SatoriSemanticResultV1));

                dst->source_file_offset = src_path_off;
                dst->source_file_length = src_path_len;
                dst->call_start_byte = rc->site_start_byte;
                dst->call_end_byte = rc->site_end_byte;

                const SatoriDefLoc *dl = NULL;
                SatoriDefLookupState lookup = rc->callee_qn
                    ? def_locs_find_unique(&def_locs, rc->callee_qn, NULL, &dl)
                    : SATORI_DEF_LOOKUP_NONE;
                if (lookup == SATORI_DEF_LOOKUP_UNIQUE) {
                    const char *target_name = rc->callee_qn;
                    const char *last_dot = strrchr(rc->callee_qn, '.');
                    if (last_dot) target_name = last_dot + 1;
                    uint32_t target_len = (uint32_t)strlen(target_name);
                    if (!str_table_intern_checked(&s->str_table, target_name, target_len,
                                                  &dst->target_name_offset, &dst->target_name_length) ||
                        !str_table_intern_checked(&s->str_table, dl->file_path, dl->file_path_len,
                                                  &dst->target_file_offset, &dst->target_file_length)) {
                        set_session_error(s, "String table resource limit exceeded");
                        status = SATORI_SEMANTIC_ERR_RESOURCE_LIMIT_EXCEEDED;
                        goto cleanup;
                    }
                    if (dl->import_path && strcmp(dl->package_qn, source_meta[i].package_qn) != 0) {
                        uint32_t import_len = (uint32_t)strlen(dl->import_path);
                        if (!str_table_intern_checked(&s->str_table, dl->import_path, import_len,
                                                      &dst->import_path_offset, &dst->import_path_length)) {
                            set_session_error(s, "String table resource limit exceeded");
                            status = SATORI_SEMANTIC_ERR_RESOURCE_LIMIT_EXCEEDED;
                            goto cleanup;
                        }
                    }
                    dst->target_start_byte = dl->start_byte;
                    dst->target_end_byte = dl->end_byte;
                    dst->decision = (uint8_t)SATORI_DECISION_RESOLVED;
                } else if (lookup == SATORI_DEF_LOOKUP_AMBIGUOUS) {
                    dst->decision = (uint8_t)SATORI_DECISION_AMBIGUOUS;
                } else {
                    dst->decision = (uint8_t)SATORI_DECISION_UNRESOLVED;
                }

                dst->strategy = map_strategy(rc->strategy);
                dst->confidence = rc->confidence > 0.0f ? rc->confidence : 0.95f;
                if (dst->strategy == SATORI_STRATEGY_TYPE_DISPATCH ||
                    dst->strategy == SATORI_STRATEGY_EMBED_DISPATCH ||
                    dst->strategy == SATORI_STRATEGY_INTERFACE_DISPATCH) {
                    dst->target_kind = (uint8_t)SATORI_TARGET_METHOD;
                    /* Stores target declaring owner from callee_qn with SATORI_BINDING_NONE;
                     * the host uses it as targetProvenance.ownerName without asserting receiverBinding. */
                    if (rc->callee_qn && dl && dl->package_qn) {
                        size_t package_len = strlen(dl->package_qn);
                        if (strncmp(rc->callee_qn, dl->package_qn, package_len) == 0 &&
                            rc->callee_qn[package_len] == '.') {
                            const char *receiver_start = rc->callee_qn + package_len + 1;
                            const char *last_dot = strrchr(receiver_start, '.');
                            if (last_dot && last_dot > receiver_start) {
                                uint32_t rlen = (uint32_t)(last_dot - receiver_start);
                                char recv_buf[128];
                                if (rlen < sizeof(recv_buf)) {
                                    memcpy(recv_buf, receiver_start, rlen);
                                    recv_buf[rlen] = '\0';
                                    if (!str_table_intern_checked(&s->str_table, recv_buf, rlen,
                                                                  &dst->receiver_type_offset,
                                                                  &dst->receiver_type_length)) {
                                        set_session_error(s, "String table resource limit exceeded");
                                        status = SATORI_SEMANTIC_ERR_RESOURCE_LIMIT_EXCEEDED;
                                        goto cleanup;
                                    }
                                    dst->receiver_binding_kind = (uint8_t)SATORI_BINDING_NONE;
                                }
                            }
                        }
                    }
                } else {
                    dst->target_kind = (uint8_t)SATORI_TARGET_FUNCTION;
                }
            }
        }
    }

cleanup:
    release_walks(&batch);
    if (trees) {
        for (uint32_t i = 0; i < s->source_count; i++) {
            if (trees[i]) {
                ts_tree_delete(trees[i]);
                trees[i] = NULL;
            }
        }
        free(trees);
    }
    free(source_meta);
    free(modules.items);
    free(packages.items);
    free(def_locs.items);
    if (parser) {
        ts_parser_delete(parser);
    }
    return status;
}

uint32_t satori_semantic_result_count(SatoriSemanticHandle handle) {
    SatoriSession *s = find_session(handle);
    if (!s) return 0;
    return s->result_count;
}

const SatoriSemanticResultV1 *satori_semantic_results(SatoriSemanticHandle handle) {
    SatoriSession *s = find_session(handle);
    if (!s) return NULL;
    return s->results;
}

uint32_t satori_semantic_relationship_count(SatoriSemanticHandle handle) {
    return satori_semantic_result_count(handle);
}

const SatoriSemanticResultV1 *satori_semantic_relationships(SatoriSemanticHandle handle) {
    return satori_semantic_results(handle);
}

uint32_t satori_semantic_definition_count(SatoriSemanticHandle handle) {
    (void)handle;
    return 0; // Frozen multi-stream ABI contract (returns 0 in milestone 1)
}

const SatoriSemanticDefinitionV1 *satori_semantic_definitions(SatoriSemanticHandle handle) {
    (void)handle;
    return NULL;
}

uint32_t satori_semantic_diagnostic_count(SatoriSemanticHandle handle) {
    SatoriSession *s = find_session(handle);
    if (!s) return 0;
    return s->diagnostic_count;
}

const SatoriSemanticDiagnosticV1 *satori_semantic_diagnostics(SatoriSemanticHandle handle) {
    SatoriSession *s = find_session(handle);
    if (!s) return NULL;
    return s->diagnostics;
}

const char *satori_semantic_string_table(SatoriSemanticHandle handle, uint32_t *out_table_len) {
    SatoriSession *s = find_session(handle);
    if (!s) {
        if (out_table_len) *out_table_len = 0;
        return NULL;
    }
    if (out_table_len) *out_table_len = s->str_table.len;
    return s->str_table.data ? s->str_table.data : "";
}

void satori_semantic_destroy(SatoriSemanticHandle handle) {
    SatoriSession *s = find_session(handle);
    if (!s) return;

    for (uint32_t i = 0; i < s->source_count; i++) {
        free(s->sources[i].path);
        free(s->sources[i].source);
    }
    free(s->sources);

    for (uint32_t i = 0; i < s->aux_count; i++) {
        free(s->auxiliaries[i].role);
        free(s->auxiliaries[i].path);
        free(s->auxiliaries[i].source);
    }
    free(s->auxiliaries);

    free(s->results);
    free(s->diagnostics);
    str_table_reset(&s->str_table);
    cbm_arena_destroy(&s->arena);

    memset(s, 0, sizeof(SatoriSession));
    s->active = false;
}

void satori_semantic_free(SatoriSemanticHandle handle) {
    satori_semantic_destroy(handle);
}

int satori_semantic_go_smoke(void) {
    SatoriSemanticHandle h = 0;
    int rc = satori_semantic_create("go", 2, &h);
    if (rc != SATORI_SEMANTIC_OK) return rc;

    const char *go_src = "package main\n\nfunc hello() {}\nfunc main() {\n    hello()\n}\n";
    rc = satori_semantic_add_source(h, "main.go", 7, go_src, (uint32_t)strlen(go_src));
    if (rc != SATORI_SEMANTIC_OK) {
        satori_semantic_destroy(h);
        return rc;
    }

    rc = satori_semantic_resolve(h);
    if (rc != SATORI_SEMANTIC_OK) {
        satori_semantic_destroy(h);
        return rc;
    }

    uint32_t count = satori_semantic_relationship_count(h);
    (void)count;
    satori_semantic_destroy(h);
    return 0;
}
