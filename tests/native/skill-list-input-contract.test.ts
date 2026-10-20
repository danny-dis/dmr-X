import { expect, test } from 'bun:test';
import { SkillListQuerySchema, type SkillListQuery } from '../../services/agent-registry/src/skill-schema.js';

const emptyQuery: SkillListQuery = {};
const searchQuery: SkillListQuery = { search: 'example' };
const explicitLimitQuery: SkillListQuery = { limit: 100 };

test('skill-list input accepts omitted limit while parsing supplies the default', () => {
  expect(SkillListQuerySchema.parse(emptyQuery)).toEqual({ limit: 20 });
  expect(SkillListQuerySchema.parse(searchQuery)).toEqual({ search: 'example', limit: 20 });
  expect(SkillListQuerySchema.parse(explicitLimitQuery)).toEqual({ limit: 100 });
});

test('skill-list input retains its existing minimum and maximum constraints', () => {
  expect(SkillListQuerySchema.safeParse({ limit: 0 }).success).toBe(false);
  expect(SkillListQuerySchema.safeParse({ limit: 101 }).success).toBe(false);
  expect(SkillListQuerySchema.safeParse({ limit: 1 }).success).toBe(true);
});
