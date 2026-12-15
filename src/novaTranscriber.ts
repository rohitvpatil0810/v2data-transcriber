/**
 * Streams ordered WAV segments to Deepgram Nova-3 over a WebSocket and
 * collects the final transcript plus the detected language.
 *
 * The worker opens the model socket with the Workers AI binding
 * (`websocket: true`), pumps each segment's PCM frames (WAV header
 * stripped) into the socket as fast as backpressure allows, then sends a
 * Deepgram CloseStream control message and waits for the remaining final
 * results before the socket closes. Only one segment is held in memory at
 * a time (segments are short, backend-generated WAV files).
 */

export interface TranscriptionSegmentInput {
	index: number;
	url: string;
	startOffsetMs?: number;
	durationMs?: number;
}

export interface TranscribeSegmentsInput {
	segments: TranscriptionSegmentInput[];
	sampleRate?: number;
	language?: string;
}

export interface TranscriptionResult {
	fullTranscript: string;
	detectedLanguage: string | null;
}

const NOVA_MODEL = '@cf/deepgram/nova-3';

/**
 * The generated Nova-3 input type describes the batch API (it requires an
 * `audio` body and has no `sample_rate` field), so the WebSocket call
 * cannot be expressed through the typed overload. Call through this loose
 * interface instead — the same pattern the Agents SDK uses for Nova-3.
 */
interface NovaAiLike {
	run(model: string, input: Record<string, unknown>, options?: Record<string, unknown>): Promise<unknown>;
}


const SEND_CHUNK_BYTES = 32 * 1024;
const MAX_BUFFERED_BYTES = 512 * 1024;
const SOCKET_CLOSE_TIMEOUT_MS = 120_000;

/**
 * Returns the PCM payload of a WAV segment (everything after the `data`
 * chunk header). Segment files come from the backend ffmpeg step, so they
 * are always WAV; anything else is rejected rather than sent to the model.
 */
export function extractPcmData(wav: Uint8Array): Uint8Array {
	const readTag = (offset: number) => String.fromCharCode(...wav.subarray(offset, offset + 4));
	const readUint32Le = (offset: number) =>
		(wav[offset] | (wav[offset + 1] << 8) | (wav[offset + 2] << 16) | (wav[offset + 3] << 24)) >>> 0;

	if (wav.byteLength < 12 || readTag(0) !== 'RIFF' || readTag(8) !== 'WAVE') {
		throw new Error('Invalid WAV segment: missing RIFF/WAVE header');
	}

	let offset = 12;
	while (offset + 8 <= wav.byteLength) {
		const chunkId = readTag(offset);
		const chunkSize = readUint32Le(offset + 4);
		const dataStart = offset + 8;
		if (chunkId === 'data') {
			return wav.subarray(dataStart, dataStart + chunkSize);
		}
		offset = dataStart + chunkSize + (chunkSize % 2);
	}
	throw new Error('Invalid WAV segment: data chunk not found');
}

interface NovaResultMessage {
	type?: string;
	is_final?: boolean;
	channel?: {
		detected_language?: string;
		alternatives?: Array<{ transcript?: string }>;
	};
}

async function drainSocket(ws: WebSocket): Promise<void> {
	let attempts = 0;
	while (ws.bufferedAmount > MAX_BUFFERED_BYTES) {
		if (++attempts > 3000) {
			throw new Error('Timed out waiting for Nova-3 socket to drain');
		}
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

export async function transcribeSegmentsWithNova(
	input: TranscribeSegmentsInput,
	env: Env,
): Promise<TranscriptionResult> {
	const sampleRate = input.sampleRate ?? 16_000;
	const segments = [...input.segments].sort((a, b) => a.index - b.index);
	if (segments.length === 0) {
		throw new Error('No segments provided for Nova-3 transcription');
	}

	const aiInput: Record<string, string> = {
		encoding: 'linear16',
		sample_rate: String(sampleRate),
		interim_results: 'true',
		detect_language: 'true',
		smart_format: 'true',
		punctuate: 'true',
	};
	if (input.language) {
		aiInput.language = input.language;
	}

	console.log(
		`novaTranscriber: connecting model=${NOVA_MODEL} segments=${segments.length} sampleRate=${sampleRate} language=${aiInput.language ?? 'auto-detect'}`,
	);
	const ai = env.AI as unknown as NovaAiLike;
	const connectResponse = await ai.run(NOVA_MODEL, aiInput, { websocket: true });
	const ws = (connectResponse as { webSocket?: WebSocket }).webSocket;
	if (!ws) {
		throw new Error('Nova-3 STT did not return a WebSocket');
	}
	ws.accept();

	const finalParts: string[] = [];
	let detectedLanguage: string | null = null;
	let socketError: Error | null = null;
	let closeStreamSent = false;

	let resolveClosed!: () => void;
	const closed = new Promise<void>((resolve) => {
		resolveClosed = resolve;
	});

	ws.addEventListener('message', (event: MessageEvent) => {
		try {
			const data = JSON.parse(String(event.data)) as NovaResultMessage;
			if (data.type !== 'Results') return;
			if (!detectedLanguage && data.channel?.detected_language) {
				detectedLanguage = data.channel.detected_language;
			}
			const transcript = data.channel?.alternatives?.[0]?.transcript ?? '';
			if (data.is_final && transcript) {
				finalParts.push(transcript);
			}
		} catch {
			// Ignore non-JSON or malformed messages.
		}
	});
	ws.addEventListener('error', () => {
		socketError ??= new Error('Nova-3 STT WebSocket error');
		if (!closeStreamSent) resolveClosed();
	});
	ws.addEventListener('close', () => {
		if (!closeStreamSent) {
			socketError ??= new Error('Nova-3 STT WebSocket closed unexpectedly');
		}
		resolveClosed();
	});

	try {
		for (const segment of segments) {
			if (socketError) throw socketError;
			const audioResponse = await fetch(segment.url, { redirect: 'follow' });
			if (!audioResponse.ok) {
				throw new Error(`Failed to fetch audio segment ${segment.index}: ${audioResponse.status}`);
			}
			const pcm = extractPcmData(new Uint8Array(await audioResponse.arrayBuffer()));
			console.log(`novaTranscriber: segment ${segment.index} fetched pcmBytes=${pcm.byteLength}`);
			for (let offset = 0; offset < pcm.byteLength; offset += SEND_CHUNK_BYTES) {
				if (socketError) throw socketError;
				ws.send(pcm.subarray(offset, offset + SEND_CHUNK_BYTES));
				await drainSocket(ws);
			}
		}

		closeStreamSent = true;
		ws.send(JSON.stringify({ type: 'CloseStream' }));

		const timeout = new Promise<never>((_, reject) => {
			setTimeout(() => reject(new Error('Timed out waiting for Nova-3 to finish')), SOCKET_CLOSE_TIMEOUT_MS);
		});
		await Promise.race([closed, timeout]);
		if (socketError && finalParts.length === 0) {
			throw socketError;
		}
	} finally {
		try {
			ws.close();
		} catch {
			// Socket may already be closed.
		}
	}

	const fullTranscript = finalParts.join(' ').replace(/\s+/g, ' ').trim();
	console.log(
		`novaTranscriber: done finalParts=${finalParts.length} transcriptChars=${fullTranscript.length} detectedLanguage=${detectedLanguage ?? 'unknown'}`,
	);
	return {
		fullTranscript,
		detectedLanguage,
	};
}
