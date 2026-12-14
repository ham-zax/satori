import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const runtimeEntry = fs.realpathSync(process.argv[2]);
const { execNativeRuntimeRelay } = await import(
    pathToFileURL(path.join(path.dirname(runtimeEntry), "server/native-runtime-bootstrap.js")).href
);
delete process.env.SATORI_SHARED_RUNTIME_DISABLE;
execNativeRuntimeRelay({
    runtimeEntry,
    env: process.env,
    processTitle: "satori-b4d-shared-relay",
});
