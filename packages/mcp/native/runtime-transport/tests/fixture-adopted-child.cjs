"use strict";
// A mutation-like process group: the worker exits before its adopted child does.
const fs = require("node:fs");
const cp = require("node:child_process");
const root = process.env.SATORI_TEST_ROOT;
function snapshot(pid) {
    const stat = fs.readFileSync("/proc/" + pid + "/stat", "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/);
    return { pid, state: fields[0], parentPid: Number(fields[1]), processGroupId: Number(fields[2]),
        bootId: fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(), processStartTime: fields[19] };
}
if (process.argv[2] === "worker") {
    cp.spawn(process.execPath, [__filename, "adopted"], { stdio: "ignore" });
    const ready = setInterval(() => {
        if (fs.existsSync(root + "/adopted-started.json")) { clearInterval(ready); process.exit(0); }
    }, 5);
} else {
    const value = snapshot(process.pid);
    fs.appendFileSync(root + "/events.jsonl", JSON.stringify({ kind: "owned", role: "adopted", identity: {
        pid: value.pid, bootId: value.bootId, processStartTime: value.processStartTime } }) + "\n");
    fs.writeFileSync(root + "/adopted-started.json", JSON.stringify(value));
    setInterval(() => { if (fs.existsSync(root + "/release-adopted")) process.exit(0); }, 5);
}
setTimeout(() => process.exit(2), 5_000);
