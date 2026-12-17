import { Buffer } from 'node:buffer';
import { transcribeAudio } from './audioTranscriber';
import { handleLiveUpgrade } from './liveRelay';
import { transcribeSegmentsWithNova, type TranscriptionSegmentInput } from './novaTranscriber';
import { generateStructuredNotes } from './structuredNotesGenerator';

/**
 * Welcome to Cloudflare Workers! This is your first worker.
 *
 * - Run `npm run dev` in your terminal to start a development server
 * - Open a browser tab at http://localhost:8787/ to see your worker in action
 * - Run `npm run deploy` to publish your worker
 *
 * Bind resources to your worker in `wrangler.jsonc`. After adding bindings, a type definition for the
 * `Env` object can be regenerated with `npm run cf-typegen`.
 *
 * Learn more at https://developers.cloudflare.com/workers/
 */

export default {
	async fetch(request, env, ctx): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname === '/live') {
			if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
				return new Response('WebSocket upgrade required', { status: 400 });
			}
			return handleLiveUpgrade(request, env, ctx);
		}

		if (request.method === 'POST') {
			try {
				// require API Key to access
				const apiKey = request.headers.get('X-API-Key');
				if (!apiKey || apiKey !== env.SECRET_API_KEY) {
					return new Response('Unauthorized Access', { status: 401 });
				}

				const contentType = request.headers.get('Content-Type');

				if (contentType !== 'application/json') {
					return new Response('Unsupported Content-Type', { status: 400 });
				}

				const body: {
					audioUrl?: string;
					segments?: TranscriptionSegmentInput[];
					sampleRate?: number;
					language?: string;
				} = await request.json();

				let fullTranscript: string;
				let detectedLanguage: string | null = null;

				if (Array.isArray(body.segments) && body.segments.length > 0) {
					// Streaming path: backend-segmented WAV audio pumped into Nova-3.
					console.log(
						`[worker] mode=nova-segments segments=${body.segments.length} sampleRate=${body.sampleRate ?? 16000} language=${body.language ?? 'auto'}`,
					);
					const transcription = await transcribeSegmentsWithNova(
						{ segments: body.segments, sampleRate: body.sampleRate, language: body.language },
						env,
					);
					fullTranscript = transcription.fullTranscript;
					detectedLanguage = transcription.detectedLanguage;
				} else if (body.audioUrl) {
					// Legacy path: whole-file URL transcribed with Whisper.
					console.log('[worker] mode=legacy-whisper');
					fullTranscript = await transcribeAudio(body.audioUrl, env);
				} else {
					return new Response('Missing audioUrl or segments', { status: 400 });
				}

				console.log(
					`[worker] transcription done transcriptChars=${fullTranscript.length} detectedLanguage=${detectedLanguage ?? 'unknown'}`,
				);
				const { title, structuredNotes } = await generateStructuredNotes(fullTranscript, env);
				console.log(
					`[worker] notes done titleLength=${title.length} notesLength=${structuredNotes.length}`,
				);

				return new Response(JSON.stringify({ title, structuredNotes, fullTranscript, detectedLanguage }), {
					status: 200,
					headers: { 'Content-Type': 'application/json' },
				});
			} catch (error) {
				console.log(error);
				return new Response('Internal Server Error', { status: 500 });
			}
		}
		return new Response('Only POST requests are allowed', { status: 405 });
	},
} satisfies ExportedHandler<Env>;
