import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isNativeLateOnPlatformSupported } from "./lateon-execution-plan.js";
import { NATIVE_LATEON_ASSET_SHA256 } from "./native-runtime-assets.js";

export function resolveNativeLateOnAssets(): { executable: string; library: string } {
    const { platform, arch } = process;
    if (!isNativeLateOnPlatformSupported(platform, arch)) {
        throw new Error("Native LateOn is available on Linux x64 and arm64.");
    }
    const pinned = NATIVE_LATEON_ASSET_SHA256[arch];
    if (!pinned) throw new Error(`This package has no qualified native LateOn executable for linux-${arch}.`);

    const packageRoot = fs.realpathSync(fileURLToPath(new URL("../../", import.meta.url)));
    const directory = path.join(packageRoot, "assets", "runtime-transport", `linux-${arch}`);
    if (fs.realpathSync(directory) !== directory) throw new Error("Native LateOn asset directory must not be a symlink.");
    const executable = path.join(directory, "satori-lateon");
    const fd = fs.openSync(executable, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.size < 64 || stat.size > 32 * 1024 * 1024
            || createHash("sha256").update(fs.readFileSync(fd)).digest("hex") !== pinned) {
            throw new Error("Native LateOn executable failed its integrity check.");
        }
        // Package managers can strip executable bits from files outside the bin map.
        if ((stat.mode & 0o100) === 0) fs.fchmodSync(fd, stat.mode | 0o100);
    } finally {
        fs.closeSync(fd);
    }
    fs.accessSync(executable, fs.constants.X_OK);

    const onnxPackage = createRequire(import.meta.url).resolve("onnxruntime-node/package.json");
    const library = path.join(path.dirname(onnxPackage), "bin", "napi-v6", "linux", arch, "libonnxruntime.so.1");
    if (!fs.statSync(library, { throwIfNoEntry: false })?.isFile()) {
        throw new Error(`Missing native LateOn ONNX Runtime library: ${library}`);
    }
    fs.accessSync(library, fs.constants.R_OK);
    return { executable, library };
}
