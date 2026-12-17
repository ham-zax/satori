import fs from 'node:fs';
import path from 'node:path';
import { NAVIGATION_PACK, NavigationPack, NavigationPackWriter } from './navigation-pack';

export async function contribution(root: string, key?: string) {
    const source = await NavigationPack.open(root);
    try {
        const name = key ?? source.keys('relationships')[0]!;
        const { offset } = source.extent(name);
        const bytes = await source.read(name);
        return {
            name, bytes, offset,
            async replace(replacement?: Buffer) {
                const pack = await NavigationPack.open(root);
                const writer = new NavigationPackWriter();
                try {
                    for (const kind of ['symbols', 'relationships'] as const) {
                        for (const other of pack.keys(kind)) if (other !== name) writer.retain(other);
                    }
                } finally {
                    await pack.file.close();
                }
                if (replacement) await writer.add(name, replacement);
                await writer.publish(root, root);
            },
            overwrite(value: Buffer) {
                if (value.length !== bytes.length) throw new Error('In-place corruption must preserve extent length');
                const fd = fs.openSync(path.join(root, NAVIGATION_PACK), 'r+');
                try { fs.writeSync(fd, value, 0, value.length, offset); }
                finally { fs.closeSync(fd); }
            },
        };
    } finally {
        await source.file.close();
    }
}
