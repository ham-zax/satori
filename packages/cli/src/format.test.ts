import test from "node:test";
import assert from "node:assert/strict";
import { formatToolResultText } from "./format.js";

function textResult(text: string) {
    return { isError: false, content: [{ type: "text", text }] };
}

test("formatToolResultText passes plain text through and falls back to JSON without text content", () => {
    assert.equal(formatToolResultText(textResult("started indexing")), "started indexing\n");
    assert.equal(formatToolResultText(textResult("already terminated\n")), "already terminated\n");
    assert.equal(formatToolResultText({ content: [] }), '{\n  "content": []\n}\n');
});
