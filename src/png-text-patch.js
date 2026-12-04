import { Buffer } from 'node:buffer';
import { createRequire } from 'node:module';

const ORIGINAL = Symbol.for('baibaoku.pngTextPatch.original');
const ST_PARSER_URL = new URL('../../../src/character-card-parser.js', import.meta.url);

let restorePatch = null;

/**
 * Fast drop-in replacement for `png-chunk-text`'s `decode()`.
 * The original implementation concatenates `text += String.fromCharCode(code)`
 * one byte at a time, which exhausts V8 heap / hangs on multi-megabyte character cards.
 */
export function fastDecode(data) {
    if (data && data.data && data.name) {
        data = data.data;
    }

    const buf = toBuffer(data);
    const sep = buf.indexOf(0);

    if (sep === -1) {
        return {
            keyword: buf.toString('latin1'),
            text: '',
        };
    }

    const textBuf = buf.subarray(sep + 1);
    if (textBuf.indexOf(0) !== -1) {
        throw new Error('Invalid NULL character found. 0x00 character is not permitted in tEXt content');
    }

    return {
        keyword: buf.subarray(0, sep).toString('latin1'),
        text: textBuf.toString('latin1'),
    };
}

/**
 * Fast drop-in replacement for `png-chunk-text`'s `encode()`.
 * Avoids running a whole-string regex and byte-by-byte JS copy on large base64 payloads.
 */
export function fastEncode(keyword, content) {
    keyword = String(keyword);
    content = String(content);

    if (keyword.length === 0 || content.length === 0
        || hasNonLatin1(keyword) || hasNonLatin1(content)) {
        throw new Error('Only Latin-1 characters are permitted in PNG tEXt chunks. You might want to consider base64 encoding and/or zEXt compression');
    }

    if (keyword.length >= 80) {
        throw new Error('Keyword "' + keyword + '" is longer than the 79-character limit imposed by the PNG specification');
    }

    if (keyword.includes('\0')) {
        throw new Error('0x00 character is not permitted in tEXt keywords');
    }

    if (content.includes('\0')) {
        throw new Error('0x00 character is not permitted in tEXt content');
    }

    const totalSize = keyword.length + content.length + 1;
    const output = Buffer.allocUnsafe(totalSize);
    output.write(keyword, 0, 'latin1');
    output[keyword.length] = 0;
    output.write(content, keyword.length + 1, 'latin1');

    return {
        name: 'tEXt',
        data: new Uint8Array(output.buffer, output.byteOffset, output.byteLength),
    };
}

/**
 * Patches a `png-chunk-text` exports object in place and returns a restorer.
 * Idempotent when called multiple times on the same target.
 */
export function patchPngTextModule(pkg) {
    if (!pkg || typeof pkg !== 'object') {
        return null;
    }

    const originalDecode = pkg.decode?.[ORIGINAL] ?? pkg.decode;
    const originalEncode = pkg.encode?.[ORIGINAL] ?? pkg.encode;

    if (typeof originalDecode !== 'function' && typeof originalEncode !== 'function') {
        return null;
    }

    const decodeDesc = Object.getOwnPropertyDescriptor(pkg, 'decode');
    const encodeDesc = Object.getOwnPropertyDescriptor(pkg, 'encode');
    const canPatchDecode = typeof originalDecode === 'function' && (!decodeDesc || decodeDesc.writable);
    const canPatchEncode = typeof originalEncode === 'function' && (!encodeDesc || encodeDesc.writable);

    if (!canPatchDecode && !canPatchEncode) {
        return null;
    }

    let wrappedDecode = null;
    let wrappedEncode = null;

    if (canPatchDecode) {
        wrappedDecode = function baibaokuFastPngTextDecode(data) {
            return fastDecode(data);
        };
        wrappedDecode[ORIGINAL] = originalDecode;
        pkg.decode = wrappedDecode;
    }

    if (canPatchEncode) {
        wrappedEncode = function baibaokuFastPngTextEncode(keyword, content) {
            return fastEncode(keyword, content);
        };
        wrappedEncode[ORIGINAL] = originalEncode;
        pkg.encode = wrappedEncode;
    }

    return () => {
        if (wrappedDecode && pkg.decode === wrappedDecode) {
            pkg.decode = originalDecode;
        }
        if (wrappedEncode && pkg.encode === wrappedEncode) {
            pkg.encode = originalEncode;
        }
    };
}

/**
 * Installs the in-memory `png-chunk-text` patch on SillyTavern's cached CJS module.
 * Does not modify any files on disk; fails silently if SillyTavern no longer uses `png-chunk-text`.
 */
export function installPngTextPatch(resolveFromUrl = ST_PARSER_URL) {
    uninstallPngTextPatch();

    try {
        const stRequire = createRequire(resolveFromUrl);
        const pkg = stRequire('png-chunk-text');
        const restore = patchPngTextModule(pkg);

        if (!restore) {
            console.warn('[baibaoku] Skipped png-chunk-text patch: module exports are not patchable.');
            return { patched: false };
        }

        restorePatch = restore;
        console.log('[baibaoku] Installed in-memory png-chunk-text fast decode/encode patch.');
        return { patched: true };
    } catch (error) {
        console.warn('[baibaoku] Skipped png-chunk-text patch:', error?.message ?? error);
        return { patched: false, error };
    }
}

export function uninstallPngTextPatch() {
    if (typeof restorePatch === 'function') {
        restorePatch();
        restorePatch = null;
    }
}

function toBuffer(data) {
    if (Buffer.isBuffer(data)) {
        return data;
    }
    if (ArrayBuffer.isView(data)) {
        return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    }
    return Buffer.from(data);
}

function hasNonLatin1(str) {
    for (let i = 0; i < str.length; i++) {
        if (str.charCodeAt(i) > 0xff) {
            return true;
        }
    }
    return false;
}
