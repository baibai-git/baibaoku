import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import {
    fastDecode,
    fastEncode,
    installPngTextPatch,
    patchPngTextModule,
    uninstallPngTextPatch,
} from '../src/png-text-patch.js';

const stParserUrl = new URL('../../../src/character-card-parser.js', import.meta.url);
const stPngEncodeUrl = new URL('../../../src/png/encode.js', import.meta.url);

test('fastDecode matches png-chunk-text decode semantics for normal, latin1, chunk-wrapper, and edge inputs', () => {
    const basic = Uint8Array.from([0x63, 0x68, 0x61, 0x72, 0x61, 0x00, 0x61, 0x62, 0x63]);
    assert.deepEqual(fastDecode(basic), { keyword: 'chara', text: 'abc' });
    assert.deepEqual(fastDecode({ name: 'tEXt', data: basic }), { keyword: 'chara', text: 'abc' });

    // Subarray with non-zero byteOffset
    const padded = Buffer.from([0xff, 0xff, ...basic, 0xff]);
    const slice = new Uint8Array(padded.buffer, padded.byteOffset + 2, basic.length);
    assert.deepEqual(fastDecode(slice), { keyword: 'chara', text: 'abc' });

    // Latin-1 high bytes (0x80-0xff) must map 1:1 like String.fromCharCode
    const latin1Bytes = Uint8Array.from([0x6b, 0x00, 0x80, 0xa9, 0xe9, 0xff]);
    assert.deepEqual(fastDecode(latin1Bytes), {
        keyword: 'k',
        text: String.fromCharCode(0x80, 0xa9, 0xe9, 0xff),
    });

    // Missing NUL separator keeps all bytes in keyword and empty text
    assert.deepEqual(fastDecode(Buffer.from('chara', 'latin1')), { keyword: 'chara', text: '' });

    // Trailing NUL with empty text
    assert.deepEqual(fastDecode(Buffer.from('chara\0', 'latin1')), { keyword: 'chara', text: '' });

    // NUL inside text must throw the same error as original png-chunk-text
    assert.throws(
        () => fastDecode(Uint8Array.from([0x6b, 0x00, 0x61, 0x00, 0x62])),
        /Invalid NULL character found/,
    );
});

test('fastEncode matches png-chunk-text encode output and validation errors', () => {
    const chunk = fastEncode('ccv3', 'SGVsbG8=');
    assert.equal(chunk.name, 'tEXt');
    assert.ok(chunk.data instanceof Uint8Array);
    assert.deepEqual(fastDecode(chunk), { keyword: 'ccv3', text: 'SGVsbG8=' });

    // Latin-1 high bytes round-trip
    const latin1Text = String.fromCharCode(0x80, 0xc0, 0xff);
    assert.deepEqual(fastDecode(fastEncode('latin1', latin1Text)), { keyword: 'latin1', text: latin1Text });

    // 79-char keyword allowed; 80-char keyword rejected
    assert.equal(fastDecode(fastEncode('a'.repeat(79), 'x')).keyword, 'a'.repeat(79));
    assert.throws(() => fastEncode('a'.repeat(80), 'x'), /79-character limit/);

    // Empty or non-Latin1 rejected
    assert.throws(() => fastEncode('', 'x'), /Only Latin-1/);
    assert.throws(() => fastEncode('k', ''), /Only Latin-1/);
    assert.throws(() => fastEncode('中文', 'x'), /Only Latin-1/);
    assert.throws(() => fastEncode('k', '中文'), /Only Latin-1/);

    // Embedded NUL rejected
    assert.throws(() => fastEncode('a\0b', 'x'), /0x00 character is not permitted in tEXt keywords/);
    assert.throws(() => fastEncode('k', 'a\0b'), /0x00 character is not permitted in tEXt content/);
});

test('patchPngTextModule is idempotent and restores original functions', () => {
    const origDecode = () => ({ keyword: 'orig', text: 'decode' });
    const origEncode = () => ({ name: 'tEXt', data: new Uint8Array(0) });
    const pkg = { decode: origDecode, encode: origEncode };

    const restore1 = patchPngTextModule(pkg);
    assert.ok(typeof restore1 === 'function');
    assert.notEqual(pkg.decode, origDecode);
    assert.notEqual(pkg.encode, origEncode);
    assert.deepEqual(pkg.decode(Buffer.from('k\0v', 'latin1')), { keyword: 'k', text: 'v' });

    // Second patch still keeps the real originals underneath
    const restore2 = patchPngTextModule(pkg);
    assert.ok(typeof restore2 === 'function');
    restore1(); // no-op because restore2 replaced the wrapper
    assert.notEqual(pkg.decode, origDecode);

    restore2();
    assert.equal(pkg.decode, origDecode);
    assert.equal(pkg.encode, origEncode);

    // Non-writable exports fail gracefully
    const frozen = Object.freeze({ decode: origDecode, encode: origEncode });
    assert.equal(patchPngTextModule(frozen), null);
});

test(
    'in-memory patch intercepts SillyTavern character-card-parser read() and write() after ESM import',
    { skip: (!existsSync(stParserUrl) || !existsSync(stPngEncodeUrl)) && 'SillyTavern parser not found' },
    async () => {
        const stRequire = createRequire(stParserUrl);
        const origPkg = stRequire('png-chunk-text');
        const originalDecode = origPkg.decode;
        const originalEncode = origPkg.encode;

        // Import ST's ESM parser BEFORE installing the patch (mirrors real startup order)
        const parser = await import(stParserUrl.href);
        const encodePng = (await import(stPngEncodeUrl.href)).default;

        const basePng = Buffer.from(encodePng([
            { name: 'IHDR', data: new Uint8Array(13) },
            { name: 'IEND', data: new Uint8Array(0) },
        ]));

        // Verify parity against original png-chunk-text on realistic payloads
        const samplePayload = JSON.stringify({
            name: '测试角色',
            description: '含中文与 emoji 🎭 的大段文本'.repeat(100),
        });

        const result = installPngTextPatch(stParserUrl);
        assert.equal(result.patched, true);

        try {
            // Confirm our patched functions are active on ST's cached CJS module
            assert.notEqual(origPkg.decode, originalDecode);
            assert.notEqual(origPkg.encode, originalEncode);

            const writtenPng = parser.write(basePng, samplePayload);
            const parsedBack = parser.read(writtenPng);
            const parsedObj = JSON.parse(parsedBack);
            assert.equal(parsedObj.name, '测试角色');
            assert.equal(parsedObj.spec, 'chara_card_v3');

            // Verify byte-for-byte parity with original png-chunk-text
            const base64 = Buffer.from(samplePayload, 'utf8').toString('base64');
            const origEncoded = originalEncode('chara', base64);
            const fastEncoded = fastEncode('chara', base64);
            assert.deepEqual(fastEncoded.data, origEncoded.data);
            assert.deepEqual(fastDecode(origEncoded.data), originalDecode(origEncoded.data));
        } finally {
            uninstallPngTextPatch();
        }

        assert.equal(origPkg.decode, originalDecode);
        assert.equal(origPkg.encode, originalEncode);
    },
);
