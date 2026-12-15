const AUDIO_CHUNK_SIZE_BYTES = 1024 * 1024; // 1MB

/**
 * Yields fixed-size audio chunks from a response body as bytes arrive.
 * Only the current partial chunk is buffered, so memory stays bounded by
 * roughly one chunk regardless of the total file size.
 */
export async function* streamAudioChunks(
	body: ReadableStream<Uint8Array>,
	chunkSize: number = AUDIO_CHUNK_SIZE_BYTES,
): AsyncGenerator<ArrayBuffer> {
	const reader = body.getReader();
	let leftover = new Uint8Array(0);
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;

			const merged = new Uint8Array(leftover.byteLength + value.byteLength);
			merged.set(leftover);
			merged.set(value, leftover.byteLength);

			let offset = 0;
			while (merged.byteLength - offset >= chunkSize) {
				yield merged.slice(offset, offset + chunkSize).buffer as ArrayBuffer;
				offset += chunkSize;
			}
			leftover = merged.slice(offset);
		}
		if (leftover.byteLength > 0) {
			yield leftover.buffer as ArrayBuffer;
		}
	} finally {
		reader.releaseLock();
	}
}

/**
 * Transcribes a single audio chunk using the Whisper‑large‑v3‑turbo model.
 * The function converts the audio chunk to a Base64-encoded string and
 * sends it to the model via the AI binding.
 *
 * @param chunkBuffer - The audio chunk as an ArrayBuffer.
 * @param env - The Cloudflare Worker environment, including the AI binding.
 * @returns The transcription text from the model.
 */
async function transcribeChunk(chunkBuffer: ArrayBuffer, env: Env): Promise<string> {
	const base64 = Buffer.from(chunkBuffer).toString('base64');
	const res = await env.AI.run('@cf/openai/whisper-large-v3-turbo', {
		audio: base64,
		// Optional parameters (uncomment and set if needed):
		// task: "transcribe",   // or "translate"
		// language: "en",
		// vad_filter: "false",
		// initial_prompt: "Provide context if needed.",
		// prefix: "Transcription:",
	});
	return res.text; // Assumes the transcription result includes a "text" property.
}

/**
 * Streams the audio file from the given URL and transcribes chunk by chunk.
 * The next chunk is fetched while the current one is being transcribed, so
 * neither the whole audio file nor all chunks are held in memory at once.
 * Only the accumulated transcript text is retained.
 *
 * @param audioUrl - The URL of the audio file to transcribe.
 * @param env - The Cloudflare Worker environment, including the AI binding.
 * @returns The full transcription text from the model.
 */
export async function transcribeAudio(audioUrl: string, env: Env): Promise<string> {
	const response = await fetch(audioUrl, { redirect: 'follow' });
	if (!response.ok) {
		throw new Error(`Failed to fetch audio: ${response.status}`);
	}
	if (!response.body) {
		throw new Error('Failed to fetch audio: empty response body');
	}

	const chunks = streamAudioChunks(response.body);
	let transcript = '';
	let chunkCount = 0;
	let totalBytes = 0;
	let nextChunk = chunks.next();
	while (true) {
		const current = await nextChunk;
		if (current.done) break;
		// Start pulling the next chunk now; it downloads while this one transcribes.
		nextChunk = chunks.next();
		chunkCount++;
		totalBytes += current.value.byteLength;

		let chunkTranscript = '';
		try {
			chunkTranscript = await transcribeChunk(current.value, env);
		} catch (error) {
			chunkTranscript = '[Error transcribing chunk]\n';
		}
		transcript += chunkTranscript;
	}
	console.log(
		`audioTranscriber: done chunks=${chunkCount} audioBytes=${totalBytes} transcriptChars=${transcript.length}`,
	);
	return transcript;
}
