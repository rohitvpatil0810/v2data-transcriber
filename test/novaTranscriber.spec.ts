import { describe, it, expect } from 'vitest';
import {
	connectNovaSocket,
	extractDetectedLanguage,
	extractPcmData,
	isTranscriptionComplete,
	NovaSession,
} from '../src/novaTranscriber';

type NovaAiLike = Parameters<typeof connectNovaSocket>[0];

function fakeSocket(): WebSocket {
	return {
		accept() {},
		send() {},
		close() {},
		addEventListener() {},
	} as unknown as WebSocket;
}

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

describe('connectNovaSocket', () => {
	it('retries when the binding returns no WebSocket', async () => {
		const ws = fakeSocket();
		let calls = 0;
		const ai: NovaAiLike = {
			run: async () => {
				calls++;
				return calls < 3 ? { status: 503 } : { webSocket: ws };
			},
		};

		await expect(connectNovaSocket(ai, {}, [0, 0])).resolves.toBe(ws);
		expect(calls).toBe(3);
	});

	it('retries when the binding throws', async () => {
		const ws = fakeSocket();
		let calls = 0;
		const ai: NovaAiLike = {
			run: async () => {
				calls++;
				if (calls === 1) throw new Error('upstream unavailable');
				return { webSocket: ws };
			},
		};

		await expect(connectNovaSocket(ai, {}, [0])).resolves.toBe(ws);
		expect(calls).toBe(2);
	});

	it('logs the exact upstream error body on failed attempts', async () => {
		const logs: string[] = [];
		const originalLog = console.log;
		console.log = (...args: unknown[]) => logs.push(args.join(' '));
		try {
			let calls = 0;
			const ai: NovaAiLike = {
				run: async () => {
					calls++;
					return calls === 1
						? { status: 429, text: async () => '{"success":false,"errors":[{"code":4290,"message":"quota exceeded for today"}]}' }
						: { status: 429, text: async () => '{"success":false}' };
				},
			};

			await expect(connectNovaSocket(ai, {}, [0])).rejects.toThrow('did not return a WebSocket');
		} finally {
			console.log = originalLog;
		}
		expect(logs.join('\n')).toContain(
			'status=429 body={"success":false,"errors":[{"code":4290,"message":"quota exceeded for today"}]}',
		);
	});

	it('throws after exhausting attempts', async () => {
		let calls = 0;
		const ai: NovaAiLike = {
			run: async () => {
				calls++;
				return { status: 500 };
			},
		};

		await expect(connectNovaSocket(ai, {}, [0, 0])).rejects.toThrow('did not return a WebSocket');
		expect(calls).toBe(3);
	});
});

describe('extractDetectedLanguage', () => {
	it('reads channel.detected_language', () => {
		expect(extractDetectedLanguage({ channel: { detected_language: 'en' } })).toBe('en');
	});

	it('reads a per-alternative language string', () => {
		expect(
			extractDetectedLanguage({ channel: { alternatives: [{ transcript: 'hola', language: 'es' }] } }),
		).toBe('es');
	});

	it('reads Nova-3 multilingual languages ranked by confidence', () => {
		expect(
			extractDetectedLanguage({
				channel: {
					alternatives: [
						{
							transcript: 'namaste',
							languages: [
								{ language: 'en', confidence: 0.2 },
								{ language: 'hi', confidence: 0.9 },
							],
						},
					],
				},
			}),
		).toBe('hi');
	});

	it('returns null when no language field is present', () => {
		expect(extractDetectedLanguage({ channel: { alternatives: [{ transcript: 'hello' }] } })).toBeNull();
		expect(extractDetectedLanguage({})).toBeNull();
	});
});

class FakeSocket {
	bufferedAmount = 0;
	sent: unknown[] = [];
	#handlers = new Map<string, Array<(event: never) => void>>();

	accept() {}
	send(data: unknown) {
		this.sent.push(data);
	}
	close() {
		this.emit('close', {});
	}
	addEventListener(type: string, callback: (event: never) => void) {
		const handlers = this.#handlers.get(type) ?? [];
		handlers.push(callback);
		this.#handlers.set(type, handlers);
	}
	emit(type: string, event: unknown) {
		for (const callback of this.#handlers.get(type) ?? []) {
			callback(event as never);
		}
	}
}

describe('NovaSession', () => {
	it('forwards interim/final events and finishes with the assembled transcript', async () => {
		const socket = new FakeSocket();
		const ai: NovaAiLike = {
			run: async () => ({ webSocket: socket }),
		};
		const interim: string[] = [];
		const finals: string[] = [];
		const session = await NovaSession.connect(
			ai,
			{ sampleRate: 16_000 },
			{
				onInterim: (text) => interim.push(text),
				onFinal: (text) => finals.push(text),
			},
		);

		await session.sendPcm(new Uint8Array([1, 2, 3, 4]));
		expect(socket.sent).toHaveLength(1);

		socket.emit('message', {
			data: JSON.stringify({
				type: 'Results',
				is_final: false,
				channel: { detected_language: 'en', alternatives: [{ transcript: 'hel' }] },
			}),
		});
		socket.emit('message', {
			data: JSON.stringify({
				type: 'Results',
				start: 0,
				duration: 1,
				is_final: true,
				speech_final: true,
				channel: { alternatives: [{ transcript: 'hello world' }] },
			}),
		});

		const result = await session.finish();
		expect(interim).toEqual(['hel']);
		expect(finals).toEqual(['hello world']);
		expect(result.fullTranscript).toBe('hello world');
		expect(result.detectedLanguage).toBe('en');
		session.close();
	});
});
