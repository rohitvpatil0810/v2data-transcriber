import { describe, it, expect } from 'vitest';
import { parseStructuredNotesResponse, STRUCTURED_NOTES_SCHEMA } from '../src/structuredNotesGenerator';

describe('parseStructuredNotesResponse', () => {
	it('accepts the parsed object returned when guided_json is used', () => {
		const raw = { title: 'Budget review', structuredNotes: 'Spend is up 12 percent.' };
		expect(parseStructuredNotesResponse(raw)).toEqual(raw);
	});

	it('parses guided JSON output', () => {
		const raw = JSON.stringify({
			title: 'Weekly standup: launch moved',
			structuredNotes: '## Decisions\n- Launch moves to next month.',
		});
		expect(parseStructuredNotesResponse(raw)).toEqual({
			title: 'Weekly standup: launch moved',
			structuredNotes: '## Decisions\n- Launch moves to next month.',
		});
	});

	it('extracts the JSON object when prose surrounds it', () => {
		const raw = 'Here is the result:\n{"title":"Budget review","structuredNotes":"Spend is up."}\nDone.';
		expect(parseStructuredNotesResponse(raw)).toEqual({
			title: 'Budget review',
			structuredNotes: 'Spend is up.',
		});
	});

	it('salvages title and notes from JSON truncated at max_tokens', () => {
		const raw = '{"title":"Budget review: spend up","structuredNotes":"Spend is up.\\n\\n- Hold the January campaign.';
		expect(parseStructuredNotesResponse(raw)).toEqual({
			title: 'Budget review: spend up',
			structuredNotes: 'Spend is up.\n\n- Hold the January campaign.',
		});
	});

	it('falls back to deriving a title from the first heading', () => {
		const raw = '## Budget Review\n\nSpend is up 12 percent.';
		expect(parseStructuredNotesResponse(raw)).toEqual({
			title: 'Budget Review',
			structuredNotes: raw,
		});
	});

	it('falls back to the first line when output is not JSON', () => {
		const raw = 'Launch moved to next month.\n\nPriya owns the budget follow-up.';
		expect(parseStructuredNotesResponse(raw).title).toBe('Launch moved to next month');
	});
});

describe('STRUCTURED_NOTES_SCHEMA', () => {
	it('requires title and structuredNotes', () => {
		expect(STRUCTURED_NOTES_SCHEMA.required).toEqual(['title', 'structuredNotes']);
	});
});
