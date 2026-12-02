import { fileURLToPath } from 'node:url';
const previous = process.env.STORY_IDEA_TEST_PROJECT;
process.env.STORY_IDEA_TEST_PROJECT = fileURLToPath(new URL('../', import.meta.url));
try { await import('../.agents/skills/story-idea-workflow/scripts/project-test.mjs'); }
finally { if (previous === undefined) delete process.env.STORY_IDEA_TEST_PROJECT; else process.env.STORY_IDEA_TEST_PROJECT = previous; }