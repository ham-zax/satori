import assert from 'node:assert/strict';
import test from 'node:test';
import { SATORI_STRICT_BACKGROUND_ENV } from '../runtime-contract';
import {
    MAX_BACKGROUND_DIAGNOSTICS,
    assertNoActiveBackgroundTimers,
    clearBackgroundDiagnostics,
    getActiveBackgroundTimers,
    getBackgroundDiagnostics,
    isStrictBackgroundModeEnabled,
    recordBackgroundError,
    setBackgroundErrorSink,
    trackBackgroundTimer,
    type BackgroundDiagnosticEntry,
    type TrackedBackgroundTimer,
} from './background-diagnostics';

test('ring buffer retains at most 100 diagnostics, evicting the oldest', (t) => {
    clearBackgroundDiagnostics();
    t.after(() => clearBackgroundDiagnostics());
    // This test exercises non-strict recording; suspend any ambient strict
    // mode (and restore it) so the file also passes under a global
    // SATORI_STRICT_BACKGROUND=1 run.
    const previousRing = process.env[SATORI_STRICT_BACKGROUND_ENV];
    delete process.env[SATORI_STRICT_BACKGROUND_ENV];
    t.after(() => {
        if (previousRing === undefined) delete process.env[SATORI_STRICT_BACKGROUND_ENV];
        else process.env[SATORI_STRICT_BACKGROUND_ENV] = previousRing;
    });
    const warnings: string[] = [];
    t.mock.method(console, 'warn', ((...args: unknown[]) => {
        warnings.push(args.map((arg) => String(arg)).join(' '));
    }) as unknown as typeof console.warn);
    for (let index = 0; index < MAX_BACKGROUND_DIAGNOSTICS + 5; index++) {
        recordBackgroundError({
            source: 'test.ring',
            key: `k${index}`,
            error: new Error(`boom-${index}`),
            warnOnce: false,
        });
    }
    const diagnostics = getBackgroundDiagnostics();
    assert.equal(diagnostics.length, MAX_BACKGROUND_DIAGNOSTICS);
    assert.equal(diagnostics[0]!.key, 'k5', 'oldest entries are evicted first');
    assert.equal(diagnostics[diagnostics.length - 1]!.key, 'k104');
    assert.equal(diagnostics[diagnostics.length - 1]!.message, 'boom-104');
    assert.equal(warnings.length, MAX_BACKGROUND_DIAGNOSTICS + 5, 'warnOnce:false warns on every record');
});

test('warn-once dedupes console.warn per source:key but still records every failure', (t) => {
    clearBackgroundDiagnostics();
    t.after(() => clearBackgroundDiagnostics());
    const previousWarn = process.env[SATORI_STRICT_BACKGROUND_ENV];
    delete process.env[SATORI_STRICT_BACKGROUND_ENV];
    t.after(() => {
        if (previousWarn === undefined) delete process.env[SATORI_STRICT_BACKGROUND_ENV];
        else process.env[SATORI_STRICT_BACKGROUND_ENV] = previousWarn;
    });
    const warnings: string[] = [];
    t.mock.method(console, 'warn', ((...args: unknown[]) => {
        warnings.push(args.map((arg) => String(arg)).join(' '));
    }) as unknown as typeof console.warn);
    // Distinct Error instances model distinct failures (re-recording the
    // identical object is identity-idempotent; see the strict test below).
    const error = () => new Error('dedup boom');
    recordBackgroundError({ source: 'test.dedup', key: 'same', error: error() });
    recordBackgroundError({ source: 'test.dedup', key: 'same', error: error() });
    recordBackgroundError({ source: 'test.dedup', key: 'same', error: error() });
    assert.equal(warnings.length, 1, 'warn-once suppresses repeats for the same source:key');
    assert.equal(getBackgroundDiagnostics().length, 3, 'every unexpected failure is still recorded');
    recordBackgroundError({ source: 'test.dedup', key: 'other', error: error() });
    assert.equal(warnings.length, 2, 'a different key warns again');
    recordBackgroundError({ source: 'test.dedup', key: 'same', error: error(), warnOnce: false });
    assert.equal(warnings.length, 3, 'warnOnce:false bypasses dedup');
    // Clearing resets the dedup set so the same key warns again.
    clearBackgroundDiagnostics();
    recordBackgroundError({ source: 'test.dedup', key: 'same', error: error() });
    assert.equal(warnings.length, 4);
    assert.equal(getBackgroundDiagnostics().length, 1);
});

test('expected failures are fully suppressed even under SATORI_STRICT_BACKGROUND=1', (t) => {
    clearBackgroundDiagnostics();
    const previous = process.env[SATORI_STRICT_BACKGROUND_ENV];
    t.after(() => {
        clearBackgroundDiagnostics();
        if (previous === undefined) delete process.env[SATORI_STRICT_BACKGROUND_ENV];
        else process.env[SATORI_STRICT_BACKGROUND_ENV] = previous;
    });
    const warnings: string[] = [];
    t.mock.method(console, 'warn', ((...args: unknown[]) => {
        warnings.push(args.map((arg) => String(arg)).join(' '));
    }) as unknown as typeof console.warn);
    process.env[SATORI_STRICT_BACKGROUND_ENV] = '1';
    assert.equal(isStrictBackgroundModeEnabled(), true);
    assert.doesNotThrow(() => recordBackgroundError({
        source: 'test.expected',
        key: 'aborted-skip',
        error: new TypeError('intentional abort'),
        expected: true,
    }));
    assert.equal(getBackgroundDiagnostics().length, 0, 'expected failures never record');
    assert.equal(warnings.length, 0, 'expected failures never warn');
});

test('strict mode throws the unexpected error (wrapping non-Errors) after recording it', (t) => {
    clearBackgroundDiagnostics();
    const previous = process.env[SATORI_STRICT_BACKGROUND_ENV];
    t.after(() => {
        clearBackgroundDiagnostics();
        if (previous === undefined) delete process.env[SATORI_STRICT_BACKGROUND_ENV];
        else process.env[SATORI_STRICT_BACKGROUND_ENV] = previous;
    });
    t.mock.method(console, 'warn', (() => undefined) as unknown as typeof console.warn);
    process.env[SATORI_STRICT_BACKGROUND_ENV] = '1';
    const boom = new TypeError('strict boom');
    assert.throws(
        () => recordBackgroundError({ source: 'test.strict', key: 'typed', error: boom }),
        (error: unknown) => error === boom,
        'strict mode rethrows the original Error',
    );
    assert.equal(getBackgroundDiagnostics().length, 1, 'the failure is recorded before throwing');
    assert.equal(getBackgroundDiagnostics()[0]!.error, boom);
    assert.throws(
        () => recordBackgroundError({ source: 'test.strict', key: 'stringy', error: 'string boom' }),
        (error: unknown) => error instanceof Error && error.message === 'string boom',
        'non-Error values are wrapped in an Error',
    );
    // Without strict mode the same unexpected failure records and warns only.
    delete process.env[SATORI_STRICT_BACKGROUND_ENV];
    assert.equal(isStrictBackgroundModeEnabled(), false);
    assert.doesNotThrow(() => recordBackgroundError({ source: 'test.strict', key: 'calm', error: new TypeError('calm boom') }));
});

test('re-recording the identical error object is idempotent in strict mode: one entry, still rethrows', (t) => {
    clearBackgroundDiagnostics();
    const previous = process.env[SATORI_STRICT_BACKGROUND_ENV];
    t.after(() => {
        clearBackgroundDiagnostics();
        if (previous === undefined) delete process.env[SATORI_STRICT_BACKGROUND_ENV];
        else process.env[SATORI_STRICT_BACKGROUND_ENV] = previous;
    });
    const warnings: string[] = [];
    t.mock.method(console, 'warn', ((...args: unknown[]) => {
        warnings.push(args.map((arg) => String(arg)).join(' '));
    }) as unknown as typeof console.warn);
    const sunk: BackgroundDiagnosticEntry[] = [];
    const restoreSink = setBackgroundErrorSink((entry) => { sunk.push(entry); });
    t.after(() => restoreSink());
    process.env[SATORI_STRICT_BACKGROUND_ENV] = '1';
    // One bubbling TypeError caught and reported by two layers.
    const bubbling = new TypeError('bubbling boom');
    const report = () => recordBackgroundError({ source: 'test.bubble', key: 'inner', error: bubbling, warnOnce: false });
    assert.throws(report, (error: unknown) => error === bubbling);
    assert.throws(report, (error: unknown) => error === bubbling);
    assert.equal(getBackgroundDiagnostics().length, 1, 'the identical error object records exactly one entry');
    assert.equal(getBackgroundDiagnostics()[0]!.error, bubbling);
    assert.equal(sunk.length, 1, 'the sink is not re-invoked for the duplicate');
    assert.equal(warnings.length, 1, 'no duplicate warning for the duplicate');
    // Clearing resets error identity, so the same instance records cleanly again.
    clearBackgroundDiagnostics();
    assert.throws(report, (error: unknown) => error === bubbling);
    assert.equal(getBackgroundDiagnostics().length, 1);
    assert.equal(sunk.length, 2);
});

test('sink registration delivers entries and the disposer restores the previous sink', (t) => {
    clearBackgroundDiagnostics();
    t.after(() => clearBackgroundDiagnostics());
    const previousSink = process.env[SATORI_STRICT_BACKGROUND_ENV];
    delete process.env[SATORI_STRICT_BACKGROUND_ENV];
    t.after(() => {
        if (previousSink === undefined) delete process.env[SATORI_STRICT_BACKGROUND_ENV];
        else process.env[SATORI_STRICT_BACKGROUND_ENV] = previousSink;
    });
    t.mock.method(console, 'warn', (() => undefined) as unknown as typeof console.warn);
    const first: BackgroundDiagnosticEntry[] = [];
    const second: BackgroundDiagnosticEntry[] = [];
    const restoreFirstFalse = setBackgroundErrorSink((entry) => { first.push(entry); });
    const restoreSecond = setBackgroundErrorSink((entry) => { second.push(entry); });
    try {
        recordBackgroundError({ source: 'test.sink', key: 'one', error: new Error('one') });
        assert.equal(first.length, 0, 'replaced sink no longer receives entries');
        assert.equal(second.length, 1);
        assert.equal(second[0]!.key, 'one');
        restoreSecond();
        recordBackgroundError({ source: 'test.sink', key: 'two', error: new Error('two') });
        assert.equal(first.length, 1, 'disposer restores the previous sink');
        assert.equal(first[0]!.key, 'two');
        assert.equal(second.length, 1);
        restoreFirstFalse();
        recordBackgroundError({ source: 'test.sink', key: 'three', error: new Error('three') });
        assert.equal(first.length, 1, 'restoring to no sink stops delivery');
        assert.equal(getBackgroundDiagnostics().length, 3, 'recording continues without a sink');
    } finally {
        restoreSecond();
        restoreFirstFalse();
    }
});

test('trackBackgroundTimer registers until clear or fire; assertNoActiveBackgroundTimers guards leaks', async (t) => {
    clearBackgroundDiagnostics();
    const tracked: TrackedBackgroundTimer[] = [];
    t.after(() => {
        for (const handle of tracked) handle.clear();
    });
    assert.doesNotThrow(() => assertNoActiveBackgroundTimers());
    const lingering = trackBackgroundTimer('test.timer.lingering', setTimeout(() => undefined, 60_000));
    tracked.push(lingering);
    assert.deepEqual(getActiveBackgroundTimers(), [{ label: 'test.timer.lingering' }]);
    assert.throws(() => assertNoActiveBackgroundTimers(), /test\.timer\.lingering/);
    lingering.clear();
    lingering.clear();
    assert.deepEqual(getActiveBackgroundTimers(), []);
    assert.doesNotThrow(() => assertNoActiveBackgroundTimers());

    // Fire path: the callback unregisters via markFired before resolving.
    let fired!: TrackedBackgroundTimer;
    await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
            fired.markFired();
            resolve();
        }, 5);
        fired = trackBackgroundTimer('test.timer.fired', timer);
    });
    tracked.push(fired);
    assert.deepEqual(getActiveBackgroundTimers(), [], 'a fired timer unregisters itself');
    assert.doesNotThrow(() => assertNoActiveBackgroundTimers());
});
