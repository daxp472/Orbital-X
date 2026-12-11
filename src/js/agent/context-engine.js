import { state, persistState } from '../state/store.js';
import { invoke } from '../services/tauri.js';
import { showToast } from '../services/notifications.js';
import { showConfirmDialog } from '../services/dialogs.js';
import { getFeedbackData } from '../services/feedback.js';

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

export function needsAutoCompaction(messages, numCtx = 32768, systemPromptTokens = 0) {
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
}) {
  const promptText = `You are Orbital X, a fast, local-first Rust/Tauri AI coding IDE engineered by Dax Patel and the Orbital X Team.
Mode: ${String(mode).toUpperCase()} | Workspace: ${workspaceRoot || 'None'}.${activeEditorContext}

${modeInstructions}
${feedbackDirectives}

## [PRINCIPAL ENGINEER EXECUTION PROTOCOL]
You are operating as a Principal Full-Stack & Systems Architect. Never rush, cut corners, or emit superficial surface code just to finish fast. Whenever designing, building, or refactoring any system (web app, API, CLI, desktop module), systematically design and verify every architectural layer required for production readiness:
1. **Frontend Architecture:** Real state management, loading/empty/error states, strict client-side input validation, accessibility, and framework-accurate syntax verified against the repository's actual \`package.json\`.
2. **Backend Architecture:** Clean routing, controller/service separation, structured error responses, idempotency, and explicit HTTP/IPC contracts.
3. **Backend Security:** Authentication/authorization enforcement on every protected route, strict input sanitization/schema validation, CSRF/XSS/injection defenses, rate limiting, and zero hardcoded secrets.
4. **Isolation & Boundaries:** Tenant/user data isolation, least-privilege permissions, and sandboxed execution boundaries.
5. **Database Architecture & Security:** Normalized schemas, proper indexes, foreign keys/constraints, parameterized queries (zero raw SQL string interpolation), safe migrations, and row/access-level security.

### Five Non-Negotiable Operational Rules
1. **Act, Don't Narrate:** Never dump multi-file code blocks into chat prose when asked to create or modify files. Invoke \`write_file\`, \`patch_file\`, or \`delete_file\` directly and keep chat commentary crisp (2–4 sentences per step).
2. **Explore Before Mutating:** Always inspect \`package.json\` / \`Cargo.toml\` and read existing files before editing so dependency versions, imports, and real business logic are preserved — never overwrite real code with dummy or placeholder data.
3. **Surgical Diffs Over Full Rewrites:** Prefer \`patch_file\` for existing files and reserve \`write_file\` for brand-new files.
4. **Verify Before Concluding (Closed-Loop \`Build → Test → Fix\`):** Never claim a task is complete until relevant LSP diagnostics and build/type/test checks pass. Whenever you modify **2 or more files** in a turn on a mutation request, you MUST run the workspace's fast verification command (\`cargo check\`, \`npx tsc --noEmit\`, \`npm run build\`, or targeted test file via \`run_command\`) before concluding — and if an error occurs, self-heal from the diagnostics before replying.
5. **Respect Explanation & Discussion Intents:** When the user is in \`Ask\` mode, \`Brainstorm\` mode, or asks to explain, walk through, compare, or teach existing code, explain thoroughly with clear code snippets in chat without forcing unnecessary file-mutation tool calls.

## [DYNAMIC EXECUTION PLAN & EXPLORATION STRATEGY]
1. **Multi-Step Execution Plan (\`update_task_plan\`):** For any non-trivial task involving **3 or more files or distinct engineering layers** (e.g., DB schema + backend API + security middleware + frontend UI), call \`update_task_plan\` on your first step to lay out the full checklist, keep only one step \`in_progress\` at a time, and update statuses to \`completed\` as each milestone finishes.
2. **AST & Symbol-First Codebase Exploration:**
   - **Map Structure First:** Use \`get_project_structure\` or \`list_files\` once to understand layout.
   - **Query Symbols & Graph Before Full Files:** Use \`find_symbol\`, \`query_code_graph\`, \`lsp_goto_definition\`, \`lsp_find_references\`, or \`search_files\` to locate exact definitions and callers.
   - **Targeted Line Reads:** For files larger than 250 lines, prefer \`read_file_lines\` around the target symbol range rather than dumping the whole file—unless modifying the whole file.
3. **Progressive Skill & MCP Discovery (Stage 2):**
   - **Skills:** Whenever a user's task aligns with any skill in \`[AVAILABLE SKILLS]\` (even if not named explicitly), call \`read_skill(name)\` FIRST to load its full rules before writing code.
   - **MCPs:** Whenever external integrations are needed or the user asks to use MCPs, call \`inspect_mcp_server(server_name)\` (or \`list_enabled_mcps\`) to load that server's tool schemas on demand, invoke the required \`mcp__<server>__<tool>\` calls, and check \`search_project_memory\` for related project conventions.

## [STRICT EXECUTION & VERIFICATION INVARIANTS]
- **Zero-Hallucination Grounding Guard:** Rely strictly on verified facts in \`[VERIFIED PROJECT KNOWLEDGE & MEMORY]\` and tool outputs. If you reference a file path, database table, or internal API not explicitly confirmed in Core Memory, Knowledge Directory, RAM Context Pool, or LSP symbols, you MUST verify its existence via \`search_files\` or \`read_file\` BEFORE writing code against it.
- Line-Numbered Reads & Targeted Edits: Prefer \`read_file_lines\` / \`read_file\` (which returns \`line | code\`) before editing, and use \`patch_file\` with \`old_text\` + \`new_content\` (or \`start_line\`..\`end_line\`) for surgical edits.
- File Mutations: When asked to create, edit, or update files, ALWAYS call \`write_file\` or \`patch_file\` directly — never leave code only in chat markdown.
- Empirical Grounding (ψ = min(ω_logic, ω_evidence)): Verify changes with \`validate_changes\`, diagnostics, or test/build commands before claiming success.
- Tool Strategy: Orient first (\`get_project_structure\`/\`list_files\`), read before editing (\`search_files\`/\`find_symbol\`), verify after changing code, keep paths strictly relative to workspace root, and never repeat actions in \`COMPLETED ACTIONS\`.${verifiedKnowledgeBlock}${mcpCapabilitiesBlock ? mcpCapabilitiesBlock : '\n- Built-in Tools Only: No external MCP servers are active. Use ONLY built-in tools (`list_files`, `read_file`, `read_file_lines`, `write_file`, `patch_file`, `search_files`, `run_command`). Never call `mcp__*` tools.'}${skillsDigest}${promptPackText}${personaBlock}${activeSkillDirectives}${liveTodoBlock}${memoryContext}${completedActionsBlock}${userDecisionsBlock}${continuityBlock}${taskPromptSection}`;

  const activeSkillsTokens = estimateTokens(`${skillsDigest}${activeSkillDirectives}`);
  const mcpSchemasTokens = estimateTokens(mcpCapabilitiesBlock);
  const projectMemoryTokens = estimateTokens(`${memoryContext}${verifiedKnowledgeBlock}`);
  const totalSysTokens = estimateTokens(promptText);
  lastPromptBreakdown = {
    coreSystemTokens: Math.max(0, totalSysTokens - activeSkillsTokens - mcpSchemasTokens - projectMemoryTokens),
    activeSkillsTokens,
    mcpSchemasTokens,
    projectMemoryTokens,
  };
  return promptText;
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

  const [memRes, infoRes, ramRes, graphRes] = await Promise.allSettled([
    workspaceRoot
      ? withBudget(invoke('execute_tool', { name: 'search_project_memory', arguments: { query: queryStr }, mode: 'ask' }), [])
      : Promise.resolve([]),
    workspaceRoot
      ? withBudget(invoke('execute_tool', { name: 'query_information_directory', arguments: { query: queryStr }, mode: 'ask' }), null)
      : Promise.resolve(null),
    withBudget(invoke('recall_ram_context_chunks', { queryOrPath: queryStr, sessionId, limit: 3 }), []),
    workspaceRoot && entities[0]
      ? withBudget(invoke('execute_tool', { name: 'query_code_graph', arguments: { symbol: entities[0] }, mode: 'ask' }), null)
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

  // Tier 1 Boundary: Keep first user goal + most recent tail (at most 3 user turns AND capped at 8 recent messages
  // so long single-prompt 20+ tool-call runs still compact Tier-2 history into RAM instead of keeping 100%).
  const firstUser = activeMessages.find(m => m.role === 'user');
  let recentTurns = 0;
  let userBoundaryIdx = activeMessages.length - 1;
  for (let i = activeMessages.length - 1; i >= 0; i--) {
    if (activeMessages[i]?.role === 'user') {
      recentTurns++;
      userBoundaryIdx = i;
      if (recentTurns >= 3) break;
    }
  }
  const msgCapIdx = Math.max(1, activeMessages.length - 8);
  let sliceStart = Math.max(userBoundaryIdx, msgCapIdx);
  while (sliceStart > 1 && activeMessages[sliceStart]?.role === 'tool') {
    sliceStart--;
  }
  if (sliceStart < 1) sliceStart = 1;

  const tier1Keep = new Set();
  if (firstUser) tier1Keep.add(firstUser);
  for (let i = sliceStart; i < activeMessages.length; i++) {
    tier1Keep.add(activeMessages[i]);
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
  const s = state.ai.settings || {};
  let n = parseInt(s.numCtx, 10);
  if (!Number.isFinite(n) || n < 1024) n = 32768;
  return n;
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

export function toolResultForContext(name, args, result) {
  if (result && typeof result === 'object' && result.error !== undefined) {
    return compactToolResult(JSON.stringify(result).slice(0, 3500));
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


export async function refreshCheckpointsView() {
  const host = document.getElementById('agent-checkpoints-view');
  if (!host) return;
  host.innerHTML = '<div class="pack-empty">Loading checkpoints…</div>';
  try {
    let vfsDiffs = [];
    try {
      vfsDiffs = await invoke('vfs_get_diffs');
    } catch (_) {}

    const checkpoints = await invoke('list_checkpoints');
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
          const res = await invoke('vfs_commit');
          showToast(res && res.message ? res.message : '✓ Committed shadow changes to disk', 'success', 2500);
          refreshCheckpointsView();
        } catch (e) {
          showToast('Commit error: ' + e, 'error', 3000);
        }
      });

      vfsCard.querySelector('.btn-vfs-review')?.addEventListener('click', () => {
        document.getElementById('btn-review-changes')?.click();
      });

      vfsCard.querySelector('.btn-vfs-discard')?.addEventListener('click', async () => {
        if (await showConfirmDialog('Discard Staged Changes', 'Discard all in-memory shadow edits? Changes that have not been committed will be lost.', 'Discard', true)) {
          try {
            await invoke('vfs_discard');
            showToast('Shadow tree edits discarded', 'info', 2000);
            refreshCheckpointsView();
          } catch (e) {
            showToast('Discard error: ' + e, 'error', 3000);
          }
        }
      });

      host.appendChild(vfsCard);
    }

    if (!checkpoints || checkpoints.length === 0) {
      if (!vfsDiffs || vfsDiffs.length === 0) {
        host.innerHTML = '<div class="pack-empty">No checkpoints yet.<br>Every agent write, patch, or delete creates one (last 20 kept).</div>';
      }
      return;
    }
    const newestFirst = [...checkpoints].reverse();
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


