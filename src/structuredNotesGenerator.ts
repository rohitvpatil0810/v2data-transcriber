import { sturcturedNotesGeneratorPrompt } from './constants/prompts/structuredNoteGeneratorPrompt';

export interface StructuredNotesResult {
	title: string;
	structuredNotes: string;
}

// Llama 4 Scout replaces @cf/meta/llama-3-8b-instruct, deprecated 2026-05-30
// (AiError 5028 on every call). Same prompt -> response shape, 131k context
// (up from ~8k), $0.27/M input and $0.85/M output tokens at time of writing.
// If Cloudflare deprecates this model too, swap this one constant.
const STRUCTURED_NOTES_MODEL = '@cf/meta/llama-4-scout-17b-16e-instruct';

/**
 * Guided decoding constrains the model to valid JSON with exactly these
 * keys, so the title never has to be parsed out of free-form text.
 */
export const STRUCTURED_NOTES_SCHEMA = {
	type: 'object',
	properties: {
		title: { type: 'string' },
		structuredNotes: { type: 'string' },
	},
	required: ['title', 'structuredNotes'],
	additionalProperties: false,
} as const;

function cleanTitle(value: string): string {
	return value
		.trim()
		.replace(/\s+/g, ' ')
		.replace(/^["']+/, '')
		.replace(/["']+$/, '')
		.replace(/\.+$/, '')
		.trim();
}

function deriveTitleFromNotes(notes: string): string {
	const firstLine = notes
		.split('\n')
		.map((line) => line.trim())
		.find((line) => line.length > 0);
	if (!firstLine) return '';
	const cleaned = cleanTitle(firstLine.replace(/^#{1,6}\s*/, ''));
	if (cleaned.length <= 80) return cleaned;
	const cut = cleaned.slice(0, 80);
	const lastSpace = cut.lastIndexOf(' ');
	return (lastSpace > 40 ? cut.slice(0, lastSpace) : cut).trim();
}

/**
 * Parses the model response into {title, structuredNotes}. Guided decoding
 * should already return pure JSON; the substring extraction and title
 * derivation are fallbacks so a misbehaving response degrades to plain
 * notes instead of failing the whole request.
 */
export function parseStructuredNotesResponse(raw: unknown): StructuredNotesResult {
	// With guided_json the binding returns the parsed object directly;
	// without it the response is a JSON string. Accept both shapes.
	if (raw !== null && typeof raw === 'object') {
		const parsed = raw as Partial<Record<keyof StructuredNotesResult, unknown>>;
		if (typeof parsed.title === 'string' && typeof parsed.structuredNotes === 'string') {
			const title = cleanTitle(parsed.title) || deriveTitleFromNotes(parsed.structuredNotes);
			return { title, structuredNotes: parsed.structuredNotes.trim() };
		}
	}

	const rawText = typeof raw === 'string' ? raw : '';
	const candidates = [rawText.trim()];
	const start = rawText.indexOf('{');
	const end = rawText.lastIndexOf('}');
	if (start >= 0 && end > start) candidates.push(rawText.slice(start, end + 1));

	for (const candidate of candidates) {
		try {
			const parsed = JSON.parse(candidate) as Partial<Record<keyof StructuredNotesResult, unknown>>;
			if (typeof parsed.title === 'string' && typeof parsed.structuredNotes === 'string') {
				const title = cleanTitle(parsed.title) || deriveTitleFromNotes(parsed.structuredNotes);
				return { title, structuredNotes: parsed.structuredNotes.trim() };
			}
		} catch {
			// Try the next candidate / fallback below.
		}
	}

	const notes = rawText.trim();
	return { title: deriveTitleFromNotes(notes), structuredNotes: notes };
}

/**
 * Generates a summarized title and structured notes from raw transcription
 * text as one guided-JSON model call.
 */
export async function generateStructuredNotes(text: string, env: Env): Promise<StructuredNotesResult> {
	const prompt = sturcturedNotesGeneratorPrompt(text);
	try {
		const response = await env.AI.run(STRUCTURED_NOTES_MODEL, {
			prompt,
			guided_json: STRUCTURED_NOTES_SCHEMA,
		});
		return parseStructuredNotesResponse(response.response!);
	} catch (error) {
		throw new Error(`Failed to generate structured notes: ${error}`);
	}
}
