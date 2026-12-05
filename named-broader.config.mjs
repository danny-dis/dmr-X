import base from './named-qualification.config.mjs';
export default {...base, test:{...base.test, include:[
  'tests/unit/mcp-agent-output-cap.test.ts',
  'tests/unit/agent-dispatch.test.ts',
  'tests/unit/agent-chat-instance-binding.test.ts',
  'tests/unit/agent-schema.test.ts',
  'tests/unit/agent-free-admission-policy-review.test.ts',
  'tests/unit/agent-admission-boundaries.test.ts',
  'tests/unit/mcp-tenant-key.test.ts',
  'tests/unit/mcp-tool-restrictions.test.ts',
  'tests/unit/agent-cancel-admission.test.ts',
  'tests/unit/agent-mutable-readback.test.ts'
]}};
