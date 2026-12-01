// ==========================================================================
// Orbital X — Agent Orchestrator Public Facade (agent.js)
// Modular implementation lives in src/js/agent/*.js
// ==========================================================================

export {
  AGENT_STATES,
  AgentStateMachine,
  ConversationTree,
  agentStateMachine,
  conversationTree,
  diffDeck,
  initAgent,
  switchMode,
  dispatchAgentTurn,
  generateAndPresentPlan,
  stopAgentTurn,
} from '../agent/state-machine.js';

export {
  activeExecutionMemory,
  clearContextWindow,
  compactAgentContext,
  refreshCheckpointsView,
  exportChatToMarkdown,
  importChatFromMarkdown,
} from '../agent/context-engine.js';

export {
  displayOrbitalError,
  getRelativeTimeString,
  updateAllTimelineTimestamps,
  newMessageId,
  showWelcomeHero,
  renderFullTimeline,
  formatMarkdown,
  appendTimelineCard,
} from '../agent/stream-renderer.js';

export {
  getToolCategory,
  renderPlanCard,
  updatePlanTaskInDOM,
  showStickyTaskProgress,
  hideStickyTaskProgress,
  showLiveActivityBar,
  updateLiveActivityOp,
  removeLiveActivityBar,
  renderFinalSummaryCard,
} from '../agent/tool-cards.js';

export {
  clearImages,
  isVisionCapableModel,
  processAndAttachImage,
  showVisionModelWarningModal,
  switchComposerMode,
  updateSendButtonState,
  renderQueuedMessagesTray,
  addAttachment,
  clearAttachments,
  attachmentsToContextBlock,
} from '../agent/composer.js';
