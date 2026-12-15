import { sturcturedNotesGeneratorPrompt } from './constants/prompts/structuredNoteGeneratorPrompt';

/**
 * Generates structured notes from raw transcription text.
 *
 * @param {string} text Raw transcription text.
 * @param {Env} env The Cloudflare environment object.
 * @returns {Promise<string>} The generated structured notes.
 * @throws {Error} If there's an error generating the structured notes.
 */
// Llama 4 Scout replaces @cf/meta/llama-3-8b-instruct, deprecated 2026-05-30
// (AiError 5028 on every call). Same prompt -> response shape, 131k context
// (up from ~8k), $0.27/M input and $0.85/M output tokens at time of writing.
// If Cloudflare deprecates this model too, swap this one constant.
const STRUCTURED_NOTES_MODEL = '@cf/meta/llama-4-scout-17b-16e-instruct';

export async function generateStructuredNotes(text: string, env: Env): Promise<string> {
	const prompt = sturcturedNotesGeneratorPrompt(text);
	let structuredNotes = '';
	try {
		const response = await env.AI.run(STRUCTURED_NOTES_MODEL, {
			prompt,
		});
		structuredNotes = response.response!; // Assumes the response includes a "response" property.
	} catch (error) {
		throw new Error(`Failed to generate structured notes: ${error}`);
	}
	return structuredNotes;
}
