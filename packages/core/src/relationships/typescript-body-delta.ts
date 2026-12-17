import { createHash } from 'node:crypto';
import * as ts from '../semantic/typescript-api';
import type { ResolutionClaim, ResolutionProjectInput } from './resolution';
import { sourceSpanForSymbol } from './typescript-resolution';

// Keep every binding and initializer in the witness except explicitly typed
// implementation bodies. Nested classes can alter dispatch in unrelated files.
function moduleShape(source: ts.SourceFile): string[] | undefined {
    if (source.isDeclarationFile || !ts.isExternalModule(source)) return undefined;
    const parts: string[] = [];
    let offset = 0;
    const containsClass = (node: ts.Node): boolean => ts.isClassLikeDeclaration(node)
        || Boolean(node.forEachChild(containsClass));
    function erase(body: ts.Node) {
        if (containsClass(body)) return;
        parts.push(source.text.slice(offset, body.getStart(source)));
        offset = body.end;
    }
    for (const statement of source.statements) {
        if (ts.isFunctionDeclaration(statement) && statement.name && statement.type && statement.body) {
            erase(statement.body);
        } else if (ts.isClassDeclaration(statement) && statement.name) {
            for (const member of statement.members) {
                if (ts.isMethodDeclaration(member) && member.type && member.body) erase(member.body);
            }
        } else if (ts.isVariableStatement(statement) && (statement.declarationList.flags & ts.NodeFlags.Const)) {
            for (const declaration of statement.declarationList.declarations) {
                const init = declaration.initializer;
                if (init && ts.isArrowFunction(init) && init.type) erase(init.body);
            }
        }
    }
    if (!parts.length) return undefined;
    parts.push(source.text.slice(offset));
    return parts;
}

export function declarationSurfaces(program: ts.Program, files: ReadonlyMap<string, string>): Map<string, string> {
    const shapes = new Map<string, string[]>();
    for (const absolute of files.keys()) {
        const source = program.getSourceFile(absolute);
        const shape = source && moduleShape(source);
        if (shape) shapes.set(absolute, shape);
    }
    const result = new Map<string, string>();
    if (!shapes.size) return result;
    const emit = program.getDeclarationEmit([...shapes.keys()]);
    if (emit.emitSkipped) return result;
    for (const [output, emitted] of emit.outputFiles) {
        if (!emitted.sourceFileName || !/\.d\.[cm]?ts$/.test(output)) continue;
        const shape = shapes.get(emitted.sourceFileName);
        const file = files.get(emitted.sourceFileName);
        if (file && shape) result.set(file, createHash('sha256').update(JSON.stringify([shape, emitted.text])).digest('hex'));
    }
    return result;
}

// Rebind only direct, uniquely mapped targets. Ambiguity or a missing span
// returns control to the compiler for the entire dependent closure.
export function remapTypeScriptCallers(
    input: ResolutionProjectInput,
    file: string,
    owners: ReadonlySet<string>,
    environment: string,
): Map<string, readonly ResolutionClaim[]> | undefined {
    if (!input.previousTargetClaims || !input.previousRegistry) return undefined;
    const result = new Map<string, readonly ResolutionClaim[]>();
    const prefix = `typescript-target:${file}:`;
    for (const [owner, previous] of input.previousTargetClaims) {
        if (!owners.has(owner) || owner === file) continue;
        const claims: ResolutionClaim[] = [];
        for (const claim of previous) {
            if (claim.environmentConfigId !== environment || claim.sourceFile !== owner) return undefined;
            if (!claim.dependencyKeys.some(key => key.startsWith(prefix))) {
                claims.push(claim);
                continue;
            }
            const old = claim.targetInstanceId && input.previousRegistry.symbolsByInstanceId.get(claim.targetInstanceId);
            if (!old || old.file !== file || (old.kind !== 'method' && old.kind !== 'class' && old.kind !== 'function')
                || claim.decision !== 'resolved' || claim.observation.candidates.length !== 1
                || claim.observation.candidates[0].symbolInstanceId !== old.symbolInstanceId) return undefined;
            const matches = input.registry.symbolsByFile.get(file)?.filter(symbol => symbol.symbolKey === old.symbolKey);
            if (matches?.length !== 1) return undefined;
            const target = matches[0];
            const span = sourceSpanForSymbol(target);
            if (!span) return undefined;
            claims.push({
                ...claim,
                targetInstanceId: target.symbolInstanceId,
                observation: { ...claim.observation, candidates: [
                    { ...claim.observation.candidates[0], span, symbolInstanceId: target.symbolInstanceId },
                ] },
                proofSteps: claim.proofSteps.map(step => step.kind === 'exact_target_definition' ? { ...step, span } : step),
                dependencyKeys: claim.dependencyKeys.map(key => key.startsWith(prefix)
                    ? `${prefix}${span.startByte}:${span.endByte}` : key).sort(),
            });
        }
        result.set(owner, claims);
    }
    return result;
}
