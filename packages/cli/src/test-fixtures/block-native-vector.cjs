const Module = require("node:module");

const originalLoad = Module._load;
Module._load = function blockNativeVector(request, parent, isMain) {
    if (
        request === "@satori-code/core/native"
        || request === "@lancedb/lancedb"
        || request.startsWith("@lancedb/lancedb-")
    ) {
        throw new Error("SATORI_TEST_NATIVE_VECTOR_UNAVAILABLE");
    }
    return originalLoad.call(this, request, parent, isMain);
};
