/**
 * Headless filesystem asset loader for Cocos Creator Web build bundles (Spec §9.1).
 *
 * - `.json`, `.prefab`, `.scene`, `.cconb`, `.anim`: read directly via `fs.promises.readFile`.
 * - Textures (`.png`, `.jpg`, `.jpeg`, `.webp`, `.astc`, `.pkm`, etc.) and audio
 *   (`.mp3`, `.ogg`, `.wav`, etc.): intercepted immediately with zero disk/pixel/audio
 *   decoding CPU or RAM, returning lightweight 1x1 / 0-duration stub descriptors.
 */

import fs from 'node:fs';
import path from 'node:path';

export const TEXTURE_EXTENSIONS: ReadonlySet<string> = new Set([
    '.png',
    '.jpg',
    '.jpeg',
    '.webp',
    '.astc',
    '.pkm',
    '.ktx',
    '.pvr',
    '.bmp',
    '.gif',
]);

export const AUDIO_EXTENSIONS: ReadonlySet<string> = new Set([
    '.mp3',
    '.ogg',
    '.wav',
    '.m4a',
    '.aac',
    '.flac',
]);

export const BINARY_ASSET_EXTENSIONS: ReadonlySet<string> = new Set([
    '.cconb',
    '.bin',
    '.wasm',
]);

export const JSON_ASSET_EXTENSIONS: ReadonlySet<string> = new Set([
    '.json',
    '.prefab',
    '.scene',
    '.anim',
    '.material',
    '.effect',
    '.plist',
]);

export interface StubbedTextureAsset {
    readonly stubbed: true;
    readonly kind: 'texture';
    readonly width: 1;
    readonly height: 1;
    readonly url: string;
}

export interface StubbedAudioAsset {
    readonly stubbed: true;
    readonly kind: 'audio';
    readonly duration: 0;
    readonly channels: 1;
    readonly sampleRate: 44100;
    readonly url: string;
}

export interface LoadedDiskAsset {
    readonly stubbed: false;
    readonly kind: 'json' | 'binary' | 'text';
    readonly url: string;
    readonly resolvedPath: string;
    readonly data: any;
    readonly byteLength: number;
}

export type HeadlessLoadedAsset = StubbedTextureAsset | StubbedAudioAsset | LoadedDiskAsset;

export interface HeadlessAssetLoaderStats {
    stubbedTextures: number;
    stubbedAudio: number;
    loadedJsonFiles: number;
    loadedBinaryFiles: number;
    bytesRead: number;
}

export class HeadlessAssetLoader {
    public readonly buildDir: string;
    public readonly stats: HeadlessAssetLoaderStats = {
        stubbedTextures: 0,
        stubbedAudio: 0,
        loadedJsonFiles: 0,
        loadedBinaryFiles: 0,
        bytesRead: 0,
    };

    constructor(buildDir: string) {
        this.buildDir = path.resolve(buildDir);
    }

    public static classifyExtension(assetUrl: string): 'texture' | 'audio' | 'binary' | 'json' | 'other' {
        const cleanUrl = String(assetUrl || '').split('?')[0].split('#')[0];
        const ext = path.extname(cleanUrl).toLowerCase();
        if (TEXTURE_EXTENSIONS.has(ext)) return 'texture';
        if (AUDIO_EXTENSIONS.has(ext)) return 'audio';
        if (BINARY_ASSET_EXTENSIONS.has(ext)) return 'binary';
        if (JSON_ASSET_EXTENSIONS.has(ext)) return 'json';
        return 'other';
    }

    public resolveAssetPath(assetUrl: string): string {
        const cleanUrl = String(assetUrl || '')
            .replace(/^https?:\/\/[^/]+/i, '')
            .split('?')[0]
            .split('#')[0];
        const trimmed = cleanUrl.replace(/^\/+/, '');
        const resolved = path.resolve(this.buildDir, trimmed);
        if (resolved !== this.buildDir && !resolved.startsWith(this.buildDir + path.sep)) {
            throw new Error(`HeadlessAssetLoader refused path traversal outside buildDir: "${assetUrl}"`);
        }
        return resolved;
    }

    public async loadAsset(assetUrl: string): Promise<HeadlessLoadedAsset> {
        const resolvedPath = this.resolveAssetPath(assetUrl);
        const kind = HeadlessAssetLoader.classifyExtension(assetUrl);

        if (kind === 'texture') {
            this.stats.stubbedTextures += 1;
            return {
                stubbed: true,
                kind: 'texture',
                width: 1,
                height: 1,
                url: assetUrl,
            };
        }

        if (kind === 'audio') {
            this.stats.stubbedAudio += 1;
            return {
                stubbed: true,
                kind: 'audio',
                duration: 0,
                channels: 1,
                sampleRate: 44100,
                url: assetUrl,
            };
        }

        const [realRoot, realPath] = await Promise.all([
            fs.promises.realpath(this.buildDir),
            fs.promises.realpath(resolvedPath),
        ]);
        if (realPath !== realRoot && !realPath.startsWith(realRoot + path.sep)) {
            throw new Error(`HeadlessAssetLoader refused symlink escape outside buildDir: "${assetUrl}"`);
        }

        const buf = await fs.promises.readFile(realPath);
        this.stats.bytesRead += buf.byteLength;

        if (kind === 'binary') {
            this.stats.loadedBinaryFiles += 1;
            return {
                stubbed: false,
                kind: 'binary',
                url: assetUrl,
                resolvedPath,
                data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
                byteLength: buf.byteLength,
            };
        }

        const text = buf.toString('utf8');
        if (kind === 'json') {
            this.stats.loadedJsonFiles += 1;
            let parsed: any = text;
            try {
                parsed = JSON.parse(text);
            } catch {
                // Keep raw text if asset uses non-JSON format
            }
            return {
                stubbed: false,
                kind: 'json',
                url: assetUrl,
                resolvedPath,
                data: parsed,
                byteLength: buf.byteLength,
            };
        }

        return {
            stubbed: false,
            kind: 'text',
            url: assetUrl,
            resolvedPath,
            data: text,
            byteLength: buf.byteLength,
        };
    }

    /**
     * Hooks Cocos Creator's `cc.assetManager.downloader` and `cc.assetManager.parser`
     * so engine asset requests resolve via local filesystem and zero-decode stubs.
     */
    public attachToCocosAssetManager(ccModule: any): void {
        const assetManager = ccModule?.assetManager;
        if (!assetManager) return;

        const downloader = assetManager.downloader;
        const parser = assetManager.parser;

        const downloadMap: Record<string, Function> = {};
        const parseMap: Record<string, Function> = {};

        for (const ext of TEXTURE_EXTENSIONS) {
            downloadMap[ext] = (url: string, _options: any, onComplete: (err: Error | null, data?: any) => void) => {
                void this.loadAsset(url).then(
                    (stub) => onComplete(null, stub),
                    (err) => onComplete(err as Error)
                );
            };
            parseMap[ext] = (file: any, _options: any, onComplete: (err: Error | null, data?: any) => void) => {
                onComplete(null, file?.stubbed ? file : { stubbed: true, kind: 'texture', width: 1, height: 1 });
            };
        }

        for (const ext of AUDIO_EXTENSIONS) {
            downloadMap[ext] = (url: string, _options: any, onComplete: (err: Error | null, data?: any) => void) => {
                void this.loadAsset(url).then(
                    (stub) => onComplete(null, stub),
                    (err) => onComplete(err as Error)
                );
            };
            parseMap[ext] = (file: any, _options: any, onComplete: (err: Error | null, data?: any) => void) => {
                onComplete(null, file?.stubbed ? file : { stubbed: true, kind: 'audio', duration: 0 });
            };
        }

        for (const ext of [...JSON_ASSET_EXTENSIONS, ...BINARY_ASSET_EXTENSIONS]) {
            downloadMap[ext] = (url: string, _options: any, onComplete: (err: Error | null, data?: any) => void) => {
                void this.loadAsset(url).then(
                    (asset) => onComplete(null, asset.stubbed ? asset : asset.data),
                    (err) => onComplete(err as Error)
                );
            };
        }

        if (typeof downloader?.register === 'function') {
            downloader.register(downloadMap);
        }
        if (typeof parser?.register === 'function') {
            parser.register(parseMap);
        }
    }

    /**
     * Returns an XHR-compatible local router for `dom-shim.ts`.
     */
    public createXhrRouter(): (
        url: string,
        responseType: string
    ) => Promise<{ status: number; response: any; responseText?: string }> {
        return async (url: string, responseType: string) => {
            try {
                const asset = await this.loadAsset(url);
                if (asset.stubbed) {
                    return {
                        status: 200,
                        response: asset,
                        responseText: JSON.stringify(asset),
                    };
                }
                if (asset.kind === 'binary') {
                    const bytes = asset.data as Uint8Array;
                    const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
                    return {
                        status: 200,
                        response: responseType === 'arraybuffer' ? ab : bytes,
                    };
                }
                const text = typeof asset.data === 'string' ? asset.data : JSON.stringify(asset.data);
                return {
                    status: 200,
                    response: responseType === 'json' ? asset.data : text,
                    responseText: text,
                };
            } catch {
                return { status: 404, response: null, responseText: '' };
            }
        };
    }
}
