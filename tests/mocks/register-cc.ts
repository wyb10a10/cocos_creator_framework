import Module from 'node:module';
import path from 'node:path';

const mod = Module as unknown as {
    _resolveFilename: (request: string, parent: unknown, isMain: boolean, options?: unknown) => string;
};

const origResolve = mod._resolveFilename;
const stubPath = path.resolve(__dirname, 'cc-stub.js');

mod._resolveFilename = function (request: string, parent: unknown, isMain: boolean, options?: unknown): string {
    if (request === 'cc') {
        return stubPath;
    }
    return origResolve.call(this, request, parent, isMain, options);
};
