import { NovaSession, type NovaAiLike } from './novaTranscriber';
import { generateStructuredNotes } from './structuredNotesGenerator';

/**
 * Live recording relay: the backend connects here over WebSocket (service
 * key header), streams LINEAR16 PCM frames from the browser through, and
 * streams Nova-3 interim/final transcript events back. On stop, it
 * finishes the session, generates titled structured notes, and sends one
 * final `complete` JSON message before closing both sockets.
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

	let session: NovaSession;
	try {
		const ai = env.AI as unknown as NovaAiLike;
		session = await NovaSession.connect(
			ai,
			{ sampleRate: 16_000 },
			{
				onInterim: (text, detectedLanguage) => sendJson({ type: 'interim', text, detectedLanguage }),
				onFinal: (text, detectedLanguage) => sendJson({ type: 'final', text, detectedLanguage }),
			},
		);
	} catch (error) {
		console.log(`liveRelay: Nova-3 connect failed: ${String(error)}`);
		try {
			server.close();
		} catch {
			// Socket may already be closed.
		}
		return new Response(JSON.stringify({ error: 'Nova-3 connection failed' }), {
			status: 502,
			headers: { 'Content-Type': 'application/json' },
		});
	}

	let finishing = false;
	let cancelled = false;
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
						const { fullTranscript, detectedLanguage } = await session.finish();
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
						session.close();
						// Deliberately do not close the client socket here: closing
						// immediately after sendJson can drop the completion message
						// before it flushes to the backend. The backend closes its
						// worker socket during cleanup after persisting the note,
						// which closes this side via the server close event.
					}
				})();
				ctx.waitUntil(done);
			} else if (message.type === 'cancel') {
				cancelled = true;
				session.close();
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
			.then(() => session.sendPcm(bytes))
			.catch((error: unknown) => {
				pumpError ??= error instanceof Error ? error : new Error(String(error));
				console.log(`liveRelay: pumping audio failed: ${String(error)}`);
			});
	});

	server.addEventListener('close', () => {
		if (!finishing && !cancelled) {
			session.close();
		}
	});

	return new Response(null, { status: 101, webSocket: client });
}
