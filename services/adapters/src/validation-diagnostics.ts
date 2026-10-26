/** Safe schema diagnostics only: never include upstream messages, input or context. */
const VALIDATION_FIELDS = new Set([
  'body', 'messages', 'content', 'role', 'tool_calls', 'tool_call_id', 'function',
  'name', 'arguments', 'type', 'tools', 'parameters', 'properties', 'required',
  'model', 'temperature', 'max_tokens', 'max_completion_tokens', 'response_format',
  'stream', 'tool_choice', 'parallel_tool_calls', 'input', 'top_p', 'seed', 'stop',
]);
const VALIDATION_CODES = new Set([
  'missing', 'string_type', 'string_too_short', 'string_too_long', 'list_type',
  'dict_type', 'literal_error', 'extra_forbidden', 'value_error', 'json_invalid',
  'union_tag_invalid', 'union_tag_not_found', 'int_type', 'float_type', 'bool_type',
  'model_attributes_type', 'enum', 'none_required', 'greater_than', 'less_than',
  'greater_than_equal', 'less_than_equal', 'too_long', 'too_short',
]);

export interface ValidationIssueSummary { path: string; code: string }

/** Classify complete RAW evidence, never a lossy display summary. Above the
 * display limits or with any malformed/unknown issue, fail closed without
 * scanning or retaining discarded tails. Only known local constraints recover. */
export function validationRecoveryCategory(data: unknown): 'context_window' | 'provider_constraint' | undefined {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined;
  const detail = (data as Record<string, unknown>).detail;
  if (!Array.isArray(detail) || !detail.length || detail.length > 5) return undefined;
  for (const item of detail) {
    if (!item || typeof item !== 'object' || Array.isArray(item) ||
        !Array.isArray(item.loc) || !item.loc.length || item.loc.length > 8 ||
        typeof item.type !== 'string' || !VALIDATION_CODES.has(item.type)) return undefined;
    for (const segment of item.loc) {
      if (typeof segment === 'string' && VALIDATION_FIELDS.has(segment)) continue;
      if (typeof segment === 'number' && Number.isSafeInteger(segment) && segment >= 0 && segment <= 1_000_000) continue;
      return undefined;
    }
  }
  const issues = summarizeValidationIssues(data);
  const bounds = new Set(['less_than', 'less_than_equal', 'greater_than', 'greater_than_equal']);
  if (issues.length && issues.every(issue =>
    /^body\.(max_tokens|max_completion_tokens)$/.test(issue.path) &&
    (issue.code === 'less_than' || issue.code === 'less_than_equal'))) return 'context_window';
  if (issues.length && issues.every(issue =>
    /^body\.(max_tokens|max_completion_tokens|temperature|top_p|seed|stop|response_format|tool_choice|parallel_tool_calls|model)$/.test(issue.path) &&
    (bounds.has(issue.code) || ['enum', 'literal_error', 'extra_forbidden'].includes(issue.code)))) return 'provider_constraint';
  return undefined;
}

/** Unknown field names/codes may contain caller data, so replace rather than echo. */
export function summarizeValidationIssues(data: unknown): ValidationIssueSummary[] {
  if (!data || typeof data !== 'object') return [];
  const detail = (data as Record<string, unknown>).detail;
  if (!Array.isArray(detail)) return [];
  const issues: ValidationIssueSummary[] = [];
  for (const item of detail.slice(0, 5)) {
    if (!item || typeof item !== 'object' || !Array.isArray(item.loc)) continue;
    const parts: string[] = [];
    for (const segment of item.loc.slice(0, 8)) {
      if (typeof segment === 'number' && Number.isSafeInteger(segment) && segment >= 0 && segment <= 1_000_000) {
        parts.push(`[${segment}]`);
      } else if (typeof segment === 'string' && VALIDATION_FIELDS.has(segment)) {
        parts.push(`${parts.length ? '.' : ''}${segment}`);
      } else {
        parts.push('[field]');
      }
    }
    const code = typeof item.type === 'string' && VALIDATION_CODES.has(item.type) ? item.type : 'validation_error';
    issues.push({ path: parts.join('') || 'body', code });
  }
  return issues;
}
