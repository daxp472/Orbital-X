import { state, persistState } from '../state/store.js';
import { invoke } from '../services/tauri.js';
import { showToast } from '../services/notifications.js';
import { showConfirmDialog } from '../services/dialogs.js';
import { getFeedbackData } from '../services/feedback.js';
import { recordExecutionEngineNode, recordExecutionRamActivity } from './execution-inspector.js';

const MENTION_LINE_CAP = 300;
function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export const runtimeState = {
  isLoopRunning: false,
  timestampIntervalId: null,
  liveActivityTimerId: null,
  liveActivityStartTime: null,
  activeTurnId: null,
  activeTurnCard: null,
  activeTurnToolCount: 0,
  activeTurnActivityTray: null,
  activeReconCluster: null,
  modularReconCluster: null,
  pendingImages: [],
  queuedAttachments: [],
  queuedMessages: [],
  promptHistory: [],
  promptHistoryIndex: -1,
  currentPromptDraft: '',
};

const _hooks = {};
export function registerContextHooks(hooks) {
  Object.assign(_hooks, hooks);
}
function appendTimelineCard(...a) { return _hooks.appendTimelineCard?.(...a); }
function updateContextMeter(...a) { return _hooks.updateContextMeter?.(...a); }
function renderFullTimeline(...a) { return _hooks.renderFullTimeline?.(...a); }

// ==========================================================================
// Orbital X — Intelligent Context Engine (context-engine.js)
//
// Structures local & cloud prompts deterministically:
//   [SYSTEM & PERSONA] -> [ACTIVE SKILL] -> [LIVE TODO PLAN] ->
//   [FOCUSED AST & MEMORY SLICE] -> [CONVERSATION HISTORY]
// Plus automatic mid-session Context Compaction before hitting num_ctx.
// ==========================================================================

export function estimateTokens(text) {
  if (!text) return 0;
  return Math.ceil(String(text).length / 3.6);
}

export function estimateMessagesTokens(messages = []) {
  let total = 0;
  for (const m of messages) {
    total += estimateTokens(typeof m.content === 'string' ? m.content : JSON.stringify(m.content || ''));
    if (Array.isArray(m.tool_calls)) {
      total += estimateTokens(JSON.stringify(m.tool_calls));
    }
  }
  return total;
}

export function needsAutoCompaction(messages, numCtx = 16384, systemPromptTokens = 0) {
  const used = estimateMessagesTokens(messages) + systemPromptTokens;
  return used >= Math.floor(numCtx * 0.82);
}

/**
 * Compacts older tool-call outputs and turns into a concise structured summary
 * while preserving the newest 4 messages and all key decisions/files touched.
 */
export function compactMessages(messages = [], activeExecutionMemory = {}) {
  if (!Array.isArray(messages) || messages.length <= 6) {
    return { compacted: false, messages };
  }

  const preserveTailCount = 4;
  const head = messages.slice(0, messages.length - preserveTailCount);
  const tail = messages.slice(-preserveTailCount);

  const userGoals = [];
  const filesMentioned = new Set();
  const toolOutcomes = [];

  for (const msg of head) {
    const content = String(msg.content || '');
    if (msg.role === 'user' && content.trim()) {
      userGoals.push(content.split('\n')[0].slice(0, 140));
    } else if (msg.role === 'tool') {
      const snippet = content.replace(/\s+/g, ' ').slice(0, 110);
      toolOutcomes.push(`• ${msg.name || 'tool'}: ${snippet}`);
    }
    const matches = content.match(/[a-zA-Z0-9_./\\-]+\.(rs|ts|tsx|js|jsx|py|css|html|json|md)/g);
    if (matches) {
      matches.slice(0, 8).forEach(f => filesMentioned.add(f));
    }
  }

  const recentActions = Array.isArray(activeExecutionMemory.completedActions)
    ? activeExecutionMemory.completedActions.slice(-8)
    : [];

  const summaryBlock = [
    '## [COMPACTED SESSION CONTEXT SUMMARY]',
    userGoals.length ? `**User Goals:**\n${userGoals.slice(-4).map(g => `- ${g}`).join('\n')}` : '',
    filesMentioned.size ? `**Files Touched/Inspected:** ${[...filesMentioned].slice(0, 15).join(', ')}` : '',
    recentActions.length ? `**Verified Completed Actions:**\n${recentActions.map(a => `- ${a}`).join('\n')}` : '',
    toolOutcomes.length ? `**Earlier Tool Results (Condensed):**\n${toolOutcomes.slice(-6).join('\n')}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  return {
    compacted: true,
    removedCount: head.length,
    messages: [
      { role: 'user', content: summaryBlock, timestamp: Date.now() },
      ...tail,
    ],
  };
}

export function buildLiveTodoBlock(plan) {
  if (!plan || !Array.isArray(plan.tasks) || plan.tasks.length === 0) return '';
  const lines = plan.tasks.map((t, idx) => {
    const mark = t.status === 'completed' ? '[✓]' : (t.status === 'in_progress' ? '[→]' : '[ ]');
    return `${mark} ${idx + 1}. ${t.title || t.objective || t.id} (${t.status || 'pending'})`;
  });
  return `\n\n## [LIVE EXECUTION TODO PLAN]\n${lines.join('\n')}`;
}

export function buildMcpCapabilitiesBlock(servers = [], promptText = '') {
  const active = (Array.isArray(servers) ? servers : []).filter(
    (s) => !s.disabled && s.status === 'connected' && (s.tools?.length || s.resources?.length)
  );
  if (active.length === 0) return '';

  const taggedServers = new Set(
    [...(String(promptText || '').matchAll(/@mcp:([a-zA-Z0-9_-]+)/g))].map((m) => m[1].toLowerCase())
  );

  // Stage 1 Progressive Disclosure: compact 1-line catalog for all enabled MCP servers.
  // Only expand full tool schemas for servers explicitly tagged via @mcp:<server> in the prompt.
  const catalogLines = [
    '\n\n[ENABLED MCP SERVERS — Call `inspect_mcp_server` to load tools/docs when external integration is needed]',
  ];
  for (const srv of active) {
    const toolCount = (srv.tools || []).length;
    const sampleTools = (srv.tools || []).slice(0, 4).map(t => t.name || t.namespacedName).join(', ');
    catalogLines.push(`- ${srv.name}: ${toolCount} tool(s)${sampleTools ? ` (${sampleTools})` : ''}`);
  }

  const tagged = active.filter(s => taggedServers.has(String(s.name).toLowerCase()));
  if (tagged.length > 0) {
    catalogLines.push('\n## [PINNED MCP SERVER SCHEMAS]');
    for (const srv of tagged.slice(0, 4)) {
      catalogLines.push(`### Server: ${srv.name} (TAGGED IN PROMPT)`);
      for (const tool of (srv.tools || []).slice(0, 20)) {
        const schema = tool.inputSchema || {};
        const props = schema.properties || {};
        const required = Array.isArray(schema.required) ? schema.required : [];
        const argList = Object.keys(props)
          .slice(0, 8)
          .map((k) => (required.includes(k) ? `${k}*` : k))
          .join(', ');
        const desc = String(tool.description || '').replace(/\s+/g, ' ').slice(0, 110);
        catalogLines.push(`- \`${tool.namespacedName}\`(${argList}): ${desc}`);
      }
    }
  }

  return catalogLines.join('\n');
}

export function filterSchemasForTurn({
  mode = 'dev',
  interactionType = 'chat',
  brainstorm = false,
  promptText = '',
  mcpServers = [],
  ramEnabled = false,
  parallelAgentsEnabled = true,
  isSubagent = false,
  provider = state.ai?.provider || 'ollama',
  model = state.ai?.model || '',
  explicitSkillIds = [],
  hasRecentCommandError = false,
} = {}) {
  const prompt = String(promptText || '');
  const isReadOnlyMode = interactionType === 'ask' || mode === 'ask' || brainstorm === true;
  const wantsWeb = /@(web)\b|\b(search the web|web search|fetch url|look up online|latest docs|browse url)\b|https?:\/\//i.test(prompt);
  const wantsGit = /\b(git|commit|diff|branch|stash|blame|cherry-pick)\b/i.test(prompt);
  const wantsSkills = (Array.isArray(explicitSkillIds) && explicitSkillIds.length > 0) || /(?:^|\s)\/skill\b/i.test(prompt);
  const wantsParallel = /\b(parallel|subagent|sub-agent|audit\s+(?:all|multiple|frontend.*backend))\b/i.test(prompt);

  const connectedMcp = Array.isArray(mcpServers)
    ? mcpServers.filter((s) => !s.disabled && s.status === 'connected' && (s.tools?.length || s.resources?.length))
    : [];
  const lowerPrompt = prompt.toLowerCase();
  const wantsMcp = connectedMcp.length > 0 && (
    /@mcp/i.test(prompt) ||
    /(?:^|\s)\/mcp\b/i.test(prompt) ||
    /\b(mcp|external integration|database|postgres|supabase|notion|linear|slack|github|figma|browser|puppeteer)\b/i.test(prompt) ||
    connectedMcp.some((s) => lowerPrompt.includes(String(s.name || '').toLowerCase()))
  );

  // Small local Ollama models (<= 14B) emit native JSON tool_calls much more reliably
  // when given the Core 6 Tool Set unless /mcp, /skill, or parallel subagents are explicitly invoked.
  const isLargeModel = /\b(?:27|30|32|34|70|72|120|405)b\b/i.test(String(model || ''));
  const isSmallLocalOllama = String(provider || '').toLowerCase() === 'ollama' && !isLargeModel;

  let allow;
  if (isReadOnlyMode) {
    allow = [
      'list_files',
      'read_file',
      'read_file_lines',
      'search_files',
      'search_codebase_index',
      'find_symbol',
      'query_code_graph',
      'get_project_structure',
    ];
  } else if (isSmallLocalOllama && !isSubagent) {
    allow = [
      'write_file',
      'patch_file',
      'edit_symbol_body',
      'read_file',
      'list_files',
      'search_files',
      'search_codebase_index',
      'run_command',
      'run_project_tests',
    ];
    if (wantsSkills) allow.push('read_skill');
    if (wantsParallel && parallelAgentsEnabled) allow.push('spawn_parallel_subagents');
    if (wantsWeb || hasRecentCommandError) allow.push('web_search');
  } else {
    allow = [
      'list_files',
      'read_file',
      'read_file_lines',
      'write_file',
      'patch_file',
      'edit_symbol_body',
      'delete_file',
      'create_directory',
      'search_files',
      'search_codebase_index',
      'find_symbol',
      'query_code_graph',
      'get_project_structure',
      'run_command',
      'run_project_tests',
      'update_task_plan',
      'web_search',
    ];
  }

  if (!isSmallLocalOllama && (ramEnabled || isReadOnlyMode)) {
    allow.push('recall_ram_context');
  }
  if (!isSmallLocalOllama && !isReadOnlyMode && !isSubagent && parallelAgentsEnabled) {
    allow.push('spawn_parallel_subagents');
  }
  if (wantsWeb) {
    allow.push('web_search', 'fetch_page');
  }
  if (!isSmallLocalOllama && !isReadOnlyMode && wantsGit) {
    allow.push('git_status', 'git_diff');
  }
  if (wantsMcp) {
    allow.push('inspect_mcp_server', 'list_enabled_mcps');
    const taggedServers = new Set(
      [...prompt.matchAll(/@mcp:([a-zA-Z0-9_-]+)/g)].map((m) => m[1].toLowerCase())
    );
    const matchingServers = taggedServers.size > 0
      ? connectedMcp.filter((s) => taggedServers.has(String(s.name || '').toLowerCase()))
      : connectedMcp.filter((s) => lowerPrompt.includes(String(s.name || '').toLowerCase()));
    for (const srv of (matchingServers.length > 0 ? matchingServers : connectedMcp.slice(0, 1))) {
      for (const tool of (srv.tools || []).slice(0, 12)) {
        if (tool?.namespacedName) allow.push(tool.namespacedName);
      }
    }
  }

  const deduped = [...new Set(allow)].sort();
  // Compact schema footprint (~78 tok average per focused tool schema)
  const estimatedSchemaTokens = deduped.length * 78;
  return {
    allowedTools: deduped,
    estimatedSchemaTokens,
    schemaCount: deduped.length,
    categories: {
      readOnlyOnly: isReadOnlyMode,
      hasMcp: wantsMcp,
      hasWeb: wantsWeb,
      hasGit: !isReadOnlyMode && wantsGit,
    },
  };
}

/**
 * Immutable byte-identical system prompt prefix placed at `messages[0]`.
 * Zero dynamic timestamps, random IDs, step counters, active editor names, live TODO state,
 * or per-step RAG slices are allowed inside this prefix so Ollama & LM Studio preserve KV-cache hits.
 */
export function assembleStaticSystemPrefix({
  mode = 'dev',
  workspaceRoot = 'None',
  personaBlock = '',
  activeSkillDirectives = '',
  skillsDigest = '',
  mcpCapabilitiesBlock = '',
  promptPackText = '',
  taskPromptSection = '',
  modeInstructions = '',
  feedbackDirectives = '',
  schemaTokens = 0,
  parallelAgentsEnabled = true,
  isBrainstorm = false,
  isUltracode = false,
} = {}) {
  const parallelSubagentRule = parallelAgentsEnabled
    ? '\n- Parallel Subagents: When exploring a broad codebase, auditing multiple subsystems (Frontend + Backend + Security + DB), or touching 3+ independent modules, fan out 2–4 isolated workers with `spawn_parallel_subagents` instead of slow sequential reads.'
    : '';
  const brainstormDirective = isBrainstorm
    ? '\n\n## [BRAINSTORM MODE: PLAN-ONLY]\nBrainstorm mode is ON: plan-only, propose changes but do not write files. Use read-only tools (read_file, search_files, list_files, find_symbol, get_project_structure) and present your plan. File mutations are disabled.'
    : '';
  const ultracodeDirective = isUltracode
    ? '\n\n## [ULTRADEEP MODE: DEEP MULTI-FILE LOOP]\nUltracode mode is ON: execute deep multi-file edits with LSP diagnostics + VFS checkpoint verification before finishing. Maximize iteration budget for thorough multi-file changes. Verify each change with validate_changes and diagnostics before proceeding.'
    : '';

  const prefixText = `You are Orbital X, a fast Rust/Tauri AI coding IDE by Dax Patel & the Orbital X Team.
Mode: ${String(mode).toUpperCase()} | Workspace: ${workspaceRoot || 'None'}.

${modeInstructions}
${feedbackDirectives}

## [PRINCIPAL ENGINEER PROTOCOL]
Engineer production-ready code without rushing or cutting corners across all required layers:
1. Frontend: real state, loading/empty/error UI, validation, accessibility, \`package.json\`-accurate syntax.
2. Backend: clean routes/services, structured errors, idempotency, explicit contracts.
3. Backend Security: auth/authz on protected routes, input sanitization, CSRF/XSS/injection defenses, rate limiting, zero hardcoded secrets.
4. Isolation: tenant/user data isolation, least privilege, sandboxed boundaries.
5. Database & Security: normalized schemas, indexes, constraints, parameterized SQL only, safe migrations, row-level access control.

Rules:
- Act via tools (\`edit_symbol_body\`, \`patch_file\`, \`write_file\`, \`delete_file\`); if native tool calling is unavailable, wrap each complete file in \`<file path="relative/path/to/file.ext">...</file>\` XML tags. Never dump raw untagged multi-file code in prose; keep commentary crisp (2–4 sentences).
- Explore \`package.json\`/\`Cargo.toml\` and read targets before editing; preserve real logic. When modifying an existing function, class, method, or component, prefer \`edit_symbol_body\` (exact \`symbolName\` + complete replacement \`newBody\`) or \`patch_file\` instead of rewriting entire existing files with \`write_file\`.
- Verify multi-file edits (\`>=2\`) with build/type/test/LSP checks before concluding, and self-heal errors.
- Respect \`Ask\`/\`Brainstorm\` discussion intents by explaining cleanly without forcing mutations.
- Plan 3+ step/layer tasks with \`update_task_plan\`. Explore AST-first: \`get_project_structure\` -> \`find_symbol\`/\`query_code_graph\`/\`search_codebase_index\`/\`search_files\` -> \`read_file_lines\` (>250L).${parallelSubagentRule}
- Test-Driven Verification: Whenever writing tests, fixing failing tests, or implementing core logic in a repo with a test runner, call \`run_project_tests\`. If failures return, read \`file_path\` around \`line_number\`, apply a surgical \`edit_symbol_body\` / \`patch_file\` fix, and re-run \`run_project_tests\` until all tests pass.
- Progressive Discovery: call \`read_skill\` before matching tasks; call \`inspect_mcp_server\` when MCPs apply; ground unconfirmed paths/APIs with \`search_files\`/\`read_file\`/\`recall_ram_context\`.

## [ORBITAL X ERROR & RECOVERY REFERENCE]
- Read-Before-Write: Call \`read_file(path)\` first, then retry \`edit_symbol_body\` / \`patch_file\`.
- Policy / Type Restriction: If \`Type == Ask\`, inform the user to switch to \`Chat\`; if \`Mode == User\`, explain why confirmation is needed.
- Patch Anchor Mismatch: Use \`edit_symbol_body\` for clean symbol replacement or use the 35 numbered lines returned in the error to call \`patch_file\` with exact matching lines.
- Quality / Stub Gate: Replace placeholder comments (\`// ... go here\`) with complete SQL/JS/Rust logic and retry \`write_file\` / \`edit_symbol_body\`.
- Build / Runtime / Library Error: Call \`web_search("<error> <framework>")\` to verify modern API syntax, fix with \`edit_symbol_body\` / \`patch_file\`, and re-test.${mcpCapabilitiesBlock ? mcpCapabilitiesBlock : '\n- Built-in Tools Only: never call `mcp__*`.'}${skillsDigest}${promptPackText}${personaBlock}${activeSkillDirectives}${taskPromptSection}${brainstormDirective}${ultracodeDirective}`;

  const activeSkillsTokens = estimateTokens(`${skillsDigest}${activeSkillDirectives}`);
  const mcpSchemasTokens = estimateTokens(mcpCapabilitiesBlock);
  const totalStaticTokens = estimateTokens(prefixText);
  const toolSchemasTokens = Math.max(0, Number(schemaTokens) || 0);
  lastPromptBreakdown = {
    coreSystemTokens: Math.max(0, totalStaticTokens - activeSkillsTokens - mcpSchemasTokens),
    activeSkillsTokens,
    mcpSchemasTokens,
    toolSchemasTokens,
    projectMemoryTokens: 0,
  };
  return prefixText;
}

/**
 * Append-only dynamic context tail placed AFTER conversation history
 * so per-turn/per-step volatile blocks do not invalidate the cached prefix at `messages[0]`.
 */
export function assembleDynamicTailContext({
  missionAnchorBlock = '',
  activeEditorContext = '',
  verifiedKnowledgeBlock = '',
  liveTodoBlock = '',
  memoryContext = '',
  completedActionsBlock = '',
  userDecisionsBlock = '',
  continuityBlock = '',
  laneDirective = '',
  pageInBlock = '',
} = {}) {
  const parts = [
    missionAnchorBlock,
    activeEditorContext,
    verifiedKnowledgeBlock,
    liveTodoBlock,
    memoryContext,
    completedActionsBlock,
    userDecisionsBlock,
    continuityBlock,
    laneDirective,
    pageInBlock,
  ]
    .map((p) => String(p || '').trim())
    .filter(Boolean);

  if (parts.length === 0) return '';

  const tailText = `## [LIVE EXECUTION CONTEXT — DYNAMIC TAIL]\n${parts.join('\n\n')}`;
  if (lastPromptBreakdown) {
    lastPromptBreakdown.projectMemoryTokens = estimateTokens(`${memoryContext}${verifiedKnowledgeBlock}${pageInBlock}`);
  }
  return tailText;
}

export function assembleStructuredPrompt({
  mode = 'dev',
  workspaceRoot = 'None',
  activeEditorContext = '',
  personaBlock = '',
  activeSkillDirectives = '',
  skillsDigest = '',
  mcpCapabilitiesBlock = '',
  liveTodoBlock = '',
  memoryContext = '',
  completedActionsBlock = '',
  userDecisionsBlock = '',
  continuityBlock = '',
  promptPackText = '',
  taskPromptSection = '',
  modeInstructions = '',
  feedbackDirectives = '',
  verifiedKnowledgeBlock = '',
  schemaTokens = 0,
  parallelAgentsEnabled = true,
  isBrainstorm = false,
  isUltracode = false,
  missionAnchorBlock = '',
  laneDirective = '',
  pageInBlock = '',
} = {}) {
  const staticPrefix = assembleStaticSystemPrefix({
    mode,
    workspaceRoot,
    personaBlock,
    activeSkillDirectives,
    skillsDigest,
    mcpCapabilitiesBlock,
    promptPackText,
    taskPromptSection,
    modeInstructions,
    feedbackDirectives,
    schemaTokens,
    parallelAgentsEnabled,
    isBrainstorm,
    isUltracode,
  });
  const dynamicTail = assembleDynamicTailContext({
    missionAnchorBlock,
    activeEditorContext,
    verifiedKnowledgeBlock,
    liveTodoBlock,
    memoryContext,
    completedActionsBlock,
    userDecisionsBlock,
    continuityBlock,
    laneDirective,
    pageInBlock,
  });
  return dynamicTail ? `${staticPrefix}\n\n${dynamicTail}` : staticPrefix;
}


export const activeExecutionMemory = {
  completedActions: [], // strings of verified tool outputs / file changes
  userDecisions: [],    // user answers to questions and stated preferences
  lastTurn: null,       // { userPrompt, assistantSummary, filesTouched: [], toolsUsed: [] }
};


export function clearContextWindow() {
  const previousTurns = state.conversation.length;
  state.conversation = [];
  activeExecutionMemory.completedActions = [];
  activeExecutionMemory.userDecisions = [];
  activeExecutionMemory.lastTurn = null;

  // Do NOT wipe out timeline: preserve ongoing conversation in view
  const timeline = document.getElementById('agent-timeline');
  if (timeline) {
    const divider = document.createElement('div');
    divider.className = 'timeline-context-cleared-divider';
    divider.innerHTML = `
      <div style="display: flex; align-items: center; justify-content: center; gap: 8px; margin: 16px 0; color: var(--text-muted); font-size: 11px;">
        <span style="height: 1px; flex: 1; background: rgba(255, 255, 255, 0.08);"></span>
        <span style="display: inline-flex; align-items: center; gap: 5px; background: rgba(255, 255, 255, 0.04); padding: 3px 10px; border-radius: 12px; border: 1px solid rgba(255, 255, 255, 0.08);">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--accent-cyan)" stroke-width="2"><circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 14 14"></polyline></svg>
          Context window reset to 0 tokens • ${previousTurns} prior turns preserved in view
        </span>
        <span style="height: 1px; flex: 1; background: rgba(255, 255, 255, 0.08);"></span>
      </div>
    `;
    timeline.appendChild(divider);
    divider.scrollIntoView({ behavior: 'smooth' });
  }

  showToast('Context window reset to 0 tokens — ongoing chat preserved', 'info', 2200);
  updateContextMeter(0, getEffectiveNumCtx(), null);
  const ring = document.getElementById('composer-context-pct');
  if (ring) ring.textContent = '0%';
  const fill = document.getElementById('composer-context-ring-arc');
  if (fill) fill.style.strokeDashoffset = '40.84';
}


export function clearAgentContext() {
  state.conversation = [];
  activeExecutionMemory.completedActions = [];
  activeExecutionMemory.userDecisions = [];
  lastCompressionStats = { compressedBlocks: 0, evictedSkillMcpBlocks: 0, savedTokens: 0 };
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('orbital:session-reset'));
  }
  const timeline = document.getElementById('agent-timeline');
  if (timeline) {
    timeline.innerHTML = '';
    import('./stream-renderer.js').then(m => m.showWelcomeHero?.()).catch(() => {});
  }
  showToast('Conversation cleared', 'info', 2000);
  updateContextMeter(0, getEffectiveNumCtx(), null);
}

/**
 * Parallel Core Memory + Knowledge Directory + RAM Spillover/Semantic Graph Retrieval (<150ms budget).
 * Deduplicates and ranks grounded project facts to prevent hallucinated paths, tables, or APIs.
 */
export async function buildParallelTurnContext({
  promptText = '',
  workspaceRoot = '',
  sessionId = 'default',
  latencyBudgetMs = 150,
} = {}) {
  if (!workspaceRoot && !promptText) return '';

  const entities = [...new Set(
    (String(promptText || '').match(/[a-zA-Z_][a-zA-Z0-9_./-]{2,}/g) || [])
      .filter(t => t.length >= 3 && !['the', 'and', 'with', 'that', 'this', 'from', 'for', 'into', 'have'].includes(t.toLowerCase()))
  )].slice(0, 6);
  const queryStr = entities.join(' ') || String(promptText || '').slice(0, 80);
  if (!queryStr.trim()) return '';

  const withBudget = (promise, fallback) =>
    Promise.race([
      promise.catch(() => fallback),
      new Promise(resolve => setTimeout(() => resolve(fallback), latencyBudgetMs)),
    ]);

  const execMode = (state.agentMode === 'agent_pro' || state.agentMode === 'dev' || state.agentMode === 'user') ? state.agentMode : 'dev';
  const retrievalStarted = performance.now();
  const [memRes, infoRes, ramRes, graphRes, hybridRes, specRes] = await Promise.allSettled([
    workspaceRoot
      ? withBudget(invoke('execute_tool', { name: 'search_project_memory', arguments: { query: queryStr }, mode: execMode }), [])
      : Promise.resolve([]),
    workspaceRoot
      ? withBudget(invoke('execute_tool', { name: 'query_information_directory', arguments: { query: queryStr }, mode: execMode }), null)
      : Promise.resolve(null),
    withBudget(invoke('recall_ram_context_chunks', { queryOrPath: queryStr, sessionId, limit: 3 }), []),
    workspaceRoot && entities[0]
      ? withBudget(invoke('execute_tool', { name: 'query_code_graph', arguments: { symbol: entities[0] }, mode: execMode }), null)
      : Promise.resolve(null),
    workspaceRoot
      ? withBudget(invoke('query_hybrid_memory', { query: queryStr, activeFile: state.activeTab || null, topK: 5 }), null)
      : Promise.resolve(null),
    workspaceRoot
      ? withBudget(invoke('get_spec_tree_snapshot'), null)
      : Promise.resolve(null),
  ]);

  const seen = new Set();
  const lines = [];

  const mems = memRes.status === 'fulfilled' && Array.isArray(memRes.value) ? memRes.value : [];
  for (const m of mems.slice(0, 5)) {
    const key = `mem:${(m.title || '').toLowerCase()}`;
    if (!m.title || seen.has(key)) continue;
    seen.add(key);
    lines.push(`- [Memory/${m.category || 'note'}] ${m.title}: ${String(m.content || '').replace(/\s+/g, ' ').slice(0, 180)}`);
  }

  const info = infoRes.status === 'fulfilled' ? infoRes.value : null;
  const infoRecords = Array.isArray(info?.records) ? info.records : (Array.isArray(info?.memories) ? info.memories : []);
  for (const r of infoRecords.slice(0, 4)) {
    const label = r.title || r.path || r.name;
    const key = `info:${String(label || '').toLowerCase()}`;
    if (!label || seen.has(key)) continue;
    seen.add(key);
    lines.push(`- [Knowledge] ${label}: ${String(r.content || r.summary || '').replace(/\s+/g, ' ').slice(0, 160)}`);
  }

  const ramHits = ramRes.status === 'fulfilled' && Array.isArray(ramRes.value) ? ramRes.value : [];
  const hybridVal = hybridRes.status === 'fulfilled' ? hybridRes.value : null;
  const specVal = specRes.status === 'fulfilled' ? specRes.value : null;
  const hybridHits = Array.isArray(hybridVal?.hits) ? hybridVal.hits : [];
  for (const h of hybridHits.slice(0, 5)) {
    const e = h?.entry;
    if (!e?.title) continue;
    const key = `hybrid:${String(e.title).toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push(`- [Hybrid/${e.class}] ${e.title}: ${String(e.content || '').replace(/\s+/g, ' ').slice(0, 180)}`);
  }
  const relEdges = Array.isArray(hybridVal?.relatedEdges) ? hybridVal.relatedEdges : [];
  if (relEdges.length > 0) {
    lines.push(`- [Dependency Edges] ${relEdges.slice(0, 6).map(e => `${e.sourceFile} -(${e.kind})-> ${e.targetFileOrSymbol}`).join(' | ')}`);
  }
  if (specVal?.promptSummary) {
    lines.push(specVal.promptSummary);
  }
  if (ramHits.length > 0) {
    recordExecutionRamActivity({
      hitsDelta: ramHits.length,
      pagedInDelta: ramHits.length,
      chunkIds: ramHits.map(h => h.chunkId || h.filePath).filter(Boolean),
    });
  }
  recordExecutionEngineNode({
    name: 'Pre-Flight Context',
    stage: 'parallel_retrieval',
    status: 'passed',
    latencyMs: Math.round(performance.now() - retrievalStarted),
    details: `${mems.length} memories, ${hybridHits.length} hybrid (${typeof hybridVal?.elapsedMs === 'number' ? `${hybridVal.elapsedMs.toFixed(1)}ms` : '0ms'}), ${infoRecords.length} knowledge, ${ramHits.length} RAM hits`,
  });
  for (const h of ramHits.slice(0, 3)) {
    const label = h.filePath || h.chunkId;
    const key = `ram:${String(label || '').toLowerCase()}`;
    if (!label || seen.has(key)) continue;
    seen.add(key);
    lines.push(`- [RAM Cache · ${h.kind}] ${label}: ${String(h.summary || h.content || '').replace(/\s+/g, ' ').slice(0, 180)} (call \`recall_ram_context\` for full body)`);
  }

  const graphVal = graphRes.status === 'fulfilled' ? graphRes.value : null;
  if (graphVal && typeof graphVal === 'object' && !graphVal.error) {
    const nodes = Array.isArray(graphVal.matches) ? graphVal.matches : (Array.isArray(graphVal.nodes) ? graphVal.nodes : []);
    for (const n of nodes.slice(0, 3)) {
      const nName = n.name || n.symbol || '';
      const nFile = n.file || n.path || '';
      const key = `sym:${nName}:${nFile}`.toLowerCase();
      if (!nName || seen.has(key)) continue;
      seen.add(key);
      lines.push(`- [Symbol] ${nName} (${nFile}${n.line ? `:${n.line}` : ''})`);
    }
  }

  if (lines.length === 0) return '';
  return `\n\n## [VERIFIED PROJECT KNOWLEDGE & MEMORY]\nRely on these verified workspace facts before guessing or inventing paths/APIs:\n${lines.slice(0, 10).join('\n')}`;
}

export async function compactAgentContext(isAutomatic = false, opts = {}) {
  const activeMessages = state.conversation.filter(m => !m._ephemeral && !m._compactedOut);
  const before = activeMessages.length;
  const minThreshold = isAutomatic ? 6 : 4;
  if (before < minThreshold) {
    if (!isAutomatic) showToast('Conversation too short to compact', 'info', 2000);
    return;
  }

  // Tier 1 Boundary: Keep first user goal + ONLY the most recent 2 messages verbatim
  // so post-compaction VRAM drops cleanly to <= 50% (~8,192 tokens on 16K).
  const firstUser = activeMessages.find(m => m.role === 'user');
  let sliceStart = Math.max(1, activeMessages.length - 2);
  while (sliceStart > 1 && activeMessages[sliceStart]?.role === 'tool') {
    sliceStart--;
  }
  if (sliceStart < 1) sliceStart = 1;

  const tier1Keep = new Set();
  if (firstUser) tier1Keep.add(firstUser);
  for (let i = sliceStart; i < activeMessages.length; i++) {
    tier1Keep.add(activeMessages[i]);
  }

  // If Tier 1 still exceeds 50% of effectiveNumCtx, evict oversized tool bodies (>600 chars) in Tier 1 to RAM
  const targetHalfCtx = Math.floor(getEffectiveNumCtx() * 0.50);
  const estimateSetTokens = (arr) => arr.reduce((sum, m) => sum + estimateTokens(typeof m?.content === 'string' ? m.content : ''), 0);
  if (isAutomatic && estimateSetTokens(Array.from(tier1Keep)) > targetHalfCtx) {
    for (const m of Array.from(tier1Keep)) {
      if (m !== firstUser && m.role === 'tool' && typeof m.content === 'string' && m.content.length > 600 && !m._vmPagedToRam) {
        m._vmPagedToRam = true;
        m.content = `[VM Paged to RAM during 50% compaction — ${m.content.length} chars; call recall_ram_context if needed]`;
      }
    }
  }

  if (isAutomatic && (before - tier1Keep.size < 2)) {
    return false;
  }

  const latestReadIdxByPath = new Map();
  const toolMetaById = new Map();
  for (let i = 0; i < activeMessages.length; i++) {
    const m = activeMessages[i];
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        if (tc?.id) toolMetaById.set(tc.id, tc);
      }
    }
    if (m.role === 'tool' && m.tool_call_id) {
      const tc = toolMetaById.get(m.tool_call_id);
      const p = tc?.arguments?.path || tc?.arguments?.file_path;
      if (tc && (tc.name === 'read_file' || tc.name === 'read_file_lines') && p) {
        latestReadIdxByPath.set(String(p).toLowerCase(), i);
      }
    }
  }

  const tier2TurnsForRam = [];
  const tier2Paths = new Set();
  const tier2Symbols = new Set();
  const tier2Decisions = [];
  let tier3PrunedCount = 0;

  for (let i = 0; i < activeMessages.length; i++) {
    const m = activeMessages[i];
    if (tier1Keep.has(m)) continue;

    // Classify Tier 3 low-priority noise vs Tier 2 medium-priority working context
    let isTier3Noise = false;
    if (m.role === 'tool') {
      const tc = m.tool_call_id ? toolMetaById.get(m.tool_call_id) : null;
      const tName = tc?.name || '';
      const raw = String(m.content || '');
      if (['list_files', 'get_project_structure'].includes(tName)) {
        isTier3Noise = true;
      } else if (tName === 'search_files' && (raw.length < 40 || raw.includes('[]') || raw.includes('No matches'))) {
        isTier3Noise = true;
      } else if ((tName === 'read_file' || tName === 'read_file_lines') && tc?.arguments?.path) {
        const latestIdx = latestReadIdxByPath.get(String(tc.arguments.path).toLowerCase());
        if (latestIdx !== undefined && latestIdx > i) isTier3Noise = true;
      } else if (tName === 'run_command' && raw.includes('\u001b[')) {
        isTier3Noise = true;
      }
    }

    m._compactedOut = true;
    if (isTier3Noise) {
      tier3PrunedCount++;
      continue;
    }

    const text = String(m.content || '');
    const fileHits = text.match(/[a-zA-Z0-9_.-]+\.(?:rs|js|ts|jsx|tsx|py|json|css|html|md)/g) || [];
    for (const fh of fileHits.slice(0, 6)) tier2Paths.add(fh);
    const symHits = extractKeySymbols(text);
    if (symHits && symHits !== 'none detected') {
      for (const s of symHits.split(', ')) tier2Symbols.add(s);
    }
    if (m.role === 'assistant' && text.trim().length > 20) {
      tier2Decisions.push(text.replace(/\s+/g, ' ').trim().slice(0, 200));
    }
    if (Array.isArray(m.fileChanges)) {
      for (const fc of m.fileChanges) if (fc?.path) tier2Paths.add(fc.path);
    }
    tier2TurnsForRam.push(`[${m.role}] ${text.slice(0, 2400)}`);
  }

  // Spill Tier-2 raw turns into Rust RAM Context Store
  if (tier2TurnsForRam.length > 0) {
    const rawSpill = tier2TurnsForRam.join('\n\n');
    const summaryText = `Compacted ${tier2TurnsForRam.length} Tier-2 turns covering files: ${Array.from(tier2Paths).slice(0, 10).join(', ') || 'none'}`;
    await invoke('store_ram_context_chunk', {
      sessionId: opts.sessionId || 'active',
      chunkId: `compact_${Date.now()}`,
      kind: 'compacted_turns',
      filePath: Array.from(tier2Paths)[0] || null,
      keywords: [...Array.from(tier2Paths).slice(0, 8), ...Array.from(tier2Symbols).slice(0, 8)],
      summary: summaryText,
      content: rawSpill,
      importance: 4,
    }).catch(() => {});
  }

  const modFiles = Array.isArray(opts.modifiedFiles) && opts.modifiedFiles.length > 0
    ? opts.modifiedFiles
    : Array.from(tier2Paths).slice(0, 12);
  const planLines = opts.taskPlan?.tasks?.length
    ? opts.taskPlan.tasks.map(t => `  - [${t.status}] ${t.label}`).join('\n')
    : '  - No active multi-step plan';
  const checkpointBody = [
    '## [Compacted Session Checkpoint — 3-Tier Preservation]',
    `- **Modified/Touched Files:** ${modFiles.join(', ') || 'None'}`,
    `- **Key Symbols Discovered:** ${Array.from(tier2Symbols).slice(0, 12).join(', ') || 'None'}`,
    `- **Active Task Plan Snapshot:**\n${planLines}`,
    `- **Tier-2 Working Summary:** ${tier2Decisions.slice(-3).join(' | ') || 'Early exploration & edits summarized into RAM spillover pool.'}`,
    `- **Eviction & Recovery:** ${tier2TurnsForRam.length} Tier-2 turns spilled to RAM Cache (call \`recall_ram_context\`); ${tier3PrunedCount} Tier-3 noise entries pruned.`,
  ].join('\n');

  const insertAt = firstUser ? (state.conversation.indexOf(firstUser) + 1) : 0;
  state.conversation.splice(insertAt, 0, {
    role: 'assistant',
    content: checkpointBody,
    timestamp: Date.now(),
    mid: `compact_ckpt_${Date.now()}`,
    _isCompactionCheckpoint: true,
  });

  const timeline = document.getElementById('agent-timeline');
  if (timeline) {
    const pctLabel = opts.usagePct
      ? `Context at ${opts.usagePct}% — Auto-compacting conversation with 3-tier preservation... (${before} → ${tier1Keep.size + 1} active)`
      : `Context window compacted (${before} turns → ${tier1Keep.size + 1} active) • Tier-2 spilled to RAM`;
    const divider = document.createElement('div');
    divider.className = 'timeline-compact-divider';
    divider.innerHTML = `
      <div class="compact-divider-line"></div>
      <div class="compact-divider-badge">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <polyline points="4 14 10 14 10 20"></polyline>
          <polyline points="20 10 14 10 14 4"></polyline>
          <line x1="14" y1="10" x2="21" y2="3"></line>
          <line x1="3" y1="21" x2="10" y2="14"></line>
        </svg>
        <span>${pctLabel}</span>
      </div>
      <div class="compact-divider-line"></div>
    `;
    timeline.appendChild(divider);
    divider.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  showToast(
    isAutomatic
      ? `⚡ Context at ${opts.usagePct || 90}% — 3-tier compacted (${before} → ${tier1Keep.size + 1} turns)`
      : `3-tier compacted: ${before} → ${tier1Keep.size + 1} active (${tier3PrunedCount} pruned)`,
    'success',
    2800
  );
  const afterMsgs = state.conversation.filter(m => !m._ephemeral && !m._compactedOut);
  const compactedTokens = estimateTokens(afterMsgs.map(m => m.content || '').join(''));
  updateContextMeter(compactedTokens, getEffectiveNumCtx(), null);
  import('../components/chat-sessions.js').then(m => m.saveActiveSession());
  return true;
}


export function getEffectiveNumCtx() {
  const s = state.ai?.settings || {};
  const provider = String(state.ai?.provider || 'ollama').toLowerCase();
  const modelName = state.ai?.model || state.ai?.defaultModels?.[provider] || '';
  const modelCap = Number(state.ai?.modelInfo?.[modelName]?.contextLength || 0);
  const userPinned = localStorage.getItem('orbital_num_ctx_user_set') === 'true';
  const n = parseInt(s.numCtx, 10);

  if (provider !== 'ollama') {
    const cloudNative =
      provider === 'gemini' ? 1048576 :
      provider === 'anthropic' ? 200000 : 128000;
    if (userPinned && Number.isFinite(n) && n >= 1024) {
      return n;
    }
    return modelCap >= 4096 ? modelCap : cloudNative;
  }

  if (userPinned && Number.isFinite(n) && n >= 1024) {
    return n;
  }
  if (!Number.isFinite(n) || n < 1024 || n === 8192 || n === 32768) {
    return 16384;
  }
  if (modelCap >= 8192) {
    return Math.min(modelCap, 16384);
  }
  return n;
}

/**
 * Active Virtual Memory Pager (Line 1 Defense at >= 65% VRAM):
 * Scans oldest bulky tool results in active conversation (>400 chars), stores raw content
 * in Rust RamContextStore, and swaps in a ~30-token page pointer until VRAM < 55%.
 */
export async function pageOutHeavyBlocksToRam({
  systemPromptTokens = 0,
  schemaTokens = 0,
  numCtx = getEffectiveNumCtx(),
  sessionId = 'active',
} = {}) {
  const ramEnabled = Boolean(
    state.ai?.settings?.ramCacheEnabled ??
    (localStorage.getItem('orbital_ram_cache_enabled') === 'true')
  );
  if (!ramEnabled || numCtx <= 0) {
    return { pagedCount: 0, tokensSaved: 0, currentTokens: 0 };
  }

  const activeMsgs = state.conversation.filter((m) => !m._ephemeral && !m._compactedOut);
  let currentTokens = systemPromptTokens + schemaTokens + estimateMessagesTokens(activeMsgs);
  if ((currentTokens / numCtx) < 0.65 || activeMsgs.length < 4) {
    return { pagedCount: 0, tokensSaved: 0, currentTokens };
  }

  const toolMetaById = new Map();
  for (const m of activeMsgs) {
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        if (tc?.id) {
          let args = tc.arguments;
          if (typeof args === 'string') {
            try { args = JSON.parse(args); } catch (_) { args = {}; }
          }
          toolMetaById.set(tc.id, { name: tc.name || '', arguments: args || {} });
        }
      }
    }
  }

  const PAGING_TOOLS = new Set([
    'read_file',
    'read_file_lines',
    'read_multiple_files',
    'vfs_read_file',
    'search_files',
    'query_code_graph',
    'run_command',
  ]);

  let pagedCount = 0;
  let tokensSaved = 0;

  // Never swap index 0 (initial user goal) or the single most recent tool turn / user prompt
  const scanLimit = Math.max(1, activeMsgs.length - 2);
  for (let i = 1; i < scanLimit; i++) {
    if ((currentTokens / numCtx) < 0.55) break;
    const m = activeMsgs[i];
    if (!m || m.role !== 'tool' || m._vmPagedToRam || typeof m.content !== 'string') continue;
    if (m.content.length <= 400 || m.content.startsWith('[VM Paged to RAM')) continue;

    const meta = (m.tool_call_id && toolMetaById.get(m.tool_call_id)) || { name: m.name || 'tool', arguments: {} };
    const toolName = meta.name || 'tool';
    if (!PAGING_TOOLS.has(toolName) && m.content.length < 700) continue;

    const rawBody = m.content;
    const rawTok = estimateTokens(rawBody);
    const lineCount = rawBody.split('\n').length;
    const targetPath = meta.arguments?.path || meta.arguments?.file_path || null;
    const targetLabel = targetPath || meta.arguments?.command || meta.arguments?.symbol || meta.arguments?.query || toolName;
    const safeSlug = String(targetLabel).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48) || toolName;
    const chunkId = `vm_${i}_${safeSlug}_${rawTok}`;

    const symbols = extractKeySymbols(rawBody);
    const keywords = [
      toolName,
      String(targetLabel).slice(0, 80),
      ...(targetPath ? [String(targetPath).split(/[\\/]/).pop() || ''] : []),
      ...(symbols && symbols !== 'none detected' ? symbols.split(', ').slice(0, 6) : []),
    ].filter(Boolean);

    let stored = false;
    try {
      stored = await invoke('store_ram_context_chunk', {
        sessionId,
        chunkId,
        kind: 'vm_paged_tool',
        filePath: targetPath,
        keywords,
        summary: `Paged ${toolName} (${targetLabel}, ${lineCount} lines, ~${rawTok} tok)`,
        content: rawBody,
        importance: 5,
      });
    } catch (_) {
      stored = false;
    }

    if (!stored) continue;

    const pointer = `[VM Paged to RAM • #chunk_${chunkId} | ${String(targetLabel).slice(0, 72)} (${lineCount} lines, ~${rawTok} tok) — Auto-paged out of VRAM at 65% threshold; auto-recalls on demand or via recall_ram_context]`;
    const ptrTok = estimateTokens(pointer);
    const saved = Math.max(0, rawTok - ptrTok);

    m.content = pointer;
    m._vmPagedToRam = true;
    m._vmChunkId = chunkId;
    m._vmFilePath = targetPath;
    m._vmOriginalTokens = rawTok;

    currentTokens = Math.max(0, currentTokens - saved);
    pagedCount++;
    tokensSaved += saved;
  }

  // Pass 2: If VRAM is still above 55%, page older user/assistant conversation history turns into Rust RAM
  // while preserving index 0 (initial user goal) and the most recent 2 full turns verbatim in VRAM.
  if ((currentTokens / numCtx) >= 0.55) {
    let recentUserCount = 0;
    let recentHistoryCutoff = 1;
    for (let i = activeMsgs.length - 1; i >= 1; i--) {
      if (activeMsgs[i]?.role === 'user') {
        recentUserCount++;
        if (recentUserCount >= 2) {
          recentHistoryCutoff = i;
          break;
        }
      }
    }

    let historyTurnNum = 0;
    for (let i = 1; i < recentHistoryCutoff; i++) {
      const m = activeMsgs[i];
      if (!m) continue;
      if (m.role === 'user') historyTurnNum++;
      if ((currentTokens / numCtx) < 0.55) break;
      if ((m.role !== 'user' && m.role !== 'assistant') || m._vmPagedToRam || typeof m.content !== 'string') continue;
      if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) continue;
      if (m.content.length <= 280 || m.content.startsWith('[VM Paged')) continue;

      const rawBody = m.content;
      const rawTok = estimateTokens(rawBody);
      const detectedFiles = [...new Set((rawBody.match(/[a-zA-Z0-9_\-. /\\]+\.(?:js|ts|jsx|tsx|py|rs|go|sql|css|html|json|md)/g) || []).map(p => p.trim()))].slice(0, 6);
      const topicTokens = [...new Set(
        (rawBody.match(/[a-zA-Z][a-zA-Z0-9_-]{3,}/g) || [])
          .filter(w => !['that', 'this', 'with', 'from', 'have', 'will', 'your', 'about', 'there', 'which', 'would', 'should', 'could'].includes(w.toLowerCase()))
      )].slice(0, 10);
      const topicSummary = rawBody.replace(/\s+/g, ' ').trim().slice(0, 78);
      const chunkId = `hist_${i}_${m.role}_${rawTok}`;

      let stored = false;
      try {
        stored = await invoke('store_ram_context_chunk', {
          sessionId,
          chunkId,
          kind: 'conversation_history',
          filePath: detectedFiles[0] || null,
          keywords: ['conversation_history', m.role, ...detectedFiles, ...topicTokens],
          summary: `Turn #${historyTurnNum || i} (${m.role}): ${topicSummary}`,
          content: rawBody,
          importance: m.role === 'user' ? 5 : 4,
        });
      } catch (_) {
        stored = false;
      }

      if (!stored) continue;

      const pointer = `[VM Paged History Turn #${historyTurnNum || i} • #chunk_${chunkId} — Topic: ${topicSummary} — Auto-recalls via RAM pager]`;
      const ptrTok = estimateTokens(pointer);
      const saved = Math.max(0, rawTok - ptrTok);

      m.content = pointer;
      m._vmPagedToRam = true;
      m._vmChunkId = chunkId;
      m._vmFilePath = detectedFiles[0] || null;
      m._vmOriginalTokens = rawTok;

      currentTokens = Math.max(0, currentTokens - saved);
      pagedCount++;
      tokensSaved += saved;
    }
  }

  if (pagedCount > 0) {
    await invoke('record_vm_vram_saved', { tokensSaved }).catch((e) => console.warn('[VM Pager] record_vm_vram_saved failed:', e));
    updateContextMeter(currentTokens, numCtx, null);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('orbital:ram-cache-updated'));
    }
  }
  return { pagedCount, tokensSaved, currentTokens, utilization: numCtx > 0 ? currentTokens / numCtx : 0 };
}

/**
 * Automatic <2ms Pre-Turn RAM Page-In:
 * Queries Rust RamContextStore for paged chunks matching the prompt, active editor, or
 * recent error while deduplicating chunks already verbatim in active VRAM.
 */
export async function autoPageInRelevantRamChunks({
  promptText = '',
  lastErrorText = '',
  activeEditorFile = '',
  scopedTargetFile = '',
  activeMessages = [],
  numCtx = getEffectiveNumCtx(),
  currentVramRatio = 0,
  sessionId = 'active',
} = {}) {
  const ramEnabled = Boolean(
    state.ai?.settings?.ramCacheEnabled ??
    (localStorage.getItem('orbital_ram_cache_enabled') === 'true')
  );
  if (!ramEnabled || numCtx <= 0) {
    return { blockText: '', hitsCount: 0, swappedTokens: 0, chunkLabels: [] };
  }
  // Hysteresis guard: skip automatic page-in when VRAM is already >= 70% so page-in never triggers compaction thrashing
  const computedVramRatio = currentVramRatio > 0
    ? currentVramRatio
    : (activeMessages.reduce((s, m) => s + estimateTokens(typeof m?.content === 'string' ? m.content : ''), 0) / numCtx);
  if (computedVramRatio >= 0.70) {
    return { blockText: '', hitsCount: 0, swappedTokens: 0, chunkLabels: [] };
  }

  const combinedText = `${scopedTargetFile ? `${scopedTargetFile} ` : ''}${promptText || ''} ${lastErrorText || ''} ${activeEditorFile || ''}`;
  const entities = [...new Set(
    (combinedText.match(/[a-zA-Z0-9_./\\-]{3,}/g) || [])
      .filter((t) => !['the', 'and', 'with', 'that', 'this', 'from', 'for', 'into', 'have', 'error', 'file'].includes(t.toLowerCase()))
  )].slice(0, 8);
  const queryStr = entities.join(' ') || String(promptText || '').slice(0, 100);
  if (!queryStr.trim()) {
    return { blockText: '', hitsCount: 0, swappedTokens: 0, chunkLabels: [] };
  }

  // Collect normalized file paths / chunk IDs already held verbatim (un-paged) in active VRAM
  const excludeIds = new Set();
  const verbatimParts = [];
  const verbatimToolCallIds = new Set();
  for (const m of activeMessages) {
    if (!m || m._vmPagedToRam || m._compactedOut || m._ephemeral) continue;
    const text = typeof m.content === 'string' ? m.content : '';
    if (text.startsWith('[VM Paged to RAM')) continue;
    if (m.role === 'tool' && text.length > 200) {
      verbatimParts.push(text);
      if (m.tool_call_id) verbatimToolCallIds.add(m.tool_call_id);
    } else if (text.length > 180) {
      verbatimParts.push(text);
    }
  }
  for (const m of activeMessages) {
    if (!m || m._compactedOut || m._ephemeral) continue;
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        if (!tc?.id || !verbatimToolCallIds.has(tc.id)) continue;
        let args = tc.arguments;
        if (typeof args === 'string') {
          try { args = JSON.parse(args); } catch (_) { args = {}; }
        }
        const p = args?.path || args?.file_path;
        if (p) {
          excludeIds.add(String(p));
          excludeIds.add(`file_${String(p).trim().replace(/\\/g, '/').toLowerCase()}`);
        }
      }
    }
  }

  let hits = [];
  try {
    hits = await Promise.race([
      invoke('recall_ram_context_chunks', {
        queryOrPath: queryStr,
        sessionId,
        limit: 3,
        excludeChunkIds: Array.from(excludeIds),
      }),
      new Promise((resolve) => setTimeout(() => resolve([]), 35)),
    ]);
  } catch (_) {
    hits = [];
  }

  if (!Array.isArray(hits) || hits.length === 0) {
    return { blockText: '', hitsCount: 0, swappedTokens: 0, chunkLabels: [] };
  }

  const verbatimBlob = verbatimParts.join('\n');
  const maxSwapBudget = Math.min(1200, Math.max(300, Math.floor(numCtx * 0.08)));
  const injectedSections = [];
  const chunkLabels = [];
  let swappedTokens = 0;

  for (const hit of hits.slice(0, 2)) {
    const content = String(hit?.content || '').trim();
    if (!content) continue;
    // Smart deduplication: skip chunks whose body is already verbatim in active VRAM
    const sampleNeedle = content.slice(0, 160);
    if (sampleNeedle.length >= 60 && verbatimBlob.includes(sampleNeedle)) continue;

    const maxCharsRemaining = Math.max(200, Math.floor((maxSwapBudget - swappedTokens) * 3.6));
    if (swappedTokens >= maxSwapBudget) break;

    const clipped = content.length > maxCharsRemaining
      ? `${content.slice(0, maxCharsRemaining)}\n... [clipped to 15% VRAM swap cap]`
      : content;
    const label = hit.filePath || hit.chunkId;
    const entry = `### [RAM Page: ${label} (${hit.kind})]\n${clipped}`;
    const entryTok = estimateTokens(entry);
    if (swappedTokens + entryTok > maxSwapBudget && injectedSections.length > 0) break;

    injectedSections.push(entry);
    chunkLabels.push(label);
    swappedTokens += entryTok;
  }

  if (injectedSections.length === 0) {
    return { blockText: '', hitsCount: 0, swappedTokens: 0, chunkLabels: [] };
  }

  const blockText = `[HOT-SWAPPED FROM SYSTEM RAM POOL — Ephemeral for this step]\n${injectedSections.join('\n\n')}`;
  recordExecutionRamActivity({
    hitsDelta: injectedSections.length,
    tokensSavedDelta: swappedTokens,
    pagedInDelta: injectedSections.length,
    chunkIds: chunkLabels,
  });
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('orbital:ram-cache-updated'));
  }
  return {
    blockText,
    hitsCount: injectedSections.length,
    swappedTokens,
    chunkLabels,
  };
}

/**
 * Builds the conversation window sent to the model.
 * - Filters out ephemeral nudges/retry notices so they never burn context.
 * - Trims oldest messages against a token budget derived from the context
 *   window (leaving room for the system prompt and the response).
 * - Never splits an assistant tool_calls message from its tool results:
 *   if the window would start on a tool result, it is rewound to include
 *   the assistant turn that produced it.
 * - Always keeps the first user message as task anchor.
 */
export function buildContextWindow(numCtx) {
  const conv = state.conversation.filter(m => !m._ephemeral && !m._compactedOut);
  const budget = Math.max(1024, numCtx - 512);

  let used = 0;
  let cut = 0;
  for (let i = conv.length - 1; i >= 0; i--) {
    const cost = estimateTokens(conv[i].content);
    if (used + cost > budget && used > 0) {
      cut = i + 1;
      break;
    }
    used += cost;
  }

  // Rewind so the window doesn't begin with an orphaned tool result
  while (cut > 0 && conv[cut] && conv[cut].role === 'tool') {
    cut--;
  }

  let window = conv.slice(cut);

  const firstUserIdx = conv.findIndex(m => m.role === 'user');
  if (firstUserIdx !== -1 && firstUserIdx < cut) {
    window = [conv[firstUserIdx], ...window];
  }
  // Strip UI-only rich timeline metadata before sending context to LLM providers
  return window.map((m) => {
    const clean = { role: m.role, content: m.content };
    if (m.tool_calls !== undefined) clean.tool_calls = m.tool_calls;
    if (m.tool_call_id !== undefined) clean.tool_call_id = m.tool_call_id;
    if (m.name !== undefined) clean.name = m.name;
    if (m.images !== undefined) clean.images = m.images;
    return clean;
  });
}

let lastCompressionStats = { compressedBlocks: 0, evictedSkillMcpBlocks: 0, savedTokens: 0 };
let lastPromptBreakdown = {
  coreSystemTokens: 0,
  activeSkillsTokens: 0,
  mcpSchemasTokens: 0,
  toolSchemasTokens: 0,
  projectMemoryTokens: 0,
};

export function getCompressionStats() {
  return { ...lastCompressionStats };
}

export function getLastPromptBreakdown() {
  return { ...lastPromptBreakdown };
}

function extractKeySymbols(text) {
  const syms = [];
  const seen = new Set();
  const lines = String(text || '').split('\n');
  const re = /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function|class|interface|type|enum|struct|impl|trait|fn|def)\s+([a-zA-Z_][a-zA-Z0-9_]*)|^\s*(?:export\s+)?const\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[a-zA-Z_][a-zA-Z0-9_]*)\s*=>/;
  for (const line of lines) {
    const m = line.match(re);
    const sym = m && (m[1] || m[2]);
    if (sym && !seen.has(sym)) {
      seen.add(sym);
      syms.push(sym);
      if (syms.length >= 10) break;
    }
  }
  return syms.length > 0 ? syms.join(', ') : 'none detected';
}

/**
 * Deterministic Rolling Context Compressor:
 * Preserves the most recent 4 turns at 100% full fidelity and compresses older
 * tool outputs strictly on the outgoing LLM payload copy without mutating UI history.
 */
export function compressStaleToolOutputs(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    lastCompressionStats = { compressedBlocks: 0, evictedSkillMcpBlocks: 0, savedTokens: 0 };
    return messages;
  }

  // Find index of the 4th-most-recent user turn (tool outputs) & 3rd-most-recent user turn (Skill/MCP eviction)
  let userTurnsFound = 0;
  let recentCutoffIdx = 0;
  let skillMcpCutoffIdx = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') {
      userTurnsFound++;
      if (userTurnsFound === 3 && skillMcpCutoffIdx === 0) {
        skillMcpCutoffIdx = i;
      }
      if (userTurnsFound >= 4) {
        recentCutoffIdx = i;
        break;
      }
    }
  }

  // Map tool_call_id -> { name, arguments } from assistant messages
  const toolCallMeta = new Map();
  for (const msg of messages) {
    if (msg?.role === 'assistant' && Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        if (tc?.id) {
          let parsedArgs = tc.arguments;
          if (typeof parsedArgs === 'string') {
            try { parsedArgs = JSON.parse(parsedArgs); } catch (_) { parsedArgs = {}; }
          }
          toolCallMeta.set(tc.id, { name: tc.name || '', arguments: parsedArgs || {} });
        }
      }
    }
  }

  let compressedBlocks = 0;
  let evictedSkillMcpBlocks = 0;
  let savedTokens = 0;

  const out = messages.map((msg, idx) => {
    if (!msg || msg.role !== 'tool' || typeof msg.content !== 'string') {
      return msg;
    }

    const meta = (msg.tool_call_id && toolCallMeta.get(msg.tool_call_id)) || { name: msg.name || '', arguments: {} };
    const toolName = meta.name;
    const args = meta.arguments || {};
    const raw = msg.content;

    // Stage 3 Progressive Disclosure: evict read_skill & inspect_mcp_server outputs older than 3 turns
    if (idx < skillMcpCutoffIdx && (toolName === 'read_skill' || toolName === 'inspect_mcp_server') && raw.length > 220) {
      const targetName = args.name || args.server_name || 'item';
      const digest = `[Evicted Completed Skill/MCP Context: ${targetName} — Re-read via read_skill/inspect_mcp_server if needed again]`;
      evictedSkillMcpBlocks++;
      compressedBlocks++;
      savedTokens += Math.max(0, estimateTokens(raw) - estimateTokens(digest));
      return { ...msg, content: digest };
    }

    if (idx >= recentCutoffIdx) {
      return msg;
    }

    if (['read_file', 'read_multiple_files', 'vfs_read_file'].includes(toolName) && raw.length > 1200) {
      let bodyText = raw;
      let pathLabel = args.path || (Array.isArray(args.paths) ? args.paths.join(', ') : 'unknown');
      try {
        const parsed = JSON.parse(raw);
        if (typeof parsed?.content === 'string') bodyText = parsed.content;
        if (parsed?.relative_path || parsed?.path) pathLabel = parsed.relative_path || parsed.path;
      } catch (_) {}

      const totalLines = bodyText.split('\n').length;
      const symbols = extractKeySymbols(bodyText);
      const digest = `[Compressed Historical Read: ${pathLabel} (${totalLines} lines) — Exported/Key symbols: ${symbols} — Re-read if exact lines needed]`;
      compressedBlocks++;
      savedTokens += Math.max(0, estimateTokens(raw) - estimateTokens(digest));
      return { ...msg, content: digest };
    }

    if (['run_command', 'search_files', 'query_code_graph'].includes(toolName) && raw.length > 1000) {
      let textToTrim = raw;
      let exitNote = '';
      try {
        const parsed = JSON.parse(raw);
        if (parsed?.exit_code !== undefined) exitNote = ` (exit_code: ${parsed.exit_code})`;
        if (typeof parsed?.stdout === 'string' || typeof parsed?.stderr === 'string') {
          textToTrim = [parsed.stdout || '', parsed.stderr || ''].filter(Boolean).join('\n');
        }
      } catch (_) {}

      const lines = textToTrim.split('\n');
      const digest = lines.length > 26
        ? `${lines.slice(0, 12).join('\n')}\n... [${lines.length - 24} lines elided${exitNote}] ...\n${lines.slice(-12).join('\n')}`
        : `${raw.slice(0, 450)}\n... [output elided${exitNote}] ...\n${raw.slice(-300)}`;
      compressedBlocks++;
      savedTokens += Math.max(0, estimateTokens(raw) - estimateTokens(digest));
      return { ...msg, content: digest };
    }

    return msg;
  });

  lastCompressionStats = { compressedBlocks, evictedSkillMcpBlocks, savedTokens };
  return out;
}

// Tool results are compacted before entering conversation history — full file
// contents and long command output would otherwise be re-sent on every turn.
export const TOOL_RESULT_CHAR_LIMIT = 6000;

export function compactToolResult(str) {
  if (typeof str !== 'string' || str.length <= TOOL_RESULT_CHAR_LIMIT) return str;
  const omitted = str.length - TOOL_RESULT_CHAR_LIMIT;
  return str.slice(0, TOOL_RESULT_CHAR_LIMIT) +
    `\n…[output truncated — ${omitted.toLocaleString()} more characters omitted to conserve context]`;
}

export function formatSelfHealingToolError(name, args, result) {
  const rawErr = typeof result?.error === 'string'
    ? result.error
    : (result?.stderr || (result?.exit_code !== undefined ? `Command exited with code ${result.exit_code}` : 'Tool execution failed'));
  if (String(rawErr).includes('[ERROR CAUSE]:') && String(rawErr).includes('[FIX BLOCKS]:')) {
    return rawErr;
  }

  const lower = String(rawErr).toLowerCase();
  const targetPath = args?.path || args?.file_path || args?.command || '';
  const normPath = targetPath ? String(targetPath).replace(/\\/g, '/').replace(/^\.\//, '') : '<none>';
  const interactionType = state.ai?.interactionType === 'ask' ? 'Ask' : 'Chat';
  const execMode = state.agentMode || 'dev';

  let step1 = `Call \`read_file({"path": "${normPath}"})\` or inspect the error details above.`;
  let step2 = `Retry \`${name}\` on \`"${normPath}"\` with corrected arguments — never skip this file or dump raw code in chat.`;

  if (lower.includes('read-before-write')) {
    step1 = `Call \`read_file({"path": "${normPath}"})\` first to load existing contents into session memory.`;
    step2 = `Retry \`${name}\` on \`"${normPath}"\` preserving existing imports and logic.`;
  } else if (lower.includes('quality gate') || lower.includes('placeholder') || lower.includes('stub')) {
    step1 = `Expand all stub comments (\`// ... go here\`, \`TODO\`, empty route/controller bodies) into complete executable SQL/JS/Rust logic.`;
    step2 = `Call \`write_file({"path": "${normPath}", "content": "<complete code>"})\` immediately.`;
  } else if (lower.includes('ask type') || lower.includes('policy') || lower.includes('security')) {
    step1 = interactionType === 'Ask'
      ? 'Inform the user that Interaction Type is currently Ask (Read-Only) and ask them to switch to Chat to allow edits.'
      : `Explain the ${execMode} policy constraint clearly and use an allowed read-only alternative or ask for confirmation.`;
    step2 = `Do not repeat the blocked \`${name}\` call without changing scope or mode.`;
  } else if (name === 'patch_file' && (lower.includes('not found') || lower.includes('anchor') || lower.includes('mismatch') || lower.includes('old_text'))) {
    step1 = `Inspect the 35 numbered lines returned above (or call \`read_file({"path": "${normPath}"})\`).`;
    step2 = `Retry \`patch_file({"path": "${normPath}", "old_text": "<exact lines>", "new_text": "<updated lines>"})\` with exact matching lines.`;
  } else if (
    lower.includes('no such file') ||
    lower.includes('cannot find the path') ||
    lower.includes('directory') ||
    lower.includes('os error 2') ||
    lower.includes('os error 3') ||
    lower.includes('enoent')
  ) {
    step1 = `Verify the workspace-relative path \`"${normPath}"\` (forward slashes, no \`..\`) or call \`create_directory\`.`;
    step2 = `Retry \`write_file({"path": "${normPath}", "content": "..."})\` immediately — never skip this file.`;
  } else if (
    name === 'run_command' ||
    (result?.exit_code !== undefined && result.exit_code !== 0) ||
    lower.includes('cannot find module') ||
    lower.includes('module not found') ||
    lower.includes('syntaxerror') ||
    lower.includes('typeerror') ||
    lower.includes('compile')
  ) {
    step1 = `Call \`web_search({"query": "${String(rawErr).split('\n')[0].slice(0, 70).replace(/"/g, '')} fix"})\` to verify modern API syntax.`;
    step2 = 'Apply the verified fix with `patch_file` and re-run `run_command`.';
  }

  return `[TOOL EXECUTION FAILED]\n[ERROR CAUSE]: Tool \`${name}\` failed on \`${normPath}\` (Type: ${interactionType}, Mode: ${execMode}): ${rawErr}\n[FIX BLOCKS]:\n1. ${step1}\n2. ${step2}`;
}

export function toolResultForContext(name, args, result) {
  if (name === 'run_command' && result && typeof result === 'object') {
    const outTail = String(result.stdout || '').slice(-2600);
    const errTail = String(result.stderr || '').slice(-1200);
    const summary = {
      tool: 'run_command',
      slot: result.slot ?? args?.slot ?? 1,
      purpose: result.purpose || args?.purpose || 'Command',
      command: result.command || args?.command || '',
      success: Boolean(result.success),
      exit_code: result.exit_code ?? null,
      timed_out: Boolean(result.timed_out),
      auto_captured_output: Boolean(result.auto_captured_output),
      duration_ms: result.duration_ms ?? 0,
      stdout: outTail,
      stderr: errTail,
    };
    if (result.timed_out) {
      summary.note = `Timer ended after ${result.timeout_seconds || args?.timeout_seconds || 60}s — streamed output auto-captured above.`;
    }
    if (result.error || (result.exit_code !== undefined && result.exit_code !== null && result.exit_code !== 0)) {
      summary.error = formatSelfHealingToolError(name, args, result);
    }
    return compactToolResult(JSON.stringify(summary));
  }
  if (result && typeof result === 'object' && (result.error !== undefined || (name === 'run_command' && result.exit_code !== undefined && result.exit_code !== 0))) {
    const healed = formatSelfHealingToolError(name, args, result);
    const payload = typeof result === 'object' ? { ...result, error: healed } : { error: healed };
    return compactToolResult(JSON.stringify(payload).slice(0, 3800));
  }
  // Pillar 3: If tool result contains diagnostic verification or healing prompt, ensure it's explicitly returned to the LLM
  if (result?.verification?.healing_required || result?.healing_prompt || result?.loop_detected) {
    return JSON.stringify({
      tool: name,
      success: !result.loop_detected && (result.clean !== false),
      verification: result.verification,
      healing_prompt: result.healing_prompt,
      loop_detected: result.loop_detected,
      loop_breaker_directive: result.loop_breaker_directive || result.healing_prompt?.strict_instructions,
      diagnostics: (result.diagnostics || []).slice(0, 5),
    });
  }
  if (name === 'spawn_parallel_subagents' && result && typeof result === 'object') {
    const workers = Array.isArray(result.workers)
      ? result.workers.map((w) => ({
          id: w.id,
          role: w.role,
          status: w.status,
          filesInspected: (w.filesInspected || []).slice(0, 12),
          ramChunkIds: w.ramChunkIds || [],
          synthesis: String(w.synthesis || '').slice(0, 2000),
        }))
      : [];
    return JSON.stringify({
      goal: result.goal,
      status: result.status,
      completedCount: result.completedCount,
      totalTasks: result.totalTasks,
      savedVramTokens: result.savedVramTokens || 0,
      workers,
    });
  }
  if ((name === 'write_file' || name === 'patch_file' || name === 'vfs_shadow_write') && args && args.path) {
    // File bodies and full diffs are not needed again by the model — the
    // journal already has them and the model just needs the confirmation.
    const payload = {
      tool: name,
      path: args.path,
      success: true,
      additions: result?.additions ?? null,
      deletions: result?.deletions ?? null,
      note: result?.note || 'Change applied. Content saved to disk and journaled for undo.'
    };
    if (result?.verification) {
      payload.verification = result.verification;
    }
    if (result?.lsp_post_edit_alert) {
      payload.lsp_post_edit_alert = result.lsp_post_edit_alert;
    }
    return JSON.stringify(payload);
  }
  if (name && name.startsWith('mcp__')) {
    if (result && Array.isArray(result.content)) {
      const textParts = result.content
        .map((c) => {
          if (c?.type === 'text' && typeof c.text === 'string') return c.text;
          if (c?.type === 'resource' && c.resource?.text) return c.resource.text;
          return JSON.stringify(c);
        })
        .filter(Boolean);
      const joined = textParts.join('\n');
      const clipped = joined.length > 2400 ? `${joined.slice(0, 2400)}\n... [truncated ${joined.length - 2400} chars]` : joined;
      return JSON.stringify({
        tool: name,
        isError: Boolean(result.isError),
        output: clipped,
      });
    }
    const raw = typeof result === 'string' ? result : JSON.stringify(result);
    return raw.length > 2400 ? `${raw.slice(0, 2400)}\n... [truncated]` : raw;
  }
  const str = typeof result === 'string' ? result : JSON.stringify(result);
  let formatted = compactToolResult(str);
  if (name === 'read_file' && result && typeof result.content === 'string') {
    const totalLines = result.content.split('\n').length;
    if (totalLines > 400) {
      formatted += `\n\n[File Info: ${totalLines} lines total — use read_file_lines or find_symbol for targeted follow-ups]`;
    }
  }
  return formatted;
}


export async function resolveFileMentions(promptText) {
  let enriched = promptText;

  // Task 5: Support tagging entire codebase with @codebase or @workspace
  if (/@(codebase|workspace)\b/i.test(enriched)) {
    try {
      const rootMeta = await invoke('get_workspace_meta').catch(() => null);
      const tree = await invoke('get_file_tree', { max_depth: 3 }).catch(() => null);

      const fileList = [];
      function flattenTree(node, depth = 0) {
        if (!node || depth > 3) return;
        const prefix = '  '.repeat(depth);
        if (node.is_directory) {
          fileList.push(`${prefix}📁 ${node.name}/`);
          if (node.children) {
            node.children.slice(0, 30).forEach(c => flattenTree(c, depth + 1));
          }
        } else {
          fileList.push(`${prefix}📄 ${node.name}`);
        }
      }
      if (tree) flattenTree(tree);

      let manifestSnippet = '';
      try {
        const pkg = await invoke('read_file', { path: 'package.json' });
        if (pkg && pkg.content) {
          const parsed = JSON.parse(pkg.content);
          manifestSnippet = `\n[Dependencies: ${Object.keys(parsed.dependencies || {}).join(', ') || 'none'}] [Scripts: ${Object.keys(parsed.scripts || {}).join(', ')}]`;
        }
      } catch (e) {
        try {
          const cargo = await invoke('read_file', { path: 'Cargo.toml' });
          if (cargo && cargo.content) {
            manifestSnippet = `\n[Cargo package config detected]`;
          }
        } catch (_) {}
      }

      const codebaseDigest = `\n\n--- @codebase Workspace Context ---\n` +
        `Workspace: ${rootMeta?.name || 'Workspace'}\n` +
        `Root: ${rootMeta?.root_path || state.workspace.rootPath || ''}\n` +
        `Structure:\n${fileList.slice(0, 70).join('\n')}\n${manifestSnippet}\n-----------------------------------\n`;

      enriched += codebaseDigest;
    } catch (e) {
      console.warn('Failed to resolve @codebase context:', e);
    }
  }

  // @web live documentation search
  if (/@web\b/i.test(enriched)) {
    try {
      const searchQuery = promptText.replace(/@[a-zA-Z0-9_.:/-]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140);
      if (searchQuery) {
        const webRes = await invoke('execute_tool', {
          name: 'web_search',
          arguments: { query: searchQuery },
          mode: state.agentMode || 'dev',
        }).catch(() => null);
        if (webRes) {
          const snippet = typeof webRes === 'string' ? webRes : JSON.stringify(webRes).slice(0, 2200);
          enriched += `\n\n--- @web Search Context ---\nQuery: ${searchQuery}\n${snippet}\n---------------------------\n`;
        }
      }
    } catch (e) {
      console.warn('Failed to resolve @web context:', e);
    }
  }

  // @mcp:<server>/<uri> resource mentions
  const mcpMatches = [...promptText.matchAll(/@mcp:([a-zA-Z0-9_-]+)\/([^\s@"'`]+)/g)];
  if (mcpMatches.length > 0) {
    const seenMcp = new Set();
    const mcpSnippets = [];
    for (const m of mcpMatches) {
      const serverName = m[1];
      const uri = m[2];
      const key = `${serverName}/${uri}`;
      if (seenMcp.has(key)) continue;
      seenMcp.add(key);
      if (mcpSnippets.length >= 4) break;
      try {
        const res = await invoke('mcp_read_resource', { serverName, uri });
        const contents = Array.isArray(res?.contents) ? res.contents : [];
        const text = contents
          .map((c) => c?.text || (c?.blob ? `[binary blob: ${c.mimeType || 'octet-stream'}]` : ''))
          .filter(Boolean)
          .join('\n') || JSON.stringify(res, null, 2);
        const clipped = text.length > 12000 ? text.slice(0, 12000) + '\n... [truncated]' : text;
        mcpSnippets.push(`--- MCP Resource @mcp:${key} ---\n${clipped}\n---`);
      } catch (e) {
        mcpSnippets.push(`--- MCP Resource @mcp:${key} (error) ---\nFailed to read resource: ${e}\n---`);
      }
    }
    if (mcpSnippets.length > 0) {
      enriched += `\n\n${mcpSnippets.join('\n\n')}\n`;
    }
  }

  // Server-only @mcp:<server> mentions (without /<uri>)
  const mcpServerMatches = [...promptText.matchAll(/@mcp:([a-zA-Z0-9_-]+)(?![/\w-])/g)];
  if (mcpServerMatches.length > 0) {
    try {
      const { getCachedMcpServers } = await import('../components/mcp.js');
      const srvs = getCachedMcpServers?.() || [];
      const seenSrv = new Set();
      const digests = [];
      for (const m of mcpServerMatches) {
        const srvName = m[1];
        if (seenSrv.has(srvName)) continue;
        seenSrv.add(srvName);
        const srv = srvs.find((s) => s.name === srvName);
        if (srv) {
          const toolNames = (srv.tools || []).slice(0, 15).map((t) => t.namespacedName).join(', ');
          const resUris = (srv.resources || []).slice(0, 8).map((r) => r.uri).join(', ');
          digests.push(`--- Tagged MCP Server @mcp:${srv.name} (${srv.status}) ---\nTools: ${toolNames || 'none'}\nResources: ${resUris || 'none'}\n---`);
        }
      }
      if (digests.length > 0) {
        enriched += `\n\n${digests.join('\n')}\n`;
      }
    } catch (_) {}
  }

  // Individual file mentions
  const mentions = [...new Set((promptText.match(/@([^\s@:,.(){}\[\]'"`]+)/g) || [])
    .map(m => m.slice(1))
    .filter(t => t.length > 2 && t.includes('.') && !t.startsWith('http') && !t.startsWith('mcp:') && !['codebase', 'workspace'].includes(t.toLowerCase())))];

  if (mentions.length > 0) {
    const attachments = [];
    for (const token of mentions.slice(0, 5)) {
      try {
        let fileData = null;
        try {
          fileData = await invoke('read_file', { path: token });
        } catch (e) {
          const matches = await invoke('search_workspace', { query: token, maxResults: 1 });
          if (matches && matches[0] && matches[0].file) {
            fileData = await invoke('read_file', { path: matches[0].file });
          }
        }
        if (fileData && !fileData.is_binary && fileData.content) {
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('orbital:mark-file-read', { detail: { path: fileData.relative_path || token } }));
          }
          const lines = fileData.content.split('\n');
          const truncated = lines.length > MENTION_LINE_CAP;
          const body = lines.slice(0, MENTION_LINE_CAP).join('\n');
          attachments.push(
            `### File: ${fileData.relative_path || token}${truncated ? ` (first ${MENTION_LINE_CAP} of ${lines.length} lines)` : ''}\n${body}`
          );
        }
      } catch (e) {}
    }
    if (attachments.length > 0) {
      enriched += '\n\n--- Attached context (from @mentions) ---\n' + attachments.join('\n\n');
    }
  }

  // Pillar 2: Native Semantic Graph Focused Context Slicing
  // Matches explicit symbols tagged with #symbol or @symbol (without file extension)
  const symbolMentions = [...new Set([
    ...(promptText.match(/#([a-zA-Z_0-9:]+)/g) || []).map(m => m.slice(1)),
    ...(promptText.match(/@([a-zA-Z_0-9:]+)/g) || []).map(m => m.slice(1))
      .filter(t => !t.includes('.') && !['codebase', 'workspace'].includes(t.toLowerCase())),
  ])].filter(s => s.length >= 2);

  if (symbolMentions.length > 0) {
    const graphSlices = [];
    for (const sym of symbolMentions.slice(0, 4)) {
      try {
        const slice = await invoke('graph_get_focused_context', { symbol: sym });
        if (slice && slice.target_symbol) {
          const callersStr = (slice.callers || []).slice(0, 8).map(c => `${c.name} [${c.file_path}:${c.line || '?'}]`).join(', ') || 'None (root symbol or external entry point)';
          const calleesStr = (slice.callees || []).slice(0, 8).map(c => `${c.name} [${c.file_path}:${c.line || '?'}]`).join(', ') || 'None';
          const depsStr = (slice.dependencies || []).slice(0, 6).map(d => `${d.name} [${d.file_path}:${d.line || '?'}]`).join(', ') || 'None';
          graphSlices.push(
            `### AST Semantic Context Slice: ${slice.target_symbol} (${slice.target_file})\n` +
            `${slice.definition_snippet}\n` +
            `- Callers: ${callersStr}\n` +
            `- Callees: ${calleesStr}\n` +
            `- Dependencies: ${depsStr}\n` +
            `- Estimated slice tokens: ${slice.estimated_tokens}`
          );
        }
      } catch (e) {
        console.warn(`[resolveFileMentions] Failed to extract AST slice for "${sym}":`, e);
      }
    }
    if (graphSlices.length > 0) {
      enriched += '\n\n--- AST Semantic Graph Focused Context ---\n' + graphSlices.join('\n\n') + '\n------------------------------------------\n';
    }
  }

  return enriched;
}


export async function saveTaskCompletionMemory(userPrompt, tally) {
  try {
    const files = [...milestonePaths].slice(-15);
    const toolSummary = Object.entries(tally)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([n, c]) => `${n}×${c}`)
      .join(', ');
    await invoke('save_memory_entry', {
      category: 'iteration_history',
      title: `Completed: ${userPrompt.substring(0, 60)}`,
      content: `Task accomplished. Files: ${files.join(', ') || 'none'}. Tools: ${toolSummary}. This memory persists across context resets — the agent can continue or reference this work in future sessions.`,
    });
  } catch (e) {
    // Silent
  }
}

// ---------------------------------------------------------------------------
// FIX 4: auto-save task milestones so project state survives context resets.
// When the agent writes/patches files, record what was done — the next
// session (or a context-reset mid-session) can pick up from where it left off.
// ---------------------------------------------------------------------------

export const MILESTONE_COOLDOWN_MS = 30000; // at most one milestone per 30s
let lastMilestoneAt = 0;
const milestonePaths = new Set();

export async function autoSaveTaskMilestone(path, tally) {
  const now = Date.now();
  milestonePaths.add(path);

  // Batch: only save every 30 seconds or when the loop ends, not per file
  if (now - lastMilestoneAt < MILESTONE_COOLDOWN_MS) return;
  lastMilestoneAt = now;

  const files = [...milestonePaths].slice(-10); // most recent 10 files
  const toolSummary = Object.entries(tally)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([n, c]) => `${n}×${c}`)
    .join(', ');

  try {
    await invoke('save_memory_entry', {
      category: 'progress',
      title: 'Recent Task Progress',
      content: `Files modified: ${files.join(', ')}. Tools used: ${toolSummary}. The agent is actively working on this project — use this context to continue where it left off.`,
    });
    // Silent — never interrupt the user
  } catch (e) {
    // Silent by design
  }
}

// ---------------------------------------------------------------------------
// I6: silent background fact extraction from what the agent touched
// ---------------------------------------------------------------------------

export const EXT_LANGUAGE = {
  '.rs': 'Rust', '.js': 'JavaScript', '.mjs': 'JavaScript', '.ts': 'TypeScript',
  '.tsx': 'TypeScript', '.py': 'Python', '.go': 'Go', '.java': 'Java',
  '.cpp': 'C++', '.c': 'C', '.cs': 'C#', '.rb': 'Ruby', '.php': 'PHP',
  '.html': 'HTML', '.css': 'CSS', '.scss': 'SCSS',
};

export async function buildPreFlightContextPack({ promptText = '', activeTab = null } = {}) {
  const sections = [];
  const cleanPrompt = String(promptText || '').trim();
  const activeRel = activeTab?.relativePath || activeTab?.name || null;

  // 1. Sub-15ms Incremental Rust AST & BM25 Retrieval: inject top 3-4 exact symbol slices before Turn 1
  if (cleanPrompt.length >= 3) {
    try {
      const idxRes = await Promise.race([
        invoke('fast_index_search', {
          query: cleanPrompt.slice(0, 260),
          activeFile: activeRel,
          topK: 4,
        }),
        new Promise((resolve) => setTimeout(() => resolve(null), 60)),
      ]);

      const hits = Array.isArray(idxRes?.hits) ? idxRes.hits : [];
      if (hits.length > 0) {
        const msStr = typeof idxRes.elapsedMs === 'number' ? idxRes.elapsedMs.toFixed(2) : '?';
        recordExecutionEngineNode({
          name: 'AST Index Engine',
          stage: 'pre_flight_bm25',
          status: 'passed',
          latencyMs: Math.round(Number(idxRes.elapsedMs) || 0),
          details: `${hits.length} exact slice(s) retrieved in ${msStr}ms (${idxRes.totalSymbolsIndexed || 0} symbols across ${idxRes.totalFilesIndexed || 0} files)`,
        });
        for (const h of hits.slice(0, 4)) {
          const sym = h?.symbol;
          if (!sym || !h?.snippet) continue;
          const rangeLabel = `L${h.sliceStartLine}-L${h.sliceEndLine}`;
          const docNote = sym.docComment ? ` — ${String(sym.docComment).slice(0, 90)}` : '';
          sections.push(
            `### Indexed ${sym.kind}: \`${sym.name}\` in \`${sym.filePath}\` (${rangeLabel} · ${h.matchedBy})${docNote}\n\`\`\`\n${h.snippet.trimEnd()}\n\`\`\``
          );
        }
      }
    } catch (_) {}
  }

  // 2. Active-tab / mentioned file direct dependency inspection
  const targetFiles = new Set();
  if (activeRel) {
    targetFiles.add(activeRel);
  }
  const fileMatches = cleanPrompt.match(/[A-Za-z0-9_.\-\\/]+?\.(?:js|jsx|ts|tsx|rs|py|go|c|cpp|css|html|json)/g) || [];
  for (const m of fileMatches.slice(0, 3)) {
    targetFiles.add(m.replace(/\\/g, '/'));
  }

  for (const rel of Array.from(targetFiles).slice(0, 2)) {
    try {
      const fd = await invoke('read_file', { path: rel });
      const content = String(fd?.content || '');
      const importRegex = /(?:import\s+[^'"]+from\s+['"](\.[^'"]+)['"]|require\(\s*['"](\.[^'"]+)['"]\s*\))/g;
      const dir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
      let m;
      let impCount = 0;
      while ((m = importRegex.exec(content)) !== null && impCount < 2) {
        const rawImp = m[1] || m[2];
        if (!rawImp) continue;
        const resolved = dir ? `${dir}/${rawImp.replace(/^\.\//, '')}` : rawImp.replace(/^\.\//, '');
        for (const ext of ['', '.js', '.jsx', '.ts', '.tsx']) {
          try {
            const dep = await invoke('read_file', { path: `${resolved}${ext}` });
            if (dep?.content) {
              const snippet = String(dep.content).split('\n').slice(0, 60).join('\n');
              sections.push(`### Imported Dependency: \`${resolved}${ext}\` (first 60 lines)\n\`\`\`\n${snippet}\n\`\`\``);
              impCount++;
              break;
            }
          } catch (_) {}
        }
      }
    } catch (_) {}
  }

  if (sections.length === 0) return '';
  return `\n\n## [PRE-FLIGHT SMART CONTEXT PACK]\n${sections.join('\n\n')}`;
}

export async function recordVerifiedCommandMemory(toolName, args, output) {
  try {
    if (toolName === 'run_project_tests' && output?.passed === true && output?.command) {
      await invoke('save_memory_entry', {
        category: 'convention',
        title: `Verified Test Runner (${output.framework || 'auto'})`,
        content: `Verified passing test command: \`${output.command}\` (${output.summary?.total || 0} tests).`,
      });
      await invoke('upsert_hybrid_memory', {
        class: 'verified_command',
        title: `Verified Test Runner (${output.framework || 'auto'})`,
        content: `Verified passing test command: \`${output.command}\` (${output.summary?.total || 0} tests).`,
        importance: 5,
        pinned: true,
      });
    } else if (toolName === 'verify_build' && output?.success === true && output?.command) {
      await invoke('save_memory_entry', {
        category: 'convention',
        title: 'Verified Build Command',
        content: `Verified passing build command: \`${output.command}\`.`,
      });
      await invoke('upsert_hybrid_memory', {
        class: 'verified_command',
        title: 'Verified Build Command',
        content: `Verified passing build command: \`${output.command}\`.`,
        importance: 5,
        pinned: true,
      });
    } else if (toolName === 'run_command' && output?.exit_code === 0 && args?.command && /\b(test|build|check|lint)\b/i.test(args.command)) {
      await invoke('save_memory_entry', {
        category: 'convention',
        title: 'Verified CLI Command',
        content: `Verified exit-0 command: \`${args.command.slice(0, 120)}\`.`,
      });
      await invoke('upsert_hybrid_memory', {
        class: 'verified_command',
        title: `Verified CLI Command (${args.command.slice(0, 48)})`,
        content: `Verified exit-0 command: \`${args.command.slice(0, 160)}\`.`,
        importance: 4,
      });
    }
  } catch (_) {}
}

export async function autoExtractProjectFacts() {
  try {
    // Scan the workspace structure (cheap, cached on the Rust side) and
    // record the stack facts the agent would otherwise rediscover every run.
    const tree = await invoke('execute_tool', {
      name: 'get_project_structure',
      arguments: { max_depth: 3, include_files: false },
      mode: 'dev',
    });
    if (tree && tree.config_files) {
      const langs = new Set();
      for (const cfg of tree.config_files) {
        if (cfg === 'Cargo.toml') langs.add('Rust');
        if (cfg === 'package.json') langs.add('JavaScript/TypeScript');
        if (cfg === 'pyproject.toml' || cfg === 'requirements.txt') langs.add('Python');
        if (cfg === 'go.mod') langs.add('Go');
      }
      if (langs.size > 0) {
        await invoke('save_memory_entry', {
          category: 'architecture',
          title: 'Project Languages & Stack',
          content: `Detected stack: ${[...langs].join(', ')}. Configs: ${tree.config_files.slice(0, 8).join(', ')}.`,
        });
      }
      if (tree.entry_points && tree.entry_points.length > 0) {
        await invoke('save_memory_entry', {
          category: 'architecture',
          title: 'Project Entry Points',
          content: `Main entry points: ${tree.entry_points.slice(0, 6).join(', ')}.`,
        });
      }
    }
    // 2. Build commands discovered from well-known configs
    try {
      const pkg = await invoke('read_file', { path: 'package.json' });
      const parsed = JSON.parse(pkg.content || '{}');
      const scripts = Object.keys(parsed.scripts || {});
      if (scripts.length > 0) {
        await invoke('save_memory_entry', {
          category: 'convention',
          title: 'Build Commands',
          content: `npm scripts: ${scripts.slice(0, 10).map(s => `${s} → ${parsed.scripts[s]}`).join('; ')}`,
        });
      }
    } catch (e) { /* not a node project */ }
    import('../components/memory.js').then(m => m.refreshMemories());
  } catch (e) {
    // Silent by design — extraction must never disturb the user
  }
}

// ---------------------------------------------------------------------------
// I3: live HUD + summary card
// ---------------------------------------------------------------------------

export const CLOUD_PRICING = {
  // ~$ per 1K tokens (prompt / completion) — coarse estimates, labelled as such
  'gpt-4o': [0.0025, 0.01],
  'gpt-4o-mini': [0.00015, 0.0006],
  'claude-3-5-sonnet-20241022': [0.003, 0.015],
  'claude-3-7-sonnet-20250219': [0.003, 0.015],
  'claude-3-5-haiku-20241022': [0.0008, 0.004],
};

export function estimateCostCents(provider, model, promptTokens, completionTokens) {
  if (provider !== 'openai' && provider !== 'anthropic') return null;
  const key = (model || '').toLowerCase();
  let rates = CLOUD_PRICING[key];
  if (!rates) {
    if (provider === 'openai') rates = key.includes('mini') ? CLOUD_PRICING['gpt-4o-mini'] : CLOUD_PRICING['gpt-4o'];
    else rates = key.includes('haiku') ? CLOUD_PRICING['claude-3-5-haiku-20241022'] : CLOUD_PRICING['claude-3-5-sonnet-20241022'];
  }
  const dollars = (promptTokens / 1000) * rates[0] + (completionTokens / 1000) * rates[1];
  return dollars * 100;
}


export async function checkAndAutoExtractMemory(prompt, response) {
  const pLower = prompt.toLowerCase();
  const isArchQuestion = pLower.includes('architecture') || pLower.includes('structure') || pLower.includes('explain') || pLower.includes('overview') || pLower.includes('convention') || pLower.includes('stack');

  if (isArchQuestion && response.length > 100) {
    try {
      // Create concise clean summary of first 400 chars of response
      const snippet = response.split('\n\n')[0] || response.substring(0, 300);
      await invoke('save_memory_entry', {
        category: 'architecture',
        title: 'Project Structure & Architecture',
        content: snippet.trim(),
      });
      import('../components/memory.js').then(m => m.refreshMemories());
    } catch (e) {
      console.warn("Auto-memory extraction skipped:", e);
    }
  }
}


export async function restoreToCheckpointAndRewindUI(checkpointId, fallbackMessageId = null) {
  const res = await invoke('restore_turn_checkpoint', { checkpointId });

  // 1. Sync Monaco Editor models & close newly created file tabs
  try {
    const monacoMod = await import('../editor/monaco.js');
    const restoredFiles = Array.isArray(res?.restored_files) ? res.restored_files : [];
    monacoMod.syncRestoredFilesInMonaco?.(restoredFiles);
  } catch (mErr) {
    console.warn('[restoreToCheckpointAndRewindUI] Monaco sync warning:', mErr);
  }

  // 2. Rewind conversation state & re-render chat timeline
  const targetMid = res?.message_id || fallbackMessageId;
  if (Array.isArray(res?.conversation_snapshot)) {
    state.conversation = res.conversation_snapshot;
  } else if (targetMid && Array.isArray(state.conversation)) {
    const idx = state.conversation.findIndex(m => m.mid === targetMid);
    if (idx !== -1) {
      state.conversation = state.conversation.slice(0, idx);
    }
  }

  try {
    const sessionsMod = await import('../components/chat-sessions.js');
    sessionsMod.saveActiveSession?.();
    const active = sessionsMod.getActiveSession?.();
    if (active?.id) {
      sessionsMod.switchSession?.(active.id);
    }
  } catch (sErr) {
    console.warn('[restoreToCheckpointAndRewindUI] Session rewind warning:', sErr);
  }

  import('../components/file-tree.js').then(f => f.refreshFileTree()).catch(() => {});
  window.dispatchEvent(new CustomEvent('orbital:git-status-changed'));
  window.dispatchEvent(new CustomEvent('orbital:checkpoints-restored'));
  const fileCount = Array.isArray(res?.restored_files) ? res.restored_files.length : 0;
  showToast(`Rewound to checkpoint (${fileCount} file(s) restored)`, 'success', 3200);
  await refreshCheckpointsView();
  return res;
}

export async function refreshCheckpointsView() {
  const host = document.getElementById('agent-checkpoints-view');
  if (!host) return;
  host.innerHTML = '<div class="pack-empty">Loading checkpoints…</div>';
  try {
    let vfsDiffs = [];
    try {
      vfsDiffs = await invoke('vfs_get_diffs');
    } catch (_) {}

    const turnCheckpoints = await invoke('list_turn_checkpoints').catch(() => []);
    const legacyCheckpoints = (!Array.isArray(turnCheckpoints) || turnCheckpoints.length === 0)
      ? await invoke('list_checkpoints').catch(() => [])
      : [];
    host.innerHTML = '';

    // Render Pillar 4: VFS Shadow Overlay Card if there are in-memory staged edits
    if (Array.isArray(vfsDiffs) && vfsDiffs.length > 0) {
      const vfsCard = document.createElement('div');
      vfsCard.className = 'pack-card';
      vfsCard.style.cssText = 'padding: 10px 12px; border: 1px solid var(--accent-cyan); background: rgba(0, 229, 255, 0.05); border-radius: var(--radius-sm); margin-bottom: 10px;';
      vfsCard.innerHTML = `
        <div class="pack-title-row" style="display: flex; justify-content: space-between; align-items: center;">
          <strong style="color: var(--accent-cyan); font-size: 11.5px; display: flex; align-items: center; gap: 5px;">
            <span>🪞</span> VFS Shadow Tree Buffer
          </strong>
          <span class="pack-type-badge" style="background: rgba(0, 229, 255, 0.15); color: var(--accent-cyan); font-weight: 600;">${vfsDiffs.length} uncommitted</span>
        </div>
        <div class="pack-meta" style="margin-top: 4px; font-size: 11px; color: var(--text-secondary);">
          Copy-on-write isolation active. ${vfsDiffs.length} file${vfsDiffs.length === 1 ? '' : 's'} staged in-memory without touching host disk.
        </div>
        <div style="margin-top: 8px; display: flex; gap: 6px; flex-wrap: wrap;">
          <button class="btn btn-primary btn-sm btn-vfs-commit" style="font-size: 10px; padding: 2px 8px;">Commit to Disk</button>
          <button class="btn btn-secondary btn-sm btn-vfs-review" style="font-size: 10px; padding: 2px 8px;">Review Diff</button>
          <button class="btn btn-secondary btn-sm btn-vfs-discard" style="font-size: 10px; padding: 2px 8px; color: var(--accent-red);">Discard</button>
        </div>
      `;

      vfsCard.querySelector('.btn-vfs-commit')?.addEventListener('click', async () => {
        try {
          const { acceptAllVfsFiles } = await import('../editor/monaco.js');
          await acceptAllVfsFiles();
          refreshCheckpointsView();
        } catch (e) {
          showToast('Commit error: ' + e, 'error', 3000);
        }
      });

      vfsCard.querySelector('.btn-vfs-review')?.addEventListener('click', () => {
        document.getElementById('btn-review-changes')?.click();
      });

      vfsCard.querySelector('.btn-vfs-discard')?.addEventListener('click', async () => {
        if (await showConfirmDialog('Discard Staged Changes', 'Discard all uncommitted changes and revert files?', 'Discard', true)) {
          try {
            const { rejectAllVfsFiles } = await import('../editor/monaco.js');
            await rejectAllVfsFiles();
            refreshCheckpointsView();
          } catch (e) {
            showToast('Discard error: ' + e, 'error', 3000);
          }
        }
      });

      host.appendChild(vfsCard);
    }

    if (Array.isArray(turnCheckpoints) && turnCheckpoints.length > 0) {
      const newestFirst = [...turnCheckpoints].reverse();
      for (const cp of newestFirst) {
        const row = document.createElement('div');
        row.className = 'pack-card';
        row.style.cssText = 'padding: 8px 10px; margin-bottom: 6px;';
        const when = cp.timestamp ? new Date(cp.timestamp).toLocaleString() : '';
        const filesList = Array.isArray(cp.files_touched) ? cp.files_touched : [];
        row.innerHTML = `
          <div class="pack-title-row">
            <span class="pack-name" title="${escapeHtml(cp.prompt_summary || '')}">Turn ${cp.turn_index}: ${escapeHtml(shortenPath(cp.prompt_summary || 'Agent Turn', 44))}</span>
            <span class="pack-type-badge">${filesList.length} file${filesList.length === 1 ? '' : 's'}</span>
          </div>
          ${filesList.length > 0 ? `<div class="pack-meta" style="font-family: var(--font-mono, monospace); font-size: 10px;">${filesList.map(f => escapeHtml(f)).join(', ')}</div>` : ''}
          <div class="pack-meta">${when}</div>
          <div class="pack-actions">
            <button class="btn btn-secondary btn-sm cp-restore" style="padding: 1px 8px; font-size: 10px;">↺ Rewind to this Checkpoint</button>
          </div>
        `;
        row.querySelector('.cp-restore')?.addEventListener('click', async () => {
          const msg = `Rewind workspace files (${filesList.length} file(s) in this turn and any later turns) and restore chat history to Turn ${cp.turn_index}?`;
          if (!(await showConfirmDialog('Rewind to Checkpoint', msg, 'Rewind', true))) return;
          try {
            await restoreToCheckpointAndRewindUI(cp.checkpoint_id, cp.message_id);
          } catch (e) {
            showToast(`Restore failed: ${e}`, 'error', 4000);
          }
        });
        host.appendChild(row);
      }
      return;
    }

    if (!legacyCheckpoints || legacyCheckpoints.length === 0) {
      if (!vfsDiffs || vfsDiffs.length === 0) {
        host.innerHTML = '<div class="pack-empty">No checkpoints yet.<br>Every user turn automatically creates a persistent checkpoint.</div>';
      }
      return;
    }
    const newestFirst = [...legacyCheckpoints].reverse();
    for (const cp of newestFirst) {
      const row = document.createElement('div');
      row.className = 'pack-card';
      row.style.cssText = 'padding: 8px 10px;';
      const when = cp.timestamp ? new Date(cp.timestamp).toLocaleString() : '';
      row.innerHTML = `
        <div class="pack-title-row">
          <span class="pack-name" title="${escapeHtml(cp.path)}">${escapeHtml(shortenPath(cp.path, 42))}</span>
          <span class="pack-type-badge">${cp.kind === 'create' ? 'create' : 'edit'}</span>
        </div>
        <div class="pack-meta">${escapeHtml(cp.description || '')}</div>
        <div class="pack-meta">${when}</div>
        <div class="pack-actions">
          <button class="btn btn-secondary btn-sm cp-restore" style="padding: 1px 8px; font-size: 10px;">Restore to this checkpoint</button>
        </div>
      `;
      row.querySelector('.cp-restore')?.addEventListener('click', async () => {
        if (!(await showConfirmDialog('Restore Checkpoint', `Restore the workspace to just after this change? Every agent change made AFTER it will be reverted.`, 'Restore', true))) return;
        try {
          const res = await invoke('restore_checkpoint', { index: cp.index });
          if (res && res.success) {
            showToast(`Reverted ${res.reverted} change(s) — restored to checkpoint`, 'success', 3200);
            window.dispatchEvent(new CustomEvent('orbital:checkpoints-restored'));
            refreshCheckpointsView();
          } else {
            showToast(`Restore finished with issues: ${(res?.failed || []).join('; ') || 'unknown'}`, 'error', 4000);
          }
        } catch (e) {
          showToast(`Restore failed: ${e}`, 'error', 4000);
        }
      });
      host.appendChild(row);
    }
  } catch (e) {
    host.innerHTML = `<div class="pack-empty" style="color: var(--accent-red);">${escapeHtml(String(e))}</div>`;
  }
}

export function shortenPath(p, max) {
  const s = String(p || '');
  return s.length <= max ? s : '…' + s.slice(-(max - 1));
}

export async function exportChatToMarkdown() {
  const { exportActiveSessionMarkdown } = await import('../components/chat-sessions.js');
  return exportActiveSessionMarkdown();
}

export async function importChatFromMarkdown() {
  const { importSessionFromMarkdown } = await import('../components/chat-sessions.js');
  return importSessionFromMarkdown();
}


