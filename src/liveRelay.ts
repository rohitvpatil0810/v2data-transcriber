import { NovaSession, type NovaAiLike } from './novaTranscriber';
import { generateStructuredNotes } from './structuredNotesGenerator';

/**
 * Live recording relay: the backend connects here over WebSocket (service
 * key header), streams LINEAR16 PCM frames from the browser through, and
 * streams Nova-3 interim/final transcript events back. On stop, it
 * finishes the session, generates titled structured notes, and sends one
 * final `complete` JSON message before the backend closes this socket
 * after persisting the note.
 *
 * The upgrade completes immediately: Nova-3 connects in the background
 * (with retries) while incoming frames buffer through the pump chain, so
 * a slow or failing upstream connect can never hang the HTTP upgrade.
 *
 * Protocol (JSON text unless noted):
 *   backend -> worker:   binary PCM frames; {"type":"stop"}; {"type":"cancel"}
 *   worker  -> backend:  {"type":"interim","text":...,"detectedLanguage":...}
 *                        {"type":"final","text":...,"detectedLanguage":...}
 *                        {"type":"complete",title,structuredNotes,fullTranscript,detectedLanguage}
 *                        {"type":"error","message":...}
 */
export async function handleLiveUpgrade(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	const apiKey = request.headers.get('X-API-Key');
	if (!apiKey || apiKey !== env.SECRET_API_KEY) {
		return new Response('Unauthorized Access', { status: 401 });
	}

	const pair = new WebSocketPair();
	const client = pair[0];
	const server = pair[1];
	server.accept();

	const sendJson = (payload: Record<string, unknown>) => {
		try {
			server.send(JSON.stringify(payload));
		} catch {
			// Client socket may already be closed.
		}
	};

	let session: NovaSession | null = null;
	let cancelled = false;

	// Connect in the background: returning the 101 response must not wait
	// on upstream retries, or the runtime cancels the hung upgrade request.
	const sessionReady: Promise<NovaSession> = (async () => {
		try {
			const ai = env.AI as unknown as NovaAiLike;
			const connected = await NovaSession.connect(
				ai,
				{ sampleRate: 16_000 },
				{
					onInterim: (text, detectedLanguage) => sendJson({ type: 'interim', text, detectedLanguage }),
					onFinal: (text, detectedLanguage) => sendJson({ type: 'final', text, detectedLanguage }),
				},
			);
			session = connected;
			if (cancelled) {
				connected.close();
			}
			return connected;
		} catch (error) {
			console.log(`liveRelay: Nova-3 connect failed: ${String(error)}`);
			if (!cancelled) {
				sendJson({ type: 'error', message: 'Transcription service unavailable' });
			}
			throw error;
		}
	})();
	ctx.waitUntil(sessionReady.catch(() => {}));

	let finishing = false;
	let pumpChain: Promise<void> = Promise.resolve();
	let pumpError: Error | null = null;

	server.addEventListener('message', (event: MessageEvent) => {
		if (typeof event.data === 'string') {
			let message: { type?: string };
			try {
				message = JSON.parse(event.data) as { type?: string };
			} catch {
				return;
			}

			if (message.type === 'stop' && !finishing) {
				finishing = true;
				const done = (async () => {
					try {
						await pumpChain;
						if (pumpError) throw pumpError;
						const readySession = await sessionReady;
						const { fullTranscript, detectedLanguage } = await readySession.finish();
						const { title, structuredNotes } = await generateStructuredNotes(fullTranscript, env);
						sendJson({ type: 'complete', title, structuredNotes, fullTranscript, detectedLanguage });
						console.log(
							`liveRelay: complete sent titleLength=${title.length} notesLength=${structuredNotes.length} ` +
								`transcriptChars=${fullTranscript.length} detectedLanguage=${detectedLanguage ?? 'unknown'}`,
						);
					} catch (error) {
						console.log(`liveRelay: finish failed: ${String(error)}`);
						sendJson({ type: 'error', message: 'Transcription failed' });
					} finally {
						session?.close();
						// Deliberately do not close the client socket here: closing
						// immediately after a send can drop the queued message
						// before it flushes to the backend. The backend closes its
						// worker socket during cleanup after persisting the note,
						// which closes this side via the server close event.
					}
				})();
				ctx.waitUntil(done);
			} else if (message.type === 'cancel') {
				cancelled = true;
				session?.close();
				try {
					server.close();
				} catch {
					// Socket may already be closed.
				}
			}
			return;
		}

		const bytes =
			event.data instanceof ArrayBuffer
				? new Uint8Array(event.data)
				: event.data instanceof Uint8Array
					? event.data
					: null;
		if (!bytes || bytes.byteLength === 0) return;

		pumpChain = pumpChain
			.then(async () => {
				const readySession = await sessionReady;
				await readySession.sendPcm(bytes);
			})
			.catch((error: unknown) => {
				pumpError ??= error instanceof Error ? error : new Error(String(error));
				console.log(`liveRelay: pumping audio failed: ${String(error)}`);
			});
	});

	server.addEventListener('close', () => {
		if (!finishing && !cancelled) {
			cancelled = true;
			session?.close();
		}
	});

	return new Response(null, { status: 101, webSocket: client });
}
