import { isUtf8 } from "node:buffer";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface ManagedFileSnapshot {
    content: string;
    stat: fs.Stats;
}

export type UnsafeUserPath = "unsafe-path" | "repository-path";

function isUnsafePathError(error: unknown): boolean {
    return ["EACCES", "EPERM", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "");
}

export function inspectManagedDirectory(directory: string, gitRoots: readonly string[] = []): UnsafeUserPath | undefined {
    if (!path.isAbsolute(directory)) return "unsafe-path";
    const allowedGitRoots = new Set(gitRoots.map((directory) => path.join(directory, ".")));
    const root = path.parse(directory).root;
    let current = root;
    try {
        for (const component of ["", ...path.relative(root, directory).split(path.sep).filter(Boolean)]) {
            current = path.join(current, component);
            const stat = fs.lstatSync(current, { throwIfNoEntry: false });
            if (!stat) return undefined;
            if (!stat.isDirectory()) return "unsafe-path";
            if (!allowedGitRoots.has(current) && fs.lstatSync(path.join(current, ".git"), { throwIfNoEntry: false })) {
                return "repository-path";
            }
        }
    } catch (error) {
        if (isUnsafePathError(error)) return "unsafe-path";
        throw error;
    }
    return undefined;
}

function sameFile(left: fs.Stats, right: fs.Stats): boolean {
    return left.dev === right.dev && left.ino === right.ino && left.mode === right.mode;
}

export function sameManagedFile(left: ManagedFileSnapshot | undefined, right: ManagedFileSnapshot | undefined): boolean {
    if (left && right) return sameFile(left.stat, right.stat) && left.content === right.content;
    return left === right;
}

/** Call only after checking the directory path with inspectManagedDirectory. */
export function readManagedText(filePath: string): ManagedFileSnapshot | "unsafe" | undefined {
    try {
        const entry = fs.lstatSync(filePath, { throwIfNoEntry: false });
        if (!entry) return undefined;
        if (!entry.isFile()) return "unsafe";
        const fd = fs.openSync(filePath, fs.constants.O_RDONLY
            | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
        try {
            const stat = fs.fstatSync(fd);
            if (!stat.isFile() || !sameFile(entry, stat)) return "unsafe";
            const bytes = fs.readFileSync(fd);
            if (!isUtf8(bytes) || bytes.includes(0)) return "unsafe";
            return { content: bytes.toString("utf8"), stat };
        } finally {
            fs.closeSync(fd);
        }
    } catch (error) {
        if (isUnsafePathError(error)) return "unsafe";
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
    }
}

export function writeManagedText(
    filePath: string,
    next: string,
    expected: ManagedFileSnapshot | undefined,
    assertUnchanged: () => void,
    defaultMode = 0o600,
): void {
    assertUnchanged();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    assertUnchanged();
    const temp = `${filePath}.${randomUUID()}.tmp`;
    const mode = expected === undefined ? defaultMode : expected.stat.mode & 0o777;
    const fd = fs.openSync(temp, "wx", mode);
    try {
        try {
            fs.writeFileSync(fd, next, "utf8");
            fs.fchmodSync(fd, mode);
        } finally {
            fs.closeSync(fd);
        }
        assertUnchanged();
        if (expected) fs.renameSync(temp, filePath);
        else fs.linkSync(temp, filePath);
    } finally {
        fs.rmSync(temp, { force: true });
    }
}
