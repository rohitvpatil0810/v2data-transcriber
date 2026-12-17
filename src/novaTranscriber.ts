/**
 * Streaming transcription with Deepgram Nova-3 over a WebSocket.
 *
 * Two callers share one session abstraction:
 * - Segmented files: ordered WAV segments are pumped into the socket.
 * - Live relay: PCM frames arrive incrementally from a connected client.
 *
 * The worker opens the model socket with the Workers AI binding
 * (`websocket: true`), sends PCM frames as fast as backpressure allows,
 * then finishes by CloseStream and/or final-result coverage (the socket
 * does not reliably close on its own after CloseStream).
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
export interface NovaAiLike {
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
	start?: number;
	duration?: number;
	is_final?: boolean;
	speech_final?: boolean;
	detected_language?: string;
	language?: string;
	channel?: {
		detected_language?: string;
		language?: string;
		alternatives?: Array<{
			transcript?: string;
			language?: string;
			languages?: Array<{ language?: string; confidence?: number } | string>;
		}>;
	};
}

function languageFromValue(value: unknown): string | null {
	if (typeof value === 'string' && value.trim()) return value.trim();
	if (Array.isArray(value)) {
		// Ranked language lists (Nova-3 multilingual) carry confidence;
		// entries without it keep their relative order.
		const ranked = [...value].sort(
			(a, b) =>
				((b as { confidence?: number })?.confidence ?? 0) - ((a as { confidence?: number })?.confidence ?? 0),
		);
		for (const entry of ranked) {
			const found = languageFromValue(entry);
			if (found) return found;
		}
		return null;
	}
	if (value && typeof value === 'object') {
		return languageFromValue((value as { language?: unknown }).language);
	}
	return null;
}

/**
 * Detected language can surface in several places depending on transport:
 * `channel.detected_language` (prerecorded style), a per-alternative
 * `language`, or Nova-3 multilingual `languages` ranked by confidence.
 * Check them all so a shape change upstream does not silently drop it.
 */
export function extractDetectedLanguage(data: NovaResultMessage): string | null {
	const alternative = data.channel?.alternatives?.[0];
	return (
		languageFromValue(data.channel?.detected_language) ??
		languageFromValue(data.detected_language) ??
		languageFromValue(alternative?.language) ??
		languageFromValue(alternative?.languages) ??
		languageFromValue(data.channel?.language) ??
		languageFromValue(data.language)
	);
}

/**
 * True when final results have covered (nearly) all streamed audio.
 * Nova-3 does not reliably close the socket after CloseStream — it may
 * keep the session open waiting for more audio — so completion is detected
 * from the end position of final results instead of the close event.
 */
export function isTranscriptionComplete(lastFinalEndSec: number, expectedDurationSec: number): boolean {
	return expectedDurationSec > 0 && lastFinalEndSec >= expectedDurationSec - 2;
}

/**
 * Opens the Nova-3 WebSocket, retrying transient upstream failures where
 * the AI binding returns a response without a socket. Without this, a
 * single failed allocation fails the whole transcription.
 */
async function describeConnectFailure(candidate: unknown): Promise<string> {
	const response = candidate as { status?: number; text?: () => Promise<string> };
	const status = response?.status ?? 'unknown';
	let body = '';
	try {
		if (typeof response?.text === 'function') {
			body = (await response.text()).replace(/\s+/g, ' ').trim().slice(0, 500);
		}
	} catch {
		// Best-effort diagnostics only; the status alone is still useful.
	}
	return body ? `status=${status} body=${body}` : `status=${status}`;
}

export async function connectNovaSocket(
	ai: NovaAiLike,
	input: Record<string, string>,
	retryDelaysMs: number[] = [2_000, 5_000, 10_000, 20_000],
): Promise<WebSocket> {
	let lastDetail: unknown = 'unknown';
	for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
		try {
			const connectResponse = await ai.run(NOVA_MODEL, input, { websocket: true });
			const candidate = connectResponse as { webSocket?: WebSocket; status?: number };
			const ws =
				candidate?.webSocket ??
				(candidate && typeof candidate === 'object' && 'send' in candidate
					? (candidate as unknown as WebSocket)
					: undefined);
			if (ws) {
				if (attempt > 0) {
					console.log(`novaTranscriber: connected after ${attempt} retry attempt(s)`);
				}
				return ws;
			}
			lastDetail = await describeConnectFailure(candidate);
			console.log(
				`novaTranscriber: connect attempt ${attempt + 1} returned no WebSocket (${lastDetail})`,
			);
		} catch (error) {
			lastDetail = String(error);
			console.log(`novaTranscriber: connect attempt ${attempt + 1} threw: ${String(error)}`);
		}
		const delay = retryDelaysMs[attempt];
		if (delay !== undefined) {
			await new Promise((resolve) => setTimeout(resolve, delay));
		}
	}
	throw new Error(`Nova-3 STT did not return a WebSocket after ${retryDelaysMs.length + 1} attempts (last failure: ${lastDetail})`);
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

export interface NovaSessionEvents {
	onInterim?: (text: string, detectedLanguage: string | null) => void;
	onFinal?: (text: string, detectedLanguage: string | null) => void;
}

/**
 * One Nova-3 streaming session. Feed PCM with {@link sendPcm}, optionally
 * observe interim/final utterances, then {@link finish} for the assembled
 * transcript and detected language.
 */
export class NovaSession {
	readonly sampleRate: number;

	#ws: WebSocket;
	#events: NovaSessionEvents;
	#finalParts: string[] = [];
	#pendingFinalParts: string[] = [];
	#detectedLanguage: string | null = null;
	#socketError: Error | null = null;
	#closeStreamSent = false;
	#finished = false;
	#totalPcmBytes = 0;
	#lastFinalEndSec = 0;
	#expectedDurationSec = 0;
	#lastMessageAt = Date.now();
	#loggedResultShape = false;

	#resolveClosed!: () => void;
	#closed: Promise<void>;

	private constructor(ws: WebSocket, sampleRate: number, events: NovaSessionEvents) {
		this.#ws = ws;
		this.sampleRate = sampleRate;
		this.#events = events;
		this.#closed = new Promise<void>((resolve) => {
			this.#resolveClosed = resolve;
		});

		ws.addEventListener('message', (event: MessageEvent) => {
			this.#lastMessageAt = Date.now();
			try {
				const data = JSON.parse(String(event.data)) as NovaResultMessage;
				if (data.type !== 'Results') return;
				if (!this.#loggedResultShape) {
					this.#loggedResultShape = true;
					// Keys only, never transcript content: pinpoints where (or
					// whether) this transport exposes the detected language.
					console.log(
						`novaTranscriber: result shape top=[${Object.keys(data).join(',')}] ` +
							`channel=[${Object.keys(data.channel ?? {}).join(',')}] ` +
							`alternative=[${Object.keys(data.channel?.alternatives?.[0] ?? {}).join(',')}]`,
					);
				}
				if (!this.#detectedLanguage) {
					this.#detectedLanguage = extractDetectedLanguage(data);
				}
				const transcript = data.channel?.alternatives?.[0]?.transcript ?? '';
				if (data.is_final && transcript) {
					this.#finalParts.push(transcript);
					this.#pendingFinalParts.push(transcript);
					if (typeof data.start === 'number' && typeof data.duration === 'number') {
						this.#lastFinalEndSec = Math.max(this.#lastFinalEndSec, data.start + data.duration);
					}
					if (data.speech_final) {
						const utterance = this.#pendingFinalParts.join(' ').replace(/\s+/g, ' ').trim();
						this.#pendingFinalParts = [];
						if (utterance) {
							this.#events.onFinal?.(utterance, this.#detectedLanguage);
						}
					}
					if (this.#closeStreamSent && isTranscriptionComplete(this.#lastFinalEndSec, this.#expectedDurationSec)) {
						this.#finish();
					}
				} else if (!data.is_final && transcript) {
					this.#events.onInterim?.(transcript, this.#detectedLanguage);
				}
			} catch {
				// Ignore non-JSON or malformed messages.
			}
		});
		ws.addEventListener('error', () => {
			this.#socketError ??= new Error('Nova-3 STT WebSocket error');
			if (!this.#closeStreamSent) this.#finish();
		});
		ws.addEventListener('close', () => {
			if (!this.#closeStreamSent) {
				this.#socketError ??= new Error('Nova-3 STT WebSocket closed unexpectedly');
			}
			this.#finish();
		});
	}

	#finish(): void {
		if (this.#finished) return;
		this.#finished = true;
		this.#resolveClosed();
	}

	static async connect(
		ai: NovaAiLike,
		options: { sampleRate?: number; language?: string } = {},
		events: NovaSessionEvents = {},
	): Promise<NovaSession> {
		const sampleRate = options.sampleRate ?? 16_000;
		const aiInput: Record<string, string> = {
			encoding: 'linear16',
			sample_rate: String(sampleRate),
			interim_results: 'true',
			detect_language: 'true',
			smart_format: 'true',
			punctuate: 'true',
		};
		if (options.language) {
			aiInput.language = options.language;
		}
		console.log(
			`novaTranscriber: connecting model=${NOVA_MODEL} sampleRate=${sampleRate} language=${aiInput.language ?? 'auto-detect'}`,
		);
		const ws = await connectNovaSocket(ai, aiInput);
		ws.accept();
		return new NovaSession(ws, sampleRate, events);
	}

	get detectedLanguage(): string | null {
		return this.#detectedLanguage;
	}

	async sendPcm(pcm: Uint8Array): Promise<void> {
		if (this.#socketError) throw this.#socketError;
		this.#totalPcmBytes += pcm.byteLength;
		for (let offset = 0; offset < pcm.byteLength; offset += SEND_CHUNK_BYTES) {
			if (this.#socketError) throw this.#socketError;
			this.#ws.send(pcm.subarray(offset, offset + SEND_CHUNK_BYTES));
			await drainSocket(this.#ws);
		}
	}

	async finish(): Promise<TranscriptionResult> {
		// Mono linear16: 2 bytes per sample frame.
		this.#expectedDurationSec = this.#totalPcmBytes / (this.sampleRate * 2);
		console.log(
			`novaTranscriber: finishing expectedDurationSec=${this.#expectedDurationSec.toFixed(1)} ` +
				`lastFinalEndSec=${this.#lastFinalEndSec.toFixed(1)} finals=${this.#finalParts.length}`,
		);

		if (this.#expectedDurationSec > 0 && !isTranscriptionComplete(this.#lastFinalEndSec, this.#expectedDurationSec)) {
			this.#closeStreamSent = true;
			this.#ws.send(JSON.stringify({ type: 'CloseStream' }));

			// Fallback completion: if the server goes idle after CloseStream
			// (caught up and waiting for audio that will not come), finish.
			const armIdleCheck = () => {
				if (this.#finished) return;
				setTimeout(() => {
					if (this.#finished) return;
					if (this.#finalParts.length > 0 && Date.now() - this.#lastMessageAt >= 20_000) {
						console.log('novaTranscriber: completing on inactivity after CloseStream');
						this.#finish();
					} else {
						armIdleCheck();
					}
				}, 5_000);
			};
			armIdleCheck();

			const timeoutMs = Math.min(900_000, Math.max(SOCKET_CLOSE_TIMEOUT_MS, this.#expectedDurationSec * 2000));
			const timeout = new Promise<never>((_, reject) => {
				setTimeout(() => reject(new Error('Timed out waiting for Nova-3 to finish')), timeoutMs);
			});
			await Promise.race([this.#closed, timeout]);
		}
		if (this.#socketError && this.#finalParts.length === 0) {
			throw this.#socketError;
		}

		const fullTranscript = this.#finalParts.join(' ').replace(/\s+/g, ' ').trim();
		console.log(
			`novaTranscriber: done finalParts=${this.#finalParts.length} transcriptChars=${fullTranscript.length} detectedLanguage=${this.#detectedLanguage ?? 'unknown'}`,
		);
		return {
			fullTranscript,
			detectedLanguage: this.#detectedLanguage,
		};
	}

	close(): void {
		try {
			this.#ws.close();
		} catch {
			// Socket may already be closed.
		}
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

	console.log(
		`novaTranscriber: connecting model=${NOVA_MODEL} segments=${segments.length} sampleRate=${sampleRate} language=${input.language ?? 'auto-detect'}`,
	);
	const ai = env.AI as unknown as NovaAiLike;
	const session = await NovaSession.connect(ai, { sampleRate, language: input.language });

	try {
		for (const segment of segments) {
			const audioResponse = await fetch(segment.url, { redirect: 'follow' });
			if (!audioResponse.ok) {
				throw new Error(`Failed to fetch audio segment ${segment.index}: ${audioResponse.status}`);
			}
			const pcm = extractPcmData(new Uint8Array(await audioResponse.arrayBuffer()));
			console.log(`novaTranscriber: segment ${segment.index} fetched pcmBytes=${pcm.byteLength}`);
			await session.sendPcm(pcm);
		}
		console.log(
			`novaTranscriber: all segments pumped segments=${segments.length}`,
		);
		return await session.finish();
	} finally {
		session.close();
	}
}
