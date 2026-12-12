// Optional Linux probe for g01-probe.mjs, loaded only into disposable trials.
// cc -shared -fPIC -I"$(dirname "$(command -v node)")/../include/node" glibc-usage.c -o glibc-usage.node
// Set G01_ALLOCATOR_PROBE to the absolute path of the resulting .node file.
#include <malloc.h>
#include <node_api.h>

static napi_value usage(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value arg, result, value;
    bool trim = false;
    napi_get_cb_info(env, info, &argc, &arg, NULL, NULL);
    if (argc) napi_get_value_bool(env, arg, &trim);
    if (trim) malloc_trim(0);

    // Arena and mmap counters overlap with Node's external memory accounting.
    // Free arena bytes include non-resident pages and cannot be subtracted from PSS.
    struct mallinfo2 stats = mallinfo2();
    napi_create_object(env, &result);
    napi_create_double(env, stats.uordblks + stats.hblkhd, &value);
    napi_set_named_property(env, result, "allocator", value);
    napi_create_double(env, stats.fordblks, &value);
    napi_set_named_property(env, result, "glibcFree", value);
    return result;
}

static napi_value init(napi_env env, napi_value exports) {
    (void)exports;
    napi_value fn;
    napi_create_function(env, "usage", NAPI_AUTO_LENGTH, usage, NULL, &fn);
    return fn;
}

NAPI_MODULE(glibc_usage, init)
