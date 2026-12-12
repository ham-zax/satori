// Optional Linux probe for runtime-memory attribution, loaded only into disposable trials.
// cc -shared -fPIC -I"$(dirname "$(command -v node)")/../include/node" glibc-usage.c -o glibc-usage.node
// Set G01_ALLOCATOR_PROBE to the absolute path of the resulting .node file.
#define _GNU_SOURCE
#include <malloc.h>
#include <node_api.h>
#include <stdio.h>
#include <stdlib.h>

static void set_double(napi_env env, napi_value obj, const char* key, double val) {
    napi_value value;
    napi_create_double(env, val, &value);
    napi_set_named_property(env, obj, key, value);
}

static napi_value build_mallinfo_object(napi_env env, bool trim, bool include_details) {
    if (trim) malloc_trim(0);

    // Arena and mmap counters overlap with Node's external memory accounting.
    // Free arena bytes include non-resident pages and cannot be subtracted from PSS.
    struct mallinfo2 stats = mallinfo2();
    napi_value result;
    napi_create_object(env, &result);
    set_double(env, result, "allocator", (double)(stats.uordblks + stats.hblkhd));
    set_double(env, result, "glibcFree", (double)stats.fordblks);
    set_double(env, result, "arena", (double)stats.arena);
    set_double(env, result, "hblkhd", (double)stats.hblkhd);
    set_double(env, result, "uordblks", (double)stats.uordblks);
    set_double(env, result, "fordblks", (double)stats.fordblks);
    set_double(env, result, "keepcost", (double)stats.keepcost);

    if (include_details) {
        set_double(env, result, "ordblks", (double)stats.ordblks);
        set_double(env, result, "hblks", (double)stats.hblks);
        char* xml_buf = NULL;
        size_t xml_len = 0;
        FILE* stream = open_memstream(&xml_buf, &xml_len);
        if (stream != NULL) {
            int rc = malloc_info(0, stream);
            fclose(stream);
            if (rc == 0 && xml_buf != NULL) {
                napi_value xml_val;
                napi_create_string_utf8(env, xml_buf, xml_len, &xml_val);
                napi_set_named_property(env, result, "mallocInfoXml", xml_val);
            }
            free(xml_buf);
        }
    }
    return result;
}

static napi_value usage(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value arg;
    bool trim = false;
    napi_get_cb_info(env, info, &argc, &arg, NULL, NULL);
    if (argc) napi_get_value_bool(env, arg, &trim);
    return build_mallinfo_object(env, trim, false);
}

static napi_value details(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value arg;
    bool trim = false;
    napi_get_cb_info(env, info, &argc, &arg, NULL, NULL);
    if (argc) napi_get_value_bool(env, arg, &trim);
    return build_mallinfo_object(env, trim, true);
}

static napi_value init(napi_env env, napi_value exports) {
    (void)exports;
    napi_value fn, details_fn;
    napi_create_function(env, "usage", NAPI_AUTO_LENGTH, usage, NULL, &fn);
    napi_create_function(env, "details", NAPI_AUTO_LENGTH, details, NULL, &details_fn);
    napi_set_named_property(env, fn, "details", details_fn);
    return fn;
}

NAPI_MODULE(glibc_usage, init)
