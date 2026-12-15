import { describe, it, expect } from 'vitest';
import { streamAudioChunks } from '../src/audioTranscriber';

function streamFrom(parts: Uint8Array[]): ReadableStream<Uint8Array> {
	let index = 0;
	return new ReadableStream<Uint8Array>({
		pull(controller) {
			if (index < parts.length) {
				controller.enqueue(parts[index++]);
			} else {
				controller.close();
			}
		},
	});
}

async function collect(
	stream: ReadableStream<Uint8Array>,
	chunkSize?: number,
): Promise<ArrayBuffer[]> {
	const chunks: ArrayBuffer[] = [];
	for await (const chunk of streamAudioChunks(stream, chunkSize)) {
		chunks.push(chunk);
	}
	return chunks;
}

describe('streamAudioChunks', () => {
	it('yields fixed-size chunks and reassembles the input across uneven reads', async () => {
		const total = 2_500;
		const expected = new Uint8Array(total);
		for (let i = 0; i < total; i++) expected[i] = i % 251;

		const chunks = await collect(
			streamFrom([
				expected.slice(0, 600),
				expected.slice(600, 1_300),
				expected.slice(1_300),
			]),
			1_024,
		);

		expect(chunks.map((chunk) => chunk.byteLength)).toEqual([1_024, 1_024, 452]);
		const reassembled = new Uint8Array(total);
		let offset = 0;
		for (const chunk of chunks) {
			reassembled.set(new Uint8Array(chunk), offset);
			offset += chunk.byteLength;
		}
		expect(reassembled).toEqual(expected);
	}, 30_000);

	it('yields a single partial chunk for small inputs', async () => {
		const chunks = await collect(streamFrom([new Uint8Array([1, 2, 3])]));
		expect(chunks).toHaveLength(1);
		expect(new Uint8Array(chunks[0])).toEqual(new Uint8Array([1, 2, 3]));
	});

	it('yields nothing for an empty stream', async () => {
		const chunks = await collect(streamFrom([]));
		expect(chunks).toEqual([]);
	});
});
