import { describe, it, expect } from 'vitest';
import { extractPcmData, isTranscriptionComplete } from '../src/novaTranscriber';

function wavWithChunks(chunks: Array<{ id: string; data: Uint8Array }>): Uint8Array {
	const headerSize = 12;
	const bodySize = chunks.reduce((sum, chunk) => sum + 8 + chunk.data.byteLength + (chunk.data.byteLength % 2), 0);
	const bytes = new Uint8Array(headerSize + bodySize);
	const view = new DataView(bytes.buffer);
	const writeTag = (offset: number, tag: string) => {
		for (let i = 0; i < 4; i++) bytes[offset + i] = tag.charCodeAt(i);
	};
	writeTag(0, 'RIFF');
	view.setUint32(4, 36 + bodySize, true);
	writeTag(8, 'WAVE');

	let offset = 12;
	for (const chunk of chunks) {
		writeTag(offset, chunk.id);
		view.setUint32(offset + 4, chunk.data.byteLength, true);
		bytes.set(chunk.data, offset + 8);
		offset += 8 + chunk.data.byteLength + (chunk.data.byteLength % 2);
	}
	return bytes;
}

describe('extractPcmData', () => {
	it('returns only the data chunk payload', () => {
		const payload = new Uint8Array([1, 2, 3, 4, 5]);
		const wav = wavWithChunks([
			{ id: 'fmt ', data: new Uint8Array(16) },
			{ id: 'data', data: payload },
		]);
		expect(extractPcmData(wav)).toEqual(payload);
	});

	it('skips odd-sized chunks with padding before the data chunk', () => {
		const payload = new Uint8Array([9, 8, 7]);
		const wav = wavWithChunks([
			{ id: 'fmt ', data: new Uint8Array(16) },
			{ id: 'LIST', data: new Uint8Array([1, 2, 3]) },
			{ id: 'data', data: payload },
		]);
		expect(extractPcmData(wav)).toEqual(payload);
	});

	it('rejects non-WAV input', () => {
		expect(() => extractPcmData(new Uint8Array([1, 2, 3]))).toThrow('RIFF/WAVE');
	});
});

describe('isTranscriptionComplete', () => {
	it('completes when finals reach the end of the streamed audio', () => {
		expect(isTranscriptionComplete(630, 630)).toBe(true);
		expect(isTranscriptionComplete(628.5, 630)).toBe(true);
	});

	it('does not complete while finals lag behind the streamed audio', () => {
		expect(isTranscriptionComplete(400, 630)).toBe(false);
		expect(isTranscriptionComplete(0, 630)).toBe(false);
	});

	it('does not complete with no expected duration', () => {
		expect(isTranscriptionComplete(0, 0)).toBe(false);
	});
});
