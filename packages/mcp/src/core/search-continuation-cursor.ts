export const SEARCH_CONTINUATION_HANDLE_PATTERN = /^[a-f0-9]{48}$/;
export const SEARCH_CONTINUATION_CURSOR_PATTERN = /^([a-f0-9]{48}):(0|[1-9][0-9]{0,15})$/;

export function decodeSearchContinuationCursor(cursor: string): { handle: string; expectedOffset: number } | undefined {
    const match = SEARCH_CONTINUATION_CURSOR_PATTERN.exec(cursor);
    if (!match) return undefined;
    const expectedOffset = Number(match[2]);
    return Number.isSafeInteger(expectedOffset) ? { handle: match[1]!, expectedOffset } : undefined;
}

export function buildSearchContinuation(handle: string, nextOffset: number, remainingGroupCount: number) {
    return { handle, nextOffset, remainingGroupCount, cursor: `${handle}:${nextOffset}` };
}
